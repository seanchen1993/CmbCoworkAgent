import { setImmediate } from "node:timers/promises"
import { z } from "zod"
import { parseSheetRange } from "../../shared/sheet-range"

const column = z
  .string()
  .regex(/^[A-Z]{1,3}$/)
  .refine((c) => !!parseSheetRange(c + "1"))
const row = z.int().min(1).max(1048576)
const filter = z.strictObject({
  column,
  op: z.enum(["eq", "ne", "contains", "empty", "notEmpty", "gt", "gte", "lt", "lte"]),
  value: z.string().max(256).optional()
})
const field = z.strictObject({
  key: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
    .refine((key) => !!key.trim() && !["__proto__", "constructor", "prototype"].includes(key)),
  columns: z.array(column).min(1).max(16),
  separator: z.string().max(64).optional()
})

export const tableSchema = z
  .strictObject({
    sheet: z.string().min(1).max(31).optional(),
    sheetNumber: z.int().min(1).max(256).optional(),
    allSheets: z.boolean().optional(),
    startRow: row.optional(),
    endRow: row.optional(),
    columns: z.array(column).min(1).max(32).optional(),
    filters: z.array(filter).max(16).optional(),
    fields: z.array(field).min(1).max(32).optional(),
    summaryOnly: z.boolean().optional()
  })
  .refine(
    ({ sheet, sheetNumber, allSheets, startRow, endRow, columns, filters, fields, summaryOnly }) =>
      (!allSheets || (!!summaryOnly && !sheet && !sheetNumber && !fields)) &&
      !(sheet && sheetNumber) &&
      (startRow ?? 1) <= (endRow ?? 1048576) &&
      (!columns || new Set(columns).size === columns.length) &&
      !filters?.some((f) => {
        if (f.op === "empty" || f.op === "notEmpty") return f.value !== undefined
        if (f.value === undefined) return true
        return ["lt", "gt", "gte", "lte"].includes(f.op) && decimal(f.value) === undefined
      }) &&
      (!fields ||
        (!!columns &&
          new Set(fields.map((f) => f.key)).size === fields.length &&
          fields.every(f => f.columns.every(c => columns.includes(c)))))
  )

export type TableRequest = z.infer<typeof tableSchema>

type TableRow = { row: number; values: Record<number, string> }
export type TableSheet = {
  name: string
  incomplete?: true
  first: number
  last: number
  hidden: number[]
  rows: TableRow[]
}

// A private, sparse copy of visible display values, never the original, formula
// source, preview excerpt or IPC payload. Overflow discards the entire index.
export class TableCollector {
  sheets?: TableSheet[] = []
  private remaining = 16 * 1024 * 1024
  private line = 1
  private separator?: string

  constructor(ext: string) {
    if (ext === ".csv" || ext === ".tsv") {
      this.separator = ext === ".csv" ? "," : "\t"
      this.begin(ext.slice(1).toUpperCase(), [])
    }
  }

  begin(name: string, hidden: number[], incomplete = false) {
    if (!this.sheets) return
    if (
      !name.trim() ||
      name.length > 31 ||
      /[\p{Cc}\p{Cf}]/u.test(name) ||
      this.sheets.length >= 256 ||
      this.sheets.some((s) => s.name === name) ||
      (this.remaining -= 512 + hidden.length * 8) < 0
    ) {
      this.sheets = undefined
      return
    }
    this.sheets.push({
      name,
      first: 16385,
      last: 0,
      hidden,
      rows: [],
      ...(incomplete && { incomplete: true })
    })
  }

  // One-based physical coordinates, in sheet order. Sparse rows never shift up.
  cell(row: number, c: number, value: string | undefined) {
    const sheet = this.sheets?.at(-1)
    if (!sheet || sheet.incomplete) return
    if (value === undefined) {
      sheet.incomplete = true
      return
    }
    if (row > 1048576 || c > 16384 || (this.remaining -= 8) < 0) {
      this.sheets = undefined
      return
    }
    sheet.first = Math.min(sheet.first, c)
    sheet.last = Math.max(sheet.last, c)
    if (!value) return
    let current = sheet.rows.at(-1)
    if (current?.row !== row) {
      current = { row, values: Object.create(null) }
      sheet.rows.push(current)
      this.remaining -= 256
    }
    if ((this.remaining -= 64 + value.length * 2) < 0) {
      this.sheets = undefined
      return
    }
    current.values[c] = value
  }

