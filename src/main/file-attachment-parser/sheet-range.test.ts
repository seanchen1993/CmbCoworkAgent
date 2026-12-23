import AdmZip from "adm-zip"
import { describe, expect, it } from "vitest"
import * as XLSX from "xlsx"
import { compileAttachmentMessageV2 } from "../../shared/attachment-message-v2"
import {
  attachmentSelectionSchema,
  hasNarrowedAttachmentSelection
} from "../../shared/attachment-selection"
import type { DraftExcerpt } from "../../shared/file-jobs"
import { MAX_WORKBOOK_UNITS, resolveSheetRange } from "../../shared/sheet-range"
import { DraftExcerptCache, draftExcerpts } from "../draft-excerpts"
import { DraftTextCandidates } from "../draft-text-candidates"
import { parseFileBytes } from "../file-parser"
import { boundedDraftPreview } from "./protocol"

async function parse(bytes: Buffer, filename = "明细.xlsx") {
  let excerpt!: DraftExcerpt
  const file = await parseFileBytes(
    filename,
    Uint8Array.from(bytes).buffer,
    96000,
    false,
    false,
    undefined,
    { chatFile: true, fairText: true, localExcerpt: true },
    (data) => {
      excerpt = data.excerpt!
    }
  )
  return { file, excerpt }
}

function book() {
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["OTHER"]]), "汇总")
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["SECRET-SHEET"]]), "SECRET")
  XLSX.utils.book_set_sheet_visibility(wb, 1, 2)
  const sheet = XLSX.utils.aoa_to_sheet([
    ["OUTSIDE", "id", "SECRET-COL", "amount", "flag", "units", "OUTSIDE"],
    ["OUTSIDE", "line\n2", "SECRET-COL", 7, null, 5, "OUTSIDE"],
    ["OUTSIDE", "SECRET-ROW", "SECRET-COL", 71, 7, 0, "OUTSIDE"],
    ["VISIBLE-MERGED-HEADING", "MERGED-SECRET", "SECRET-COL", 8, null, 1, "OUTSIDE"]
  ])
  sheet["!rows"] = [{}, {}, { hidden: true }]
  sheet["!cols"] = [{}, {}, { hidden: true }]
  sheet["!merges"] = [XLSX.utils.decode_range("A4:B4")]
  XLSX.utils.book_append_sheet(wb, sheet, "销售")
  const archive = new AdmZip(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }))
  const path = "xl/worksheets/sheet3.xml"
  const xml = archive
    .readAsText(path)
    .replace(
      '<c r="D2"><v>7</v></c>',
      '<c r="D2"><f>PRIVATE()</f><v>7</v></c>' + '<c r="E2" t="b"><f>UNREADABLE()</f></c>'
    )
  expect(xml).toContain("UNREADABLE")
  archive.updateFile(path, Buffer.from(xml))
  return archive.toBuffer()
}

const selected = { sheet: 3, range: "B2:F4" }

