const storageKey = "design-canvas.sidebars.v1"

export type SidebarState = { layers: boolean; properties: boolean }
export type Sidebar = keyof SidebarState

export function loadSidebarState(storage?: Pick<Storage, "getItem">): SidebarState {
  try {
    const saved = JSON.parse((storage ?? localStorage).getItem(storageKey) ?? "null") as
      { layers?: unknown; properties?: unknown } | null
    return { layers: saved?.layers === true, properties: saved?.properties === true }
  } catch {
    return { layers: false, properties: false }
  }
}

export function saveSidebarState(state: SidebarState, storage?: Pick<Storage, "setItem">) {
  try {
    ;(storage ?? localStorage).setItem(storageKey, JSON.stringify(state))
  } catch {
    // The toolbar still updates when storage is unavailable.
  }
}
