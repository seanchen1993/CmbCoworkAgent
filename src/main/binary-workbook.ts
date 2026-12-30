import { DOMParser } from "@xmldom/xmldom"
import type { Range } from "xlsx"
import {
  assertBoundedOfficeArchive,
  checkedOfficeData,
  checkOfficeDirectory
} from "./office-archive"
import { filterMergedCells, invalidWorkbook as invalid } from "./workbook-visibility"

// BIFF12 records are length-prefixed. Skip extensions without interpreting
// future records as active sheet content or expanding ranges into a full grid.
function* records(bytes: Buffer, check?: () => void) {
  let pos = 0,
    count = 0
  function number(limit: number) {
    let result = 0
    for (let i = 0; i < limit; i++) {
      const b = bytes.readUInt8(pos++)
      result += (b & 127) << (7 * i)
      if (!(b & 128)) return result
    }
    return invalid()
  }
  const extensions: number[] = []
  while (pos < bytes.length) {
    if (!(count++ % 1024)) check?.()
    if (count > 1_000_000) invalid()
    const type = number(2)
    const length = number(4)
    if (pos + length > bytes.length) invalid()
    const data = bytes.subarray(pos, pos + length)
    pos += length
    if (type === 0x23 || type === 0x25) {
      if (extensions.length > 16) invalid()
      extensions.push(type + 1)
    } else if (type === 0x24 || type === 0x26) {
      if (extensions.pop() !== type) invalid()
    } else if (!extensions.length) yield { type, data }
    else if (type <= 0x13 || [0x3c, 0x3e, 0x91, 0x92, 0x9c, 0xb0, 0x1e5].includes(type)) invalid()
  }
  if (extensions.length) invalid()
}

function wide(data: Buffer, start: number) {
  const n = data.readUInt32LE(start)
  const end = start + 4 + n * 2
  if (n > 32767 || end > data.length) invalid()
  return data.toString("utf16le", start + 4, end)
}

function xmlRoot(bytes: Buffer, localName: string, ns: string) {
  if (bytes.length > 1024 * 1024) invalid()
  const xml = bytes.toString("utf8")
  if (
    xml.includes("<!") ||
    xml.includes("\0") ||
    xml.includes("\uFFFD") ||
    (xml.match(/[<=]/g)?.length ?? 0) > 40000
  )
    invalid()
  const doc = new DOMParser({ errorHandler: invalid }).parseFromString(xml, "application/xml")
  const root = doc.documentElement
  if (
    !root ||
    root.localName !== localName ||
    root.namespaceURI !== "http://schemas.openxmlformats.org/package/2006/" + ns
  )
    invalid()
  return root
}

function links(bytes: Buffer) {
  const root = xmlRoot(bytes, "Relationships", "relationships")
  const entries = new Map<string, { type: string; target: string }>()
  const prefix = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
  for (const el of Array.from(root.getElementsByTagNameNS("*", "*"))) {
    const id = el.getAttribute("Id")
    if (
      el.parentNode !== root ||
      el.namespaceURI !== root.namespaceURI ||
      el.localName !== "Relationship" ||
      !id ||
      entries.has(id)
    )
      invalid()
    const type = el.getAttribute("Type") ?? ""
    entries.set(id, {
      type: type.startsWith(prefix) ? type.slice(prefix.length) : "",
      target: el.hasAttribute("TargetMode") ? "" : (el.getAttribute("Target") ?? "")
    })
  }
  return entries
}

// MS-XLSB §2.4 BrtCell*, BrtShort* and BrtFmla*. Read stored values only;
// never interpret or retain formula tokens, comments, macros or hyperlinks.
function cellValue(type: number, value: Buffer, strings: string[]) {
  switch (type) {
    case 1:
      return ""
    case 2: {
      const rk = value.readInt32LE()
      const bytes = Buffer.alloc(8)
      bytes.writeInt32LE(rk & ~3, 4)
      const number = (rk & 2 ? rk >> 2 : bytes.readDoubleLE()) / (rk & 1 ? 100 : 1)
      if (!Number.isFinite(number)) invalid()
      return String(number)
    }
    case 3:
    case 11:
      return "#ERROR"
    case 4:
    case 10:
      return value.readUInt8() ? "TRUE" : "FALSE"
    case 5:
    case 9: {
      const number = value.readDoubleLE()
      if (!Number.isFinite(number)) invalid()
      return String(number)
    }
    case 6:
    case 8:
      return wide(value, 0)
    case 7:
      return strings[value.readUInt32LE()] ?? invalid()
    case 0x3e:
      return wide(value, 1)
    default:
      return invalid()
  }
}

