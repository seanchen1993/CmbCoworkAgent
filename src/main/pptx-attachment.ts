import { posix } from "node:path"
import { presentationImageNotice } from "../shared/file-attachment"
import { crc32, inflateRawSync } from "node:zlib"
import { DOMParser } from "@xmldom/xmldom"
import type AdmZip from "adm-zip"
import { MAX_DOCUMENT_PAGES, type PagedDocument, UnreadableDocument } from "./paged-document"

const office = "http://schemas.openxmlformats.org/"
const strict = "http://purl.oclc.org/ooxml/"
const slides = [office + "presentationml/2006/main", strict + "presentationml/main"]
const drawing = [office + "drawingml/2006/main", strict + "drawingml/main"]
const rels = [office + "officeDocument/2006/relationships", strict + "officeDocument/relationships"]
const packages = [office + "package/2006/relationships", strict + "package/relationships"]
const contentTypes = [office + "package/2006/content-types", strict + "package/content-types"]
const presentationType =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"

function invalid(): never {
  throw new UnreadableDocument("PPTX 部件无效")
}

function children(node: Element) {
  return Array.from(node.childNodes).filter((n): n is Element & ChildNode => n.nodeType === 1)
}

function is(node: Element, namespaces: string[], name: string) {
  return namespaces.includes(node.namespaceURI ?? "") && node.localName === name
}

function child(node: Element, name: string) {
  return children(node).find((e) => is(e, slides, name))
}

function reference(node: Element, key: string) {
  return rels.map((ns) => node.getAttributeNS(ns, key)).find(Boolean) ?? ""
}

// Read only referenced parts, not thumbnails, notes or unused media. Charge repeat inflations too.
class Parts {
  private remaining = 64 * 1024 * 1024

  constructor(private zip: AdmZip) {
    const names = new Set<string>()
    for (const entry of zip.getEntries()) {
      const name = entry.entryName
      if (
        names.has(name) ||
        /[\\:]|^(?:\/|\.\.\/)/.test(name) ||
        name.includes("\0") ||
        name === ".." ||
        posix.normalize(name) !== name
      )
        invalid()
      names.add(name)
    }
  }

  read(part: string, xml = false): Buffer {
    const entry = this.zip.getEntry(part)
    if (!entry) invalid()
    const { size, method, crc, flags } = entry.header
    if ((xml && size > 4 * 1024 * 1024) || (this.remaining -= size) < 0)
      throw new Error("PPTX 单个 XML 超过 4 MiB 或累计读取超过 64 MiB")
    if (flags & 1 || (method !== 0 && method !== 8)) invalid()
    let data: Buffer
    try {
      const compressed = entry.getCompressedData()
      data =
        method === 0
          ? compressed
          : inflateRawSync(compressed, { maxOutputLength: Math.max(1, size) })
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE")
        throw new Error("PPTX 解压长度超过声明上限", { cause })
      invalid()
    }
    if (data.length !== size || crc32(data) !== crc) invalid()
    return data
  }

  xml(part: string, name: string, ns = slides) {
    const bytes = this.read(part, true)
    try {
      const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      if (/<!DOCTYPE|<!ENTITY|\0/i.test(source)) invalid()
      // Bound DOM allocations before giving the document to xmldom.
      let tokens = 0
      const boundary = /[<=]/g
      while (boundary.test(source)) {
        if (++tokens > 60_000) throw new RangeError()
      }
      const doc = new DOMParser({ errorHandler: invalid }).parseFromString(
        source,
        "application/xml"
      )
      if (!doc.documentElement || !is(doc.documentElement, ns, name)) invalid()
      return doc.documentElement
    } catch (error) {
      if (error instanceof RangeError) throw new Error("PPTX XML 节点数或层级超过上限")
      invalid()
    }
  }

  checkPresentation() {
    const types = this.xml("[Content_Types].xml", "Types", contentTypes)
    const main = children(types).filter(
      (node) =>
        is(node, contentTypes, "Override") &&
        node.getAttribute("PartName") === "/ppt/presentation.xml"
    )
    if (main.length !== 1 || main[0].getAttribute("ContentType") !== presentationType) invalid()
    const root = this.xml("_rels/.rels", "Relationships", packages)
    const links = children(root).filter(
      (node) =>
        is(node, packages, "Relationship") &&
        rels.some((ns) => node.getAttribute("Type") === ns + "/officeDocument")
    )
    if (
      links.length !== 1 ||
      !/^\/?ppt\/presentation\.xml$/.test(links[0].getAttribute("Target") ?? "") ||
      !["", "Internal"].includes(links[0].getAttribute("TargetMode") ?? "")
    )
      invalid()
  }