  // These are original logical records from PassageCollector, including blank
  // lines. Accept strict quoting only; a quoted newline advances physical lines.
  record(pieces: string[], tail: string) {
    const sep = this.separator
    if (!sep || !this.sheets) return
    const source = pieces.join("") + tail
    const row = this.line++
    let i = 0,
      c = 0
    do {
      const quoted = source[i] === '"'
      if (quoted) i++
      const start = i
      while (i < source.length) {
        if (source[i] === '"') {
          if (!quoted || source[i + 1] !== '"') break
          i++
        } else if (!quoted && source[i] === sep) break
        else if (source[i] === "\n" || (source[i] === "\r" && source[i + 1] !== "\n")) this.line++
        i++
      }
      const value = source.slice(start, i)
      if ((quoted && source[i++] !== '"') || (i < source.length && source[i] !== sep)) {
        this.sheets = undefined
        return
      }
      this.cell(row, ++c, quoted ? value.replaceAll('""', '"') : value)
    } while (++i <= source.length && this.sheets)
  }
}

// Compare and add plain displayed decimals exactly. Never guess the meaning of
// thousands separators, currencies, localized dates, percentages or exponents.
const scale = 1000000000000n
function decimal(value: string) {
  const text = value.trim()
  if (!/^[+-]?\d{1,24}(?:\.\d{1,12})?$/.test(text)) return
  const [integer, fraction = ""] = text.split(".")
  return BigInt(integer + fraction.padEnd(12, "0"))
}
function display(number?: bigint) {
  if (number === undefined) return null
  const n = number < 0n ? -number : number
  const fraction = (n % scale).toString().padStart(12, "0").replace(/0+$/, "")
  const text = (number < 0n ? "-" : "") + n / scale + (fraction && "." + fraction)
  return decimal(String(Number(text))) === number ? Number(text) : text
}

function matches(value: string, f: z.infer<typeof filter>) {
  switch (f.op) {
    case "empty":
      return !value.trim()
    case "notEmpty":
      return !!value.trim()
    case "eq":
      return value === f.value
    case "ne":
      return value !== f.value
    case "contains":
      return value.includes(f.value!)
  }
  const a = decimal(value),
    b = decimal(f.value!)!
  if (a === undefined) return false
  switch (f.op) {
    case "lt":
      return a < b
    case "lte":
      return a <= b
    case "gt":
      return a > b
    case "gte":
      return a >= b
  }
}

class Stats {
  nonEmpty = 0
  numeric = 0
  sum = 0n
  min?: bigint
  max?: bigint
  add(value: string) {
    if (!value.trim()) return
    this.nonEmpty++
    const n = decimal(value)
    if (n === undefined) return
    this.numeric++
    this.sum += n
    if (this.min === undefined || n < this.min) this.min = n
    if (this.max === undefined || n > this.max) this.max = n
  }
  toJSON() {
    return {
      nonEmpty: this.nonEmpty,
      numeric: this.numeric,
      sum: this.numeric ? display(this.sum) : null,
      min: display(this.min),
      max: display(this.max)
    }
  }
}

const unavailable = "无法核实完整可见表格、行列或公式缓存，请检查表名、范围或另存为纯值 XLSX。"
const exhausted = "单行或统计结果超过读取预算，请减少列、缩短拼接或仅请求 summaryOnly。"
const escaped = (s: string) => Buffer.byteLength(JSON.stringify(s)) - 2

function columnName(number: number) {
  let name = ""
  while (number > 0) {
    number--
    name = String.fromCharCode(65 + (number % 26)) + name
    number = Math.floor(number / 26)
  }
  return name
}

