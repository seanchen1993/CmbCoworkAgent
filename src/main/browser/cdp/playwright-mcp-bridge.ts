import type {
  McpCapabilityTool,
  McpInvocationResult
} from "../../mcp/capability-types"
import { isBrowserControlEnabled, requireBrowserControl } from "../core/browser-control"
import { getGlobalBrowserService } from "../core/browser-service-registry"
import {
  type BrowserAttachOptions,
  type BrowserDeviceSize,
  type BrowserState
} from "../../../shared/browser-types"

interface PlaywrightBrowserTargetService {
  getState(): BrowserState
  prepareTarget(options?: BrowserAttachOptions): Promise<BrowserState>
  requestPanel(
    threadId?: string,
    panelWidth?: number,
    restoreDefaultPanelWidth?: boolean,
    deviceViewport?: BrowserDeviceSize
  ): void
  requestPanelClose?(threadId?: string): void
}

const BROWSER_TARGET_READY_TIMEOUT_MS = 5_000

function normalizeProviderName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "")
}

export function shouldPreparePlaywrightInAppBrowser(
  tool: McpCapabilityTool,
  enabled = isBrowserControlEnabled()
): boolean {
  if (!enabled) return false
  if (!tool.toolName.startsWith("browser_")) return false

  const providerNames = [tool.providerAlias, tool.providerDisplayName].map(normalizeProviderName)
  return (
    providerNames.some((name) => name === "inappbrowser") ||
    tool.toolId.startsWith("mcp__inAppBrowser__")
  )
}

function shouldRevealWorkbenchPanel(
  tool: McpCapabilityTool,
  enabled = isBrowserControlEnabled()
): boolean {
  return shouldPreparePlaywrightInAppBrowser(tool, enabled) && tool.toolName !== "browser_tabs"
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

  requireBrowserControl()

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
  if (!shouldRevealWorkbenchPanel(options.tool)) return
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
  if (inAppBrowser && options.tool.toolName === "browser_resize") {
    const width = options.args?.width
    const height = options.args?.height
    if (
      typeof width !== "number" ||
      !Number.isSafeInteger(width) ||
      width <= 0 ||
      typeof height !== "number" ||
      !Number.isSafeInteger(height) ||
      height <= 0
    ) {
      throw new Error("浏览器视口宽高必须是正整数")
    }
    const service =
      options.browserService === undefined ? getGlobalBrowserService() : options.browserService
    if (!service?.getState().created) throw new Error("内置浏览器尚未就绪")
    service.requestPanel(options.threadId, undefined, false, { width, height })
    signal?.throwIfAborted()
    const text = `已将内置浏览器视口设置为 ${width} × ${height}。`
    return {
      capabilityId: options.tool.capabilityId,
      raw: { content: [{ type: "text", text }] },
      text,
      isError: false
    }
  }
  const result = await options.invoke(signal)
  signal?.throwIfAborted()
  if (inAppBrowser && options.tool.toolName === "browser_close") {
    if (!result.isError && !result.fallbackCapabilityId) {
      const service =
        options.browserService === undefined ? getGlobalBrowserService() : options.browserService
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