  links(source: string, kind: "slide" | "image") {
    const part = posix.join(posix.dirname(source), "_rels", posix.basename(source) + ".rels")
    const targets = new Map<string, string>()
    if (!this.zip.getEntry(part)) return targets
    const used = new Set<string>()
    for (const link of children(this.xml(part, "Relationships", packages))) {
      if (!is(link, packages, "Relationship")) invalid()
      const id = link.getAttribute("Id")
      if (!id || used.has(id)) invalid()
      used.add(id)
      const mode = link.getAttribute("TargetMode")
      if (mode && mode !== "Internal") continue
      if (!rels.some((ns) => link.getAttribute("Type") === ns + "/" + kind)) continue
      const target = link.getAttribute("Target") ?? ""
      // OPC targets may be absolute or relative to the slide, never arbitrary ZIP paths.
      const match =
        kind === "slide"
          ? /^(?:\/ppt\/)?slides\/([^/\\:%?#]+\.xml)$/.exec(target)
          : /^(?:\/ppt\/|\.\.\/)media\/([^/\\:%?#]+\.[a-z0-9]+)$/i.exec(target)
      if (match) targets.set(id, (kind === "slide" ? "ppt/slides/" : "ppt/media/") + match[1])
    }
    return targets
  }
}

function hidden(node: Element) {
  const nv = children(node).find(
    (e) => slides.includes(e.namespaceURI ?? "") && /^nv.*Pr$/.test(e.localName)
  )
  const value = nv && child(nv, "cNvPr")?.getAttribute("hidden")
  return value && !/^(?:0|false)$/i.test(value.trim())
}

function imageType(file: string) {
  if (/\.png$/i.test(file)) return "image/png"
  if (/\.jpe?g$/i.test(file)) return "image/jpeg"
  if (/\.webp$/i.test(file)) return "image/webp"
  return undefined
}

function matchingImageType(data: Buffer, mime: string) {
  const signature = data.toString("latin1", 0, 12)
  if (mime === "image/png") return signature.startsWith("\x89PNG\r\n\x1a\n")
  if (mime === "image/jpeg") return signature.startsWith("\xff\xd8\xff")
  return /^RIFF....WEBP$/s.test(signature)
}

async function readSlide(
  tree: Element,
  links: Map<string, string>,
  parts: Parts,
  out: PagedDocument
) {
  async function visit(node: Element, depth: number) {
    if (depth > 64) throw new Error("PPTX 形状嵌套超过上限")
    const name = node.localName
    if (slides.includes(node.namespaceURI ?? "")) {
      if (
        !["sp", "pic", "graphicFrame", "grpSp", "cxnSp", "txBody", "blipFill", "spPr"].includes(
          name
        )
      )
        return
      if (hidden(node)) return
    } else if (drawing.includes(node.namespaceURI ?? "")) {
      if (name === "t") {
        if (children(node).length) invalid()
        out.append(node.textContent ?? "", true)
        return
      }
      if (name === "blip") {
        const file = !reference(node, "link") && links.get(reference(node, "embed"))
        const mime = file && imageType(file)
        if (!file || !mime) {
          out.images.omit("幻灯片图片格式或链接不支持")
          return
        }
        let failure: unknown
        await out.figure(mime, async () => {
          try {
            const data = parts.read(file)
            if (!matchingImageType(data, mime)) invalid()
            return data
          } catch (error) {
            // A broken image may be omitted. Never swallow a document-wide resource limit.
            if (!(error instanceof UnreadableDocument)) failure = error
            throw error
          }
        })
        if (failure) throw failure
        return
      }
      if (name === "br") out.append("\n")
      if (
        ![
          "p",
          "r",
          "fld",
          "blipFill",
          "graphic",
          "graphicData",
          "tbl",
          "tr",
          "tc",
          "txBody"
        ].includes(name)
      )
        return
    } else {
      if (name === "chart" || name === "relIds") out.images.omit("幻灯片图表无法渲染")
      return
    }
    for (const element of children(node)) await visit(element, depth + 1)
    if (name === "p") out.append("\n")
  }

  for (const element of children(tree)) await visit(element, 0)
}

export async function parsePptx(zip: AdmZip, out: PagedDocument) {
  const parts = new Parts(zip)
  parts.checkPresentation()
  const main = "ppt/presentation.xml"
  const ids = child(parts.xml(main, "presentation"), "sldIdLst")
  if (!ids) invalid()
  const links = parts.links(main, "slide")
  const seen = new Set<string>()
  let index = 0
  for (const id of children(ids)) {
    out.check()
    if (!is(id, slides, "sldId")) invalid()
    if (++index > MAX_DOCUMENT_PAGES) {
      out.page(index, "张幻灯片")
      break
    }
    const path = links.get(reference(id, "id"))
    if (!path || seen.has(path)) invalid()
    seen.add(path)
    const slide = parts.xml(path, "sld")
    const show = slide.getAttribute("show")
    if (show && !/^(?:1|true)$/i.test(show.trim())) continue
    const body = child(slide, "cSld")
    const tree = body && child(body, "spTree")
    if (!tree) invalid()
    if (hidden(tree)) continue
    out.page(index, "张幻灯片")
    await readSlide(tree, parts.links(path, "image"), parts, out)
  }
  if (out.images.count) out.notices.add(presentationImageNotice)
}
