import { afterAll, beforeAll, expect, it, vi } from "vitest"
import net from "node:net"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright"

const fixture = vi.hoisted(() => ({ port: 0, targetId: "", service: null as any, endpointSessions: [] as Array<string | undefined> }))
vi.mock("../../../../src/main/browser/cdp/browser-cdp", () => ({
  getCurrentBrowserCdpPort: () => fixture.port,
  workbenchCdpUrl: (port: number, sessionId?: string) => {
    fixture.endpointSessions.push(sessionId)
    return `http://127.0.0.1:${port}`
  }
}))
vi.mock("../../../../src/main/browser/core/browser-service-registry", () => ({
  getGlobalBrowserService: () => fixture.service
}))

import { connectInAppBrowser, disposeSharedBrowserScriptExecutionConnection } from "../../../../src/main/browser/record/common/browser-connection-service"

let browser: Browser
let context: BrowserContext
let first: Page
let second: Page

beforeAll(async () => {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No TCP port")
  fixture.port = address.port
  await new Promise<void>(resolve => server.close(() => resolve()))
  browser = await chromium.launch({ headless: true, args: [`--remote-debugging-port=${fixture.port}`] })
  context = await browser.newContext()
  first = await context.newPage()
  second = await context.newPage()
  await Promise.all([first.goto("about:blank"), second.goto("about:blank")])
  const channel = await context.newCDPSession(second)
  fixture.targetId = (await channel.send("Target.getTargetInfo")).targetInfo.targetId
  await channel.detach()
  const targetService = {
    requestPanel: vi.fn(), prepareTarget: vi.fn(async () => ({})),
    waitForDeviceViewport: vi.fn(async () => undefined),
    getAutomationTargetId: vi.fn(async () => fixture.targetId)
  }
  fixture.service = { forSession: vi.fn(() => targetService) }
})

afterAll(async () => {
  await disposeSharedBrowserScriptExecutionConnection()
  await browser?.close()
})

it("selects the requested session target when two pages have the same URL", async () => {
  const { page } = await connectInAppBrowser({ sessionId: "thread-b", isCancelled: () => false })
  const channel = await page.context().newCDPSession(page)
  const id = (await channel.send("Target.getTargetInfo")).targetInfo.targetId
  await channel.detach()
  expect(id).toBe(fixture.targetId)
  expect(page.url()).toBe(first.url())
  expect(fixture.service.forSession).toHaveBeenCalledWith("thread-b")
  expect(fixture.endpointSessions).toContain("thread-b")
})