// The legacy passage stream uses raw numbers and a generic error marker.
// Preserve it for historical commitments while retaining the exact cell type
// for table operations. Never turn a literal "#ERROR" into an error code.
type StoredCell = string | { raw: string; error: number } | { raw: string; format: number }
type SheetObserver = (
  title: string, values: ReadonlyMap<number, StoredCell>, hidden: Set<number>, date1904: boolean
) => void

function readBinaryWorkbook(
  buffer: Buffer,
  emit: (row: string[], title: string) => void,
  check?: () => void,
  charge?: (size: number, media: boolean) => void,
  onSheet?: SheetObserver
) {
  const zip = assertBoundedOfficeArchive(buffer)
  const entries = zip.getEntries()
  checkOfficeDirectory(buffer, entries)
  if (new Set(entries.map((e) => e.entryName.toLowerCase())).size !== entries.length) invalid()
  const used = new Set<string>()
  function read(name: string) {
    check?.()
    const entry = zip.getEntry(name)
    if (!entry || entry.entryName !== name || used.has(name)) invalid()
    used.add(name)
    charge?.(entry.header.size, false)
    return checkedOfficeData(entry, buffer)
  }
  const types = xmlRoot(read("[Content_Types].xml"), "Types", "content-types")
  const manifest = new Map<string, string>()
  for (const el of Array.from(types.getElementsByTagNameNS("*", "*"))) {
    if (el.parentNode !== types || el.namespaceURI !== types.namespaceURI) invalid()
    const part =
      el.localName === "Override" ? el.getAttribute("PartName") : el.getAttribute("Extension")
    if (!part || manifest.has(part)) invalid()
    manifest.set(part, el.getAttribute("ContentType") ?? "")
  }
  if (
    (manifest.get("/xl/workbook.bin") ?? manifest.get("bin")) !==
    "application/vnd.ms-excel.sheet.binary.macroEnabled.main"
  )
    invalid()
  const roots = [...links(read("_rels/.rels")).values()].filter((r) => r.type === "officeDocument")
  if (roots.length !== 1 || !/^\/?xl\/workbook\.bin$/.test(roots[0].target)) invalid()
  const rels = links(read("xl/_rels/workbook.bin.rels"))
  const targets = new Set<string>()
  const strings: string[] = []
  const formats: number[] = []
  for (const { type, target } of rels.values()) {
    if (type === "sharedStrings") {
      if (!/^(?:\/xl\/)?sharedStrings\.bin$/.test(target)) invalid()
      for (const item of records(read("xl/sharedStrings.bin"), check)) {
        if (item.type === 0x13) {
          if (strings.length >= 250_000) invalid()
          strings.push(wide(item.data, 1))
        }
      }
    }
    if (type === "styles") {
      if (!/^(?:\/xl\/)?styles\.bin$/.test(target)) invalid()
      let cells = false
      for (const item of records(read("xl/styles.bin"), check)) {
        if (item.type === 0x269) cells = true
        if (item.type === 0x26a) cells = false
        if (cells && item.type === 0x2f) formats.push(item.data.readUInt16LE(2))
      }
    }
  }
  const mergeBudget = { remaining: 1024 * 1024 }
  let hasValues = false
  let chars = 4_000_000,
    cells = 250_000,
    columns = 1024 * 1024
  let date1904 = false
  let bundles = 0
  for (const { type, data } of records(read("xl/workbook.bin"), check)) {
    if (type === 0x8f || type === 0x90) {
      if (bundles !== type - 0x8f) invalid()
      bundles++
    }
    if (type === 0x99) date1904 = !!(data.readUInt32LE() & 1)
    if (type !== 0x9c) continue // BrtBundleSh
    const hidden = data.readUInt32LE()
    const id = wide(data, 8)
    const title = wide(data, 12 + id.length * 2)
    const relation = rels.get(id)
    if (
      bundles !== 1 ||
      hidden > 2 ||
      !title ||
      title.length > 31 ||
      relation?.type !== "worksheet" ||
      !/^(?:\/xl\/)?worksheets\/[\w-]+\.bin$/.test(relation.target)
    )
      invalid()
    const path = "xl/" + relation.target.replace(/^\/xl\//, "")
    if (targets.has(path) || manifest.get("/" + path) !== "application/vnd.ms-excel.worksheet")
      invalid()
    targets.add(path)
    if (hidden) continue

    const merges: Range[] = []
    const hiddenRows = new Set<number>(),
      hiddenCols = new Set<number>()
    const values = new Map<number, StoredCell>()
    let row = -1,
      col = -1,
      lastCol = -1,
      stage = 0
    const sheet = read(path)
    if (
      sheet.toString("hex", 0, 3) !== "810100" ||
      sheet.toString("hex", sheet.length - 3) !== "820100"
    )
      invalid()
    for (const { type: kind, data: d } of records(sheet, check)) {
      if (kind === 0x1e5) {
        // Reject sheet-wide hidden defaults and ambiguous dimensions.
        if (
          stage ||
          d.length !== 12 ||
          !d.readUInt32LE() ||
          !d.readUInt16LE(4) ||
          !d.readUInt16LE(6) ||
          d[8] & 2
        )
          invalid()
      } else if (kind === 0x3c) {
        const first = d.readUInt32LE(),
          last = d.readUInt32LE(4)
        if (
          stage ||
          d.length !== 18 ||
          first <= lastCol ||
          first > last ||
          last >= 16384 ||
          (columns -= last - first + 1) < 0
        )
          invalid()
        lastCol = last
        if (d[16] & 1 || !d.readUInt32LE(8)) for (let i = first; i <= last; i++) hiddenCols.add(i)
      } else if (kind === 0x91 || kind === 0x92) {
        if (stage !== kind - 0x91) invalid()
        stage++
      } else if (kind === 0) {
        const next = d.readUInt32LE()
        if (stage !== 1 || d.length < 17 || next <= row || next >= 1048576) invalid()
        row = next
        col = -1
        if (d[11] & 16 || !d.readUInt16LE(8)) hiddenRows.add(row)
      } else if (kind === 0xb0) {
        if (stage !== 2 || d.length !== 16 || merges.length >= 100_000) invalid()
        merges.push({
          s: { r: d.readUInt32LE(), c: d.readUInt32LE(8) },
          e: { r: d.readUInt32LE(4), c: d.readUInt32LE(12) }
        })
      } else if (kind <= 0x12 || kind === 0x3e) {
        const short = kind >= 12 && kind <= 18
        const next = short ? col + 1 : d.readUInt32LE()
        if (stage !== 1 || row < 0 || next <= col || next >= 16384 || --cells < 0) invalid()
        col = next
        if (hiddenRows.has(row) || hiddenCols.has(col)) continue
        const style = d.readUIntLE(short ? 0 : 4, 3)
        // A user format may suppress a value. Never expose the underlying
        // value when a display format cannot be verified.
        if ((formats.length || style) && !(formats[style] < 164)) invalid()
        const tag = short ? kind - 11 : kind
        const payload = d.subarray(short ? 4 : 8)
        const raw = cellValue(tag, payload, strings)
        if ((chars -= raw.length) < 0) invalid()
        if (!raw.trim()) continue
        const address = row * 16384 + col
        if (onSheet && (tag === 3 || tag === 11))
          values.set(address, { raw, error: payload.readUInt8() })
        else if (onSheet && (tag === 2 || tag === 5 || tag === 9))
          values.set(address, { raw, format: formats[style] ?? 0 })
        else values.set(address, raw)
      }
    }
    if (stage !== 2) invalid()
    filterMergedCells(
      merges,
      mergeBudget,
      (r, c) => !hiddenRows.has(r) && !hiddenCols.has(c),
      (r, c) => values.delete(r * 16384 + c)
    )
    onSheet?.(title, values, hiddenCols, date1904)
    if (values.size) {
      hasValues = true
      emit(["## Sheet: " + title], title)
    }
    for (const [address, value] of values) {
      const location = "R" + (Math.floor(address / 16384) + 1) + "C" + ((address % 16384) + 1)
      emit([location, typeof value === "string" ? value : value.raw], title)
    }
  }
  if (bundles !== 2 || !hasValues) invalid()
}

export function parseBinaryWorkbook(
  buffer: Buffer,
  check?: () => void,
  charge?: (size: number, media: boolean) => void,
  onSheet?: SheetObserver,
  onCell?: (value: string, location: string) => void
) {
  const lines: string[] = []
  visitBinaryWorkbook(buffer, (row, title) => {
    if (row.length === 2) onCell?.(row[1], title + " " + row[0])
    lines.push(row.join("\t"))
  }, check, charge, onSheet)
  return lines.join("\n")
}

// Keep the cell boundary intact for display, even when a value contains tabs
// or line breaks. Consumers publish their result only after validation succeeds.
export function visitBinaryWorkbook(
  buffer: Buffer,
  emit: (row: string[], title: string) => void,
  check?: () => void,
  charge?: (size: number, media: boolean) => void,
  onSheet?: SheetObserver
) {
  check?.()
  try {
    readBinaryWorkbook(buffer, emit, check, charge, onSheet)
  } catch (error) {
    check?.()
    if (error instanceof RangeError || error instanceof TypeError) invalid()
    throw error
  }
}
