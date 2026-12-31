import { app, BrowserWindow } from "electron"
import { createServer } from "node:http"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { chromium } from "playwright-core"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { BrowserService } from "../../src/main/browser/core/browser-service"
import {
  configureBrowserCdpEndpoint,
  workbenchCdpUrl
} from "../../src/main/browser/cdp/browser-cdp"
import { listenWorkbenchBrowser } from "../../src/main/browser/cdp/workbench-server"

// Each invocation runs in a fresh Electron process and uses only synthetic pages
// and cookies. No existing application/browser profile is opened.
const [driver, destination, race] = process.argv.slice(2)
const noDebuggerWait = process.argv.includes("--no-debugger-wait")
const root = process.env.BROWSER_COLD_TEST_ROOT!
app.setPath("userData", join(root, "profile"))
app.on("window-all-closed", () => {})
if (process.platform === "darwin") app.setActivationPolicy("accessory")

const started = Date.now()
function log(event: string, data: Record<string, unknown> = {}) {
  console.log("COLD_PROBE", JSON.stringify({ elapsedMs: Date.now() - started, event, ...data }))
}

async function run() {
  await app.whenReady()
  log("versions", {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    platform: process.platform,
    driver,
    destination,
    race,
    noDebuggerWait
  })
  const server = createServer((request, response) => {
    log("http-request", { second: request.url?.includes("second") })
    response.setHeader("Content-Type", "text/html")
    response.end("<title>Cold navigation fixture</title><p>cold-navigation-pass</p>")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as { port: number }
  const url =
    destination === "http"
      ? `http://127.0.0.1:${address.port}/`
      : "data:text/html,<title>Cold navigation fixture</title><p>cold-navigation-pass</p>"
  const window = new BrowserWindow({ show: false, focusable: false })
  await window.loadURL("about:blank")
  const panel = new BrowserService(() => window)
  await panel.prepareTarget({ visible: false })
  const page = panel.getWebContents()!
  const state = () => ({
    scheme: page.getURL().split(":")[0],
    loading: page.isLoading(),
    rendererPid: page.getOSProcessId()
  })
  log("page-ready", state())
  for (const event of [
    "did-start-loading",
    "did-stop-loading",
    "dom-ready",
    "did-finish-load"
  ] as const)
    page.on(event, () => log(event, state()))
  page.on("did-fail-load", (_event, code, _description, _url, mainFrame) =>
    log("did-fail-load", { code, mainFrame })
  )
  page.on("did-fail-provisional-load", (_event, code, _description, _url, mainFrame) =>
    log("did-fail-provisional-load", { code, mainFrame })
  )
  page.on("render-process-gone", (_event, details) =>
    log("render-process-gone", { reason: details.reason })
  )
  page.debugger.on("message", (_event, method, params, sessionId) => {
    if (
      method.startsWith("Target.") ||
      method === "Debugger.paused" ||
      method === "Page.frameStartedNavigating" ||
      method === "Page.frameNavigated" ||
      (method === "Network.requestWillBeSent" && params.type === "Document") ||
      (method === "Network.responseReceived" && params.type === "Document") ||
      method === "Network.loadingFailed"
    ) {
      log("cdp-event", {
        method,
        scoped: !!sessionId,
        targetType: params.targetInfo?.type,
        waitingForDebugger: params.waitingForDebugger,
        status: params.response?.status,
        errorText: params.errorText
      })
    }
  })
  const send = page.debugger.sendCommand.bind(page.debugger)
  page.debugger.sendCommand = async (method, params, sessionId) => {
    const effectiveParams =
      noDebuggerWait && method === "Target.setAutoAttach"
        ? { ...params, waitForDebuggerOnStart: false }
        : params
    const time = Date.now()
    if (method === "Page.navigate") log("native-navigate-sent", state())
    try {
      const result = sessionId
        ? await send(method, effectiveParams, sessionId)
        : await send(method, effectiveParams)
      if (method === "Page.navigate")
        log("native-navigate-reply", { commandMs: Date.now() - time, errorText: result.errorText })
      return result
    } catch (error) {
      log("native-command-error", { method, message: String(error) })
      throw error
    }
  }
  let close = async () => {}
  let navigate: (url: string) => Promise<unknown> = (url) => page.loadURL(url)
  if (driver === "scope") {
    const browser = await chromium.connectOverCDP(panel.getAutomationScope().connect(), {
      isLocal: true
    })
    navigate = (url) =>
      browser.contexts()[0].pages()[0].goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 })
    close = () => browser.close()
  } else if (driver === "mcp") {
    const port = configureBrowserCdpEndpoint({ appendSwitch() {} }, { enabled: true })!
    const stop = await listenWorkbenchBrowser(port, panel)
    const client = new Client({ name: "browser-cold-start-probe", version: "1" })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        join(require.resolve("@playwright/mcp"), "..", "cli.js"),
        `--cdp-endpoint=${workbenchCdpUrl(port)}`
      ],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        PLAYWRIGHT_MCP_OUTPUT_DIR: join(root, "mcp")
      },
      cwd: root,
      stderr: "pipe"
    })
    await client.connect(transport)
    transport.stderr?.on("data", (bytes) => process.stderr.write(bytes))
    navigate = async (url) => {
      const result = await client.callTool({ name: "browser_navigate", arguments: { url } })
      if (result.isError) throw new Error(JSON.stringify(result.content))
      return result
    }
    close = async () => {
      await client.close()
      stop()
    }
  }
  let synchronize = Promise.resolve<unknown>(undefined)
  if (race === "race") {
    // Reproduce the operations the panel performs concurrently on its first mount.
    panel.attach({ visible: false, deferBlank: true, viewportId: "probe" })
    await panel.setViewport({
      viewportId: "probe",
      revision: 1,
      bounds: { x: 0, y: 0, width: 700, height: 500 },
      visible: true,
      metrics: null
    })
    synchronize = panel
      .importProfileData({
        cookies: Array.from({ length: 285 }, (_, index) => ({
          name: `fixture-${index}`,
          value: "synthetic",
          domain: "127.0.0.1",
          path: "/"
        })),
        localStorage: []
      })
      .then(() => log("synthetic-import-done"))
  }
  try {
    const first = navigate(url + "#first").then(
      () => "completed",
      (error) => {
        log("first-error", { message: String(error) })
        return "failed"
      }
    )
    // A timeout must leave a failing result even if a second navigation recovers.
    let timer: ReturnType<typeof setTimeout>
    const result = await Promise.race([
      first,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("pending"), 8_000)
      })
    ])
    clearTimeout(timer!)
    log("first-result", { result, ...state() })
    if (result === "pending") {
      await navigate(url + "#second")
      log("second-result", {
        firstResult: await Promise.race([first, delay(200).then(() => "still-pending")]),
        ...state()
      })
    }
    await synchronize
    if (result !== "completed") return false
    const text = await page.executeJavaScript("document.body.textContent")
    if (!text.includes("cold-navigation-pass"))
      throw new Error("The destination document did not commit")
    return true
  } finally {
    await close()
    panel.disposeAll()
    window.destroy()
    server.closeAllConnections()
    server.close()
  }
}

const deadline = setTimeout(() => {
  log("process-timeout")
  app.exit(2)
}, 25_000)
run().then(
  (passed) => {
    clearTimeout(deadline)
    log("result", { passed })
    app.exit(passed ? 0 : 1)
  },
  (error) => {
    log("fatal", { message: String(error) })
    app.exit(1)
  }
)
