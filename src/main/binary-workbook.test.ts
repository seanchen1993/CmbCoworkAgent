import AdmZip from "adm-zip"
import { describe, expect, it } from "vitest"
import * as XLSX from "xlsx"
import { parseBinaryWorkbook } from "./binary-workbook"

function workbook(bookSST = false) {
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([
    ["表头", "SECRET col", true],
    ["SECRET row", "SECRET row", "SECRET row"],
    ["SECRET span", "SECRET col", "visible"],
    ["中段", "SECRET col", 32, 1.5],
    ["末尾", "SECRET col", "一次", "SECRET covered"]
  ])
  sheet["!rows"] = [{}, { hidden: true }]
  sheet["!cols"] = [{}, { hidden: true }]
  sheet["!merges"] = ["A3:B3", "C5:D5"].map((ref) => XLSX.utils.decode_range(ref))
  XLSX.utils.book_append_sheet(book, sheet, "可见")
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["SECRET sheet"]]), "SECRET name")
  book.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 2 }] }
  return XLSX.write(book, { type: "buffer", bookType: "xlsb", bookSST }) as Buffer
}

describe("binary Excel body projection", () => {
  it.each([true, false])("checks hidden sheets, rows, columns and merge spans (SST %s)", (sst) => {
    let total = 0
    const body = parseBinaryWorkbook(workbook(sst), undefined, (size, media) => {
      expect(media).toBe(false)
      total += size
    })
    expect(total).toBeGreaterThan(100)
    expect(body).toContain("## Sheet: 可见")
    expect(body).toContain("表头")
    expect(body).toContain("TRUE")
    expect(body).toContain("中段")
    expect(body).toContain("32")
    expect(body).toContain("1.5")
    expect(body).toContain("末尾")
    expect(body.match(/一次/g)).toHaveLength(1)
    expect(body).not.toContain("SECRET")
  })

  it("refuses a sheet with ambiguous default row visibility or truncated BIFF12", () => {
    for (const record of [
      Buffer.from([0xe5, 3, 12, 255, 255, 255, 255, 8, 0, 20, 0, 2, 0, 0, 0]),
      Buffer.from([0x91, 1, 0x80, 0x80, 0x80, 0x80])
    ]) {
      const zip = new AdmZip(workbook())
      const name = "xl/worksheets/sheet1.bin"
      const data = zip.getEntry(name).getData()
      zip.updateFile(name, Buffer.concat([data.subarray(0, 3), record, data.subarray(3)]))
      expect(() => parseBinaryWorkbook(zip.toBuffer())).toThrow("隐藏状态")
    }
  })

  it("rejects cross-boundary or ambiguous worksheet links", () => {
    for (const target of [
      "../other.bin",
      "worksheets/sheet2.bin",
      "https://host.invalid/file.bin"
    ]) {
      const zip = new AdmZip(workbook())
      const name = "xl/_rels/workbook.bin.rels"
      const data = zip.getEntry(name).getData().toString()
      zip.updateFile(name, Buffer.from(data.replace("worksheets/sheet1.bin", target)))
      expect(() => parseBinaryWorkbook(zip.toBuffer())).toThrow("隐藏状态")
    }
  })

  it("honours cancellation and inflation accounting", () => {
    const file = workbook()
    expect(() =>
      parseBinaryWorkbook(file, () => {
        throw new Error("cancel")
      })
    ).toThrow("cancel")
    expect(() =>
      parseBinaryWorkbook(file, undefined, () => {
        throw new Error("budget")
      })
    ).toThrow("budget")
  })
})
