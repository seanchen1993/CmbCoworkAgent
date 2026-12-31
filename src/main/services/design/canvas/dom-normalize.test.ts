import { describe, expect, it } from "vitest"
import { DOM_SNAPSHOT_LIMITS, type DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"
import { normalizeDomSnapshot } from "./dom-normalize"

const bounds = { x: 10, y: 20, width: 100, height: 40 }
const box = (tag: string, fields: Partial<DomSnapshotNode> = {}): DomSnapshotNode =>
  ({ tag, kind: "box", name: tag, bounds, style: { display: "block" }, ...fields })
const text = (value: string, fields: Partial<DomSnapshotNode> = {}): DomSnapshotNode =>
  ({ kind: "text", name: value, text: value, bounds, style: {}, ...fields })
const normalize = (...children: DomSnapshotNode[]) => normalizeDomSnapshot({ schemaVersion: 1,
  viewport: { width: 100, height: 40 }, title: "Page", bounds, children })
const boundaryStyles: Record<string, string>[] = [
  { overflowX: "hidden" }, { boxShadow: "rgb(0, 0, 0) 0px 0px 2px" }, { opacity: ".8" },
  { position: "relative" }, { display: "flex" }, { display: "grid" }, { transform: "matrix(1,0,0,1,2,0)" },
  { filter: "blur(2px)" }, { backgroundImage: "linear-gradient(red,blue)" }, { borderLeftWidth: "1px" }
]

describe("DOM normalization", () => {
  it("promotes transparent wrappers in order without changing document coordinates", () => {
    const first = box("img", { asset: "image", sourceId: "first", bounds: { ...bounds, x: 27, y: 31 } })
    const second = box("svg", { kind: "svg", sourceId: "second", bounds: { ...bounds, x: 54, y: 35 } })
    const result = normalize(box("main", { children: [box("div", { children: [first, box("div", {
      style: { backgroundColor: "rgba(0,0,0,0)" }, children: [second]
    })] })] }))
    expect(result.collapsedWrappers).toBe(2)
    expect(result.children).toMatchObject([{ name: "主要内容", children: [
      { kind: "image", sourceIds: ["first"], bounds: first.bounds },
      { kind: "vector", sourceIds: ["second"], bounds: second.bounds }
    ] }])
  })

  it.each(boundaryStyles)("preserves wrapper with a boundary %j", style => {
    const child = box("div", { style: { position: "absolute" }, children: [text("label")] })
    expect(normalize(box("div", { style, children: [child] }))).toMatchObject({ collapsedWrappers: 0,
      children: [{ kind: "frame", children: [{ kind: "frame" }] }] })
  })

  it("keeps flex items and keeps blocks apart when flattening their wrappers", () => {
    const blocks = ["first", "second"].map(value => box("div", { children: [text(value)] }))
    expect(normalize(box("div", { style: { display: "flex" }, children: blocks })))
      .toMatchObject({ collapsedWrappers: 0, children: [{ layoutCandidate: "flex", children: [
        { kind: "frame", children: [{ text: "first" }] }, { kind: "frame", children: [{ text: "second" }] }
      ] }] })
    expect(normalize(...blocks).children).toMatchObject([{ text: "first" }, { text: "second" }])
  })

  it("names controls, navigation and assets by their purpose", () => {
    expect(normalize(
      box("nav"), box("header"), box("button", { children: [text("提交")] }),
      box("a", { semanticHints: { link: true }, children: [text("查看详情")] }),
      box("article", { children: [box("h2", { children: [text("最近订单")] })] }),
      box("img", { semanticHints: { alt: "商品图" }, asset: "image" }), box("li"),
      box("input", { semanticHints: { label: "用户名", placeholder: "请输入" } })
    ).children.map(node => node.name)).toEqual([
      "主导航", "页头", "按钮 · 提交", "链接 · 查看详情", "卡片 · 最近订单", "图片 · 商品图", "列表项", "表单项 · 用户名"
    ])
  })

  it("keeps a wide pill rectangular and recognizes a circular shape", () => {
    const style = { backgroundColor: "red", borderTopLeftRadius: "9999px", borderTopRightRadius: "9999px",
      borderBottomLeftRadius: "9999px", borderBottomRightRadius: "9999px" }
    expect(normalize(box("div", { style }), box("div", { style, bounds: { ...bounds, width: 40 } })).children)
      .toMatchObject([{ shape: "RECTANGLE" }, { shape: "ELLIPSE" }])
  })

  it("merges nested inline text, spaces, line breaks and UTF-16 style ranges", () => {
    const normal = { fontWeight: "400", whiteSpace: "normal" }
    const strong = { ...normal, fontWeight: "700", color: "red" }
    const result = normalize(box("div", { children: [box("p", { children: [
      text("你好  ", { style: normal, sourceId: "first" }),
      box("strong", { style: { display: "inline" }, children: [text("🌍世界", { style: strong, sourceId: "bold" })] }),
      text("\n", { lineBreak: true, style: normal, sourceId: "break" }),
      text(" 下一行\u00a0", { style: normal, sourceId: "last" })
    ] })] }))
    expect(result.children).toMatchObject([{ name: "段落", children: [{
      kind: "text", text: "你好 🌍世界\n下一行\u00a0", sourceIds: ["first", "bold", "break", "last"],
      styleRuns: [{ start: 3, length: 4, style: { fontWeight: "700", color: "red" } }]
    }] }])
  })

  it("separates text around painted inline boxes and icons", () => {
    const icon = box("svg", { kind: "svg" })
    const chip = box("span", { style: { display: "inline", backgroundColor: "red" }, children: [text("chip")] })
    const result = normalize(box("p", { children: [text("first"), chip, text("middle"), icon, text("last")] }))
    expect(result.children).toMatchObject([{ children: [
      { text: "first" }, { kind: "frame", children: [{ text: "chip" }] }, { text: "middle" },
      { kind: "vector" }, { text: "last" }
    ] }])
  })

  it("merges across transparent inline wrappers on each side of an icon", () => {
    const icon = box("svg", { kind: "svg", style: { display: "inline" } })
    const wrapper = box("span", { style: { display: "inline" }, children: [text("before"), icon, text("after ")] })
    expect(normalize(box("p", { children: [text("start "), wrapper, text("end")] })).children)
      .toMatchObject([{ children: [{ text: "start before" }, { kind: "vector" }, { text: "after end" }] }])
  })

  it("keeps table header and merged cell geometry with one collapsed border per edge", () => {
    const border = { borderRightWidth: "1px", borderRightColor: "red", borderRightStyle: "solid" }
    const wide = { ...bounds, width: 60, height: 20 }
    const adjacent = { ...wide, x: wide.x + wide.width, width: 40 }
    const result = normalize(box("table", { style: { borderCollapse: "collapse" }, children: [box("thead", { children: [
      box("tr", { children: [box("th", { bounds: wide, style: border, tableCell: { columnSpan: 2, rowSpan: 2 }, children: [text("订单")] }),
        box("th", { bounds: adjacent, style: { borderLeftWidth: "2px", borderLeftStyle: "solid", borderLeftColor: "blue" } })] })
    ] })] }))
    expect(result.children).toMatchObject([{ name: "表格", children: [{ name: "表头", children: [{ name: "表格行", children: [
      { name: "表头单元格", bounds: wide, source: { style: { borderRightWidth: "0px" }, tableCell: { columnSpan: 2, rowSpan: 2 } },
        children: [{ text: "订单" }] }, { bounds: adjacent }
    ] }] }, { name: "表格边线", bounds: { x: 69, y: 20, width: 2, height: 20 }, source: { style: { backgroundColor: "blue" } } }] }])
  })

  it("materializes visible controls and pseudo content without emitting sensitive values", () => {
    const result = normalize(box("form", { children: [
      box("input", { control: { type: "text", value: "订单 1", contentBounds: bounds }, semanticHints: { label: "订单" } }),
      box("select", { control: { type: "select", value: "已付款", contentBounds: bounds, nativeAppearance: true, indicatorBounds: bounds } }),
      box("input", { control: { type: "password", value: "private", contentBounds: bounds, sensitive: true } }),
      box("input", { control: { type: "radio", checked: true, nativeAppearance: true, indicatorBounds: bounds } }),
      box("li", { children: [{ ...text("•"), pseudo: "marker" }, text("列表"),
        box("span", { pseudo: "after", name: "后置内容", asset: "marker.png" })] })
    ] }))
    expect(result.children).toMatchObject([{ children: [
      { name: "表单项 · 订单", children: [{ kind: "text", text: "订单 1" }] },
      { children: [{ text: "已付款" }, { kind: "shape" }, { kind: "shape" }] },
      { kind: "frame", children: [] },
      { children: [{ kind: "shape", shape: "ELLIPSE" }, { name: "选中标记" }] },
      { children: [{ text: "•" }, { text: "列表" }, { kind: "image", name: "后置内容" }] }
    ] }])
  })

  it("orders negative and positive paint within each context and lets positioned layers escape a plain wrapper", () => {
    const stack = (sourceOrder: number, label: string, zIndex: number) => box("div", {
      sourceOrder, semanticHints: { ariaLabel: label }, paint: { stackingContext: true, zIndex }, style: { position: "relative" }
    })
    const outer = box("main", { sourceOrder: 0, paint: { stackingContext: true }, children: [
      box("section", { sourceOrder: 1, children: [stack(2, "负层", -1), text("正常内容"), stack(3, "正层", 1)] }),
      box("article", { sourceOrder: 4, paint: { stackingContext: true, zIndex: 2 }, children: [stack(5, "上下文内部", -99)] })
    ] })
    expect(normalize(outer).children).toMatchObject([{ children: [
      { name: "负层" }, { name: "区块", children: [{ text: "正常内容" }] }, { name: "正层" },
      { name: "卡片", children: [{ name: "上下文内部" }] }
    ] }])
  })

  it("splits long inline text on node boundaries deterministically and rejects oversized input", () => {
    const part = "a".repeat(DOM_SNAPSHOT_LIMITS.textPerNode - 1)
    const children = [text(part + "🌍"), text("下一段")]
    expect(normalize(...children)).toEqual(normalize(...children))
    expect(normalize(...children).children).toMatchObject([{ text: part }, { text: "下一段" }])
    expect(() => normalize(...Array.from({ length: DOM_SNAPSHOT_LIMITS.nodes + 1 }, () => box("div"))))
      .toThrow("数量")
    expect(() => normalize(text("a".repeat(DOM_SNAPSHOT_LIMITS.text + 1)))).toThrow("文字")
  })
})
