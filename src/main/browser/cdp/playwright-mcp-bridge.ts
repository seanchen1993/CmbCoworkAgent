import type {
  McpCapabilityService,
  McpCapabilityTool,
  McpInvocationResult
} from "../../mcp/capability-types"
import { getCurrentBrowserCdpPort } from "./browser-cdp"
import { localChrome } from "../automation/local-chrome"
import { normalizeMcpInvocationResult } from "../../mcp/result-utils"
import { getGlobalBrowserService } from "../core/browser-service-registry"
import {
  type BrowserAttachOptions,
  type BrowserState
} from "../../../shared/browser-types"

interface PlaywrightBrowserTargetService {
  getState(): BrowserState
  prepareTarget(options?: BrowserAttachOptions): Promise<BrowserState>
  requestPanel(threadId?: string): void
  requestPanelClose?(threadId?: string): void
  detach?(): BrowserState
}

const BROWSER_TARGET_READY_TIMEOUT_MS = 5_000
const PLAYWRIGHT_TAB_LINE_PATTERN =
  /^\s*-\s*(\d+):\s*(\(current\)\s*)?\[.*\]\((.*?)\)(?:\s+\[(?:crashed|isolatedContext: [^\]]+)\])*\s*$/
const UNVERIFIED_TARGET = "无法确认内置浏览器的目标标签页，已取消本次操作。请检查页面后重试。"

interface PlaywrightTabEntry {
  index: number
  current: boolean
  url: string
}

function normalizeProviderName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "")
}

function pickVerifiedTab(result: McpInvocationResult, url: string): PlaywrightTabEntry {
  if (result.isError || !url) throw new Error(UNVERIFIED_TARGET)
  // The tool's Result contains its authoritative list. The same response can
  // repeat those rows under "Open tabs"; that section is diagnostic only.
  const resultSection = /^### Result\s*\n([\s\S]*?)(?=^### |(?![\s\S]))/m.exec(result.text)
  const lines = (resultSection?.[1] ?? result.text).trim().split(/\r?\n/u)
  const indexes = new Set<number>()
  let matching: PlaywrightTabEntry | undefined
  let current = false
  for (const line of lines) {
    const match = PLAYWRIGHT_TAB_LINE_PATTERN.exec(line)
    if (!match) throw new Error(UNVERIFIED_TARGET)
    const tab = { index: Number(match[1]), current: Boolean(match[2]), url: match[3] ?? "" }
    if (!Number.isSafeInteger(tab.index) || indexes.has(tab.index) || (tab.current && current)) {
      throw new Error(UNVERIFIED_TARGET)
    }
    indexes.add(tab.index)
    current ||= tab.current
    if (tab.url === url) {
      // Never guess by title, last index or current selection.
      if (matching) throw new Error(UNVERIFIED_TARGET)
      matching = tab
    }
  }
  if (!matching || !current) throw new Error(UNVERIFIED_TARGET)
  return matching
}

export function shouldPreparePlaywrightInAppBrowser(
  tool: McpCapabilityTool,
  cdpPort: number | null = getCurrentBrowserCdpPort()
): boolean {
  if (cdpPort === null) return false
  if (!tool.toolName.startsWith("browser_")) return false

  const providerNames = [tool.providerAlias, tool.providerDisplayName].map(normalizeProviderName)
  return (
    providerNames.some((name) => name === "inappbrowser") ||
    tool.toolId.startsWith("mcp__inAppBrowser__")
  )
}

function shouldAutoSelectPlaywrightInAppBrowserTab(
  tool: McpCapabilityTool,
  cdpPort: number | null = getCurrentBrowserCdpPort()
): boolean {
  return shouldPreparePlaywrightInAppBrowser(tool, cdpPort) && tool.toolName !== "browser_tabs"
}

export async function preparePlaywrightInAppBrowser(options: {
  toolName?: string
  workspacePath: string
  threadId?: string
  signal?: AbortSignal
  service?: PlaywrightBrowserTargetService | null
}): Promise<void> {
  const { signal } = options
  signal?.throwIfAborted()
  const service = options.service === undefined ? getGlobalBrowserService() : options.service
  if (!service) throw new Error("In-app browser service is unavailable")

  const cdpPort = getCurrentBrowserCdpPort()
  if (cdpPort === null) {
    throw new Error("Browser CDP endpoint is not configured")
  }

  localChrome.requireBuiltin(options.threadId)
  const targetOptions: BrowserAttachOptions = { visible: false }
  // Closing uses the current target and leaves its workspace and panel owner intact.
  if (options.toolName !== "browser_close") {
    targetOptions.workspacePath = options.workspacePath
    service.requestPanel(options.threadId)
  }

  let timeout: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([
      service.prepareTarget(targetOptions),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("内置浏览器未及时就绪，请稍后重试。"))
        }, BROWSER_TARGET_READY_TIMEOUT_MS)
        if (signal) {
          onAbort = () => reject(signal.reason)
          signal.addEventListener("abort", onAbort, { once: true })
          if (signal.aborted) onAbort()
        }
      })
    ])
    signal?.throwIfAborted()
  } finally {
    clearTimeout(timeout)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
}

