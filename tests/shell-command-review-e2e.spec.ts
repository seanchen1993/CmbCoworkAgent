/** Build first, then run with tsx. Uses real Electron/IPC/runtime and a localhost-only model. */
import assert from "node:assert/strict"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron, type ElectronApplication, type Page } from "playwright"

type Approval = {
  id: string
  command: string
  cwd: string
  reason: string
  allowed_decisions: string[]
  allowed_approval_types: string[]
  tool_call: { id: string }
}
type FixtureWindow = Window & {
  shellReviewFixture: {
    requests: Approval[]
    terminal?: { type: string; [key: string]: unknown }
    cleanup: () => void
  }
}

const root = resolve(__dirname, "..")
const appOut = resolve(process.env.BOT_TEST_APP_OUT ?? join(root, "out"))
const requireLocal = createRequire(join(root, "package.json"))
const binary = requireLocal("electron") as string
const artifacts = realpathSync.native(
  mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "cmb-shell-review-e2e-"))
)
const dataRoot = join(artifacts, "data")
const workspace = join(artifacts, "workspace")
const evidence = join(workspace, "executions.txt")
const command = "node probe.cjs"
for (const path of [dataRoot, workspace]) mkdirSync(path, { recursive: true })
writeFileSync(
  join(workspace, "probe.cjs"),
  "require('fs').appendFileSync('executions.txt', 'EXECUTED\\n'); console.log('SHELL_REVIEW_EXECUTED')\n"
)
writeFileSync(
  join(dataRoot, "userinfo-models.json"),
  JSON.stringify({ sapId: "localhost-fixture", userName: "Local fixture" })
)

