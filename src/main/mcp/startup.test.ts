import { expect, it, vi } from "vitest"
import { initialMcpCatalog } from "./startup"
import { createToolSearchTools } from "../agent/tools/tool-search-tool"
import type { McpCapabilityService } from "./capability-types"

it("releases chat startup without a second wait, allowing later discovery", async () => {
  vi.useFakeTimers()
  try {
    let resolve!: (tools: []) => void
    const promise = new Promise<[]>((done) => {
      resolve = done
    })
    const service = { listTools: vi.fn(() => promise) }
    const pending = initialMcpCatalog(service)
    await vi.advanceTimersByTimeAsync(300)
    expect(await pending).toBeUndefined()
    const tools = await createToolSearchTools(
      service as unknown as McpCapabilityService,
      { workspacePath: ".", threadId: "t" },
      { savedToolsEnabled: false },
      { tools: [], pending: true }
    )
    expect(tools).toHaveLength(3)
    expect(service.listTools).toHaveBeenCalledOnce()
    resolve([])
    expect(await initialMcpCatalog(service)).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it("keeps fast catalogs and propagates cancellation", async () => {
  const service = { listTools: async () => [] }
  expect(await initialMcpCatalog(service)).toEqual([])
  await expect(initialMcpCatalog(service, AbortSignal.abort())).rejects.toThrow()
  expect(
    await initialMcpCatalog({
      listTools: async () => {
        throw Error()
      }
    })
  ).toBeUndefined()
})
