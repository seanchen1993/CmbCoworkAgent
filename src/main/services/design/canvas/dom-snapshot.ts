import type { CanvasBounds } from "../../../../shared/design-canvas"
import type { CanvasDomSnapshot, DomControlSnapshot, DomCssCustomProperty, DomSemanticHints, DomSnapshotNode, DomTransform } from "../../../../shared/design-canvas-dom-snapshot"

// Stringified and evaluated in the offline window's isolated world.
export async function extractCanvasDom(
  maxNodes: number,
  maxDepth: number,
  { text: maxText, textPerNode: maxTextPerNode, fragments: maxFragments, fragmentsPerNode: maxFragmentsPerNode } = {
    text: 600_000, textPerNode: 16_384, fragments: 12_000, fragmentsPerNode: 64
  },
  splitHints?: (element: Element) => Partial<DomSemanticHints> | undefined,
  subtree?: Element
): Promise<CanvasDomSnapshot> {
  if (!subtree) {
    await Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, 1200))])
    await Promise.race([
      Promise.allSettled(
        Array.from(document.images)
          .slice(0, 500)
          .map((image) => image.decode())
      ),
      new Promise((resolve) => setTimeout(resolve, 1000))
    ])
  }
  const keys = [
    "display",
    "flexDirection",
    "flexWrap",
    "flexGrow", "flexShrink", "flexBasis",
    "marginTop", "marginRight", "marginBottom", "marginLeft",
    "minWidth", "maxWidth", "minHeight", "maxHeight",
    "gridTemplateColumns", "gridTemplateRows", "gridColumnStart", "gridColumnEnd", "gridRowStart", "gridRowEnd",
    "justifyItems", "justifySelf", "boxSizing", "borderCollapse",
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
    "top",
    "right",
    "bottom",
    "left",
    "zIndex",
    "isolation",
    "mixBlendMode",
    "willChange",
    "contain",
    "containerType",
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
    "objectPosition",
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
    "borderRightStyle", "borderBottomStyle", "borderLeftStyle",
    "outlineWidth",
    "boxShadow",
    "color",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "fontStyle",
    "lineHeight",
    "letterSpacing",
    "textAlign",
    "textDecorationLine",
    "textDecorationStyle",
    "textTransform",
    "verticalAlign",
    "textShadow",
    "transform",
    "transformOrigin",
    "translate",
    "rotate",
    "scale",
    "perspective",
    "filter",
    "backdropFilter",
    "clipPath",
    "maskImage",
    "whiteSpace"
  ] as const
  let visited = 0
  let order = 0
  let textBudget = 0
  let sourceBudget = 0
  let fragmentBudget = maxFragments
  let pseudoBudget = Math.min(300, maxNodes)
  let transformBudget = Math.min(512, maxNodes)
  const sensitiveRects: CanvasBounds[] = []
  const customProperties: DomCssCustomProperty[] = []
  const tokenNames = new Set<string>()
  const tokenRules: Array<{ selector: string; declarations: Record<string, string> }> = []
  let ruleMatchBudget = 50_000
  const tokenFields = [
    ["color", "color"], ["backgroundColor", "background-color", "background"], ["fontSize", "font-size"],
    ["columnGap", "column-gap", "gap"], ["rowGap", "row-gap", "gap"],
    ...["Top", "Right", "Bottom", "Left"].flatMap(side => [
      [`padding${side}`, `padding-${side.toLowerCase()}`, "padding"],
      [`border${side}Color`, `border-${side.toLowerCase()}-color`, "border-color", `border-${side.toLowerCase()}`, "border"]
    ]),
    ...["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map(corner =>
      [`border${corner}Radius`, `border-${corner.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()}-radius`, "border-radius"])
  ]

  function collectCustomProperties() {
    try {
      const root = document.defaultView!.getComputedStyle(document.documentElement)
      const rem = Number.parseFloat(root.fontSize)
      for (let i = 0; i < Math.min(root.length, 8192) && customProperties.length < 128; i++) {
        const name = root.item(i)
        if (!/^--[a-zA-Z][\da-zA-Z_-]{0,63}$/.test(name) ||
          /secret|password|passwd|credential|session|auth|api.?key|access.?token|bearer|cookie|private.?key|license.?key|passphrase/i.test(name) ||
          !/(?:^|[-_])(colors?|colours?|bg|fg|background|foreground|accent|border|surface|palette|brand|primary|secondary|danger|success|warning|info|text|font-size|space|spacing|gap|padding|margin|gutter|radius|radii|corner|rounded)(?:[-_]|$)/i.test(name)) continue
        let value = root.getPropertyValue(name).trim()
        if (value.length > 96) continue
        if (/^(?:\d*\.)?\d+rem$/i.test(value) && Number.isFinite(rem)) value = `${Number((parseFloat(value) * rem).toFixed(6))}px`
        const length = /^(?:0|(?:\d*\.)?\d+px)$/i.test(value)
        const color = /^(?:#[\da-f]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([a-z\d.%+\-\s/,]+\)|[a-z]{3,20})$/i.test(value) &&
          !/^(inherit|initial|unset|revert|currentcolor)$/i.test(value) && typeof CSS !== "undefined" && CSS.supports("color", value)
        if ((!length && !color) || (length && parseFloat(value) > 4096)) continue
        customProperties.push({ name, value })
        tokenNames.add(name)
      }
    } catch { /* CSSOM may be unavailable in a detached document. */ }
    if (!tokenNames.size) return
    let remaining = 2048
    function collectRules(rules: CSSRuleList, depth: number) {
      if (depth > 8) return
      for (const rule of rules) {
        if (--remaining < 0 || tokenRules.length >= 256) return
        if ("selectorText" in rule && "style" in rule) {
          const { selectorText, style } = rule as CSSStyleRule
          if (selectorText.length > 512) continue
          const declarations = readTokenDeclarations(style)
          if (Object.keys(declarations).length) tokenRules.push({ selector: selectorText, declarations })
        } else if ("cssRules" in rule) {
          if (rule.type === 4 && !matchMedia((rule as CSSMediaRule).conditionText).matches) continue
          if (rule.type === 12 && !CSS.supports((rule as CSSSupportsRule).conditionText)) continue
          // Matching child selectors cannot tell which container queries or scopes apply.
          if (rule.type !== 4 && rule.type !== 12 && rule.constructor.name !== "CSSLayerBlockRule") continue
          collectRules((rule as CSSGroupingRule).cssRules, depth + 1)
        }
      }
    }
    for (const sheet of Array.from(document.styleSheets).slice(0, 64)) {
      if (remaining <= 0 || tokenRules.length >= 256) break
      try {
        if (sheet.disabled || (sheet.media.mediaText && !matchMedia(sheet.media.mediaText).matches)) continue
        if (sheet.href) {
          const url = new URL(sheet.href, document.baseURI)
          const current = new URL(document.URL)
          if (url.protocol !== current.protocol || url.host !== current.host) continue
        }
        collectRules(sheet.cssRules, 0)
      } catch { /* Access to cross-origin or unavailable CSS rules is optional. */ }
    }
  }

  function readTokenDeclarations(style: CSSStyleDeclaration) {
    const declarations: Record<string, string> = {}
    for (const [field, ...properties] of tokenFields) {
      for (const property of properties) {
        const value = style.getPropertyValue(property).trim()
        if (!value) continue
        const name = value.match(/^var\(\s*(--[a-zA-Z][\da-zA-Z_-]{0,63})\s*\)$/)?.[1]
        // An empty string records a competing literal or unsupported expression without storing its contents.
        declarations[field] = name && tokenNames.has(name) ? name : ""
        break
      }
    }
    return declarations
  }

  function tokenReferences(el: Element, inherited?: Record<string, string>) {
    if (el.ownerDocument !== document || !tokenNames.size) return undefined
    const declarations: Record<string, string> = {}
    const add = (incoming: Record<string, string>) => {
      for (const [field, name] of Object.entries(incoming)) {
        declarations[field] = Object.hasOwn(declarations, field) && declarations[field] !== name ? "" : name
      }
    }
    const matchedRules = ruleMatchBudget >= tokenRules.length
    if (matchedRules) for (const rule of tokenRules) {
      ruleMatchBudget--
      try { if (el.matches(rule.selector)) add(rule.declarations) } catch { /* Unsupported selector. */ }
    }
    if ("style" in el) add(readTokenDeclarations((el as HTMLElement).style))
    if (matchedRules) for (const field of ["color", "fontSize"]) {
      const name = inherited?.[field]
      if (name && !Object.hasOwn(declarations, field)) declarations[field] = name
    }
    return Object.keys(declarations).length ? declarations : undefined
  }
  const identity = () => ({ sourceId: `dom_source_${order}`, sourceOrder: order++ })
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
    "textDecorationLine",
    "textDecorationStyle",
    "textTransform",
    "textShadow",
    "direction",
    "whiteSpace"
  ])
  const textStyleOf = (style: Record<string, string>) => Object.fromEntries(Object.entries(style).filter(([key]) => textKeys.has(key)))
  const pixels = (value?: string) => /^-?[\d.]+px$/.test(value ?? "") ? Number.parseFloat(value!) : 0
  const active = (value?: string) => Boolean(value && value !== "none")
  function textLayer(
    child: Node,
    style: Record<string, string>,
    offset: { x: number; y: number },
    paintBounds: CanvasBounds,
    lineBreak = false,
    tokenRefs?: Record<string, string>
  ): DomSnapshotNode | undefined {
    const raw = lineBreak ? "\n" : child.textContent ?? ""
    if (!raw) return
    const range = child.ownerDocument!.createRange()
    if (lineBreak) range.selectNode(child)
    else range.selectNodeContents(child)
    const rect = range.getBoundingClientRect()
    if (!lineBreak && (!rect.width || !rect.height)) return
    textBudget += raw.length
    if ((!lineBreak && ++visited > maxNodes) || textBudget > maxText)
      throw new Error("页面文字或节点数量超出限制")
    let text = raw.slice(0, maxTextPerNode)
    if (text.length < raw.length && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1)
    if (!lineBreak && text.length !== raw.length) range.setEnd(child, text.length)
    const fragments: CanvasBounds[] = []
    if (fragmentBudget > 0) {
      const rects = range.getClientRects()
      const limit = Math.min(rects.length, maxFragmentsPerNode, fragmentBudget)
      for (let i = 0; i < limit; i++) fragments.push(bound(rects[i], offset))
      fragmentBudget -= limit
    }
    return {
      ...identity(),
      kind: "text",
      tag: lineBreak ? "br" : undefined,
      name: text.trim().slice(0, 80),
      text,
      bounds: bound(text.length === raw.length ? rect : range.getBoundingClientRect(), offset),
      fragments: fragments.length ? fragments : undefined,
      lineBreak: lineBreak || undefined,
      tokenRefs,
      style: {
        ...textStyleOf(style),
        ...(style.backgroundClip?.includes("text") ? {
          backgroundImage: style.backgroundImage, backgroundClip: style.backgroundClip, backgroundSize: style.backgroundSize,
          backgroundPosition: style.backgroundPosition, backgroundOrigin: style.backgroundOrigin
        } : {})
      },
      paintBounds: style.backgroundClip?.includes("text") ? paintBounds : undefined
    }
  }

  function controlState(el: Element, bounds: CanvasBounds, style: Record<string, string>, sensitive: boolean): DomControlSnapshot | undefined {
    const tag = el.localName
    if (!/^(input|textarea|select|button)$/.test(tag)) return
    const input = el as HTMLInputElement
    const view = el.ownerDocument.defaultView!
    const css = view.getComputedStyle(el)
    const type = tag === "input" ? input.type : tag
    const check = type === "checkbox" || type === "radio"
    const nativeAppearance = css.appearance !== "none"
    const left = pixels(style.borderLeftWidth) + pixels(style.paddingLeft)
    const right = pixels(style.borderRightWidth) + pixels(style.paddingRight)
    const top = pixels(style.borderTopWidth) + pixels(style.paddingTop)
    const bottom = pixels(style.borderBottomWidth) + pixels(style.paddingBottom)
    const lineHeight = pixels(style.lineHeight) || Math.max(12, pixels(style.fontSize) * 1.2)
    const width = Math.max(0, bounds.width - left - right)
    const height = Math.max(0, bounds.height - top - bottom)
    const contentBounds = { x: bounds.x + left, y: bounds.y + top, width, height }
    if (tag !== "textarea") {
      const line = Math.min(height, lineHeight)
      contentBounds.y += (height - line) / 2
      contentBounds.height = line
    }
    const arrow = tag === "select" && nativeAppearance && !(el as HTMLSelectElement).multiple && (el as HTMLSelectElement).size <= 1
    const indicatorBounds = check && nativeAppearance ? bounds : arrow ? {
      x: bounds.x + Math.max(0, bounds.width - right - 12), y: bounds.y + (bounds.height - 10) / 2,
      width: Math.min(width, 10), height: Math.min(height, 10)
    } : undefined
    if (arrow) contentBounds.width = Math.max(0, width - 14)
    const value = sensitive || check || tag === "button" ? undefined : tag === "select"
      ? Array.from((el as HTMLSelectElement).selectedOptions).slice(0, 32).map(option => option.label.slice(0, 512)).join(", ")
      : (input.value || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : ""))
    const placeholder = sensitive || check || tag === "button" ? undefined : input.placeholder
    const text = (raw?: string) => {
      if (!raw) return undefined
      textBudget += raw.length
      if (textBudget > maxText) throw new Error("页面文字或节点数量超出限制")
      return raw.length <= maxTextPerNode ? raw : raw.slice(0, maxTextPerNode).replace(/[\uD800-\uDBFF]$/, "")
    }
    const placeholderColor = placeholder ? view.getComputedStyle(el, "::placeholder").color : undefined
    return { type, sensitive: sensitive || undefined, disabled: el.matches(":disabled"), checked: check ? input.checked : undefined,
      value: text(value), placeholder: text(placeholder), contentBounds, indicatorBounds, nativeAppearance,
      textStyle: textStyleOf(style), placeholderStyle: placeholderColor ? { color: placeholderColor } : undefined,
      accentColor: css.accentColor !== "auto" ? css.accentColor : undefined }
  }

  function resolvedContent(value: string) {
    const match = value.match(/^(["'])((?:\\[\s\S]|(?!\1)[\s\S])*)\1(?:\s*\/\s*.*)?$/)
    return match?.[2].replace(/\\(?:([\da-f]{1,6})\s?|([\s\S]))/gi, (_part, hex, escaped) => {
      if (!hex) return escaped
      const code = parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd"
    })
  }

  function localPseudoAsset(url?: string) {
    if (!url) return undefined
    let resolved: URL
    try { resolved = new URL(url) } catch { return undefined }
    return /^(design-canvas-capture:|data:)$/.test(resolved.protocol) ? referenced(resolved.href) : undefined
  }

  function pseudoLayer(el: Element, pseudo: "before" | "after" | "marker", offset: { x: number; y: number }, bounds: CanvasBounds,
    parentStyle: Record<string, string>, depth: number): DomSnapshotNode | undefined {
    const css = el.ownerDocument.defaultView!.getComputedStyle(el, `::${pseudo}`)
    if (!css.content || css.content === "none" || css.display === "none" || css.visibility === "hidden" || css.opacity === "0") return
    const url = css.content.match(/^url\(["']?([^"')]+)["']?\)(?:\s*\/.*)?$/)?.[1]
    let asset = localPseudoAsset(url)
    let text = resolvedContent(css.content)
    const marker = pseudo === "marker"
    if (marker && css.content === "normal") {
      const host = el.ownerDocument.defaultView!.getComputedStyle(el)
      const markerUrl = host.listStyleImage?.match(/^url\(["']?([^"')]+)["']?\)$/)?.[1]
      asset = localPseudoAsset(markerUrl)
      const bullet: Record<string, string> = { disc: "•", circle: "◦", square: "▪" }
      text = bullet[host.listStyleType]
      if (/^decimal(?:-leading-zero)?$/.test(host.listStyleType) && el.parentElement?.localName === "ol") {
        const list = el.parentElement as HTMLOListElement
        const items = Array.from(list.children).filter(item => item.localName === "li") as HTMLLIElement[]
        let index = list.reversed && !list.hasAttribute("start") ? items.length : list.start
        for (const item of items) {
          if (item.hasAttribute("value")) index = item.value
          if (item === el) break
          index += list.reversed ? -1 : 1
        }
        text = `${host.listStyleType === "decimal-leading-zero" ? String(index).padStart(2, "0") : index}.`
      }
    }
    if (css.content === "normal" && !marker || (text === undefined && !asset) || pseudoBudget <= 0) return
    if (++visited > maxNodes || depth > maxDepth) throw new Error("页面节点数量或深度超出限制")
    pseudoBudget--
    const style = snapshotStyle(css)
    if (!asset) {
      const background = css.backgroundImage?.match(/^url\(["']?([^"')]+)["']?\)$/)?.[1]
      asset = localPseudoAsset(background)
    }
    let box: CanvasBounds = { ...bounds }
    if (marker) {
      const size = pixels(css.fontSize) || pixels(parentStyle.fontSize) || 14
      const width = Math.max(size, (text?.length ?? 0) * size * 0.58)
      const inside = el.ownerDocument.defaultView!.getComputedStyle(el).listStylePosition === "inside"
      box = { x: parentStyle.direction === "rtl" ? bounds.x + bounds.width - (inside ? width : -3) : bounds.x - (inside ? 0 : width + 3),
        y: bounds.y, width, height: pixels(css.lineHeight) || size * 1.2 }
    } else {
      const doc = el.ownerDocument
      const sample = doc.createElement("span")
      const rule = doc.createElement("style")
      const key = `data-canvas-pseudo-${order}`
      const prior = el.getAttribute(key)
      rule.textContent = `[${key}]::${pseudo}{content:none!important}`
      for (const key of ["display", "position", "top", "right", "bottom", "left", "width", "height", "box-sizing", "vertical-align",
        "margin", "padding", "border", "font", "line-height", "letter-spacing", "white-space", "flex", "align-self", "order", "transform"])
        sample.style.setProperty(key, css.getPropertyValue(key))
      sample.textContent = text ?? ""
      el.setAttribute(key, "")
      try {
        doc.head.append(rule)
        if (pseudo === "after") el.append(sample)
        else el.prepend(sample)
        box = bound(sample.getBoundingClientRect(), offset)
      } finally {
        sample.remove()
        rule.remove()
        if (prior === null) el.removeAttribute(key)
        else el.setAttribute(key, prior)
      }
      if (asset && !box.width && !box.height) {
        const size = pixels(css.fontSize) || 14
        box = { ...box, width: size, height: size }
      }
    }
    if (!box.width || !box.height) return
    if (text) {
      textBudget += text.length
      if (textBudget > maxText) throw new Error("页面文字或节点数量超出限制")
      text = text.slice(0, maxTextPerNode).replace(/[\uD800-\uDBFF]$/, "")
    }
    const painted = asset || style.backgroundColor && !/^(?:transparent|rgba\(0, 0, 0, 0\))$/.test(style.backgroundColor) ||
      [style.borderTopWidth, style.borderBottomWidth, style.borderLeftWidth, style.borderRightWidth].some(value => pixels(value) > 0) ||
      active(style.boxShadow)
    const zIndex = /^(relative|absolute|fixed|sticky)$/.test(style.position) && /^-?\d+$/.test(style.zIndex) ? +style.zIndex : undefined
    const paint = { zIndex, stackingContext: zIndex !== undefined || (style.opacity !== "" && Number(style.opacity) < 1) ||
      active(style.transform) || active(style.filter) }
    const info = { ...identity(), pseudo, name: marker ? "列表标记" : pseudo === "before" ? "前置内容" : "后置内容",
      bounds: box, paint }
    const label: DomSnapshotNode | undefined = text ? { ...info, kind: "text", text, style: textStyleOf(style) } : undefined
    if (!painted && !paint.stackingContext && !/^(absolute|fixed|relative|sticky)$/.test(style.position)) return label
    if (label && ++visited > maxNodes) throw new Error("页面节点数量或深度超出限制")
    return { ...info, kind: "box", style, asset: url ? asset : undefined, backgroundAsset: url ? undefined : asset,
      children: label ? [{ ...label, ...identity(), paint: undefined }] : undefined }
  }

  function semanticHints(el: Element, tag: string): DomSemanticHints | undefined {
    const short = (value?: string | null) => value?.trim().slice(0, 160) || undefined
    const attr = (name: string) => short(el.getAttribute(name))
    const role = attr("role")?.split(/\s+/)[0]?.toLowerCase()
    const control = /^(input|button|select|textarea|meter|output|progress)$/.test(tag)
    const labels = control ? (el as HTMLInputElement).labels : undefined
    const labelId = attr("aria-labelledby")
    const label = labelId?.split(/\s+/).slice(0, 4)
      .map(id => short(el.ownerDocument.getElementById(id)?.textContent)).filter(Boolean).join(" ")
    const hints: DomSemanticHints = {
      ...splitHints?.(el),
      role,
      ariaLabel: attr("aria-label") ?? short(label),
      alt: tag === "img" ? attr("alt") : undefined,
      title: attr("title") ?? (tag === "svg" ? short(el.querySelector("title")?.textContent) : undefined),
      placeholder: control ? attr("placeholder") : undefined,
      inputType: tag === "input" ? (el as HTMLInputElement).type : undefined,
      label: short(labels?.[0]?.textContent),
      headingLevel: /^h[1-6]$/.test(tag) ? Number(tag[1]) : undefined,
      landmark: /^(nav|header|main|footer|aside|form)$/.test(tag) ? tag : undefined,
      button: tag === "button" || role === "button" || undefined,
      link: (tag === "a" && el.hasAttribute("href")) || role === "link" || undefined,
      card: (tag === "article" || el.classList.contains("card") || el.classList.contains("design-card")) || undefined,
      badge: (el.classList.contains("badge") || el.classList.contains("chip") || el.classList.contains("tag")) || undefined
    }
    if (!Object.values(hints).some(Boolean)) return
    for (const value of Object.values(hints)) if (typeof value === "string") referenced(value)
    return hints
  }

  function readTransform(style: Record<string, string>): DomTransform | undefined {
    if (active(style.perspective)) return
    const transform = /^matrix\(([^()]+)\)$/.exec(style.transform ?? "")
    const legacy = transform ? transform[1].split(",").map(Number) : active(style.transform) ? [] : [1, 0, 0, 1, 0, 0]
    if (legacy.length !== 6 || legacy.some(value => !Number.isFinite(value))) return
    const translate = active(style.translate) ? style.translate.trim().split(/\s+/) : []
    const scale = active(style.scale) ? style.scale.trim().split(/\s+/).map(Number) : []
    const rotate = active(style.rotate) ? /^(?:z )?(-?[\d.]+)deg$/.exec(style.rotate) : undefined
    if (translate.length > 2 || translate.some(value => value !== "0" && !/^-?[\d.]+px$/.test(value)) ||
      scale.length > 2 || scale.some(value => value !== -1 && value !== 1) || (active(style.rotate) && !rotate)) return
    const theta = (Number(rotate?.[1]) || 0) * Math.PI / 180
    const sx = scale[0] ?? 1, sy = scale[1] ?? sx
    const ca = Math.cos(theta), sa = Math.sin(theta)
    const [a, b, c, d, x, y] = legacy
    const ax = ca * sx * a - sa * sy * b, ay = sa * sx * a + ca * sy * b
    const bx = ca * sx * c - sa * sy * d, by = sa * sx * c + ca * sy * d
    if (Math.abs(Math.hypot(ax, ay) - 1) > 0.001 || Math.abs(Math.hypot(bx, by) - 1) > 0.001 ||
      Math.abs(ax * bx + ay * by) > 0.001) return
    const flipX = ax * by - ay * bx < 0 && ax < 0
    const flipY = ax * by - ay * bx < 0 && !flipX
    const rotation = Math.atan2(ay * (flipX ? -1 : 1), ax * (flipX ? -1 : 1)) * 180 / Math.PI
    const [originX, originY, originZ] = (style.transformOrigin || "0px 0px").trim().split(/\s+/)
    if (pixels(originZ) !== 0) return
    return { rotation, flipX, flipY, originX: pixels(originX), originY: pixels(originY),
      x: pixels(translate[0]) + ca * sx * x - sa * sy * y, y: pixels(translate[1]) + sa * sx * x + ca * sy * y }
  }

  type Decoration = Pick<CSSStyleDeclaration, "textDecorationLine" | "textDecorationStyle">
  const ancestors = new Map<Element, "clip" | "boundary">()
  const escaped = new Map<Element, DomSnapshotNode[]>()
  const boxes = new WeakMap<Element, CanvasBounds>()
  function walk(el: Element, offset: { x: number; y: number }, depth: number, transformed = false,
    decoration?: Decoration, parentIsLayout = false, inheritedTokens?: Record<string, string>): DomSnapshotNode[] {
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
    const view = el.ownerDocument.defaultView!
    const computed = view.getComputedStyle(el)
    if (computed.display === "none") return []
    const style = snapshotStyle(computed)
    const hasTransform = [style.transform, style.translate, style.rotate, style.scale, style.perspective].some(active)
    const transform = transformBudget > 0 && !transformed && hasTransform && "style" in el && tag !== "iframe"
      ? readTransform(style) : undefined
    if (transform) transformBudget--
    const inline = (el as HTMLElement | SVGElement).style
    const saved = transform ? ["transform", "rotate", "scale", "translate"].map(key =>
      [key, inline.getPropertyValue(key), inline.getPropertyPriority(key)]) : []
    // An identity matrix keeps the containing block for positioned descendants while we measure in local axes.
    for (const [key] of saved) inline.setProperty(key, key === "transform" ? "matrix(1, 0, 0, 1, 0, 0)" : "none", "important")
    try {
      const layers = measure(el, offset, depth, style, transformed || (hasTransform && !transform), decoration, parentIsLayout,
        hasTransform, transform, tokenReferences(el, inheritedTokens))
      if (splitHints && subtree !== el && tag === "dialog" && el.matches(":modal") && layers.length) {
        const backdrop = view.getComputedStyle(el, "::backdrop")
        layers[0].paint = { ...layers[0].paint, topLayer: true }
        if (backdrop.display !== "none" && backdrop.backgroundColor !== "rgba(0, 0, 0, 0)") {
          layers.unshift({ ...identity(), kind: "box", name: "弹窗遮罩",
            sourceOrder: (layers[0].sourceOrder ?? 0) - .5, paint: { topLayer: true },
            bounds: { ...offset, width: view.innerWidth, height: view.innerHeight },
            style: { backgroundColor: backdrop.backgroundColor, position: "fixed", opacity: backdrop.opacity } })
        }
      }
      const siblings = escaped.get(el)
      if (siblings) layers.push(...siblings)
      // Overflow between an out-of-flow box and its containing block does
      // not clip it in Chromium. Keep it outside those clips in the scene too.
      if (ancestors.size && /^(fixed|absolute)$/.test(style.position) && "offsetParent" in el) {
        const parent = (el as HTMLElement).offsetParent
        let escape: Element | undefined
        for (let p = el.parentElement; p && p !== parent; p = p.parentElement) {
          if (ancestors.get(p) === "boundary") break
          if (ancestors.get(p) === "clip") escape = p
        }
        if (escape) {
          const group = escaped.get(escape) ?? []
          group.push(...layers)
          escaped.set(escape, group)
          return []
        }
      }
      return layers
    } finally {
      ancestors.delete(el)
      escaped.delete(el)
      for (const [key, value, priority] of saved) {
        if (value) inline.setProperty(key, value, priority)
        else inline.removeProperty(key)
      }
    }
  }

  function measure(el: Element, offset: { x: number; y: number }, depth: number, style: Record<string, string>,
    transformed: boolean, decoration: Decoration | undefined, parentIsLayout: boolean, hasTransform: boolean, transform?: DomTransform,
    tokenRefs?: Record<string, string>
  ): DomSnapshotNode[] {
    const tag = el.localName
    const view = el.ownerDocument.defaultView!
    const visibility = view.getComputedStyle(el).visibility
    const rect = el.getBoundingClientRect()
    const bounds = bound(rect, offset)
    boxes.set(el, bounds)
    const sensitive = tag === "input" && /^(password|file|hidden)$/.test((el as HTMLInputElement).type)
    if (sensitive && rect.width && rect.height) sensitiveRects.push(bounds)
    if (sensitive && (el as HTMLInputElement).type === "hidden") return []
    if (tag === "br") {
      const layer = visibility === "visible" ? textLayer(el, style, offset, bounds, true) : undefined
      return layer ? [layer] : []
    }
    const positioned = /^(absolute|relative|fixed|sticky)$/.test(style.position)
    const zIndex = (positioned || parentIsLayout) && /^-?\d+$/.test(style.zIndex) ? Number(style.zIndex) : undefined
    const clip = (value: string) => /^(hidden|clip|scroll|auto|overlay)$/.test(value)
    if (tag === "body" && (clip(style.overflowX) || clip(style.overflowY))) {
      // With visible overflow on HTML, BODY overflow applies to the viewport,
      // even when BODY's own in-flow box is just a header or has zero height.
      const root = view.getComputedStyle(el.ownerDocument.documentElement)
      if (root.overflowX === "visible" && root.overflowY === "visible" &&
        root.contain === "none" && style.contain === "none")
        style.overflowX = style.overflowY = "visible"
    }
    // Reparenting across these would lose the ancestor's transform or mask.
    if (hasTransform || parseFloat(style.opacity) < 1 || /\b(paint|layout|strict|content)\b/.test(style.contain) ||
      [style.clipPath, style.maskImage, style.filter, style.backdropFilter].some(active)) ancestors.set(el, "boundary")
    else if (clip(style.overflowX) || clip(style.overflowY)) ancestors.set(el, "clip")
    const paint = {
      zIndex,
      clipX: clip(style.overflowX),
      clipY: clip(style.overflowY),
      generatedContent: /^(div|span|body|b|strong|i|em|small|u|s|del|mark|abbr)$/.test(tag) &&
        ["::before", "::after"].some(pseudo => {
          const content = view.getComputedStyle(el, pseudo).content
          return Boolean(content && content !== "none" && content !== "normal")
        }),
      topLayer: el.hasAttribute("data-design-capture-modal") || el.hasAttribute("data-design-capture-popover"),
      stackingContext: hasTransform || (style.opacity !== "" && Number(style.opacity) < 1) ||
        zIndex !== undefined || /^(fixed|sticky)$/.test(style.position) || style.isolation === "isolate" ||
        /\b(paint|layout|strict|content)\b/.test(style.contain) || /\b(opacity|transform|filter|perspective)\b/.test(style.willChange) ||
        Boolean(style.mixBlendMode && style.mixBlendMode !== "normal") || [style.filter, style.backdropFilter, style.clipPath, style.maskImage]
          .some(value => value && value !== "none")
    }
    const grid = /^(inline-)?grid$/.test(style.display)
    const declared = grid && "computedStyleMap" in el ? el.computedStyleMap() : undefined
    const metadata = {
      ...identity(), tag, paint, transform, tokenRefs,
      layout: { display: style.display, position: style.position,
        gridColumns: declared?.get("grid-template-columns")?.toString().slice(0, 2048),
        gridRows: declared?.get("grid-template-rows")?.toString().slice(0, 2048) },
      layoutBounds: transformed ? undefined : bounds,
      semanticHints: semanticHints(el, tag)
    }
    const children: DomSnapshotNode[] = []
    if (tag === "svg") {
      const copy = el.cloneNode(true) as Element
      const allowed =
        /^(id|gradientUnits|gradientTransform|spreadMethod|fx|fy|fr|offset|stop-color|stop-opacity|xmlns|viewBox|preserveAspectRatio|width|height|x|y|cx|cy|r|rx|ry|x1|x2|y1|y2|points|d|fill|stroke|fill-rule|stroke-width|stroke-linecap|stroke-linejoin|opacity|fill-opacity|stroke-opacity|transform)$/
      copy.querySelectorAll("title,desc").forEach(part => part.remove())
      const elements = copy.querySelectorAll("*")
      let svg: string | undefined
      let rasterSvg: string | undefined
      if (
        elements.length <= 500 &&
        !Array.from(elements).some(
          (element) =>
            !/^(svg|g|path|rect|circle|ellipse|line|polyline|polygon|defs|linearGradient|radialGradient|stop|use|symbol|clipPath|mask|pattern)$/.test(element.localName)
        )
      ) {
        const complex = Array.from(elements).some(part => /^(svg|use|symbol|clipPath|mask|pattern)$/.test(part.localName))
        const originals = Array.from(el.querySelectorAll("*")).filter(part => !part.closest("title,desc"))
        const gradients = new Set(originals.filter(part => /^(linearGradient|radialGradient|clipPath|mask|pattern)$/.test(part.localName))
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
        let needsRaster = complex
        for (const [index, part] of [copy, ...Array.from(elements)].entries()) {
          const paint = view.getComputedStyle(index ? originals[index - 1] : el)
          for (const attr of Array.from(part.attributes))
            if (!((attr.name === "href" || attr.name === "xlink:href") && /^#[\w.-]{1,128}$/.test(attr.value)) &&
              (!(allowed.test(attr.name) || /^(maskUnits|maskContentUnits|clipPathUnits|patternUnits|patternContentUnits|patternTransform)$/.test(attr.name)) || /url\(|[<>]/i.test(attr.value)))
              part.removeAttribute(attr.name)
          if (part.localName === "stop") {
            part.setAttribute("stop-color", paint.stopColor)
            part.setAttribute("stop-opacity", paint.stopOpacity)
          } else if (!/^(defs|linearGradient|radialGradient)$/.test(part.localName)) {
            part.setAttribute("fill", localPaint(paint.fill))
            part.setAttribute("stroke", localPaint(paint.stroke))
            if (paint.strokeWidth) part.setAttribute("stroke-width", paint.strokeWidth)
            if (index && paint.opacity && paint.opacity !== "1") part.setAttribute("opacity", paint.opacity)
            for (const attr of ["clip-path", "mask"]) {
              const value = localPaint(paint.getPropertyValue(attr))
              if (value.startsWith("url(#")) {
                part.setAttribute(attr, value)
                needsRaster = true
              }
            }
          }
        }
        copy.setAttribute("xmlns", "http://www.w3.org/2000/svg")
        copy.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink")
        copy.removeAttribute("opacity")
        copy.setAttribute("width", String(rect.width))
        copy.setAttribute("height", String(rect.height))
        const source = copy.outerHTML
        if (source.length <= 128_000) {
          if (needsRaster) rasterSvg = referenced(source)
          else svg = referenced(source)
        }
      }
      return visibility === "visible" && rect.width && rect.height
        ? [{ ...metadata, kind: "svg", name: "SVG", bounds, style, svg, rasterSvg }] : []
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
          return [{ ...metadata, kind: "box", name: "嵌入页面", bounds, style, assetMissing: true }]
        const body = frame.contentDocument.body
        children.push(
          ...walk(
            body,
            { x: bounds.x + frame.clientLeft, y: bounds.y + frame.clientTop },
            depth + 1,
            transformed
          )
        )
        style.overflowX = style.overflowY = "hidden"
        paint.clipX = paint.clipY = true
      } catch {
        return [{ ...metadata, kind: "box", name: "嵌入页面", bounds, style, assetMissing: true }]
      }
    } else if (!/^(input|textarea|select)$/.test(tag)) {
      const textDecoration = style.textDecorationLine && style.textDecorationLine !== "none"
        ? { textDecorationLine: style.textDecorationLine, textDecorationStyle: style.textDecorationStyle }
        : decoration
      const textStyle = textDecoration ? { ...style, ...textDecoration } : style
      const capturePseudo = visibility === "visible" && pseudoBudget > 0 && el.namespaceURI === "http://www.w3.org/1999/xhtml"
      if (capturePseudo) {
        for (const pseudo of style.display === "list-item" ? ["marker", "before"] as const : ["before"] as const) {
          const generated = pseudoLayer(el, pseudo, offset, bounds, style, depth + 1)
          if (generated) children.push(generated)
        }
      }
      const isLayout = /^(inline-)?(flex|grid)$/.test(style.display) || (style.display === "contents" && parentIsLayout)
      for (const child of el.childNodes) {
        if (child.nodeType === 1)
          children.push(...walk(child as Element, offset, depth + 1, transformed, textDecoration, isLayout, tokenRefs))
        if (child.nodeType === 3 && visibility === "visible") {
          const layer = textLayer(child, textStyle, offset, bounds, false, tokenRefs)
          if (layer) children.push(layer)
        }
      }
      if (capturePseudo) {
        const generated = pseudoLayer(el, "after", offset, bounds, style, depth + 1)
        if (generated) children.push(generated)
      }
    }
    if (
      visibility !== "visible" ||
      style.display === "contents" ||
      ((!rect.width || !rect.height) && !(children.length && (paint.clipX || paint.clipY || paint.stackingContext)))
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
        try { assetUrl = new URL(url[1] ?? url[2] ?? url[3], el.ownerDocument.baseURI).href }
        catch { /* Invalid CSS URL */ }
      }
      backgroundAssets.push(referenced(assetUrl ?? undefined) ?? null)
      start = index + 1
    }
    return [
      {
        ...metadata,
        kind: "box",
        name: tag,
        bounds,
        style,
        children,
        asset: referenced(asset),
        intrinsicSize: img?.naturalWidth && img.naturalHeight ? { width: img.naturalWidth, height: img.naturalHeight } : undefined,
        backgroundAssets,
        rasterized: img?.hasAttribute("data-design-capture-canvas") || undefined,
        assetMissing: el.hasAttribute("data-design-canvas-embedded-placeholder") || el.hasAttribute("data-design-canvas-shadow-placeholder") || undefined,
        control: controlState(el, bounds, style, sensitive),
        tableCell: /^(td|th)$/.test(tag) ? { columnSpan: (el as HTMLTableCellElement).colSpan, rowSpan: (el as HTMLTableCellElement).rowSpan } : undefined
      }
    ]
  }
  const body = document.body
  if (!body) throw new Error("页面没有正文")
  collectCustomProperties()
  const children = walk(subtree ?? body, { x: 0, y: 0 }, 0, false, undefined, false, tokenReferences(document.documentElement))

  // The canvas has no scrollbars inside frames. Unfold the captured site's
  // main scroll surface, keeping small lists and intentional CSS masks intact.
  // Grow measured boxes only, so vh units, sticky headers and text never reflow.
  function pageBounds(doc: Document, width: number, height: number): CanvasBounds {
    const root = doc.documentElement
    const page = {
      x: 0, y: 0, width,
      height: Math.min(32_000, Math.max(height, root.scrollHeight, doc.body.scrollHeight))
    }
    if (!doc.querySelector?.('meta[name="design-capture"][content="static"]')) return page
    const scrolls = (value: string) => /^(auto|scroll|overlay)$/.test(value)
    const rootStyle = doc.defaultView!.getComputedStyle(root)
    const overflow = rootStyle.overflowX === "visible" ? doc.defaultView!.getComputedStyle(doc.body).overflowX : rootStyle.overflowX
    if (overflow === "visible" || scrolls(overflow)) page.width = Math.min(32_000, Math.max(width, root.scrollWidth))
    for (const el of doc.elementsFromPoint(width / 2, height / 2)) {
      if (!boxes.has(el) || el === doc.scrollingElement || el.closest("textarea,select,dialog,[popover]")) continue
      const rect = el.getBoundingClientRect()
      if (rect.width < width * 0.6 || rect.height < height / 2 || rect.top < -2 ||
        Math.abs(rect.bottom - root.clientHeight) > 16) continue
      let left = 0, dx = 0, dy = 0
      if (el.localName === "iframe") {
        const child = (el as HTMLIFrameElement).contentDocument
        if (!child?.body || !boxes.has(child.body)) continue
        const nested = pageBounds(child, el.clientWidth, el.clientHeight)
        left = nested.x
        dx = nested.x + nested.width - el.clientWidth
        dy = nested.height - el.clientHeight
      } else {
        const css = doc.defaultView!.getComputedStyle(el)
        if (!scrolls(css.overflowX) && !scrolls(css.overflowY)) continue
        // Scrollbar gutters consume clientWidth/Height on Windows. They are
        // absent on the canvas, so only add the content beyond the padding box.
        if (scrolls(css.overflowX))
          dx = el.scrollWidth + pixels(css.borderLeftWidth) + pixels(css.borderRightWidth) - rect.width
        if (scrolls(css.overflowY))
          dy = el.scrollHeight + pixels(css.borderTopWidth) + pixels(css.borderBottomWidth) - rect.height
      }
      // A centered, minimum-width desktop shell can start left of the
      // viewport. scrollWidth alone misses that half of the overflow.
      const centered = rect.left < 0 && rect.right > width && Math.abs(rect.left + rect.right - width) <= 2
      const origin = Math.min(0, (centered ? rect.left : 0) + left)
      dx = Math.max(0, Math.min(dx, 32_000 + origin - rect.right))
      dy = Math.max(0, Math.min(dy, 32_000 - rect.bottom))
      if (dx < 1 && dy < 1 && !origin) continue
      for (let p: Element | null = el; p; p = p.parentElement) {
        const parent = boxes.get(p)
        if (!parent) continue
        const outer = p.getBoundingClientRect()
        // Only enlarge enclosing page boxes, never an unrelated toolbar
        // through which a fixed-position scroll surface escaped.
        if (outer.height < rect.height - 2 || outer.width < Math.min(width, rect.width) - 16) continue
        const extraLeft = Math.max(0, outer.left - (rect.left + left))
        const extraRight = Math.max(0, rect.right + dx - outer.right)
        parent.x -= extraLeft
        parent.width += extraLeft + extraRight
        parent.height += Math.max(0, rect.bottom + dy - outer.bottom)
      }
      page.x = origin
      page.width = Math.min(32_000, Math.max(page.width, rect.right + dx) - origin)
      page.height = Math.min(32_000, Math.max(page.height, rect.bottom + dy))
      break
    }
    return page
  }
  const bounds = pageBounds(document, innerWidth, innerHeight)
  return { schemaVersion: 1, viewport: { width: innerWidth, height: innerHeight },
    title: document.title.trim().slice(0, 160), bounds, children, sensitiveRects, customProperties }
}