async function main(): Promise<void> {
  assert.ok(existsSync(join(appOut, "main/index.js")), "Run npm run build first")
  const errors: string[] = []
  const modelResults = new Map<number, string>()
  const modelTools = new Map<number, number>()
  const modelToolResponses = new Map<number, string>()
  let completionSequence = 0
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/chat/completions")
      let text = ""
      for await (const chunk of request) text += chunk
      const body = JSON.parse(text)
      const messages = body.messages as Array<{ role: string; content?: unknown }>
      const lastUser = messages.findLastIndex((message) => message.role === "user")
      const scenario = Number(
        JSON.stringify(messages[lastUser]).match(/SHELL_REVIEW_E2E_(\d+)/)?.[1]
      )
      assert.ok(Number.isInteger(scenario) && scenario > 0, "Known test turn")
      const tool = messages.slice(lastUser + 1).find((message) => message.role === "tool")
      if (tool) modelResults.set(scenario, JSON.stringify(tool.content))
      else modelTools.set(scenario, (modelTools.get(scenario) ?? 0) + 1)
      const delta = tool
        ? { role: "assistant", content: `SHELL_REVIEW_DONE_${scenario}` }
        : {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `shell-review-${scenario}`,
                type: "function",
                function: { name: "execute", arguments: JSON.stringify({ command }) }
              }
            ]
          }
      assert.equal(body.stream, true)
      const completionId = `shell-review-response-${++completionSequence}`
      if (!tool) modelToolResponses.set(scenario, completionId)
      response.writeHead(200, { "content-type": "text/event-stream" })
      for (const [value, finish] of [
        [delta, null],
        [{}, tool ? "stop" : "tool_calls"]
      ]) {
        response.write(
          `data: ${JSON.stringify({
            id: completionId,
            object: "chat.completion.chunk",
            model: "local",
            choices: [{ index: 0, delta: value, finish_reason: finish }]
          })}\n\n`
        )
      }
      response.end("data: [DONE]\n\n")
    } catch (error) {
      errors.push(String(error))
      response.writeHead(500).end(JSON.stringify({ error: { message: String(error) } }))
    }
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const { port } = server.address() as { port: number }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => value && /^(path|systemroot|windir|comspec|pathext|temp|tmp)$/i.test(key)
    )
  ) as Record<string, string>
  for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    env[key] = join(artifacts, key)
    mkdirSync(env[key], { recursive: true })
  }
  Object.assign(env, {
    CMB_COWORK_AGENT_HOME: dataRoot,
    CMB_TASK_CARDS_MOCK: "1",
    CMB_E2E_DISABLE_GPU: "1",
    CMB_E2E_ELECTRON_BIN: binary,
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost"
  })
  let app: ElectronApplication | undefined
  let page: Page | undefined
  try {
    app = await _electron.launch({
      executablePath:
        process.platform === "win32" ? join(root, "tests/support/electron-launcher.cmd") : binary,
      args: [join(appOut, "main/index.js"), `--user-data-dir=${join(artifacts, "electron")}`],
      cwd: root,
      env,
      timeout: 60_000
    })
    for (const stream of [app.process().stdout, app.process().stderr]) {
      stream?.on("data", (data) => appendFileSync(join(artifacts, "electron.log"), data))
    }
    await app.context().route(/^https?:/, (route) => route.abort())
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1008, height: 696 })
    await page.waitForFunction(() => Boolean(window.api?.threads))
    await app.evaluate(({ BrowserWindow, ipcMain }) => {
      ipcMain.removeHandler("open-login-page")
      ipcMain.handle("open-login-page", () => undefined)
      for (const window of BrowserWindow.getAllWindows()) window.hide()
    })
    await page.evaluate("globalThis.__name = (value) => value")
    const threadId = await page.evaluate(
      async ({ port, workspace }) => {
        const api = window.api
        await api.models.setCustomConfig({
          id: "shell-review-local",
          name: "Shell review local",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: "local",
          apiKey: "local-only",
          maxTokens: 64000,
          maxOutputTokens: 1024
        })
        await api.models.setDefault("custom:shell-review-local")
        await api.routing.setMode("pinned")
        await api.sandbox.completeNux("none")
        await api.sandbox.setYoloMode(true)
        const thread = await api.threads.create({
          title: "Shell review E2E",
          workspacePath: workspace,
          model: "custom:shell-review-local"
        })
        await api.workspace.set(thread.thread_id, workspace)
        return thread.thread_id
      },
      { port, workspace }
    )
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByText("Shell review E2E", { exact: true }).first().click({ timeout: 60_000 })
    await page.evaluate("globalThis.__name = (value) => value")
    assert.equal(await page.evaluate(() => window.api.sandbox.getYoloMode()), true)

    for (const scenario of [1, 2, 3]) {
      await page.evaluate(
        ({ threadId, scenario }) => {
          const api = window.api
          const state = ((window as FixtureWindow).shellReviewFixture = {
            requests: [] as Approval[],
            terminal: undefined,
            cleanup: () => {}
          })
          const offApproval = api.sandbox.onApprovalRequest(threadId, (request) => {
            state.requests.push(request as Approval)
          })
          const offStream = api.agent.invoke(
            threadId,
            `SHELL_REVIEW_E2E_${scenario}: Run node probe.cjs exactly once.`,
            (event) => {
              if (event.type === "done" || event.type === "error") {
                state.terminal = event
                state.cleanup()
              }
            },
            "custom:shell-review-local",
            "normal",
            false,
            // Match the composer's stable user-turn identity used by history replay.
            `shell-review-user-${scenario}`
          )
          state.cleanup = () => {
            offApproval()
            offStream()
          }
        },
        { threadId, scenario }
      )
      await page.waitForFunction(
        () => {
          const state = (window as FixtureWindow).shellReviewFixture
          if (state.terminal)
            throw new Error(`Turn ended before approval: ${JSON.stringify(state)}`)
          return state.requests.length > 0
        },
        undefined,
        { timeout: 60_000 }
      )
      const requests = await page.evaluate(
        () => (window as FixtureWindow).shellReviewFixture.requests
      )
      assert.equal(
        requests.length,
        1,
        "One approval for each unknown command, including after approval"
      )
      assert.equal(requests[0].command, command)
      assert.equal(resolve(requests[0].cwd), resolve(workspace))
      assert.deepEqual([...requests[0].allowed_decisions].sort(), ["approve", "reject"])
      assert.deepEqual([...requests[0].allowed_approval_types].sort(), ["approve", "reject"])
      assert.match(requests[0].reason, /副作用/)
      assert.equal(existsSync(evidence), scenario > 2, "Unknown command cannot run before approval")
      if (scenario === 3) assert.equal(readFileSync(evidence, "utf8"), "EXECUTED\n")
      const run = page.getByRole("button", { name: "运行", exact: true })
      await run.waitFor({ state: "visible", timeout: 20_000 })
      assert.equal(await run.count(), 1)
      assert.equal(
        await page.locator("[data-approval-cwd]").innerText(),
        `工作目录 ${requests[0].cwd}`
      )
      assert.equal(await page.getByRole("button", { name: "本会话允许", exact: true }).count(), 0)
      assert.equal(await page.getByRole("button", { name: "始终允许", exact: true }).count(), 0)
      await page.screenshot({ path: join(artifacts, `approval-${scenario}.png`) })
      await page
        .getByRole("button", { name: scenario === 1 ? "拒绝" : "运行", exact: true })
        .click()
      await page.waitForFunction(
        () => Boolean((window as FixtureWindow).shellReviewFixture.terminal),
        undefined,
        { timeout: 60_000 }
      )
      const state = await page.evaluate(() => {
        const { requests, terminal } = (window as FixtureWindow).shellReviewFixture
        return { requests, terminal }
      })
      assert.equal(state.terminal?.type, "done", JSON.stringify(state.terminal))
      assert.equal(state.requests.length, 1, "No second prompt for the same invocation")
      assert.equal(modelTools.get(scenario), 1, "Model invokes one execute tool per turn")
      const result = modelResults.get(scenario) ?? ""
      assert.match(
        result,
        scenario === 1
          ? /Command execution status: rejected/
          : /Command execution status: succeeded/
      )
      if (scenario === 1) assert.equal(existsSync(evidence), false, "Rejection has no side effects")
      else assert.equal(readFileSync(evidence, "utf8"), "EXECUTED\n".repeat(scenario - 1))
      const history = JSON.stringify(
        await page.evaluate((id) => window.api.threads.getHistory(id), threadId)
      )
      assert.match(history, new RegExp(`SHELL_REVIEW_DONE_${scenario}`))
      assert.match(
        history,
        scenario === 1
          ? /Command execution status: rejected/
          : /Command execution status: succeeded/
      )
      console.log(
        `PASS turn ${scenario}: YOLO enabled, one prompt, ${scenario === 1 ? "rejected" : "approved"}`
      )
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(await page.evaluate(() => window.api.sandbox.getApprovalRules()), [])
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByText("Shell review E2E", { exact: true }).first().click()
    await page.evaluate("globalThis.__name = (value) => value")
    await page
      .getByText("SHELL_REVIEW_DONE_3", { exact: true })
      .last()
      .waitFor({ state: "visible" })
    const viewport = page.locator("[data-chat-scroll] [data-radix-scroll-area-viewport]")
    const persistedBadges = new Map<string, string[]>()
    // History is virtualized even for short chats. Visit its rows through real
    // scrolling instead of assuming all three tool calls coexist in the DOM.
    await viewport.hover()
    for (let step = 0; step < 50; step++) {
      // Give the virtualizer its scroll/render turn; this bounded driver timer
      // also works when Electron's hidden window throttles animation frames.
      await page.waitForTimeout(100)
      const snapshot = await viewport.evaluate(
        (element, command) => ({
          top: element.scrollTop,
          height: element.clientHeight,
          rows: Array.from(element.querySelectorAll<HTMLElement>("[data-chat-message-row]"))
            .filter(
              (row) =>
                row.getAttribute("data-message-role") === "assistant" &&
                Array.from(row.querySelectorAll("[data-chat-search-text]")).some((summary) =>
                  summary.textContent?.includes(command)
                )
            )
            .map((row) => ({
              id: row.getAttribute("data-chat-message-id")!,
              badges: Array.from(row.querySelectorAll("*"))
                .filter(
                  (node) =>
                    node.childElementCount === 0 &&
                    /^(?:OK|REJECTED|ERROR|UNKNOWN|BLOCKED|REVIEW|TIMEOUT|APPROVAL|QUEUED|RUNNING|INTERRUPTED)$/.test(
                      node.textContent ?? ""
                    )
                )
                .map((node) => node.textContent!)
            }))
        }),
        command
      )
      for (const row of snapshot.rows) persistedBadges.set(row.id, row.badges)
      if (snapshot.top <= 1) break
      await page.mouse.wheel(0, -Math.max(100, snapshot.height * 0.75))
      await page.waitForFunction((previousTop) => {
        const element = document.querySelector(
          "[data-chat-scroll] [data-radix-scroll-area-viewport]"
        )
        return element && element.scrollTop < previousTop - 1
      }, snapshot.top)
    }
    console.log("Persisted command badges", [...persistedBadges.entries()])
    assert.equal(persistedBadges.size, 3, "All persisted command rows are reachable by scrolling")
    assert.equal(modelToolResponses.size, 3)
    for (const [scenario, responseId] of modelToolResponses) {
      assert.deepEqual(persistedBadges.get(responseId), [scenario === 1 ? "REJECTED" : "OK"])
    }
    await page.screenshot({ path: join(artifacts, "persisted-results.png") })
    console.log(
      `PASS real Electron shell approval, execution, model feedback and persistence. Artifacts: ${artifacts}`
    )
  } catch (error) {
    if (page && !page.isClosed()) {
      await page.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {})
      const body = await page
        .locator("body")
        .innerText()
        .catch(() => "Unavailable")
      appendFileSync(join(artifacts, "electron.log"), `\nE2E failure UI:\n${body}\n`)
    }
    throw error
  } finally {
    await app?.close()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  }
}

main().catch((error) => {
  console.error(error)
  console.error(`Artifacts: ${artifacts}`)
  process.exitCode = 1
})
