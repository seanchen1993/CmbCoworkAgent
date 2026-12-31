import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mockReadHarnessLeanTokenInWorker = vi.fn<() => Promise<{ leanToken: string }>>()

vi.mock("./catalog-client", () => ({
  cancelHarnessCatalogScope: vi.fn(),
  readHarnessLeanTokenInWorker: (...args: unknown[]) =>
    mockReadHarnessLeanTokenInWorker(...(args as []))
}))

import {
  getProjectRequirementCandidates,
  normalizeProjectRequirementCandidatesResponse
} from "./enterprise-projects"

describe("project requirement candidates", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.stubEnv("VITE_LEANSTAR_REVIEW_GATEWAY_URL", "https://leanstar-gateway.example.test")
    vi.stubEnv("VITE_PROJECT_REQUIREMENT_CANDIDATES_MOCK", "")
    mockReadHarnessLeanTokenInWorker.mockReset()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    globalThis.fetch = originalFetch
  })

  it("normalizes frs first and prs second with only required display fields", () => {
    const items = normalizeProjectRequirementCandidatesResponse({
      returnCode: "SUC0000",
      errorMsg: null,
      body: {
        projectCode: null,
        prs: [
          {
            id: 100001,
            code: "P2601-1001",
            title: "订单批量查询与导出能力建设",
            creatorSapId: "10000001",
            creatorName: "张明",
            status: "RELEASED"
          }
        ],
        frs: [
          {
            code: "F2601-20001",
            title: "订单管理-批量查询优化（支持分页与条件筛选）",
            creatorSapId: "10000001",
            creatorName: "张明",
            status: "RELEASED"
          }
        ]
      }
    })

    expect(items).toEqual([
      {
        type: "fr",
        code: "F2601-20001",
        title: "订单管理-批量查询优化（支持分页与条件筛选）",
        creatorSapId: "10000001",
        creatorName: "张明"
      },
      {
        type: "pr",
        code: "P2601-1001",
        title: "订单批量查询与导出能力建设",
        creatorSapId: "10000001",
        creatorName: "张明"
      }
    ])
  })

  it("returns empty items when returnCode is not SUC0000", () => {
    expect(
      normalizeProjectRequirementCandidatesResponse({
        returnCode: "ERR5000",
        errorMsg: "boom",
        body: { prs: [{ code: "P1", title: "需求1" }], frs: [] }
      })
    ).toEqual([])
  })

  it("does not request network when lean token is not configured", async () => {
    mockReadHarnessLeanTokenInWorker.mockResolvedValue({ leanToken: "   " })
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const result = await getProjectRequirementCandidates({ projectCode: "DEMO2601" })

    expect(result).toEqual({ tokenConfigured: false, items: [] })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("does not request network when projectCode is empty", async () => {
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const result = await getProjectRequirementCandidates({ projectCode: "   " })

    expect(result).toEqual({ tokenConfigured: true, items: [] })
    expect(mockReadHarnessLeanTokenInWorker).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("returns 3 mock frs and 3 mock prs directly without requiring token or network when mock env is enabled", async () => {
    vi.stubEnv("VITE_PROJECT_REQUIREMENT_CANDIDATES_MOCK", "1")
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const result = await getProjectRequirementCandidates({ projectCode: "DEMO2601" })

    expect(mockReadHarnessLeanTokenInWorker).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(result.tokenConfigured).toBe(true)
    expect(result.items).toHaveLength(6)
    expect(result.items.filter((item) => item.type === "fr")).toHaveLength(3)
    expect(result.items.filter((item) => item.type === "pr")).toHaveLength(3)
    expect(result.items[0]).toEqual({
      type: "fr",
      code: "F2601-20001",
      title: "订单管理-批量查询优化（支持分页与条件筛选）",
      creatorSapId: "10000001",
      creatorName: "张明"
    })
    expect(result.items[3]).toEqual({
      type: "pr",
      code: "P2601-1001",
      title: "订单批量查询与导出能力建设",
      creatorSapId: "10000001",
      creatorName: "张明"
    })
  })

  it("requests pr-frs endpoint with Ls-Access-Token header and parses response", async () => {
    mockReadHarnessLeanTokenInWorker.mockResolvedValue({ leanToken: "secret-token-123" })
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        returnCode: "SUC0000",
        errorMsg: null,
        body: {
          frs: [
            {
              code: "F2601-20001",
              title: "订单管理-批量查询优化（支持分页与条件筛选）",
              creatorSapId: "10000001",
              creatorName: "张明"
            }
          ],
          prs: [
            {
              code: "P2601-1001",
              title: "订单批量查询与导出能力建设",
              creatorSapId: "10000001",
              creatorName: "张明"
            }
          ]
        }
      })
    })
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const result = await getProjectRequirementCandidates({ projectCode: "DEMO2601" })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [requestUrl, requestInit] = fetchSpy.mock.calls[0]
    expect(String(requestUrl)).toBe(
      "https://leanstar-gateway.example.test/api/delivery/project-requirements/pr-frs?projectCode=DEMO2601"
    )
    expect(requestInit.method).toBe("GET")
    expect(requestInit.headers).toMatchObject({
      "Ls-Access-Token": "secret-token-123"
    })
    expect(result.tokenConfigured).toBe(true)
    expect(result.items).toHaveLength(2)
    expect(result.items[0].type).toBe("fr")
    expect(result.items[1].type).toBe("pr")
  })

  it("gracefully returns empty list on HTTP failure or network error", async () => {
    mockReadHarnessLeanTokenInWorker.mockResolvedValue({ leanToken: "secret-token-123" })

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      body: { cancel: vi.fn().mockResolvedValue(undefined) }
    }) as unknown as typeof fetch
    await expect(getProjectRequirementCandidates({ projectCode: "DEMO2601" })).resolves.toEqual({
      tokenConfigured: true,
      items: []
    })

    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(new Error("network down")) as unknown as typeof fetch
    await expect(getProjectRequirementCandidates({ projectCode: "DEMO2601" })).resolves.toEqual({
      tokenConfigured: true,
      items: []
    })
  })
})
