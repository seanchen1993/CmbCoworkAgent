import AdmZip from "adm-zip"
import { expect, it, vi } from "vitest"
import * as XLSX from "xlsx"
import { parseFileBytes } from "../file-parser"
import type { CaptureDraftPreview } from "./protocol"

it("reads visible horizontal and vertical labels once without requiring a workbook edit", async () => {
  const file = XLSX.utils.book_new()
  const grid = XLSX.utils.aoa_to_sheet([
    ["Region", "COVERED", "Amount"],
    ["North", "January", 0],
    ["COVERED", "February", 2]
  ])
  grid["!merges"] = ["A1:B1", "A2:A3"].map(ref => XLSX.utils.decode_range(ref))
  grid.C2 = { t: "n", f: "1-1", v: 0 }
  XLSX.utils.book_append_sheet(file, grid, "Report")
  const data: Buffer = XLSX.write(file, { type: "buffer", bookType: "xlsx" })
  for (const localExcerpt of [true, undefined] as const) {
    const result = await parseFileBytes("report.xlsx", Uint8Array.from(data).buffer,
      96000, false, false, undefined, { chatFile: true, fairText: true, localExcerpt })
    expect(result.content).toContain("Region,,Amount")
    expect(result.content).toContain("North,January,0")
    expect(result.content).not.toMatch(/COVERED|1-1/)
    expect(result.visualNotice).toBeUndefined()
    expect(result.truncated).toBe(false)
  }
  const { parseOfficeFilePreview } = await import("../workspace-file-preview/office-preview")
  const preview = await parseOfficeFilePreview(data, "report.xlsx", () => {})
  if (preview.kind !== "spreadsheet") throw new Error("expected workbook")
  expect(preview.sheets[0].rows).toEqual([
    ["Region", "", "Amount"], ["North", "January", "0"], ["", "February", "2"]
  ])
  expect(preview.notice).toBeFalsy()
})

const workbook = "xl/workbook.xml"
const rels = "xl/_rels/workbook.xml.rels"
const sheet = "xl/worksheets/sheet1.xml"
const book = XLSX.utils.book_new()
const visible = XLSX.utils.aoa_to_sheet([
  ["HEAD", "PRIVATE-COLUMN", 1],
  ["PRIVATE-MERGE", 2, "TAIL"],
  ["PRIVATE-ROW"]
])
visible["!rows"] = [{}, {}, { hidden: true }]
visible["!cols"] = [{}, { hidden: true }]
visible["!merges"] = [XLSX.utils.decode_range("A2:B2")]
XLSX.utils.book_append_sheet(book, visible, "Report")
XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["PRIVATE-SHEET"]]), "Hidden")
XLSX.utils.book_set_sheet_visibility(book, 1, 1)
const bytes: Buffer = XLSX.write(book, { type: "buffer", bookType: "xlsx" })

function read(path: string, before: string, after: string, preview: CaptureDraftPreview) {
  const archive = new AdmZip(bytes)
  const xml = archive.readAsText(path)
  expect(xml).toContain(before)
  archive.updateFile(path, Buffer.from(xml.replace(before, after)))
  return parseFileBytes(
    "report.xlsx",
    Uint8Array.from(archive.toBuffer()).buffer,
    96000,
    true,
    false,
    undefined,
    { chatFile: true, fairText: true, localExcerpt: true },
    preview
  )
}

it.each([
  [sheet, 'hidden="1"', "hidden='1'"],
  [sheet, 'hidden="1"', 'ht="0" hidden="1"'],
  [sheet, 'hidden="true"', 'width="0" hidden="1"'],
  [workbook, 'state="hidden"', "state='veryHidden'"],
  [
    workbook,
    'r:id="rId1"',
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"'
  ],
  [sheet, 'hidden="true"', "hidden='1'"],
  [sheet, "<sheetData>", '<sheetFormatPr zeroHeight="0"/><sheetData>']
])(
  "keeps only verifiably visible cells in the preview and both boundaries for %s %s",
  async (path, before, after) => {
    const preview = vi.fn<CaptureDraftPreview>()
    const result = await read(path, before, after, preview)
    expect(result.content).not.toMatch(/PRIVATE|Hidden/)
    const snapshot = preview.mock.calls[0][0]
    expect(snapshot.content).toBe(result.content)
    expect(snapshot.excerpt?.head?.text).toBe("HEAD,,1")
    expect(snapshot.excerpt?.tail?.text).toBe(",,TAIL")
  }
)

it.each([
  [sheet, 'hidden="1"', 'ht="0" hidden="0"'],
  [sheet, 'hidden="true"', 'width="0" hidden="false"'],
  [sheet, 'hidden="true"', 'width="-1" hidden="1"'],
  [sheet, 'hidden="1"', 'hidden=\t"1"'],
  [sheet, 'hidden="1"', 'hidden=\r\n"1"'],
  [sheet, 'hidden="1"', 'hidden="&#49;"'],
  [sheet, 'hidden="1"', "hidden='&#x31;'"],
  [sheet, 'hidden="1"', 'hidden="true"'],
  [sheet, 'hidden="1"', 'hidden="1" x:hidden="0"'],
  [sheet, 'r="3" hidden', 'r=\n"3" hidden'],
  [sheet, 'r="A3"', 'r="A4"'],
  [sheet, 'r="B1"', 'r="A1"'],
  [sheet, 'r="C1"', 'r="XFE1"'],
  [sheet, 'hidden="true"', 'hidden="tr&#117;e"'],
  [sheet, 'min="2"', 'min=\n"2"'],
  [sheet, 'max="2"', 'max="&#50;"'],
  [sheet, 'max="2"', 'max="2" ext:max="999999999"'],
  [sheet, 'max="2"', 'max="2" max_ignored="999999999"'],
  [sheet, "<sheetData>", '<sheetFormatPr zeroHeight="&#49;"/><sheetData>'],
  [sheet, "<sheetData>", "<sheetFormatPr zeroHeight='true'/><sheetData>"],
  [sheet, 'ref="A2:B2"', "ref='A2:B2'"],
  [sheet, 'ref="A2:B2"', 'ref="A2&#58;B2"'],
  [sheet, "<mergeCell ref=", "<x:mergeCell ref="],
  [workbook, 'state="hidden"', 'state=\t"hidden"'],
  [workbook, 'state="hidden"', 'state=\n"hidden"'],
  [workbook, 'state="hidden"', 'state="h&#105;dden"'],
  [workbook, 'state="hidden"', 'state="hidden" ext:state="visible"'],
  [workbook, 'r:id="rId2"', 'r:id="missing"'],
  [workbook, 'r:id="rId2"', 'xmlns:r="urn:unknown" r:id="rId2"'],
  ["_rels/.rels", 'Target="xl/workbook.xml"', 'Target="xl/other.xml"'],
  [rels, 'Id="rId2"', 'Id="rId1"'],
  [rels, 'Target="worksheets/sheet2.xml"', 'Target="worksheets/sheet1.xml"'],
  [rels, 'Target="worksheets/sheet1.xml"', 'Target=\t"worksheets/sheet1.xml"']
])(
  "refuses ambiguous sheet metadata in %s at %s → %s before publishing any text",
  async (path, before, after) => {
    const preview = vi.fn<CaptureDraftPreview>()
    await expect(read(path, before, after, preview)).rejects.toThrow(/无法核对|列展开/)
    expect(preview).not.toHaveBeenCalled()
  }
)
