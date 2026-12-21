import type AdmZip from "adm-zip"
import type { WorkBook, WorkSheet } from "xlsx"
import {
  MAX_WORKBOOK_UNITS,
  parseSheetRange,
  type DraftSheet,
  type DraftWorkbook
} from "../../shared/sheet-range"
import type { PassageCollector } from "./excerpts"

type SheetUtils = typeof import("xlsx").utils
const relationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

interface SheetVisibility {
  id: string
  hidden: number
  rows: number[]
  columns: number[]
  merges: string[]
  formulas: string[]
  uncached: Set<string>
}

function invalid(): never {
  throw new Error("无法核对工作表的隐藏状态、合并范围或文件关联，请另存为标准 XLSX 后重试。")
}

/** SheetJS parses raw tags, not XML-normalized attribute values. Accept only the
 * subset where its tokenization is unambiguous. Do not parse a second cell DOM. */
function* tags(xml: string, wanted: RegExp) {
  const attribute = / +([\w.:-]+)=(?:"([^"<>]*)"|'([^'<>]*)')/y
  for (const match of xml.matchAll(wanted)) {
    const [tag, name] = match
    if (!tag.startsWith("<" + name) || tag.length > 8192) invalid()
    const attrs: Record<string, string> = Object.create(null)
    let offset = name.length + 1
    for (;;) {
      attribute.lastIndex = offset
      const match = attribute.exec(tag)
      if (!match) break
      const key = match[1]
      // SheetJS strips prefixes, aliases names before "_" and also folds case.
      const local = key === "xmlns:r" ? key : key.split(":").at(-1)!.split("_")[0].toLowerCase()
      if (Object.hasOwn(attrs, local)) invalid()
      if (name === "Relationship" && !["Id", "Type", "Target", "TargetMode"].includes(key))
        invalid()
      if (name === "Override" && !["PartName", "ContentType"].includes(key)) invalid()
      if (name === "sheet" && local === "id" && key !== "r:id") invalid()
      if (/^(name|state|hidden|r|ref|min|max|ht|width)$/.test(local) && key !== local) invalid()
      if (local === "zeroheight" && key !== "zeroHeight") invalid()
      attrs[local] = match[2] ?? match[3]
      offset = attribute.lastIndex
    }
    if (!/^ *\/?>$/.test(tag.slice(offset))) invalid()
    yield { name, attrs, after: match.index! + tag.length, empty: tag.endsWith("/>") }
  }
}

