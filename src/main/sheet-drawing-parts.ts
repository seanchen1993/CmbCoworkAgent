import { basename, posix } from "node:path"
import { DOMParser, type Options } from "@xmldom/xmldom"
import type AdmZip from "adm-zip"
import { invalidWorkbook, type SheetVisibility } from "./workbook-visibility"

const relationshipNamespaces = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships"
]

function relationshipId(element: Element, key: "id" | "embed") {
  return relationshipNamespaces.map((ns) => element.getAttributeNS(ns, key)).find(Boolean) ?? ""
}

function elements(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", name))
}

function readXml(zip: AdmZip, name: string): Document | undefined {
  const entry = zip.getEntry(name)
  if (!entry) return
  const source = entry.getData().toString("utf8")
  if (/<!DOCTYPE/i.test(source)) throw new Error("表格附件包含不支持的 XML 声明")
  const fail = () => {
    throw new Error("表格附件 XML 无效")
  }
  const options: Options = { errorHandler: { error: fail, fatalError: fail } }
  return new DOMParser(options).parseFromString(source, "application/xml")
}

function relatedParts(zip: AdmZip, source: string, kind?: "worksheet" | "drawing" | "image") {
  const dir = posix.dirname(source)
  const rels = readXml(zip, posix.join(dir, "_rels", basename(source) + ".rels"))
  const ids = new Set<string>()
  return new Map(
    (rels ? elements(rels, "Relationship") : []).map((rel): [string | null, string] => {
      const id = rel.getAttribute("Id")
      if (kind) {
        if (!id || ids.has(id)) throw new Error("无法核实工作表绘图关系")
        ids.add(id)
        const mode = rel.getAttribute("TargetMode")
        if (
          (mode && mode.toLowerCase() !== "internal") ||
          !relationshipNamespaces.some((ns) => rel.getAttribute("Type") === ns + "/" + kind)
        )
          return [id, ""]
      }
      const target = rel.getAttribute("Target") ?? ""
      const part =
        rel.getAttribute("TargetMode")?.toLowerCase() === "external" || /[\\:#?%]/.test(target)
          ? ""
          : target.startsWith("/")
            ? posix.normalize(target.slice(1))
            : posix.normalize(posix.join(dir, target))
      return [id, part.startsWith("xl/") ? part : ""]
    })
  )
}

interface SheetDrawingPart {
  row: number
  col: number
  part?: string
  reason?: string
  excluded?: true
}

// Mark the entire anchor if even one child could be hidden. Do this before
// resolving any media bytes, including on a later, standalone page request.
function hiddenDrawing(element: Element) {
  return elements(element, "cNvPr").some(node => Array.from(node.attributes).some(attr =>
    attr.localName === "hidden" && (attr.name !== "hidden" || !["0", "false"].includes(attr.value))))
}

function intersects(hidden: number[], from: number, to: number) {
  // Row/column spans have already been verified to be ordered and disjoint.
  let lo = 0, hi = hidden.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (hidden[mid] < from) lo = mid + 1
    else hi = mid
  }
  return lo < hidden.length && hidden[lo] <= to
}

function coordinate(anchor: Element, corner: string, axis: string) {
  const points = elements(anchor, corner)
  if (points.length !== 1 || points[0].parentNode !== anchor) return NaN
  const nodes = elements(points[0], axis)
  if (nodes.length !== 1 || nodes[0].parentNode !== points[0]) return NaN
  const value = nodes[0].textContent?.trim()
  return value && /^\d+$/.test(value) ? Number(value) : NaN
}

function excluded(anchor: Element, sheet: SheetVisibility, row: number, col: number) {
  if (sheet.hidden || hiddenDrawing(anchor)) return true
  if (!sheet.rows.length && !sheet.columns.length) return false
  const two = anchor.localName === "twoCellAnchor"
  if (!two && anchor.localName !== "oneCellAnchor") return true
  const endRow = two ? coordinate(anchor, "to", "row") : row
  const endCol = two ? coordinate(anchor, "to", "col") : col
  return !(row >= 0 && endRow >= row && endRow < 1048576 &&
      col >= 0 && endCol >= col && endCol < 16384) ||
    intersects(sheet.rows, row, endRow) || intersects(sheet.columns, col, endCol)
}

