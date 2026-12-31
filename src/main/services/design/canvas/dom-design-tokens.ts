import type { DomCssCustomProperty } from "../../../../shared/design-canvas-dom-snapshot"
import { cssColor } from "../../../../shared/design-css-gradient"

type Color = { r: number; g: number; b: number; a: number }
type Kind = "color" | "font-size" | "spacing" | "radius"

export interface DomTokenReading {
  nodeId: string
  field: string
  kind: Kind
  value: Color | number
  origin?: string
}
export interface DomDesignToken {
  name: string
  kind: Kind
  value: Color | number
  cssName?: string
  bindings: Array<{ nodeId: string; field: string }>
}

const limit = 128
const names: Record<Kind, string> = { color: "颜色", "font-size": "字号", spacing: "间距", radius: "圆角" }
const sensitive = /secret|password|passwd|credential|session|auth|api.?key|access.?token|bearer|cookie|private.?key|license.?key|passphrase/i

function tokenKind(name: string): Kind | undefined {
  if (!/^--[a-zA-Z][a-zA-Z\d_-]{0,63}$/.test(name) || sensitive.test(name)) return
  const words = name.toLowerCase().replace(/_/g, "-")
  if (/(?:^|-)font-size(?:-|$)/.test(words)) return "font-size"
  if (/(?:^|-)(radius|radii|corner|rounded)(?:-|$)/.test(words)) return "radius"
  if (/(?:^|-)(space|spacing|gap|padding|margin|gutter)(?:-|$)/.test(words)) return "spacing"
  if (/(?:^|-)(color|colour|bg|fg|background|foreground|accent|border|surface|palette|brand|primary|secondary|danger|success|warning|info|text)(?:-|$)/.test(words)) return "color"
  return undefined
}

function valueKey(kind: Kind, value: Color | number) {
  if (typeof value === "number") return `${kind}:${value}`
  return `color:${[value.r, value.g, value.b, value.a].join(",")}`
}

function trusted(property: DomCssCustomProperty, parseColor: (value: string) => Color | undefined): DomDesignToken | undefined {
  const kind = tokenKind(property.name)
  const raw = property.value.trim()
  if (!kind || !raw || raw.length > 96) return
  let value: Color | number | undefined
  if (kind === "color") {
    if (/^(inherit|initial|unset|revert|currentcolor)$/i.test(raw) ||
      !/^(?:#[\da-f]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([a-z\d.%+\-\s/,]+\)|[a-z]{3,20})$/i.test(raw)) return
    value = parseColor(raw)
  } else if (/^(?:0|(?:\d*\.)?\d+px)$/i.test(raw)) {
    value = Number.parseFloat(raw)
    if (value > 4096 || (kind === "font-size" && value < 1)) return
  }
  if (value === undefined) return
  return { name: property.name.slice(2), kind, value, cssName: property.name, bindings: [] }
}

function inferredName(kind: Kind, value: Color | number) {
  const display = typeof value === "number" ? `${Number(value.toFixed(6))} px` : `#${[value.r, value.g, value.b, ...(value.a < 1 ? [value.a] : [])]
    .map(channel => Math.round(channel * 255).toString(16).padStart(2, "0")).join("")}`
  return `${names[kind]}/${display}`
}

export function planDomDesignTokens(properties: DomCssCustomProperty[], readings: DomTokenReading[],
  parseColor: (value: string) => Color | undefined = cssColor): DomDesignToken[] {
  const tokens: DomDesignToken[] = []
  const byName = new Map<string, DomDesignToken>()
  const byValue = new Map<string, DomDesignToken[]>()
  for (const property of properties.slice(0, limit)) {
    if (byName.has(property.name)) continue
    const token = trusted(property, parseColor)
    if (!token) continue
    const key = valueKey(token.kind, token.value)
    const peers = byValue.get(key) ?? []
    peers.push(token)
    byValue.set(key, peers)
    byName.set(property.name, token)
    tokens.push(token)
  }

  const inferred = new Map<string, { readings: DomTokenReading[]; nodes: Set<string> }>()
  for (const reading of readings) {
    const key = valueKey(reading.kind, reading.value)
    const explicit = reading.origin ? byName.get(reading.origin) : undefined
    const peers = byValue.get(key)
    // A variable mentioned by the CSS is only safe to bind when its resolved root value matches this layer.
    const match = reading.origin !== undefined ? explicit && valueKey(explicit.kind, explicit.value) === key ? explicit : undefined
      : peers?.length === 1 ? peers[0] : undefined
    const binding = { nodeId: reading.nodeId, field: reading.field }
    if (match) match.bindings.push(binding)
    if (reading.origin || peers || (typeof reading.value === "number" ? reading.value <= 0 : reading.value.a === 0)) continue
    const group = inferred.get(key) ?? { readings: [], nodes: new Set<string>() }
    group.readings.push(reading)
    group.nodes.add(reading.nodeId)
    inferred.set(key, group)
  }
  const usedNames = new Set(tokens.map(token => token.name))
  for (const group of [...inferred.values()].sort((a, b) => b.nodes.size - a.nodes.size)) {
    if (tokens.length >= limit || group.nodes.size < 3) break
    const { kind, value } = group.readings[0]
    const base = inferredName(kind, value)
    let name = base
    for (let suffix = 2; usedNames.has(name); suffix++) name = `${base} ${suffix}`
    usedNames.add(name)
    tokens.push({ kind, value, name, bindings: group.readings.map(({ nodeId, field }) => ({ nodeId, field })) })
  }
  return tokens
}
