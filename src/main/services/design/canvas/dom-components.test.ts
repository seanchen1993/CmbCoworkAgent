import { describe, expect, it } from "vitest"
import { planDomComponents } from "./dom-components"
import { normalizeDomSnapshot } from "./dom-normalize"
import type { DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"

const bounds = { x: 0, y: 0, width: 100, height: 40 }
const label = (text: string): DomSnapshotNode => ({ kind: "text", name: text, text, bounds, style: {} })
const button = (text: string): DomSnapshotNode => ({ kind: "box", tag: "button", name: "button", bounds,
  style: { display: "inline-block" }, children: [label(text)] })
const card = (text: string, fields: Partial<DomSnapshotNode> = {}): DomSnapshotNode => ({
  kind: "box", tag: "article", name: "article", bounds, style: { display: "block" },
  children: [label(text), button("详情")], ...fields
})
const groups = (...children: DomSnapshotNode[]) => planDomComponents(normalizeDomSnapshot({ title: "Test", bounds, children }).children)

describe("DOM component candidates", () => {
  it("finds deterministic semantic peers and chooses the outer repeated component", () => {
    const first = card("甲")
    const second = card("乙", { bounds: { ...bounds, y: 50 }, children: [
      { ...label("乙"), bounds: { ...bounds, y: 50 } },
      { ...button("详情"), bounds: { ...bounds, y: 50 }, children: [{ ...label("详情"), bounds: { ...bounds, y: 50 } }] }
    ] })
    const result = groups(first, second, button("搜索"))
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ name: "卡片", occurrences: [{ name: "卡片 · 甲 详情" }, { name: "卡片 · 乙 详情" }] })
    expect(groups(first, second, button("搜索"))).toEqual(result)
  })

  it("does not combine distinct layouts, controls with sensitive children, or placeholders", () => {
    const masked = card("待登录", { children: [label("待登录"), {
      kind: "box", tag: "input", name: "input", bounds, style: {}, control: { type: "password", sensitive: true }
    }] })
    const placeholder = card("不可用", { children: [{ kind: "box", tag: "img", name: "img", bounds, style: {}, assetMissing: true }] })
    expect(groups(card("甲"), card("乙", { style: { display: "grid" } }), masked, masked, placeholder, placeholder)
      .map(group => group.name)).toEqual(["按钮"])
  })

  it("distinguishes menu, badges and ordinary buttons", () => {
    const nav: DomSnapshotNode = { kind: "box", tag: "nav", name: "nav", bounds, style: {}, children: ["首页", "设置"].map(text => ({
      kind: "box" as const, tag: "a", name: "a", bounds, style: { display: "inline" }, semanticHints: { link: true }, children: [label(text)]
    })) }
    const badges = ["开通", "停用"].map(text => ({ kind: "box" as const, tag: "span", name: "span", bounds, style: { display: "inline" },
      semanticHints: { badge: true }, children: [label(text)] }))
    expect(groups(nav, ...badges, button("甲"), button("乙")).map(group => group.name)).toEqual(["徽标", "按钮", "导航项"])
  })
})
