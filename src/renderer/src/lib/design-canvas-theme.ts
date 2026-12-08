import {
  CANVAS_THEME_TOKENS,
  canvasRgbHex,
  type CanvasThemeSnapshot
} from "../../../shared/design-canvas-theme"
import type { ThemeDefinition } from "./theme-registry"

function normalizePaletteColor(value: string): string {
  const color = value.trim().toLowerCase()
  if (color === "transparent") return "#00000000"
  if (/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/.test(color)) return color
  const rgba = /^rgb\((\d{1,3}) (\d{1,3}) (\d{1,3}) \/ (0(?:\.\d+)?|1)\)$/.exec(color)
  if (rgba) {
    const channels = rgba.slice(1, 4).map(Number)
    if (channels.every((channel) => channel <= 255)) {
      return canvasRgbHex([...channels, Number(rgba[4]) * 255])
    }
  }
  throw new Error(`Unsupported canvas palette color: ${value}`)
}

export function createCanvasThemeSnapshot({
  colorScheme,
  palette
}: ThemeDefinition): CanvasThemeSnapshot {
  const tokens = Object.fromEntries(
    CANVAS_THEME_TOKENS.map((key) => [key, normalizePaletteColor(palette[key])])
  )
  return { colorScheme, tokens: tokens as CanvasThemeSnapshot["tokens"] }
}
