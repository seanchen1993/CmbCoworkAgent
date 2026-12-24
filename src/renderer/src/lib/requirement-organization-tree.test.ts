import { afterEach, describe, expect, it, vi } from "vitest"
import type { KanbanTroopNode } from "@/api/leanstar-requirements"
import { leafTroops, limitOrganizationTree } from "./requirement-organization-tree"

vi.mock("@/api/leanstar-requirements.mock", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  REQUIREMENT_SPACE_MOCK_ENABLED: false
}))

function branch(prefix: string, levels: number, depth = 1): KanbanTroopNode {
  const deptCode = prefix + depth
  return {
    deptCode,
    name: deptCode,
    pathName: deptCode,
    subOrganizationWithSpaces: depth < levels ? [branch(prefix, levels, depth + 1)] : []
  }
}

const roots = [branch("short-", 5), branch("exact-", 7), branch("deep-", 8)]
const leafIds = (tree: KanbanTroopNode[]): string[] => leafTroops(tree).map((node) => node.deptCode)
const expected = ["short-5", "exact-7", "deep-7"]

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe("需求空间组织树", () => {
  it("各分支按实际层级选择末级，最多保留七层", () => {
    const tree = limitOrganizationTree(roots)
    expect(leafIds(tree)).toEqual(expected)
    expect(JSON.stringify(tree)).not.toContain("deep-8")
    expect(leafIds(roots)).toEqual(["short-5", "exact-7", "deep-8"])
    expect(leafIds(limitOrganizationTree([]))).toEqual([])
  })

  it("不访问第七层以下数据，保留第七层原有组织 ID", () => {
    const root = branch("long-", 7)
    let group = root
    for (let depth = 1; depth < 7; depth++) group = group.subOrganizationWithSpaces![0]
    const child = new Proxy(branch("hidden-", 1), {
      get() { throw new Error("不应访问深层节点") }
    })
    group.subOrganizationWithSpaces = [child]
    expect(leafIds(limitOrganizationTree([root]))).toEqual(["long-7"])
  })

  it("旧缓存中的深层节点也会裁剪，不发起额外接口请求", async () => {
    vi.stubEnv("VITE_DELIVERY_PLANNING_BASE_URL", "https://example.invalid")
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    vi.stubGlobal("window", {
      localStorage: { getItem: () => JSON.stringify({ kanbanUserOrgList: roots }) }
    })
    const { leanstarRequirementsApi } = await import("@/api/leanstar-requirements")
    const result = await leanstarRequirementsApi.getKanbanTroops("fixture")
    expect(leafIds(result.kanbanUserOrgList!)).toEqual(expected)
    expect(fetch).not.toHaveBeenCalled()
  })

  it("网络返回裁剪后才缓存，两个选择入口取得一致的末级节点", async () => {
    vi.stubEnv("VITE_DELIVERY_PLANNING_BASE_URL", "https://example.invalid")
    let cached: string | null = null
    const fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ kanbanUserOrgList: roots })
    }))
    vi.stubGlobal("fetch", fetch)
    vi.stubGlobal("window", {
      api: { models: { getUserInfo: async () => ({ ystIdToken: "fixture-token" }) } },
      localStorage: {
        getItem: () => cached,
        setItem: (_key: string, value: string) => { cached = value }
      }
    })
    const { leanstarRequirementsApi } = await import("@/api/leanstar-requirements")
    const first = await leanstarRequirementsApi.getKanbanTroops("fixture")
    const second = await leanstarRequirementsApi.getKanbanTroops("fixture")
    expect(leafIds(first.kanbanUserOrgList!)).toEqual(expected)
    expect(second).toEqual(first)
    expect(cached).not.toContain("deep-8")
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