/** Follow worksheet and drawing relationships in document order without reading media. */
export function* sheetDrawingParts(zip: AdmZip, proof: SheetVisibility[], deferred: boolean, check?: () => void) {
  // A text-only workbook does not need its relationship tree parsed again.
  const entries = zip.getEntries()
  if (!entries.some((entry) => /^xl\/(?:drawings|media)\//.test(entry.entryName))) {
    // A missing drawing part cannot be reported as an empty sheet. Scan only the
    // already verified worksheet XML, without allocating a second DOM for every cell.
    if (
      deferred &&
      entries.some(
        (entry) =>
          /^xl\/worksheets\/[^/]+\.xml$/.test(entry.entryName) &&
          /<(?:[^<>\s/:]+:)?drawing\b/.test(entry.getData().toString("utf8"))
      )
    )
      throw new Error("无法核实工作表绘图位置")
    return
  }
  const visited = new Set<string>()
  const workbookPath = "xl/workbook.xml"
  const workbook = readXml(zip, workbookPath)
  if (!workbook) return
  const sheets = relatedParts(zip, workbookPath, deferred ? "worksheet" : undefined)
  const nodes = elements(workbook, "sheet")
  if (nodes.length !== proof.length) invalidWorkbook()
  for (const [index, sheet] of nodes.entries()) {
    check?.()
    const visibility = proof[index]
    if (visibility.id !== relationshipId(sheet, "id")) invalidWorkbook()
    const sheetPath = sheets.get(visibility.id)
    const worksheet = sheetPath && readXml(zip, sheetPath)
    if (!worksheet) {
      if (deferred) throw new Error("无法核实工作表绘图位置")
      continue
    }
    const drawings = relatedParts(zip, sheetPath, deferred ? "drawing" : undefined)
    const parts: SheetDrawingPart[] = []
    for (const drawing of elements(worksheet, "drawing")) {
      check?.()
      const drawingPath = drawings.get(relationshipId(drawing, "id"))
      if (check && drawingPath) {
        if (visited.has(drawingPath)) throw new Error("无法核实工作表绘图位置")
        visited.add(drawingPath)
      }
      const doc = drawingPath && readXml(zip, drawingPath)
      if (!doc) {
        // Without the drawing XML the number of missing objects is unknown.
        if (deferred) throw new Error("无法核实工作表绘图位置")
        parts.push({ row: NaN, col: NaN, reason: "表格绘图原件无法读取" })
        continue
      }
      if (
        deferred &&
        (doc.documentElement.localName !== "wsDr" ||
          elements(doc, "AlternateContent").length ||
          elements(doc, "pic").some((pic) => elements(pic, "blip").length !== 1))
      )
        throw new Error("无法核实工作表绘图位置")
      const links = relatedParts(zip, drawingPath, deferred ? "image" : undefined)
      for (const anchor of Array.from(doc.documentElement.childNodes)) {
        if (anchor.nodeType !== 1) continue
        const element = anchor as Element
        const row = coordinate(element, "from", "row")
        const col = coordinate(element, "from", "col")
        const omit = excluded(element, visibility, row, col)
        for (const blip of elements(element, "blip")) {
          const linked = relationshipNamespaces.some((ns) => blip.hasAttributeNS(ns, "link"))
          const part = deferred && linked ? undefined : links.get(relationshipId(blip, "embed"))
          parts.push(omit ? { row, col, excluded: true } : { row, col, part })
        }
        if (elements(element, "chart").length) parts.push({ row, col, reason: "原生图表无法渲染" })
      }
    }
    yield { name: sheet.getAttribute("name") ?? "", parts }
  }
}
