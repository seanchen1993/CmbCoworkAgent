import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SkillMetadata } from "@/types"
import { configureAppCatalogLoaders, getSkillCatalogRevision, invalidateSkillCatalog, resetAppCatalogCacheForTests } from "./app-catalog-cache"
import { createRequirementWithSkills, ensureProductDraftSkill, readRequirementSkillCatalog } from "../components/requirement/requirement-creation"

import { getRequirementRelations, resetRequirementProductStoreForTests } from "./requirement-product-store"

const { market, account } = vi.hoisted(() => ({ market: vi.fn(), account: { pluginVersion: 1, accountRevision: 1 } }))
vi.mock("@/api/market", () => ({ marketApi: { getSkills: market } }))
vi.mock("@/lib/store", () => ({ useAppStore: { getState: () => account } }))
vi.mock("../components/customize/MarketPanel/MarketUpdateBadge", () => ({
  isMarketVersionDifferent: (a: string, b: string) => a !== b,
  marketInstalledVersionStorage: { getVersion: () => undefined },
  normalizeMarketVersion: (version: string) => version
}))
const skills: SkillMetadata[] = ["requirement-to-prd", "prd-draft-guide"].map(name => ({
  id: name, name, description: name, path: `/fixture/${name}/SKILL.md`, source: "user", version: "1.0.0"
}))
let disabled: string[]
const load = vi.fn(async () => ({ localSkills: skills, pluginSkills: [], disabledSkillIds: disabled }))
const enable = vi.fn(async () => { disabled = []; return disabled })
const list = vi.fn(async () => skills)
beforeEach(() => {
  resetAppCatalogCacheForTests()
  account.accountRevision++
  disabled = []
  load.mockClear(); enable.mockClear(); list.mockClear(); market.mockReset()
  market.mockResolvedValue({ success: true, data: skills })
  configureAppCatalogLoaders({ skills: load, plugins: async () => [] })
  vi.stubGlobal("window", { api: { skills: { list, setDisabledState: enable } } })
})
afterEach(() => { vi.unstubAllGlobals(); resetAppCatalogCacheForTests() })

it("reuses one shared local and market snapshot across concurrent and later draft entries", async () => {
  const revision = getSkillCatalogRevision(account.pluginVersion)
  await Promise.all([ensureProductDraftSkill(), ensureProductDraftSkill()])
  await ensureProductDraftSkill()
  await ensureProductDraftSkill()
  expect(market).toHaveBeenCalledOnce()
  expect(load).toHaveBeenCalledOnce()
  expect(list).not.toHaveBeenCalled()
  expect(enable).not.toHaveBeenCalled()
  expect(getSkillCatalogRevision(account.pluginVersion)).toBe(revision)
})

it("shares the advanced configuration catalog with normal PRD creation", async () => {
  const create = vi.fn(async () => ({ success: true, requirement: { reqId: "created-prd" } }))
  vi.stubGlobal("window", { api: { skills: { list, setDisabledState: enable }, requirements: { create } } })
  const catalog = await readRequirementSkillCatalog()
  expect(catalog.localSkills).toEqual(skills)
  await createRequirementWithSkills({ systemId: "system-1", title: "fixture", workDir: "/fixture", source: { type: "text", fileName: "" } })
  expect(load).toHaveBeenCalledOnce()
  expect(list).not.toHaveBeenCalled()
  expect(create).toHaveBeenCalledOnce()
})

it("enables only a disabled guide and refreshes local catalog after a real mutation", async () => {
  disabled = ["prd-draft-guide"]
  expect((await ensureProductDraftSkill()).name).toBe("prd-draft-guide")
  expect(enable).toHaveBeenCalledExactlyOnceWith("prd-draft-guide", false)
  await ensureProductDraftSkill()
  expect(enable).toHaveBeenCalledOnce()
  expect(market).toHaveBeenCalledOnce()
  expect(load).toHaveBeenCalledTimes(2)
  invalidateSkillCatalog()
  await ensureProductDraftSkill()
  expect(load).toHaveBeenCalledTimes(3)
})


it("stores the chosen topic from the creation payload even when the optional file is absent", async () => {
  resetRequirementProductStoreForTests()
  const create = vi.fn(async () => ({ success: true, requirement: { reqId: "created-topic", domainIndexManaged: false } }))
  vi.stubGlobal("window", { api: { skills: { list, setDisabledState: enable }, requirements: { create } } })
  const payload = {
    systemId: "system-1", title: "fixture", workDir: "/fixture", source: { type: "text" as const, fileName: "" },
    domainSelection: { domain: { id: "system-1", type: "DIGITAL_PRODUCT" as const, name: "系统" }, epicRequirementCode: "topic-A", epicRequirementTitle: "专题A" }
  }
  try {
    await createRequirementWithSkills(payload, { draftSkillPrepared: true })
    expect(getRequirementRelations().requirements["created-topic"].topic).toEqual({ epicRequirementCode: "topic-A", epicRequirementTitle: "专题A" })
    await createRequirementWithSkills({ ...payload, domainSelection: { ...payload.domainSelection, epicRequirementCode: "stale" } }, { draftSkillPrepared: true })
    expect(getRequirementRelations().requirements["created-topic"].topic?.epicRequirementCode).toBe("topic-A")
  } finally { resetRequirementProductStoreForTests() }
})
