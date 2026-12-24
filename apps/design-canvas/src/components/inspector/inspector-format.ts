import { evaluateNumberExpression } from "@open-pencil/vue/controls/number-expression"
import type { Color } from "@open-pencil/scene-graph/primitives"
import type { TextLength } from "@open-pencil/scene-graph"

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ""
  const rounded = Math.round(value * 100) / 100
  return String(rounded)
}

export function parseInspectorNumber(
  raw: string,
  options: { current: number; min?: number; max?: number }
): number | undefined {
  const result = evaluateNumberExpression(raw.trim(), {
    current: options.current,
    max: options.max
  })
  if (!result.ok || !Number.isFinite(result.value)) return undefined
  return Math.min(options.max ?? Infinity, Math.max(options.min ?? -Infinity, result.value))
}

export function formatOpacity(opacity01: number): string {
  return `${formatNumber(Math.max(0, Math.min(1, opacity01)) * 100)}%`
}

export function parseOpacity(raw: string): number | undefined {
  const source = raw.trim()
  const percent = source.endsWith("%")
  const expression = percent ? source.slice(0, -1) : source
  const result = evaluateNumberExpression(expression, { current: 1, max: percent ? 100 : 100 })
  if (!result.ok || !Number.isFinite(result.value)) return undefined
  const value = percent ? result.value / 100 : result.value > 0 && result.value < 1 && /\./.test(expression) ? result.value : result.value / 100
  return Math.max(0, Math.min(1, value))
}

export function colorToHex(color: Pick<Color, "r" | "g" | "b">): string {
  return `#${[color.r, color.g, color.b]
    .map((channel) => Math.round(Math.max(0, Math.min(1, channel)) * 255).toString(16).padStart(2, "0"))
    .join("")}`
}

export function hexToColor(raw: string, alpha = 1): Color | undefined {
  const value = raw.trim().replace(/^#/, "")
  const expanded = value.length === 3 ? value.split("").map((part) => part + part).join("") : value
  if (!/^[0-9a-f]{6}$/i.test(expanded)) return undefined
  return {
    r: parseInt(expanded.slice(0, 2), 16) / 255,
    g: parseInt(expanded.slice(2, 4), 16) / 255,
    b: parseInt(expanded.slice(4, 6), 16) / 255,
    a: Math.max(0, Math.min(1, alpha))
  }
}

export function formatTextLength(value: TextLength | null | undefined): string {
  if (!value) return "自动"
  return `${formatNumber(value.value)}${value.unit === "PERCENT" ? "%" : "px"}`
}

export function parseTextLength(raw: string, current: TextLength | null): TextLength | null | undefined {
  const source = raw.trim()
  if (!source || source === "自动") return null
  const unit = /%$/.test(source) ? "PERCENT" : "PIXELS"
  const expression = source.replace(/(?:px|%)$/i, "")
  const result = evaluateNumberExpression(expression, { current: current?.value ?? 0 })
  if (!result.ok || !Number.isFinite(result.value) || result.value < 0) return undefined
  return { value: result.value, unit }
}
