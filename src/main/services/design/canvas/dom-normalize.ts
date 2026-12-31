import { cssColor } from "../../../../shared/design-css-gradient"
import type { CanvasBounds } from "../../../../shared/design-canvas"
import {
  DOM_SNAPSHOT_LIMITS,
  type CanvasDomSnapshot,
  type DomSnapshotNode,
  type DomTextRun
} from "../../../../shared/design-canvas-dom-snapshot"
import { collapsedTableBorders } from "./dom-layout"

interface NormalizedBase {
  sourceIds: string[]
  name: string
  bounds: CanvasBounds
  source: DomSnapshotNode
  stackingContext: boolean
  clip: { x: boolean; y: boolean }
}

type NormalizedText = NormalizedBase & { kind: "text"; text: string; styleRuns: DomTextRun[] }
export type NormalizedDomNode = NormalizedText
  | (NormalizedBase & { kind: "frame"; children: NormalizedDomNode[]; layoutCandidate?: "flex" | "grid";
    layoutChildren?: NormalizedDomNode[] })
  | (NormalizedBase & { kind: "shape"; shape: "RECTANGLE" | "ELLIPSE" })
  | (NormalizedBase & { kind: "image" })
  | (NormalizedBase & { kind: "vector" })
  | (NormalizedBase & { kind: "placeholder" })

const isFlex = (display?: string) => display === "flex" || display === "inline-flex"
const isLayout = (display?: string) => isFlex(display) || display === "grid" || display === "inline-grid"
const isInline = (display?: string) => !display || display === "inline" || display === "contents"
const hasValue = (value?: string) => Boolean(value && value !== "none")
const clips = (value?: string) => /^(hidden|clip|scroll|auto|overlay)$/.test(value ?? "")
const whitespace = /[\t\n\f\r ]+/g
const paintKeys = ["backgroundImage", "borderImageSource", "boxShadow", "outlineWidth", "filter", "backdropFilter",
  "transform", "translate", "rotate", "scale", "perspective", "clipPath", "maskImage"] as const
const textKeys = ["fontWeight", "fontStyle", "color", "fontSize", "fontFamily", "letterSpacing", "lineHeight",
  "textDecorationLine", "textDecorationStyle", "textTransform"] as const

function clipOf(node: DomSnapshotNode) {
  return { x: node.paint?.clipX || clips(node.style.overflowX), y: node.paint?.clipY || clips(node.style.overflowY) }
}

function hasPaintBoundary(node: DomSnapshotNode) {
  const { style } = node
  const background = style.backgroundColor && cssColor(style.backgroundColor)
  return Boolean(node.asset || node.fallback || node.assetMissing || node.backgroundAsset || node.backgroundAssets?.some(Boolean) ||
    node.paint?.stackingContext || node.paint?.generatedContent || node.pseudo || clipOf(node).x || clipOf(node).y ||
    (style.backgroundColor && (!background || background.a > 0)) ||
    ["Top", "Right", "Bottom", "Left"].some(side => parseFloat(style[`border${side}Width`]) > 0) ||
    paintKeys.some(key => hasValue(style[key]) && style[key] !== "0px") ||
    (style.opacity !== undefined && style.opacity !== "" && Number(style.opacity) < 1) ||
    (style.isolation && style.isolation !== "auto") || (style.mixBlendMode && style.mixBlendMode !== "normal") ||
    (style.zIndex && style.zIndex !== "auto") || (style.willChange && style.willChange !== "auto") ||
    (style.containerType && style.containerType !== "normal") || hasValue(style.contain))
}

function isCircle(node: DomSnapshotNode) {
  const { width, height } = node.bounds
  if (Math.min(width, height) <= 0 || Math.abs(width - height) > Math.min(2, Math.min(width, height) * 0.05))
    return false
  return ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].every(corner => {
    const radius = node.style[`border${corner}Radius`]?.trim().split(/\s+/)
    if (!radius?.[0]) return false
    const half = (value: string, size: number) =>
      (value.endsWith("%") && parseFloat(value) >= 50) || (value.endsWith("px") && parseFloat(value) >= size / 2)
    return half(radius[0], width) && half(radius[1] ?? radius[0], height)
  })
}

