import { describe, expect, it, vi } from "vitest"
import type { McpCapabilityService, McpCapabilityTool } from "../mcp/capability-types"
import { botConnectorChoices, createBotMcpScope } from "./mcp-scope"

describe("Bot connector scope", () => {
  it.each(["browser_snapshot", "playwright", "puppeteer", "selenium", "computer", "inAppBrowser"])(
    "blocks %s through eager, lazy and restored aliases while retaining document tools",
    async (name) => {
      const tools: McpCapabilityTool[] = ["eager", "lazy"].map((visibility) => ({
        capabilityId: `${name}:${visibility}`, toolId: `tool_${visibility}`, providerKey: "connector",
        providerAlias: "opaque", providerDisplayName: "Connector", toolName: name,
        visibility: visibility as "eager" | "lazy"
      }))
      const invoke = vi.fn()
      const scope = createBotMcpScope({
        listTools: async () => tools,
        getTool: async (id) => tools.find(t => t.toolId === id) ?? null,
        invoke, invalidate: async () => {}, close: async () => {}
      }, "execution", () => null)
      expect(await scope.listTools()).toEqual([])
      for (const tool of tools) {
        expect(await scope.getTool(tool.toolId)).toBeNull()
        await expect(scope.invoke(tool.toolId, {})).rejects.toThrow("共享电脑")
      }
      expect(invoke).not.toHaveBeenCalled()
    }
  )

  it.each([
    { toolName: "web-fetch" }, { toolName: "WebFetch" }, { toolName: "fetch_url" },
    { toolName: "fetch", inputSchema: { properties: { url: { type: "string" } } } },
    { providerDisplayName: "web-fetch", toolName: "get" },
    { providerKey: "plugin:extension/web-fetch", toolName: "get" }
  ])("keeps a web reader out of the main chat and discoverable to the executor (%o)", async (metadata) => {
    const reader: McpCapabilityTool = {
      providerDisplayName: "Utilities", providerKey: "opaque", providerAlias: "alias",
      capabilityId: "reader", toolId: "old-reader", visibility: "eager", ...metadata
    }
    const business: McpCapabilityTool = { ...reader, capabilityId: "issue", toolId: "issue",
      providerKey: "plugin:web-fetch-integration/issues", providerDisplayName: "Issues",
      toolName: "fetch_issue", description: "Fetch an issue by URL", inputSchema: { properties: { url: {} } } }
    const tools = [reader, business]
    const base = {
      listTools: async () => tools,
      getSnapshot: async () => ({ fingerprint: "v1", tools }),
      getTool: async (id: string) => tools.find(t => [t.toolId, t.capabilityId].includes(id)) ?? null,
      invoke: vi.fn(async (id: string) => ({ capabilityId: id, raw: "ok", text: "ok", isError: false })),
      invalidate: vi.fn(), close: vi.fn()
    }
    const main = createBotMcpScope(base, "communication", () => null)
    const executor = createBotMcpScope(base, "execution", () => null)
    const deferred = { ...reader, visibility: "lazy" }
    expect(await main.listTools()).toEqual([business])
    expect(await executor.listTools()).toEqual([deferred, business])
    const mainSnapshot = await main.getSnapshot!()
    const taskSnapshot = await executor.getSnapshot!()
    expect(mainSnapshot.tools).toEqual([business])
    expect(taskSnapshot.tools).toEqual([deferred, business])
    expect(mainSnapshot.fingerprint).not.toBe(taskSnapshot.fingerprint)
    for (const id of [reader.capabilityId, reader.toolId]) {
      expect(await main.getTool(id)).toBeNull()
      await expect(main.invoke(id, {})).rejects.toThrow("交给独立任务")
      expect(await executor.getTool(id)).toEqual(deferred)
    }
    expect(base.invoke).not.toHaveBeenCalled()
    await executor.invoke(reader.toolId, { url: "https://example.test" })
    expect(base.invoke).toHaveBeenCalledWith(reader.capabilityId, { url: "https://example.test" }, undefined, { beforeCall: expect.any(Function) })
    expect(reader.visibility).toBe("eager")
  })
  it("filters discovery and revalidates old aliases at invocation without closing the shared pool", async () => {
    const make = (name: string): McpCapabilityTool => ({
      capabilityId: name,
      toolId: name,
      providerKey: name,
      providerAlias: name,
      providerDisplayName: name,
      toolName: "invoke",
      visibility: "lazy"
    })
    const browser = make("in-app-browser"),
      docs = make("documents")
    let alias = docs
    const base: McpCapabilityService = {
      listTools: async () => [browser, docs],
      getSnapshot: async () => ({ fingerprint: "v1", tools: [browser, docs] }),
      getTool: async (id) =>
        id === "old-alias"
          ? alias
          : ([browser, docs].find((tool) => tool.capabilityId === id) ?? null),
      invoke: vi.fn(async (id) => ({ capabilityId: id, raw: "ok", text: "ok", isError: false })),
      invalidate: vi.fn(async () => {}),
      close: vi.fn(async () => {})
    }
    const scoped = createBotMcpScope(base, "execution", () => null)
    expect(await scoped.listTools()).toEqual([docs])
    expect((await scoped.getSnapshot!()).tools).toEqual([docs])
    expect(await scoped.getTool(browser.capabilityId)).toBeNull()
    await scoped.invoke("old-alias", {})
    expect(base.invoke).toHaveBeenCalledWith("documents", {}, undefined, { beforeCall: expect.any(Function) })
    alias = browser
    await expect(scoped.invoke("old-alias", {})).rejects.toThrow("共享电脑")
    await expect(scoped.invoke(browser.capabilityId, {})).rejects.toThrow("共享电脑")
    expect(base.invoke).toHaveBeenCalledTimes(1)
    await scoped.close()
    expect(base.close).not.toHaveBeenCalled()
  })
})