export async function readTable(
  document: { textComplete: boolean; tables?: TableSheet[] },
  input: TableRequest,
  offset: number,
  maxBytes: number,
  signal: AbortSignal
): Promise<{ text: string; next?: number }> {
  signal.throwIfAborted()
  const table = tableSchema.parse(input)
  const sheets = document.tables
  if (
    !sheets?.length ||
    !document.textComplete ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(maxBytes) ||
    (table.summaryOnly && !table.allSheets && offset)
  )
    throw new Error(unavailable)
  if (table.allSheets || (sheets.length > 1 && !Object.keys(table).length))
    return readWorkbook(sheets, table, offset, maxBytes, signal)
  if (sheets.length > 1 && !table.sheet && !table.sheetNumber)
    throw new Error("多张可见工作表，请用 structure 查看表名，指定 sheet 或可见序号 sheetNumber。")
  const sheet = table.sheet
    ? sheets.find((s) => s.name === table.sheet)
    : sheets[(table.sheetNumber ?? 1) - 1]
  if (!sheet) throw new Error(unavailable)
  const scan = await scanSheet(sheet, table, offset, maxBytes, signal)
  const { result, page, costs, bounds } = scan
  let { bytes } = scan
  const { matchedRows } = result.summary
  // Reserve space for the final statistics once. "false" is the longer end flag.
  const frame = JSON.stringify({ ...result, end: false, rows: table.summaryOnly ? undefined : [] })
  let available = maxBytes - Buffer.byteLength(JSON.stringify(frame))
  // In a narrow window preserve the original query's ability to return a whole record.
  const extra = escaped(JSON.stringify({ bounds })) - 1
  const includeBounds = available >= extra + (costs[0] ?? 0)
  if (includeBounds) available -= extra
  while (page.length && bytes > available) {
    bytes -= costs.pop()!
    page.pop()
  }
  const next = offset + page.length
  const end = !!table.summaryOnly || next === matchedRows
  if (available < 0 || (!page.length && !end)) throw new Error(exhausted)
  const text = JSON.stringify({
    ...result,
    ...(includeBounds && { bounds }),
    end,
    rows: table.summaryOnly ? undefined : page
  })
  return end ? { text } : { text, next }
}

function sheetBounds(sheet: TableSheet) {
  // Discover the physical span, retaining visible gaps between independent blocks.
  // Never silently truncate an automatic projection of a wide sheet.
  const visible: string[] = []
  const hidden = new Set(sheet.hidden)
  for (let c = sheet.first; c <= sheet.last && visible.length <= 32; c++)
    if (!hidden.has(c)) visible.push(columnName(c))
  if (!visible.length) return
  let lastVisible = sheet.last
  while (hidden.has(lastVisible)) lastVisible--
  return {
    firstRow: sheet.rows[0]?.row,
    lastRow: sheet.rows.at(-1)?.row,
    firstColumn: visible[0],
    lastColumn: columnName(lastVisible),
    visibleColumns: visible.length <= 32 ? visible : undefined
  }
}

// A bare request only lists visible scope. Batch summaries are explicit and
// page by sheet, so an unavailable sheet never masquerades as a zero total.
async function readWorkbook(
  sheets: TableSheet[],
  table: TableRequest,
  offset: number,
  maxBytes: number,
  signal: AbortSignal
) {
  if (offset >= sheets.length) throw new Error(unavailable)
  const result = {
    visibleSheetCount: sheets.length,
    offset,
    note: table.allSheets
      ? "按表统计可见行，筛选后仅计所选列至少一项非空的行。公式用已有缓存，数值仅含普通十进制（整数最多24位，小数最多12位）。未能核实的表不能当作零。"
      : "仅列可见表与范围。按 sheetNumber 查询数据，跨表统计用 allSheets=true 和 summaryOnly=true。"
  }
  const records: unknown[] = []
  const frame = JSON.stringify({ ...result, sheets: [], end: false })
  let remaining = maxBytes - Buffer.byteLength(JSON.stringify(frame))
  for (let i = offset; i < sheets.length; i++) {
    signal.throwIfAborted()
    const sheet = sheets[i]
    const scope = { sheetNumber: i + 1, sheet: sheet.name }
    let record
    if (sheet.incomplete) record = { ...scope, unavailable: "可见数据不完整" }
    else if (!table.allSheets)
      record = { ...scope, bounds: sheetBounds(sheet), indexedRows: sheet.rows.length }
    else {
      try {
        const { result } = await scanSheet(sheet, table, 0, maxBytes, signal)
        record = { ...scope, summary: result.summary }
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof SheetScopeError)) throw error
        record = { ...scope, unavailable: error.message }
      }
    }
    remaining -= escaped(JSON.stringify(record)) + (records.length ? 1 : 0)
    if (remaining < 0) break
    records.push(record)
  }
  if (!records.length) throw new Error(exhausted)
  const next = offset + records.length
  const end = next === sheets.length
  const text = JSON.stringify({ ...result, sheets: records, end })
  return end ? { text } : { text, next }
}

