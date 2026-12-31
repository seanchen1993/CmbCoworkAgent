import { describe, expect, it, vi } from "vitest"
import type { McpCapabilityTool } from "../../mcp/capability-types"
import { invokeMcpToolWithPlaywrightInAppBrowserSupport } from "./playwright-mcp-bridge"

vi.mock("../core/browser-control", () => ({ isBrowserControlEnabled: () => true }))

const tool = {
  toolName: "browser_resize",
  capabilityId: "resize-tool",
  providerAlias: "In-app-browser",
  providerDisplayName: "In-app-browser",
  toolId: "mcp__inAppBrowser__browser_resize"
} as McpCapabilityTool

function browserService() {
  return {
    getState: () => ({ created: true }),
    requestPanel: vi.fn()
  }
}

describe("Playwright browser_resize panel sync", () => {
  it("updates the device preview without invoking Playwright resize", async () => {
    const service = browserService()
    const invoke = vi.fn()

    const result = await invokeMcpToolWithPlaywrightInAppBrowserSupport({
      tool,
      args: { width: 1920, height: 1080 },
      workspacePath: "/workspace",
      threadId: "thread",
      prepareBeforeInvoke: false,
      browserService: service as never,
      invoke
    })

    expect(invoke).not.toHaveBeenCalled()
    expect(service.requestPanel).toHaveBeenCalledWith("thread", undefined, false, {
      width: 1920,
      height: 1080
    })
    expect(result).toMatchObject({ capabilityId: "resize-tool", isError: false })
  })

  it("fails immediately when the browser has not been prepared", async () => {
    const service = { getState: () => ({ created: false }), requestPanel: vi.fn() }
    const invoke = vi.fn()
    await expect(invokeMcpToolWithPlaywrightInAppBrowserSupport({
      tool,
      args: { width: 1920, height: 1080 },
      workspacePath: "/workspace",
      prepareBeforeInvoke: false,
      browserService: service as never,
      invoke
    })).rejects.toThrow("内置浏览器尚未就绪")
    expect(service.requestPanel).not.toHaveBeenCalled()
  })

  it("keeps the actual page failure instead of suggesting enabling control", async () => {
    const otherTool = { ...tool, toolName: "browser_snapshot" }
    await expect(invokeMcpToolWithPlaywrightInAppBrowserSupport({
      tool: otherTool,
      workspacePath: "/workspace",
      prepareBeforeInvoke: false,
      invoke: async () => { throw new Error("page closed") }
    })).rejects.toThrow("page closed")
  })
})