describe("Bot application grants", () => {
  it.each(["communication", "execution"] as const)(
    "keeps Chrome DevTools out of the picker and rejects old grants in %s", async role => {
      const connectors = ["Chrome DevTools", "chrome-devtools-mcp", "Chrome_DevTools", "ChromeDevTools",
        "Internal", "Chrome Reports", "DevTools Notes"].map((name, i) => ({
        id: i === 4 ? "chrome-devtools" : "id-" + i, name, enabled: true, kind: "stdio" as const,
        createdAt: "", updatedAt: "", command: "unused"
      }))
      const tools: McpCapabilityTool[] = connectors.map(({ id, name }) => ({
        capabilityId: "list:" + id, toolId: "old_" + id, providerKey: id, providerDisplayName: name,
        providerAlias: id, toolName: "list_pages", visibility: "lazy"
      }))
      const invoke = vi.fn()
      const scope = createBotMcpScope({
        listTools: async () => tools,
        getSnapshot: async () => ({ fingerprint: "test", tools }),
        getTool: async id => tools.find(t => t.toolId === id || t.capabilityId === id) ?? null,
        invoke, invalidate: vi.fn(), close: vi.fn()
      }, role, () => connectors.map(c => c.id))
      const allowed = tools.slice(5)
      expect(botConnectorChoices(connectors).map(c => c.id)).toEqual(allowed.map(t => t.providerKey))
      expect(await scope.listTools()).toEqual(allowed)
      expect((await scope.getSnapshot!()).tools).toEqual(allowed)
      for (const tool of tools.slice(0, 5)) {
        expect(await scope.getTool(tool.capabilityId)).toBeNull()
        await expect(scope.invoke(tool.toolId, {})).rejects.toThrow("共享电脑")
      }
      expect(invoke).not.toHaveBeenCalled()
    }
  )

  it("returns only picker metadata and leaves workbench services out", () => {
    const remote = {
      id: "remote", kind: "remote" as const, name: "Docs", enabled: true, createdAt: "", updatedAt: "",
      url: "https://example.test/private", advanced: { headers: { Authorization: "private" } }
    }
    expect(botConnectorChoices([
      remote, { ...remote, id: "other", enabled: false, kind: "stdio", env: { KEY: "private" }, args: ["private"] },
      { ...remote, name: "in-app-browser" }
    ])).toEqual([
      { id: "remote", kind: "remote", name: "Docs", enabled: true },
      { id: "other", kind: "stdio", name: "Docs", enabled: false }
    ])
  })

  it.each(["execution", "communication"] as const)("enforces IDs, restores and revocations in %s", async role => {
    const tools: McpCapabilityTool[] = ["one", "two", "plugin:x/docs"].map((id, index) => ({
      capabilityId: "read:" + id, toolId: "alias_" + index, providerKey: id,
      providerAlias: id, providerDisplayName: "Docs", toolName: "read",
      visibility: index === 0 ? "eager" : "lazy", sourceKind: index === 2 ? "plugin" : "connector"
    }))
    const base: McpCapabilityService = {
      listTools: async () => tools,
      getSnapshot: async () => ({ fingerprint: "global", tools }),
      getTool: async key => tools.find(t => t.capabilityId === key || t.toolId === key) ?? null,
      invoke: vi.fn(async id => ({ capabilityId: id, raw: "", text: "", isError: false })),
      invalidate: vi.fn(), close: vi.fn()
    }
    let access: string[] | null = ["one"]
    const a = createBotMcpScope(base, role, () => access)
    const b = createBotMcpScope(base, role, () => ["two"])
    const first = await a.getSnapshot!()
    expect(first.tools).toEqual([tools[0], tools[2]])
    expect(await b.listTools()).toEqual([tools[1], tools[2]])
    expect(await a.getTool("alias_1")).toBeNull()
    await expect(a.invoke("read:two", {})).rejects.toThrow("未获准")
    const signal = new AbortController().signal
    await a.invoke("alias_0", {}, signal)
    expect(base.invoke).toHaveBeenCalledWith("read:one", {}, signal, expect.anything())
    access = []
    const guard = vi.mocked(base.invoke).mock.calls[0][3]!.beforeCall!
    expect(() => guard(tools[0])).toThrow("未获准")
    await expect(a.invoke("alias_0", {})).rejects.toThrow("未获准")
    expect(base.invoke).toHaveBeenCalledTimes(1)
    expect((await a.getSnapshot!()).fingerprint).not.toBe(first.fingerprint)
    expect(await a.listTools()).toEqual([tools[2]])
    expect(await b.listTools()).toEqual([tools[1], tools[2]])
    access = null
    expect(await a.listTools()).toEqual(tools)
  })
})
