import { filterMergedCells, invalidWorkbook as invalid, type SheetVisibility } from "../workbook-visibility"
export { checkWorkbook } from "../workbook-visibility"
import type { WorkBook, WorkSheet } from "xlsx"
import {
  MAX_WORKBOOK_UNITS,
  type DraftSheet,
  type DraftWorkbook
} from "../../shared/sheet-range"
import type { PassageCollector } from "./excerpts"

type SheetUtils = typeof import("xlsx").utils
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
  check?: () => void,
  proof?: SheetVisibility[]
) {
  let hidden = false,
    skippedMerge = false
  const missingResults = new Set<string>()
  const mergeBudget = { remaining: 1024 * 1024 }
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
    const visibleCell = (r: number, c: number) => !rows?.[r]?.hidden && !columns?.[c]?.hidden
    const uncached = expected?.uncached.size ? new Set(expected.uncached) : undefined
    const skipped = filterMergedCells(
      sheet["!merges"] ?? [],
      mergeBudget,
      visibleCell,
      (r, c) => {
        const key = utils.encode_cell({ r, c })
        delete sheet[key]
        uncached?.delete(key)
      }
    )
    if (skipped) skippedMerge = true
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
    for (const key of uncached ?? []) {
      const { r, c } = utils.decode_cell(key)
      if (visibleCell(r, c)) missingResults.add(name)
      delete sheet[key]
    }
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
  book.SheetNames = visible
  passages.workbook = collector.workbook
  const notice = [
    missingResults.size > 0 && "部分公式没有保存计算结果，模型读不到这些数值。",
    hidden && (skippedMerge ? "已跳过隐藏区域和跨越隐藏行列的合并单元格。" : "已跳过隐藏区域。")
  ]
    .filter(Boolean)
    .join("")
  return { notice, hidden, ordinals, missingResults }
}
