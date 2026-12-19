import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Browser, CDPSession, Page } from "playwright"
import { LocalChromeSession, localChrome } from "./local-chrome"

vi.mock("../cdp/browser-cdp", () => ({ getCurrentBrowserCdpPort: () => 9000 }))

function mockBrowser() {
  const context = { newPage: vi.fn() }
  const browser = {
    contexts: () => [context],
    isConnected: () => true,
    close: vi.fn(),
    on: vi.fn(),
    newBrowserCDPSession: vi.fn()
  }
  return { context, browser: browser as unknown as Browser }
}

describe("local Chrome multi-session routing", () => {
  it("reserves the builtin browser atomically and keeps prior Chrome routes after release", async () => {
    const { browser } = mockBrowser()
    vi.mocked(browser.newBrowserCDPSession).mockRejectedValue(
      new Error("fixture stops before opening a page")
    )
    const connect = vi.fn(async () => browser)
    const session = new LocalChromeSession(connect)
    expect(await Promise.all(["A", "B", "C"].map(async (id) => session.route(id)))).toEqual([
      "builtin",
      "chrome",
      "chrome"
    ])
    expect(connect).not.toHaveBeenCalled()
    const results = await Promise.allSettled(
      ["B", "C"].map((id) => session.run(id, "browser_navigate", { url: "https://example.test" }))
    )
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"])
    expect(browser.newBrowserCDPSession).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenCalledOnce()
    expect(() => session.requireBuiltin("B")).toThrow("仅支持内置浏览器")
    await session.disable("A")
    expect(session.route("D")).toBe("builtin")
    expect(session.route("B")).toBe("chrome")
    expect(session.route("C")).toBe("chrome")
    await session.disable("B")
    expect(session.owns("C")).toBe(true)
    expect(browser.close).not.toHaveBeenCalled()
    await session.disable()
    expect(browser.close).toHaveBeenCalledOnce()
  })

  it("refuses cross-conversation access, unsupported actions and unsafe URLs before creating a page", async () => {
    const { browser, context } = mockBrowser()
    const session = new LocalChromeSession(async () => browser)
    session.route("builtin")
    expect(session.route("A")).toBe("chrome")
    expect(await session.run("A", "browser_tabs", { action: "list" })).toEqual({
      text: "本会话还没有标签页。"
    })
    await expect(session.run("B", "browser_snapshot", {})).rejects.toThrow("未连接")
    await expect(session.run("A", "browser_run_code", {})).rejects.toThrow("不支持")
    await expect(session.run("A", "browser_evaluate", {})).rejects.toThrow("不支持")
    await expect(session.run("A", "browser_navigate", { url: "file:///tmp/test" })).rejects.toThrow(
      "HTTP"
    )
    await expect(
      session.run("A", "browser_navigate", { url: "https://foo:bar@example.test" })
    ).rejects.toThrow("HTTP")
    const alreadyCancelled = AbortSignal.abort(new Error("cancelled"))
    await expect(
      session.run("A", "browser_navigate", { url: "https://example.test" }, alreadyCancelled)
    ).rejects.toThrow("cancelled")
    expect(context.newPage).not.toHaveBeenCalled()
  })

  it("reports a busy built-in slot without claiming another conversation's view", async () => {
    const session = new LocalChromeSession()
    const changed = vi.fn()
    session.onBuiltinOwnerChanged(changed)
    expect(session.status("B")).toBe("builtin")
    session.requireBuiltin("A")
    expect(session.status("A")).toBe("builtin")
    expect(session.status("B")).toBe("builtin-busy")
    expect(session.status(null)).toBe("builtin-busy")
    expect(() => session.assertBuiltinAccess("B")).toThrow("内置浏览器被占用")
    expect(session.route("B")).toBe("chrome")
    await session.run("B", "browser_close", {})
    expect(session.status("B")).toBe("builtin-busy")
    expect(session.hasBuiltin("A")).toBe(true)
    session.releaseBuiltin("B")
    expect(changed).toHaveBeenCalledTimes(1)
    session.releaseBuiltin("A")
    expect(changed).toHaveBeenCalledTimes(2)
    expect(session.status("B")).toBe("builtin")
  })

  it("closes a tab still being created and joins that cleanup before disconnecting", async () => {
    const { browser, context } = mockBrowser()
    const opening = Promise.withResolvers<Page>()
    const creating = Promise.withResolvers<void>()
    const order: string[] = []
    vi.mocked(browser.close).mockImplementation(async () => { order.push("disconnect") })
    const page = {
      isClosed: () => false,
      close: vi.fn(async () => { order.push("tab-close") }),
      goto: vi.fn()
    }
    Object.assign(context, { waitForEvent: () => opening.promise })
    vi.mocked(browser.newBrowserCDPSession).mockResolvedValue({
      send: async () => {
        creating.resolve()
        return { targetId: "test-owned-target" }
      },
      detach: vi.fn(async () => {})
    } as unknown as CDPSession)
    const session = new LocalChromeSession(async () => browser)
    session.route("builtin")
    session.route("B")
    const navigation = session.run("B", "browser_navigate", { url: "https://example.test" })
    const rejected = expect(navigation).rejects.toThrow("已断开")
    await creating.promise
    const removing = session.disable("B")
    const quitting = session.disable()
    expect(() => session.route("C")).toThrow("正在关闭")
    expect(order).toEqual([])
    opening.resolve(page as unknown as Page)
    await Promise.all([removing, quitting, rejected])
    expect(page.goto).not.toHaveBeenCalled()
    expect(order).toEqual(["tab-close", "disconnect"])
  })

  it("a declined Chrome connection does not redirect into another session's built-in browser", async () => {
    const session = new LocalChromeSession(async () => {
      throw new Error("no connection")
    })
    expect(session.route("A")).toBe("builtin")
    expect(session.route("B")).toBe("chrome")
    await expect(
      session.run("B", "browser_navigate", { url: "https://example.test" })
    ).rejects.toThrow("远程调试")
    expect(session.hasBuiltin("A")).toBe(true)
    session.releaseBuiltin("A")
    expect(session.route("C")).toBe("builtin")
    expect(session.route("B")).toBe("chrome")
  })
})

