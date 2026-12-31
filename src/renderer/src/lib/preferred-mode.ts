const STORAGE_KEY = "preferred-mode"

type PreferredMode = "thread" | "harness" | "product" | "design"

export function readPreferredMode(): PreferredMode | null {
  try {
    const mode = localStorage.getItem(STORAGE_KEY)
    if (mode === "thread" || mode === "harness" || mode === "product" || mode === "design") return mode
  } catch {
    // Storage may be unavailable; keep the default conversation mode.
  }
  return null
}

export function savePreferredMode(mode: PreferredMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode)
  } catch {
    // Switching modes should still work when storage is unavailable.
  }
}
