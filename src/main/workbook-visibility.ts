import type AdmZip from "adm-zip"
import type { Range } from "xlsx"
import { parseSheetRange } from "../shared/sheet-range"

const relationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

export interface SheetVisibility {
  id: string
  hidden: number
  rows: number[]
  columns: number[]
  merges: string[]
  formulas: string[]
  uncached: Set<string>
}

/** A visible merged range displays its upper left value exactly once. Never
 * expose a value behind it, or the anchor of a range spanning hidden cells. */
export function filterMergedCells(
  ranges: Range[],
  budget: { remaining: number },
  visible: (r: number, c: number) => boolean,
  exclude: (r: number, c: number) => void
): boolean {
  let skipped = false
  for (const { s, e } of ranges) {
    if (
      !(s.r >= 0 && s.r <= e.r && e.r < 1048576 && s.c >= 0 && s.c <= e.c && e.c < 16384) ||
      (budget.remaining -= (e.r - s.r + 1) * (e.c - s.c + 1)) < 0
    )
      throw new Error("Excel 合并区域超过解析上限")
    let keep = true
    for (let r = s.r; r <= e.r; r++) {
      for (let c = s.c; c <= e.c; c++) {
        if (!visible(r, c)) keep = false
        if (r !== s.r || c !== s.c) exclude(r, c)
      }
    }
    if (!keep) {
      exclude(s.r, s.c)
      skipped = true
    }
  }
  return skipped
}

export function invalidWorkbook(): never {
  throw new Error("无法核对工作表的隐藏状态、合并范围或文件关联，请另存为标准 XLSX 后重试。")
}

/** SheetJS parses raw tags, not XML-normalized attribute values. Accept only the
 * subset where its tokenization is unambiguous. Do not parse a second cell DOM. */
function* tags(xml: string, wanted: RegExp) {
  const attribute = / +([\w.:-]+)=(?:"([^"<>]*)"|'([^'<>]*)')/y
  for (const match of xml.matchAll(wanted)) {
    const [tag, name] = match
    if (!tag.startsWith("<" + name) || tag.length > 8192) invalidWorkbook()
    const attrs: Record<string, string> = Object.create(null)
    let offset = name.length + 1
    for (;;) {
      attribute.lastIndex = offset
      const match = attribute.exec(tag)
      if (!match) break
      const key = match[1]
      // SheetJS strips prefixes, aliases names before "_" and also folds case.
      const local = key === "xmlns:r" ? key : key.split(":").at(-1)!.split("_")[0].toLowerCase()
      if (Object.hasOwn(attrs, local)) invalidWorkbook()
      if (name === "Relationship" && !["Id", "Type", "Target", "TargetMode"].includes(key))
        invalidWorkbook()
      if (name === "Override" && !["PartName", "ContentType"].includes(key)) invalidWorkbook()
      if (name === "sheet" && local === "id" && key !== "r:id") invalidWorkbook()
      if (/^(name|state|hidden|r|ref|min|max|ht|width)$/.test(local) && key !== local)
        invalidWorkbook()
      if (local === "zeroheight" && key !== "zeroHeight") invalidWorkbook()
      attrs[local] = match[2] ?? match[3]
      offset = attribute.lastIndex
    }
    if (!/^ *\/?>$/.test(tag.slice(offset))) invalidWorkbook()
    yield { name, attrs, after: match.index! + tag.length, empty: tag.endsWith("/>") }
  }
}

