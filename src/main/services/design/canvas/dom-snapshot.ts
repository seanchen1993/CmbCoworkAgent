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
    "backgroundPosition",
    "backgroundOrigin",
    "backgroundClip",
    "backgroundRepeat",
    "borderImage",
    "borderImageSource",
    "webkitTextFillColor",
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
      keys.map((key) => {
        const value = (style[key] ?? "").slice(0, ["backgroundImage", "borderImage", "borderImageSource"].includes(key) ? 32_000 : 1000)
        return [key, ["backgroundImage", "borderImageSource"].includes(key) && value !== "none" ? referenced(value) ?? "" : value]
      })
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
    offset: { x: number; y: number },
    paintBounds: CanvasBounds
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
      style: {
        ...Object.fromEntries(Object.entries(style).filter(([key]) => textKeys.has(key))),
        ...(style.backgroundClip?.includes("text") ? {
          backgroundImage: style.backgroundImage, backgroundClip: style.backgroundClip, backgroundSize: style.backgroundSize,
          backgroundPosition: style.backgroundPosition, backgroundOrigin: style.backgroundOrigin
        } : {})
      },
      paintBounds: style.backgroundClip?.includes("text") ? paintBounds : undefined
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
        /^(id|gradientUnits|gradientTransform|spreadMethod|fx|fy|fr|offset|stop-color|stop-opacity|xmlns|viewBox|preserveAspectRatio|width|height|x|y|cx|cy|r|rx|ry|x1|x2|y1|y2|points|d|fill|stroke|fill-rule|stroke-width|stroke-linecap|stroke-linejoin|opacity|fill-opacity|stroke-opacity|transform)$/
      const elements = copy.querySelectorAll("*")
      let svg: string | undefined
      if (
        elements.length <= 500 &&
        !Array.from(elements).some(
          (element) =>
            !/^(g|path|rect|circle|ellipse|line|polyline|polygon|defs|linearGradient|radialGradient|stop)$/.test(element.localName)
        )
      ) {
        const originals = Array.from(el.querySelectorAll("*"))
        const gradients = new Set(originals.filter(part => /^(linearGradient|radialGradient)$/.test(part.localName))
          .map(part => part.id).filter(id => /^[\w.-]{1,128}$/.test(id)))
        const localPaint = (value: string) => {
          const url = value.match(/^url\(\s*["']?([^"')]+)["']?\s*\)$/i)
          if (!url) return value.includes("url(") ? "none" : value
          try {
            const target = new URL(url[1], el.ownerDocument.baseURI)
            const fragment = target.hash.slice(1)
            target.hash = ""
            const current = new URL(el.ownerDocument.URL)
            current.hash = ""
            return target.href === current.href && gradients.has(fragment) ? `url(#${fragment})` : "none"
          } catch { return "none" }
        }
        for (const [index, part] of [copy, ...Array.from(elements)].entries()) {
          const paint = view.getComputedStyle(index ? originals[index - 1] : el)
          for (const attr of Array.from(part.attributes))
            if (!allowed.test(attr.name) || /url\(|[<>]/i.test(attr.value))
              part.removeAttribute(attr.name)
          if (part.localName === "stop") {
            part.setAttribute("stop-color", paint.stopColor)
            part.setAttribute("stop-opacity", paint.stopOpacity)
          } else if (!/^(defs|linearGradient|radialGradient)$/.test(part.localName)) {
            part.setAttribute("fill", localPaint(paint.fill))
            part.setAttribute("stroke", localPaint(paint.stroke))
            if (paint.strokeWidth) part.setAttribute("stroke-width", paint.strokeWidth)
          }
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
          const layer = textLayer(child, style, offset, bounds)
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
    const asset = img
      ? img.currentSrc || img.src
      : tag === "video"
        ? (el as HTMLVideoElement).poster
        : undefined
    const backgroundAssets: Array<string | null> = []
    const image = style.backgroundImage
    let start = 0, level = 0, quote = ""
    for (let index = 0; index <= image.length && backgroundAssets.length < 16; index++) {
      const ch = image[index]
      if (ch === "\\") { index++; continue }
      if (quote) { if (ch === quote) quote = ""; continue }
      if (ch === "'" || ch === '"') { quote = ch; continue }
      if (ch === "(") level++
      else if (ch === ")") level--
      if (index !== image.length && (ch !== "," || level !== 0)) continue
      const url = image.slice(start, index).trim().match(/^url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)$/i)
      let assetUrl: string | null = null
      if (url) {
        try { assetUrl = referenced(new URL(url[1] ?? url[2] ?? url[3], el.ownerDocument.baseURI).href) ?? null }
        catch { /* Invalid CSS URL */ }
      }
      backgroundAssets.push(assetUrl)
      start = index + 1
    }
    return [
      {
        kind: "box",
        name: tag,
        bounds,
        style,
        children,
        asset: referenced(asset),
        backgroundAssets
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
