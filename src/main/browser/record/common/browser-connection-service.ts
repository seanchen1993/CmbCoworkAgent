import { getCurrentBrowserCdpPort, workbenchCdpUrl } from "../../cdp/browser-cdp"
import { getGlobalBrowserService } from "../../core/browser-service-registry"
import type { BrowserDeviceSize } from "../../../../shared/browser-types"

const BROWSER_SCRIPT_EXECUTION_LOG_PREFIX = "[内置浏览器][BrowserScriptExecution]"
const TARGET_DISCOVERY_TIMEOUT_MS = 5_000
const TARGET_DISCOVERY_POLL_MS = 50

type PlaywrightBrowser = import("playwright").Browser
type PlaywrightBrowserContext = import("playwright").BrowserContext
type PlaywrightPage = import("playwright").Page

export class BrowserScriptExecutionCancelledError extends Error {
  constructor() {
    super("回放已终止")
    this.name = "BrowserScriptExecutionCancelledError"
  }
}

let sharedBrowserConnection: { endpoint: string; browser: PlaywrightBrowser } | null = null
let sharedBrowserConnectionDisposal: Promise<void> = Promise.resolve()

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForBrowserPanelPage(
  browser: PlaywrightBrowser,
  targetId: string,
  isCancelled: () => boolean
): Promise<{ context: PlaywrightBrowserContext; page: PlaywrightPage }> {
  const deadline = Date.now() + TARGET_DISCOVERY_TIMEOUT_MS
  while (true) {
    if (isCancelled()) throw new BrowserScriptExecutionCancelledError()
    for (const context of browser
      .contexts()) {
      for (const page of context.pages()) {
        try {
          const session = await context.newCDPSession(page)
          try {
            if ((await session.send("Target.getTargetInfo")).targetInfo.targetId === targetId) return { context, page }
          } finally {
            await session.detach()
          }
        } catch {
          // A tab may close while the target list is being scanned.
        }
      }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`未找到 BrowserPanel 对应的 CDP target（${targetId}）`)
    await delay(Math.min(TARGET_DISCOVERY_POLL_MS, remaining))
  }
}

export async function connectInAppBrowser(options: {
  sessionId?: string
  threadId?: string | null
  workspacePath?: string | null
  deviceViewport?: BrowserDeviceSize
  isCancelled: () => boolean
}): Promise<{
  browser: PlaywrightBrowser
  context: PlaywrightBrowserContext
  page: PlaywrightPage
}> {
  const browserService = getGlobalBrowserService()
  if (!browserService) {
    throw new Error("In-app browser service is unavailable")
  }

  const cdpPort = getCurrentBrowserCdpPort()
  if (cdpPort === null) {
    throw new Error("Browser CDP endpoint is not configured")
  }

  const targetService = browserService.forSession(options.sessionId)
  targetService.requestPanel(
    options.threadId ?? undefined,
    undefined,
    true,
    options.deviceViewport
  )
  await targetService.prepareTarget({
    workspacePath: options.workspacePath ?? undefined,
    visible: true
  })
  await targetService.waitForDeviceViewport(options.deviceViewport, options.isCancelled)
  if (options.isCancelled()) {
    throw new BrowserScriptExecutionCancelledError()
  }

  const targetId = await targetService.getAutomationTargetId()
  const browser = await getSharedBrowserConnection(workbenchCdpUrl(cdpPort, options.sessionId), options.isCancelled)
  try {
    const { context, page } = await waitForBrowserPanelPage(
      browser, targetId,
      options.isCancelled
    )
    if ((await targetService.getAutomationTargetId()) !== targetId)
      throw new Error("浏览器会话页面已更新，请重试操作")
    return { browser, context, page }
  } catch (error) {
    await invalidateSharedBrowserConnection(browser)
    throw error
  }
}

async function getSharedBrowserConnection(
  endpoint: string,
  isCancelled?: () => boolean
): Promise<PlaywrightBrowser> {
  await sharedBrowserConnectionDisposal
  if (isCancelled?.()) {
    throw new BrowserScriptExecutionCancelledError()
  }
  const current = sharedBrowserConnection
  if (
    current?.endpoint === endpoint &&
    typeof current.browser.isConnected === "function" &&
    current.browser.isConnected()
  ) {
    return current.browser
  }

  if (current) {
    sharedBrowserConnection = null
    await closeBrowserConnection(current.browser)
    if (isCancelled?.()) {
      throw new BrowserScriptExecutionCancelledError()
    }
  }

  const { chromium } = await import("playwright")
  if (isCancelled?.()) {
    throw new BrowserScriptExecutionCancelledError()
  }
  const browser = await chromium.connectOverCDP(endpoint)
  if (isCancelled?.()) {
    await closeBrowserConnection(browser)
    throw new BrowserScriptExecutionCancelledError()
  }
  sharedBrowserConnection = { endpoint, browser }
  if (typeof browser.once === "function") {
    browser.once("disconnected", () => {
      if (sharedBrowserConnection?.browser === browser) {
        sharedBrowserConnection = null
      }
    })
  }
  return browser
}

export async function invalidateSharedBrowserConnection(browser: PlaywrightBrowser): Promise<void> {
  if (sharedBrowserConnection?.browser === browser) {
    sharedBrowserConnection = null
  }
  await closeBrowserConnection(browser)
}

export async function disposeSharedBrowserScriptExecutionConnection(): Promise<void> {
  const current = sharedBrowserConnection
  if (!current) {
    await sharedBrowserConnectionDisposal
    return
  }
  sharedBrowserConnection = null
  sharedBrowserConnectionDisposal = closeBrowserConnection(current.browser).catch((error) => {
    console.warn(`${BROWSER_SCRIPT_EXECUTION_LOG_PREFIX} failed to close shared connection`, error)
  })
  await sharedBrowserConnectionDisposal
}

async function closeBrowserConnection(browser: PlaywrightBrowser): Promise<void> {
  const disconnectableBrowser = browser as PlaywrightBrowser & {
    disconnect?: () => void
  }
  if (typeof disconnectableBrowser.disconnect === "function") {
    disconnectableBrowser.disconnect()
    return
  }

  await browser.close()
}
