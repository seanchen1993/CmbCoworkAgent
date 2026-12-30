import { posix } from "node:path"
import { MAX_ATTACHMENT_IMAGE_BYTES } from "../shared/file-attachment"
import { inflateRawSync } from "node:zlib"
import { computeCrc32 as crc32 } from "./zip-crc32"
import { DOMParser } from "@xmldom/xmldom"
import type AdmZip from "adm-zip"
import { MAX_DOCUMENT_PAGES, UnreadableDocument } from "./paged-document"

const office = "http://schemas.openxmlformats.org/"
const strict = "http://purl.oclc.org/ooxml/"
const slides = [office + "presentationml/2006/main", strict + "presentationml/main"]
const drawing = [office + "drawingml/2006/main", strict + "drawingml/main"]
const charts = [office + "drawingml/2006/chart", strict + "drawingml/chart"]
const diagrams = [office + "drawingml/2006/diagram", strict + "drawingml/diagram"]
const diagramShapes = ["http://schemas.microsoft.com/office/drawing/2008/diagram"]
const diagramDrawing = "http://schemas.microsoft.com/office/2007/relationships/diagramDrawing"
const rels = [office + "officeDocument/2006/relationships", strict + "officeDocument/relationships"]
const packages = [office + "package/2006/relationships", strict + "package/relationships"]
const contentTypes = [office + "package/2006/content-types", strict + "package/content-types"]
// All four packages use the same static slide parts. Never follow VBA or OLE links.
const presentationTypes = new Set([
  "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml",
  "application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml",
  "application/vnd.ms-powerpoint.slideshow.macroEnabled.main+xml"
])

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

type VerifiedRead = (entry: ReturnType<AdmZip["getEntries"]>[number]) => Buffer

// Read only referenced parts, not thumbnails, notes or unused media. Charge repeat inflations too.
class Parts {
  private remaining = 64 * 1024 * 1024