function shortName(value?: string) {
  return value?.replace(/\s+/g, " ").trim().slice(0, 64).replace(/[\uD800-\uDBFF]$/, "")
}

function visibleLabel(children: NormalizedDomNode[]) {
  let label = ""
  function collect(nodes: NormalizedDomNode[]) {
    for (const node of nodes) {
      if (label.length >= 64) return
      if (node.kind === "text") label += `${label ? " " : ""}${node.text.slice(0, 64 - label.length)}`
      if (node.kind === "frame") collect(node.children)
    }
  }
  collect(children)
  return label
}

function semanticName(node: DomSnapshotNode, children: NormalizedDomNode[], fallback: string) {
  const hints = node.semanticHints
  const tag = node.tag
  if (node.pseudo) return node.name
  if (!tag && !hints && node.kind !== "svg" && node.name) return node.name
  const role = hints?.role
  const named = (kind: string, label?: string) => label ? `${kind} · ${label}` : kind
  const label = shortName(hints?.ariaLabel || hints?.label || hints?.alt || hints?.title || hints?.placeholder)
  const content = () => label || shortName(visibleLabel(children))
  if (hints?.button || tag === "button" || role === "button" || /^(button|submit|reset|image)$/.test(hints?.inputType ?? ""))
    return named("按钮", content())
  if (hints?.link || role === "link") return named("链接", content())
  if (hints?.badge) return named("徽标", content())
  if (hints?.card || tag === "article" || role === "article") return named("卡片", content())
  const landmarks: Record<string, string> = {
    nav: "主导航", navigation: "主导航", header: "页头", banner: "页头", main: "主要内容",
    footer: "页脚", contentinfo: "页脚", aside: "侧栏", complementary: "侧栏", form: "表单",
    ul: "列表", ol: "列表", list: "列表", li: "列表项", listitem: "列表项", table: "表格",
    thead: "表头", tbody: "表体", tfoot: "表尾", tr: "表格行", row: "表格行", th: "表头单元格", td: "单元格",
    cell: "单元格", iframe: "嵌入页面"
  }
  for (const key of [role, hints?.landmark, tag]) {
    if (key && Object.hasOwn(landmarks, key)) return named(landmarks[key], label)
  }
  if (hints?.headingLevel || role === "heading" || /^h[1-6]$/.test(tag ?? "")) return named("标题", content())
  if (/^(input|select|textarea|label)$/.test(tag ?? "") || /^(textbox|combobox|checkbox|radio|switch)$/.test(role ?? ""))
    return named("表单项", content())
  if (node.rasterized) return named("画布图像", label)
  if (node.assetMissing && !node.asset && !children.length && tag?.includes("-")) return named("组件占位", label)
  if (node.kind === "svg") return named("图标", label)
  if (tag === "img" || tag === "video" || node.asset) return named("图片", label)
  if (tag === "section" || role === "region") return named("区块", label)
  if (tag === "p") return named("段落", label)
  return label || fallback
}

function canCollapse(node: DomSnapshotNode, parentIsLayout: boolean, positionedDescendant: boolean) {
  if (!node.tag || !/^(div|span|body|b|strong|i|em|small|u|s|del|mark|abbr|wbr)$/.test(node.tag) ||
    node.semanticHints?.role || node.semanticHints?.ariaLabel || node.semanticHints?.title || node.semanticHints?.card || node.semanticHints?.badge ||
    parentIsLayout || isLayout(node.style.display) || node.control || hasPaintBoundary(node)) return false
  const position = node.style.position
  if (position && position !== "static" && (position !== "relative" || positionedDescendant ||
    ["top", "right", "bottom", "left"].some(key => node.style[key] && node.style[key] !== "auto"))) return false
  // Preserve other formatting contexts and inline boxes with their own metrics.
  if (node.style.display && !/^(block|inline|contents)$/.test(node.style.display)) return false
  return !isInline(node.style.display) || (!hasValue(node.style.textShadow) &&
    (!node.style.verticalAlign || node.style.verticalAlign === "baseline") &&
    ["Top", "Right", "Bottom", "Left"].every(side => !parseFloat(node.style[`padding${side}`])))
}

