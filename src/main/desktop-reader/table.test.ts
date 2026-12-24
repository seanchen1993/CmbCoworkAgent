import { createHash } from "node:crypto"
import AdmZip from "adm-zip"
import * as XLSX from "xlsx"
import { describe, expect, it, vi } from "vitest"
import { parseSourceProjection, ProjectionBudget } from "../attachment-reader/index-source"
import { readTable, TableCollector, tableSchema, type TableRequest } from "./table"

const signal = new AbortController().signal

async function index(bytes: Buffer, ext = "xlsx", deferred = true) {
  let textComplete = false
  const parsed = await parseSourceProjection(
    "book." + ext,
    Uint8Array.from(bytes),
    createHash("sha256").update(bytes).digest("hex"),
    {
      check: vi.fn(),
      budget: new ProjectionBudget(),
      risk: vi.fn(),
      desktopCoverage(ok) {
        textComplete = ok
      },
      deferred: deferred ? { chargeEntry: vi.fn(), describeFigure: vi.fn() } : undefined
    }
  )
  return { ...parsed, textComplete }
}

function workbook(
  sheet: XLSX.WorkSheet,
  bookType: XLSX.BookType = "xlsx",
  second?: "visible" | "hidden"
) {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, "Sheet A")
  if (second) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["SECRET"]]), "Other")
    if (second === "hidden") XLSX.utils.book_set_sheet_visibility(book, 1, 1)
  }
  return XLSX.write(book, { type: "buffer", bookType }) as Buffer
}

const read = async (doc: Awaited<ReturnType<typeof index>>, table: TableRequest) =>
  JSON.parse((await readTable(doc, table, 0, 4096, signal)).text)

