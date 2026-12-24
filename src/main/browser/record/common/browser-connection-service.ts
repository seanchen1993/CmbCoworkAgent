import { getCurrentBrowserCdpPort } from "../../cdp/browser-cdp"
import { getGlobalBrowserService } from "../../core/browser-service-registry"
import type { BrowserDeviceSize, BrowserState } from "../../../../shared/browser-types"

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

let sharedBrowserConnection: { cdpPort: number; browser: PlaywrightBrowser } | null = null
let sharedBrowserConnectionDisposal: Promise<void> = Promise.resolve()

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function formatBrowserTarget(state: BrowserState): string {
  return `url=${state.url || "(empty)"} title=${state.title || "(empty)"}`
}

function findLastMatchingPage(
  browser: PlaywrightBrowser,
  predicate: (page: PlaywrightPage) => boolean
): { context: PlaywrightBrowserContext; page: PlaywrightPage } | null {
  let match: { context: PlaywrightBrowserContext; page: PlaywrightPage } | null = null
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      if (predicate(page)) match = { context, page }
    }
  }
  return match
}

async function findBrowserPanelPage(
  browser: PlaywrightBrowser,
  state: BrowserState,
  isCancelled: () => boolean
): Promise<{ context: PlaywrightBrowserContext; page: PlaywrightPage } | null> {
  if (isCancelled()) return null

  const targetUrl = state.url.trim()
  if (targetUrl) {
    const urlMatch = findLastMatchingPage(browser, (page) => page.url() === targetUrl)
    if (urlMatch) return urlMatch
  }

  const targetTitle = state.title.trim()
  if (targetTitle) {
    const pages = browser
      .contexts()
      .flatMap((context) => context.pages().map((page) => ({ context, page })))
    const titles = await Promise.all(
      pages.map(async ({ page }) => {
        try {
          return await page.title()
        } catch {
          return ""
        }
      })
    )
    for (let index = pages.length - 1; index >= 0; index -= 1) {
      if (titles[index] === targetTitle) return pages[index] ?? null
    }
  }

  if (!targetUrl || targetUrl === "about:blank") {
    return findLastMatchingPage(browser, (page) => page.url() === "about:blank")
  }

  return null
}

async function waitForBrowserPanelPage(
  browser: PlaywrightBrowser,
  state: BrowserState,
  isCancelled: () => boolean
): Promise<{ context: PlaywrightBrowserContext; page: PlaywrightPage }> {
  const deadline = Date.now() + TARGET_DISCOVERY_TIMEOUT_MS
  while (true) {
    if (isCancelled()) {
      throw new BrowserScriptExecutionCancelledError()
    }

    const target = await findBrowserPanelPage(browser, state, isCancelled)
    if (target) return target

    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(`未找到 BrowserPanel 对应的 CDP target（${formatBrowserTarget(state)}）`)
    }
    await delay(Math.min(TARGET_DISCOVERY_POLL_MS, remaining))
  }
}

export async function connectInAppBrowser(options: {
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

  browserService.requestPanel(
    options.threadId ?? undefined,
    undefined,
    true,
    options.deviceViewport
  )
  const targetState = await browserService.prepareTarget({
    workspacePath: options.workspacePath ?? undefined,
    visible: true
  })
  await browserService.waitForDeviceViewport(options.deviceViewport, options.isCancelled)
  if (options.isCancelled()) {
    throw new BrowserScriptExecutionCancelledError()
  }

  const browser = await getSharedBrowserConnection(cdpPort, options.isCancelled)
  try {
    const { context, page } = await waitForBrowserPanelPage(
      browser,
      targetState,
      options.isCancelled
    )
    return { browser, context, page }
  } catch (error) {
    await invalidateSharedBrowserConnection(browser)
    throw error
  }
}

async function getSharedBrowserConnection(
  cdpPort: number,
  isCancelled?: () => boolean
): Promise<PlaywrightBrowser> {
  await sharedBrowserConnectionDisposal
  if (isCancelled?.()) {
    throw new BrowserScriptExecutionCancelledError()
  }
  const current = sharedBrowserConnection
  if (
    current?.cdpPort === cdpPort &&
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
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  if (isCancelled?.()) {
    await closeBrowserConnection(browser)
    throw new BrowserScriptExecutionCancelledError()
  }
  sharedBrowserConnection = { cdpPort, browser }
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
