import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { getCurrentBrowserCdpPort, workbenchCdpUrl } from "../../cdp/browser-cdp"
import { BrowserScriptExecutionCancelledError, connectInAppBrowser } from "./browser-connection-service"
import { applyScriptRecordingVariableValues, extractScriptRecordingDeviceViewport, normalizeScriptForPlaywrightTest } from "../../../../shared/browser-script-recording"
import { adaptRecordedScriptForPlayback } from "./recording-compatibility-adapter"
import type { BrowserScriptExecutionInput, BrowserScriptExecutionState } from "../../../../shared/browser-types"

const require = createRequire(import.meta.url)
const MAX_PLAYBACK_ERROR_CHARS = 16_000
const listeners = new Set<(state: BrowserScriptExecutionState) => void>()
let state: BrowserScriptExecutionState = { status: "idle" }
type ActiveExecution = { cancelled: boolean; child?: ChildProcess; sessionId?: string }
let active: ActiveExecution | null = null
function emit(next: BrowserScriptExecutionState): void {
  state = { ...next }
  for (const listener of listeners) listener({ ...state })
}
export function getBrowserScriptExecutionState(): BrowserScriptExecutionState { return { ...state } }
export function onBrowserScriptExecutionStateChange(listener: (state: BrowserScriptExecutionState) => void): () => void {
  listeners.add(listener)
  listener(getBrowserScriptExecutionState())
  return () => { listeners.delete(listener) }
}
export function isBrowserScriptExecutionCancelledError(error: unknown): boolean {
  return error instanceof BrowserScriptExecutionCancelledError
}
function stopChild(child?: ChildProcess): void {
  if (!child?.pid) return
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    return
  }
  try {
    process.kill(-child.pid, "SIGTERM")
  } catch { child.kill("SIGTERM") }
}
export async function cancelRecordingScriptExecutionInBuiltinBrowser(
  sessionId?: string
): Promise<boolean> {
  if (!active || active.cancelled || (sessionId !== undefined && active.sessionId !== sessionId))
    return false
  active.cancelled = true
  const child = active.child
  stopChild(child)
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        try {
          if (process.platform === "win32") stopChild(child)
          else if (child.pid) process.kill(-child.pid, "SIGKILL")
        } catch { /* The process may have exited already. */ }
        resolve()
      }, 3_000)
      child.once("exit", () => { clearTimeout(timeout); resolve() })
    })
  }
  return true
}
function makeTestSource(script: string, fixturePath: string): string {
  const replacement = `from ${JSON.stringify(fixturePath)}`
  const pattern = /from\s*(['"])@playwright\/test\1/gu
  if (pattern.test(script)) return script.replace(pattern, replacement)
  if (/\btest\s*\(/u.test(script)) throw new Error("测试脚本需要从 @playwright/test 导入 test")
  return `import { test, expect } ${replacement};\ntest("recorded script flow", async ({ page }) => {\n${script}\n});\n`
}
function failureFromReport(report: unknown, testSource: string): string | undefined {
  const lines = testSource.split(/\r?\n/u)
  type ReportError = { message?: string; location?: { file?: string; line?: number } }
  type ReportNode = { errors?: ReportError[]; suites?: ReportNode[]; specs?: Array<{ tests?: Array<{ results?: ReportNode[] }> }> }
  const visit = (node: ReportNode): string | undefined => {
    const message = node.errors?.find((error) => error.message)?.message
    if (message) {
      const line = node.errors?.find((error) => error.location?.file?.endsWith("recorded.spec.ts"))?.location?.line
      const location = line ? `第 ${line} 行失败：${lines[line - 1]?.trim() ?? ""}\n` : ""
      return location + message.replace(/\x1b\[[0-9;]*m/gu, "")
    }
    for (const suite of node.suites ?? []) { const failure = visit(suite); if (failure) return failure }
    for (const spec of node.specs ?? []) for (const test of spec.tests ?? []) for (const result of test.results ?? []) {
      const failure = visit(result)
      if (failure) return failure
    }
    return undefined
  }
  return report && typeof report === "object" ? visit(report as ReportNode) : undefined
}
async function runTestRunner(directory: string, cdpPort: number, sessionId: string | undefined, targetId: string, workspacePath: string | null | undefined, execution: ActiveExecution, testSource: string): Promise<void> {
  const cli = path.join(path.dirname(require.resolve("playwright/package.json")), "cli.js")
  const child = spawn(process.execPath, [cli, "test", "--config", path.join(directory, "playwright.config.cjs")], {
    cwd: workspacePath?.trim() || directory,
    detached: process.platform !== "win32",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1",
        CMB_PLAYBACK_CDP_URL: workbenchCdpUrl(cdpPort, sessionId), CMB_PLAYBACK_TARGET_ID: targetId },
    stdio: ["ignore", "pipe", "pipe"]
  })
  execution.child = child
  if (execution.cancelled) stopChild(child)
  let output = ""
  const append = (chunk: Buffer): void => { output = (output + chunk.toString()).slice(-32_000) }
  child.stdout?.on("data", append)
  child.stderr?.on("data", append)
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code) => resolve(code ?? 1))
  })
  if (execution.cancelled) throw new BrowserScriptExecutionCancelledError()
  if (exitCode === 0) return
  let message: string | undefined
  try { message = failureFromReport(JSON.parse(await fs.readFile(path.join(directory, "report.json"), "utf8")), testSource) } catch { /* No report on startup failure. */ }
  throw new Error((message || output.trim() || `Playwright Test 退出码 ${exitCode}`).slice(0, MAX_PLAYBACK_ERROR_CHARS))
}
export async function executeRecordingScriptInBuiltinBrowser(input: BrowserScriptExecutionInput): Promise<void> {
  const script = input.script?.trim()
  if (!script) throw new Error("当前没有可执行的脚本内容")
  if (active) throw new Error("当前已有回放正在执行")
  const execution: ActiveExecution = { cancelled: false, sessionId: input.sessionId }
  active = execution
  const startedAt = new Date().toISOString()
  const base: BrowserScriptExecutionState = {
    status: "running",
    sessionId: input.sessionId,
    fileName: input.fileName?.trim() || input.label?.trim() || "当前脚本",
    label: input.label?.trim() || input.fileName?.trim() || "当前脚本", threadId: input.threadId ?? null, startedAt
  }
  emit(base)
  let directory: string | undefined
  try {
    const { context, page } = await connectInAppBrowser({
      sessionId: input.sessionId,
      threadId: input.threadId, workspacePath: input.workspacePath,
      deviceViewport: extractScriptRecordingDeviceViewport(script), isCancelled: () => execution.cancelled
    })
    if (execution.cancelled) throw new BrowserScriptExecutionCancelledError()
    const session = await context.newCDPSession(page)
    let targetId: string
    try { targetId = (await session.send("Target.getTargetInfo")).targetInfo.targetId }
    finally { await session.detach() }
    if (execution.cancelled) throw new BrowserScriptExecutionCancelledError()
    const cdpPort = getCurrentBrowserCdpPort()
    if (cdpPort === null) throw new Error("Browser CDP endpoint is not configured")
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "cmb-browser-playback-"))
    const fixturePath = path.join(directory, "fixture.cjs")
    await fs.writeFile(fixturePath, `const { test: base, expect } = require(${JSON.stringify(require.resolve("playwright/test"))});
const { chromium } = require(${JSON.stringify(require.resolve("playwright"))});
const test = base.extend({ page: async ({}, use) => {
  const browser = await chromium.connectOverCDP(process.env.CMB_PLAYBACK_CDP_URL);
  try {
    let target;
    for (const context of browser.contexts()) for (const page of context.pages()) {
      try {
        const session = await context.newCDPSession(page);
        try { if ((await session.send('Target.getTargetInfo')).targetInfo.targetId === process.env.CMB_PLAYBACK_TARGET_ID) target = page; }
        finally { await session.detach(); }
      } catch { /* A tab may close while the target list is being scanned. */ }
    }
    if (!target) throw new Error('未找到内置浏览器的 CDP 页面');
    await use(target);
  } finally { await browser.close(); }
} });
module.exports = { test, expect };
`)
    const normalizedScript = normalizeScriptForPlaywrightTest(applyScriptRecordingVariableValues(script, input.variableValues))
    const testSource = makeTestSource(adaptRecordedScriptForPlayback(normalizedScript), fixturePath)
    await fs.writeFile(path.join(directory, "recorded.spec.ts"), testSource)
    await fs.writeFile(path.join(directory, "playwright.config.cjs"), `module.exports = { testDir: __dirname, testMatch: 'recorded.spec.ts', outputDir: ${JSON.stringify(path.join(directory, "test-results"))}, workers: 1, reporter: [['json', { outputFile: ${JSON.stringify(path.join(directory, "report.json"))} }]], use: { trace: 'off', screenshot: 'off', video: 'off' } };\n`)
    if (execution.cancelled) throw new BrowserScriptExecutionCancelledError()
    await runTestRunner(directory, cdpPort, input.sessionId, targetId, input.workspacePath, execution, testSource)
    emit({ ...base, status: "completed", endedAt: new Date().toISOString(), progressPercent: 100 })
  } catch (error) {
    if (execution.cancelled || isBrowserScriptExecutionCancelledError(error)) {
      emit({ ...base, status: "cancelled", endedAt: new Date().toISOString() })
      throw new BrowserScriptExecutionCancelledError()
    }
    const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_PLAYBACK_ERROR_CHARS)
    emit({ ...base, status: "error", error: message, endedAt: new Date().toISOString() })
    throw error
  } finally {
    try {
      if (directory) await fs.rm(directory, { recursive: true, force: true })
    } finally {
      if (active === execution) active = null
    }
  }
}
