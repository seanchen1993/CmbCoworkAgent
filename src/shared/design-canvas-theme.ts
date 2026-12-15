export const DESIGN_CANVAS_DEFAULT_BACKGROUND = "#f5f5f5"

export const CANVAS_THEME_TOKENS = [
  "background",
  "backgroundSecondary",
  "backgroundElevated",
  "backgroundInteractive",
  "foreground",
  "mutedForeground",
  "border",
  "borderEmphasis",
  "input",
  "ring",
  "sidebar",
  "sidebarForeground",
  "sidebarHover",
  "sidebarAccent",
  "sidebarAccentForeground",
  "primary",
  "primaryForeground",
  "statusWarning",
  "destructive"
] as const

type CanvasThemeToken = (typeof CANVAS_THEME_TOKENS)[number]

export interface CanvasThemeSnapshot {
  colorScheme: "light" | "dark"
  tokens: Record<CanvasThemeToken, string>
}

export interface CanvasThemeUpdate {
  sequence: number
  theme: CanvasThemeSnapshot
}

export interface CanvasEditorThemeUpdate extends CanvasThemeUpdate {
  editorEpoch: string
}

const canonicalHex = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

export function isCanvasThemeSnapshot(value: unknown): value is CanvasThemeSnapshot {
  if (
    !hasExactKeys(value, ["colorScheme", "tokens"]) ||
    (value.colorScheme !== "light" && value.colorScheme !== "dark") ||
    !hasExactKeys(value.tokens, CANVAS_THEME_TOKENS)
  )
    return false
  const { tokens } = value
  return CANVAS_THEME_TOKENS.every((key) => {
    const color = tokens[key]
    return (
      typeof color === "string" &&
      (color.length === 7 || color.length === 9) &&
      canonicalHex.test(color)
    )
  })
}

export function isCanvasThemeSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function isCanvasEditorThemeUpdate(value: unknown): value is CanvasEditorThemeUpdate {
  return (
    hasExactKeys(value, ["editorEpoch", "sequence", "theme"]) &&
    typeof value.editorEpoch === "string" &&
    isCanvasThemeSequence(value.sequence) &&
    isCanvasThemeSnapshot(value.theme)
  )
}

type RGB = [number, number, number]

const rgb = (hex: string): RGB => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16)
]

export function canvasRgbHex(channels: readonly number[]): string {
  return "#" + channels.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")
}

function mix(from: RGB, to: RGB, amount: number): string {
  return canvasRgbHex(from.map((channel, i) => channel + (to[i] - channel) * amount))
}

export function compositeCanvasColor(color: string, background: string): string {
  return color.length === 7
    ? color
    : mix(rgb(background), rgb(color), parseInt(color.slice(7), 16) / 255)
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function canvasContrast(color: string, background: string): number {
  const a = luminance(compositeCanvasColor(color, background))
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

export function readableCanvasColor(color: string, background: string, ratio = 4.5): string {
  const opaque = compositeCanvasColor(color, background)
  if (canvasContrast(opaque, background) >= ratio) return opaque
  const target =
    canvasContrast("#000000", background) >= canvasContrast("#ffffff", background)
      ? "#000000"
      : "#ffffff"
  const start = rgb(opaque)
  const end = rgb(target)
  for (let i = 1; i < 16; i++) {
    const candidate = mix(start, end, i / 16)
    if (canvasContrast(candidate, background) >= ratio) return candidate
  }
  return target
}

/** Canvas and outer design controls share these surface and contrast decisions. */
export function canvasThemeProperties({ colorScheme, tokens }: CanvasThemeSnapshot) {
  const background = compositeCanvasColor(
    tokens.background,
    colorScheme === "dark" ? "#000000" : "#ffffff"
  )
  const toolbar = compositeCanvasColor(tokens.backgroundSecondary, background)
  const panel = compositeCanvasColor(tokens.sidebar, background)
  const elevated = compositeCanvasColor(tokens.backgroundElevated, background)
  const hover = compositeCanvasColor(tokens.backgroundInteractive, elevated)
  const active = compositeCanvasColor(tokens.sidebarAccent, panel)
  const layerHover = compositeCanvasColor(tokens.sidebarHover, panel)
  const primary = compositeCanvasColor(tokens.primary, elevated)
  return {
    "--design-ui-background": background,
    "--design-canvas-surface": DESIGN_CANVAS_DEFAULT_BACKGROUND,
    "--design-canvas-ring": readableCanvasColor(tokens.ring, DESIGN_CANVAS_DEFAULT_BACKGROUND, 3),
    "--design-ui-toolbar": toolbar,
    "--design-ui-toolbar-text": readableCanvasColor(tokens.foreground, toolbar),
    "--design-ui-panel": panel,
    "--design-ui-panel-text": readableCanvasColor(tokens.sidebarForeground, panel),
    "--design-ui-panel-muted": readableCanvasColor(tokens.mutedForeground, panel),
    "--design-ui-elevated": elevated,
    "--design-ui-text": readableCanvasColor(tokens.foreground, elevated),
    "--design-ui-muted": readableCanvasColor(tokens.mutedForeground, elevated),
    "--design-ui-divider": compositeCanvasColor(tokens.border, toolbar),
    "--design-ui-border": readableCanvasColor(tokens.borderEmphasis, elevated, 3),
    "--design-ui-input-border": readableCanvasColor(tokens.input, elevated, 3),
    "--design-ui-ring": readableCanvasColor(tokens.ring, toolbar, 3),
    "--design-ui-panel-ring": readableCanvasColor(tokens.ring, panel, 3),
    "--design-ui-elevated-ring": readableCanvasColor(tokens.ring, elevated, 3),
    "--design-ui-hover": hover,
    "--design-ui-hover-text": readableCanvasColor(tokens.foreground, hover),
    "--design-ui-layer-hover": layerHover,
    "--design-ui-layer-hover-text": readableCanvasColor(tokens.sidebarForeground, layerHover),
    "--design-ui-active": active,
    "--design-ui-active-text": readableCanvasColor(tokens.sidebarAccentForeground, active),
    "--design-ui-active-border": readableCanvasColor(tokens.ring, active, 3),
    "--design-ui-primary": primary,
    "--design-ui-primary-text": readableCanvasColor(tokens.primaryForeground, primary),
    "--design-ui-warning": readableCanvasColor(tokens.statusWarning, toolbar),
    "--design-ui-warning-border": readableCanvasColor(tokens.statusWarning, elevated, 3),
    "--design-ui-error": readableCanvasColor(tokens.destructive, elevated)
  }
}
