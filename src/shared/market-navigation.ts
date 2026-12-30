export const MARKET_PANEL_TABS = ["skill", "orgSkill", "mcp", "plugin", "bot", "design"] as const

export type MarketPanelTab = (typeof MARKET_PANEL_TABS)[number]

export const APPLICATION_MARKET_TABS = ["skill", "orgSkill", "mcp", "plugin"] as const

export type ApplicationMarketTab = (typeof APPLICATION_MARKET_TABS)[number]

export function isMarketPanelTab(value: unknown): value is MarketPanelTab {
  return typeof value === "string" && (MARKET_PANEL_TABS as readonly string[]).includes(value)
}

export function isApplicationMarketTab(value: unknown): value is ApplicationMarketTab {
  return (
    typeof value === "string" &&
    (APPLICATION_MARKET_TABS as readonly string[]).includes(value)
  )
}
