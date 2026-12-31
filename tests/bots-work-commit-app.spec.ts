/** Real desktop, runtime, Git and Bot IM ingress with a loopback model and a fake gateway transport. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { _electron } from "playwright"
import { botTestAppOutput } from "./support/bot-test-app"
import { openBotChats } from "./support/open-bot-chats.cjs"
import { waitForBotAppState, settleBotTestIntroduction } from "./support/bot-app-state"

async function main() {
  const out = botTestAppOutput()
  const profile = await mkdtemp(join(tmpdir(), "work-commit-app-"))
  const artifact = await mkdtemp(join(out, "artifacts/work-commit-"))
  const results: string[] = [],
    errors: string[] = []
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  let workId = "",
    seq = 0
  const model = createServer(async (req, res) => {
    try {
      let raw = ""
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      const history = body.messages as { role: string; content: unknown; tool_calls?: unknown[] }[]
      const user = [...history]
        .reverse()
        .find(
          (m) =>
            m.role === "user" &&
            !/^(?:<bot_reply_reminder>|\[\[CMB_TURN_COMPLETION_GATE_V1:)/.test(String(m.content))
        )
      const text = String(user?.content ?? "")
      const tools = (body.tools ?? []).map((t: any) => t.function.name)
      const report = /<bot_runtime_context event="task_result/.test(text)
      const main = tools.includes("bot_work_create")
      const issued = history.slice(history.lastIndexOf(user!) + 1).some((m) => m.tool_calls?.length)
      let content = "收到。",
        call: { name: string; args: object } | undefined
      if (/memory curation agent/.test(String(history[0]?.content)))
        content = '{"operations":[],"memory_md":""}'
      else if (report) content = "任务处理完毕。"
      else if (main && text.includes("START_GROUP") && !issued)
        call = {
          name: "bot_work_create",
          args: {
            requestKey: "commit-work",
            title: "群提交验收",
            goal: "WORK_GROUP 请提交 note.txt。",
            contextMessageIds: []
          }
        }
      else if (main && text.includes("REVISE_GROUP") && !issued)
        call = {
          name: "bot_work_send",
          args: {
            requestKey: "skip-commit",
            workId,
            message: "GROUP_NEXT 我自己提交，请继续检查。",
            finishTurn: true
          }
        }
      else if (!main && /GROUP_NEXT|LOCAL_NEXT/.test(text)) {
        assert.ok(
          history.some((m) => m.role === "tool" && String(m.content).includes("本次未提交")),
          "missing actual declined tool receipt"
        )
        content = "按新要求继续，提交留给你。"
      } else if (!main && /WORK_GROUP|WORK_LOCAL|WORK_CONFIRM|WORK_CLOSE/.test(text) && !issued)
        call = { name: "execute", args: { command: 'git commit -m "fix: example" -- note.txt' } }
      const id = "fixture-" + ++seq
      const tool = call && {
        id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) }
      }
      const finish = tool ? "tool_calls" : "stop"
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        for (const [delta, reason] of [
          [tool ? { tool_calls: [{ index: 0, ...tool }] } : { content }, null],
          [{}, finish]
        ])
          res.write(
            "data: " +
              JSON.stringify({
                id,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta, finish_reason: reason }]
              }) +
              "\n\n"
          )
        res.end("data: [DONE]\n\n")
      } else {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            id,
            choices: [
              {
                index: 0,
                message: tool
                  ? { role: "assistant", tool_calls: [tool] }
                  : { role: "assistant", content },
                finish_reason: finish
              }
            ]
          })
        )
      }
    } catch (error) {
      errors.push(String(error))
      res.writeHead(500).end()
    }
  })
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  async function repository(dir: string) {
    await mkdir(dir, { recursive: true })
    assert.ok(
      !relative(await realpath(profile), await realpath(dir))
        .split(sep)
        .includes("..")
    )
    git(dir, "init", "-q")
    git(dir, "config", "user.name", "Fixture")
    git(dir, "config", "user.email", "fixture@example.invalid")
    git(dir, "config", "commit.gpgsign", "false")
    git(dir, "config", "core.hooksPath", join(profile, "empty-hooks"))
    await writeFile(join(dir, "note.txt"), "original\n")
    git(dir, "add", "--", "note.txt")
    git(dir, "commit", "-qm", "initial")
    await writeFile(join(dir, "note.txt"), "revised\n")
    return git(dir, "rev-parse", "HEAD")
  }
  try {
    await new Promise<void>((done) => model.listen(0, "127.0.0.1", done))
    const binary = createRequire(import.meta.url)("electron") as string
    const env = Object.fromEntries(
      ["PATH", "HOME", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TMPDIR"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]!])
    )
    app = await _electron.launch({
      executablePath: binary,
      args: [join(out, "main/index.js"), "--user-data-dir=" + join(profile, "electron")],
      env: {
        ...env,
        CMB_COWORK_AGENT_HOME: join(profile, "agent"),
        CMB_TASK_CARDS_MOCK: "1",
        CMB_E2E_DISABLE_GPU: "1",
        HTTP_PROXY: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "localhost,127.0.0.1",
        NODE_USE_ENV_PROXY: "1"
      }
    })
    await app.context().addInitScript("globalThis.__name = x => x")
    await app
      .context()
      .route(/^https?:/, (r) =>
        new URL(r.request().url()).hostname === "127.0.0.1" ? r.continue() : r.abort()
      )
    const page = await app.firstWindow()
    page.setDefaultTimeout(20000)
    page.on("pageerror", (e) => errors.push(e.message))
    await page.getByText("新任务", { exact: true }).first().waitFor()
    app
      .process()
      .stdout?.on(
        "data",
        (chunk) => void writeFile(join(artifact, "desktop.log"), chunk, { flag: "a" })
      )
    app
      .process()
      .stderr?.on(
        "data",
        (chunk) => void writeFile(join(artifact, "desktop.log"), chunk, { flag: "a" })
      )
    const bot = await page.evaluate(
      async (url) => {
        const api = window.api
        await api.models.setCustomConfig({
          id: "commit-test",
          name: "Commit fixture",
          model: "fixture",
          baseUrl: url,
          apiKey: "synthetic-only",
          maxTokens: 64000,
          maxOutputTokens: 2048
        })
        await api.models.setDefault("custom:commit-test")
        await api.sandbox.setYoloMode(true)
        return api.bots.create({
          name: "提交验收助手",
          instructions: "按用户要求修改提交。",
          modelRef: "custom:commit-test",
          color: "#168e87"
        })
      },
      "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1"
    )
    await settleBotTestIntroduction(page, bot.id)
    await openBotChats(page)
    await page.getByText(bot.name, { exact: true }).first().click()
    const modal = page.getByRole("dialog", { name: "Agent 请求提交" })
    const approval = async (thread: string) => {
      await waitForBotAppState(
        page,
        async (id) =>
          (await window.api.sandbox.getPendingApprovals(id)).some(
            (a: any) => a.operation === "git_commit"
          ),
        thread,
        { timeout: 30000 }
      )
      return page.evaluate(
        async (id) =>
          (
            (await window.api.sandbox.getPendingApprovals(id)) as {
              id: string
              operation: string
            }[]
          ).find((a) => a.operation === "git_commit")!.id,
        thread
      )
    }
    const localDir = join(profile, "repo")
    const base = await repository(localDir)
    const createLocal = (title: string, goal: string) =>
      page.evaluate(
        async ({ botId, dir, title, goal }) =>
          window.api.bots.works!.create({
            botId,
            operationId: crypto.randomUUID(),
            title,
            goal,
            workspace: { kind: "directory", path: dir }
          }),
        { botId: bot.id, dir: localDir, title, goal }
      )
    const local = await createLocal("本机提交验收", "WORK_LOCAL 请提交 note.txt。")
    const requestId = await approval(local.work.threadId)
    assert.equal(await modal.count(), 0)
    await page.getByRole("button", { name: "进入任务：本机提交验收", exact: true }).click()
    await modal.waitFor()
    const task = page.locator('[data-chat-thread-id="' + local.work.threadId + '"]')
    await task.waitFor()
    assert.equal(await task.locator("[data-control-state]").count(), 0)
    const editor = task.locator("form textarea, form [contenteditable=true]").last()
    await editor.fill("LOCAL_NEXT 由我提交，继续检查。")
    assert.ok(await modal.isVisible(), "typing a draft should keep the commit pending")
    await editor.press("Enter")
    await modal.waitFor({ state: "detached" })
    await task.getByText("按新要求继续，提交留给你。", { exact: true }).first().waitFor()
    const stale = await page.evaluate(
      ({ threadId, requestId }) =>
        window.api.workspace.commitWorktree(threadId, "stale", ["note.txt"], {
          agentInitiated: true,
          approvalRequestId: requestId
        }),
      { threadId: local.work.threadId, requestId }
    )
    assert.equal(stale.success, false)
    assert.equal(git(localDir, "rev-parse", "HEAD"), base)
    assert.equal(git(localDir, "diff", "--cached", "--name-only"), "")
    results.push(
      "App pending form visible without takeover; draft preserved; new input resumed original work; stale submission rejected, HEAD/index unchanged"
    )
    console.log("PASS", results.at(-1))

    for (const [title, button] of [["取消提交验收", "取消提交"], ["关闭窗口验收", "Close"]]) {
      const closed = await createLocal(title, "WORK_CLOSE 请提交 note.txt。")
      await approval(closed.work.threadId)
      await page.getByRole("button", { name: `进入任务：${title}`, exact: true }).click()
      await modal.getByRole("button", { name: button, exact: true }).click()
      await modal.waitFor({ state: "detached" })
      await waitForBotAppState(
        page,
        async (id) =>
          (await window.api.bots.snapshot()).tasks.some(
            (t) => t.id === id && t.state === "completed"
          ),
        closed.task.id
      )
      assert.equal(git(localDir, "rev-parse", "HEAD"), base)
      assert.equal(git(localDir, "diff", "--cached", "--name-only"), "")
      results.push(`Closing the Bot-owned task form via ${button} resumed execution without committing`)
      console.log("PASS", results.at(-1))
    }

    // Confirm a new form for real in the disposable repo.
    const confirmed = await createLocal("确认提交验收", "WORK_CONFIRM 请提交 note.txt。")
    await approval(confirmed.work.threadId)
    await page.getByRole("button", { name: "进入任务：确认提交验收", exact: true }).click()
    await modal.waitFor()
    const picker = modal.getByRole("button", { name: "选择任务卡片", exact: true })
    if (await modal.getByRole("button", { name: "确认提交", exact: true }).isDisabled()) {
      await picker.click()
      const manual = page.getByPlaceholder(/手动输入|输入.*任务卡/)
      await manual.first().fill("TEST-001")
      await page.keyboard.press("Escape")
    }
    await modal.getByRole("button", { name: "确认提交", exact: true }).click()
    await modal.waitFor({ state: "detached" })
    assert.equal(git(localDir, "rev-list", "--count", base + "..HEAD"), "1")
    assert.equal(git(localDir, "status", "--porcelain", "--", "note.txt"), "")
    assert.equal(
      git(localDir, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"),
      "note.txt"
    )
    results.push("Explicit confirmation committed exactly once in disposable repo")
    console.log("PASS", results.at(-1))

    await app.evaluate(
      async ({ BrowserWindow }, { entry, botId }) => {
        ;(globalThis as any).__name = (value: unknown) => value
        const load = process.getBuiltinModule("module")!.createRequire(entry)
        const { getLocalBotHost, BotImChannelService } = load(entry)
        const binding = {
          id: "group",
          botId,
          kind: "group",
          label: "群测试",
          peerLabel: "提交验收群",
          state: "active",
          version: 1,
          conversationKey: "work-room",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600000).toISOString()
        }
        const permit = async () => ({
          status: "granted",
          expiresAt: new Date(Date.now() + 120000).toISOString(),
          leaseId: "lease"
        })
        const service = new BotImChannelService(
          {
            getStatus: () => ({ principalId: "tester" }),
            supportsBotChannel: () => true,
            supportsBotCards: () => true,
            supportsMarkdownReplies: () => false,
            botBindingCommand: async () => ({ items: [binding], before: null }),
            acquireBotPermit: permit,
            renewBotPermit: permit,
            sendAcknowledgement: async () => {},
            submitReply: async () => ({ state: "accepted" })
          },
          "test-realm",
          getLocalBotHost
        )
        service.start()
        await service.list(botId)
        let next = 0
        ;(globalThis as any).commitTestEvent = async (text: string) => {
          const id = "event-" + ++next
          await service.receive({
            route: {
              bindingId: binding.id,
              botId,
              kind: "group",
              label: "群测试",
              version: 1,
              senderId: "member"
            },
            event: {
              schemaVersion: 1,
              eventId: id,
              platformMessageId: id,
              principalId: "tester",
              conversationKey: "work-room",
              conversationSeq: next,
              message: { type: "text", text },
              occurredAt: new Date().toISOString(),
              redelivered: false,
              lease: { id: "lease", expiresAt: new Date(Date.now() + 120000).toISOString() }
            }
          })
        }
        for (const w of BrowserWindow.getAllWindows()) w.webContents.setBackgroundThrottling(false)
      },
      { entry: join(out, "main/bots-app-e2e.js"), botId: bot.id }
    )
    const im = (text: string) =>
      app!.evaluate(async (_, value) => (globalThis as any).commitTestEvent(value), text)
    await im("HELLO_GROUP 打个招呼。")
    await waitForBotAppState(page, async () => {
      const s = await window.api.bots.snapshot()
      return s.tasks.some((t) => t.message.includes("HELLO_GROUP") && t.state === "completed")
    })
    const room = await page.evaluate(
      async () => (await window.api.bots.snapshot()).imConversations![0]
    )
    const groupDir = (await page.evaluate(
      async (id) => (await window.api.threads.get(id))!.metadata.workspacePath,
      room.threadId
    )) as string
    const groupHead = await repository(groupDir)
    await im("START_GROUP 新建一项任务，提交示例改动。")
    await waitForBotAppState(page, async () =>
      (await window.api.bots.snapshot()).tasks.some(
        (t) => t.workId && t.message.includes("WORK_GROUP")
      )
    )
    const groupTask = await page.evaluate(
      async () =>
        (await window.api.bots.snapshot()).tasks.find(
          (t) => t.workId && t.message.includes("WORK_GROUP")
        )!
    )
    workId = groupTask.workId!
    const groupRequest = await approval(groupTask.threadId)
    await im("STATUS_GROUP 只问进度。")
    await waitForBotAppState(page, async () =>
      (await window.api.bots.snapshot()).tasks.some(
        (t) => t.message.includes("STATUS_GROUP") && t.state === "completed"
      )
    )
    assert.equal(await approval(groupTask.threadId), groupRequest)
    await page.getByText("提交验收群", { exact: true }).first().click()
    await page.getByRole("button", { name: "进入任务：群提交验收", exact: true }).click()
    await modal.waitFor()
    await im("REVISE_GROUP 这项任务由我自己提交，继续检查。")
    await modal.waitFor({ state: "detached" })
    await waitForBotAppState(
      page,
      async (id) => {
        const tasks = (await window.api.bots.snapshot()).tasks
        return (
          tasks.some((t) => t.id === id && t.state === "completed") &&
          tasks.some((t) => t.injectedInto === id && t.state === "completed")
        )
      },
      groupTask.id
    )
    const revisions = await page.evaluate(
      async (id) => (await window.api.bots.snapshot()).tasks.filter((t) => t.injectedInto === id),
      groupTask.id
    )
    assert.equal(revisions.length, 1)
    assert.equal(revisions[0].threadId, groupTask.threadId)
    assert.notEqual(revisions[0].mockSource?.eventId, groupTask.mockSource?.eventId)
    assert.equal(git(groupDir, "rev-parse", "HEAD"), groupHead)
    assert.equal(git(groupDir, "diff", "--cached", "--name-only"), "")
    assert.deepEqual(errors, [])
    results.push(
      "Zhaohu group query kept form pending; separate targeted event through bot_work_send closed it; original run consumed exactly one revision, no Git write"
    )
    console.log("PASS", results.at(-1))
  } finally {
    await writeFile(join(artifact, "results.json"), JSON.stringify({ results, errors }, null, 2))
    await app?.close()
    model.closeAllConnections()
    model.close()
    await rm(profile, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
