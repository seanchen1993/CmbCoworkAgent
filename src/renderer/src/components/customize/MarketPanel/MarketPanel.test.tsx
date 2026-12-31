import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { APPLICATION_MARKET_TABS, MARKET_PANEL_TABS, isApplicationMarketTab, isMarketPanelTab } from "../../../../../shared/market-navigation"
const marketPanelSource = readFileSync(resolve(process.cwd(), "src/renderer/src/components/customize/MarketPanel/MarketPanel.tsx"), "utf8")
describe("MarketPanel navigation", () => {
  it("keeps Bot templates and design resources separate from application tabs", () => {
    expect(MARKET_PANEL_TABS).toEqual(["skill", "orgSkill", "mcp", "plugin", "bot", "design"])
    expect(APPLICATION_MARKET_TABS).toEqual(["skill", "orgSkill", "mcp", "plugin"])
    expect(isMarketPanelTab("bot")).toBe(true)
    expect(isApplicationMarketTab("bot")).toBe(false)
    expect(isMarketPanelTab("design")).toBe(true)
    expect(isApplicationMarketTab("design")).toBe(false)
  })

  it("guards the design tab from application-market intro and fetch paths", () => {
    expect(marketPanelSource).toContain("const activeTabIntro = isApplicationMarketTab(activeTab) ? tabIntros[activeTab] : null")
    expect(marketPanelSource).toContain("{isApplicationMarketTab(activeTab) && activeTabIntro ? <div")
    expect(marketPanelSource).toContain("if (!isApplicationMarketTab(activeTab)) return")
    expect(marketPanelSource).not.toContain("const activeTabIntro = tabIntros[activeTab]")
  })

  it("keeps the force-mounted design content as a sibling of resource content", () => {
    const appContent = "{isApplicationMarketTab(activeTab) ? <TabsContent value={activeTab} className=\"mt-0 h-full\">"
    const designContent = "<TabsContent\n              value=\"design\"\n              forceMount"
    const appIndex = marketPanelSource.indexOf(appContent)
    const designIndex = marketPanelSource.indexOf(designContent)
    expect(appIndex).toBeGreaterThan(-1)
    expect(designIndex).toBeGreaterThan(appIndex)
    expect(marketPanelSource.slice(appIndex, designIndex)).toContain("</TabsContent> : null}")
    expect(marketPanelSource.slice(designIndex)).toContain("data-[state=inactive]:hidden")
  })

  it("renders the Bot tab when available in the merged order and never dereferences an absent intro", () => {
    const values = [...marketPanelSource.matchAll(/<TabsTrigger\s+value="([^"]+)"/g)].map((match) => match[1])
    expect(values).toEqual(["skill", "mcp", "plugin", "bot", "design"])
    expect(marketPanelSource).toContain("window.api.bots?.templates && (")
    expect(marketPanelSource).toContain("<OrgSkillMarketTabTrigger />")
    expect(marketPanelSource).toContain("<Layers className=\"size-3 mr-1.5\" />")
    expect(marketPanelSource).toContain("{activeTabIntro.title}")
  })
})
