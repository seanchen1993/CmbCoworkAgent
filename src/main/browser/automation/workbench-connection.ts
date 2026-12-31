import type { Browser } from "playwright"
import type { BrowserService } from "../core/browser-service"
import { requireBrowserControl } from "../core/browser-control"
import { getGlobalBrowserService } from "../core/browser-service-registry"

/** Replays and chat get independent clients of the same workbench pages. A Bot
 * has its own ElectronPageScope and can never supply a target to this function. */
export async function connectWorkbenchBrowser(
  owner: BrowserService,
  check?: () => void
): Promise<Browser> {
  function validate() {
    requireBrowserControl()
    if (owner !== getGlobalBrowserService()) throw new Error("内置浏览器已切换，请重新操作。")
    check?.()
  }

  validate()
  const { chromium } = await import("playwright")
  validate()
  const connection = owner.getAutomationScope().connect()
  try {
    const browser = await chromium.connectOverCDP(connection, { isLocal: true, timeout: 15_000 })
    try {
      validate()
      return browser
    } catch (error) {
      await browser.close().catch(() => {})
      throw error
    }
  } catch (error) {
    connection.close()
    throw error
  }
}