function union(a: CanvasBounds, b: CanvasBounds): CanvasBounds {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y }
}

function textCompatible(a: DomSnapshotNode, b: DomSnapshotNode) {
  return !a.paintBounds && !b.paintBounds && !hasValue(a.style.textShadow) && !hasValue(b.style.textShadow) &&
    a.style.direction === b.style.direction && a.style.textAlign === b.style.textAlign && a.style.whiteSpace === b.style.whiteSpace
}

function codePointBoundary(text: string, index: number) {
  return !(index > 0 && index < text.length && /[\uD800-\uDBFF]/.test(text[index - 1]) && /[\uDC00-\uDFFF]/.test(text[index]))
}

function positioned(node: NormalizedDomNode) {
  return /^(absolute|relative|fixed|sticky)$/.test(node.source.style.position ?? "")
}

function paintOrder(children: NormalizedDomNode[], layout: boolean): NormalizedDomNode[] {
  const rank = (node: NormalizedDomNode) => {
    if (node.source.paint?.topLayer) return 3
    const z = node.source.paint?.zIndex ?? 0
    if (z < 0) return -1
    if (z > 0) return 2
    return positioned(node) || node.stackingContext ? 1 : 0
  }
  return children.sort((a, b) => rank(a) - rank(b) || (a.source.paint?.zIndex ?? 0) - (b.source.paint?.zIndex ?? 0) ||
    (layout ? (Number(a.source.style.order) || 0) - (Number(b.source.style.order) || 0) : 0) ||
    (a.source.sourceOrder ?? 0) - (b.source.sourceOrder ?? 0))
}

function orderStackingContexts(children: NormalizedDomNode[]) {
  function order(nodes: NormalizedDomNode[], layout: boolean): NormalizedDomNode[] {
    const placed = [...nodes]
    for (const node of nodes) {
      if (node.kind !== "frame") continue
      const boundary = node.stackingContext || node.clip.x || node.clip.y || node.layoutCandidate ||
        node.source.control || /^(body|table|thead|tbody|tfoot|tr|td|th|iframe)$/.test(node.source.tag ?? "")
      if (node.layoutCandidate) node.layoutChildren = [...node.children].sort((a, b) =>
        (Number(a.source.style.order) || 0) - (Number(b.source.style.order) || 0))
      node.children = order(node.children, Boolean(node.layoutCandidate))
      if (!boundary && !layout) {
        const escapes = node.children.filter(child => child.source.paint && (positioned(child) || child.stackingContext || child.source.paint.topLayer))
        if (escapes.length) {
          node.children = node.children.filter(child => !escapes.includes(child))
          placed.push(...escapes)
        }
      }
    }
    return paintOrder(placed, layout)
  }
  return order(children, false)
}

function runStyle(style: Record<string, string>) {
  return Object.fromEntries(textKeys.map(key => [key, style[key]]).filter(([, value]) => value !== undefined))
}

