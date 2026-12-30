// Launch the real desktop app against a local, deterministic model and IM WebSocket.
const assert = require("node:assert/strict")
const { openBotChats } = require("./support/open-bot-chats.cjs")
const { createRequire } = require("node:module")
const { createServer } = require("node:http")
const { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { randomUUID } = require("node:crypto")
const { once } = require("node:events")
const repo = process.cwd()
const local = createRequire(join(repo, "package.json"))
const { _electron } = local("playwright")
const { WebSocketServer } = local("ws")
const name = "小Z · 群聊演示"
const seed = "这次彩排定在周五下午三点，地点是海棠会议室。"
const question = "这次彩排定在什么时候、在哪里？"
const groupMarker = "本群的校验编号是青竹二号。"
const groupFollowUp = "群友刚才留的校验编号是什么？"
const missingGroupMarker = "本群还没有该编号。"
const timed = "周五下午三点，在海棠会议室。"
const unknown = "这个群里还没约定彩排的时间和地点。你想安排在什么时候？"
const delay = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(check, label, timeout = 40000) {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeout) throw Error("等待超时：" + label)
    await delay(120)
  }
}
let app, page, peer, gateway, provider, run, copiedCodeTask
const continueRequest = "请续办排期脚本，沿用草稿生成群内校验结果。"
const workerRequest = "在原任务目录运行 node src/check.cjs 并报告校验结果。"
const directGroupWorkGoal = "准备本群的交接清单。"
const successMarker = "原目录已执行：私聊后来改成周六"
const modelCalls = [],
  replies = [],
  bindings = new Map(),
  creations = new Map(),
  errors = []
const withHistory = process.env.BOT_GROUP_HISTORY_CASE !== "tasks-only"
const modes = [
  { group: "彩排一群 · 专属", mode: "independent" },
  { group: withHistory ? "彩排二群 · 带入私聊" : "彩排二群 · 仅带任务", mode: withHistory ? "copy_private_history" : "copy_tasks" }
]
const sendFrame = (ws, type, payload, commandId) =>
  ws.send(
    JSON.stringify({
      schemaVersion: 1,
      type,
      sentAt: new Date().toISOString(),
      payload,
      commandId,
      ...(type === "BOT_EVENT" ? { messageId: randomUUID() } : {})
    })
  )