describe("local visible table queries", () => {
  it("discovers sparse visible blocks and original bounds without guessing row limits", async () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ["id", "SECRET", null, "code"],
      ["01", "SECRET", null, "foo"],
      [],
      ["SECRET"],
      [null, null, null, "bar"]
    ])
    sheet["!cols"] = [{}, { hidden: true }]
    sheet["!rows"] = [{}, {}, {}, { hidden: true }]
    const doc = await index(workbook(sheet))
    const result = await read(doc, {})
    expect(result.bounds).toEqual({
      firstRow: 1,
      lastRow: 5,
      firstColumn: "A",
      lastColumn: "D",
      visibleColumns: ["A", "C", "D"]
    })
    expect(result.rowFormat).toEqual(["原行号", "A", "C", "D"])
    expect(result.rows).toEqual([
      [1, "id", "", "code"],
      [2, "01", "", "foo"],
      [5, "", "", "bar"]
    ])
    expect(result.summary).toEqual({ matchedRows: 3 })
    expect((await read(doc, { summaryOnly: true })).summary.columns.C.nonEmpty).toBe(0)
    expect((await read(doc, { columns: ["A"], endRow: 1 })).bounds).toEqual(result.bounds)
    const wide = await index(Buffer.from("a" + ",".repeat(32) + "z"), "csv")
    await expect(read(wide, {})).rejects.toThrow("A–AG")
    expect((await read(wide, { columns: ["AG"] })).rows[0].values.AG).toBe("z")
  })

  it("lists visible sheets without reading values and batches filtered statistics by sheet", async () => {
    const book = XLSX.utils.book_new()
    for (const [i, name] of ["甲", "隐藏", "乙", "缺缓存", "丙", "缺列"].entries()) {
      const rows = [
        ["id", "amount", "SECRET"],
        ["keep", i * 10 + 1, "SECRET"],
        ["skip", i * 10 + 2],
        [],
        ["keep", i * 10 + 3],
        ["keep", i * 10 + 4]
      ]
      const sheet = XLSX.utils.aoa_to_sheet(name === "缺列" ? [["id"], ["keep"]] : rows)
      sheet["!rows"] = [{}, {}, {}, {}, { hidden: true }]
      sheet["!cols"] = [{}, {}, { hidden: true }]
      if (name === "缺缓存") {
        sheet.B2.f = "1+1"
        delete sheet.B2.v
      }
      XLSX.utils.book_append_sheet(book, sheet, name)
    }
    XLSX.utils.book_set_sheet_visibility(book, 1, 2)
    const doc = await index(XLSX.write(book, { type: "buffer", bookType: "xlsx" }))
    const inventory = await read(doc, {})
    expect(inventory.visibleSheetCount).toBe(5)
    expect(inventory.sheets[1]).toMatchObject({
      sheetNumber: 2,
      sheet: "乙",
      bounds: { firstRow: 1, lastRow: 6, visibleColumns: ["A", "B"] },
      indexedRows: 4
    })
    expect(inventory.sheets[2].unavailable).toBeTruthy()
    expect(JSON.stringify(inventory)).not.toMatch(/SECRET|隐藏|keep|amount/)
    const query = {
      allSheets: true,
      summaryOnly: true,
      startRow: 2,
      columns: ["B"],
      filters: [{ column: "A", op: "eq" as const, value: "keep" }]
    }
    const result = await read(doc, query)
    expect(result.sheets).toMatchObject([
      { sheet: "甲", summary: { matchedRows: 2, columns: { B: { sum: 5 } } } },
      { sheet: "乙", summary: { matchedRows: 2, columns: { B: { sum: 45 } } } },
      { sheet: "缺缓存", unavailable: expect.any(String) },
      { sheet: "丙", summary: { matchedRows: 2, columns: { B: { sum: 85 } } } },
      { sheet: "缺列", unavailable: expect.any(String) }
    ])
    expect(JSON.stringify(result)).not.toMatch(/SECRET|隐藏|keep|amount/)
    for (const patch of [
      { sheet: "甲" }, { sheetNumber: 2 }, { summaryOnly: false },
      { fields: [{ key: "a", columns: ["B"] }] }
    ]) expect(tableSchema.safeParse({ ...query, ...patch }).success).toBe(false)
    const controller = new AbortController()
    const pending = readTable(doc, query, 0, 4096, controller.signal)
    controller.abort(new Error("cancel"))
    await expect(pending).rejects.toThrow("cancel")
  })

  it("keeps sheet pages within the byte budget with independent ordinals and no omissions", async () => {
    const collector = new TableCollector(".xlsx")
    for (let i = 0; i < 30; i++) {
      collector.begin('分页"表' + i, [])
      collector.cell(1, 1, String(i))
    }
    const doc = { tables: collector.sheets, textComplete: true }
    for (const query of [{}, { allSheets: true, summaryOnly: true }]) {
      const seen: number[] = []
      let offset: number | undefined = 0
      do {
        const page = await readTable(doc, query, offset, 900, signal)
        expect(Buffer.byteLength(JSON.stringify(page.text))).toBeLessThanOrEqual(900)
        const { sheets, end } = JSON.parse(page.text)
        expect(end).toBe(page.next === undefined)
        expect(sheets.length).toBeLessThan(30)
        for (const item of sheets) seen.push(item.sheetNumber)
        offset = page.next
      } while (offset !== undefined)
      expect(seen).toEqual(Array.from({ length: 30 }, (_, i) => i + 1))
      await expect(readTable(doc, query, 0, 100, signal)).rejects.toThrow("预算")
      await expect(readTable(doc, query, 30, 900, signal)).rejects.toThrow()
    }
  })

  it("drops optional bounds before sacrificing the last fitting record in a narrow window", async () => {
    const doc = await index(Buffer.from("0001\n0002"), "csv")
    for (const query of [{}, { columns: ["A"] }]) {
      const data = await read(doc, query)
      expect(data.bounds).toBeDefined()
      const frame = { ...data, end: false, bounds: undefined, rows: data.rows.slice(0, 1) }
      const bytes = Buffer.byteLength(JSON.stringify(JSON.stringify(frame)))
      const first = await readTable(doc, query, 0, bytes, signal)
      expect(first.next).toBe(1)
      expect(JSON.parse(first.text)).toEqual(JSON.parse(JSON.stringify(frame)))
      expect(Buffer.byteLength(JSON.stringify(first.text))).toBe(bytes)
    }
  })

  it("preserves literal values and rejects application-specific extraction parameters", async () => {
    const doc = await index(workbook(XLSX.utils.aoa_to_sheet([["01**", "*123"]])))
    const columns = ["A", "B"]
    const field = { key: "code", columns, separator: "/" }
    expect((await read(doc, { columns, fields: [field] })).rows).toEqual([
      { row: 1, values: { code: "01**/*123" } }
    ])
    for (const extra of [{ mask: "*" }, { length: 4 }])
      expect(tableSchema.safeParse({ columns, fields: [{ ...field, ...extra }] }).success).toBe(false)
  })

  it("counts independent left and right blocks by physical row, even when a row spans passages", async () => {
    const sheet = XLSX.utils.aoa_to_sheet(
      Array.from({ length: 144 }, (_, i) =>
        i === 0
          ? ["ID", "Note", null, "Right", "Amount"]
          : i === 30
            ? []
            : [
                i === 3 ? null : i,
                i === 42 ? '"quote",\r\n' + "长".repeat(1000) : i % 2 ? "odd" : null,
                null,
                i <= 100 ? "R" + i : null,
                i <= 100 ? i : null
              ]
      )
    )
    const doc = await index(workbook(sheet))
    expect(doc.passages.length).toBeGreaterThan(144)
    const left = await read(doc, { columns: ["A"], startRow: 2, summaryOnly: true })
    expect(left.summary.matchedRows).toBe(141)
    expect(left.rows).toBeUndefined()
    const right = await read(doc, { columns: ["D", "E"], startRow: 2, summaryOnly: true })
    expect(right.summary).toMatchObject({
      matchedRows: 99,
      columns: { E: { numeric: 99, sum: 5020, min: 1, max: 100 } }
    })
    const sparse = await read(doc, {
      columns: ["A"],
      startRow: 30,
      endRow: 34,
      filters: [{ column: "B", op: "empty" }]
    })
    expect(sparse.rows).toEqual([{ row: 33, values: { A: "32" } }])
    const projected = await read(doc, {
      columns: ["A", "D", "E"],
      startRow: 43,
      endRow: 44,
      filters: [
        { column: "D", op: "contains", value: "R" },
        { column: "E", op: "lte", value: "42" }
      ],
      fields: [
        { key: "name", columns: ["A", "D"], separator: "-" },
        { key: "amount", columns: ["E"] }
      ]
    })
    expect(projected.rows).toEqual([{ row: 43, values: { name: "42-R42", amount: "42" } }])
    expect((await read(doc, { columns: ["A"], startRow: 144 })).rows).toEqual([
      { row: 144, values: { A: "143" } }
    ])
  })

  it.each(["xlsx", "xlsm", "xlsb"] as const)(
    "honors hidden rows, columns, sheets and merges in %s",
    async (ext) => {
      const sheet = XLSX.utils.aoa_to_sheet([
        ["name", "SECRET", "amount"],
        ["SECRET", "SECRET", "SECRET"],
        ["SECRET", "SECRET", "0.1"],
        ["A", "SECRET", "0.2"]
      ])
      sheet["!rows"] = [{}, { hidden: true }]
      sheet["!cols"] = [{}, { hidden: true }]
      sheet["!merges"] = [XLSX.utils.decode_range("A3:B3")]
      const doc = await index(workbook(sheet, ext, "hidden"), ext)
      expect(JSON.stringify(doc.tables)).not.toContain("SECRET")
      const out = await read(doc, { columns: ["A", "C"], startRow: 2 })
      expect(out.rows).toEqual([
        { row: 3, values: { A: "", C: "0.1" } },
        { row: 4, values: { A: "A", C: "0.2" } }
      ])
      expect(out.summary.columns.C.sum).toBe(0.3)
      await expect(read(doc, { columns: ["A"], sheet: "Other" })).rejects.toThrow()
      await expect(read(doc, { columns: ["B"] })).rejects.toThrow()
      await expect(
        read(doc, { columns: ["A"], filters: [{ column: "B", op: "empty" }] })
      ).rejects.toThrow()
    }
  )

  it("retains a cached Excel #NAME? error for filtering and JSON projection", async () => {
    const sheet = XLSX.utils.aoa_to_sheet([["id", "result"], [1, 0], [2], [3, 1]])
    sheet.B2 = { t: "e", v: 0x1d, f: "MISSING()" }
    const doc = await index(workbook(sheet))
    const result = await read(doc, {
      startRow: 2,
      columns: ["A", "B"],
      filters: [{ column: "B", op: "eq", value: "#NAME?" }],
      fields: [
        { key: "id", columns: ["A"] },
        { key: "error", columns: ["B"] }
      ]
    })
    expect(result.rows).toEqual([{ row: 2, values: { id: "1", error: "#NAME?" } }])
    expect(result.summary.columns.B).toMatchObject({ nonEmpty: 1, numeric: 0 })
    const blank = await read(doc, { columns: ["A"], filters: [{ column: "B", op: "empty" }] })
    expect(blank.rows).toEqual([{ row: 3, values: { A: "2" } }])
    expect(JSON.stringify(doc.tables)).not.toContain("MISSING()")
  })

  function errorWorkbook(value: string, standalone = false, hidden = false) {
    const sheet = XLSX.utils.aoa_to_sheet([
      ["id", "result"],
      [standalone ? null : 1, 0],
      [2, 4],
      [3, 5]
    ])
    sheet.B2 = { t: "e", v: 0x1d, f: "MISSING()" }
    if (hidden) sheet["!rows"] = [{}, { hidden: true }]
    const zip = new AdmZip(workbook(sheet, "xlsx", "visible"))
    const path = "xl/worksheets/sheet1.xml"
    zip.updateFile(path, Buffer.from(zip.readAsText(path).replace("#NAME?", value)))
    return zip.toBuffer()
  }

  it.each(["#SPILL!", "#CALC!"])(
    "counts cached %s errors without changing the passage stream",
    async (value) => {
      for (const standalone of [false, true]) {
        const bytes = errorWorkbook(value, standalone)
        const doc = await index(bytes)
        const query = { sheet: "Sheet A", columns: ["A", "B"], startRow: 2 }
        const result = await read(doc, query)
        expect(result.rows[0]).toEqual({ row: 2, values: { A: standalone ? "" : "1", B: value } })
        expect(result.summary).toMatchObject({
          matchedRows: 3,
          columns: { B: { nonEmpty: 3, numeric: 2, sum: 9 } }
        })
        const empty = await read(doc, { ...query, filters: [{ column: "B", op: "empty" }] })
        expect(empty.summary.matchedRows).toBe(0)
        expect(doc.passages).toEqual((await index(bytes, "xlsx", false)).passages)
        expect(JSON.stringify(doc.tables)).not.toContain("MISSING()")
      }
    }
  )

  it("rejects unrecognized visible Excel errors only on the affected sheet", async () => {
    const doc = await index(errorWorkbook("UNVERIFIED", true))
    await expect(read(doc, { sheetNumber: 1, columns: ["A", "B"] })).rejects.toThrow("无法核实")
    expect((await read(doc, { sheetNumber: 2, columns: ["A"] })).rows[0].values.A).toBe("SECRET")
    const hidden = await index(errorWorkbook("UNVERIFIED", false, true))
    const result = await read(hidden, { sheetNumber: 1, columns: ["A", "B"], startRow: 2 })
    expect(result.summary.matchedRows).toBe(2)
    expect(JSON.stringify(hidden.tables)).not.toContain("UNVERIFIED")
  })

  it("distinguishes XLSB error codes without changing legacy passages", async () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ["id", "result", "rate", "date"],
      [1, 0, 0.3, 45000],
      [2, 0, 0.32, 1],
      [3, "#ERROR"]
    ])
    sheet.B2 = { t: "e", v: 0x1d }
    sheet.B3 = { t: "e", v: 0x07 }
    sheet.C2.z = sheet.C3.z = "0%"
    sheet.D2.z = "m/d/yy"
    const data = workbook(sheet, "xlsb")
    const doc = await index(data, "xlsb")
    const rows = await read(doc, { columns: ["B"], startRow: 2 })
    expect(rows.rows.map((item: { values: { B: string } }) => item.values.B)).toEqual([
      "#NAME?",
      "#DIV/0!",
      "#ERROR"
    ])
    const rates = await read(doc, { columns: ["C"], startRow: 2 })
    expect(rates.rows.map((item: { values: { C: string } }) => item.values.C)).toEqual([
      "30%",
      "32%"
    ])
    expect(rates.summary.columns.C.numeric).toBe(0)
    const dates = await read(doc, { columns: ["D"], startRow: 2 })
    expect(dates.rows[0].values.D).toBe("3/15/23")
    expect(dates.summary.columns.D.sum).toBe(1)
    for (const op of ["eq", "ne"] as const) {
      const query = { columns: ["B"], startRow: 2, filters: [{ column: "B", op, value: "#NAME?" }] }
      expect((await read(doc, query)).summary.matchedRows).toBe(op === "eq" ? 1 : 2)
    }
    expect(doc.passages).toEqual((await index(data, "xlsb", false)).passages)
    sheet.B2.v = 0x7e
    const unknown = await index(workbook(sheet, "xlsb"), "xlsb")
    await expect(read(unknown, { columns: ["B"] })).rejects.toThrow()
  })

  it.each(["column", "row"])("excludes an uncached formula in a hidden %s from statistics", async hidden => {
    const sheet = XLSX.utils.aoa_to_sheet([["id", "amount", "unused"], [1, 20, 1], [2, 30, 2]])
    sheet.C3.f = "MISSING()"
    delete sheet.C3.v
    if (hidden === "row") sheet["!rows"] = [{}, {}, { hidden: true }]
    else sheet["!cols"] = [{}, {}, { hidden: true }]
    const doc = await index(workbook(sheet))
    const out = await read(doc, { columns: ["A", "B"], startRow: 2 })
    expect(out.summary.columns.B.sum).toBe(hidden === "row" ? 20 : 50)
    expect(JSON.stringify(doc.tables)).not.toContain("MISSING")
  })

  it("rejects unknown scopes, incomplete streams and missing formula caches", async () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ["a", "b"],
      ["name", 2]
    ])
    sheet.B2.f = "1+1"
    const bytes = workbook(sheet, "xlsx", "visible")
    const doc = await index(bytes)
    await expect(read(doc, { columns: ["A"] })).rejects.toThrow("多张")
    const query = { sheet: "Sheet A", columns: ["B"] }
    const out = await read(doc, query)
    expect(out.rows[1].values.B).toBe("2")
    expect(JSON.stringify(out)).not.toContain("1+1")
    await expect(read({ ...doc, textComplete: false }, query)).rejects.toThrow()
    await expect(read(doc, { ...query, columns: ["Z"] })).rejects.toThrow()
    expect((await index(bytes, "xlsx", false)).tables).toBeUndefined()
    const legacy = await index(workbook(sheet, "xls"), "xls")
    expect(legacy.tables).toBeUndefined()
    delete sheet.B2.v
    const missing = await index(workbook(sheet, "xlsx", "visible"))
    await expect(read(missing, query)).rejects.toThrow()
    expect((await read(missing, { columns: ["A"], sheetNumber: 2 })).rows[0].values.A).toBe(
      "SECRET"
    )
  })

  it.each(["csv", "tsv"])(
    "parses quoted %s records before projection and counts physical line starts",
    async (ext) => {
      const s = ext === "csv" ? "," : "\t"
      const value = "first" + s + '""\r\nsecond'
      const doc = await index(
        Buffer.from("A" + s + "B\r\n\r\n1" + s + '"' + value + '"\r\n2' + s + "3"),
        ext
      )
      expect((await read(doc, { columns: ["A", "B"], startRow: 2 })).rows).toEqual([
        { row: 3, values: { A: "1", B: value.replace('""', '"') } },
        { row: 5, values: { A: "2", B: "3" } }
      ])
      expect((await index(Buffer.from("a" + s + '"bad"after'), ext)).tables).toBeUndefined()
    }
  )

  it("completes the local scan on every page and never splits a record or leaks other fields", async () => {
    const doc = await index(
      Buffer.from(
        Array.from({ length: 40 }, (_, i) => i + ',SECRET,"符号 \\""' + i + '"').join("\n")
      ),
      "csv"
    )
    const query = { columns: ["A", "C"] }
    const rows: number[] = []
    let offset: number | undefined = 0
    do {
      const page = await readTable(doc, query, offset, 880, signal)
      expect(Buffer.byteLength(JSON.stringify(page.text))).toBeLessThanOrEqual(880)
      expect(page.text).not.toContain("SECRET")
      const data = JSON.parse(page.text)
      expect(data.summary.matchedRows).toBe(40)
      expect(data.end).toBe(page.next === undefined)
      expect(data.offset).toBe(rows.length)
      expect(data.rows.length).toBeGreaterThan(0)
      expect(data.rows.length).toBeLessThan(40)
      for (const item of data.rows) rows.push(item.row)
      offset = page.next
    } while (offset !== undefined)
    expect(rows).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
    await expect(readTable(doc, query, 0, 10, signal)).rejects.toThrow("预算")
    const controller = new AbortController()
    const pending = readTable(doc, query, 0, 4096, controller.signal)
    controller.abort(new Error("cancel"))
    await expect(pending).rejects.toThrow("cancel")
  })

  it("sums exact decimal strings and excludes non-decimal display formats from comparisons", async () => {
    const doc = await index(Buffer.from("9007199254740993\n-0.125\n1e3\n10%\n1/2"), "csv")
    const result = await read(doc, { columns: ["A"], summaryOnly: true })
    expect(result.summary.columns.A).toEqual({
      nonEmpty: 5,
      numeric: 2,
      min: -0.125,
      max: "9007199254740993",
      sum: "9007199254740992.875"
    })
    const filtered = await read(doc, {
      columns: ["A"],
      filters: [{ column: "A", op: "gt", value: "0" }]
    })
    expect(filtered.rows).toEqual([{ row: 1, values: { A: "9007199254740993" } }])
  })

  it("discards oversized indexes and rejects ambiguous or executable requests", () => {
    const collector = new TableCollector(".csv")
    collector.cell(1, 1, "x".repeat(8 * 1024 * 1024))
    expect(collector.sheets).toBeUndefined()
    for (const patch of [
      { columns: ["XFE"] },
      { columns: [] },
      { columns: ["A", "A"] },
      { startRow: 4, endRow: 2 },
      { filters: [{ column: "A", op: "gt", value: "NaN" }] },
      { fields: [{ key: "__proto__", columns: ["A"] }] },
      { fields: [{ key: "X", columns: ["B"] }] },
      { fields: [{ key: "X", columns: ["A"], script: "return 1" }] }
    ])
      expect(tableSchema.safeParse({ columns: ["A"], ...patch }).success).toBe(false)
  })
})
