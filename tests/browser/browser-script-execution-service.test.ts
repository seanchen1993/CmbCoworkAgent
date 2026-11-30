import { beforeEach, describe, expect, it, vi } from "vitest"
import { resolve } from "node:path"

const cdpMocks = vi.hoisted(() => ({
  getCurrentBrowserCdpPort: vi.fn()
}))

const registryMocks = vi.hoisted(() => ({
  getGlobalBrowserService: vi.fn()
}))

const playwrightMocks = vi.hoisted(() => ({
  connectOverCDP: vi.fn()
}))

vi.mock("../../src/main/browser/cdp/browser-cdp", () => cdpMocks)
vi.mock("../../src/main/browser/core/browser-service-registry", () => registryMocks)
vi.mock("playwright", () => ({
  chromium: {
    connectOverCDP: playwrightMocks.connectOverCDP
  }
}))

import { executeRecordingScriptInBuiltinBrowser } from "../../src/main/browser/record/common/browser-script-execution-service"
import {
  cancelRecordingScriptExecutionInBuiltinBrowser,
  getBrowserScriptExecutionState,
  hasActiveBrowserScriptExecution,
  onBrowserScriptExecutionStateChange
} from "../../src/main/browser/record/common/browser-script-execution-service"

describe("browser script execution service", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    cdpMocks.getCurrentBrowserCdpPort.mockReturnValue(38127)
    registryMocks.getGlobalBrowserService.mockReturnValue({
      requestPanel: vi.fn(),
      prepareTarget: vi.fn(async () => ({
        sessionId: "app-browser",
        url: "https://example.com",
        title: "Example",
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        visible: true,
        created: true,
        consoleEntries: []
      }))
    })
  })

  it("does not connect if playback stops while Playwright loads", async () => {
    const ready = Promise.withResolvers<{ url: string; title: string }>()
    registryMocks.getGlobalBrowserService.mockReturnValue({
      requestPanel: vi.fn(),
      prepareTarget: () => ready.promise
    })
    const playback = executeRecordingScriptInBuiltinBrowser({
      script: 'await page.goto("https://example.com/started");'
    })
    ready.resolve({ url: "https://example.com", title: "Example" })
    // Resume target preparation up to the asynchronous import, then cancel.
    await Promise.resolve()
    await cancelRecordingScriptExecutionInBuiltinBrowser()

    await expect(playback).rejects.toMatchObject({ name: "BrowserScriptExecutionCancelledError" })
    expect(playwrightMocks.connectOverCDP).not.toHaveBeenCalled()
  })

  it("does not dispatch the first browser action when playback is cancelled during startup", async () => {
    const loadingAssertions = Promise.withResolvers<void>()
    const assertions = Promise.withResolvers<void>()
    const goto = vi.fn(async () => undefined)
    const disconnect = vi.fn()
    playwrightMocks.connectOverCDP.mockResolvedValue({
      contexts: () => [{ pages: () => [{ goto, url: () => "https://example.com" }] }],
      disconnect
    })
    vi.resetModules()
    vi.doMock("playwright/test", async () => {
      loadingAssertions.resolve()
      await assertions.promise
      return { expect: vi.fn() }
    })

    try {
      const playback =
        await import("../../src/main/browser/record/common/browser-script-execution-service")
      const outcome = playback
        .executeRecordingScriptInBuiltinBrowser({
          script: 'await page.goto("https://example.com/started");'
        })
        .then(() => "completed", (error: Error) => error.name)

      await loadingAssertions.promise
      expect(await playback.cancelRecordingScriptExecutionInBuiltinBrowser()).toBe(true)
      assertions.resolve()

      expect(await outcome).toBe("BrowserScriptExecutionCancelledError")
      expect(goto).not.toHaveBeenCalled()
      expect(disconnect).toHaveBeenCalledOnce()
    } finally {
      assertions.resolve()
      vi.doUnmock("playwright/test")
    }
  })

  it("runs the recorded script against the in-app browser page", async () => {
    const states = [] as Array<ReturnType<typeof getBrowserScriptExecutionState>>
    const dispose = onBrowserScriptExecutionStateChange((state) => {
      states.push(state)
    })
    const click = vi.fn(async () => undefined)
    const getByRole = vi.fn(() => ({
      click
    }))
    const goto = vi.fn(async () => undefined)
    const page = {
      getByRole,
      goto,
      title: vi.fn(async () => "Example"),
      url: vi.fn(() => "https://example.com")
    }
    const context = {
      pages: vi.fn(() => [page])
    }
    const browser = {
      contexts: vi.fn(() => [context]),
      disconnect: vi.fn()
    }
    playwrightMocks.connectOverCDP.mockResolvedValue(browser)

    await executeRecordingScriptInBuiltinBrowser({
      script: `import { test } from "@playwright/test";

const baseUrl = "https://example.com";

test("recorded script flow", async ({ page }) => {
  await page.goto(baseUrl);
  const saveButton = page.getByRole("button", { name: "Save" });
  await saveButton.click();
});
`,
      threadId: "thread-1",
      workspacePath: "/tmp/workspace"
    })

    expect(registryMocks.getGlobalBrowserService).toHaveBeenCalledOnce()
    expect(cdpMocks.getCurrentBrowserCdpPort).toHaveBeenCalledOnce()
    expect(playwrightMocks.connectOverCDP).toHaveBeenCalledWith("http://127.0.0.1:38127")
    expect(goto).toHaveBeenCalledWith("https://example.com")
    expect(getByRole).toHaveBeenCalledWith("button", { name: "Save" })
    expect(click).toHaveBeenCalledOnce()
    expect(browser.disconnect).toHaveBeenCalledOnce()
    expect(states).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "running", progressPercent: 0, totalSteps: 3 }),
        expect.objectContaining({
          status: "completed",
          progressPercent: 100,
          completedSteps: 3,
          totalSteps: 3
        })
      ])
    )
    expect(
      states.some(
        (state) =>
          state.status === "running" &&
          typeof state.progressPercent === "number" &&
          state.progressPercent > 0 &&
          state.progressPercent < 100
      )
    ).toBe(true)
    dispose()
  })

  it("replays nth-disambiguated locators against the in-app browser page", async () => {
    const click = vi.fn(async () => undefined)
    const nth = vi.fn(() => ({
      click
    }))
    const getByRole = vi.fn(() => ({
      nth
    }))
    const page = {
      getByRole,
      title: vi.fn(async () => "Example"),
      url: vi.fn(() => "https://example.com")
    }
    const context = {
      pages: vi.fn(() => [page])
    }
    const browser = {
      contexts: vi.fn(() => [context]),
      disconnect: vi.fn()
    }
    playwrightMocks.connectOverCDP.mockResolvedValue(browser)

    await executeRecordingScriptInBuiltinBrowser({
      script: `import { test } from "@playwright/test";

test("recorded script flow", async ({ page }) => {
  await page.getByRole("button", { name: "Search" }).nth(1).click();
});
`
    })

    expect(getByRole).toHaveBeenCalledWith("button", { name: "Search" })
    expect(nth).toHaveBeenCalledWith(1)
    expect(click).toHaveBeenCalledOnce()
  })

  it("selects the BrowserPanel target instead of the first Electron page", async () => {
    const appPage = {
      getByRole: vi.fn(),
      title: vi.fn(async () => "CmbCoworkAgent"),
      url: vi.fn(() => "http://localhost:5173")
    }
    const click = vi.fn(async () => undefined)
    const browserPanelPage = {
      getByRole: vi.fn(() => ({ click })),
      title: vi.fn(async () => "Example"),
      url: vi.fn(() => "https://example.com")
    }
    const appContext = {
      pages: vi.fn(() => [appPage])
    }
    const browserPanelContext = {
      pages: vi.fn(() => [browserPanelPage])
    }
    const browser = {
      contexts: vi.fn(() => [appContext, browserPanelContext]),
      disconnect: vi.fn()
    }
    playwrightMocks.connectOverCDP.mockResolvedValue(browser)

    await executeRecordingScriptInBuiltinBrowser({
      script: `import { test } from "@playwright/test";

test("recorded script flow", async ({ page }) => {
  await page.getByRole("button", { name: "Save" }).click();
});
`
    })

    expect(browserPanelPage.getByRole).toHaveBeenCalledWith("button", { name: "Save" })
    expect(click).toHaveBeenCalledOnce()
    expect(appPage.getByRole).not.toHaveBeenCalled()
  })

  it("replaces script variables before executing navigation steps", async () => {
    const goto = vi.fn(async () => undefined)
    const browserPanelPage = {
      goto,
      title: vi.fn(async () => "Example"),
      url: vi.fn(() => "https://example.com")
    }
    const browserPanelContext = {
      pages: vi.fn(() => [browserPanelPage])
    }
    const browser = {
      contexts: vi.fn(() => [browserPanelContext]),
      disconnect: vi.fn()
    }
    playwrightMocks.connectOverCDP.mockResolvedValue(browser)

    await executeRecordingScriptInBuiltinBrowser({
      script: `import { test } from "@playwright/test";

const 变量_目标地址 = ""; // 变量-目标地址

test("recorded script flow", async ({ page }) => {
  await page.goto(变量_目标地址);
});
`,
      variableValues: {
        变量_目标地址: "https://example.com/login"
      }
    })

    expect(goto).toHaveBeenCalledWith("https://example.com/login")
  })

  it("executes legacy scripts with TypeScript array variable annotations", async () => {
    const setInputFiles = vi.fn(async () => undefined)
    const locator = {
      setInputFiles
    }
    const page = {
      locator: vi.fn(() => locator),
      title: vi.fn(async () => "Example"),
      url: vi.fn(() => "https://example.com")
    }
    const context = {
      pages: vi.fn(() => [page])
    }
    const browser = {
      contexts: vi.fn(() => [context]),
      disconnect: vi.fn()
    }
    playwrightMocks.connectOverCDP.mockResolvedValue(browser)

    await executeRecordingScriptInBuiltinBrowser({
      script: `import { test } from "@playwright/test";

const 变量_上传文件路径: string[] = ["/tmp/first.txt", "/tmp/second.txt"]; // 变量-上传文件路径

test("recorded script flow", async ({ page }) => {
  await page.locator("input[type=\\"file\\"]").setInputFiles(变量_上传文件路径);
});
`
    })

    expect(setInputFiles).toHaveBeenCalledWith(["/tmp/first.txt", "/tmp/second.txt"])
  })

  it("supports cancelling a running replay", async () => {
    let finishClose!: () => void
    const states = [] as Array<ReturnType<typeof getBrowserScriptExecutionState>>
    const dispose = onBrowserScriptExecutionStateChange((state) => {
      states.push(state)
    })
    const waitForTimeout = vi.fn(
      () =>
        new Promise<void>(() => {
          // never resolves until the replay is cancelled
        })
    )
    const browserPanelPage = {
      getByRole: vi.fn(),
      title: vi.fn(async () => "Example"),
      url: vi.fn(() => "https://example.com"),
      waitForTimeout
    }
    const browserPanelContext = {
      pages: vi.fn(() => [browserPanelPage])
    }
    const browser = {
      contexts: vi.fn(() => [browserPanelContext]),
      close: vi.fn(() => new Promise<void>((resolve) => { finishClose = resolve }))
    }
    playwrightMocks.connectOverCDP.mockResolvedValue(browser)

    const executionPromise = executeRecordingScriptInBuiltinBrowser({
      script: `import { test } from "@playwright/test";

test("recorded script flow", async ({ page }) => {
  await page.waitForTimeout(100000);
});
`
    })

    expect(getBrowserScriptExecutionState()).toMatchObject({
      status: "running",
      progressPercent: 0
    })
    await vi.waitFor(() => expect(waitForTimeout).toHaveBeenCalledOnce())
    expect(hasActiveBrowserScriptExecution()).toBe(true)
    expect(await cancelRecordingScriptExecutionInBuiltinBrowser()).toBe(true)
    await vi.waitFor(() => expect(browser.close).toHaveBeenCalledOnce())
    expect(getBrowserScriptExecutionState().status).toBe("cancelled")
    expect(hasActiveBrowserScriptExecution()).toBe(true)
    finishClose()
    await expect(executionPromise).rejects.toThrow("回放已终止")
    expect(getBrowserScriptExecutionState().status).toBe("cancelled")
    expect(states.filter((state) => state.status === "cancelled")).toHaveLength(1)
    expect(hasActiveBrowserScriptExecution()).toBe(false)
    dispose()
  })

  it("resolves relative upload paths against the workspace path", async () => {
    const setInputFiles = vi.fn(async () => undefined)
    const locator = {
      setInputFiles
    }
    const page = {
      locator: vi.fn(() => locator),
      title: vi.fn(async () => "Example"),
      url: vi.fn(() => "https://example.com")
    }
    const context = {
      pages: vi.fn(() => [page])
    }
    const browser = {
      contexts: vi.fn(() => [context]),
      disconnect: vi.fn()
    }
    playwrightMocks.connectOverCDP.mockResolvedValue(browser)

    await executeRecordingScriptInBuiltinBrowser({
      script: `import { test } from "@playwright/test";

test("recorded script flow", async ({ page }) => {
  await page.locator("#avatar").setInputFiles("think.webp");
});
`,
      workspacePath: "/tmp/workspace"
    })

    expect(page.locator).toHaveBeenCalledWith("#avatar")
    expect(setInputFiles).toHaveBeenCalledWith(resolve("/tmp/workspace", "think.webp"))
  })
})
