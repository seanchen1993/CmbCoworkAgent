import { DOMParser } from "@xmldom/xmldom"

const namespaces = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships"
]

function invalid(): never {
  throw new Error("无法解析 Word 文档，图片关联或文档结构可能已损坏")
}

function xml(bytes: Buffer) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  if (/<!DOCTYPE|<!ENTITY|\0/i.test(source)) invalid()
  return new DOMParser({
    errorHandler: { warning: invalid, error: invalid, fatalError: invalid }
  }).parseFromString(source, "application/xml")
}

const hiddenWord = "Word 包含隐藏文字或图片，请移除隐藏内容后重新选择。"

function assertVisible(element: Element) {
  const name = element.localName
  if (name === "vanish" || name === "webHidden" || name === "specVanish") {
    const values = Array.from(element.attributes).filter(a => a.localName === "val")
    if (values.length !== 1 || !/^(?:false|0|off)$/iu.test(values[0].value))
      throw new Error(hiddenWord)
  }
  if (name === "docPr" || name === "cNvPr" || name === "shape" || name === "group") {
    for (const attr of Array.from(element.attributes)) {
      if ((attr.localName === "hidden" && !/^(?:false|0|off)$/iu.test(attr.value)) ||
          (attr.localName === "style" && /(?:visibility\s*:\s*hidden|display\s*:\s*none)/iu.test(attr.value)))
        throw new Error(hiddenWord)
    }
  }
}

// Style inheritance and note text can affect the converted body. Do not try
// to reconstruct Word's rendering or renumber images around hidden content.
function checkWordPart(bytes: Buffer) {
  const doc = xml(bytes)
  // Only the main body has a drawing event proof. Mammoth may also
  // render notes inline, so never silently use their fallback branches.
  if (doc.getElementsByTagNameNS("*", "AlternateContent").length)
    throw new Error("Word 附属内容存在无法核实的兼容版本，请另存为 PDF 后重试。")
  for (const element of Array.from(doc.getElementsByTagName("*"))) assertVisible(element)
  return doc
}

// Follow Mammoth's package and main-document part selection. Only the
// canonical body is supported by our position proof. Styles and notes may
// have non-default names, so check every declared target as well as fallbacks.
function checkWordParts(files: Map<string, Buffer>, relationships: Element[]) {
  const root = files.get("_rels/.rels")
  if (root) {
    for (const rel of Array.from(checkWordPart(root).getElementsByTagNameNS("*", "Relationship"))) {
      if (rel.getAttribute("Type")?.endsWith("/officeDocument") &&
          !/^\/?word\/document\.xml$/u.test(rel.getAttribute("Target") ?? "")) invalid()
    }
  }
  const names = ["styles", "stylesWithEffects", "comments", "footnotes", "endnotes", "numbering"]
  const targets = new Set(names.map(name => "word/" + name + ".xml"))
  for (const rel of relationships) {
    if (!names.some(name => rel.getAttribute("Type")?.endsWith("/" + name))) continue
    const path = rel.getAttribute("Target") ?? ""
    const target = path.startsWith("/") ? path.slice(1) : "word/" + path
    if (rel.getAttribute("TargetMode") === "External" || !target.startsWith("word/") ||
        !target.endsWith(".xml") || !files.has(target)) invalid()
    targets.add(target)
  }
  for (const target of targets) {
    const bytes = files.get(target)
    if (bytes) checkWordPart(bytes)
  }
}

/** Mammoth omits some malformed drawings silently. Verify the order of its events
 * against body references before assigning any original figure numbers. */
export function wordDrawingParts(document: Buffer, rels?: Buffer, files?: Map<string, Buffer>, linkedImagePlaceholders = false,
  onDrawing?: (index: number, path: string, element: Element) => void) {
  const parts = new Map<string, string>()
  const ids = new Set<string>()
  const doc = rels && (files ? checkWordPart(rels) : xml(rels))
  const relationships = doc ? Array.from(doc.getElementsByTagNameNS("*", "Relationship")) : []
  if (files) checkWordParts(files, relationships)
  if (rels) {
    for (const rel of relationships) {
      const id = rel.getAttribute("Id")
      if (!id || ids.has(id)) invalid()
      ids.add(id)
      if (!namespaces.some((ns) => rel.getAttribute("Type") === ns + "/image")) continue
      const target = rel.getAttribute("Target") ?? ""
      const mode = rel.getAttribute("TargetMode")
      if (linkedImagePlaceholders && mode?.toLowerCase() === "external") {
        parts.set(id, "")
        continue
      }
      const part = target.startsWith("/") ? target.slice(1) : "word/" + target
      if (
        (mode && mode.toLowerCase() !== "internal") ||
        !/^word\/media\/[^/\\:#?%]+$/.test(part) ||
        part.endsWith("/.") ||
        part.endsWith("/..")
      )
        invalid()
      parts.set(id, part)
    }
  }
  const expected: string[] = []
  const visit = (element: Element, depth: number) => {
    if (depth > 256) invalid()
    if (files) assertVisible(element)
    const name = element.localName
    const start = expected.length
    if (name === "AlternateContent") {
      // The converter renders Fallback. Verify every Choice represents the same
      // number of objects so an absent fallback cannot shift later positions.
      // Equal counts do not prove equal pixels or text. On-demand reads
      // cannot choose a Word compatibility profile on the user's behalf.
      let branchContent: string | undefined
      let choices: number | undefined
      let fallback: Element | undefined
      for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType !== 1) continue
        const branch = child as Element
        if (files) {
          if (branch.getElementsByTagNameNS("*", "AlternateContent").length) invalid()
          const content = Array.from(branch.childNodes, node => node.toString()).join("")
          if (branchContent !== undefined && branchContent !== content)
            throw new Error("Word 兼容版内容不一致，无法确认正文和图片，请另存为 PDF 后重试。")
          branchContent = content
        }
        if (branch.localName === "Fallback" && !fallback) fallback = branch
        else if (branch.localName === "Choice") {
          visit(branch, depth + 1)
          const count = expected.length - start
          if (choices !== undefined && choices !== count) invalid()
          choices = count
          expected.length = start
        } else invalid()
      }
      if (files && (choices === undefined || !fallback)) invalid()
      if (fallback) visit(fallback, depth + 1)
      if (choices !== undefined && choices !== expected.length - start) invalid()
      return
    }
    if (name === "blip" || name === "imagedata") {
      const key = name === "blip" ? "embed" : "id"
      const id = namespaces.map((ns) => element.getAttributeNS(ns, key)).find(Boolean)
      const path = id && parts.get(id)
      const linked = namespaces.some((ns) => element.hasAttributeNS(ns, "link"))
      if (linkedImagePlaceholders && (linked || (id && path === ""))) expected.push("")
      else {
        if (!path) invalid()
        onDrawing?.(expected.length, path, element)
        expected.push(path)
      }
    }
    for (let child = element.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== 1) continue
      visit(child as Element, depth + 1)
    }
    const picture = name === "pic" && element.namespaceURI?.endsWith("/picture")
    const declared = name === "graphicData" && element.getAttribute("uri")?.endsWith("/picture")
    if ((picture || declared) && expected.length !== start + 1) invalid()
  }
  visit(xml(document).documentElement, 0)
  return expected
}
