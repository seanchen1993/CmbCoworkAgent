import { beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { Tool } from "@modelcontextprotocol/sdk/types.js"
import catalog from "./playwright-mcp-catalog.generated.json"

const mocks = vi.hoisted(() => ({
  connectors: [] as Array<Record<string, unknown>>,
  upsertMcpConnector: vi.fn(),
  cdpPort: null as number | null
}))

vi.mock("../../storage", () => ({
  getMcpConnectors: () => mocks.connectors,
  upsertMcpConnector: mocks.upsertMcpConnector
}))

vi.mock("./browser-cdp", () => ({
  workbenchCdpUrl: (port: number) => `ws://127.0.0.1:${port}/workbench`,
  getCurrentBrowserCdpPort: () => mocks.cdpPort
}))

import {
  autoRegisterPlaywrightMcpConnector,
  resolveBundledPlaywrightMcpCliPath,
  syncPlaywrightMcpConnectorForBrowserCdpConfig
} from "./browser-playwright-mcp-connector"

describe("managed Playwright MCP connector", () => {
  beforeEach(() => {
    mocks.connectors = []
    mocks.cdpPort = null
    mocks.upsertMcpConnector.mockReset()
  })

  it("ships the same tool descriptions and schemas as the actual bundled CLI", async () => {
    const client = new Client({ name: "catalog-parity", version: "1" })
    const cli = new StdioClientTransport({
      command: process.execPath,
      args: [resolveBundledPlaywrightMcpCliPath(), "--cdp-endpoint=ws://127.0.0.1:1/unused"],
      env: { ELECTRON_RUN_AS_NODE: "1" }
    })
    try {
      await client.connect(cli)
      const tools: Tool[] = []
      let cursor: string | undefined
      do {
        const page = await client.listTools({ cursor })
        tools.push(
          ...page.tools.map(({ name, description, inputSchema, outputSchema }) => ({
            name,
            description,
            inputSchema,
            outputSchema
          }))
        )
        cursor = page.nextCursor
      } while (cursor)
      expect(catalog.version).toBe(require("@playwright/mcp/package.json").version)
      expect(tools).toEqual(catalog.tools)
    } finally {
      await client.close()
    }
  })

  it("uses the bundled MCP with Electron's Node runtime", async () => {
    await autoRegisterPlaywrightMcpConnector(19222)

    expect(mocks.upsertMcpConnector).toHaveBeenCalledWith({
      id: undefined,
      name: "In-app-browser",
      kind: "stdio",
      command: process.execPath,
      args: [resolveBundledPlaywrightMcpCliPath(), "--cdp-endpoint=ws://127.0.0.1:19222/workbench"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      enabled: true,
      lazyLoad: false
    })
  })

  it("migrates the former npx connector and preserves custom environment variables", async () => {
    mocks.connectors = [
      {
        id: "builtin-browser",
        name: "In-app-browser",
        kind: "stdio",
        command: "npx",
        args: ["-y", "@playwright/mcp@0.0.82"],
        env: { HTTPS_PROXY: "http://proxy.example" },
        enabled: true,
        lazyLoad: false
      }
    ]

    await autoRegisterPlaywrightMcpConnector(19223)

    expect(mocks.upsertMcpConnector).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "builtin-browser",
        command: process.execPath,
        args: [resolveBundledPlaywrightMcpCliPath(), "--cdp-endpoint=ws://127.0.0.1:19223/workbench"],
        env: {
          HTTPS_PROXY: "http://proxy.example",
          ELECTRON_RUN_AS_NODE: "1"
        }
      })
    )
  })

  it("does not rewrite an already synchronized connector", async () => {
    mocks.connectors = [
      {
        id: "builtin-browser",
        name: "In-app-browser",
        kind: "stdio",
        command: process.execPath,
        args: [resolveBundledPlaywrightMcpCliPath(), "--cdp-endpoint=ws://127.0.0.1:19224/workbench"],
        env: { ELECTRON_RUN_AS_NODE: "1" },
        enabled: true,
        lazyLoad: false
      }
    ]

    await autoRegisterPlaywrightMcpConnector(19224)

    expect(mocks.upsertMcpConnector).not.toHaveBeenCalled()
  })

  it("publishes the bundled connector when an enabled runtime CDP port exists", async () => {
    mocks.cdpPort = 19225

    await expect(
      syncPlaywrightMcpConnectorForBrowserCdpConfig({
        enabled: true,
        profileImportEnabled: false
      })
    ).resolves.toEqual({ invalidateCapabilities: true })

    expect(mocks.upsertMcpConnector).toHaveBeenCalledWith(
      expect.objectContaining({
        command: process.execPath,
        env: { ELECTRON_RUN_AS_NODE: "1" },
        enabled: true
      })
    )
  })

  it("does not invalidate capabilities when the managed connector is unchanged", async () => {
    mocks.cdpPort = 19226
    mocks.connectors = [
      {
        id: "builtin-browser",
        name: "In-app-browser",
        kind: "stdio",
        command: process.execPath,
        args: [resolveBundledPlaywrightMcpCliPath(), "--cdp-endpoint=ws://127.0.0.1:19226/workbench"],
        env: { ELECTRON_RUN_AS_NODE: "1" },
        enabled: true,
        lazyLoad: false
      }
    ]

    await expect(
      syncPlaywrightMcpConnectorForBrowserCdpConfig({
        enabled: true,
        profileImportEnabled: true
      })
    ).resolves.toEqual({ invalidateCapabilities: false })

    expect(mocks.upsertMcpConnector).not.toHaveBeenCalled()
  })
})
