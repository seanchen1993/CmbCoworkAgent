import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import net from "node:net"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { chromium, type Browser, type Page } from "playwright"

const mocks = vi.hoisted(() => ({
  connectInAppBrowser: vi.fn(),
  getCurrentBrowserCdpPort: vi.fn()
}))
vi.mock("../../src/main/browser/record/common/browser-connection-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/main/browser/record/common/browser-connection-service")>(),
  connectInAppBrowser: mocks.connectInAppBrowser
}))
vi.mock("../../src/main/browser/cdp/browser-cdp", () => ({
  getCurrentBrowserCdpPort: mocks.getCurrentBrowserCdpPort,
  workbenchCdpUrl: (port: number) => `http://127.0.0.1:${port}`
}))

import {
  cancelRecordingScriptExecutionInBuiltinBrowser,
  executeRecordingScriptInBuiltinBrowser,
  getBrowserScriptExecutionState
} from "../../src/main/browser/record/common/browser-script-execution-service"

async function availablePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No TCP port")
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return address.port
}

describe("Playwright Test playback on the in-app CDP page", () => {
  let browser: Browser
  let page: Page
  let fixtureDirectory: string
  beforeAll(async () => {
    fixtureDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "cmb-playback-fixture-"))
    await fs.writeFile(path.join(fixtureDirectory, "img.png"), "fixture image")
    const port = await availablePort()
    browser = await chromium.launch({ headless: true, args: [`--remote-debugging-port=${port}`] })
    const context = await browser.newContext()
    page = await context.newPage()
    await fs.writeFile(path.join(fixtureDirectory, "register.html"), `<button role="tab" class="active">个人资料</button>
      <input id="avatar" type="file"><div id="fileName"></div>
      <script>document.querySelector('#avatar').addEventListener('change', e => {
        document.querySelector('#fileName').textContent = e.target.files[0]?.name || ''
      })</script>`)
    await page.goto(`file://${path.join(fixtureDirectory, "register.html")}`)
    mocks.getCurrentBrowserCdpPort.mockReturnValue(port)
    mocks.connectInAppBrowser.mockResolvedValue({ browser, context, page })
  })
  afterAll(async () => {
    await browser?.close()
    if (fixtureDirectory) await fs.rm(fixtureDirectory, { recursive: true, force: true })
  })

  it("runs complete test files twice on the existing page without closing it", async () => {
    const script = `import { test, expect } from '@playwright/test';
      test('recorded script flow', async ({ page }) => {
        await page.getByRole('tab', { name: '个人资料' }).click();
        await expect(page.getByRole('tab', { name: '个人资料' })).toHaveClass(/active/);
      });`
    await executeRecordingScriptInBuiltinBrowser({ script })
    await executeRecordingScriptInBuiltinBrowser({ script })
    expect(getBrowserScriptExecutionState().status).toBe("completed")
    expect(page.isClosed()).toBe(false)
  }, 30_000)

  it("runs Playwright file upload with an absolute path", async () => {
    await executeRecordingScriptInBuiltinBrowser({ script: `import { test, expect } from '@playwright/test';
      test('upload', async ({ page }) => {
        await page.getByRole('tab', { name: '个人资料' }).click();
        await page.locator('#avatar').setInputFiles(${JSON.stringify(path.join(fixtureDirectory, "img.png"))});
        await expect(page.locator('#fileName')).toContainText('img.png');
      });` })
    expect(getBrowserScriptExecutionState().status).toBe("completed")
  }, 30_000)

  it("resolves relative upload paths from the supplied workspace", async () => {
    await executeRecordingScriptInBuiltinBrowser({
      workspacePath: fixtureDirectory,
      script: `import { test, expect } from '@playwright/test';
        test('relative upload', async ({ page }) => {
          await page.locator('#avatar').setInputFiles('img.png');
          await expect(page.locator('#fileName')).toContainText('img.png');
        });`
    })
    expect(getBrowserScriptExecutionState().status).toBe("completed")
  }, 30_000)

  it("reports a Playwright assertion failure", async () => {
    await fs.rm(path.join(fixtureDirectory, "test-results"), { recursive: true, force: true })
    await expect(executeRecordingScriptInBuiltinBrowser({ workspacePath: fixtureDirectory, script: `import { test, expect } from '@playwright/test';
      test('failure', async ({ page }) => { await expect(page).toHaveURL('https://wrong.example/', { timeout: 1000 }); });` }))
      .rejects.toThrow()
    expect(getBrowserScriptExecutionState()).toMatchObject({ status: "error" })
    expect(getBrowserScriptExecutionState().error).toContain("第 2 行失败")
    expect(getBrowserScriptExecutionState().error).toContain("await expect(page).toHaveURL")
    expect(page.isClosed()).toBe(false)
    await expect(fs.access(path.join(fixtureDirectory, "test-results"))).rejects.toThrow()
  }, 30_000)

  it("reports the active action when the entire test times out", async () => {
    await expect(executeRecordingScriptInBuiltinBrowser({ script: `import { test } from '@playwright/test';
      test('timeout', async ({ page }) => {
        test.setTimeout(1000);
        await page.locator('#missing').click();
      });` })).rejects.toThrow()
    expect(getBrowserScriptExecutionState().error).toContain("第 4 行失败：await page.locator('#missing').click()")
    expect(getBrowserScriptExecutionState().error).toContain("Test timeout of 1000ms exceeded")
  }, 30_000)

  it("terminates the runner while leaving the browser page open", async () => {
    const running = executeRecordingScriptInBuiltinBrowser({ script: `import { test } from '@playwright/test';
      test('slow', async ({ page }) => {
        await page.evaluate(() => { window.playbackStarted = true });
        await new Promise(resolve => setTimeout(resolve, 30000));
      });` })
    await page.waitForFunction(() => (window as Window & { playbackStarted?: boolean }).playbackStarted === true)
    expect(await cancelRecordingScriptExecutionInBuiltinBrowser()).toBe(true)
    await expect(running).rejects.toMatchObject({ name: "BrowserScriptExecutionCancelledError" })
    expect(page.isClosed()).toBe(false)
  }, 30_000)
})
