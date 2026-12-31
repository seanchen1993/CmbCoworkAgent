import { describe, expect, it, vi } from "vitest"
import type { Result } from "../../../shared/design-capability"
import type { DesignCapabilityCaller } from "../../services/design/capabilities/grant-store"
import { createDesignCapabilityTools, DESIGN_CAPABILITY_TOOL_NAMES } from "./design-capability-tools"

const caller: DesignCapabilityCaller = {
  threadId: "design-thread",
  incarnation: { token: null, legacyCreatedAt: 123 }
}
const snapshotId = "5105cc68-da0f-4a7b-888a-11370d367347"
const denied: Result<never> = {
  ok: false,
  error: { code: "ACCESS_DENIED", message: "Design access denied", retryable: false }
}

function createService() {
  const deny = async () => denied
  return {
    listSessions: vi.fn(deny),
    listArtboards: vi.fn(deny),
    pinSnapshot: vi.fn(deny),
    listSnapshots: vi.fn(deny),
    getContext: vi.fn(deny),
    exportBaseline: vi.fn(deny),
    readAsset: vi.fn(deny)
  }
}

const toolCases = [
  { name: "design_list_sessions", method: "listSessions", input: { limit: 2 } },
  { name: "design_list_artboards", method: "listArtboards", input: { sessionId: "session" } },
  {
    name: "design_pin_snapshot",
    method: "pinSnapshot",
    input: { sessionId: "session", pageId: "page", expectedRevision: 4, nodeIds: ["artboard"] }
  },
  { name: "design_list_snapshots", method: "listSnapshots", input: {} },
  { name: "design_get_context", method: "getContext", input: { snapshotId, section: "summary" } },
  {
    name: "design_export_baseline",
    method: "exportBaseline",
    input: { snapshotId, framework: "react", styling: "css" }
  },
  { name: "design_read_asset", method: "readAsset", input: { snapshotId, assetId: "asset" } }
] as const

describe("design capability tools", () => {
  it("registers exactly the seven public design tools", () => {
    const tools = createDesignCapabilityTools({ service: createService(), caller })
    const names = toolCases.map(({ name }) => name)
    expect(tools.map(({ name }) => name)).toEqual(names)
    expect(DESIGN_CAPABILITY_TOOL_NAMES).toEqual(names)
  })

  it.each(toolCases)("dispatches $name with its bound caller and validated input", async ({
    name,
    method,
    input
  }) => {
    const service = createService()
    const { signal } = new AbortController()
    const tools = createDesignCapabilityTools({ service, caller, abortSignal: signal })
    const tool = tools.find((entry) => entry.name === name)!

    await expect(tool.invoke(input)).resolves.toEqual(denied)
    expect(service[method]).toHaveBeenCalledExactlyOnceWith(caller, input, signal)
  })

  it("accepts pagination for paged context sections and rejects it for the summary", async () => {
    const service = createService()
    const tools = createDesignCapabilityTools({ service, caller })
    const context = tools.find(({ name }) => name === "design_get_context")!
    const paged = { snapshotId, section: "nodes", limit: 2 } as const

    await expect(context.invoke(paged)).resolves.toEqual(denied)
    await expect(context.invoke({ ...paged, section: "summary" })).rejects.toThrow()
    expect(service.getContext).toHaveBeenCalledExactlyOnceWith(caller, paged, undefined)
  })
})