function textNode(parts: NormalizedText[]): NormalizedText | undefined {
  const first = parts[0]
  const firstContent = parts.find(part => !part.source.lineBreak && part.text.trim()) ?? first
  const preserve = /^(pre|pre-wrap|break-spaces)$/.test(firstContent.source.style.whiteSpace)
  const keepNewlines = preserve || firstContent.source.style.whiteSpace === "pre-line"
  const baseline = JSON.stringify(runStyle(firstContent.source.style))
  const sourceIds = parts.flatMap(part => part.sourceIds)
  let bounds: CanvasBounds | undefined
  let text = ""
  const styleRuns: DomTextRun[] = []
  let lastStyle = ""
  function append(value: string, style: Record<string, string>, lineBreak = false) {
    if (!preserve) {
      if (keepNewlines) value = value.replace(/[\t\f\r ]+/g, " ")
      else if (!lineBreak) value = value.replace(whitespace, " ")
      if (!text || /[ \n]$/.test(text)) value = value.replace(/^ /, "")
    }
    if (!value) return
    const start = text.length
    text += value
    const current = JSON.stringify(style)
    if (current !== baseline) {
      const last = styleRuns.at(-1)
      if (last && last.start + last.length === start && lastStyle === current) last.length += value.length
      else styleRuns.push({ start, length: value.length, style })
    }
    lastStyle = current
  }
  for (const { source, text: value } of parts) {
    const fragments = source.fragments?.length ? source.fragments : [source.bounds]
    for (const fragment of fragments) {
      if (fragment.width <= 0 && !source.lineBreak) continue
      bounds = bounds ? union(bounds, fragment) : fragment
    }
    if (source.bounds.width > 0) bounds = bounds ? union(bounds, source.bounds) : source.bounds
    const style = runStyle(source.style)
    let at = 0
    for (const run of source.runs ?? []) {
      const end = run.start + run.length
      if (!Number.isSafeInteger(run.start) || !Number.isSafeInteger(run.length) ||
        run.start < at || run.length <= 0 || end > value.length || !codePointBoundary(value, run.start) ||
        !codePointBoundary(value, end)) continue
      append(value.slice(at, run.start), style)
      append(value.slice(run.start, end), runStyle({ ...style, ...run.style }))
      at = end
    }
    append(value.slice(at), style, source.lineBreak)
  }
  if (!preserve) text = text.replace(/ +$/g, "")
  const isVisible = /[^\t\n\f\r ]/.test(text)
  if (!isVisible || !bounds) return
  const validRuns = styleRuns.flatMap(run => {
    const end = Math.min(run.start + run.length, text.length)
    return run.start < end && codePointBoundary(text, run.start) && codePointBoundary(text, end)
      ? [{ ...run, length: end - run.start }] : []
  })
  const tokenRefs = { ...firstContent.source.tokenRefs }
  for (const field of ["color", "fontSize"]) {
    const origins = new Set(parts.filter(part => !part.source.lineBreak && part.text.trim())
      .map(part => part.source.tokenRefs?.[field] || ""))
    // An entire TEXT layer cannot take one variable if its characters came from different tokens.
    if (origins.size > 1) tokenRefs[field] = "!"
  }
  const source = Object.keys(tokenRefs).length ? { ...firstContent.source, tokenRefs } : firstContent.source
  return { ...firstContent, source, bounds, text, sourceIds, name: shortName(text) || "文字", styleRuns: validRuns }
}

