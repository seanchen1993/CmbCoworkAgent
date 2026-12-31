/** Real Electron main/preload/IPC/React regression. Only the model producer and
 * native dialog answer are controlled; every run uses a disposable user profile.
 * Run after npm run build: node --import tsx tests/stream-snapshot-e2e.spec.ts
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron, type ElectronApplication } from "playwright"
import type { WebContents, MessageBoxOptions } from "electron"
import { createStreamDataSerializer } from "../src/main/ipc/stream-data-serialization"
import { createManagedTransportAgentRunDelivery } from "../src/main/agent/managed-transport-delivery"
import { verifyStreamingTableScroll } from "./support/streaming-table-scroll"

interface MainFixture {
  fixtureWindowId: number
  fixtureRun: { sender: WebContents; channel: string }
  nativeDialogs: MessageBoxOptions[]
}
interface FixtureWindow {
  api: {
    models: {
      setCustomConfig(config: Record<string, unknown>): Promise<void>
      setDefault(id: string): Promise<void>
    }
    threads: {
      create(metadata: Record<string, unknown>): Promise<{ thread_id?: string; id?: string }>
      appendMessages(id: string, messages: Array<Record<string, unknown>>): Promise<unknown>
      getMessages(id: string): Promise<Array<{ id: string; role: string; tool_call_id?: string }>>
      getMessagesPage(
        id: string,
        options: { limit: number }
      ): Promise<{
        messages: Array<{ id: string; content: unknown; reasoning?: string }>
      }>
    }
    workspace: { set(id: string, workspace: string): Promise<unknown> }
  }
}

const root = resolve(import.meta.dirname, "..")
const appRoot = resolve(process.env.STREAM_SNAPSHOT_APP_ROOT || root)
const require = createRequire(import.meta.url)
const isolated = mkdtempSync(join(tmpdir(), "cmb-stream-snapshot-e2e-"))
const artifacts = resolve(
  root,
  process.env.STREAM_SNAPSHOT_ARTIFACT_DIR || "output/stream-white-screen/e2e"
)
mkdirSync(artifacts, { recursive: true })

async function until(check: () => Promise<boolean>, label: string, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error(`Timeout: ${label}`)
}

async function main() {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  )
  env.CMB_TASK_CARDS_MOCK = "1"
  env.CMB_E2E_DISABLE_GPU = "1"
  env.CMB_E2E_ELECTRON_BIN = require("electron") as string
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  for (const key of [
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "CMB_COWORK_AGENT_HOME",
    "TEMP",
    "TMP"
  ]) {
    env[key] = join(isolated, key)
    mkdirSync(env[key], { recursive: true })
  }
  const packaged = process.env.STREAM_SNAPSHOT_PACKAGED_EXE
  let app: ElectronApplication | undefined
  const errors: string[] = []
  const results: string[] = []
  try {
    app = await _electron.launch({
      executablePath:
        packaged ||
        (process.platform === "win32"
          ? join(root, "tests/support/electron-launcher.cmd")
          : require("electron")),
      args: [...(packaged ? [] : [appRoot]), `--user-data-dir=${join(isolated, "profile")}`],
      env,
      cwd: appRoot,
      timeout: 45_000
    })
    await app.context().route(/^https?:/, (route) => route.abort())
    const page = await app.firstWindow()
    page.setDefaultTimeout(15_000)
    page.on("pageerror", (error) => errors.push(error.stack || error.message))
    await app.evaluate(async ({ app, BrowserWindow, ipcMain }) => {
      const w = BrowserWindow.getAllWindows()[0]
      ;(globalThis as unknown as MainFixture).fixtureWindowId = w.id
      ipcMain.removeHandler("open-login-page")
      ipcMain.handle("open-login-page", () => undefined)
      ipcMain.removeAllListeners("agent:invoke")
      ipcMain.on("agent:invoke", (event, request) => {
        ;(globalThis as unknown as MainFixture).fixtureRun = {
          sender: event.sender,
          channel: `agent:stream:${request.threadId}:request:${encodeURIComponent(request.streamRequestId)}`
        }
      })
      for (let n = 0; n < 3; n += 1) {
        try {
          await w.loadFile(`${app.getAppPath()}/out/renderer/index.html`)
          break
        } catch (error) {
          if (n === 2 || !String(error).includes("(-3)")) throw error
          await new Promise((done) => setTimeout(done, 500))
        }
      }
    })
    await page.waitForFunction(
      () =>
        (window as unknown as FixtureWindow).api &&
        document.getElementById("root")?.childElementCount
    )
    const workspace = join(isolated, "workspace")
    mkdirSync(workspace)
    const titles = [
      "快照白屏回归",
      "工具流切换对照",
      "流式表格滚动回归",
      "运行中引导工具回执",
      "引导前复用调用标识"
    ]
    const ids = await page.evaluate(
      async ({ workspace, titles }) => {
        const api = (window as unknown as FixtureWindow).api
        await api.models.setCustomConfig({
          id: "snapshot-fixture",
          name: "Snapshot fixture",
          baseUrl: "http://127.0.0.1:9/v1",
          model: "fixture",
          apiKey: "synthetic-only",
          maxTokens: 64000,
          maxOutputTokens: 2048
        })
        await api.models.setDefault("custom:snapshot-fixture")
        const ids: string[] = []
        for (const [index, title] of titles.entries()) {
          const thread = await api.threads.create({
            title,
            model: "custom:snapshot-fixture",
            workspacePath: workspace,
            agentMode: "normal"
          })
          const id = thread.thread_id || thread.id
          if (!id) throw new Error("Missing fixture thread ID")
          ids.push(id)
          await api.workspace.set(id, workspace)
          if (index === 1 || index === 2)
            await api.threads.appendMessages(
              id,
              Array.from({ length: index === 1 ? 160 : 60 }, (_, n) => ({
                id: `history-${index}-${n}`,
                role: n % 2 ? "assistant" : "user",
                content: `历史 ${n}。`.repeat(30),
                created_at: new Date()
              }))
            )
        }
        return ids
      },
      { workspace, titles }
    )
    await page.reload({ waitUntil: "domcontentloaded" })
    const startStream = async (index: number, prompt: string): Promise<void> => {
      await page.getByText(titles[index], { exact: true }).first().click()
      await page.locator(`[data-chat-thread-id="${ids[index]}"]`).waitFor()
      await until(async () => {
        const started = await app!.evaluate((_electron, id) => {
          const run = (globalThis as unknown as MainFixture).fixtureRun
          return run?.channel.startsWith(`agent:stream:${id}:request:`)
        }, ids[index])
        if (started) return true
        const composer = page.locator("textarea.composer-textarea")
        await composer.fill(prompt)
        const submit = composer.locator("xpath=ancestor::form").locator('button[type="submit"]')
        if (await submit.isEnabled()) await submit.click()
        return false
      }, prompt)
    }
    const send = async (payload: unknown) => {
      await app!.evaluate((_electron, payload) => {
        const run = (globalThis as unknown as MainFixture).fixtureRun
        run.sender.send(run.channel, payload)
      }, payload)
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      )
    }
    const serialized = (kind: string, kwargs: Record<string, unknown>) => ({
      lc: 1,
      type: "constructor",
      id: ["langchain_core", "messages", kind],
      kwargs
    })
    const chunk = (kind: string, kwargs: Record<string, unknown>) =>
      send({
        type: "stream",
        mode: "messages",
        data: [serialized(kind, kwargs), { langgraph_node: "agent" }]
      })
    const verifySteering = async (index: number, callIds: string[], guideAfter: number[]) => {
      await startStream(index, "读取同一文件三次")
      const expected: string[] = []
      for (const [offset, id] of callIds.entries()) {
        const i = offset + 1
        const call = { id, name: "read_file", args: { file_path: "same.txt" } }
        const request = { id: `request-${index}-${i}`, content: `第${i}次读取`, tool_calls: [call] }
        const receipt = {
          id: `receipt-${index}-${i}`,
          tool_call_id: call.id,
          name: call.name,
          content: "same result"
        }
        const guide = { id: `guide-${index}-${i}`, content: `补充要求${index}-${i}` }
        // The native writer can commit these rows before React flushes the live run.
        const rows = [
          { ...request, role: "assistant" },
          { ...receipt, role: "tool" },
          ...(guideAfter.includes(i) ? [{ ...guide, role: "user" }] : [])
        ]
        expected.push(...rows.map((row) => row.id))
        await page.evaluate(
          ({ id, rows }) =>
            (window as unknown as FixtureWindow).api.threads.appendMessages(id, rows),
          { id: ids[index], rows }
        )
        await chunk("AIMessageChunk", request)
        await chunk("ToolMessage", receipt)
        if (guideAfter.includes(i)) {
          await send({
            type: "custom",
            data: { type: "current_run_user_injected", messages: [guide] }
          })
          await page.getByText(guide.content, { exact: true }).first().waitFor()
        }
      }
      const finalId = `read-final-${index}`
      await chunk("AIMessageChunk", { id: finalId, content: "三次读取完成" })
      await send({ type: "done" })
      const readRows = () =>
        page.evaluate(
          (id) => (window as unknown as FixtureWindow).api.threads.getMessages(id),
          ids[index]
        )
      // Only the renderer saves read-final. Wait for its entire IPC batch before checking raw rows.
      await until(async () => (await readRows()).some((m) => m.id === finalId), "steer flush")
      const verifyReads = async () => {
        const rows = await readRows()
        assert.deepEqual(
          rows.filter((m) => m.role === "tool").map((m) => m.tool_call_id),
          callIds
        )
        assert.deepEqual(
          rows.filter((m) => m.role !== "user" || m.id.startsWith("guide-")).map((m) => m.id),
          [...expected, finalId]
        )
      }
      await verifyReads()
      await page.reload({ waitUntil: "domcontentloaded" })
      await page.getByText(titles[index], { exact: true }).first().click()
      await page.getByText("三次读取完成", { exact: true }).first().waitFor()
      await verifyReads()
      assert.deepEqual(errors, [])
      results.push(`${titles[index]} retains exactly three SQLite receipts after reload`)
    }
    if (!process.argv.includes("--table-scroll-only")) {
      await verifySteering(3, ["read-1", "read-2", "read-3"], [1, 2])
      await verifySteering(4, ["same-call", "same-call", "same-call"], [2])
      if (process.argv.includes("--steer-only")) {
        console.log(JSON.stringify({ results, errors }))
        return
      }
    }
    await startStream(2, "生成一张逐行输出的表格")
    const tableScroll = await verifyStreamingTableScroll(page, (content) =>
      chunk("AIMessageChunk", { id: "streaming-scroll-table", content })
    )
    await send({ type: "done" })
    assert.deepEqual(errors, [])
    results.push("streaming table preserves an upward wheel and only anchors preceding row growth")
    if (process.argv.includes("--table-scroll-only")) {
      console.log(JSON.stringify({ results, errors, tableScroll }))
      return
    }
    await startStream(0, "运行快照与工具显示回归")
    await chunk("ToolMessage", {
      id: "sparse-1",
      tool_call_id: "tool-1",
      name: "read_file",
      content: "工具一结果"
    })
    await chunk("ToolMessage", {
      id: "sparse-2",
      tool_call_id: "tool-2",
      name: "read_file",
      content: "工具二结果"
    })
    await chunk("AIMessageChunk", { id: "sparse-3", content: "回归前半段。" })
    await until(
      async () => (await page.locator("body").innerText()).includes("回归前半段。"),
      "initial AI content"
    )
    await send({
      type: "stream",
      mode: "values",
      data: {
        messages: [
          serialized("ToolMessage", {
            id: "sparse-1",
            tool_call_id: "tool-1",
            name: "read_file",
            content: "工具一结果"
          })
        ]
      }
    })
    await chunk("AIMessageChunk", { id: "sparse-3", content: "继续后半段。" })
    await until(
      async () => (await page.locator("body").innerText()).includes("回归前半段。继续后半段。"),
      "preserved cumulative content after shorter snapshot"
    )
    assert.deepEqual(errors, [])
    results.push("original tool/tool/AI/short-snapshot/AI sequence retains both AI chunks")
    const chunks = Math.max(20, Number(process.env.STREAM_SNAPSHOT_CHUNKS) || 20)
    const delayMs = Math.max(0, Number(process.env.STREAM_SNAPSHOT_DELAY_MS) || 0)
    let toolLoops = 0
    const navigationDurations: number[] = []
    const streamStartedAt = performance.now()
    for (let n = 0; n < chunks; n += 1) {
      if (n > 0 && n % 25 === 5) {
        const callId = `fixture-call-${n}`
        await chunk("AIMessageChunk", {
          id: "sparse-3",
          content: "",
          tool_calls: [{ id: callId, name: "read_file", args: { path: `fixture-${n}.txt` } }]
        })
        await chunk("ToolMessage", {
          id: `fixture-result-${n}`,
          tool_call_id: callId,
          name: "read_file",
          content: `工具循环 ${n} 的结果。`.repeat(100)
        })
        toolLoops += 1
      }
      const navigationStartedAt = performance.now()
      if (n % 5 === 0) await page.getByText(titles[1], { exact: true }).first().click()
      await chunk("AIMessageChunk", { id: "sparse-3", content: `片段${n}。` })
      if (n % 5 === 0) {
        await page.getByText(titles[0], { exact: true }).first().click()
        navigationDurations.push(performance.now() - navigationStartedAt)
      }
      if (delayMs) await new Promise((done) => setTimeout(done, delayMs))
    }
    await until(
      async () => (await page.locator("body").innerText()).includes(`片段${chunks - 1}。`),
      "continued stream after navigation"
    )
    assert.deepEqual(errors, [])
    const sortedNavigation = [...navigationDurations].sort((left, right) => left - right)
    const responsiveness = {
      chunks,
      toolLoops,
      historyRoundTrips: navigationDurations.length,
      streamElapsedMs: performance.now() - streamStartedAt,
      navigationP95Ms: sortedNavigation[Math.ceil(sortedNavigation.length * 0.95) - 1],
      navigationMaxMs: sortedNavigation.at(-1)
    }
    writeFileSync(join(artifacts, "responsiveness.json"), JSON.stringify(responsiveness, null, 2))
    results.push(
      `${chunks} chunks, ${toolLoops} tool loops and ${Math.ceil(chunks / 5)} history-thread round trips remain responsive`
    )

    const integritySerializer = createStreamDataSerializer()
    for (const content of ["哈", "哈", "，重复分片完整保留。"]) {
      await send({
        type: "stream",
        mode: "messages",
        ...integritySerializer("messages", [
          serialized("AIMessageChunk", { id: "integrity-repeat", content }),
          { langgraph_node: "agent" }
        ])
      })
    }
    await until(
      async () => (await page.locator("body").innerText()).includes("哈哈，重复分片完整保留。"),
      "repeated initial provider deltas reach the UI intact"
    )
    const snapshotSerializer = createStreamDataSerializer({
      messageChunkModes: { content: "snapshot" }
    })
    const prefix = "a".repeat(400)
    const original = prefix + "b".repeat(400)
    const corrected = original.slice(0, 100) + "Z" + original.slice(101) + "已更正"
    for (const content of [prefix, original, corrected, corrected + "并继续输出"]) {
      await send({
        type: "stream",
        mode: "messages",
        ...snapshotSerializer("messages", [
          serialized("AIMessageChunk", { id: "integrity-rewrite", content }),
          { langgraph_node: "agent" }
        ])
      })
      await until(
        async () => (await page.locator("body").innerText()).includes(content),
        `authoritative snapshot correction and subsequent growth reach the UI (${content.length} characters)`
      )
    }
    assert.deepEqual(errors, [])
    results.push(
      "production serializer preserves repeated deltas, interior snapshot corrections and subsequent growth in React"
    )
    const independentSerializer = createStreamDataSerializer()
    const independentMessage = async (kind: string, fields: Record<string, unknown>) => {
      await send({
        type: "stream",
        mode: "messages",
        ...independentSerializer("messages", [
          serialized(kind, { id: "independent-fields", ...fields }),
          { langgraph_node: "agent" }
        ])
      })
      for (const button of await page.getByRole("button", { name: "思考", exact: true }).all()) {
        if ((await button.getAttribute("aria-expanded")) !== "true") await button.click()
      }
    }
    await independentMessage("AIMessageChunk", {
      content: "独立正文旧草稿",
      additional_kwargs: { reasoning_content: "独立思考旧草稿" }
    })
    await independentMessage("AIMessage", {
      additional_kwargs: { reasoning_content: "独立思考更正" }
    })
    await until(async () => {
      const body = await page.locator("body").innerText()
      return (
        body.includes("独立正文旧草稿") &&
        body.includes("独立思考更正") &&
        !body.includes("独立思考旧草稿")
      )
    }, "reasoning-only snapshot preserves existing body")
    await independentMessage("AIMessage", { content: "" })
    await until(async () => {
      const body = await page.locator("body").innerText()
      return !body.includes("独立正文旧草稿") && body.includes("独立思考更正")
    }, "explicit empty body preserves reasoning")
    await independentMessage("AIMessage", {
      content: "独立正文恢复",
      additional_kwargs: { reasoning_content: "" }
    })
    await until(async () => {
      const body = await page.locator("body").innerText()
      return body.includes("独立正文恢复") && !body.includes("独立思考更正")
    }, "explicit empty reasoning preserves body")
    for (let index = 0; index < 2; index += 1) {
      await independentMessage("AIMessageChunk", {
        content: "重复",
        additional_kwargs: { reasoning_content: "独立思考重复" }
      })
    }
    await until(async () => {
      const body = await page.locator("body").innerText()
      return (
        body.includes("独立正文恢复重复重复") &&
        body.includes("独立思考重复独立思考重复") &&
        !body.includes("独立思考更正")
      )
    }, "independent cleared fields accept repeated subsequent deltas")
    assert.deepEqual(errors, [])
    results.push(
      "foreground snapshots preserve missing fields, independently clear text/reasoning and accept repeated deltas"
    )
    const collisionSerializer = createStreamDataSerializer()
    const collisionFrames: Array<[string, Record<string, unknown>]> = [
      [
        "AIMessageChunk",
        {
          id: "collision-request",
          content: "",
          tool_calls: [
            { id: "collision-call", name: "read_file", args: { path: "collision-proof.txt" } }
          ]
        }
      ],
      [
        "ToolMessage",
        {
          id: "collision-shared",
          tool_call_id: "collision-call",
          name: "read_file",
          content: "碰撞工具原始结果"
        }
      ],
      ["AIMessageChunk", { id: "collision-shared", content: "碰撞助手旧草稿" }],
      ["AIMessage", { id: "collision-shared", content: "碰撞助手更正正文" }],
      ["AIMessageChunk", { id: "collision-shared", content: "及后续分片" }],
      [
        "ToolMessage",
        {
          id: "collision-shared",
          tool_call_id: "collision-call",
          name: "read_file",
          content: "碰撞工具更新结果"
        }
      ]
    ]
    for (const [kind, kwargs] of collisionFrames) {
      await send({
        type: "stream",
        mode: "messages",
        ...collisionSerializer("messages", [serialized(kind, kwargs), { langgraph_node: "agent" }])
      })
    }
    await until(
      async () => (await page.locator("body").innerText()).includes("碰撞助手更正正文及后续分片"),
      "same-provider-ID assistant rewrite and continuation"
    )
    const toolHeader = page.getByRole("button").filter({ hasText: "collision-proof.txt" }).first()
    await toolHeader.click()
    await until(
      async () => (await page.locator("body").innerText()).includes("碰撞工具更新结果"),
      "same-provider-ID tool result remains in its tool card"
    )
    assert.equal((await page.locator("body").innerText()).includes("碰撞助手旧草稿"), false)
    assert.deepEqual(errors, [])
    results.push(
      "same provider ID preserves tool card, assistant rewrite and continuation in React"
    )
    const completionMessage = serialized("AIMessage", {
      id: "completion-visible",
      content: "完成交接后正文必须保留。",
      additional_kwargs: { reasoning_content: "完成交接后思考过程必须保留。" }
    })
    await chunk("AIMessageChunk", {
      id: "completion-visible",
      content: "完成交接后正文必须保留。",
      additional_kwargs: { reasoning_content: "完成交接后思考过程必须保留。" }
    })
    // A short final values frame followed by metadata-only values must retain
    // both final fields when the live layer hands off to durable history.
    await send({ type: "stream", mode: "values", data: { messages: [completionMessage] } })
    await send({ type: "stream", mode: "values", data: { todos: [] } })
    const assertCompletionVisible = async () => {
      await until(
        async () => (await page.locator("body").innerText()).includes("完成交接后正文必须保留。"),
        "completed answer remains visible"
      )
      // Done can replace the live row with its durable counterpart after the
      // body is already visible. Re-locate that row's disclosure after a remount
      // instead of assuming the live row's expanded state survives the handoff.
      await until(async () => {
        const row = page
          .locator("[data-chat-message-row]")
          .filter({ hasText: "完成交接后正文必须保留。" })
          .last()
        const disclosure = row.getByRole("button", { name: "思考", exact: true })
        if (
          (await disclosure.count()) &&
          (await disclosure.getAttribute("aria-expanded")) !== "true"
        )
          await disclosure.click()
        return (await row.innerText()).includes("完成交接后思考过程必须保留。")
      }, "completed reasoning remains visible")
    }
    await assertCompletionVisible()
    await page.screenshot({ path: join(artifacts, "stream-fixed.png") })
    const metrics = await app.evaluate(({ app }) =>
      app.getAppMetrics().map((m) => ({ type: m.type, cpu: m.cpu, memory: m.memory }))
    )
    await send({ type: "done" })
    await assertCompletionVisible()
    await until(
      () =>
        page.evaluate(async (threadId) => {
          const page = await (window as unknown as FixtureWindow).api.threads.getMessagesPage(
            threadId,
            { limit: 500 }
          )
          return page.messages.some(
            (message) =>
              message.content === "完成交接后正文必须保留。" &&
              message.reasoning === "完成交接后思考过程必须保留。"
          )
        }, ids[0]),
      "completion handoff persists both fields"
    )
    await page.getByText(titles[1], { exact: true }).first().click()
    await page.getByText(titles[0], { exact: true }).first().click()
    await assertCompletionVisible()
    assert.deepEqual(errors, [])
    results.push("answer and reasoning survive done, durable writeback and history navigation")
    await page.screenshot({ path: join(artifacts, "completion-visible.png") })

    const mirrored: Array<{ threadId: string; event: unknown }> = []
    const managedDelivery = createManagedTransportAgentRunDelivery({
      mirror: (threadId, event) => {
        mirrored.push({ threadId, event })
      },
      broadcast: () => {
        throw new Error("Ambient summaries must use the standing stream")
      }
    })
    const managedSerializer = createStreamDataSerializer()
    const managedSend = async (payload: unknown) => {
      managedDelivery.send(`agent:stream:${ids[0]}:coordinator-internal`, payload)
      for (const item of mirrored.splice(0)) {
        await app!.evaluate(({ BrowserWindow }, { threadId, event }) => {
          BrowserWindow.fromId(
            (globalThis as unknown as MainFixture).fixtureWindowId
          )!.webContents.send(`scheduler:stream:${threadId}`, event)
        }, item)
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
        )
      }
    }
    const managedMessage = async (kind: string, kwargs: Record<string, unknown>) => {
      await managedSend({
        type: "stream",
        mode: "messages",
        ...managedSerializer("messages", [serialized(kind, kwargs), {}])
      })
    }
    await managedMessage("AIMessageChunk", {
      id: "managed-call",
      content: "",
      tool_calls: [{ id: "managed-tool", name: "read_file", args: { path: "managed-proof.txt" } }]
    })
    await managedMessage("ToolMessage", {
      id: "managed-result",
      tool_call_id: "managed-tool",
      name: "read_file",
      content: "后台工具结果"
    })
    await managedMessage("AIMessageChunk", {
      id: "managed-answer",
      content: "后台旧草稿",
      additional_kwargs: { reasoning_content: "后台旧思考" }
    })
    await managedMessage("AIMessage", {
      id: "managed-answer",
      content: "后台更正正文",
      additional_kwargs: { reasoning_content: "后台更正思考" }
    })
    await managedMessage("AIMessageChunk", {
      id: "managed-answer",
      content: "及工具后续写。",
      additional_kwargs: { reasoning_content: "及继续思考。" }
    })
    for (let index = 0; index < 2; index += 1) {
      await managedMessage("AIMessageChunk", {
        id: "managed-answer",
        content: "重复",
        additional_kwargs: { reasoning_content: "重复" }
      })
    }
    await until(
      async () =>
        (await page.locator("body").innerText()).includes("后台更正正文及工具后续写。重复重复"),
      "managed summary shows corrected text and subsequent deltas"
    )
    assert.equal((await page.locator("body").innerText()).includes("后台旧草稿"), false)
    for (const button of await page.getByRole("button", { name: "思考", exact: true }).all()) {
      if ((await button.getAttribute("aria-expanded")) !== "true") await button.click()
    }
    await until(
      async () =>
        (await page.locator("body").innerText()).includes("后台更正思考及继续思考。重复重复"),
      "managed reasoning rebases with the snapshot"
    )
    await managedSend({ type: "done" })
    assert.deepEqual(errors, [])
    results.push(
      "UAT ambient summary delivery renders tool follow-up, snapshot corrections and subsequent text/reasoning in React"
    )

    // Remove the entire renderer UI to verify the real main-process timeout
    // fallback, then crash its process to verify the immediate native path.
    await app.evaluate(async ({ BrowserWindow, dialog }) => {
      ;(globalThis as unknown as MainFixture).nativeDialogs = []
      dialog.showMessageBox = (async (_window, options) => {
        ;(globalThis as unknown as MainFixture).nativeDialogs.push(options)
        return { response: 0, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
      const w = BrowserWindow.fromId((globalThis as unknown as MainFixture).fixtureWindowId)!
      await w.loadURL("data:text/html,<title>Fixture blank renderer</title>")
      w.close()
    })
    await until(
      () => app!.evaluate(() => (globalThis as unknown as MainFixture).nativeDialogs.length === 1),
      "native close fallback after renderer timeout",
      20_000
    )
    results.push("blank renderer close prompt falls back to native dialog")
    // Playwright Fetch interception can stall file navigation after a renderer
    // crash. Keep HTTP blocked in Electron while removing that CDP interference.
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.fromId((globalThis as unknown as MainFixture).fixtureWindowId)!
      w.webContents.session.webRequest.onBeforeRequest(
        { urls: ["http://*/*", "https://*/*"] },
        (_details, callback) => callback({ cancel: true })
      )
    })
    await app.context().unrouteAll()
    // UAT recovers the first renderer process crash once. Exercise that policy
    // before checking that a second crash still allows a native close prompt.
    await app.evaluate(async ({ app, BrowserWindow }) => {
      const w = BrowserWindow.fromId((globalThis as unknown as MainFixture).fixtureWindowId)!
      await w.loadFile(`${app.getAppPath()}/out/renderer/index.html`)
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Renderer did not recover")), 15_000)
        w.webContents.once("did-finish-load", () => {
          clearTimeout(timeout)
          resolve()
        })
        w.webContents.forcefullyCrashRenderer()
      })
    })
    // Playwright retains the old Page's crashed flag after Electron recovers
    // the process. Verify the recovered DOM through the surviving webContents,
    // without issuing a second/manual reload that would mask recovery failure.
    await until(
      () =>
        app!.evaluate(({ BrowserWindow }, title) => {
          const w = BrowserWindow.fromId((globalThis as unknown as MainFixture).fixtureWindowId)!
          return w.webContents.executeJavaScript(`(() => {
            const label = [...document.querySelectorAll("*")].find(element =>
              element.children.length === 0 && element.textContent === ${JSON.stringify(title)}
            )
            if (!label) return false
            label.click()
            return true
          })()`)
        }, titles[0]),
      "recovered thread is selectable"
    )
    await until(
      () =>
        app!.evaluate(({ BrowserWindow }) => {
          const w = BrowserWindow.fromId((globalThis as unknown as MainFixture).fixtureWindowId)!
          return w.webContents.executeJavaScript(`(() => {
            for (const button of document.querySelectorAll("button")) {
              if (button.textContent.trim() === "思考" && button.getAttribute("aria-expanded") !== "true") {
                button.click()
              }
            }
            return document.body.innerText.includes("完成交接后正文必须保留。") &&
              document.body.innerText.includes("完成交接后思考过程必须保留。")
          })()`)
        }),
      "recovered DOM restores saved answer and reasoning"
    )
    results.push("first renderer crash reloads once and restores saved answer and reasoning")
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.fromId(
        (globalThis as unknown as MainFixture).fixtureWindowId
      )!.webContents.forcefullyCrashRenderer()
    )
    await until(
      () =>
        app!.evaluate(({ BrowserWindow }) =>
          BrowserWindow.fromId(
            (globalThis as unknown as MainFixture).fixtureWindowId
          )!.webContents.isCrashed()
        ),
      "renderer crash"
    )
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.fromId((globalThis as unknown as MainFixture).fixtureWindowId)!.close()
    )
    await until(
      () => app!.evaluate(() => (globalThis as unknown as MainFixture).nativeDialogs.length === 2),
      "immediate native close after crash",
      3_000
    )
    results.push("crashed renderer immediately offers native close; cancel preserves window")
    writeFileSync(
      join(artifacts, "result.json"),
      JSON.stringify(
        { results, errors, metrics, responsiveness, tableScroll, isolated, packaged: Boolean(packaged) },
        null,
        2
      )
    )
    console.log(JSON.stringify({ results, errors, artifacts }))
  } catch (error) {
    if (app) {
      const failedPage = await app.firstWindow().catch(() => undefined)
      if (failedPage) {
        await failedPage.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {})
        const body = await failedPage
          .locator("body")
          .innerText()
          .catch(() => "unavailable")
        writeFileSync(join(artifacts, "failure-ui.txt"), body)
      }
    }
    writeFileSync(
      join(artifacts, "failure.json"),
      JSON.stringify({ error: String(error), results, errors, isolated }, null, 2)
    )
    throw error
  } finally {
    if (app) await app.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
