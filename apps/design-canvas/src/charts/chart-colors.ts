import type { Color } from "@open-pencil/scene-graph/primitives"

export const CHART_CARD_FILL = "#ffffff"
export const CHART_CARD_BORDER = "#d9e2f0"
export const CHART_GRID = "#dce4ef"
export const CHART_TEXT = "#172033"
export const CHART_MUTED = "#667085"

export function hexToColor(hex: string, alpha = 1): Color {
  return {
    r: parseInt(hex.slice(1, 3), 16) / 255,
    g: parseInt(hex.slice(3, 5), 16) / 255,
    b: parseInt(hex.slice(5, 7), 16) / 255,
    a: alpha
  }
}

export function solidPaint(hex: string, opacity = 1) {
  return { type: "SOLID" as const, color: hexToColor(hex), opacity, visible: true }
}

export function strokePaint(hex: string, weight = 1, opacity = 1) {
  return { ...solidPaint(hex, opacity), weight, align: "INSIDE" as const }
}