const chromeExecutable = process.env.CMB_TEST_CHROME_EXECUTABLE
describe.skipIf(!chromeExecutable)(
  "local Chrome against a real browser and the production MCP route",
  () => {
    let chrome: ChildProcess | undefined
    let dir: string | undefined
    let server: ReturnType<typeof createServer> | undefined
    afterEach(async () => {
      await localChrome.disable().catch(() => {})
      if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
        const finished = once(chrome, "exit").catch(() => {})
        chrome.kill()
        await Promise.race([finished, sleep(2000)])
      }
      server?.close()
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 4 })
    })
    it("keeps same-URL Chrome tabs separate and returns the built-in browser to the next session", async () => {
      dir = await mkdtemp(join(tmpdir(), "cmb-local-chrome-"))
      const slowStarted = Promise.withResolvers<void>()
      server = createServer((request, response) => {
        if (request.url === "/slow") {
          slowStarted.resolve()
          return // The page can't finish navigating until its target is closed.
        }
        response.setHeader("content-type", "text/html; charset=utf-8")
        response.end(
          request.url === "/unrelated"
            ? "<h1>Unrelated</h1>"
            : '<title>Local fixture</title><main style="height:3500px"><label>Sample<input id="sample"></label><button onclick="out.textContent=sample.value">Apply</button><output id="out" role="status">Idle</output></main>'
        )
      })
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port
      chrome = spawn(
        chromeExecutable!,
        [
          "--headless=new",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-background-networking",
          "--user-data-dir=" + dir,
          "--remote-debugging-address=127.0.0.1",
          "--remote-debugging-port=0",
          url + "/unrelated"
        ],
        { stdio: "ignore" }
      )
      let port = 0
      for (let i = 0; i < 80 && !port; i++) {
        port = Number(
          (await readFile(join(dir, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0]
        )
        if (!port) await sleep(100)
      }
      expect(port).toBeGreaterThan(0)
      const { chromium } = await import("playwright")
      const originalConnect: (
        endpoint: string,
        options: { noDefaults: boolean }
      ) => Promise<Browser> = chromium.connectOverCDP
      const connectFixture = () =>
        originalConnect.call(chromium, "http://127.0.0.1:" + port, { noDefaults: true })
      const inspection = await connectFixture()
      const connect = vi
        .spyOn(chromium, "connectOverCDP")
        .mockImplementation(() => connectFixture())
      try {
        await expect(localChrome.focus("not-assigned")).rejects.toThrow("没有可跳转")
        const bridge = await import("../cdp/playwright-mcp-bridge")
        const fallback = vi.fn()
        const service = { invoke: fallback }
        const tool = (name: string) => ({
          capabilityId: name,
          toolId: name,
          providerKey: "embedded",
          providerAlias: "inAppBrowser",
          providerDisplayName: "In-app-browser",
          toolName: name,
          visibility: "eager" as const
        })
        const builtin = {
          prepareTarget: vi.fn(async () => ({ created: false })),
          requestPanel: vi.fn(),
          requestPanelClose: vi.fn(),
          getState: vi.fn(() => ({ created: false }))
        } as unknown as NonNullable<
          Parameters<
            typeof bridge.invokeMcpToolWithPlaywrightInAppBrowserSupport
          >[0]["browserService"]
        >
        const internal = vi.fn(async () => ({
          capabilityId: "test",
          text: "builtin",
          raw: {},
          isError: false
        }))
        const action = (threadId: string, name: string, args: Record<string, unknown> = {}) =>
          bridge.invokeMcpToolWithPlaywrightInAppBrowserSupport({
            tool: tool(name),
            workspacePath: "",
            threadId,
            args,
            browserService: builtin,
            invoke: threadId === "A" || threadId === "D" ? internal : fallback
          })
        expect((await action("A", "browser_navigate", { url: url + "/internal" })).text).toBe(
          "builtin"
        )
        expect(
          await bridge.autoSelectPlaywrightInAppBrowserTab({
            tool: tool("browser_navigate"),
            tabsTool: tool("browser_tabs"),
            capabilityService: service,
            workspacePath: "",
            threadId: "B"
          })
        ).toBe(false)
        const fill = async (thread: string, value: string) => {
          const snapshot = (await action(thread, "browser_navigate", { url: url + "/same" })).text
          const textbox = snapshot.match(/textbox "Sample" \[ref=([^\]]+)\]/)?.[1]
          const apply = snapshot.match(/button "Apply" \[ref=([^\]]+)\]/)?.[1]
          expect(textbox).toBeTruthy()
          expect(apply).toBeTruthy()
          await action(thread, "browser_type", { target: textbox, text: value })
          expect((await action(thread, "browser_click", { target: apply })).text).toContain(value)
          return textbox
        }
        const original = inspection
          .contexts()[0]
          .pages()
          .find((page) => page.url().endsWith("/unrelated"))!
        await original.bringToFront()
        const [bRef] = await Promise.all([fill("B", "THREAD_B"), fill("C", "THREAD_C")])
        expect(await original.evaluate(() => document.hasFocus())).toBe(true)
        expect(
          await Promise.all(
            inspection
              .contexts()[0]
              .pages()
              .filter((page) => page.url().endsWith("/same"))
              .map((page) => page.evaluate(() => document.visibilityState))
          )
        ).toEqual(["hidden", "hidden"])
        expect(connect).toHaveBeenCalledExactlyOnceWith(
          "chrome",
          expect.objectContaining({ noDefaults: true })
        )
        await expect(
          action("C", "browser_type", { target: bRef, text: "cross-thread" })
        ).rejects.toThrow("其他页面")
        const context = inspection.contexts()[0]
        expect(context.pages().filter((page) => page.url().endsWith("/same"))).toHaveLength(2)
        expect(localChrome.status("A")).toBe("builtin")
        expect(localChrome.status("B")).toBe("chrome-ready")
        expect(localChrome.status("C")).toBe("chrome-ready")
        const pages = context.pages().filter((page) => page.url().endsWith("/same"))
        const displayed = await Promise.all(pages.map((page) => page.locator("#out").textContent()))
        const cPage = pages[displayed.indexOf("THREAD_C")]
        const bPage = pages[displayed.indexOf("THREAD_B")]
        await localChrome.focus("C")
        await expect.poll(() => cPage.evaluate(() => document.hasFocus())).toBe(true)
        await localChrome.focus("B")
        await expect.poll(() => bPage.evaluate(() => document.hasFocus())).toBe(true)
        expect(context.pages().filter((page) => page.url().endsWith("/same"))).toHaveLength(2)
        await localChrome.run("B", "browser_scroll", { direction: "down" })
        expect(
          (await localChrome.run("B", "browser_take_screenshot", {})).image?.length
        ).toBeGreaterThan(0)
        await localChrome.run("B", "browser_reload", {})
        await localChrome.focus("C")
        await localChrome.run("B", "browser_scroll", { direction: "up" })
        expect(await cPage.evaluate(() => document.hasFocus())).toBe(true)
        expect((await action("B", "browser_snapshot")).text).toContain("Idle")
        expect((await action("C", "browser_snapshot")).text).toContain("THREAD_C")
        await action("A", "browser_close")
        expect((await action("D", "browser_navigate", { url: url + "/internal" })).text).toBe(
          "builtin"
        )
        await action("B", "browser_close")
        await expect(localChrome.focus("B")).rejects.toThrow("没有可跳转")
        expect(localChrome.status("B")).toBe("builtin-busy")
        expect(fallback).not.toHaveBeenCalled()
        await expect
          .poll(() => context.pages().filter((page) => page.url().endsWith("/same")).length)
          .toBe(1)
        expect((await action("C", "browser_snapshot")).text).toContain("THREAD_C")
        expect(
          await context
            .pages()
            .find((page) => page.url().endsWith("/unrelated"))
            ?.locator("h1")
            .textContent()
        ).toBe("Unrelated")
        const navigation = localChrome.run("C", "browser_navigate", { url: url + "/slow" })
        const interrupted = expect(navigation).rejects.toThrow()
        await slowStarted.promise
        const started = performance.now()
        await localChrome.disable("C")
        await interrupted
        expect(performance.now() - started).toBeLessThan(3_000)
        await expect.poll(() => context.pages().length).toBe(1)
        expect(context.pages()[0].url()).toBe(url + "/unrelated")

        await action("E", "browser_navigate", { url: url + "/keep-on-exit" })
        const keptPage = context.pages().find((page) => page.url() === url + "/keep-on-exit")
        expect(keptPage).toBeDefined()
        await localChrome.disable()
        expect(localChrome.owns("E")).toBe(false)
        expect(keptPage?.isClosed()).toBe(false)
        expect(await keptPage?.title()).toBe("Local fixture")
        expect(context.pages()).toHaveLength(2)
        expect((await fetch("http://127.0.0.1:" + port + "/json/version")).ok).toBe(true)

        expect(localChrome.route("fresh-builtin")).toBe("builtin")
        expect(localChrome.route("E")).toBe("chrome")
        await expect(localChrome.focus("E")).rejects.toThrow("没有可跳转")
        await action("E", "browser_navigate", { url: url + "/keep-on-exit" })
        expect(context.pages().filter((page) => page.url() === url + "/keep-on-exit")).toHaveLength(2)
        await localChrome.disable("E")
        expect(keptPage?.isClosed()).toBe(false)
      } finally {
        connect.mockRestore()
        await inspection.close()
      }
    }, 35_000)
  }
)