function readXml(archive: AdmZip, path: string) {
  const entry = archive.getEntry(path)
  if (!entry) invalidWorkbook()
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(entry.getData())
  // Comments, DTDs and alternate encodings are not interpreted consistently by
  // the ZIP reader, SheetJS and the drawing parser.
  if (/<!|<[^>]*<|\0|<\?xml[^>]*encoding\s*=\s*["'](?!UTF-8["'])/i.test(xml)) invalidWorkbook()
  if (
    /^xl\/(?:workbook|worksheets\/[^/]+)\.xml$/.test(path) &&
    !/<(?:workbook|worksheet)\b[^<>]*\sxmlns=["']http:\/\/schemas.openxmlformats.org\/spreadsheetml\/2006\/main["']/.test(
      xml
    )
  )
    invalidWorkbook()
  return xml
}

function inspectSheet(
  xml: string,
  proof: SheetVisibility,
  budget: { columns: number },
  check?: () => void
) {
  let row = 0,
    column = 0
  let current = "",
    previousColumn = 0
  const controls = /<(?:[^<>\s/]+:)?(row|col|mergeCell|sheetFormatPr|c|f|v)\b[^<>]*>/g
  for (const { name, attrs, after, empty } of tags(xml, controls)) {
    if (name === "f") {
      if (!current) invalidWorkbook()
      proof.formulas.push(current)
      proof.uncached.add(current)
      continue
    }
    if (name === "v") {
      if (proof.uncached.has(current) && !empty) {
        const end = xml.indexOf("<", after)
        if (end > after && xml.startsWith("</v>", end) && xml.slice(after, end).trim())
          proof.uncached.delete(current)
      }
      continue
    }
    if (name === "c") {
      const position = parseSheetRange(attrs.r)
      if (
        !position ||
        attrs.r.includes(":") ||
        position.s.r !== row ||
        position.s.c <= previousColumn
      )
        invalidWorkbook()
      previousColumn = position.s.c
      current = attrs.r
      continue
    }
    current = ""
    check?.()
    if (name === "mergeCell") {
      if (!/^[A-Z]{1,3}[1-9]\d{0,6}:[A-Z]{1,3}[1-9]\d{0,6}$/.test(attrs.ref)) invalidWorkbook()
      proof.merges.push(attrs.ref)
      continue
    }
    if (attrs.zeroheight !== undefined && !/^(0|false)$/.test(attrs.zeroheight)) invalidWorkbook()
    if (attrs.hidden !== undefined && !/^(0|1|true|false)$/.test(attrs.hidden)) invalidWorkbook()
    const hidden = attrs.hidden === "1" || attrs.hidden === "true"
    // Excel writes zero size for explicitly hidden rows and columns. Keep
    // rejecting ambiguous zero sizes and sheet-wide hidden defaults.
    for (const key of ["ht", "width", "defaultrowheight", "defaultcolwidth"]) {
      const value = attrs[key]
      if (value === undefined || Number(value) > 0) continue
      const dimension = (name === "row" && key === "ht") || (name === "col" && key === "width")
      if (!hidden || !dimension || !/^0(?:\.0+)?$/.test(value)) invalidWorkbook()
    }
    if (name === "sheetFormatPr") continue
    if (name === "row") {
      if (!/^[1-9]\d{0,6}$/.test(attrs.r) || Number(attrs.r) <= row || Number(attrs.r) > 1048576)
        invalidWorkbook()
      row = Number(attrs.r)
      previousColumn = 0
      if (hidden) proof.rows.push(row - 1)
    } else {
      const first = Number(attrs.min),
        last = Number(attrs.max)
      if (
        !/^[1-9]\d{0,4}$/.test(attrs.min) ||
        !/^[1-9]\d{0,4}$/.test(attrs.max) ||
        !(first > column && first <= last && last <= 16384) ||
        (budget.columns -= last - first + 1) < 0
      )
        throw new Error("Excel 列展开超过解析上限")
      column = last
      if (hidden) for (let i = first - 1; i < last; i++) proof.columns.push(i)
    }
  }
}

/** Check relationships before enabling styles. SheetJS can silently fall back to
 * numbered sheets if even one relationship is missing, or eagerly expand spans. */
export function checkWorkbook(buffer: Buffer, archive: AdmZip | undefined, check?: () => void) {
  if (!archive) {
    if (buffer.toString("hex", 0, 8) !== "d0cf11e0a1b11ae1")
      throw new Error("文件不是有效的 Excel 工作簿，请另存为 XLSX 后重新选择。")
    return
  }
  const paths = new Set<string>()
  for (const entry of archive.getEntries()) {
    const path = entry.entryName.toLowerCase()
    if (
      paths.has(path) ||
      /\\|^(?:root entry\/|meta-inf\/manifest\.xml|objectdata\.xml|index\/document\.iwa)/.test(path)
    )
      invalidWorkbook()
    paths.add(path)
  }
  const manifest = readXml(archive, "[Content_Types].xml")
  const relation = /<(?:[^<>\s/]+:)?(Relationship)\b[^<>]*>/g
  const roots = [...tags(readXml(archive, "_rels/.rels"), relation)].filter(
    ({ attrs }) => attrs.type === relationships + "/officeDocument"
  )
  if (
    roots.length !== 1 ||
    roots[0].attrs.targetmode ||
    !/^\/?xl\/workbook\.xml$/.test(roots[0].attrs.target)
  )
    invalidWorkbook()
  const workbooks = [...tags(manifest, /<(?:[^<>\s/]+:)?(Override)\b[^<>]*>/g)].filter(
    ({ attrs }) => /\.main(?:\+xml)?$/i.test(attrs.contenttype)
  )
  if (
    workbooks.length !== 1 ||
    workbooks[0].attrs.partname !== "/xl/workbook.xml" ||
    !["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
      "application/vnd.ms-excel.sheet.macroEnabled.main+xml"].includes(workbooks[0].attrs.contenttype)
  )
    invalidWorkbook()
  const rels = readXml(archive, "xl/_rels/workbook.xml.rels")
  const targets = new Map<string, string>()
  for (const { attrs } of tags(rels, relation)) {
    if (!/^[A-Za-z][\w.-]*$/.test(attrs.id ?? "") || targets.has(attrs.id)) invalidWorkbook()
    const target = attrs.target?.replace(/^\/xl\//, "")
    targets.set(
      attrs.id,
      attrs.type === relationships + "/worksheet" &&
        !attrs.targetmode &&
        /^worksheets\/[\w.-]+\.xml$/.test(target)
        ? "xl/" + target
        : ""
    )
  }
  const workbook = readXml(archive, "xl/workbook.xml")
  const namespace = /<workbook\b[^<>]*\sxmlns:r=["']([^"']+)["']/.exec(workbook)?.[1]
  const sheets: SheetVisibility[] = []
  const budget = { columns: 1024 * 1024 }
  const seen = new Set<string>()
  for (const { attrs } of tags(workbook, /<(?:[^<>\s/]+:)?(sheet)\b[^<>]*>/g)) {
    const path = targets.get(attrs.id)
    if (
      !path ||
      seen.has(path) ||
      (attrs["xmlns:r"] ?? namespace) !== relationships ||
      !["visible", "hidden", "veryHidden"].includes(attrs.state ?? "visible")
    )
      invalidWorkbook()
    seen.add(path)
    const hidden = attrs.state === "hidden" ? 1 : attrs.state === "veryHidden" ? 2 : 0
    const proof: SheetVisibility = {
      id: attrs.id,
      hidden,
      rows: [],
      columns: [],
      merges: [],
      formulas: [],
      uncached: new Set()
    }
    inspectSheet(readXml(archive, path), proof, budget, check)
    sheets.push(proof)
  }
  if (!sheets.length) invalidWorkbook()
  return sheets
}
