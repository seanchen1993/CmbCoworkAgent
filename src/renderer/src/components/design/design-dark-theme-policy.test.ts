import { readdirSync, readFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { THEME_DEFINITIONS } from "@/lib/theme-registry"

const RENDERER_ROOT = join(process.cwd(), "src/renderer/src")
const DESIGN_ROOT = join(RENDERER_ROOT, "components/design")
const LIGHT_SURFACE = /^bg-(?:stone|orange|amber|slate|gray|zinc|neutral)-(?:50|100|200)(?:\/.+)?$/
const DARK_INK =
  /^text-(?:stone-(?:500|600|700|800|900)|amber-(?:700|800|900)|emerald-(?:600|700|800|900))(?:\/.+)?$/
const SEMANTIC_SURFACE =
  /^bg-(?:(?:foreground|primary|background|accent|secondary|muted|button|card|popover|status|destructive)(?:$|[-/])|\[var\(--(?:foreground|primary|background|button|status)[\w-]*\)\])/

function collectSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) return collectSourceFiles(fullPath)
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".test.ts") ? [fullPath] : []
  })
}

const sources = [
  ...collectSourceFiles(DESIGN_ROOT),
  ...[
    "components/browser/BrowserDeviceToolbar.tsx",
    "components/chat/ConversationSettingsPopover.tsx",
    "components/chat/SystemPromptPreviewButton.tsx",
    "components/browser/BrowserPanel.tsx",
    "components/requirement/BatchPrototypeDesignDialog.tsx",
    "components/requirement/ProductModeNavigation.tsx",
    "components/ui/html-thumbnail-preview.tsx",
    "lib/design-direct-edit-runtime.ts"
  ].map((path) => join(RENDERER_ROOT, path))
]
  .sort()
  .map((file) =>
    ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  )

function unpairedUtilities(classes: string[], restricted: RegExp, darkUtility: string): string[] {
  return classes.filter((className) => {
    const parts = className.split(":")
    const utility = parts.pop()!
    if (parts.includes("dark") || !restricted.test(utility)) return false

    return !classes.some((item) => {
      const override = item.split(":")
      const overrideUtility = override.pop()!
      return (
        override.includes("dark") &&
        overrideUtility.startsWith(darkUtility) &&
        override.filter((variant) => variant !== "dark").join(":") === parts.join(":")
      )
    })
  })
}

function classList(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].join(" ")
  }
  return undefined
}

function classListsAt(node: ts.Node): string | undefined {
  const isClassMerge = (expression: ts.Node | undefined): expression is ts.CallExpression =>
    !!expression &&
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    ["cn", "clsx"].includes(expression.expression.text)
  if (isClassMerge(node)) {
    return node.arguments.map(classList).filter(Boolean).join(" ")
  }
  if (isClassMerge(node.parent)) return undefined
  return classList(node)
}

