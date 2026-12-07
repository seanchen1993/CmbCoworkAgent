import type { CanvasBounds } from "../../../../shared/design-canvas"
import type { CanvasDomSnapshot, DomSnapshotNode } from "./dom-to-scene"

// Stringified and evaluated in the offline window's isolated world.
export async function extractCanvasDom(
  maxNodes: number,
  maxDepth: number
): Promise<CanvasDomSnapshot> {
  await Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, 1200))])
  await Promise.race([
    Promise.allSettled(
      Array.from(document.images)
        .slice(0, 500)
        .map((image) => image.decode())
    ),
    new Promise((resolve) => setTimeout(resolve, 1000))
  ])
  const keys = [
    "display",
    "flexDirection",
    "flexWrap",
    "direction",
    "justifyContent",
    "alignItems",
    "alignSelf",
    "alignContent",
    "order",
    "columnGap",
    "rowGap",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "position",
    "opacity",
    "overflowX",
    "overflowY",
    "backgroundColor",
    "backgroundImage",
    "backgroundSize",
    "objectFit",
    "borderTopLeftRadius",
    "borderTopRightRadius",
    "borderBottomRightRadius",
    "borderBottomLeftRadius",
    "borderTopWidth",
    "borderRightWidth",
    "borderBottomWidth",
    "borderLeftWidth",
    "borderTopColor",
    "borderRightColor",
    "borderBottomColor",
    "borderLeftColor",
    "borderTopStyle",
    "boxShadow",
    "color",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "fontStyle",
    "lineHeight",
    "letterSpacing",
    "textAlign",
    "transform",
    "filter",
    "whiteSpace"
  ] as const
  let visited = 0
  let textBudget = 0
  let sourceBudget = 0
  const referenced = (source: string | undefined) => {
    if (!source) return undefined
    sourceBudget += source.length
    if (sourceBudget > 10 * 1024 * 1024) throw new Error("页面内联资源超出导入限制")
    return source
  }
  const bound = (rect: DOMRect, offset: { x: number; y: number }): CanvasBounds => ({
    x: rect.x + offset.x,
    y: rect.y + offset.y,
    width: rect.width,
    height: rect.height
  })
  const snapshotStyle = (style: CSSStyleDeclaration) =>
    Object.fromEntries(
      keys.map((key) => [key, style[key].slice(0, key === "backgroundImage" ? 256_000 : 1000)])
    )
  const textKeys = new Set([
    "color",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "fontStyle",
    "lineHeight",
    "letterSpacing",
    "textAlign",
    "direction",
    "whiteSpace"
  ])
  function textLayer(
    child: Node,
    style: Record<string, string>,
    offset: { x: number; y: number }
  ): DomSnapshotNode | undefined {
    const raw = child.textContent ?? ""
    const text = /^(pre|pre-wrap|break-spaces)$/.test(style.whiteSpace)
      ? raw
      : raw.replace(/\s+/g, " ").trim()
    if (!text.trim()) return
    const range = child.ownerDocument!.createRange()
    range.selectNodeContents(child)
    const rect = range.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    textBudget += text.length
    if (++visited > maxNodes || textBudget > 600_000) throw new Error("页面文字或节点数量超出限制")
    return {
      kind: "text",
      name: text.slice(0, 80),
      text: text.slice(0, 16_384),
      bounds: bound(rect, offset),
      style: Object.fromEntries(Object.entries(style).filter(([key]) => textKeys.has(key)))
    }
  }
  function walk(el: Element, offset: { x: number; y: number }, depth: number): DomSnapshotNode[] {
    if (++visited > maxNodes || depth > maxDepth) throw new Error("页面节点数量或深度超出限制")
    const tag = el.localName
    if (
      [
        "script",
        "style",
        "link",
        "meta",
        "head",
        "template",
        "noscript",
        "object",
        "embed"
      ].includes(tag)
    )
      return []
    const input = tag === "input" ? (el as HTMLInputElement) : undefined
    if (input?.type === "hidden") return []
    const view = el.ownerDocument.defaultView!
    const computed = view.getComputedStyle(el)
    if (computed.display === "none") return []
    const style = snapshotStyle(computed)
    const rect = el.getBoundingClientRect()
    const bounds = bound(rect, offset)
    const children: DomSnapshotNode[] = []
    if (tag === "svg") {
      const copy = el.cloneNode(true) as Element
      const allowed =
        /^(xmlns|viewBox|preserveAspectRatio|width|height|x|y|cx|cy|r|rx|ry|x1|x2|y1|y2|points|d|fill|stroke|fill-rule|stroke-width|stroke-linecap|stroke-linejoin|opacity|fill-opacity|stroke-opacity|transform)$/
      const elements = copy.querySelectorAll("*")
      let svg: string | undefined
      if (
        elements.length <= 500 &&
        !Array.from(elements).some(
          (element) =>
            !/^(g|path|rect|circle|ellipse|line|polyline|polygon)$/.test(element.localName)
        )
      ) {
        const originals = Array.from(el.querySelectorAll("*"))
        for (const [index, part] of [copy, ...Array.from(elements)].entries()) {
          const paint = view.getComputedStyle(index ? originals[index - 1] : el)
          for (const attr of Array.from(part.attributes))
            if (!allowed.test(attr.name) || /url\(|[<>]/i.test(attr.value))
              part.removeAttribute(attr.name)
          part.setAttribute("fill", paint.fill.includes("url(") ? "none" : paint.fill)
          part.setAttribute("stroke", paint.stroke.includes("url(") ? "none" : paint.stroke)
          if (paint.strokeWidth) part.setAttribute("stroke-width", paint.strokeWidth)
        }
        copy.setAttribute("width", String(rect.width))
        copy.setAttribute("height", String(rect.height))
        svg = referenced(copy.outerHTML.slice(0, 128_001))
      }
      return rect.width && rect.height ? [{ kind: "svg", name: "SVG", bounds, style, svg }] : []
    }
    if (tag === "iframe") {
      const frame = el as HTMLIFrameElement
      try {
        if (
          !(
            frame.contentDocument?.body &&
            frame.contentDocument.location.protocol === location.protocol
          )
        )
          return [{ kind: "box", name: "嵌入页面", bounds, style }]
        const body = frame.contentDocument.body
        children.push(
          ...walk(
            body,
            { x: bounds.x + frame.clientLeft, y: bounds.y + frame.clientTop },
            depth + 1
          )
        )
        style.overflowX = style.overflowY = "hidden"
      } catch {
        return [{ kind: "box", name: "嵌入页面", bounds, style }]
      }
    } else {
      for (const child of el.childNodes) {
        if (child.nodeType === 1) children.push(...walk(child as Element, offset, depth + 1))
        if (child.nodeType === 3 && computed.visibility === "visible") {
          const layer = textLayer(child, style, offset)
          if (layer) children.push(layer)
        }
      }
    }
    if (
      computed.visibility !== "visible" ||
      computed.display === "contents" ||
      !rect.width ||
      !rect.height
    )
      return children
    const img = tag === "img" ? (el as HTMLImageElement) : undefined
    const background = style.backgroundImage.match(/^url\(["']?(.*?)["']?\)$/)?.[1]
    const asset = img
      ? img.currentSrc || img.src
      : tag === "video"
        ? (el as HTMLVideoElement).poster
        : undefined
    let backgroundAsset: string | undefined
    if (background) {
      try {
        backgroundAsset = new URL(background, el.ownerDocument.baseURI).href
      } catch {
        /* invalid CSS URL */
      }
    }
    style.backgroundImage = style.backgroundImage.includes("gradient(") ? "gradient(" : ""
    return [
      {
        kind: "box",
        name: tag,
        bounds,
        style,
        children,
        asset: referenced(asset),
        backgroundAsset: referenced(backgroundAsset)
      }
    ]
  }
  const body = document.body
  if (!body) throw new Error("页面没有正文")
  const bounds = {
    x: 0,
    y: 0,
    width: innerWidth,
    height: Math.min(
      32_000,
      Math.max(innerHeight, document.documentElement.scrollHeight, body.scrollHeight)
    )
  }
  return { title: document.title.trim().slice(0, 160), bounds, children: walk(body, bounds, 0) }
}
