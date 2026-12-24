import { randomInt, randomUUID } from "node:crypto"
import { getBrowserCdpConfig } from "../../storage"
import type { BrowserCdpConfig } from "../../../shared/browser-types"
import { BUILTIN_BROWSER_LOG_PREFIX } from "../../../shared/browser-types"

const workbenchPath = randomUUID()

export function workbenchCdpUrl(port: number, sessionId?: string): string {
  return `ws://127.0.0.1:${port}/${workbenchPath}${sessionId ? `/${encodeURIComponent(sessionId)}` : ""}`
}
const BROWSER_CDP_LOG_PREFIX = `${BUILTIN_BROWSER_LOG_PREFIX}[CDP]`
export const BROWSER_CDP_PORT_MIN = 49_152
export const BROWSER_CDP_PORT_MAX = 65_535
let activeBrowserCdpPort: number | null | undefined

interface BrowserCdpCommandLine {
  appendSwitch(name: string, value: string): void
}

function generateBrowserCdpPort(): number {
  return randomInt(BROWSER_CDP_PORT_MIN, BROWSER_CDP_PORT_MAX + 1)
}

export function configureBrowserCdpEndpoint(
  _commandLine: BrowserCdpCommandLine,
  config: Partial<BrowserCdpConfig> | null | undefined = getBrowserCdpConfig()
): number | null {
  if (config?.enabled === false) {
    activeBrowserCdpPort = null
    console.info(`${BROWSER_CDP_LOG_PREFIX} disabled by config`)
    return null
  }
  const port = activeBrowserCdpPort ?? generateBrowserCdpPort()
  activeBrowserCdpPort = port
  // Only the scoped workbench listener is started after app.ready.
  console.info(`${BROWSER_CDP_LOG_PREFIX} enabled on port ${port}`)
  return port
}

export function disableWorkbenchCdp(): void {
  activeBrowserCdpPort = null
}

export function getCurrentBrowserCdpPort(): number | null {
  return activeBrowserCdpPort ?? null
}
