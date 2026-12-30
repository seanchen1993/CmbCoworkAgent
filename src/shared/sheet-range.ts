/** All stored coordinates are original, one-based worksheet positions. */
export interface SheetRange {
  sheet: number
  range: string
}

export const MAX_WORKBOOK_UNITS = 512 * 1024
export const MAX_SHEET_PASSAGE = 6144

export interface DraftSheet {
  sheet: number
  name: string
  bounds: string
  hiddenRows: number[]
  hiddenColumns: number[]
  merges: string[]
  /** Sparse, filtered display values. Formula caches are never evaluated. */
  cells: Record<string, string>
  formulas: string[]
}

export interface DraftWorkbook {
  sheets: DraftSheet[]
  partial: boolean
}

function cell(address: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address)
  if (!match) return
  let c = 0
  for (const letter of match[1]) c = c * 26 + letter.charCodeAt(0) - 64
  const r = Number(match[2])
  return r <= 1048576 && c <= 16384 ? { r, c } : undefined
}

function address(r: number, c: number) {
  let column = ""
  while (c > 0) {
    c--
    column = String.fromCharCode(65 + (c % 26)) + column
    c = Math.floor(c / 26)
  }
  return column + r
}

export function parseSheetRange(value: string) {
  if (typeof value !== "string" || value.length > 21) return
  const [start, end = start, extra] = value.split(":")
  if (extra !== undefined) return
  const s = cell(start)
  const e = cell(end)
  return s && e && s.r <= e.r && s.c <= e.c ? { s, e } : undefined
}

/** Charge UTF-16 plus a conservative allowance for map keys and array entries.
 * Worker snapshots can omit whole sheets but may never reorder or alias them. */
export function workbookBytes(workbook: DraftWorkbook) {
  const units = JSON.stringify(workbook).length
  if (
    units > MAX_WORKBOOK_UNITS ||
    !Array.isArray(workbook.sheets) ||
    typeof workbook.partial !== "boolean"
  )
    return Infinity
  let bytes = units * 2 + 256
  let previous = 0
  for (const item of workbook.sheets) {
    if (
      !item ||
      !Number.isSafeInteger(item.sheet) ||
      item.sheet <= previous ||
      typeof item.name !== "string" ||
      !item.name.trim() ||
      item.name.length > 31 ||
      /[\p{Cc}\p{Cf}]/u.test(item.name) ||
      !parseSheetRange(item.bounds) ||
      !Array.isArray(item.hiddenRows) ||
      !Array.isArray(item.hiddenColumns) ||
      !Array.isArray(item.merges) ||
      !Array.isArray(item.formulas) ||
      !item.cells ||
      typeof item.cells !== "object" ||
      Array.isArray(item.cells)
    )
      return Infinity
    previous = item.sheet
    const keys = Object.keys(item.cells)
    if (
      item.hiddenRows.some((r) => !Number.isSafeInteger(r) || r < 1 || r > 1048576) ||
      item.hiddenColumns.some((c) => !Number.isSafeInteger(c) || c < 1 || c > 16384) ||
      item.merges.some((ref) => !parseSheetRange(ref)) ||
      item.formulas.some((ref) => typeof ref !== "string" || !cell(ref)) ||
      keys.some((key) => !cell(key) || typeof item.cells[key] !== "string")
    )
      return Infinity
    bytes +=
      1024 +
      keys.length * 160 +
      (item.hiddenRows.length + item.hiddenColumns.length) * 16 +
      (item.merges.length + item.formulas.length) * 64
  }
  return bytes
}

const tooLarge = "所选区域过大，请缩小范围后重试。"

/** Shared by the local preview and main-process projection. Only the main
 * process's immutable draft is authoritative at allocation and preflight. */
export function resolveSheetRange(workbook: DraftWorkbook | undefined, request: SheetRange) {
  if (!workbook) throw new Error("表格选区已失效或不可用，请重新添加原文件。")
  const sheet = workbook.sheets.find((item) => item.sheet === request.sheet)
  const bounds = sheet && parseSheetRange(sheet.bounds)
  const range = parseSheetRange(request.range)
  if (!range) throw new Error("请填写有效的单元格或矩形，例如 A1 或 B2:D8。")
  const { s, e } = range
  if (
    !sheet ||
    !bounds ||
    s.c < bounds.s.c ||
    s.r < bounds.s.r ||
    e.c > bounds.e.c ||
    e.r > bounds.e.r
  )
    throw new Error("超出可核对的工作表范围，请调整选区。")
  if ((e.c - s.c + 1) * (e.r - s.r + 1) > 1024) throw new Error(tooLarge)

  const rows = new Set(sheet.hiddenRows)
  const columns = new Set(sheet.hiddenColumns)
  const formulas = new Set(sheet.formulas)
  const merged = new Set<string>()
  for (const ref of sheet.merges) {
    const merge = parseSheetRange(ref)
    if (!merge) throw new Error("合并单元格位置无法核实。")
    for (let r = Math.max(s.r, merge.s.r); r <= Math.min(e.r, merge.e.r); r++) {
      for (let c = Math.max(s.c, merge.s.c); c <= Math.min(e.c, merge.e.c); c++)
        merged.add(address(r, c))
    }
  }

  const location = `第 ${sheet.sheet} 张表 ${JSON.stringify(sheet.name)} · ${request.range}`
  let text = location
  let hasValues = false
  for (let r = s.r; r <= e.r; r++) {
    for (let c = s.c; c <= e.c; c++) {
      const key = address(r, c)
      const value = sheet.cells[key]
      text += (c === s.c ? "\n" : "\t") + key + " "
      if (rows.has(r) || columns.has(c)) text += "（隐藏，已排除）"
      else if (merged.has(key)) text += "（合并，已排除）"
      else if (!value?.trim()) text += formulas.has(key) ? "（公式无可读缓存）" : "（空）"
      else {
        text += (formulas.has(key) ? "（公式缓存）" : "") + JSON.stringify(value)
        hasValues = true
      }
      if (text.length > MAX_SHEET_PASSAGE) throw new Error(tooLarge)
    }
  }
  if (!hasValues) throw new Error("选区内没有可发送的值。请避开隐藏、合并、空白及无缓存的单元格。")
  return { text, location }
}