export function normalizeDomSnapshot(snapshot: CanvasDomSnapshot) {
  let visited = 0
  let textLength = 0
  let collapsedWrappers = 0
  let synthesized = 0

  function synthetic(source: DomSnapshotNode): NormalizedBase {
    if (++synthesized + visited > DOM_SNAPSHOT_LIMITS.nodes * 3) throw new Error("页面图层数量超出限制")
    return { source, name: source.name, bounds: source.bounds, sourceIds: [], stackingContext: false, clip: { x: false, y: false } }
  }

  function shape(name: string, bounds: CanvasBounds, style: DomSnapshotNode["style"], ellipse = false,
    transform?: DomSnapshotNode["transform"]): NormalizedDomNode {
    return { ...synthetic({ kind: "box", name, bounds, style, transform, sourceOrder: Number.MAX_SAFE_INTEGER }),
      kind: "shape", shape: ellipse ? "ELLIPSE" : "RECTANGLE" }
  }

  function controlContent(node: DomSnapshotNode): NormalizedDomNode[] {
    const control = node.control
    if (!control || control.sensitive || /^(password|file|hidden)$/.test(control.type)) return []
    const result: NormalizedDomNode[] = []
    const value = control.value || control.placeholder
    if (value && control.contentBounds?.width && control.contentBounds.height) {
      textLength += value.length
      if (textLength > DOM_SNAPSHOT_LIMITS.text) throw new Error("页面文字或节点数量超出限制")
      const text = value.slice(0, DOM_SNAPSHOT_LIMITS.textPerNode).replace(/[\uD800-\uDBFF]$/, "")
      const style = { ...control.textStyle, ...(!control.value && control.placeholderStyle),
        whiteSpace: control.type === "textarea" ? "pre-wrap" : "pre" }
      result.push({ ...synthetic({ kind: "text", name: control.value ? "字段值" : "占位文字", bounds: control.contentBounds, style }),
        kind: "text", text, styleRuns: [] })
    }
    const indicator = control.indicatorBounds
    if (!indicator || !control.nativeAppearance || !indicator.width || !indicator.height) return result
    const { x, y, width, height } = indicator
    const radio = control.type === "radio"
    const color = control.disabled ? "#9ca3af" : control.accentColor || "#0b57d0"
    const stroke = (name: string, a: number, b: number, w: number, angle: number, color: string) => shape(name,
      { x: a - w / 2, y: b - 0.75, width: w, height: 1.5 }, { backgroundColor: color }, false,
      { rotation: angle, x: 0, y: 0, originX: w / 2, originY: 0.75, flipX: false, flipY: false })
    if (control.type === "select") {
      result.push(stroke("下拉指示", x + width * .35, y + height / 2, width * .48, 45, "#52525b"),
        stroke("下拉指示", x + width * .65, y + height / 2, width * .48, -45, "#52525b"))
      return result
    }
    result.push(shape(radio ? "单选框" : "复选框", indicator, { backgroundColor: control.checked && !radio ? color : "#ffffff",
      ...Object.fromEntries(["Top", "Right", "Bottom", "Left"].flatMap(side => [
        [`border${side}Color`, control.checked ? color : "#737373"], [`border${side}Width`, "1px"]
      ])), ...Object.fromEntries(["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map(corner => [`border${corner}Radius`, "2px"])) }, radio))
    if (control.checked && radio) result.push(shape("选中标记", { x: x + width * .25, y: y + height * .25,
      width: width * .5, height: height * .5 }, { backgroundColor: color }, true))
    if (control.checked && !radio) result.push(stroke("勾选标记", x + width * .38, y + height * .57, width * .26, 45, "#ffffff"),
      stroke("勾选标记", x + width * .59, y + height * .51, width * .50, -45, "#ffffff"))
    return result
  }

  function tableBorders(node: DomSnapshotNode, content: NormalizedDomNode[]) {
    const rowsAndCells = [node]
    function collect(nodes: NormalizedDomNode[]) {
      for (const item of nodes) {
        if (item.source.tag === "table") continue
        if (/^(thead|tbody|tfoot|tr|td|th)$/.test(item.source.tag ?? "")) {
          rowsAndCells.push(item.source)
          item.source = { ...item.source, style: { ...item.source.style, borderTopWidth: "0px", borderRightWidth: "0px",
            borderBottomWidth: "0px", borderLeftWidth: "0px" } }
        }
        if (item.kind === "frame" && !/^(td|th)$/.test(item.source.tag ?? "")) collect(item.children)
      }
    }
    collect(content)
    return collapsedTableBorders(rowsAndCells).map(edge => shape("表格边线", edge.bounds, { backgroundColor: edge.color }))
  }

  function walk(node: DomSnapshotNode, depth: number, parentIsLayout: boolean): {
    nodes: NormalizedDomNode[]; inline: boolean; positioned: boolean
  } {
    if (++visited > DOM_SNAPSHOT_LIMITS.nodes || visited + synthesized > DOM_SNAPSHOT_LIMITS.nodes * 3 || depth > DOM_SNAPSHOT_LIMITS.depth)
      throw new Error("页面图层数量或深度超出限制")
    if (node.control && (node.control.sensitive || /^(password|file|hidden)$/.test(node.control.type))) {
      const { type, disabled, contentBounds } = node.control
      node = { ...node, control: { type, disabled, contentBounds, sensitive: true }, children: undefined }
    }
    const base: NormalizedBase = { source: node, sourceIds: [node.sourceId ?? `legacy_${visited}`],
      name: node.name, bounds: node.bounds, stackingContext: node.paint?.stackingContext ?? Boolean(node.transform), clip: clipOf(node) }
    if (node.kind === "text") {
      const raw = node.text ?? ""
      textLength += raw.length
      if (textLength > DOM_SNAPSHOT_LIMITS.text) throw new Error("页面文字或节点数量超出限制")
      const end = DOM_SNAPSHOT_LIMITS.textPerNode
      const text = raw.slice(0, codePointBoundary(raw, end) ? end : end - 1)
      const part: NormalizedText = { ...base, kind: "text", text, styleRuns: [] }
      const standalone = parentIsLayout || node.pseudo === "marker"
      const result = standalone ? textNode([part]) : part
      return { nodes: result ? [result] : [], inline: !standalone, positioned: false }
    }
    const layout = isLayout(node.style.display)
    const positioned = /^(absolute|fixed)$/.test(node.style.position ?? "")
    const children = (node.children ?? []).map(child => walk(child, depth + 1, layout))
    const positionedDescendant = children.some(child => child.positioned)
    const descendants = positioned || positionedDescendant
    if (canCollapse(node, parentIsLayout, positionedDescendant)) {
      collapsedWrappers++
      if (isInline(node.style.display) && children.every(child => child.inline))
        return { nodes: children.flatMap(child => child.nodes), inline: true, positioned: descendants }
      return { nodes: mergeInline(children), inline: false, positioned: descendants }
    }

    const content = [...mergeInline(children), ...controlContent(node)]
    const table = /^(table|thead|tbody|tfoot|tr|td|th)$/.test(node.tag ?? "")
    if (node.tag === "table" && node.style.borderCollapse === "collapse") {
      content.push(...tableBorders(node, content))
      base.source = { ...node, style: { ...node.style, borderTopWidth: "0px", borderRightWidth: "0px",
        borderBottomWidth: "0px", borderLeftWidth: "0px" } }
    }
    const frame = node.kind === "box" && (content.length > 0 || layout || table || node.control)
    base.name = semanticName(node, content, frame ? "容器" : "形状")
    let normalized: NormalizedDomNode
    if (frame) normalized = { ...base, kind: "frame", children: content,
      layoutCandidate: isFlex(node.style.display) ? "flex" : layout ? "grid" : undefined }
    else if (node.kind === "svg") normalized = { ...base, kind: "vector" }
    else if (node.asset) normalized = { ...base, kind: "image" }
    else if (node.assetMissing || /^(img|canvas|video)$/.test(node.tag ?? ""))
      normalized = { ...base, kind: "placeholder" }
    else normalized = { ...base, kind: "shape", shape: isCircle(node) ? "ELLIPSE" : "RECTANGLE" }
    const inline = !parentIsLayout && !positioned && /^inline(?:-|$)/.test(node.style.display ?? "")
    return { nodes: [normalized], inline, positioned: descendants }
  }

  function mergeInline(children: ReturnType<typeof walk>[]) {
    const output: NormalizedDomNode[] = []
    let parts: NormalizedText[] = []
    let length = 0
    const flush = () => {
      if (!parts.length) return
      const text = textNode(parts)
      if (text) output.push(text)
      parts = []
      length = 0
    }
    for (const child of children) {
      if (!child.inline) {
        flush()
        output.push(...child.nodes)
        continue
      }
      for (const node of child.nodes) {
        if (node.kind !== "text") {
          flush()
          output.push(node)
          continue
        }
        if (parts.length && (length + node.text.length > DOM_SNAPSHOT_LIMITS.textPerNode ||
          (!parts[0].source.lineBreak && !node.source.lineBreak && !textCompatible(parts[0].source, node.source)))) flush()
        parts.push(node)
        length += node.text.length
      }
    }
    flush()
    return output
  }

  const children = orderStackingContexts(mergeInline(snapshot.children.map(child => walk(child, 1, false))))
  return { children, collapsedWrappers }
}
