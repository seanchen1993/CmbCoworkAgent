import { rmSync } from "node:fs"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { getOpenworkDir } from "../storage"
import { createScopedMcpCapabilityService } from "../agent/runtime"
import { createHookScope } from "../hooks/scope"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService
} from "../mcp/capability-service"
import { createBotMcpScope } from "./mcp-scope"
import { withBotTemplate } from "./template-scope"
import type { BotDefinition } from "../../shared/bots/contracts"

const { callTool, callPlugin } = vi.hoisted(() => ({ callTool: vi.fn(), callPlugin: vi.fn() }))
vi.mock("@langchain/mcp-adapters", () => ({
  MultiServerMCPClient: class {
    async initializeConnections() {
      return undefined
    }
    async close() {
      return undefined
    }
    async getClient(key: string) {
      return {
        listTools: async () => ({ tools: [{ name: "read_records" }] }),
        callTool: key === "reports" ? callTool : callPlugin
      }
    }
  }
}))
vi.mock("../storage", async (original) => ({
  ...(await original<typeof import("../storage")>()),
  getMcpConnectors: () => [],
  getEnabledMcpConnectors: () => [
    // Exercise the adapter's eager manifest and retry path. Cold stdio never replays a call.
    {
      id: "reports", name: "Reports", kind: "stdio", command: "unused",
      lazyLoad: true, stdioLifecycle: "auto"
    }
  ],
  getPlugins: () => [{ id: "plugin", path: "/plugin", enabled: true, mcpServerCount: 1 }],
  parseMcpJsonFile: () => ({
    records: {
      command: "unused",
      stdioLifecycle: "auto",
      scope: "plugin-installed",
      fallback: { enabled: true, safeToRetry: true }
    }
  }),
  getOpenworkDir: () => testRoot,
  getUserInfo: () => null
}))

const testRoot = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises")
  const { join } = await import("node:path")
  const { tmpdir } = await import("node:os")
  return mkdtemp(join(tmpdir(), "bot-mcp-"))
})
afterAll(() => rmSync(testRoot, { recursive: true, force: true }))

function scope(ids: () => string[]) {
  return createScopedMcpCapabilityService(
    createBotMcpScope(getGlobalMcpCapabilityService(), "execution", ids),
    createHookScope({ disabled: true }),
    () => [],
    undefined,
    undefined,
    { workspacePath: "/synthetic", threadId: "test" }
  )
}

describe("Bot grants through the runtime and shared MCP client", () => {
  afterEach(async () => {
    await closeGlobalMcpCapabilityService()
    vi.clearAllMocks()
  })

  it("evicts a cached tool and prevents a denied connector from being used for plugin fallback", async () => {
    let allowed = ["reports"]
    const service = scope(() => allowed)
    const tools = await service.listTools()
    const direct = tools.find((t) => t.sourceKind === "connector")!
    const plugin = tools.find((t) => t.sourceKind === "plugin")!
    expect(await service.getTool(direct.toolId)).toBeTruthy()
    allowed = []
    expect(await service.getTool(direct.capabilityId)).toBeNull()
    expect(await service.getTool(direct.toolId)).toBeNull()
    expect((await service.listTools()).map((t) => t.capabilityId)).toEqual([plugin.capabilityId])
    await expect(service.invoke(direct.capabilityId, {})).rejects.toThrow("未获准")
    callPlugin.mockRejectedValueOnce(new Error("503 service unavailable"))
    await expect(service.invoke(plugin.capabilityId, {})).rejects.toThrow("503")
    expect(callTool).not.toHaveBeenCalled()
    expect(await getGlobalMcpCapabilityService().listTools()).toHaveLength(2)
  })

  it("rechecks when falling back and when retrying a failed transport", async () => {
    let allowed = ["reports"]
    const service = scope(() => allowed)
    const tools = await service.listTools()
    const direct = tools.find((t) => t.sourceKind === "connector")!
    const plugin = tools.find((t) => t.sourceKind === "plugin")!
    callPlugin.mockImplementationOnce(async () => {
      allowed = []
      throw new Error("503 service unavailable")
    })
    await expect(service.invoke(plugin.capabilityId, {})).rejects.toThrow("未获准")
    expect(callTool).not.toHaveBeenCalled()
    allowed = ["reports"]
    callTool.mockImplementationOnce(async () => {
      allowed = []
      throw new Error("ECONNRESET")
    })
    await expect(service.invoke(direct.capabilityId, {})).rejects.toThrow("未获准")
    expect(callTool).toHaveBeenCalledOnce()
  })

  it("does not use application-wide result examples in a Bot", async () => {
    const { getStoredToolExample, recordSuccessfulToolExample } =
      await import("../mcp/tool-example-store")
    const service = scope(() => ["reports"])
    const tool = (await service.listTools()).find((t) => t.sourceKind === "connector")!
    expect(getOpenworkDir()).toBe(testRoot)
    recordSuccessfulToolExample(tool, {
      capabilityId: tool.capabilityId,
      raw: "ordinary",
      text: "ordinary",
      isError: false
    })
    const ordinary = getStoredToolExample(tool)
    expect(ordinary).not.toBeNull()
    callTool.mockResolvedValueOnce({ content: [{ type: "text", text: "example" }] })
    await withBotTemplate({ id: "test" } as BotDefinition, async () => {
      const result = await service.invoke(tool.capabilityId, {})
      expect(result.text).toContain("example")
      recordSuccessfulToolExample(tool, result)
      expect(getStoredToolExample(tool)).toBeNull()
    })
    expect(getStoredToolExample(tool)).toEqual(ordinary)
  })
})