  constructor(
    private zip: AdmZip,
    private verifiedRead?: VerifiedRead
  ) {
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

  hasPart(part: string) {
    const entry = this.zip.getEntry(part)
    return !!entry && !entry.isDirectory && entry.header.size > 0
  }

  read(part: string, xml = false): Buffer {
    const entry = this.zip.getEntry(part)
    if (!entry) invalid()
    const { size, method, crc, flags } = entry.header
    if ((xml && size > 4 * 1024 * 1024) || (this.remaining -= size) < 0)
      throw new Error("PPTX 单个 XML 超过 4 MiB 或累计读取超过 64 MiB")
    if (flags & 1 || (method !== 0 && method !== 8)) invalid()
    if (this.verifiedRead) {
      if (!xml && size > MAX_ATTACHMENT_IMAGE_BYTES) invalid()
      return this.verifiedRead(entry)
    }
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
    if (main.length !== 1 || !presentationTypes.has(main[0].getAttribute("ContentType") ?? ""))
      invalid()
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

  links(source: string) {
    const part = posix.join(posix.dirname(source), "_rels", posix.basename(source) + ".rels")
    const targets = {
      slide: new Map<string, string>(),
      image: new Map<string, string>(),
      chart: new Map<string, string>(),
      diagram: new Map<string, string>(),
      drawing: new Map<string, string>()
    }
    if (!this.zip.getEntry(part)) return targets
    const used = new Set<string>()
    for (const link of children(this.xml(part, "Relationships", packages))) {
      if (!is(link, packages, "Relationship")) invalid()
      const id = link.getAttribute("Id")
      if (!id || used.has(id)) invalid()
      used.add(id)
      const mode = link.getAttribute("TargetMode")
      if (mode && mode !== "Internal") continue
      const type = link.getAttribute("Type")
      const hasType = (kind: string) => rels.some((ns) => type === ns + "/" + kind)
      const target = link.getAttribute("Target") ?? ""
      // OPC targets may be absolute or relative to the slide, never arbitrary ZIP paths.
      const slide = /^(?:\/ppt\/)?slides\/([^/\\:%?#]+\.xml)$/.exec(target)
      if (slide && hasType("slide")) targets.slide.set(id, "ppt/slides/" + slide[1])
      const media = /^(?:\/ppt\/|\.\.\/)media\/([^/\\:%?#]+\.[a-z0-9]+)$/i.exec(target)
      if (media && hasType("image")) targets.image.set(id, "ppt/media/" + media[1])
      const xml = /^(?:\/ppt\/|\.\.\/)((charts|diagrams)\/[^/\\:%?#]+\.xml)$/.exec(target)
      if (!xml) continue
      if (xml[2] === "charts") {
        if (hasType("chart")) targets.chart.set(id, "ppt/" + xml[1])
      } else if (hasType("diagramData")) targets.diagram.set(id, "ppt/" + xml[1])
      else if (type === diagramDrawing) targets.drawing.set(id, "ppt/" + xml[1])
    }
    return targets
  }
}

function hidden(node: Element, ns = slides) {
  const nv = children(node).find(
    (e) => ns.includes(e.namespaceURI ?? "") && /^nv.*Pr$/.test(e.localName)
  )
  const value =
    nv &&
    children(nv)
      .find((e) => is(e, ns, "cNvPr"))
      ?.getAttribute("hidden")
  return value && !/^(?:0|false)$/i.test(value.trim())
}

export function imageType(file: string) {
  if (/\.png$/i.test(file)) return "image/png"
  if (/\.jpe?g$/i.test(file)) return "image/jpeg"
  if (/\.webp$/i.test(file)) return "image/webp"
  return undefined
}

export interface PresentationVisitor {
  check(): void
  verifyDrawings: boolean
  countPages?(count: number): void
  skippedPage?(index: number): void
  page(index: number): void
  text(value: string): void
  breakLine(): void
  open?(element: string): void
  close(element: string): void
  chart(): void
  image(target: string | undefined, parts: Parts): Promise<void>
}

function nested(parent: Element, ns: string[], name: string) {
  return children(parent).filter((el) => is(el, ns, name))
}

// Walk only the drawing's text runs. textContent on an entire chart also
// includes workbook formulas, extension data and filtered-out series.
function paragraphs(body: Element): string[] {
  return nested(body, drawing, "p").map((p) =>
    children(p)
      .map((run) => {
        if (is(run, drawing, "br")) return "\n"
        if (!is(run, drawing, "r") && !is(run, drawing, "fld")) return ""
        return nested(run, drawing, "t").map(leaf).join("")
      })
      .join("")
  )
}

function leaf(el: Element) {
  return children(el).length ? "" : (el.textContent ?? "")
}

function chartChildren(parent: Element, name: string) {
  return nested(parent, charts, name)
}

function deleted(parent: Element) {
  return chartChildren(parent, "delete").some(
    (el) => !/^(0|false)$/.test(el.getAttribute("val") ?? "")
  )
}

function strings(parent: Element, multipleLevels = false) {
  const levels = chartChildren(parent, "multiLvlStrRef")
    .flatMap((el) => chartChildren(el, "multiLvlStrCache"))
    .flatMap((el) => chartChildren(el, "lvl"))
  const caches = [
    ...chartChildren(parent, "strLit"),
    ...chartChildren(parent, "strRef").flatMap((el) => chartChildren(el, "strCache")),
    ...(multipleLevels ? levels : levels.slice(0, 1))
  ]
  return caches
    .flatMap((el) => chartChildren(el, "pt"))
    .flatMap((pt) => chartChildren(pt, "v").map(leaf))
}

function caption(parent: Element) {
  if (deleted(parent)) return []
  return chartChildren(parent, "tx").flatMap((tx) => [
    ...chartChildren(tx, "rich").flatMap(paragraphs),
    ...chartChildren(tx, "v").map(leaf),
    ...strings(tx)
  ])
}

const chartGroups = new Set([
  "areaChart",
  "area3DChart",
  "barChart",
  "bar3DChart",
  "bubbleChart",
  "doughnutChart",
  "lineChart",
  "line3DChart",
  "ofPieChart",
  "pieChart",
  "pie3DChart",
  "radarChart",
  "scatterChart",
  "stockChart",
  "surfaceChart",
  "surface3DChart"
])

// Only supported chart text. Do not open c:externalData or the embedded
// workbook and do not expose raw numeric values behind plotted points.
function chartText(space: Element) {
  const chart = chartChildren(space, "chart")[0]
  if (!chart) return []
  const result = chartChildren(chart, "title").flatMap(caption)
  const legend = chartChildren(chart, "legend")[0]
  const showLegend = legend && !chartChildren(legend, "legendEntry").some(deleted)
  for (const plot of chartChildren(chart, "plotArea")) {
    const categories = new Map<string, boolean>()
    for (const axis of children(plot)) {
      if (
        !charts.includes(axis.namespaceURI ?? "") ||
        !["catAx", "dateAx", "valAx", "serAx"].includes(axis.localName) ||
        deleted(axis)
      )
        continue
      result.push(...chartChildren(axis, "title").flatMap(caption))
      if (
        (axis.localName === "catAx" || axis.localName === "dateAx") &&
        !chartChildren(axis, "tickLblPos").some((el) => el.getAttribute("val") === "none")
      ) {
        const id = chartChildren(axis, "axId")[0]?.getAttribute("val")
        if (id)
          categories.set(
            id,
            !chartChildren(axis, "noMultiLvlLbl").some(
              (el) => !/^(0|false)$/.test(el.getAttribute("val") ?? "")
            )
          )
      }
    }
    for (const group of children(plot)) {
      if (!charts.includes(group.namespaceURI ?? "") || !chartGroups.has(group.localName)) continue
      const pie = ["pieChart", "pie3DChart", "doughnutChart", "ofPieChart"].includes(
        group.localName
      )
      const axis = chartChildren(group, "axId")
        .map((id) => categories.get(id.getAttribute("val") ?? ""))
        .find((value) => value !== undefined)
      const showCategories = pie ? showLegend : axis !== undefined
      const series = chartChildren(group, "ser")
      for (const ser of series) {
        if (showLegend && !pie) result.push(...caption(ser))
        if (showCategories)
          result.push(...chartChildren(ser, "cat").flatMap((el) => strings(el, axis)))
      }
      for (const source of [group, ...series]) {
        for (const labels of chartChildren(source, "dLbls")) {
          if (!deleted(labels)) result.push(...chartChildren(labels, "dLbl").flatMap(caption))
        }
      }
    }
  }
  return result
}

function diagramText(data: Element, links: ReturnType<Parts["links"]>, parts: Parts) {
  // SmartArt's editable data model contains unused nodes. Only read the
  // explicitly referenced drawing saved by PowerPoint, never the node list.
  const drawings = nested(data, diagrams, "extLst")
    .flatMap((el) => nested(el, drawing, "ext"))
    .flatMap((el) => nested(el, diagramShapes, "dataModelExt"))
  if (drawings.length !== 1) return []
  const path = links.drawing.get(drawings[0].getAttribute("relId") ?? "")
  if (!path || !parts.hasPart(path)) return []
  const picture = parts.xml(path, "drawing", diagramShapes)
  const tree = nested(picture, diagramShapes, "spTree")[0]
  if (!tree || hidden(tree, diagramShapes)) return []
  return nested(tree, diagramShapes, "sp")
    .filter((el) => !hidden(el, diagramShapes))
    .flatMap((el) => nested(el, diagramShapes, "txBody"))
    .flatMap(paragraphs)
}

async function readSlide(
  tree: Element,
  links: ReturnType<Parts["links"]>,
  parts: Parts,
  out: PresentationVisitor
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
        out.text(node.textContent ?? "")
        return
      }
      if (name === "blip") {
        const linked = reference(node, "link")
        const target = linked ? undefined : links.image.get(reference(node, "embed"))
        await out.image(target, parts)
        return
      }
      if (name === "br") out.breakLine()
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
      if (name !== "chart" && name !== "relIds") return
      out.chart()
      const parent = node.parentNode as Element
      if (!is(parent, drawing, "graphicData") || parent.getAttribute("uri") !== node.namespaceURI)
        return
      const chart = is(node, charts, "chart") && links.chart.get(reference(node, "id"))
      const diagram = is(node, diagrams, "relIds") && links.diagram.get(reference(node, "dm"))
      const path = chart || diagram
      if (!path || !parts.hasPart(path)) return
      out.check()
      const lines = chart
        ? chartText(parts.xml(path, "chartSpace", charts))
        : diagramText(parts.xml(path, "dataModel", diagrams), links, parts)
      for (const line of lines) {
        if (!line.trim()) continue
        out.open?.("p")
        out.text(line)
        out.close("p")
      }
      return
    }
    out.open?.(name)
    for (const element of children(node)) await visit(element, depth + 1)
    out.close(name)
  }

  for (const element of children(tree)) await visit(element, 0)
}

export async function visitPresentation(
  zip: AdmZip,
  out: PresentationVisitor,
  verifiedRead?: VerifiedRead
) {
  const parts = new Parts(zip, verifiedRead)
  parts.checkPresentation()
  const main = "ppt/presentation.xml"
  const ids = child(parts.xml(main, "presentation"), "sldIdLst")
  if (!ids) invalid()
  const links = parts.links(main).slide
  const seen = new Set<string>()
  let index = 0
  const order = children(ids)
  if (order.some(id => !is(id, slides, "sldId"))) invalid()
  out.countPages?.(order.length)
  for (const id of order) {
    out.check()
    if (++index > MAX_DOCUMENT_PAGES) {
      out.page(index)
      break
    }
    const path = links.get(reference(id, "id"))
    if (!path || seen.has(path)) invalid()
    seen.add(path)
    const slide = parts.xml(path, "sld")
    const show = slide.getAttribute("show")
    if (slide.hasAttribute("show") && !/^(?:1|true)$/i.test((show ?? "").trim())) {
      out.skippedPage?.(index)
      continue
    }
    const body = child(slide, "cSld")
    const tree = body && child(body, "spTree")
    if (!tree) invalid()
    if (hidden(tree)) {
      out.skippedPage?.(index)
      continue
    }
    if (out.verifyDrawings) {
      // An unhandled branch or missing picture cannot shift all subsequent
      // ordinals, even if the caller requests only a single slide image.
      if (slide.getElementsByTagNameNS("*", "AlternateContent").length)
        throw new Error("幻灯片包含无法核实的兼容版内容，请另存为 PDF 后重试。")
      for (const picture of Array.from(slide.getElementsByTagNameNS("*", "pic"))) {
        const fill = child(picture, "blipFill")
        if (!fill || children(fill).filter((el) => is(el, drawing, "blip")).length !== 1)
          throw new Error("无法核实幻灯片中的图片位置，请检查源文件。")
      }
    }
    out.page(index)
    await readSlide(tree, parts.links(path), parts, out)
  }
}