function readXml(archive: AdmZip, path: string) {
  const entry = archive.getEntry(path)
  if (!entry) invalid()
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(entry.getData())
  // Comments, DTDs and alternate encodings are not interpreted consistently by
  // the ZIP reader, SheetJS and the drawing parser.
  if (/<!|<[^>]*<|\0|<\?xml[^>]*encoding\s*=\s*["'](?!UTF-8["'])/i.test(xml)) invalid()
  if (
    /^xl\/(?:workbook|worksheets\/[^/]+)\.xml$/.test(path) &&
    !/<(?:workbook|worksheet)\b[^<>]*\sxmlns=["']http:\/\/schemas.openxmlformats.org\/spreadsheetml\/2006\/main["']/.test(
      xml
    )
  )
    invalid()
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
      if (!current) invalid()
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
        invalid()
      previousColumn = position.s.c
      current = attrs.r
      continue
    }
    current = ""
    check?.()
    if (name === "mergeCell") {
      if (!/^[A-Z]{1,3}[1-9]\d{0,6}:[A-Z]{1,3}[1-9]\d{0,6}$/.test(attrs.ref)) invalid()
      proof.merges.push(attrs.ref)
      continue
    }
    if (attrs.zeroheight !== undefined && !/^(0|false)$/.test(attrs.zeroheight)) invalid()
    for (const value of [attrs.ht, attrs.width, attrs.defaultrowheight, attrs.defaultcolwidth])
      if (value !== undefined && !(Number(value) > 0)) invalid()
    if (name === "sheetFormatPr") continue
    if (attrs.hidden !== undefined && !/^(0|1|true|false)$/.test(attrs.hidden)) invalid()
    const hidden = attrs.hidden === "1" || attrs.hidden === "true"
    if (name === "row") {
      if (!/^[1-9]\d{0,6}$/.test(attrs.r) || Number(attrs.r) <= row || Number(attrs.r) > 1048576)
        invalid()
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
      invalid()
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
    invalid()
  const workbooks = [...tags(manifest, /<(?:[^<>\s/]+:)?(Override)\b[^<>]*>/g)].filter(
    ({ attrs }) => /\.main(?:\+xml)?$/i.test(attrs.contenttype)
  )
  if (
    workbooks.length !== 1 ||
    workbooks[0].attrs.partname !== "/xl/workbook.xml" ||
    workbooks[0].attrs.contenttype !==
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"
  )
    invalid()
  const rels = readXml(archive, "xl/_rels/workbook.xml.rels")
  const targets = new Map<string, string>()
  for (const { attrs } of tags(rels, relation)) {
    if (!/^[A-Za-z][\w.-]*$/.test(attrs.id ?? "") || targets.has(attrs.id)) invalid()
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
      invalid()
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
  if (!sheets.length) invalid()
  return sheets
}

/** Never confuse a dropped row with an empty one. Keep only the prefix before
 * the first omitted value, even if the workbook enumerates cells out of order. */
class WorkbookCollector {
  readonly workbook: DraftWorkbook = { sheets: [], partial: false }
  private remaining = MAX_WORKBOOK_UNITS - 128

  begin(sheet: WorkSheet, name: string, number: number, utils: SheetUtils, formulas: string[]) {
    const hidden = (items?: { hidden?: boolean }[]) => {
      const result: number[] = []
      items?.forEach((item, i) => {
        if (item?.hidden) result.push(i + 1)
      })
      return result
    }
    const range = utils.decode_range(sheet["!ref"]!)
    const data: DraftSheet = {
      name,
      sheet: number,
      bounds: sheet["!ref"]!,
      hiddenRows: hidden(sheet["!rows"]),
      hiddenColumns: hidden(sheet["!cols"]),
      merges: (sheet["!merges"] ?? []).map((ref) => utils.encode_range(ref)),
      cells: Object.create(null),
      formulas
    }
    const size = JSON.stringify(data).length + 256
    if (size > this.remaining || !name.trim() || name.length > 31 || /[\p{Cc}\p{Cf}]/u.test(name)) {
      this.workbook.partial = true
      return
    }
    this.remaining -= size
    return {
      add: (key: string, value: string, row: number) => {
        if (row > range.e.r) return
        const cost = 64 + JSON.stringify(value).length
        if (cost > this.remaining) {
          range.e.r = row - 1
          this.workbook.partial = true
          return
        }
        this.remaining -= cost
        data.cells[key] = value
      },
      finish: () => {
        if (range.e.r < range.s.r) return
        data.bounds = utils.encode_range(range)
        this.workbook.sheets.push(data)
      }
    }
  }
}

/** Apply the same visibility filter to the local preview, model candidate and
 * boundary rows. Do not expand large sparse rectangles to find the last row. */
export function prepareWorkbook(
  book: WorkBook,
  utils: SheetUtils,
  passages: PassageCollector,
  hasDrawings: boolean,
  check?: () => void,
  proof?: SheetVisibility[]
) {
  let hidden = false,
    merged = false
  let remaining = 1024 * 1024
  const visible: string[] = []
  const ordinals = new Map<string, number>()
  const collector = new WorkbookCollector()
  if (
    proof &&
    (book.SheetNames.length !== proof.length ||
      new Set(book.SheetNames.map((name) => name.toLowerCase())).size !== proof.length)
  )
    invalid()
  for (const [index, name] of book.SheetNames.entries()) {
    check?.()
    const expected = proof?.[index]
    const metadata = book.Workbook?.Sheets?.[index]
    if (
      expected &&
      (!metadata ||
        !("id" in metadata) ||
        expected.id !== metadata.id ||
        metadata.Hidden !== expected.hidden)
    )
      invalid()
    if (book.Workbook?.Sheets?.[index]?.Hidden) {
      hidden = true
      continue
    }
    const sheet = book.Sheets[name]
    if (!Object.hasOwn(book.Sheets, name) || !sheet) invalid()
    visible.push(name)
    ordinals.set(name, index + 1)
    const rows = sheet["!rows"],
      columns = sheet["!cols"]
    if (
      expected &&
      (expected.rows.some((r) => !rows?.[r]?.hidden) ||
        expected.columns.some((c) => !columns?.[c]?.hidden) ||
        expected.merges.length !== (sheet["!merges"]?.length ?? 0) ||
        expected.merges.some((ref, i) => ref !== utils.encode_range(sheet["!merges"]![i])))
    )
      invalid()
    if ((rows?.length ?? 0) > 1048576 || (columns?.length ?? 0) > 16384)
      throw new Error("工作表行列范围无效")
    if (rows?.some((row) => row?.hidden) || columns?.some((column) => column?.hidden)) hidden = true
    for (const { s, e } of sheet["!merges"] ?? []) {
      merged = true
      const size = (e.r - s.r + 1) * (e.c - s.c + 1)
      if (
        !(s.r >= 0 && s.r <= e.r && e.r < 1048576 && s.c >= 0 && s.c <= e.c && e.c < 16384) ||
        (remaining -= size) < 0
      )
        throw new Error("Excel 合并区域超过解析上限")
      for (let r = s.r; r <= e.r; r++)
        for (let c = s.c; c <= e.c; c++) delete sheet[utils.encode_cell({ r, c })]
    }
    const range = sheet["!ref"] ? utils.decode_range(sheet["!ref"]) : undefined
    if (!range) continue
    if (
      !(
        range.s.c >= 0 &&
        range.e.c <= 16383 &&
        range.s.c <= range.e.c &&
        range.s.r >= 0 &&
        range.e.r <= 1048575 &&
        range.s.r <= range.e.r
      )
    )
      throw new Error("工作表行列范围无效")
    // CellFormula is off. A typed boolean can otherwise become FALSE even
    // when the formula has no persisted result.
    for (const key of expected?.uncached ?? []) delete sheet[key]
    const capture = collector.begin(sheet, name, index + 1, utils, expected?.formulas ?? [])
    let first = Infinity,
      last = -1
    for (const key in sheet) {
      if (key.startsWith("!") || !Object.hasOwn(sheet, key)) continue
      const { r, c } = utils.decode_cell(key)
      if (rows?.[r]?.hidden || columns?.[c]?.hidden) {
        delete sheet[key]
        continue
      }
      if (r < range.s.r || r > range.e.r || c < range.s.c || c > range.e.c || sheet[key].v == null)
        continue
      const value = utils.format_cell(sheet[key])
      if (!value.trim()) continue
      capture?.add(key, value, r)
      first = Math.min(first, r)
      last = Math.max(last, r)
    }
    capture?.finish()
    if (last < 0) continue
    for (const row of new Set([first, last])) {
      const start = utils.encode_cell({ r: row, c: range.s.c })
      const end = utils.encode_cell({ r: row, c: range.e.c })
      const oneRow: WorkSheet = Object.create(sheet)
      oneRow["!ref"] = start + ":" + end
      passages.row(utils.sheet_to_csv(oneRow), "第 " + (index + 1) + " 张表，" + oneRow["!ref"])
    }
  }
  if (hidden && hasDrawings) throw new Error("无法核对隐藏区域中的图片，请移除隐藏内容后重新选择。")
  book.SheetNames = visible
  passages.workbook = collector.workbook
  const notice = [
    "仅使用表内已有值，空白可能包括没有缓存结果的公式。",
    hidden && "已排除隐藏区域。",
    merged && "已排除合并单元格，请先取消合并以核对这些值。"
  ]
    .filter(Boolean)
    .join("")
  return { notice, partial: hidden || merged, ordinals }
}
