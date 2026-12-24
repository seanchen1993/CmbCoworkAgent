import type { Tool } from "@open-pencil/core"
import type { ToolFlyoutGroup } from "./canvas-ui-types"

const storageKey = "design-canvas.tool-flyouts.v1"

const defaults: Record<ToolFlyoutGroup, Tool> = {
  layout: "FRAME",
  shapes: "RECTANGLE",
  draw: "PEN"
}

const allowed: Record<ToolFlyoutGroup, readonly Tool[]> = {
  layout: ["FRAME", "SECTION"],
  shapes: ["RECTANGLE", "ELLIPSE", "LINE", "POLYGON", "STAR"],
  draw: ["PEN", "PENCIL"]
}

export function loadToolPreferences(storage?: Pick<Storage, "getItem">): Record<ToolFlyoutGroup, Tool> {
  try {
    const saved = JSON.parse((storage ?? localStorage).getItem(storageKey) ?? "null") as Record<string, unknown> | null
    return {
      layout: allowed.layout.includes(saved?.layout as Tool) ? saved?.layout as Tool : defaults.layout,
      shapes: allowed.shapes.includes(saved?.shapes as Tool) ? saved?.shapes as Tool : defaults.shapes,
      draw: allowed.draw.includes(saved?.draw as Tool) ? saved?.draw as Tool : defaults.draw
    }
  } catch {
    return { ...defaults }
  }
}

export function saveToolPreference(
  group: ToolFlyoutGroup,
  tool: Tool,
  storage?: Pick<Storage, "getItem" | "setItem">
) {
  if (!allowed[group].includes(tool)) return
  try {
    const current = loadToolPreferences(storage)
    ;(storage ?? localStorage).setItem(storageKey, JSON.stringify({ ...current, [group]: tool }))
  } catch {
    // Local storage may be unavailable in a sandboxed renderer.
  }
}

export const toolFlyoutDefaults = defaults
