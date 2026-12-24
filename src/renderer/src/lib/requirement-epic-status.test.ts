import { afterEach, describe, expect, it, vi } from "vitest"

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

const allowed = [
  "CREATED", "IN_ANALYSIS", "CHECKING", "CHECKED_FAILURE", "CHECKED_SUCCESS",
  "PROJECT_INITIATING", "PROJECT_REJECTED", "IN_OPERATION", "PARTIALLY_RELEASED",
  "RELEASED", "COMPLETED"
]
const disallowed = [
  "TO_BE_SUPPLEMENTED", "TO_BE_REVIEWED", "IN_REVIEW", "REVIEWED",
  "TO_BE_CHECKED", "ARCHIVED", "ABANDONED", "UNKNOWN", "DEVELOPING",
  "CHECKING_SUCCESS", "", undefined, null
]

describe("需求空间3.0 专题状态", () => {
  it.each(["DIGITAL_PRODUCT", "IT_GROUP"] as const)(
    "%s 只保留指定的 11 个状态，不额外请求",
    async (type) => {
      vi.stubEnv("DEV", false)
      vi.stubEnv("VITE_LEANSTAR_REVIEW_GATEWAY_URL", "https://example.invalid")
      vi.stubGlobal("window", {
        api: { models: { getUserInfo: async () => ({ ystIdToken: "fixture" }) } }
      })
      const content = [...allowed, ...disallowed].map((status, index) => ({
        status,
        code: String(index),
        title: `专题${index}`
      }))
      const fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({ returnCode: "SUC0000", body: { content } })
      }))
      vi.stubGlobal("fetch", fetch)
      const { listRequirementEpics } = await import("@/api/leanstar-requirements")
      const result = await listRequirementEpics({ id: "fixture", name: "测试", type })
      expect(result).toEqual(content.slice(0, allowed.length))
      expect(fetch).toHaveBeenCalledTimes(1)
    }
  )
})


describe("需求空间2.0 专题登录机构", () => {
  it.each([
    { originOrgId: " login-org ", pathName: "机构路径", orgName: "机构", expectedName: "机构路径" },
    { originOrgId: "login-org", orgName: "机构", expectedName: "机构" },
    { originOrgId: "login-org", expectedName: "login-org" }
  ])("直接使用登录机构，不请求组织树", async ({ expectedName, ...user }) => {
    vi.stubEnv("DEV", false)
    const getUserInfo = vi.fn(async () => user)
    const fetch = vi.fn(async () => { throw new Error("组织树不可用") })
    vi.stubGlobal("window", { api: { models: { getUserInfo } } })
    vi.stubGlobal("fetch", fetch)
    const { getCurrentRequirementItGroup } = await import("@/api/leanstar-requirements")
    expect(await getCurrentRequirementItGroup()).toEqual({ id: "login-org", type: "IT_GROUP", name: expectedName })
    expect(getUserInfo).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })
})
