import { parseFragment } from "parse5"
import { CodegenError } from "./design-codegen"

const svgTags = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "defs",
  "title",
  "desc",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "pattern",
  "symbol",
  "use",
  "text",
  "tspan",
  "filter",
  "feblend",
  "fegaussianblur",
  "feoffset",
  "fecolormatrix",
  "fecomposite",
  "feflood",
  "femerge",
  "femergenode",
  "fedropshadow"
])

export function validateCodegenSvg(text: string): void {
  const fail = () => {
    throw new CodegenError("INVALID_INPUT", "SVG contains unsupported active content")
  }
  if (/<!|<\?(?!xml\s)/i.test(text)) fail()
  const fragment = parseFragment(text.replace(/^\s*<\?xml[^?]*\?>/i, ""))
  const roots = fragment.childNodes.filter(
    (node) => node.nodeName !== "#text" || ("value" in node && node.value.trim())
  )
  if (roots.length !== 1 || !("tagName" in roots[0]) || roots[0].tagName !== "svg") fail()
  const pending = [...roots]
  while (pending.length) {
    const node = pending.pop()!
    if (!("tagName" in node)) continue
    if (
      !svgTags.has(node.tagName.toLowerCase()) ||
      node.namespaceURI !== "http://www.w3.org/2000/svg"
    )
      fail()
    for (const attr of node.attrs) {
      const key = attr.name.toLowerCase()
      if (key.startsWith("on") || key === "style" || key === "src") fail()
      if (key === "href" && !/^#[\w.-]+$/.test(attr.value)) fail()
      if (/url\s*\(/i.test(attr.value) && !/^url\(\s*#[\w.-]+\s*\)$/i.test(attr.value)) fail()
    }
    pending.push(...node.childNodes)
  }
}

export function codegenImageMime(bytes: Uint8Array): string | undefined {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))
  if (bytes.byteLength >= 24 && bytes[0] === 137 && ascii(1, 8) === "PNG\r\n\u001a\n")
    return "image/png"
  if (bytes.byteLength >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg"
  if (bytes.byteLength >= 13 && /^GIF8[79]a$/.test(ascii(0, 6))) return "image/gif"
  if (bytes.byteLength >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP")
    return "image/webp"
  if (bytes.byteLength >= 16 && ascii(4, 8) === "ftyp" && /^avi[fs]$/.test(ascii(8, 12)))
    return "image/avif"
  return undefined
}
