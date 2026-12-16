import { describe, expect, it } from "vitest"
import { planDomDesignTokens, type DomTokenReading } from "./dom-design-tokens"

const color = { r: 1, g: 0, b: 0.4, a: 1 }

describe("DOM design tokens", () => {
  it("keeps same-valued CSS names distinct and uses only verifiable source bindings", () => {
    const reading = (nodeId: string, origin?: string): DomTokenReading => ({ nodeId, field: "fills/0/color", kind: "color", value: color, origin })
    const result = planDomDesignTokens([
      { name: "--color-sale", value: "#ff0066" }, { name: "--color-alert", value: "#ff0066" },
      { name: "--font-size-body", value: "14px" }, { name: "--space-small", value: "8px" }
    ], [reading("sale", "--color-sale"), reading("alert", "--color-alert"), reading("ambiguous"), reading("literal", ""),
      { nodeId: "mismatch", field: "fontSize", kind: "font-size", value: 15, origin: "--font-size-body" },
      { nodeId: "layout", field: "paddingLeft", kind: "spacing", value: 8 }])
    expect(result).toMatchObject([
      { cssName: "--color-sale", bindings: [{ nodeId: "sale" }] }, { cssName: "--color-alert", bindings: [{ nodeId: "alert" }] },
      { cssName: "--font-size-body", bindings: [] }, { cssName: "--space-small", bindings: [{ nodeId: "layout" }] }
    ])
  })

  it("ignores sensitive names, URLs, unbounded scalars and arbitrary custom values", () => {
    expect(planDomDesignTokens([
      { name: "--color-secret", value: "#ff0066" }, { name: "--color-image", value: "url(https://example.com/a)" },
      { name: "--text-password", value: "red" }, { name: "--space-huge", value: "50000px" },
      { name: "--color-copy", value: "arbitrary text" }, { name: "--content", value: "#ff0066" },
      { name: "--color-inherit", value: "inherit" }
    ], [])).toEqual([])
  })

  it("requires three different layers to infer a typed token and keeps its order stable", () => {
    const reading = (nodeId: string, field: string, kind: "spacing" | "font-size"): DomTokenReading =>
      ({ nodeId, field, kind, value: 12 })
    const readings = [reading("a", "fontSize", "font-size"), reading("b", "fontSize", "font-size"), reading("c", "fontSize", "font-size"),
      reading("a", "paddingLeft", "spacing"), reading("a", "paddingRight", "spacing"), reading("b", "itemSpacing", "spacing")]
    expect(planDomDesignTokens([], readings)).toMatchObject([{ name: "字号/12 px", kind: "font-size", bindings: [
      { nodeId: "a" }, { nodeId: "b" }, { nodeId: "c" }
    ] }])
    expect(planDomDesignTokens([], [...readings, reading("c", "itemSpacing", "spacing")]).map(token => token.kind))
      .toEqual(["font-size", "spacing"])
  })
})
