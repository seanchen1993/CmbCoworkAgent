import { openBotChats } from "./support/open-bot-chats.cjs"
import { waitForBotAppState } from "./support/bot-app-state"
/** M05-06 only: real App/Host/Thread/Runtime, independent output/profile and localhost model. */
import assert from "node:assert/strict"
import { botTestAppOutput } from "./support/bot-test-app"
import { createServer } from "node:http"
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { _electron } from "playwright"

async function main() {
  const root = resolve("."),
    out = botTestAppOutput(),
    dir = await mkdtemp(join(tmpdir(), "m05-06-link-app-"))
  const originalWorkspace = join(dir, "original-workspace"),
    otherWorkspace = join(dir, "different-global-workspace")
  await mkdir(originalWorkspace, { recursive: true })
  await mkdir(otherWorkspace, { recursive: true })
  await writeFile(
    join(originalWorkspace, "existing.md"),
    "# Existing material\n\nOriginal workspace content.\n"
  )
  await writeFile(join(otherWorkspace, "existing.md"), "Unrelated workspace content.\n")
  const calls: Array<{ path: string; user: string; all: string }> = [],
    errors: string[] = []
  const server = createServer(async (req, res) => {
    try {
      let raw = ""
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw),
        messages = body.messages ?? []
      const last = messages.findLast((m: any) => m.role === "user" &&
        !String(m.content).trimStart().startsWith("<bot_reply_reminder>"))
      const user = typeof last?.content === "string" ? last.content :
        (last?.content ?? []).map((part: any) => part.text ?? "").join("\n")
      const all = JSON.stringify(messages)
      calls.push({ path: req.url ?? "", user, all })
      const reporting = /<bot_runtime_context event="task_result(?:_review)?">/.test(user)
      let reply = "本机对话可用。"
      if (reporting) {
        const result = JSON.parse(user.split("\n\n<bot_runtime_context")[0])
        const review = result.kind === "host_work_result"
        if (review) assert.ok(body.tools.some((t: any) => t.function.name === "bot_work_result_read"))
        else assert.equal(body.tool_choice, "none")
        const request = JSON.stringify(review ? result.requests : result.requestContext.messages)
        const text = review ? result.outcome.text : result.result
        const expected = text.includes("LINK_CHAT_REPLY")
          ? "LINK_MODIFY_FROM_CHAT"
          : text.includes("LINK_BOT_REPLY")
            ? "LINK_MODIFY_FROM_BOT"
            : "LINK_NEW_WORK"
        assert.ok(
          request.includes(expected),
          "the report must carry the request from its actual source conversation"
        )
        reply = "LINK_RETURN：" + text
      } else if (user.startsWith("SCOPE RULES:")) {
        // Memory extraction may quote the preceding turn but does not execute it.
        reply = "[]"
      } else {
        if (user.includes("LINK_INITIAL"))
          reply = "LINK_INITIAL_REPLY：已保留既有讨论，可以继续修改。"
        if (user.includes("LINK_MODIFY_FROM_BOT")) {
          assert.ok(all.includes("LINK_INITIAL_REPLY"))
          reply = "LINK_BOT_REPLY：已从 Bot 入口继续同一段讨论。"
        }
        if (user.includes("LINK_MODIFY_FROM_CHAT")) {
          assert.ok(all.includes("LINK_BOT_REPLY"))
          reply = "LINK_CHAT_REPLY：两个入口使用同一会话。"
        }
        if (user.startsWith("LINK_COMPLETED_FOLLOWUP")) {
          assert.ok(all.includes("LINK_CHAT_REPLY"))
          reply = "LINK_FOLLOWUP_REPLY：刚才讨论的是两个入口共享的会话。"
        }
        if (user.includes("LINK_NEW_WORK")) reply = "LINK_NEW_REPLY：新任务也有同一个本机会话入口。"
        if (user.includes("LINK_UNLINKED")) reply = "LINK_UNLINKED_REPLY：普通会话继续保留。"
        if (user.includes("memory") && !user.includes("LINK_")) reply = "[]"
        if (user.includes("LINK_CONTROL_GOAL") && messages.some((message: any) =>
          message.role === "system" && String(message.content).startsWith("You are a strict evaluator for an autonomous coding agent goal.")))
          reply = JSON.stringify({ verdict: "blocked", blocker_type: "other", reason: "等待核对。" })
      }
      const linkedTurn = !reporting && /^LINK_(MODIFY_FROM_BOT|MODIFY_FROM_CHAT|COMPLETED_FOLLOWUP|NEW_WORK)/.test(user)
      const toolNames = (body.tools ?? []).map(
        (entry: { function: { name: string } }) => entry.function.name
      )
      if (linkedTurn) {
        assert.ok(
          !toolNames.includes("bot_work_create"),
          "a task must not offer recursive creation"
        )
        assert.ok(
          !toolNames.includes("bot_work_projects"),
          "a task must keep its assigned workspace"
        )
        assert.ok(all.includes("ALREADY inside independent task"))
      }
      const turnMessages = messages.slice(messages.lastIndexOf(last) + 1)
      const inspectFile =
        linkedTurn &&
        user.includes("LINK_MODIFY_FROM_CHAT") &&
        !turnMessages.some((entry: { role: string }) => entry.role === "tool")
      const reasoning = inspectFile
        ? "LINK_DETAIL_THOUGHT：先读取原目录的材料，再继续当前任务。"
        : undefined
      let toolCalls = inspectFile
        ? [
            {
              id: `link-read-${calls.length}`,
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ file_path: join(originalWorkspace, "existing.md") })
              }
            }
          ]
        : undefined
      if (linkedTurn && user.startsWith("LINK_NEW_WORK") &&
          !turnMessages.some((m: any) => m.role === "tool")) {
        assert.ok(toolNames.includes("bot_work_update"))
        toolCalls = [{
          id: "link-new-review",
          type: "function",
          function: { name: "bot_work_update", arguments: JSON.stringify({ status: "in_review", summary: reply }) }
        }]
      }
      if (!reporting && user.startsWith("LINK_HISTORY_QUERY")) {
        assert.ok(toolNames.includes("bot_work_search") && toolNames.includes("bot_work_read"))
        const linkedPrompt = user.split("Recent links: ")[1]
        assert.ok(linkedPrompt, "main Bot receives associated-work metadata without a task run")
        const workId = /"workId":"([^"]+)"/.exec(linkedPrompt)?.[1]
        assert.ok(workId)
        const receipts = turnMessages
          .filter((m: any) => m.role === "tool")
          .map((m: any) => JSON.parse(typeof m.content === "string" ? m.content :
            m.content.map((part: any) => part.text ?? "").join("\n")))
        for (const result of receipts) assert.equal(result.kind, "bot-work-receipt", result.error)
        const searched = receipts.find((r: any) => r.operation === "bot_work_search")
        const read = receipts.find((r: any) => r.operation === "bot_work_read")
        if (!searched)
          toolCalls = [
            {
              id: `history-search-${calls.length}`,
              type: "function",
              function: {
                name: "bot_work_search",
                arguments: JSON.stringify({ workId, query: "LINK_INITIAL" })
              }
            }
          ]
        else if (!read) {
          assert.ok(searched.receipt.entries.length)
          const original = searched.receipt.entries.find((e: any) => e.role === "user")
          toolCalls = [
            {
              id: `history-read-${calls.length}`,
              type: "function",
              function: {
                name: "bot_work_read",
                arguments: JSON.stringify({ workId, messageId: original.source.messageId })
              }
            }
          ]
        } else {
          assert.ok(read.receipt.entries.some((e: any) => e.text.includes("LINK_INITIAL_REPLY")))
          const original = read.receipt.entries.find((e: any) => e.role === "user")
          reply = `LINK_HISTORY_FOUND：原讨论已经保留。[查看原消息](${original.href})`
          toolCalls = undefined
        }
      }
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" })
        for (const [delta, finish_reason] of [
          [
            toolCalls
              ? {
                  reasoning_content: reasoning,
                  tool_calls: toolCalls.map((call) => ({ index: 0, ...call }))
                }
              : { content: reply },
            null
          ],
          [{}, toolCalls ? "tool_calls" : "stop"]
        ])
          res.write(
            `data: ${JSON.stringify({ id: `link-${calls.length}`, object: "chat.completion.chunk", model: "local-link", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
          )
        res.end("data: [DONE]\n\n")
      } else
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            id: `link-${calls.length}`,
            object: "chat.completion",
            model: "local-link",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: toolCalls ? null : reply,
                  ...(toolCalls ? { tool_calls: toolCalls, reasoning_content: reasoning } : {})
                },
                finish_reason: toolCalls ? "tool_calls" : "stop"
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
          })
        )
    } catch (error) {
      errors.push(String(error))
      console.error("Local link model fixture failed:", error)
      res.writeHead(500).end("fixture failure")
    }
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const address = server.address() as { port: number },
    binary = createRequire(import.meta.url)("electron") as string
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  const env: Record<string, string> = {}
  for (const key of ["HOME", "PATH", "Path", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"])
    if (process.env[key]) env[key] = process.env[key]!
  for (const key of [
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "TEMP",
    "TMP"
  ]) {
    env[key] = join(dir, key)
    await mkdir(env[key], { recursive: true })
  }
  Object.assign(env, {
    CMB_COWORK_AGENT_HOME: join(dir, "profile"),
    CMB_TASK_CARDS_MOCK: "1",
    CMB_E2E_DISABLE_GPU: "1",
    CMB_COWORK_TRACE_STORAGE_MODE: "plaintext",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    NODE_USE_ENV_PROXY: "1"
  })
  try {
    console.log("stage: isolated-launch", dir)
    app = await _electron.launch({
      executablePath: binary,
      args: [join(out, "main/index.js"), `--user-data-dir=${join(dir, "electron")}`],
      cwd: root,
      env,
      timeout: 60000
    })
    app
      .process()
      .stdout?.on("data", (chunk) => void writeFile(join(dir, "app.log"), chunk, { flag: "a" }))
    app
      .process()
      .stderr?.on("data", (chunk) => void writeFile(join(dir, "app.log"), chunk, { flag: "a" }))
    await app
      .context()
      .route(/^https?:/, (route) =>
        new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort()
      )
    const page = await app.firstWindow()
    page.setDefaultTimeout(30000)
    await page.addInitScript(() => {
      ;(globalThis as any).__name = (value: unknown) => value
    })
    page.on("pageerror", (error) => {
      errors.push(error.message)
      console.error("renderer", error.message)
    })
    await page.getByText("新任务", { exact: true }).first().waitFor()
    await page.evaluate(() => {
      ;(globalThis as any).__name = (value: unknown) => value
    })
    const setup = await page.evaluate(
      async ({ base, originalWorkspace, otherWorkspace }) => {
        const api = (window as any).api
        for (const [id, name, path] of [
          ["link-original", "Original fixture", "original"],
          ["link-default", "Bot default fixture", "default"]
        ])
          await api.models.setCustomConfig({
            id,
            name,
            baseUrl: `${base}/${path}/v1`,
            model: "local-link",
            apiKey: "synthetic-only",
            maxTokens: 64000,
            maxOutputTokens: 2048,
            enableThinking: true
          })
        await api.models.setDefault("custom:link-original")
        await api.models.setGoalSettings({ evaluatorModelId: "custom:link-original" })
        const bot = await api.bots.create({
          name: "会话关联专家",
          instructions: "使用原会话持续讨论。",
          color: "#168bea",
          modelRef: "custom:link-default"
        })
        const thread = await api.threads.create({
          title: "既有本机讨论",
          workspacePath: originalWorkspace,
          model: "custom:link-original",
          agentMode: "normal",
          memoryEnabled: true
        })
        const otherThread = await api.threads.create({
          title: "另一目录的独立会话",
          workspacePath: otherWorkspace,
          model: "custom:link-original",
          agentMode: "normal"
        })
        await api.workspace.set(undefined, otherWorkspace)
        return { bot, thread, otherThread }
      },
      { base: `http://127.0.0.1:${address.port}`, originalWorkspace, otherWorkspace }
    )
    await page.reload()
    await page.getByText("既有本机讨论", { exact: true }).first().click()
    const threadId = setup.thread.thread_id
    const chat = () => page.locator(`[data-chat-thread-id="${threadId}"]`)
    const editor = () => chat().locator('textarea, [role="textbox"][contenteditable="true"]').last()
    const fileChip = chat().getByRole("button", { name: "移除附件 existing.md", exact: true })
    const assertLinkedDraft = async () => {
      const workEditor = chat().locator(
        '[data-bot-owner-composer] [role="textbox"][contenteditable="true"]'
      )
      await workEditor.locator("[data-bot-attachment]").waitFor({ state: "attached" })
      assert.equal(await workEditor.textContent(), "LINK_RETAINED_DRAFT ")
    }
    const addExistingFile = async (text: string) => {
      await editor().fill(`${text} @existing`)
      await chat().getByRole("option", { name: /existing\.md/ }).click()
      await fileChip.waitFor()
    }
    const send = async (text?: string) => {
      if (text !== undefined) await editor().fill(text)
      await page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done()))
          )
      )
      await chat().locator('button[type="submit"]').last().click()
    }
    const sharedComposer = async (targetThreadId = threadId) => {
      const task = page.locator(`[data-chat-thread-id="${targetThreadId}"]`)
      await task.locator("[data-bot-owner-composer]").waitFor()
      assert.equal(await task.locator("[data-control-state]").count(), 0)
    }
    const botMenu = page.getByRole("button", { name: "任务更多操作", exact: true })
    const chatMenu = page.getByRole("button", { name: "更多任务操作", exact: true })
    const openInChat = async () => {
      await botMenu.click()
      await page.getByRole("button", { name: "在对话模式打开", exact: true }).click()
      await chatMenu.waitFor()
    }
    const returnToTask = async (workId: string, targetThreadId = threadId) => {
      await page.getByRole("button", { name: `返回「${setup.bot.name}」的任务`, exact: true }).click()
      await page.locator(`[data-work-id="${workId}"][data-current]`).waitFor()
      await botMenu.waitFor()
      await sharedComposer(targetThreadId)
      const task = page.locator(`[data-chat-thread-id="${targetThreadId}"]`)
      assert.equal(await task.locator('[data-composer-environment], [aria-label*="显示环境栏"]').count(), 0)
      const actions = task.locator("[data-composer-actions]")
      assert.equal(await actions.evaluate(el => getComputedStyle(el).position), "absolute")
      await actions.getByRole("button", { name: "添加文件", exact: true }).waitFor()
      await actions.locator('button[type="submit"]').last().waitFor()
    }
    const composerActions = () => chat().locator("[data-composer-actions]")
    const assertLinkedGoal = async () => {
      await sharedComposer()
      await editor().waitFor()
      await composerActions().waitFor()
      await chat().getByRole("button", { name: "继续 Goal", exact: true }).waitFor()
    }
    const assertComposerLayout = async () => {
      const composer = page.locator("[data-bot-owner-composer]").last()
      const inputBox = await composer
          .locator('[role="textbox"][contenteditable="true"]')
          .boundingBox(),
        actionsBox = await composer.locator("[data-composer-actions]").boundingBox()
      assert.ok(
        inputBox && actionsBox && inputBox.y + inputBox.height <= actionsBox.y + 1,
        "model/mode toolbar must sit below the editor"
      )
    }
    await page
      .waitForFunction(
        (id) => {
          const element = document.querySelector(`[data-chat-thread-id="${id}"]`)
          if (!element) return false
          let fiber = (element as any)[
            Object.getOwnPropertyNames(element).find((key) => key.startsWith("__reactFiber"))!
          ]
          while (fiber) {
            const value = fiber.memoizedProps?.value
            if (value?.getStreamData && value?.getThreadState) {
              const state = value.getThreadState(id)
              ;(window as any).linkReadiness = {
                historyLoading: state.historyLoading,
                baselineReady: state.subagentTranscriptBaselineReady,
                presence: state.historyConversationPresence,
                stream: Boolean(value.getStreamData(id).stream)
              }
              return Boolean(value.getStreamData(id).stream && !state.historyLoading)
            }
            fiber = fiber.return
          }
          return false
        },
        threadId,
        { timeout: 15000 }
      )
      .catch(async (error) => {
        console.error(
          "thread-readiness",
          JSON.stringify(await page.evaluate(() => (window as any).linkReadiness))
        )
        throw error
      })
    await chat().waitFor()
    await chat().getByRole("button", { name: "Original fixture", exact: true }).waitFor()
    await send("LINK_INITIAL：先在普通对话讨论。")
    await page
      .getByText(/LINK_INITIAL_REPLY/)
      .last()
      .waitFor({ timeout: 90000 })
    await waitForBotAppState(
      page,
      async (id) => (await (window as any).api.threads.get(id)).status === "idle",
      threadId
    )
    await send("/goal LINK_CONTROL_GOAL：保留目标以测试只读任务详情。")
    await waitForBotAppState(page, async (id) => {
      const api = (window as any).api
      return (await api.threads.getGoalState(id)).goal?.status === "paused" &&
        (await api.threads.get(id)).status === "idle"
    }, threadId)
    await addExistingFile("LINK_RETAINED_DRAFT")
    await page.getByText("另一目录的独立会话", { exact: true }).first().click()
    const otherChat = page.locator(`[data-chat-thread-id="${setup.otherThread.thread_id}"]`)
    await otherChat.locator("textarea").last().waitFor()
    assert.equal(
      await otherChat.getByRole("button", { name: "移除附件 existing.md", exact: true }).count(),
      0
    )
    await page.getByText("既有本机讨论", { exact: true }).first().click()
    await fileChip.waitFor()
    const before = await page.evaluate(
      async () => (await (window as any).api.bots.snapshot()).tasks.length
    )
    await page.getByRole("button", { name: "关联为 Bot 任务", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("combobox").selectOption({ label: setup.bot.name })
    assert.equal(await dialog.getByLabel("任务目标").isVisible(), false)
    await dialog.screenshot({ path: join(out, "artifacts", "bot-link-existing.png"), animations: "disabled" })
    await dialog.getByLabel("任务名称").fill("原讨论的持续任务")
    if (!process.argv.includes("--attachments")) {
      await dialog.locator("summary").filter({ hasText: "补充目标" }).click()
      await dialog.getByLabel("任务目标").fill("保留既有讨论与目录继续修改。")
    }
    await dialog.getByRole("button", { name: "关联", exact: true }).click()
    await page.getByRole("button", { name: "更多任务操作", exact: true }).waitFor()
    const linked = await page.evaluate(
      async (id) => (window as any).api.bots.conversations.resolve(id),
      threadId
    )
    assert.equal(linked.work.threadId, threadId)
    if (process.argv.includes("--attachments")) assert.equal(linked.work.goal, "")
    else assert.equal(linked.work.goal, "保留既有讨论与目录继续修改。")
    assert.equal(linked.workspacePath, originalWorkspace)
    const taskHeader = page.locator("[data-bot-task-header]")
    assert.ok(!(await taskHeader.innerText()).includes(originalWorkspace))
    await taskHeader.getByRole("button", { name: "更多任务操作", exact: true }).click()
    await page.getByRole("button", { name: "工作目录：original-workspace", exact: true }).click()
    await page.getByText(originalWorkspace, { exact: true }).last().waitFor()
    await page.getByRole("button", { name: "打开文件夹", exact: true }).last().waitFor()
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async (text: string) => { Reflect.set(window, "copiedWorkspace", text) }
      } })
    })
    await page.getByRole("button", { name: "复制路径", exact: true }).click()
    await page.getByRole("button", { name: "已复制", exact: true }).waitFor()
    assert.equal(await page.evaluate(() => Reflect.get(window, "copiedWorkspace")), originalWorkspace)
    await page.evaluate(() => Reflect.deleteProperty(navigator, "clipboard"))
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    await page.screenshot({ path: join(out, "artifacts", "bot-task-custom-workspace.png"), fullPage: true })
    assert.equal(
      await page.evaluate(async () => (await (window as any).api.bots.snapshot()).tasks.length),
      before,
      "association itself must not execute"
    )
    const preserved = await page.evaluate(
      async (id) => (window as any).api.threads.get(id),
      threadId
    )
    assert.equal(preserved.metadata.model, "custom:link-original")
    assert.equal(preserved.metadata.memoryEnabled, true)
    assert.equal(preserved.metadata.workspacePath, originalWorkspace)
    console.log("stage: existing-associated-no-execution", threadId, linked.work.id)
    await assertLinkedGoal()
    if (process.argv.includes("--attachments")) {
      await sharedComposer()
      await assertLinkedDraft()
      const reselect = process.argv.includes("--reselect-file")
      const fromBot = reselect || process.argv.includes("--detach-file")
      if (reselect) {
        await editor().press("Control+End")
        await page.keyboard.insertText("LINK_UNLINKED")
        await app.evaluate(({ dialog }, selected) => {
          const original = dialog.showOpenDialog
          dialog.showOpenDialog = async () => {
            dialog.showOpenDialog = original
            return { canceled: false, filePaths: [selected] }
          }
        }, join(originalWorkspace, "existing.md"))
        const choose = chat().getByRole("button", { name: "重新选择原文件 existing.md" })
        await choose.click()
        await choose.waitFor({ state: "hidden" })
        assert.equal(await editor().textContent(), "LINK_RETAINED_DRAFT LINK_UNLINKED")
        assert.equal(await editor().locator("[data-bot-attachment]").count(), 1)
      } else if (fromBot) {
        await fileChip.click()
        await fileChip.waitFor({ state: "hidden" })
        await addExistingFile("LINK_UNLINKED")
      }
      await page.getByRole("button", { name: "更多任务操作", exact: true }).click()
      await page.getByRole("button", { name: "解除任务关联", exact: true }).click()
      await page.getByRole("button", { name: "确认解除", exact: true }).click()
      await page.getByRole("button", { name: "关联为 Bot 任务", exact: true }).waitFor()
      await fileChip.waitFor()
      assert.equal(await editor().inputValue(), reselect ? "LINK_RETAINED_DRAFT LINK_UNLINKED" :
        fromBot ? "LINK_UNLINKED " : "LINK_RETAINED_DRAFT ")
      assert.ok(!calls.some(call => call.user.includes("LINK_RETAINED_DRAFT") || call.user.includes("LINK_UNLINKED")))
      if (fromBot) {
        await send()
        await page.getByText(/LINK_UNLINKED_REPLY/).last().waitFor({ timeout: 45_000 })
        const prefix = reselect ? "LINK_RETAINED_DRAFT" : "LINK_UNLINKED"
        const posted = calls.find(call => call.user.startsWith(prefix))?.user ?? ""
        if (reselect) assert.match(posted, /LINK_RETAINED_DRAFT[\s\S]*Original workspace content\.[\s\S]*LINK_UNLINKED/)
        assert.match(posted, /existing\.md[\s\S]*Original workspace content\./)
        assert.doesNotMatch(posted, /input_id=|Unrelated workspace content\.|<attachment\b|Original file retained|\.bot-deliveries/)
        assert.ok(!posted.includes(originalWorkspace))
        console.log("Detached Bot file reached ordinary HTTP as extracted text")
      } else console.log("Draft position survived link and unlink without a send")
      assert.deepEqual(errors, [])
      return
    }
    await returnToTask(linked.work.id)
    await assertLinkedGoal()
    // Main chat learns the association and can retrieve pre-link history without running that work.
    await page.locator(".bot-task-parent").click()
    assert.equal(await page.locator("[data-bot-association-notice]").count(), 0)
    await page.locator(`[data-work-id="${linked.work.id}"]`).waitFor()
    await page.locator(`[data-work-id="${linked.work.id}"]`).getByRole("button", { name: /^进入任务：/ }).click()
    await botMenu.click()
    await page.getByRole("button", { name: "在对话模式打开", exact: true }).waitFor()
    await chat().getByText(/LINK_INITIAL_REPLY/).last().waitFor()
    await page.screenshot({ path: join(out, "artifacts", "bot-unified-task-source.png"), fullPage: true })
    await page.keyboard.press("Escape")
    await page.locator(".bot-task-parent").click()
    const notices = await page.evaluate(
      async (id) => (window as any).api.bots.works.associations(id),
      setup.bot.id
    )
    assert.equal(notices.items.length, 1)
    assert.equal(notices.items[0].workId, linked.work.id)
    const beforeHistory = await page.evaluate(
      async (id) =>
        (await (window as any).api.bots.snapshot()).tasks.filter((t: any) => t.workId === id)
          .length,
      linked.work.id
    )
    const mainChat = page.locator(`[data-chat-thread-id="${setup.bot.threadId}"]`)
    await mainChat
      .locator('textarea, [role="textbox"][contenteditable="true"]')
      .last()
      .fill("LINK_HISTORY_QUERY：查一下关联会话最早讨论了什么，附原消息来源。")
    await mainChat.locator('button[type="submit"]').last().click()
    await mainChat.getByText(/LINK_HISTORY_FOUND/).waitFor({ timeout: 90000 })
    await waitForBotAppState(
      page,
      async () =>
        !(await (window as any).api.bots.snapshot()).tasks.some((t: any) =>
          ["queued", "running", "waiting_user"].includes(t.state)
        )
    )
    assert.equal(
      await page.evaluate(
        async (id) =>
          (await (window as any).api.bots.snapshot()).tasks.filter((t: any) => t.workId === id)
            .length,
        linked.work.id
      ),
      beforeHistory,
      "history queries must not dispatch task execution"
    )
    await mainChat.locator("[data-bot-history-sources]").first().waitFor()
    await page.screenshot({
      path: join(out, "artifacts", "bot-history-main-sources.png"),
      fullPage: true
    })
    const sourceReference = await page.evaluate(async (id) => {
      const messages = await (window as any).api.threads.getMessages(id)
      for (const message of messages) {
        if (message.role !== "tool" || typeof message.content !== "string") continue
        try {
          const value = JSON.parse(message.content)
          if (value.operation === "bot_work_read") return value.receipt.entries[0].source
        } catch {
          /* unrelated tool payload */
        }
      }
      throw new Error("missing source receipt")
    }, setup.bot.threadId)
    await mainChat.getByRole("button", { name: "查看原消息", exact: true }).click()
    await chat().waitFor()
    const sourceMessage = chat().getByText("LINK_INITIAL：先在普通对话讨论。", { exact: true })
    await sourceMessage.waitFor()
    await page.waitForFunction((id) => {
      const root = document.querySelector(`[data-chat-thread-id="${id}"]`)
      const rows = Array.from(root?.querySelectorAll("[data-chat-message-id]") ?? [])
      const source = rows.find((row) =>
        row.textContent?.includes("LINK_INITIAL：先在普通对话讨论。")
      )
      const viewport = root?.querySelector("[data-radix-scroll-area-viewport]")
      if (!source || !viewport) return false
      const a = source.getBoundingClientRect(),
        b = viewport.getBoundingClientRect()
      return a.top >= b.top - 10 && a.top < b.bottom
    }, threadId)
    await page.screenshot({
      path: join(out, "artifacts", "bot-history-source-reveal.png"),
      fullPage: true
    })
    console.log(
      "stage: unified task directory -> model history search/read -> exact source reveal without task execution"
    )
    // A source link from main chat opens the original task directly in Bots.
    await page.locator(`[data-work-id="${linked.work.id}"][data-current]`).waitFor()
    await botMenu.waitFor()
    await page.getByRole("tab", { name: "资料库", exact: true }).click()
    await page.locator("button.bot-file-name").filter({ hasText: "existing.md" }).first().click()
    await page.getByText(/Original workspace content/).first().waitFor()
    await page.getByRole("button", { name: "关闭面板", exact: true }).click()
    const showDetails = page.getByRole("button", { name: "打开详情", exact: true })
    if (await showDetails.isVisible()) await showDetails.click()
    await page.getByRole("tab", { name: "详情", exact: true }).click()
    await sharedComposer()
    await assertLinkedDraft()
    await chat().getByRole("button", { name: "继续 Goal", exact: true }).waitFor()
    await fileChip.waitFor()
    await openInChat()
    await fileChip.waitFor()
    await assertLinkedDraft()
    await returnToTask(linked.work.id)
    await fileChip.waitFor()
    const originalUserRow = chat().locator("[data-chat-message-id]").filter({
      hasText: "LINK_INITIAL：先在普通对话讨论。"
    }).first()
    await originalUserRow.getByRole("button", { name: "回复消息", exact: true }).click()
    const quote = chat().getByRole("button", { name: "跳转到被回复的消息", exact: true })
    await quote.getByText(/LINK_INITIAL/).waitFor()
    await assertLinkedGoal()
    await originalUserRow.getByRole("button", { name: "更多消息操作", exact: true }).click()
    assert.ok(await page.getByRole("button", { name: "编辑后重新发送", exact: true }).isEnabled())
    await page.keyboard.press("Escape")
    await sharedComposer()
    await assertLinkedDraft()
    await quote.getByText(/LINK_INITIAL/).waitFor()
    await fileChip.waitFor()
    await chat().getByRole("button", { name: "取消回复", exact: true }).click()
    await chat().getByRole("button", { name: "清除 Goal", exact: true }).click()
    await waitForBotAppState(page, async (id) => !(await (window as any).api.threads.getGoalState(id)).goal, threadId)
    // Replace the retained words without selecting the adjacent attachment atom.
    await editor().focus()
    await editor().evaluate((element) => {
      const words = element.querySelector("p")!.firstChild!
      window.getSelection()!.setBaseAndExtent(words, 0, words, "LINK_RETAINED_DRAFT".length)
    })
    await page.keyboard.insertText("LINK_MODIFY_FROM_BOT：从 Bot 入口修改。")
    await editor().locator("[data-bot-attachment]").waitFor({ state: "attached" })
    await send()
    await fileChip.waitFor({ state: "hidden" })
    await page
      .getByText(/LINK_BOT_REPLY/)
      .last()
      .waitFor({ timeout: 90000 })
    const managedInput = calls.find((call) => call.user.startsWith("LINK_MODIFY_FROM_BOT"))?.user ?? ""
    assert.match(managedInput, /existing\.md\nOnly extracted text is available/)
    assert.doesNotMatch(managedInput, /<attachment\b|input_id=|LINK_RETAINED_DRAFT/)
    assert.match(managedInput, /Original workspace content\./)
    assert.doesNotMatch(managedInput, /Unrelated workspace content\./)
    await waitForBotAppState(
      page,
      async () =>
        !(await (window as any).api.bots.snapshot()).tasks.some((t) =>
          ["queued", "running", "waiting_user"].includes(t.state)
        )
    )
    await openInChat()
    await page
      .getByText(/LINK_INITIAL_REPLY/)
      .last()
      .waitFor()
    await page
      .getByText(/LINK_BOT_REPLY/)
      .last()
      .waitFor()
    await send("LINK_MODIFY_FROM_CHAT：从对话入口继续修改。")
    await page
      .getByText(/LINK_CHAT_REPLY/)
      .last()
      .waitFor({ timeout: 90000 })
    await waitForBotAppState(
      page,
      async () =>
        !(await (window as any).api.bots.snapshot()).tasks.some((t) =>
          ["queued", "running", "waiting_user"].includes(t.state)
        )
    )
    await waitForBotAppState(
      page,
      async (workId) => {
        const rows = (await (window as any).api.bots.snapshot()).tasks.filter(
          (t: any) => t.origin.kind === "work_result" && t.origin.workId === workId && t.origin.review?.phase !== "review"
        )
        return rows.length === 2 && rows.every((t: any) => t.state === "completed")
      },
      linked.work.id,
      { timeout: 90000 }
    )
    const returned = await page.evaluate(
      async ({ botId, workId, mainThread }) => {
        const api = (window as any).api
        return {
          rows: (await api.bots.snapshot()).tasks.filter(
            (t: any) =>
              t.botId === botId && t.origin.kind === "work_result" && t.origin.workId === workId && t.origin.review?.phase !== "review"
          ),
          messages: await api.threads.getMessages(mainThread)
        }
      },
      { botId: setup.bot.id, workId: linked.work.id, mainThread: setup.bot.threadId }
    )
    assert.equal(
      returned.rows.length,
      2,
      "both Bot and Chat entrances must return each result once"
    )
    assert.ok(
      returned.rows.every((t: any) => t.state === "completed" && t.threadId === setup.bot.threadId)
    )
    assert.ok(
      returned.messages.some(
        (m: any) =>
          m.role === "assistant" &&
          JSON.stringify(m.content).includes("LINK_RETURN：LINK_CHAT_REPLY")
      )
    )
    console.log("stage: both conversation entrances return results to the owning Bot")
    const detailButton = () => page.getByRole("button", { name: /^(查看|收起)执行过程$/ })
    await chatMenu.click()
    assert.equal(await detailButton().getAttribute("aria-pressed"), "false")
    assert.equal(await chat().getByRole("button", { name: "思考", exact: true }).count(), 0)
    await detailButton().click()
    await chatMenu.click()
    assert.equal(await detailButton().getAttribute("aria-pressed"), "true")
    await page.keyboard.press("Escape")
    const thinking = chat().getByRole("button", { name: "思考", exact: true }).last()
    await thinking.waitFor()
    if ((await thinking.getAttribute("aria-expanded")) !== "true") await thinking.click()
    await chat()
      .getByText(/LINK_DETAIL_THOUGHT/)
      .waitFor()
    const fileCall = chat()
      .getByText(/读取文件.*existing\.md/)
      .first()
    await fileCall.waitFor()
    await fileCall.click()
    await chat()
      .getByText(/Original workspace content/)
      .waitFor()
    await page.screenshot({
      path: join(out, "artifacts", "linked-task-execution-details.png"),
      fullPage: true
    })
    await returnToTask(linked.work.id)
    await botMenu.click()
    assert.equal(await detailButton().getAttribute("aria-pressed"), "true")
    await detailButton().click()
    const beforeResize = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    await page.setViewportSize({ width: 1200, height: 700 })
    await page.screenshot({ path: join(out, "artifacts", "bots-linked-task-compact.png"), animations: "disabled" })
    await page.setViewportSize(beforeResize)
    await openInChat()
    await chatMenu.click()
    assert.equal(await detailButton().getAttribute("aria-pressed"), "false")
    await page.keyboard.press("Escape")
    assert.equal(await chat().getByRole("button", { name: "思考", exact: true }).count(), 0)
    console.log(
      "stage: linked-task reasoning and tool details toggle stays in sync across entrances"
    )
    // Only the chat-mode entrance shows the environment toolbar for this same thread.
    await composerActions().waitFor()
    const environment = chat().locator("[data-composer-environment]")
    await environment.getByRole("button", { name: "original-workspace", exact: true }).click()
    await page.getByText("任务沿用已绑定的工作目录。", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "更换文件夹", exact: true }).count(), 0)
    await page.keyboard.press("Escape")
    await chatMenu.click()
    await page.getByRole("button", { name: "切换模型：Original fixture", exact: true }).click()
    await page.getByText("Bot default fixture", { exact: true }).last().click()
    await waitForBotAppState(
      page,
      async (id) =>
        (await (window as any).api.threads.get(id)).metadata.model === "custom:link-default",
      threadId
    )
    await returnToTask(linked.work.id)
    await botMenu.click()
    await page.getByRole("button", { name: "切换模型：Bot default fixture", exact: true }).click()
    await page.getByText("Original fixture", { exact: true }).last().click()
    await waitForBotAppState(
      page,
      async (id) =>
        (await (window as any).api.threads.get(id)).metadata.model === "custom:link-original",
      threadId
    )
    await openInChat()
    await chatMenu.click()
    await page.getByRole("button", { name: "完成任务", exact: true }).click()
    await chatMenu.click()
    await page.getByRole("button", { name: "继续处理", exact: true }).waitFor()
    await page.keyboard.press("Escape")
    const completed = await page.evaluate(
      async (id) => (window as any).api.bots.conversations.resolve(id),
      threadId
    )
    assert.equal(completed.work.id, linked.work.id)
    assert.equal(completed.work.state, "completed")
    await sharedComposer()
    await assertComposerLayout()
    await originalUserRow.getByRole("button", { name: "更多消息操作", exact: true }).click()
    assert.ok(await page.getByRole("button", { name: "编辑后重新发送", exact: true }).isEnabled())
    await page.keyboard.press("Escape")
    const originalSize = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    // Minimum supported desktop window, with both sidebars open.
    await page.setViewportSize({ width: 1200, height: 700 })
    await assertComposerLayout()
    await editor().fill("LINK_COMPLETED_FOLLOWUP：刚才说的「两个入口」指什么？")
    await chat().locator('button[type="submit"]:enabled').last().waitFor()
    await editor().press("Enter")
    const completedReply = chat().getByText(/LINK_FOLLOWUP_REPLY/).last()
    await completedReply.waitFor({ timeout: 90000 })
    await waitForBotAppState(page, async (id) =>
      (await (window as any).api.bots.snapshot()).tasks.some((t: any) =>
        t.threadId === id && t.message.startsWith("LINK_COMPLETED_FOLLOWUP") && t.state === "completed"
      ), threadId)
    const afterFollowUp = await page.evaluate(
      async (id) => (window as any).api.bots.conversations.resolve(id),
      threadId
    )
    assert.equal(afterFollowUp.work.id, linked.work.id)
    assert.equal(afterFollowUp.work.state, "completed")
    assert.equal(afterFollowUp.work.boardStatus, "done")
    assert.equal(afterFollowUp.work.boardEpoch, completed.work.boardEpoch)
    assert.equal(afterFollowUp.work.closedAt, completed.work.closedAt)
    await assertComposerLayout()
    await completedReply.scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(out, "artifacts", "linked-completed-followup-compact.png"), animations: "disabled" })
    await page.setViewportSize(originalSize)
    const bypass = await page.evaluate(async (id) => {
      const api = (window as any).api
      return new Promise((resolve) => {
        let cleanup = () => {}
        cleanup = api.agent.streamAgent(
          id,
          "LINK_RAW_BYPASS",
          null,
          (event) => {
            if (event.type === "error") {
              cleanup()
              resolve(event)
            }
          },
          "custom:link-original"
        )
      })
    }, threadId)
    assert.ok(JSON.stringify(bypass).includes("BOT_WORK_MANAGED_CONVERSATION"))
    assert.ok(!calls.some((c) => c.user.includes("LINK_RAW_BYPASS")))
    await chatMenu.click()
    await page.getByRole("button", { name: "继续处理", exact: true }).click()
    await chatMenu.click()
    await page.getByRole("button", { name: "完成任务", exact: true }).waitFor()
    await page.keyboard.press("Escape")
    await chat()
      .getByText(/LINK_CHAT_REPLY/)
      .last()
      .waitFor()
    await assertComposerLayout()
    await page.screenshot({
      path: join(out, "artifacts", "m05-06-linked-conversation.png"),
      fullPage: true
    })
    const unlinkedDraft = "LINK_UNLINKED：解除后继续普通对话。"
    await addExistingFile(unlinkedDraft)
    await page.getByRole("button", { name: "更多任务操作", exact: true }).click()
    await page.getByRole("button", { name: "解除任务关联", exact: true }).click()
    await page.getByRole("button", { name: "确认解除", exact: true }).click()
    await page.getByRole("button", { name: "关联为 Bot 任务", exact: true }).waitFor()
    await fileChip.waitFor()
    assert.equal(await editor().inputValue(), unlinkedDraft + " ")
    assert.ok(!calls.some((call) => call.user.startsWith(unlinkedDraft)), "unlink must preserve the draft without sending it")
    assert.equal(
      await page.evaluate(
        async (id) => (window as any).api.bots.conversations.resolve(id),
        threadId
      ),
      null
    )
    const stale = await page.evaluate(
      async ({ botId, source }) => {
        try {
          await (window as any).api.bots.works.resolveSource(botId, source)
          return "unexpected success"
        } catch (error) {
          return String(error)
        }
      },
      { botId: setup.bot.id, source: sourceReference }
    )
    assert.notEqual(stale, "unexpected success", "an old source cannot reopen an unlinked task")
    await send()
    await fileChip.waitFor({ state: "hidden" })
    await page
      .getByText(/LINK_UNLINKED_REPLY/)
      .last()
      .waitFor({ timeout: 90000 })
    const ordinaryInput = calls.find((call) => call.user.startsWith(unlinkedDraft))?.user ?? ""
    assert.match(ordinaryInput, /existing\.md\n/)
    assert.doesNotMatch(ordinaryInput, /<attachment\b/)
    assert.match(ordinaryInput, /Original workspace content\./)
    assert.doesNotMatch(ordinaryInput, /input_id=|Unrelated workspace content\./)
    const final = await page.evaluate(async (id) => (window as any).api.threads.get(id), threadId)
    assert.equal(final.metadata.workspacePath, originalWorkspace)
    assert.equal(final.metadata.model, "custom:link-original")
    assert.equal(final.metadata.botId, undefined)
    assert.ok(
      calls
        .filter((c) =>
          /^LINK_(INITIAL|MODIFY_FROM_BOT|MODIFY_FROM_CHAT|UNLINKED)/.test(c.user.trim())
        )
        .every((c) => c.path.startsWith("/original/")),
      "explicit conversation model must survive both entrances"
    )
    const created = await page.evaluate(
      async (botId) =>
        (window as any).api.bots.works.create({
          botId,
          operationId: "new-created",
          title: "新建独立任务的对话",
          goal: "LINK_NEW_WORK：新建任务会话。"
        }),
      setup.bot.id
    )
    await waitForBotAppState(
      page,
      async (id) =>
        (await (window as any).api.bots.snapshot()).tasks.some(
          (t) => t.workId === id && t.state === "completed"
        ),
      created.work.id
    )
    await page.reload()
    const sidebar = await openBotChats(page)
    await sidebar.getByText(setup.bot.name, { exact: true }).first().click()
    await page.getByRole("button", { name: "进入任务：新建独立任务的对话", exact: true }).click()
    await botMenu.waitFor()
    assert.equal(await page.locator("[data-linked-bot-thread]").count(), 0)
    await openInChat()
    const newLink = await page.evaluate(
      async (id) => (window as any).api.bots.conversations.resolve(id),
      created.work.threadId
    )
    assert.equal(newLink.work.id, created.work.id)
    assert.equal(newLink.work.conversation.origin, "created")
    const defaultLabel = `${setup.bot.name} · 默认工作区`
    await page.getByRole("button", { name: "更多任务操作", exact: true }).click()
    await page.getByRole("button", { name: `工作目录：${defaultLabel}`, exact: true }).waitFor()
    await page.getByText("默认", { exact: true }).last().waitFor()
    assert.ok(!(await page.locator("[data-bot-task-header]").innerText()).includes(newLink.workspacePath))
    await page.getByRole("button", { name: `工作目录：${defaultLabel}`, exact: true }).click()
    await page.getByText(newLink.workspacePath, { exact: true }).last().waitFor()
    await page.screenshot({ path: join(out, "artifacts", "bot-task-default-workspace-detail.png"), fullPage: true })
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    await page
      .getByText(/LINK_NEW_REPLY/)
      .last()
      .waitFor()
    assert.ok(
      !calls.find((c) => c.user.includes("LINK_NEW_WORK"))!.all.includes("LINK_INITIAL_REPLY"),
      "a new task must not import another conversation history"
    )
    await sharedComposer(created.work.threadId)
    await assertComposerLayout()
    await page.screenshot({
      path: join(out, "artifacts", "m05-06-created-conversation.png"),
      fullPage: true
    })
    await page.setViewportSize({ width: 980, height: 760 })
    await page.evaluate(() => {
      const settings = JSON.stringify({ mode: "dark", lightTheme: "codex-light", darkTheme: "codex-dark" })
      localStorage.setItem("cmb:theme-settings", settings)
      window.dispatchEvent(new StorageEvent("storage", { key: "cmb:theme-settings", newValue: settings }))
    })
    await page.locator('html[data-theme="codex-dark"]').waitFor()
    const headerFits = await page.locator("[data-bot-task-header]").evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return element.scrollWidth <= element.clientWidth + 1 &&
        [...element.querySelectorAll("button")].every((button) => {
          const bounds = button.getBoundingClientRect()
          return bounds.left >= rect.left && bounds.right <= rect.right + 1
        })
    })
    assert.ok(headerFits, "task controls remain usable in a narrow conversation pane")
    const backBounds = await page.getByRole("button", { name: `返回「${setup.bot.name}」的任务`, exact: true }).boundingBox()
    const moreBounds = await page.getByRole("button", { name: "更多任务操作", exact: true }).boundingBox()
    assert.ok(backBounds && moreBounds && Math.abs(backBounds.y - moreBounds.y) < 10, "header actions stay together on one line")
    await page.getByRole("button", { name: "更多任务操作", exact: true }).click()
    await page.getByRole("button", { name: `工作目录：${defaultLabel}`, exact: true }).click()
    await page.getByRole("button", { name: "复制路径", exact: true }).waitFor()
    await page.screenshot({ path: join(out, "artifacts", "bot-task-workspace-dark-compact.png"), fullPage: true })
    await page.keyboard.press("Escape")
    console.log(
      "stage: both-entrances-complete-continue-unlink",
      JSON.stringify({
        calls: calls.length,
        threadId,
        workId: linked.work.id,
        originalWorkspacePreserved: true
      })
    )
    assert.deepEqual(errors, [])
  } catch (error) {
    console.error("fixture artifacts", dir)
    if (app) {
      const state = await (await app.firstWindow()).evaluate(async () => {
        const snapshot = await (window as any).api.bots.snapshot()
        return snapshot.tasks.map((task: any) => ({ id: task.id, state: task.state, origin: task.origin, error: task.error, workId: task.workId }))
      }).catch(() => [])
      await writeFile(join(out, "artifacts", "bot-link-failure-tasks.json"), JSON.stringify(state, null, 2))
    }
    if (app)
      await (await app.firstWindow())
        .screenshot({ path: join(out, "artifacts", "m05-06-link-app-failure.png"), fullPage: true })
        .catch(() => {})
    throw error
  } finally {
    if (app) await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    console.log("stage: own-app-server-closed", dir)
    if (process.env.M05_KEEP_FIXTURE !== "1") await rm(dir, { recursive: true, force: true })
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
