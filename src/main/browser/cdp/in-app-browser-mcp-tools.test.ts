import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { shouldSuppressInAppBrowserMcpTool } from "./in-app-browser-mcp-tools"

const capabilityServiceSource = readFileSync(
  new URL("../../mcp/capability-service.ts", import.meta.url),
  "utf8"
)

describe("in-app browser MCP tool filtering", () => {
  it("suppresses only the managed screenshot tool", () => {
    expect(
      shouldSuppressInAppBrowserMcpTool({
        providerDisplayName: "In-app-browser",
        toolName: "browser_take_screenshot"
      })
    ).toBe(true)
    expect(
      shouldSuppressInAppBrowserMcpTool({
        providerDisplayName: "In-app-browser",
        toolName: "browser_navigate"
      })
    ).toBe(false)
    expect(
      shouldSuppressInAppBrowserMcpTool({
        providerDisplayName: "Playwright",
        toolName: "browser_take_screenshot"
      })
    ).toBe(false)
  })

  it("applies the filter in ManagedMcpCapabilityService.rebuild", () => {
    expect(capabilityServiceSource).toContain("shouldSuppressInAppBrowserMcpTool({")
    expect(capabilityServiceSource).toContain("providerDisplayName: source.providerDisplayName")
    expect(capabilityServiceSource).toContain("toolName")
  })
})
