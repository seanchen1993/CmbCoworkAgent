import { describe, expect, it } from "vitest"
import { createCanvasThemeSnapshot } from "../renderer/src/lib/design-canvas-theme"
import { getThemeDefinition, THEME_DEFINITIONS } from "../renderer/src/lib/theme-registry"
import {
  canvasContrast,
  canvasThemeProperties,
  compositeCanvasColor,
  DESIGN_CANVAS_DEFAULT_BACKGROUND,
  isCanvasEditorThemeUpdate,
  isCanvasThemeSequence,
  isCanvasThemeSnapshot
} from "./design-canvas-theme"

describe("interactive canvas theme", () => {
  it("accepts only the expected snapshot, colors, and sequence", () => {
    const theme = createCanvasThemeSnapshot(getThemeDefinition("ayu-dark"))
    expect(isCanvasThemeSnapshot(theme)).toBe(true)
    expect(isCanvasThemeSnapshot({ ...theme, css: "" })).toBe(false)
    expect(isCanvasThemeSnapshot({ ...theme, colorScheme: "system" })).toBe(false)
    expect(isCanvasThemeSnapshot({ ...theme, tokens: { ...theme.tokens, extra: "#aaabbb" } })).toBe(
      false
    )
    expect(isCanvasThemeSnapshot({ ...theme, tokens: {} })).toBe(false)
    for (const color of [
      "#aabbcc\n",
      "rgba(0,0,0,1)",
      "#abc",
      "url(https://example.test)",
      "red; color: blue",
      {}
    ]) {
      expect(
        isCanvasThemeSnapshot({ ...theme, tokens: { ...theme.tokens, background: color } })
      ).toBe(false)
    }
    for (const sequence of [-1, 1.2, Infinity, NaN, 2 ** 53, "2"])
      expect(isCanvasThemeSequence(sequence)).toBe(false)
    expect(
      isCanvasEditorThemeUpdate({ editorEpoch: "test", sequence: 0, theme })
    ).toBe(true)
    expect(
      isCanvasEditorThemeUpdate({ editorEpoch: "test", sequence: 0, theme, blankDocument: true })
    ).toBe(false)
  })

  it("normalizes translucent registry colors before composing them", () => {
    const theme = createCanvasThemeSnapshot(getThemeDefinition("cmbdevclaw-white"))
    expect(theme.tokens.sidebarHover).toBe("#2925240d")
    expect(compositeCanvasColor("#00000080", "#ffffff")).toBe("#7f7f7f")
  })

  it.each(THEME_DEFINITIONS.map((definition) => [definition.id, definition] as const))(
    "%s preserves readable text and controls after compositing",
    (_id, definition) => {
      const theme = createCanvasThemeSnapshot(definition)
      expect(isCanvasThemeSnapshot(theme)).toBe(true)
      const properties = canvasThemeProperties(theme)
      expect(properties["--design-canvas-surface"]).toBe(DESIGN_CANVAS_DEFAULT_BACKGROUND)
      type Variable = keyof typeof properties
      const verify = (pairs: Array<[Variable, Variable]>, threshold: number) => {
        for (const [ink, surface] of pairs)
          expect(
            canvasContrast(properties[ink], properties[surface]),
            `${ink} on ${surface}`
          ).toBeGreaterThanOrEqual(threshold)
      }
      verify(
        [
          ["--design-ui-toolbar-text", "--design-ui-toolbar"],
          ["--design-ui-panel-text", "--design-ui-panel"],
          ["--design-ui-panel-muted", "--design-ui-panel"],
          ["--design-ui-text", "--design-ui-elevated"],
          ["--design-ui-muted", "--design-ui-elevated"],
          ["--design-ui-primary-text", "--design-ui-primary"],
          ["--design-ui-active-text", "--design-ui-active"],
          ["--design-ui-hover-text", "--design-ui-hover"],
          ["--design-ui-layer-hover-text", "--design-ui-layer-hover"],
          ["--design-ui-warning", "--design-ui-toolbar"],
          ["--design-ui-error", "--design-ui-elevated"]
        ],
        4.5
      )
      verify(
        [
          ["--design-canvas-ring", "--design-canvas-surface"],
          ["--design-ui-ring", "--design-ui-toolbar"],
          ["--design-ui-panel-ring", "--design-ui-panel"],
          ["--design-ui-elevated-ring", "--design-ui-elevated"],
          ["--design-ui-input-border", "--design-ui-elevated"],
          ["--design-ui-border", "--design-ui-elevated"],
          ["--design-ui-active-border", "--design-ui-active"]
        ],
        3
      )
    }
  )
})