class SheetScopeError extends Error {}

async function scanSheet(
  sheet: TableSheet,
  table: TableRequest,
  offset: number,
  maxBytes: number,
  signal: AbortSignal
) {
  const bounds = sheetBounds(sheet)
  if (sheet.incomplete || !bounds) throw new SheetScopeError(unavailable)
  const index = (c: string) => {
    const number = parseSheetRange(c + "1")!.s.c
    if (number < sheet.first || number > sheet.last || sheet.hidden.includes(number))
      throw new SheetScopeError(unavailable)
    return number
  }
  const selected = table.columns ?? bounds.visibleColumns
  if (!selected)
    throw new SheetScopeError(
      `表格超过32个可见列（${bounds.firstColumn}–${bounds.lastColumn}），请分组指定 columns。`
    )
  const columns = selected.map((c) => ({
    key: c,
    number: index(c),
    stats: new Stats()
  }))
  const filters = table.filters?.map((f) => ({ ...f, number: index(f.column) }))
  const fields =
    table.fields?.map((f) => ({
      ...f,
      numbers: f.columns.map(index),
      separator: f.separator ?? ""
    })) ??
    columns.map((c) => ({
      key: c.key,
      numbers: [c.number],
      separator: ""
    }))
  const compact = !table.columns && !table.summaryOnly
  const page: unknown[] = []
  const costs: number[] = []
  let bytes = 0,
    full = false,
    matchedRows = 0
  // Finish statistics even after this page fills. No output path accumulates
  // all matches. Yield periodically for the UI, cancellation and grant changes.
  for (const [i, entry] of sheet.rows.entries()) {
    if (i % 512 === 0) {
      await setImmediate()
      signal.throwIfAborted()
    }
    const { row, values } = entry
    if (row < (table.startRow ?? 1)) continue
    if (row > (table.endRow ?? 1048576)) break
    if (
      !columns.some((c) => values[c.number]?.trim()) ||
      filters?.some((f) => !matches(values[f.number] ?? "", f))
    )
      continue
    if (!compact) for (const c of columns) c.stats.add(values[c.number] ?? "")
    if (++matchedRows <= offset || full || table.summaryOnly) continue
    let units = 0
    const data: Record<string, string> = Object.create(null)
    for (const field of fields) {
      const parts = field.numbers.map((n) => values[n] ?? "")
      units +=
        parts.reduce((sum, value) => sum + value.length, 0) +
        field.separator.length * (parts.length - 1)
      if (units > maxBytes) {
        full = true
        break
      }
      data[field.key] = parts.join(field.separator)
    }
    if (!full) {
      const record = table.columns ? { row, values: data } : [row, ...Object.values(data)]
      const cost = escaped(JSON.stringify(record)) + (page.length ? 1 : 0)
      if (bytes + cost > maxBytes) full = true
      else {
        page.push(record)
        costs.push(cost)
        bytes += cost
      }
    }
  }
  if (offset && offset >= matchedRows) throw new Error(unavailable)
  const result = {
    sheet: sheet.name,
    ...(compact && { rowFormat: ["原行号", ...selected] }),
    summary: {
      matchedRows,
      columns: compact ? undefined : Object.fromEntries(columns.map((c) => [c.key, c.stats]))
    },
    note: compact
      ? "仅含匹配的可见非空行，公式只用已有缓存。"
      : "统计覆盖指定范围内所选列至少一项非空且符合筛选的全部可见行。只用索引值，跳过隐藏区域，公式仅用已有缓存。数值仅含普通十进制（整数最多24位，小数最多12位）。",
    offset
  }
  return { result, page, costs, bytes, bounds }
}
