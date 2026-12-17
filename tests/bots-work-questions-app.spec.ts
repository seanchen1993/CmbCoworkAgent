/** Real Electron, Bot runs and question registry. Only the model and IM transport use fixtures. */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron } from "playwright"
import { botTestAppOutput } from "./support/bot-test-app"
import { waitForBotAppState, settleBotTestIntroduction } from "./support/bot-app-state"

async function main() {
  const out = botTestAppOutput()
  const profile = await mkdtemp(join(tmpdir(), "bot-question-"))
  const receipts = new Map<string, Set<string>>()
  let seq = 0
  const model = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const { messages, tools, stream } = JSON.parse(raw)
    const user = messages.findLast(
      (m: any) => m.role === "user" && !String(m.content).startsWith("<bot_reply_reminder>")
    )
    const text = String(user?.content ?? "")
    const scope = text.match(/QUESTION_(LOCAL|A|B|NATIVE|DIRECT)\b/)?.[1]
    const mainBot = tools?.some((t: any) => t.function.name === "bot_work_create")
    const answered = messages.findLast(
      (m: any) => m.role === "tool" && String(m.content).includes('"answers"')
    )
    let content = "收到。"
    let tool: { name: string; args: object } | undefined
    if (/memory curation agent/.test(String(messages[0]?.content)))
      content = '{"operations":[],"memory_md":""}'
    else if (
      scope &&
      (!mainBot || scope === "DIRECT") &&
      tools?.some((t: any) => t.function.name === "request_user_input")
    ) {
      if (answered) {
        const seen = receipts.get(scope) ?? new Set()
        seen.add(String(answered.content))
        receipts.set(scope, seen)
        content = "已按你的选择继续处理。"
      } else {
        tool = {
          name: "request_user_input",
          args: {
            questions: [
              {
                id: "format",
                header: "输出格式",
                question: scope + " 需要哪些格式？",
                allowMultiple: true,
                options: [
                  { label: "表格", description: "对照数据" },
                  { label: "正文", description: "阅读结论" }
                ]
              },
              {
                id: "note",
                header: "说明",
                question: "还需补充什么？",
                options: [{ label: "无需补充", description: "" }]
              }
            ]
          }
        }
      }
    }
    const id = "fixture-" + ++seq
    const call = tool && {
      id,
      type: "function",
      function: { name: tool.name, arguments: JSON.stringify(tool.args) }
    }
    const finish_reason = call ? "tool_calls" : "stop"
    if (stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      for (const choice of [
        {
          delta: call ? { tool_calls: [{ index: 0, ...call }] } : { content },
          finish_reason: null
        },
        { delta: {}, finish_reason }
      ])
        res.write(
          "data: " +
            JSON.stringify({
              id,
              object: "chat.completion.chunk",
              choices: [{ index: 0, ...choice }]
            }) +
            "\n\n"
        )
      res.end("data: [DONE]\n\n")
    } else
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          id,
          choices: [
            {
              index: 0,
              message: { role: "assistant", ...(call ? { tool_calls: [call] } : { content }) },
              finish_reason
            }
          ]
        })
      )
  })
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  try {
    await new Promise<void>((done) => model.listen(0, "127.0.0.1", done))
    const env = Object.fromEntries(
      ["HOME", "PATH", "TMPDIR", "WINDIR", "SystemRoot", "COMSPEC", "PATHEXT"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]!])
    )
    const launch = () =>
      _electron.launch({
        executablePath: createRequire(import.meta.url)("electron") as string,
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
    app = await launch()
    await app.context().addInitScript("globalThis.__name = x => x")
    await app.context().route(/^https?:/, (route) => route.abort())
    const page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    await page.getByText("新任务", { exact: true }).first().waitFor()
    const bot = await page.evaluate(
      async (url) => {
        await window.api.models.setCustomConfig({
          id: "question-test",
          name: "Question fixture",
          model: "fixture",
          baseUrl: url,
          apiKey: "synthetic-only",
          maxTokens: 64000,
          maxOutputTokens: 2048
        })
        await window.api.models.setDefault("custom:question-test")
        return window.api.bots.create({
          name: "问答验收助手",
          instructions: "",
          modelRef: "custom:question-test",
          color: "#168e87"
        })
      },
      "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1"
    )
    await settleBotTestIntroduction(page, bot.id)
    await app.evaluate(
      async ({ BrowserWindow }, { entry, botId }) => {
        ;(globalThis as any).__name = (x: unknown) => x
        const load = process.getBuiltinModule("module")!.createRequire(entry)
        const { getLocalBotHost, BotImChannelService } = load(entry)
        const until = () => new Date(Date.now() + 600000).toISOString()
        const bindings = ["A", "B"].map((id) => ({
          id,
          botId,
          kind: "group",
          label: "问答" + id + "组",
          peerLabel: "问答" + id + "组",
          state: "active",
          version: 1,
          conversationKey: "question-room-" + id,
          createdAt: new Date().toISOString(),
          expiresAt: until()
        }))
        const permit = async () => ({ status: "granted", expiresAt: until(), leaseId: "lease" })
        const service = new BotImChannelService(
          {
            getStatus: () => ({ principalId: "tester" }),
            supportsBotChannel: () => true,
            supportsBotCards: () => true,
            supportsMarkdownReplies: () => false,
            botBindingCommand: async () => ({ items: bindings, before: null }),
            acquireBotPermit: permit,
            renewBotPermit: permit,
            sendAcknowledgement: async () => {},
            submitReply: async () => ({ state: "accepted" })
          },
          "question-test",
          getLocalBotHost
        )
        service.start()
        await service.list(botId)
        for (const b of bindings)
          await service.receive({
            route: {
              bindingId: b.id,
              botId,
              kind: "group",
              label: b.label,
              version: 1,
              senderId: "member"
            },
            event: {
              schemaVersion: 1,
              eventId: "event-" + b.id,
              platformMessageId: "msg-" + b.id,
              principalId: "tester",
              conversationKey: b.conversationKey,
              conversationSeq: 1,
              message: { type: "text", text: "你好。" },
              occurredAt: new Date().toISOString(),
              redelivered: false,
              lease: { id: "lease", expiresAt: until() }
            }
          })
        ;(globalThis as any).askGroupDirect = () =>
          service.receive({
            route: {
              bindingId: "A",
              botId,
              kind: "group",
              label: bindings[0].label,
              version: 1,
              senderId: "member"
            },
            event: {
              schemaVersion: 1,
              eventId: "direct-question",
              platformMessageId: "direct-msg",
              principalId: "tester",
              conversationKey: bindings[0].conversationKey,
              conversationSeq: 2,
              message: { type: "text", text: "QUESTION_DIRECT 请询问格式和说明。" },
              occurredAt: new Date().toISOString(),
              redelivered: false,
              lease: { id: "lease-direct", expiresAt: until() }
            }
          })
        for (const w of BrowserWindow.getAllWindows()) w.webContents.setBackgroundThrottling(false)
      },
      { entry: join(out, "main/bots-app-e2e.js"), botId: bot.id }
    )
    const cases = await page.evaluate(async (botId) => {
      const rooms = (await window.api.bots.snapshot()).imConversations!
      return Promise.all(
        ["LOCAL", "A", "B"].map(async (label) => {
          const room = rooms.find((r) => r.title === "问答" + label + "组")
          if (label !== "LOCAL" && !room) throw Error("Missing group " + label)
          const result = await window.api.bots.works!.create({
            botId,
            operationId: "ask-" + label,
            title: "核对输出",
            goal: "QUESTION_" + label + " 请询问格式和说明。",
            ...(room ? { imConversationId: room.id } : {})
          })
          return {
            label,
            groupId: room?.id,
            roomName: room?.title,
            workId: result.work.id,
            threadId: result.work.threadId,
            taskId: result.task.id
          }
        })
      )
    }, bot.id)
    await waitForBotAppState(
      page,
      async (rows) => {
        for (const { threadId } of rows)
          if (!(await window.api.userInput.getPending(threadId))) return false
        return true
      },
      cases,
      { timeout: 45000 }
    )
    console.log("PASS three live tool requests in their original threads")
    const openBots = async () => {
      await page.getByText("Bots", { exact: true }).first().click()
      await page.getByRole("group", { name: "视图切换" }).getByRole("button", { name: /^Bots/ }).click()
    }
    await openBots()
    const enter = async (name: string) => {
      await page.getByText(name, { exact: true }).first().click()
    }
    const area = page.locator("main.bots-conversation")
    const questions = area.locator('section[aria-label="待处理事项"] button[data-kind="question"]')
    for (const row of [cases[1], cases[0], cases[2]]) {
      const { label, roomName, groupId, taskId } = row
      await enter(roomName ?? bot.name)
      if (label === "LOCAL") {
        await page.reload()
        await openBots()
        await enter(bot.name)
      }
      const pending = await page.evaluate(
        async (arg) => window.api.bots.works!.pendingQuestions!(arg.botId, arg.groupId),
        { botId: bot.id, groupId }
      )
      assert.deepEqual(
        pending.map((p) => p.taskId),
        [taskId],
        label + " scoped pending questions"
      )
      if (label === "A" && pending[0]?.kind === "question") {
        const refused = await page.evaluate(
          async ({ botId, taskId, requestId, otherGroup }) => {
            try {
              await window.api.bots.works!.answerQuestion!(
                botId,
                taskId,
                { requestId, answers: {}, ignored: true },
                otherGroup
              )
            } catch {
              return true
            }
            return false
          },
          {
            botId: bot.id,
            taskId,
            requestId: pending[0].request.requestId,
            otherGroup: cases[2].groupId
          }
        )
        assert.ok(refused, "other group must not answer the active request")
      }
      await questions.filter({ hasText: label + " 需要哪些格式" }).waitFor()
      assert.equal(await questions.count(), 1)
      assert.equal(
        await area.locator(".bot-task-attention-title").filter({ hasText: "核对输出" }).count(),
        0
      )
      let opener = questions
      if (label === "B") {
        const preview = page.getByRole("button", { name: "预览任务：核对输出", exact: true })
        if (!(await preview.isVisible()))
          await page.getByRole("button", { name: /打开详情/ }).click()
        await preview.click()
        opener = page.locator(".bot-work-preview-content button[data-kind=question]")
      }
      const theme = label === "B" ? "dracula-dark" : "codex-light"
      await page.evaluate((theme) => {
        const value = JSON.stringify({
          mode: theme === "dracula-dark" ? "dark" : "light",
          lightTheme: "codex-light",
          darkTheme: "dracula-dark"
        })
        localStorage.setItem("cmb:theme-settings", value)
        window.dispatchEvent(
          new StorageEvent("storage", { key: "cmb:theme-settings", newValue: value })
        )
      }, theme)
      await page.locator(`html[data-theme="${theme}"]`).waitFor()
      await opener.click()
      const dialog = page.getByRole("dialog", { name: "核对输出", exact: true }).last()
      await dialog.getByRole("button", { name: /表格.*对照数据/ }).click()
      if (label === "B") assert.ok(await page.locator(".bot-work-preview").isVisible(), "在问答弹窗内操作须保留任务预览")
      if (label !== "B") await dialog.getByRole("button", { name: /正文.*阅读结论/ }).click()
      assert.equal(
        await dialog
          .locator(".bot-question-card")
          .evaluate((el) => getComputedStyle(el).getPropertyValue("--bot-text").trim()),
        label === "B" ? "#f5f5f5" : "#1c1c1c"
      )
      await dialog.getByRole("button", { name: "继续回答下一题" }).click()
      await dialog.getByRole("textbox", { name: "自定义回答" }).fill(label + " 的说明")
      await dialog.getByRole("button", { name: "提交回答" }).click()
      await waitForBotAppState(
        page,
        async ({ taskId, threadId }) =>
          (await window.api.bots.snapshot()).tasks.some(
            (t) => t.id === taskId && t.state === "completed"
          ) && (await window.api.userInput.getPending(threadId)) === null,
        row
      )
      assert.equal(receipts.get(label)?.size, 1)
      const receipt = [...receipts.get(label)!][0]
      assert.ok(
        receipt.includes(label + " 的说明") &&
          receipt.includes("表格") &&
          (label === "B" || receipt.includes("正文"))
      )
      console.log(
        "PASS",
        label,
        label === "B" ? "preview" : "main",
        "answered and resumed original task",
        groupId ? "group" : "private"
      )
    }
    // Check the original independent thread while the Bot still owns its composer.
    await enter(bot.name)
    const native = await page.evaluate(
      async (botId) =>
        window.api.bots.works!.create({
          botId,
          operationId: "ask-native",
          title: "原任务核验",
          goal: "QUESTION_NATIVE 请询问格式和说明。"
        }),
      bot.id
    )
    await questions.filter({ hasText: "NATIVE 需要哪些格式" }).waitFor()
    const taskRow = page.locator(`[data-work-id="${native.work.id}"]`)
    if (!(await taskRow.isVisible())) await page.getByRole("button", { name: "打开详情" }).click()
    await taskRow.locator(".bot-work-open-action").click()
    const taskView = page.locator(`[data-chat-thread-id="${native.work.threadId}"]`)
    const nativeForm = taskView.locator(".bot-question-input")
    await nativeForm.getByRole("button", { name: /表格.*对照数据/ }).click()
    await nativeForm.getByRole("button", { name: "继续回答下一题" }).click()
    await nativeForm.getByRole("button", { name: /^无需补充$/ }).click()
    await nativeForm.waitFor({ state: "detached" })
    await waitForBotAppState(
      page,
      async (id) =>
        (await window.api.bots.snapshot()).tasks.some(
          (t) => t.id === id && t.state === "completed"
        ),
      native.task.id
    )
    assert.equal(receipts.get("NATIVE")?.size, 1)
    console.log("PASS managed independent task form answered without taking control")
    await enter(cases[1].roomName!)
    await app.evaluate(async () => (globalThis as any).askGroupDirect())
    const groupForm = area.locator(".bot-question-input")
    await groupForm.getByText(/DIRECT 需要哪些格式/).waitFor()
    await groupForm.getByRole("button", { name: /正文.*阅读结论/ }).click()
    await groupForm.getByRole("button", { name: "继续回答下一题" }).click()
    await groupForm.getByRole("textbox", { name: "自定义回答" }).fill("原群内的自定义答案")
    await groupForm.getByRole("button", { name: "提交回答" }).click()
    await groupForm.waitFor({ state: "detached" })
    await waitForBotAppState(page, async () =>
      (await window.api.bots.snapshot()).tasks.some(
        (t) => !t.workId && t.message.includes("QUESTION_DIRECT") && t.state === "completed"
      )
    )
    assert.equal(receipts.get("DIRECT")?.size, 1)
    console.log("PASS original group question with custom input on its default App transcript")
    const interrupted = await page.evaluate(
      async (botId) =>
        window.api.bots.works!.create({
          botId,
          operationId: "ask-at-exit",
          title: "退出时待回答",
          goal: "QUESTION_LOCAL 请询问格式和说明。"
        }),
      bot.id
    )
    await waitForBotAppState(
      page,
      async (thread) => Boolean(await window.api.userInput.getPending(thread)),
      interrupted.work.threadId
    )
    await app.close()
    app = undefined
    app = await launch()
    const reopened = await app.firstWindow()
    await reopened.getByText("新任务", { exact: true }).first().waitFor()
    const restored = await reopened.evaluate(
      async ({ botId, threadId, taskId }) => ({
        state: (await window.api.bots.snapshot()).tasks.find((task) => task.id === taskId)?.state,
        request: await window.api.userInput.getPending(threadId),
        forwarded: (await window.api.bots.works!.pendingQuestions!(botId)).filter(
          (item) => item.taskId === taskId
        )
      }),
      { botId: bot.id, threadId: interrupted.work.threadId, taskId: interrupted.task.id }
    )
    assert.ok(["interrupted", "cancelled"].includes(restored.state ?? ""), JSON.stringify(restored))
    assert.equal(restored.request, null)
    assert.deepEqual(restored.forwarded, [])
    console.log("PASS app restart closed old question; original task state =", restored.state)
  } finally {
    try {
      await app?.close()
    } finally {
      model.closeAllConnections()
      model.close()
      await rm(profile, { recursive: true, force: true })
    }
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
