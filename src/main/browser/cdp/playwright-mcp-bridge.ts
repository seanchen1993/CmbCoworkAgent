import type {
  McpCapabilityTool,
  McpInvocationResult
} from "../../mcp/capability-types"
import { getCurrentBrowserCdpPort } from "./browser-cdp"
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
}

const BROWSER_TARGET_READY_TIMEOUT_MS = 5_000
function normalizeProviderName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "")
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

function shouldRevealWorkbenchPanel(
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