function findViolations(
  check: (node: ts.Node, source: ts.SourceFile) => string[],
  files = sources
) {
  return files.flatMap((source) => {
    const violations: Array<{ file: string; lineNumber: number; token: string }> = []
    const visit = (node: ts.Node) => {
      for (const token of check(node, source)) {
        violations.push({
          file: relative(RENDERER_ROOT, source.fileName),
          lineNumber: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          token
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return violations
  })
}

function channels(value: string): number[] {
  if (!/^#[\da-f]{6}$/i.test(value))
    throw new Error("Expected an opaque sRGB theme color: " + value)
  return [1, 3, 5].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255)
}

// Sidebar hover and accent tokens can be translucent hex or CSS rgb() colors.
function composite(value: string, base: number[], opacity = 1): number[] {
  const rgb = value.match(/^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/)
  const ink = rgb ? rgb.slice(1, 4).map((v) => Number(v) / 255) : channels(value.slice(0, 7))
  const alpha = rgb ? Number(rgb[4]) : value.length === 9 ? parseInt(value.slice(7), 16) / 255 : 1
  return ink.map((channel, i) => base[i] + (channel - base[i]) * alpha * opacity)
}

function luminance([red, green, blue]: number[]): number {
  const linear = (value: number) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
}

function contrast(first: number[], second: number[]): number {
  const a = luminance(first)
  const b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

describe("design mode dark-theme visibility policy", () => {
  it("keeps design header controls on the shared semantic styles", () => {
    const view = readFileSync(join(DESIGN_ROOT, "DesignView.tsx"), "utf8")
    const css = readFileSync(join(DESIGN_ROOT, "design-chrome.css"), "utf8")
    expect(view).not.toContain("S.shareBtn")
    expect(css).toContain("var(--design-ui-primary-text")
    expect(css).toContain(".design-chrome-control:focus-visible")
    expect(css).toContain(".design-chrome-control:disabled")
    expect(css).not.toMatch(/#(?:[\da-f]{3,8})\b|\brgba?\(/i)
  })

  it("forbids fixed light canvases, black ink and hardcoded rgba backgrounds in Design Mode controls", () => {
    const violations = sources.flatMap((source) =>
      source.text.split("\n").flatMap((line, index) =>
        [
          ...line.matchAll(
            /\bbg-white\b|\btext-black\b|\bhover:bg-black\/\d+\b|background(?:Color)?:\s*["'](?:white|#fff(?:fff)?|rgba?\([^"']+\))["']/gi
          )
        ].map((match) => ({
          file: relative(RENDERER_ROOT, source.fileName),
          lineNumber: index + 1,
          token: match[0]
        }))
      )
    )
    expect(violations).toEqual([])
  })

  it("requires dark overrides on the same class list and interaction state", () => {
    expect(
      unpairedUtilities(["hover:bg-amber-50", "dark:bg-amber-900"], LIGHT_SURFACE, "bg-")
    ).toEqual(["hover:bg-amber-50"])
    expect(
      unpairedUtilities(["hover:bg-amber-50", "dark:hover:bg-amber-900"], LIGHT_SURFACE, "bg-")
    ).toEqual([])

    const violations = findViolations((node) => {
      const list = classListsAt(node)
      if (!list) return []
      const classes = list.split(/\s+/)
      return [
        ...unpairedUtilities(classes, LIGHT_SURFACE, "bg-"),
        ...unpairedUtilities(classes, DARK_INK, "text-")
      ]
    })

    expect(violations).toEqual([])
  })

  it("rejects white glyphs on semantic surfaces", () => {
    const violations = findViolations((node, source) => {
      const list = classListsAt(node)
      if (list) {
        const utilities = list.split(/\s+/).map((token) => token.split(":").at(-1)!)
        return utilities.some((utility) => /^text-white(?:\/.+)?$/.test(utility)) &&
          utilities.some((utility) => SEMANTIC_SURFACE.test(utility))
          ? [list]
          : []
      }
      if (!ts.isObjectLiteralExpression(node)) return []
      const hasProperty = (name: RegExp, value: RegExp) =>
        node.properties.some(
          (property) =>
            ts.isPropertyAssignment(property) &&
            name.test(property.name.getText(source)) &&
            value.test(property.initializer.getText(source))
        )
      return hasProperty(/^(?:color|fill)$/, /["'](?:white|#fff(?:fff)?)["']/i) &&
        hasProperty(
          /^background(?:Color)?$/,
          /var\(--(?:foreground|primary|button|status-[a-z-]+)\)/
        )
        ? [node.getText(source)]
        : []
    })

    expect(violations).toEqual([])
  })

  it("keeps status foreground tokens out of Design Mode text", () => {
    const files = sources.filter((source) => source.fileName.startsWith(DESIGN_ROOT + sep))
    const statusTextClass =
      /\btext-(?:status-[\w-]+-foreground\b|\[(?:color:)?var\(--status-[\w-]+-foreground\)\])/
    const statusForeground = /var\(\s*--status-[\w-]+-foreground\b/
    const inkProperty = /^(?:color|fill|text|WebkitTextFillColor)$/

    const violations = findViolations((node, source) => {
      const classes = classListsAt(node)
      if (classes && statusTextClass.test(classes)) return [classes]

      if (ts.isPropertyAssignment(node) || ts.isJsxAttribute(node)) {
        const name = ts.isStringLiteralLike(node.name) ? node.name.text : node.name.getText(source)
        const value = node.initializer?.getText(source)
        if (inkProperty.test(name) && value && statusForeground.test(value)) return [value]
      }
      return []
    }, files)

    expect(violations).toEqual([])
  })

  it("keeps the injected textarea's ink and caret paired with the editing surface", () => {
    const runtime = readFileSync(join(RENDERER_ROOT, "lib/design-direct-edit-runtime.ts"), "utf8")
    expect(runtime).toMatch(
      /textarea\{[^}]*background:Canvas;color:CanvasText;caret-color:CanvasText/
    )
    expect(runtime).not.toContain("color:${cs.color}")
  })

  it.each(
    THEME_DEFINITIONS.filter(({ id }) => ["codex-dark", "nord-dark", "ayu-dark"].includes(id))
  )("keeps design sidebar labels, metadata and counts legible in $id", ({ palette }) => {
    const base = channels(palette.sidebar)
    const hover = composite(palette.sidebarHover, base)
    const selected = composite(palette.sidebarAccent, base)
    for (const surface of [base, hover, selected]) {
      const ink = channels(
        surface === selected ? palette.sidebarAccentForeground : palette.sidebarForeground
      )
      const secondary = composite(palette.sidebarForeground, surface, 0.8)
      expect(contrast(ink, surface), "title and status").toBeGreaterThanOrEqual(4.5)
      expect(contrast(secondary, surface), "time, requirement and icons").toBeGreaterThanOrEqual(
        4.5
      )
      expect(contrast(ink, composite(palette.muted, surface)), "count").toBeGreaterThanOrEqual(4.5)
    }
    const search = channels(palette.background)
    expect(
      contrast(composite(palette.mutedForeground, search), search),
      "placeholder"
    ).toBeGreaterThanOrEqual(4.5)
    const menu = channels(palette.popover)
    expect(
      contrast(channels(palette.popoverForeground), composite(palette.destructive, menu, 0.1)),
      "focused delete action"
    ).toBeGreaterThanOrEqual(4.5)
  })

  it.each(THEME_DEFINITIONS)("keeps Design Mode control pairs legible in $id", ({ palette }) => {
    const ink = channels(palette.foreground)
    const background = channels(palette.background)
    const elevated = channels(palette.backgroundElevated)
    const interactive = channels(palette.backgroundInteractive)
    const secondary = channels(palette.backgroundSecondary)

    expect(
      contrast(ink, background),
      "inverse actions and neutral status text"
    ).toBeGreaterThanOrEqual(4.5)
    expect(contrast(ink, elevated), "drawing region text").toBeGreaterThanOrEqual(4.5)
    expect(
      contrast(ink, interactive),
      "readable disabled device dimensions"
    ).toBeGreaterThanOrEqual(4.5)
    expect(contrast(ink, secondary), "status labels on secondary surfaces").toBeGreaterThanOrEqual(
      4.5
    )

    expect(contrast(background, ink), "checked switch thumb").toBeGreaterThanOrEqual(3)
    expect(contrast(ink, interactive), "unchecked thumb and progress fill").toBeGreaterThanOrEqual(
      3
    )
    const deviceBorder = ink.map((channel, index) => channel * 0.9 + background[index] * 0.1)
    expect(contrast(deviceBorder, background), "device input boundary").toBeGreaterThanOrEqual(3)
  })
})