describe("verified worksheet rectangles", () => {
  it("keeps original positions without reading another column, hidden row or merged value", async () => {
    const { file, excerpt } = await parse(book())
    const workbook = excerpt.workbook!
    expect(file.content.match(/VISIBLE-MERGED-HEADING/g)).toHaveLength(1)
    expect(workbook.sheets.map((sheet) => sheet.sheet)).toEqual([1, 3])
    expect(JSON.stringify({ file, excerpt })).not.toMatch(/SECRET|PRIVATE|UNREADABLE|FALSE/)
    expect(excerpt.search?.marks.some(([, at]) => at === "第 3 张表，A2:G2")).toBe(true)
    const result = resolveSheetRange(workbook, selected)
    expect(result.location).toBe('第 3 张表 "销售" · B2:F4')
    expect(result.text).toContain('B2 "line\\n2"')
    expect(result.text).toContain("C2 （隐藏，已排除）")
    expect(result.text).toContain('D2 （公式缓存）"7"')
    expect(result.text).toContain("E2 （公式无可读缓存）")
    expect(result.text).toContain("B4 （合并，已排除）")
    expect(result.text).toContain("E4 （空）")
    expect(result.text).not.toMatch(/VISIBLE-MERGED-HEADING|OUTSIDE|OTHER|SECRET|PRIVATE|UNREADABLE|FALSE/)
    expect(boundedDraftPreview({ content: file.content, truncated: true, excerpt })).toBe(true)
    for (const invalid of [
      { ...workbook, sheets: [...workbook.sheets, ...workbook.sheets] },
      { ...workbook, sheets: [{ ...workbook.sheets[0], formulas: ["XFE1"] }] },
      {
        ...workbook,
        sheets: [{ ...workbook.sheets[0], cells: { A1: "a".repeat(MAX_WORKBOOK_UNITS) } }]
      }
    ])
      expect(
        boundedDraftPreview({
          content: "",
          truncated: true,
          excerpt: { ...excerpt, workbook: invalid }
        })
      ).toBe(false)
    for (const range of ["C1:C4", "A3:F3", "B4", "A4:B4", "E2", "H1", "B2:B5"])
      expect(() => resolveSheetRange(workbook, { ...selected, range })).toThrow()
    expect(() => resolveSheetRange(workbook, { sheet: 2, range: "A1" })).toThrow()
    expect(() => resolveSheetRange(undefined, selected)).toThrow("失效")
  })

  it("supports binary XLS without replacing coordinates with CSV row numbers", async () => {
    const wb = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([["LEFT", "RIGHT"]])
    sheet["!cols"] = [{ hidden: true }, { wch: 20 }]
    XLSX.utils.book_append_sheet(wb, sheet, "Data")
    const { excerpt } = await parse(XLSX.write(wb, { type: "buffer", bookType: "xls" }), "data.xls")
    const passage = resolveSheetRange(excerpt.workbook, { sheet: 1, range: "B1" })
    expect(passage.text).toContain('B1 "RIGHT"')
    expect(passage.text).not.toContain("LEFT")
    expect(JSON.stringify(excerpt)).not.toContain("LEFT")
    expect(() => resolveSheetRange(excerpt.workbook, { sheet: 1, range: "A1" })).toThrow()
  })

  it("preserves boundary samples if the worksheet would exceed the draft budget", async () => {
    const { excerpt } = await parse(book())
    const cache = new DraftExcerptCache(2200)
    const ticket = { token: "token", attachmentId: "id", attempt: 1 }
    const file = { draftTextToken: "candidate" }
    cache.remember(
      {
        owner: 7,
        draft: "draft",
        entry: "project",
        authority: "project",
        ticket,
        assertCurrent: () => undefined
      },
      file,
      excerpt
    )
    const retained = cache.read(file, 7)
    expect(retained?.tail).toEqual(excerpt.tail)
    expect(retained?.workbook).toBeUndefined()
    expect(cache.read(file, 8)).toBeNull()
    cache.releaseDocument(7, ticket)
  })

  it("rejects injected values, invalid coordinates and mixed offset modes", () => {
    for (const text of [
      ...["A0", "A01", "A", "A1:B", "B1:A2", "a1", "A1:B2:C3", "XFE1", "A1048577", "A1\n"].map(
        (range) => ({ ...selected, range })
      ),
      { ...selected, sheet: 0 },
      { ...selected, text: "forged" },
      { ...selected, start: 0, end: 1 }
    ])
      expect(
        attachmentSelectionSchema.safeParse({ text, figures: [], entry: "project" }).success
      ).toBe(false)
  })

  it("does not represent dropped rows as blanks or split oversized values", async () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet(Array.from({ length: 80 }, (_, row) => [row, "X".repeat(9000)])),
      "Data"
    )
    const { excerpt } = await parse(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }))
    expect(excerpt.workbook?.partial).toBe(true)
    expect(JSON.stringify(excerpt.workbook).length).toBeLessThan(MAX_WORKBOOK_UNITS)
    expect(resolveSheetRange(excerpt.workbook, { sheet: 1, range: "A1" }).text).toContain('A1 "0"')
    expect(() => resolveSheetRange(excerpt.workbook, { sheet: 1, range: "A80" })).toThrow("超出")
    expect(() => resolveSheetRange(excerpt.workbook, { sheet: 1, range: "B1" })).toThrow("过大")
  })

  it.each(["ordinary", "project", "feature"] as const)(
    "freezes only verified values for %s",
    async (entry) => {
      const { file, excerpt } = await parse(book())
      const jobs = new DraftTextCandidates()
      const ticket = { token: crypto.randomUUID(), attachmentId: "id", attempt: 1 }
      const seal = () => "signature"
      const draft = jobs.preview(
        3,
        entry,
        { ...file, attachmentId: "id", selectionEntry: entry },
        3,
        seal
      )
      draftExcerpts.remember(
        {
          owner: 3,
          draft: entry,
          entry,
          authority: "test",
          ticket,
          assertCurrent: () => undefined
        },
        draft,
        excerpt
      )
      const send = (budget = 1000, figures: number[] = []) =>
        jobs.allocate(
          3,
          entry,
          [{ ...draft, selection: { text: selected, entry, figures } }],
          budget,
          seal
        )[0]
      try {
        const projected = send()
        expect(hasNarrowedAttachmentSelection([projected])).toBe(true)
        expect(projected.content).toBe(resolveSheetRange(excerpt.workbook, selected).text)
        expect(projected.draftTextToken).toBeUndefined()
        const { message } = compileAttachmentMessageV2(
          [{ type: "attachment", attachmentId: "id" }],
          [projected]
        )
        expect(message).toContain("B2:F4")
        expect(message).toContain("销售")
        expect(JSON.stringify({ message, projected })).not.toMatch(
          /OUTSIDE|OTHER|SECRET|PRIVATE|UNREADABLE/
        )
        expect(() => send(projected.content.length - 1)).toThrow("超过")
        expect(() => send(1000, [1])).toThrow()
      } finally {
        draftExcerpts.releaseDocument(3, ticket)
      }
      expect(() => send()).toThrow("失效")
    }
  )
})