export function requestPlaywrightInAppBrowserPanelAfterInvoke(options: {
  tool: McpCapabilityTool
  result: McpInvocationResult
  threadId?: string
  browserService?: PlaywrightBrowserTargetService | null
}): void {
  if (!shouldAutoSelectPlaywrightInAppBrowserTab(options.tool)) return
  if (options.result.isError || options.result.fallbackCapabilityId) return

  const browserService =
    options.browserService === undefined ? getGlobalBrowserService() : options.browserService
  if (!browserService) return

  const state = browserService.getState()
  if (!state.created) return

  browserService.requestPanel(options.threadId)
}

export async function invokeMcpToolWithPlaywrightInAppBrowserSupport(options: {
  tool: McpCapabilityTool
  workspacePath: string
  threadId?: string
  args?: Record<string, unknown>
  signal?: AbortSignal
  invoke: (signal?: AbortSignal) => Promise<McpInvocationResult>
  browserService?: PlaywrightBrowserTargetService | null
  prepareBeforeInvoke?: boolean
}): Promise<McpInvocationResult> {
  const inAppBrowser = shouldPreparePlaywrightInAppBrowser(options.tool)
  const signal = inAppBrowser ? options.signal : undefined
  signal?.throwIfAborted()
  if (inAppBrowser && options.threadId && localChrome.route(options.threadId) === "chrome") {
    const result = await localChrome.run(options.threadId, options.tool.toolName, options.args ?? {}, signal)
    return normalizeMcpInvocationResult(options.tool.capabilityId, {
      content: [{ type: "text", text: result.text }]
    })
  }
  if (inAppBrowser && options.tool.toolName === "browser_tabs" && options.args?.action !== "list") {
    throw new Error("内置浏览器只允许列出标签页，请使用 browser_navigate 打开页面、browser_close 关闭。")
  }
  if (options.prepareBeforeInvoke !== false && inAppBrowser) {
    await preparePlaywrightInAppBrowser({
      toolName: options.tool.toolName,
      workspacePath: options.workspacePath,
      threadId: options.threadId,
      signal,
      service: options.browserService
    })
  }

  signal?.throwIfAborted()
  const result = await options.invoke(signal)
  signal?.throwIfAborted()
  if (inAppBrowser && options.tool.toolName === "browser_close") {
    if (!result.isError && !result.fallbackCapabilityId) {
      const service =
        options.browserService === undefined ? getGlobalBrowserService() : options.browserService
      if (localChrome.isBuiltinOwner(options.threadId)) {
        // MCP closes its CDP session, but the Electron BrowserView may survive.
        // Dispose it while the old owner still holds the lease.
        service?.detach?.()
        localChrome.releaseBuiltin(options.threadId ?? null)
      }
      service?.requestPanelClose?.(options.threadId)
    }
  } else {
    requestPlaywrightInAppBrowserPanelAfterInvoke({
      tool: options.tool,
      result,
      threadId: options.threadId,
      browserService: options.browserService
    })
  }
  return result
}

/** Return false only for calls outside the embedded tab selection path. */
export async function autoSelectPlaywrightInAppBrowserTab(options: {
  tool: McpCapabilityTool
  tabsTool: McpCapabilityTool | null
  capabilityService: Pick<McpCapabilityService, "invoke">
  workspacePath: string
  threadId?: string
  signal?: AbortSignal
  browserService?: PlaywrightBrowserTargetService | null
}): Promise<boolean> {
  if (!shouldAutoSelectPlaywrightInAppBrowserTab(options.tool)) return false

  const { capabilityService, signal, tabsTool } = options
  signal?.throwIfAborted()
  if (options.threadId && localChrome.route(options.threadId) === "chrome") return false
  const browserService =
    options.browserService === undefined ? getGlobalBrowserService() : options.browserService
  if (!browserService) throw new Error("In-app browser service is unavailable")
  if (!tabsTool) throw new Error(UNVERIFIED_TARGET)

  await preparePlaywrightInAppBrowser({
    toolName: options.tool.toolName,
    workspacePath: options.workspacePath,
    threadId: options.threadId,
    signal,
    service: browserService
  })

  const url = browserService.getState().url
  const verifyUnchanged = () => {
    signal?.throwIfAborted()
    const state = browserService.getState()
    if (
      !state.created || state.url !== url ||
      !localChrome.isBuiltinOwner(options.threadId)
    ) {
      throw new Error(UNVERIFIED_TARGET)
    }
  }
  const invokeTabs = (args: Record<string, unknown>) =>
    signal
      ? capabilityService.invoke(tabsTool.capabilityId, args, signal)
      : capabilityService.invoke(tabsTool.capabilityId, args)
  verifyUnchanged()
  const listResult = await invokeTabs({ action: "list" })
  verifyUnchanged()
  const matching = pickVerifiedTab(listResult, url)
  if (matching.current) return true

  const selectResult = await invokeTabs({ action: "select", index: matching.index })
  verifyUnchanged()
  if (!pickVerifiedTab(selectResult, url).current) throw new Error(UNVERIFIED_TARGET)
  return true
}
