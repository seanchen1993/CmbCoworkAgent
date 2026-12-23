import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SkillMetadata } from "@/types"
import { configureAppCatalogLoaders, getSkillCatalogRevision, invalidateSkillCatalog, resetAppCatalogCacheForTests } from "./app-catalog-cache"
import { ensureProductDraftSkill } from "../components/requirement/requirement-creation"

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