async function main() {
  const out = process.env.BOT_TEST_APP_OUT
  assert(out, "Set BOT_TEST_APP_OUT to an isolated --handoff build")
  const evidenceRoot = process.env.BOT_GROUP_COPY_ARTIFACTS || tmpdir()
  await mkdir(evidenceRoot, { recursive: true })
  run = await mkdtemp(join(evidenceRoot, "group-fork-"))
  const profile = join(run, "agent")
  const proj = randomUUID(),
    projectName = "发布演示",
    adapter = "demo-board"
  const plugin = join(profile, "plugins", adapter)
  await mkdir(join(plugin, "board_core"), { recursive: true })
  await mkdir(join(profile, "project-workspaces", proj), { recursive: true })
  await writeFile(
    join(plugin, "board_core", "board_config.json"),
    JSON.stringify({ apiVersion: 1 })
  )
  const adapterRow = {
    id: adapter,
    name: "本地演示适配器",
    version: "1.0.0",
    enabled: true,
    author: "demo",
    skillCount: 0,
    mcpServerCount: 0,
    createdAt: "",
    updatedAt: "",
    path: plugin
  }
  await writeFile(join(profile, "plugins.json"), JSON.stringify([adapterRow]))
  await writeFile(
    join(profile, "harness-board-projects.json"),
    JSON.stringify({
      version: 1,
      projects: [
        {
          projectId: proj,
          name: projectName,
          description: "演示彩排安排",
          projectCode: "REHEARSAL",
          projectDir: proj,
          projectFromLean: false,
          isTestProject: true,
          workspacePath: join(profile, "project-workspaces"),
          systemId: "demo",
          systemName: "演示",
          knowledgeBaseIds: [],
          "harness-adapter": {
            id: adapter,
            name: adapterRow.name,
            version: "1.0.0",
            type: "plugin"
          },
          lifecycle: { status: "active", createAt: new Date().toISOString() }
        }
      ]
    })
  )
  await writeFile(
    join(profile, "builtin-robot-settings.json"),
    JSON.stringify({ enabled: true, gatewayUrl: null, remoteAccess: "inbox-and-features" })
  )
  gateway = new WebSocketServer({ port: 0, host: "127.0.0.1" })
  await once(gateway, "listening")
  const principal = "local-demo-owner"
  gateway.on("connection", (ws) => {
    peer = ws
    ws.on("message", (data) => {
      const f = JSON.parse(String(data)),
        b = f.payload,
        reply = (type, payload) => sendFrame(ws, type, payload, f.commandId)
      if (f.type === "HELLO")
        reply("WELCOME", {
          sessionId: "rehearsal",
          principalId: principal,
          serverTime: new Date().toISOString(),
          heartbeatIntervalSeconds: 60,
          protocolExtensions: ["bot-channel-v1"]
        })
      if (f.type === "SYNC_REQUEST")
        reply("SYNC_STATE", {
          defaultConversationKey: "demo-dm",
          routes: [{ principalId: principal, conversationKey: "demo-dm", state: "active" }]
        })
      if (f.type === "BOT_BINDING_COMMAND") {
        if (b.action === "create")
          assert.deepEqual(Object.keys(b).sort(), ["action", "botId", "kind", "label"].sort())
        if (b.action === "create" && !creations.has(f.commandId)) {
          const id = "demo-bind-" + (bindings.size + 1)
          bindings.set(id, {
            id,
            botId: b.botId,
            kind: b.kind,
            label: b.label,
            conversationKey: null,
            version: 1,
            state: "pending",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 900000).toISOString(),
            instruction: "/绑定Bot " + randomUUID().replaceAll("-", "").slice(0, 24)
          })
          creations.set(f.commandId, id)
        }
        if (b.action === "revoke" && bindings.has(b.bindingId)) {
          const record = bindings.get(b.bindingId)
          record.state = "revoked"
          record.version++
          delete record.instruction
        }
        reply(
          "BOT_BINDING_RESULT",
          b.action === "list"
            ? { items: [...bindings.values()].filter((x) => x.botId === b.botId), before: null }
            : bindings.get(b.action === "create" ? creations.get(f.commandId) : b.bindingId)
        )
      }
      if (f.type === "EXECUTION_PERMIT_ACQUIRE" || f.type === "EXECUTION_PERMIT_RENEW")
        reply("PERMIT_RESULT", {
          eventId: b.eventId,
          leaseId: b.lastLeaseId,
          status: "GRANTED",
          expiresAt: new Date(Date.now() + 90000).toISOString()
        })
      if (f.type === "REMOTE_REPLY") {
        if (!replies.some((x) => x.idempotencyKey === b.idempotencyKey)) replies.push(b)
        reply("REPLY_ACCEPTED", {
          deliveryId: b.deliveryId,
          idempotencyKey: b.idempotencyKey,
          segmentIndex: b.segment.index,
          state: "ACCEPTED"
        })
      }
    })
  })
  provider = createServer(async (req, res) => {
    try {
      let raw = ""
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw),
        messages = body.messages || []
      const content = (m) =>
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((c) => c.text || "").join("")
            : ""
      const users = messages.filter(
        (m) =>
          m.role === "user" &&
          !/^(<bot_reply_reminder>|\[\[CMB_TURN_COMPLETION_GATE_V1:)/.test(content(m).trimStart())
      )
      const last = content(users.at(-1) || {}),
        prior = messages.some((m) => content(m).includes(seed)),
        later = messages.some((m) => content(m).includes("海桐十七号"))
      let reply = "你好，我是小Z。"
      if (last.includes(groupFollowUp)) reply = messages.some(m => content(m).includes(groupMarker)) ? "青竹二号。" : missingGroupMarker
      else if (last.includes(groupMarker)) reply = "已记下群里的校验编号。"
      else if (last.includes(question)) reply = prior ? timed : unknown
      else if (last.includes(seed)) reply = "好，彩排安排记下了。"
      else if (last.length < 100 && last.includes("彩排") && /几点|哪里|什么/.test(last))
        reply = prior ? timed : unknown
      const toolNames = (body.tools || []).map(t => t.function.name)
      const sinceUser = messages.slice(messages.lastIndexOf(users.at(-1)) + 1)
      const alreadyCalled = sinceUser.some(m => m.tool_calls?.length)
      const resultTurn = /<bot_runtime_context event="task_result/.test(last)
      let call
      if (process.env.BOT_GROUP_DIRECT_CASE === "1" && (last.includes(workerRequest) || resultTurn && last.includes("续办了原清单。"))) reply = "续办了原清单。"
      else if (process.env.BOT_GROUP_DIRECT_CASE === "1" && (last.includes(directGroupWorkGoal) || resultTurn && last.includes("本群交接清单已就绪。"))) reply = "本群交接清单已就绪。"
      else if (resultTurn && last.includes(successMarker)) reply = successMarker
      else if (copiedCodeTask && last.includes(continueRequest) && toolNames.includes("bot_work_send") && !alreadyCalled)
        call = { name: "bot_work_send", args: { requestKey: "resume-copy", workId: copiedCodeTask.id, message: workerRequest, finishTurn: true } }
      else if (last.includes(workerRequest) && !toolNames.includes("bot_work_create") && toolNames.includes("execute")) {
        if (!alreadyCalled) call = { name: "execute", args: { command: "node src/check.cjs" } }
        else if (sinceUser.some(m => m.role === "tool" && content(m).includes(successMarker))) reply = successMarker
        else reply = "未在该任务读到草稿。"
      }
      let recallIds
      if (last.includes("继续「归档核对清单」")) {
        recallIds = [...new Set((last.match(/recall-fixture-(?:owner|alpha|beta)/g) ?? []))]
        reply = "匹配结果 " + recallIds.join("、")
      }
      modelCalls.push({
        ...(recallIds && { recallIds }),
        question: last.includes(question),
        prior,
        later,
        seed: last.includes(seed),
        ...(call && { tool: call.name }),
        reply
      })
      const id = "local-" + modelCalls.length
      const tool = call && { id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }
      const finish = tool ? "tool_calls" : "stop"
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        for (const [delta, finish_reason] of [
          [tool ? { tool_calls: [{ index: 0, ...tool }] } : { role: "assistant", content: reply }, null],
          [{}, finish]
        ])
          res.write(
            "data: " +
              JSON.stringify({
                id,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta, finish_reason }]
              }) +
              "\n\n"
          )
        res.end("data: [DONE]\n\n")
      } else
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(
            JSON.stringify({
              id,
              choices: [
                { index: 0, message: tool ? { role: "assistant", tool_calls: [tool] } : { role: "assistant", content: reply }, finish_reason: finish }
              ]
            })
          )
    } catch (e) {
      errors.push(String(e))
      res.writeHead(500).end("demo")
    }
  })
  provider.listen(0, "127.0.0.1")
  await once(provider, "listening")
  const env = Object.fromEntries(
    ["PATH", "Path", "HOME", "SystemRoot", "TMPDIR", "USER", "LANG"]
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]])
  )
  Object.assign(env, {
    CMB_COWORK_AGENT_HOME: profile,
    CMB_TASK_CARDS_MOCK: "1",
    CMB_E2E_DISABLE_GPU: "1",
    CMB_COWORK_TRACE_STORAGE_MODE: "plaintext",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    NODE_USE_ENV_PROXY: "1"
  })
  console.log("打开独立演示窗口", run)
  app = await _electron.launch({
    executablePath: local("electron"),
    args: [join(out, "main/index.js"), "--user-data-dir=" + join(run, "electron")],
    cwd: repo,
    env,
    timeout: 60000
  })
  await app
    .context()
    .route(/^https?:/, (route) =>
      new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort()
    )
  page = await app.firstWindow()
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true,
    value: { writeText: async value => { window.__groupClipboard = value } } }))
  page.setDefaultTimeout(12000)
  page.on("pageerror", (e) => errors.push(e.message))
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.setContentSize(1340, 850)
    w.center()
    w.show()
    w.focus()
  })
  await page.getByText("新任务", { exact: true }).first().waitFor({ timeout: 50000 })
  await app.evaluate(
    async ({ ipcMain, BrowserWindow }, { entry, url }) => {
      const load = process.getBuiltinModule("module").createRequire(entry)
      const { getLocalBotHost, BotImChannelService, ImGatewayWsClient } = load(entry)
      const host = getLocalBotHost()
      const failures = []
      const client = new ImGatewayWsClient({
        url: () => url,
        token: () => "offline-demo",
        appVersion: "demo",
        onRemoteEvent: () => {},
        onBotEvent: (event) => service.receive(event),
        isProactiveRouteConfirmed: (k, p) => service.isRouteConfirmed(k, p)
      })
      const service = new BotImChannelService(
        client,
        "two-groups-demo",
        () => host,
        (e) => failures.push(String(e))
      )
      service.start()
      client.start()
      for (let i = 0; !client.supportsBotChannel(); i++) {
        if (i > 300) throw Error("本地网关连接失败")
        await new Promise((r) => setTimeout(r, 30))
      }
      const methods = {
        status: () => ({ available: true, connected: true, scope: "two-groups-demo" }),
        list: (...a) => service.list(...a),
        "conversation-binding": (...a) => service.conversationBinding(...a),
        "replacement-targets": (kind) => service.replacementTargets(kind),
        create: (...a) => service.create(...a),
        history: (...a) => service.history(...a),
        revoke: (...a) => service.revoke(...a),
        remove: (...a) => service.remove(...a)
      }
      for (const [suffix, fn] of Object.entries(methods)) {
        const key = "bots:im:" + suffix
        ipcMain.removeHandler(key)
        ipcMain.handle(key, (_e, hostId, ...args) => {
          if (hostId !== "local") throw Error("演示仅支持本地 Bot")
          return fn(...args)
        })
      }
      globalThis.__groupDemo = { host, service, client, failures }
      for (const w of BrowserWindow.getAllWindows()) w.webContents.setBackgroundThrottling(false)
    },
    { entry: join(out, "main/bots-app-e2e.js"), url: "ws://127.0.0.1:" + gateway.address().port }
  )
  console.log("本地网关已就绪")
  const bot = await page.evaluate(
    async ({ name, proj, baseUrl }) => {
      const api = window.api
      await api.models.setCustomConfig({
        id: "demo-model",
        name: "彩排演示",
        baseUrl,
        model: "demo-chat",
        apiKey: "local-demo",
        maxTokens: 64000,
        maxOutputTokens: 1024
      })
      await api.models.setDefault("custom:demo-model")
      const result = await api.bots.create({
        name,
        color: "#168e87",
        shape: "hexagon",
        modelRef: "custom:demo-model",
        instructions: "用中文简短回答。",
        memoryMode: "disabled",
        allowedSkillNames: []
      })
      const projects = await api.bots.features.projects(result.id, undefined, true)
      if (!projects.some((p) => p.id === proj))
        throw Error("演示项目未就绪：" + JSON.stringify(projects))
      return result
    },
    { name, proj, baseUrl: "http://127.0.0.1:" + provider.address().port + "/v1" }
  )
  await openBotChats(page)
  const sidebar = page.locator(".bots-sidebar"),
    privateRow = sidebar.locator('[data-bot-row-key="bot:' + bot.id + '"]').first()
  await privateRow.click()
  const appDetails = page.getByRole("complementary", { name: "Bot 详情", exact: true })
  const groupDetails = page.getByRole("complementary", { name: "招乎群详情", exact: true })
  const idle = async () =>
    until(
      async () =>
        !(await page.evaluate(async () =>
          (await window.api.bots.snapshot()).tasks.some((t) =>
            ["queued", "running", "waiting_user"].includes(t.state)
          )
        )),
      "等待对话结束"
    )
  await idle()
  const composer = page
    .locator(".bots-conversation")
    .locator('textarea,[role="textbox"][contenteditable="true"]')
    .last()
  await composer.click()
  await page.keyboard.insertText(seed)
  await delay(100)
  await page.keyboard.press("Enter")
  await page
    .locator(".bots-conversation")
    .getByText("好，彩排安排记下了。", { exact: true })
    .waitFor({ timeout: 40000 })
  await idle()
  assert.equal(replies.length, 0)
  console.log("主对话收到彩排约定")
  if (!(await appDetails.isVisible()))
    await page.getByRole("button", { name: "打开详情", exact: true }).click()
  if (process.env.BOT_GROUP_DIRECT_CASE === "1") {
    const title = "研发群 · 直连"
    const original = await page.evaluate(async botId => (await window.api.bots.works.create({
      botId, operationId: "original", title: "彩排清单", goal: "整理已有清单"
    })).work, bot.id)
    await idle()
    const dialog = page.getByRole("dialog")
    await appDetails.getByRole("button", { name: "招乎接入", exact: true }).click()
    await dialog.getByRole("radio", { name: "招乎群聊", exact: true }).check()
    await dialog.getByRole("radio", { name: "将群接到当前 Bot 对话" }).check()
    await dialog.getByRole("button", { name: "确认并复制接入指令" }).click()
    await dialog.getByRole("heading", { name: "在招乎群发送接入指令" }).waitFor()
    const grant = bindings.get("demo-bind-1")
    Object.assign(grant, { state: "active", conversationKey: "direct-group", peerLabel: title })
    delete grant.instruction
    const bound = await page.evaluate(async id => (await window.api.bots.im.list(id)).items[0], bot.id)
    assert.equal(bound.localError, undefined)
    assert.equal(bound.contextMode, "connect_current")
    await dialog.getByRole("button", { name: "打开 Bot 对话" }).click()
    await dialog.waitFor({ state: "hidden" })
    await privateRow.click()
    const postOnce = async () => {
      await page.getByRole("button", { name: "发群方式", exact: true }).click()
      await page.getByRole("menuitem", { name: /仅这条发到群/ }).click()
    }
    await postOnce()
    const input = page.getByRole("textbox", { name: "发到「" + title + "」", exact: true })
    await input.fill(question)
    await input.press("Enter")
    await until(() => replies.some(r => r.message.content === timed), "原 Bot 对话的回复已送达群")
    assert.deepEqual(replies.map(r => [r.conversationKey, r.message.content]),
      [[grant.conversationKey, "来自 App 的消息\n---\n" + question], [grant.conversationKey, timed]])
    await idle()
    copiedCodeTask = original
    askGroup(grant, "direct-continuation", 2, continueRequest)
    await until(() => modelCalls.some(c => c.reply === "续办了原清单。"), "群成员续办同一项任务")
    await until(() => replies.some(r => r.message.content.includes("续办了原清单。")), "任务结果回复原群")
    await idle()
    const state = await page.evaluate(async ({ botId, workId }) => ({
      work: await window.api.bots.works.get(botId, workId),
      bot: (await window.api.bots.snapshot()).bots.find(b => b.id === botId)
    }), { botId: bot.id, workId: original.id })
    assert.equal(state.bot.threadId, bot.threadId)
    assert.equal(state.work.threadId, original.threadId)
    assert.equal(state.work.threadContext.groupScopeId, state.bot.threadContext.groupScopeId)
    assert.deepEqual(errors, [])
    const groupWork = await page.evaluate(async ({botId, scope, goal}) =>
      (await window.api.bots.works.create({ botId, imConversationId: scope, operationId: "group-native", title: "本群交接清单", goal })).work,
      {botId: bot.id, scope: state.bot.threadContext.groupScopeId, goal: directGroupWorkGoal})
    await until(() => replies.some(r => r.message.content.includes("本群交接清单已就绪。")), "群内新任务的结果已送达 A 群")
    await idle()
    const countInA = replies.length
    if (!(await appDetails.isVisible())) await page.getByRole("button", { name: "打开详情", exact: true }).click()
    const openBindings = () => appDetails.getByRole("button", { name: "招乎接入", exact: true }).click()
    await openBindings()
    await dialog.getByRole("button", { name: "解除本群接入", exact: true }).click()
    await until(() => grant.state === "revoked", "原群已解除接入")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await privateRow.click()
    await composer.click()
    await page.keyboard.insertText(groupMarker)
    await page.getByRole("button", { name: "发送消息", exact: true }).click()
    await page.locator(".bots-conversation").getByText("已记下群里的校验编号。", { exact: true }).waitFor()
    await idle()
    assert.equal(replies.length, countInA)
    const personal = await page.evaluate(async ({ id, workId }) => ({
      bot: (await window.api.bots.snapshot()).bots.find(b => b.id === id),
      work: await window.api.bots.works.get(id, workId)
    }), { id: bot.id, workId: original.id })
    assert.equal(personal.bot.threadId, bot.threadId)
    assert.equal(personal.bot.threadContext.mode, undefined)
    assert.equal(personal.work.audienceKey, "desktop")
    assert.equal(personal.work.threadId, original.threadId)
    await openBindings()
    await dialog.getByRole("radio", { name: "招乎群聊", exact: true }).check()
    await dialog.getByRole("radio", { name: "将群接到当前 Bot 对话" }).check()
    await dialog.getByRole("button", { name: "确认并复制接入指令" }).click()
    await dialog.getByRole("heading", { name: "在招乎群发送接入指令" }).waitFor()
    const next = bindings.get("demo-bind-2")
    Object.assign(next, { state: "active", conversationKey: "second-direct-group", peerLabel: "研发二群" })
    delete next.instruction
    const rebound = await page.evaluate(async id => (await window.api.bots.im.list(id)).items.find(b => b.state === "active"), bot.id)
    assert.equal(rebound.localError, undefined)
    await dialog.getByRole("button", { name: "打开 Bot 对话" }).click()
    await dialog.waitFor({ state: "hidden" })
    askGroup(next, "read-context-in-new-group", 1, groupFollowUp)
    await until(() => replies.some(r => r.conversationKey === next.conversationKey && r.message.content === "青竹二号。"), "新群能接着同一段对话聊")
    await idle()
    assert.deepEqual(replies.slice(countInA).map(r => [r.conversationKey, r.message.content]), [[next.conversationKey, "青竹二号。"]])
    copiedCodeTask = groupWork
    askGroup(next, "continue-a-work-in-b", 2, continueRequest)
    await until(() => replies.some(r => r.conversationKey === next.conversationKey && r.message.content.includes("续办了原清单。")), "在 B 群续办 A 群创建的原任务")
    await idle()
    assert.equal((await page.evaluate(({id, workId}) => window.api.bots.works.get(id, workId),
      {id: bot.id, workId: groupWork.id})).threadId, groupWork.threadId)
    assert(replies.slice(countInA).every(r => r.conversationKey === next.conversationKey))
    await sidebar.getByRole("button", { name: "招乎群聊：" + next.peerLabel, exact: true }).click()
    await page.getByRole("button", { name: /打开招乎群设置$/ }).click()
    await dialog.getByRole("button", { name: "解除本群接入", exact: true }).click()
    await dialog.getByRole("button", { name: "确认解除", exact: true }).click()
    await dialog.getByRole("button", { name: "将当前 Bot 对话接回本群", exact: true }).click()
    await dialog.getByRole("heading", { name: "在招乎群发送接入指令" }).waitFor()
    const restored = bindings.get("demo-bind-3")
    Object.assign(restored, { state: "active", conversationKey: next.conversationKey, peerLabel: next.peerLabel })
    delete restored.instruction
    await dialog.getByRole("button", { name: "打开 Bot 对话" }).click()
    await dialog.waitFor({ state: "hidden" })
    const countAfterRestore = replies.length
    await postOnce()
    const reconnectedInput = page.getByRole("textbox", { name: "发到「" + next.peerLabel + "」", exact: true })
    await reconnectedInput.fill(question)
    await reconnectedInput.press("Enter")
    await until(() => replies.slice(countAfterRestore).some(r => r.message.content === timed), "重新接回原群后可继续发送")
    assert.deepEqual(replies.slice(countAfterRestore).map(r => [r.conversationKey, r.message.content]),
      [[restored.conversationKey, "来自 App 的消息\n---\n" + question], [restored.conversationKey, timed]])
    assert.deepEqual(errors, [])
    console.log("DIRECT PASS: disconnect A to private, connect to B and continue the original A work, then disconnect and reconnect B from its group settings")
    await app.close()
    return
  }
  const originalWork = await page.evaluate(async (id) => {
    const routine = await window.api.bots.saveSchedule(
      id,
      {
        name: "彩排材料核对",
        message: "核对彩排的材料",
        frequency: "daily",
        runAtTime: "12:00",
        enabled: false
      },
      null
    )
    return window.api.bots.works.get(id, routine.workId)
  }, bot.id)
  const privateWorkspace = join(profile, "bots", "workspaces", bot.id)
  const projectFile = join(profile, "project-workspaces", proj, "项目原件.txt")
  const filename = "彩排清单.md"
  const sourceFile = join(privateWorkspace, "资料", filename)
  await mkdir(join(privateWorkspace, "资料"), { recursive: true })
  await mkdir(join(privateWorkspace, "node_modules", "fixture"), { recursive: true })
  await mkdir(join(privateWorkspace, "忽略的目录"), { recursive: true })
  await writeFile(sourceFile, "生成指令时的清单")
  await writeFile(join(privateWorkspace, "附件.bin"), Buffer.from([0, 127, 255, 17]))
  await writeFile(join(privateWorkspace, ".私聊隐藏"), "仅私聊")
  await writeFile(join(privateWorkspace, "node_modules", "fixture", "内容"), "依赖")
  await writeFile(join(privateWorkspace, ".gitignore"), "忽略的目录/\n")
  await writeFile(join(privateWorkspace, "忽略的目录", "忽略.md"), "忽略")
  await writeFile(projectFile, "关联项目的文件")
  if (process.platform !== "win32") await symlink(projectFile, join(privateWorkspace, "链接文件"))
  const codeWorkspace = join(run, "排期工作区")
  for (const folder of ["src", "notes", "out"]) await mkdir(join(codeWorkspace, folder), { recursive: true })
  const script = join(codeWorkspace, "src/check.cjs"), draft = join(codeWorkspace, "notes/draft.txt")
  await writeFile(script, [
    'const fs = require("node:fs")',
    'const result = "原目录已执行：" + fs.readFileSync("notes/draft.txt", "utf8")',
    'fs.writeFileSync("out/check.txt", result)',
    'fs.writeFileSync("notes/draft.txt", result)',
    'console.log(result)'
  ].join("\n"))
  if (process.platform !== "win32") await chmod(script, 0o700)
  await writeFile(draft, "周五三点")
  const otherDirectory = join(run, "个人备忘目录"), otherFilename = "未选任务的备忘.txt"
  await mkdir(otherDirectory)
  await writeFile(join(otherDirectory, otherFilename), "个人备忘")
  async function privateTask(operationId, title, goal, path) {
    const work = await page.evaluate(async (input) => (await window.api.bots.works.create(input)).work,
      {botId: bot.id, operationId, title, goal, workspace: {kind: "directory", path}})
    await idle()
    return work
  }
  const privateCodeTask = await privateTask("create-private-script", "排期脚本", "整理排期脚本与草稿", codeWorkspace)
  const unselected = await privateTask("create-private-note", "个人备忘", "整理个人备忘", otherDirectory)
  const filesOnly = process.env.BOT_GROUP_WORKSPACE_CASE === "files-only"
  const receiptRows = [], nativeGroups = []
  for (const [i, mode] of modes.entries()) {
    await privateRow.click()
    await appDetails.getByRole("button", { name: "招乎接入", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("radio", { name: "招乎群聊", exact: true }).check()
    const blank = dialog.getByRole("radio", { name: "从空白开始", exact: true })
    const bring = dialog.getByRole("radio", { name: "从私聊带入内容", exact: true })
    const historyChoice = dialog.getByRole("checkbox", { name: "私聊记录", exact: true })
    const advanced = dialog.getByRole("button", { name: "高级设置", exact: true })
    const copyPrivate = filesOnly ? i === 0 : i === 1
    const copyTasks = i === 1
    assert(await blank.isChecked())
    assert.equal(await historyChoice.count(), 0)
    assert.equal(await advanced.count(), 0)
    await bring.check()
    await dialog.getByText(/最近运行的 2 项任务/).waitFor()
    assert.equal(await advanced.getAttribute("aria-expanded"), "false")
    assert.equal(await dialog.getByRole("checkbox").count(), 0)
    if (copyPrivate || copyTasks) {
      await advanced.click()
      const files = dialog.getByRole("checkbox", { name: "私聊工作区文件", exact: true })
      assert(await historyChoice.isChecked() && await files.isChecked())
      await historyChoice.setChecked(copyTasks && withHistory)
      await files.setChecked(copyPrivate)
      await dialog.getByRole("button", { name: "查看全部任务", exact: true }).click()
      const code = dialog.getByRole("checkbox", { name: privateCodeTask.title, exact: true })
      const note = dialog.getByRole("checkbox", { name: unselected.title, exact: true })
      const dormant = dialog.getByRole("checkbox", { name: originalWork.title, exact: true })
      await code.waitFor()
      assert(await code.isChecked() && await note.isChecked())
      assert.equal(await dormant.isChecked(), false)
      if (copyTasks) {
        await note.uncheck()
        await dormant.check()
        if (!copyPrivate) await dialog.getByText(/共用私聊工作区的任务只带入已交付附件/).waitFor()
      } else {
        await dialog.getByRole("button", { name: "清空已选任务" }).click()
      }
      await advanced.click()
      await page.screenshot({ path: join(run, "group-choice.png"), animations: "disabled" })
    } else {
      await blank.check()
      assert.equal(await advanced.count(), 0)
    }
    await dialog.getByRole("button", { name: "复制接入指令", exact: true }).click()
    await dialog.getByRole("heading", { name: "在招乎群发送接入指令" }).waitFor()
    assert.equal(await page.evaluate(() => window.__groupClipboard), bindings.get("demo-bind-" + (i + 1)).instruction)
    const id = "demo-bind-" + (i + 1),
      record = bindings.get(id)
    assert(record && record.state === "pending")
    const expectedFileCount = copyPrivate ? 2 : 0
    if (expectedFileCount) await dialog.locator("dd").filter({ hasText: expectedFileCount + " 个工作空间文件" }).waitFor()
    const codeText = (await dialog.innerText()).includes(record.instruction)
    assert.ok(codeText)
    if (copyPrivate) {
      await writeFile(sourceFile, "指令生成后才改的原件")
      await writeFile(join(privateWorkspace, "稍后新增.md"), "新文件")
    }
    if (copyTasks) {
      await writeFile(draft, "私聊后来改成周六")
      await page.evaluate(
        async (id) =>
          window.api.bots.send({
            botId: id,
            requestId: "private-after-code",
            message: "生成指令后的私聊标记是海桐十七号。"
          }),
        bot.id
      )
      await idle()
    }
    record.state = "active"
    record.conversationKey = "rehearsal-group-" + (i + 1)
    record.peerLabel = mode.group
    delete record.instruction
    const active = await page.evaluate(
      async (b) => (await window.api.bots.im.list(b)).items,
      bot.id
    )
    const localBinding = active.find((x) => x.id === id)
    assert.ok(localBinding && !localBinding.localError, JSON.stringify(localBinding))
    assert.equal(localBinding.contextMode, "independent")
    await dialog.getByRole("heading", { name: "群聊已接入" }).waitFor()
    await dialog.getByText(mode.group, { exact: true }).waitFor()
    await dialog.getByRole("button", { name: "打开群对话", exact: true }).click()
    await dialog.waitFor({ state: "hidden" })
    const row = await page.evaluate(
      async (id) =>
        (await window.api.bots.snapshot()).imConversations.find((r) => r.bindingId === id),
      id
    )
    assert.ok(row?.threadId)
    await page.getByRole("button", { name: /打开招乎群设置$/ }).click()
    await dialog.getByRole("heading", { name: "招乎群设置 " + mode.group, exact: true }).waitFor()
    await dialog.getByText("已连接招乎", { exact: true }).waitFor()
    assert.equal(await dialog.getByRole("radio").count(), 0)
    if (!i) await dialog.screenshot({ path: join(run, "group-connection-online.png"), animations: "disabled" })
    await page.keyboard.press("Escape")
    nativeGroups.push(row)
    assert.notEqual(row.threadId, bot.threadId)
    assert.equal(row.projectId, undefined)
    receiptRows.push({
      group: mode.group,
      mode: mode.mode,
      sharesAppThread: row.threadId === bot.threadId,
      project: row.projectId ? projectName : null
    })
    const works = await app.evaluate(
      (_electron, args) => globalThis.__groupDemo.host.imConversationWorks(...args).items,
      [bot.id, row.id]
    )
    assert.deepEqual(
      works.map((w) => w.title).sort(),
      i ? [originalWork.title, privateCodeTask.title].sort() : []
    )
    if (i) {
      for (const original of [originalWork, privateCodeTask]) {
        const copy = works.find(w => w.title === original.title)
        assert.notEqual(copy.id, original.id)
        assert.notEqual(copy.threadId, original.threadId)
        assert.equal(copy.executionState, null)
      }
      copiedCodeTask = await page.evaluate(({ botId, workId }) => window.api.bots.works.get(botId, workId),
        {botId: bot.id, workId: works.find(w => w.title === privateCodeTask.title).id})

    }
    receiptRows[i].copiedTasks = works.map((w) => w.title)
    const packageRoot = join(profile, "bots", "workspaces", "mock-" + row.groupScopeId, "带入的文件")
    const imported = join(packageRoot, "私聊工作空间")
    assert.equal(localBinding.copiedWorkspaceFileCount, expectedFileCount || undefined)
    if (copyPrivate) {
      assert.deepEqual((await readdir(imported)).filter((n) => !n.startsWith(".")).sort(), ["资料", "附件.bin"].sort())
      assert.deepEqual(await readdir(join(imported, "资料")), [filename])
      assert.equal(await readFile(join(imported, "资料", filename), "utf8"), "生成指令时的清单")
      assert.deepEqual(await readFile(join(imported, "附件.bin")), Buffer.from([0, 127, 255, 17]))
      await writeFile(join(imported, "资料", filename), "群内的新版本")
      await page.evaluate((b) => window.api.bots.im.list(b), bot.id)
      assert.equal(await readFile(join(imported, "资料", filename), "utf8"), "群内的新版本")
      assert.equal(await readFile(sourceFile, "utf8"), "指令生成后才改的原件")
      await assert.rejects(lstat(join(imported, ".私聊隐藏")), { code: "ENOENT" })
    } else {
      await assert.rejects(lstat(imported), { code: "ENOENT" })
    }
    if (copyTasks) {
      const codeRoot = copiedCodeTask.workspace.path
      assert.equal(await realpath(codeRoot), await realpath(codeWorkspace))
      assert.equal(await readFile(join(codeRoot, "notes/draft.txt"), "utf8"), "私聊后来改成周六")
      assert.deepEqual(await readdir(join(codeRoot, "out")), [])
      if (process.platform !== "win32") assert.ok((await lstat(join(codeRoot, "src/check.cjs"))).mode & 0o100)
      const defaultWorkspace = works.find(w => w.title === originalWork.title).workspace
      if (copyPrivate) assert.equal(await realpath(defaultWorkspace.path), await realpath(imported))
      else assert.equal(defaultWorkspace, undefined)
    }
    await assert.rejects(lstat(join(packageRoot, "任务工作空间")), {code:"ENOENT"})
    if (!copyPrivate) await assert.rejects(lstat(packageRoot), {code:"ENOENT"})
    else assert.ok((await readdir(packageRoot, {recursive: true})).every(entry => !entry.endsWith(otherFilename)))
    receiptRows[i].unselectedTaskFilesCopied = false
    receiptRows[i].privateWorkspaceSelected = copyPrivate
    receiptRows[i].workspaceFiles = copyPrivate ? ["资料/" + filename, "附件.bin"] : []
    receiptRows[i].usesOriginalTaskDirectory = copyTasks
    console.log("群接入完成", mode.group, mode.mode, "任务数", works.length)
  }
  function askGroup(b, eventId, seq, text) {
    sendFrame(peer, "BOT_EVENT", {
      event: {
        schemaVersion: 1,
        eventId,
        platformMessageId: "demo-msg-" + eventId,
        principalId: principal,
        conversationKey: b.conversationKey,
        conversationSeq: seq,
        message: { type: "text", text },
        occurredAt: new Date().toISOString(),
        lease: { id: "lease-" + eventId, expiresAt: new Date(Date.now() + 90000).toISOString() },
        redelivered: false
      },
      route: {
        bindingId: b.id,
        botId: bot.id,
        kind: "group",
        label: b.label,
        version: b.version,
        senderId: "demo-member"
      }
    })
  }
  for (const [i, mode] of modes.entries()) {
    const b = bindings.get("demo-bind-" + (i + 1))
    await sidebar.getByRole("button", { name: "招乎群聊：" + mode.group, exact: true }).click()
    const input = page.getByRole("textbox", { name: "发到「" + mode.group + "」", exact: true })
    await input.fill(question)
    await input.press("Enter")
    const answer = i && withHistory ? timed : unknown
    await until(
      () =>
        replies.some(
          (r) => r.conversationKey === b.conversationKey && r.message.content === answer
        ),
      mode.group + " 收到彩排回答"
    )
    await idle()
    const reply = replies.filter((r) => r.conversationKey === b.conversationKey)
    assert.deepEqual(reply.map(r => r.message.content), ["来自 App 的消息\n---\n" + question, answer])
    const transcript = page.getByLabel(mode.group + "消息记录", { exact: true })
    await transcript.getByText("我 · App", { exact: true }).waitFor()
    assert.equal(await transcript.getByText(question, { exact: true }).count(), 1)
    receiptRows[i].appQuestionSentOnce = true
    const native = nativeGroups[i]
    const workspace = await page.evaluate(async id => (await window.api.threads.get(id)).metadata.workspacePath, native.threadId)
    assert.equal(await realpath(workspace), await realpath(join(profile, "bots", "workspaces", "mock-" + native.groupScopeId)))
    receiptRows[i].checkedRunningWorkspace = true
    receiptRows[i].answer = answer
    console.log("收到原群回执", mode.group, answer)
  }
  assert.deepEqual(
    modelCalls.filter((x) => x.question).map((x) => x.prior),
    [false, withHistory]
  )
  assert.deepEqual(
    modelCalls.filter((x) => x.question).map((x) => x.later),
    [false, false]
  )
  assert.equal(replies.length, 4)
  for (const [i, mode] of modes.entries()) {
    await sidebar.getByRole("button", { name: "招乎群聊：" + mode.group, exact: true }).click()
    const history = page.getByLabel(mode.group + "消息记录", { exact: true })
    await history.getByText(question, { exact: true }).waitFor()
    await history.getByText(receiptRows[i].answer, { exact: true }).waitFor()
    const groupText = await history.innerText()
    assert.ok(!groupText.includes(seed))
    if (!(await groupDetails.isVisible()))
      await page.getByRole("button", { name: "查看招乎群详情", exact: true }).click()
    await groupDetails.getByText("招乎群聊 · 群专属对话", { exact: true }).waitFor()
    assert.equal(await groupDetails.getByRole("button", { name: "关联项目", exact: true }).count(), 0)
    await page.screenshot({
      path: join(run, i ? "copied.png" : "independent.png"),
      animations: "disabled"
    })
  }
  const firstGroup = bindings.get("demo-bind-1")
  askGroup(firstGroup, "member-note", 1, groupMarker)
  await until(() => replies.some(r => r.conversationKey === firstGroup.conversationKey &&
    r.message.content === "已记下群里的校验编号。"), "招乎群成员的消息获得回复")
  await idle()
  for (const [i, mode] of modes.entries()) {
    const binding = bindings.get("demo-bind-" + (i + 1))
    await sidebar.getByRole("button", {name:"招乎群聊：" + mode.group, exact:true}).click()
    const input = page.getByRole("textbox", {name:"发到「" + mode.group + "」", exact:true})
    await input.fill(groupFollowUp)
    await input.press("Enter")
    const expected = i ? missingGroupMarker : "青竹二号。"
    await until(() => replies.some(r => r.conversationKey === binding.conversationKey &&
      r.message.content === expected), "在 App 追问当前群内的编号")
    await idle()
    assert.equal(replies.filter(r => r.conversationKey === binding.conversationKey &&
      r.message.content === "来自 App 的消息\n---\n" + groupFollowUp).length, 1)
    receiptRows[i].crossChannelAnswer = expected
    if (i === 0) {
      const transcript = page.getByLabel(mode.group + "消息记录", {exact:true})
      await transcript.getByText(expected, {exact:true}).waitFor()
      await page.screenshot({path:join(run,"app-group-chat.png"),animations:"disabled"})
    }
  }
  await privateRow.click()
  assert.equal(await page.locator(".bots-conversation").getByText(groupMarker, {exact:true}).count(), 0)
  assert.equal(
    await page.locator(".bots-conversation").getByText(question, { exact: true }).count(),
    0
  )
  await page.locator(".bots-conversation").getByText(seed, { exact: true }).waitFor()
  await page.screenshot({ path: join(run, "app-main.png"), animations: "disabled" })
  await sidebar.getByRole("button", { name: "招乎群聊：" + modes[1].group, exact: true }).click()

  const chatDeliveries = replies.length
  const group = bindings.get("demo-bind-2")
  askGroup(group, "continue-script", 1, continueRequest)
  const root = copiedCodeTask.workspace.path
  let approval
  await until(async () => {
    approval = await page.evaluate(async id => (await window.api.sandbox.getPendingApprovals(id))
      .find(a => a.operation === "execute" && a.command === "node src/check.cjs"), copiedCodeTask.threadId)
    return approval
  }, "群任务请求执行测试脚本")
  assert.equal(await realpath(approval.cwd), await realpath(root))
  await page.evaluate(a => window.api.sandbox.sendApprovalDecision({
    requestId: a.id, type: "approve", tool_call_id: a.tool_call.id
  }), approval)
  await until(async () => (await readFile(join(root, "out/check.txt"), "utf8").catch(() => "")) === successMarker, "群内续办执行排期脚本")
  await idle()
  const native = await page.evaluate(async id => (await window.api.threads.get(id)).metadata.workspacePath, copiedCodeTask.threadId)
  assert.equal(await realpath(native), await realpath(root))
  assert.equal(await readFile(join(root, "notes/draft.txt"), "utf8"), successMarker)
  assert.equal(await readFile(draft, "utf8"), successMarker)
  assert.equal(await readFile(join(codeWorkspace, "out/check.txt"), "utf8"), successMarker)
  assert.equal(modelCalls.filter(row => row.tool === "execute").length, 1)
  assert.ok(modelCalls.some(row => row.reply === successMarker), "模型未收到脚本的真实结果")
  await until(() => replies.some(r => r.conversationKey === group.conversationKey && r.message.content.includes(successMarker)), "原群收到续办结果")
  assert.ok(!replies.some(r => r.conversationKey !== group.conversationKey && r.message.content.includes(successMarker)))
  receiptRows[1].approvedFixtureCommandOnce = true
  receiptRows[1].continuedInOriginalWorkspace = true
  receiptRows[1].groupResult = successMarker
  const privateState = await page.evaluate(
    async ({ botId, workId }) => {
      const original = await window.api.bots.works.get(botId, workId)
      const schedules = (await window.api.bots.snapshot()).schedules.filter(
        (s) => s.botId === botId
      )
      return {
        threadId: original.threadId,
        scheduleWorkIds: schedules.map((s) => s.workId),
        enabled: schedules.map((s) => s.enabled)
      }
    },
    { botId: bot.id, workId: originalWork.id }
  )
  assert.equal(privateState.threadId, originalWork.threadId)
  assert.deepEqual(privateState.scheduleWorkIds, [originalWork.id])
  assert.deepEqual(privateState.enabled, [false])
  if (process.env.BOT_GROUP_RECALL_CASE === "1") {
    const names = ["owner","alpha","beta"]
    const scopes = [{ audience: "desktop", threadId: bot.threadId },
      ...nativeGroups.map(row => ({ audience: "im:" + row.groupScopeId, threadId: row.threadId }))]
    await app.evaluate((_electron, { scopes, names, id }) => {
      const db = globalThis.__groupDemo.host.store.db
      for (const [i, scope] of scopes.entries()) {
        db.run(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<200)
          INSERT INTO bot_work_items(id,bot_id,thread_id,parent_thread_id,title,goal,audience_key,state,created_at,updated_at)
          SELECT CASE n WHEN 0 THEN 'recall-fixture-'||? ELSE 'filler-'||?||n END,?,
            'recall-thread-'||?||n,?,CASE n WHEN 0 THEN '归档核对清单' ELSE '目录样本 '||n END,
            '',?,'completed',n,n FROM seq`, [names[i], names[i], id, names[i], scope.threadId, scope.audience])
      }
    }, { scopes, names, id: bot.id })
    const message = "继续「归档核对清单」之前，先告诉我它是哪项。"
    await page.evaluate(args => window.api.bots.send(args), { botId: bot.id, requestId: "recall-owner", message })
    for (const [i, name] of names.entries()) {
      if (i > 0) {
        const b = bindings.get("demo-bind-" + i)
        askGroup(b, "recall-" + name, 2, message)
        await until(() => replies.some(r => r.conversationKey === b.conversationKey && r.message.content.includes("匹配结果")), "本群收到召回结果")
      }
      await until(() => modelCalls.filter(call => call.recallIds).length > i, "本轮模型收到候选")
      await idle()
      assert.deepEqual(modelCalls.filter(call => call.recallIds)[i].recallIds, ["recall-fixture-" + name])
    }
    console.log("SCOPED RECALL PASS private / group alpha / group beta")
  }
  // Manage a group from inside its conversation and resume that exact thread after reconnect.
  const source = nativeGroups[1], originalGrant = bindings.get(source.bindingId)
  const connection = page.getByRole("dialog", { name: "招乎群设置 " + source.title })
  await sidebar.getByRole("button", { name: "招乎群聊：" + source.title, exact: true }).click()
  await page.getByRole("button", { name: /打开招乎群设置$/ }).click()
  await connection.getByRole("button", { name: "解除本群接入" }).click()
  await connection.getByRole("button", { name: "确认解除" }).click()
  await connection.getByRole("button", { name: "重新接入本群" }).click()
  const pending = page.getByRole("dialog", { name: "在招乎群发送接入指令" })
  await pending.getByText("在「" + source.title + "」 @CMBDevClaw Bot，粘贴并发送这条指令。").waitFor()
  assert.equal(bindings.size, 3)
  const replacement = [...bindings.values()].find(record => record.state === "pending")
  assert.ok(replacement?.instruction)
  const code = replacement.instruction
  assert.equal(await page.evaluate(() => window.__groupClipboard), code)
  // Some gateways expose the code only once. Reopen without issuing a second grant.
  delete replacement.instruction
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: /打开招乎群设置$/ }).click()
  await pending.getByText(code, { exact: true }).waitFor()
  assert.equal(bindings.size, 3)
  Object.assign(replacement, { state: "active", conversationKey: originalGrant.conversationKey, peerLabel: source.title })
  const success = page.getByRole("dialog", { name: "群聊已接入" })
  await success.getByText(source.title, { exact: true }).waitFor()
  await success.getByRole("button", { name: "打开群对话", exact: true }).click()
  await success.waitFor({ state: "hidden" })
  const restored = await page.evaluate(async id => (await window.api.bots.snapshot()).imConversations.find(row => row.bindingId === id), replacement.id)
  assert.equal(restored.threadId, source.threadId)
  assert.equal(restored.groupScopeId, source.groupScopeId)
  const restoredWorks = await app.evaluate((_e, args) => globalThis.__groupDemo.host.imConversationWorks(...args).items.map(work => work.id), [bot.id, restored.id])
  assert.ok(restoredWorks.includes(copiedCodeTask.id))
  assert.equal(bindings.get(nativeGroups[0].bindingId).state, "active")
  console.log("GROUP CONNECTION PASS: scoped revoke, resume pending instruction, same thread and tasks")
  async function openPrivateImport() {
    await privateRow.click()
    await appDetails.getByRole("button", { name: "招乎接入", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("radio", { name: "招乎群聊", exact: true }).check()
    await dialog.getByRole("radio", { name: "从私聊带入内容", exact: true }).check()
    await dialog.getByText(/最近运行的 2 项任务/).waitFor()
    return dialog
  }
  async function activateImport(dialog, conversationKey, title) {
    const id = "demo-bind-" + (bindings.size + 1)
    await dialog.getByRole("button", { name: "复制接入指令", exact: true }).click()
    await dialog.getByRole("heading", { name: "在招乎群发送接入指令" }).waitFor()
    const grant = bindings.get(id)
    Object.assign(grant, { state: "active", conversationKey, peerLabel: title })
    delete grant.instruction
    const binding = await page.evaluate(async args => (await window.api.bots.im.list(args.botId)).items.find(b => b.id === args.id),
      { botId: bot.id, id })
    assert.equal(binding.localError, undefined)
    await dialog.getByRole("heading", { name: "群聊已接入" }).waitFor()
    await dialog.getByRole("button", { name: "打开群对话" }).click()
    const group = await page.evaluate(async id => (await window.api.bots.snapshot()).imConversations.find(g => g.bindingId === id), id)
    assert.notEqual(group.threadId, bot.threadId)
    return { group, binding, grant }
  }
  const defaults = await openPrivateImport()
  assert.equal(await defaults.getByRole("button", { name: "高级设置" }).getAttribute("aria-expanded"), "false")
  const { group: defaultGroup, binding: imported } = await activateImport(defaults, "default-import-group", "最近任务群")
  assert.equal(imported.copiedPrivateHistory, true)
  assert.equal(imported.copiedWorkCount, 2)
  const defaultWorks = await app.evaluate((_e, args) => globalThis.__groupDemo.host.imConversationWorks(...args).items, [bot.id, defaultGroup.id])
  assert.deepEqual(defaultWorks.map(w => w.title).sort(), [privateCodeTask.title, unselected.title].sort())
  assert.equal(await readFile(join(defaultWorks.find(w => w.title === unselected.title).workspace.path, otherFilename), "utf8"), "个人备忘")
  const defaultFiles = join(profile, "bots", "workspaces", "mock-" + defaultGroup.groupScopeId, "带入的文件", "私聊工作空间")
  assert.deepEqual(await readFile(join(defaultFiles, "附件.bin")), Buffer.from([0, 127, 255, 17]))
  console.log("DEFAULT IMPORT PASS: private history, visible workspace files, both recently executed work directories and a separate group thread")
  const historyOnly = await openPrivateImport()
  await historyOnly.getByRole("button", { name: "高级设置" }).click()
  await historyOnly.getByRole("button", { name: "清空已选任务" }).click()
  await historyOnly.getByRole("checkbox", { name: "私聊工作区文件" }).uncheck()
  await historyOnly.getByText(/聊天记录只保留文字/).waitFor()
  const history = await activateImport(historyOnly, "history-only-group", "仅带记录群")
  assert.equal(history.binding.copiedPrivateHistory, true)
  assert.equal(history.binding.copiedWorkCount, 0)
  assert.equal(history.binding.copiedWorkspaceFileCount ?? 0, 0)
  const historyWorkspace = join(profile, "bots", "workspaces", "mock-" + history.group.groupScopeId)
  await assert.rejects(lstat(join(historyWorkspace, "带入的文件", "私聊工作空间", "附件.bin")), { code: "ENOENT" })
  askGroup(history.grant, "history-only-check", 1, question)
  await until(() => replies.some(r => r.conversationKey === history.grant.conversationKey && r.message.content === timed),
    "只带记录的群能根据私聊历史回答")
  await idle()
  console.log("HISTORY ONLY PASS: group answers using private chat history with no imported files or tasks")
  const hostErrors = await app.evaluate(() => globalThis.__groupDemo.failures)
  assert.deepEqual(hostErrors, [])
  assert.deepEqual(errors, [])
  await writeFile(
    join(run, "result.json"),
    JSON.stringify(
      {
        name,
        seed,
        question,
        groups: receiptRows,
        priorMessageInModelRequest: modelCalls.filter((x) => x.question).map((x) => x.prior),
        laterPrivateMessageInModelRequest: modelCalls.filter((x) => x.question).map((x) => x.later),
        chatDeliveries,
        groupDeliveries: replies.length,
        groupReconnect: { sameThread: true, retainedTask: true, instructionRestored: true, otherGroupConnected: true },
        ...(process.env.BOT_GROUP_RECALL_CASE === "1" && { scopedRecall: modelCalls.filter(call => call.recallIds).map(call => call.recallIds) }),
        originalTaskKept: true,
        privateSchedules: privateState.scheduleWorkIds.length,
        groupSchedules: 0,
        hostErrors
      },
      null,
      2
    )
  )
  console.log("演示完成")
  await app.close()
}
main()
  .catch(async (e) => {
    console.error(e.stack)
    if (page && !page.isClosed()) {
      console.error("可见界面：", (await page.locator("body").innerText()).slice(-4400))
      await page.screenshot({ path: join(run, "last-screen.png") }).catch(() => {})
    }
    console.error(
      "模拟服务摘要",
      JSON.stringify({
        bindings: [...bindings.values()].map(({ instruction, ...b }) => b),
        modelCalls,
        replies: replies.map((r) => ({ key: r.conversationKey, text: r.message?.content })),
        errors
      })
    )
    if (app) await app.close().catch(() => {})
    process.exitCode = 1
  })
  .finally(() => {
    for (const s of gateway?.clients || []) s.terminate()
    gateway?.close()
    provider?.close()
  })
