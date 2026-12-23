import AdmZip from "adm-zip"
import sharp from "sharp"
import {
  croppedWord,
  visualDocx,
  visualPptx,
  visualXlsx,
  mixedSheetDrawings
} from "../../../tests/support/document-attachment-fixtures.mjs"
import * as XLSX from "xlsx"
import { describe, expect, it, vi } from "vitest"
import {
  OFFICE_PREVIEW_MAX_OUTPUT_BYTES,
  isOfficePreviewImage
} from "../../shared/workspace-file-preview"
import { parseOfficeFilePreview, uncachedOfficeFormula } from "./office-preview"

function docx(body: string): Buffer {
  const zip = new AdmZip()
  zip.addFile(
    "[Content_Types].xml",
    Buffer.from(
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
    )
  )
  zip.addFile(
    "_rels/.rels",
    Buffer.from(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`
    )
  )
  zip.addFile(
    "word/document.xml",
    Buffer.from(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
    )
  )
  return zip.toBuffer()
}

function workbook(sheet: XLSX.WorkSheet, sheets = 1): Buffer {
  const book = XLSX.utils.book_new()
  for (let index = 0; index < sheets; index++)
    XLSX.utils.book_append_sheet(book, sheet, `表${index + 1}`)
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer
}

describe("bounded Office semantic preview", () => {
  it("keeps tabs and newlines inside the original XLSB cell", async () => {
    const book = XLSX.utils.book_new()
    const cells = [["left\tright"], ["part a\npart b"]]
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(cells), "Sales")
    const input = XLSX.write(book, { type: "buffer", bookType: "xlsb" })
    const preview = await parseOfficeFilePreview(input, "table.xlsb", vi.fn())
    expect(preview).toMatchObject({
      kind: "spreadsheet", truncated: false,
      sheets: [{ rows: [["## Sheet: Sales"], ["R1C1", "left\tright"], ["R2C1", "part a\npart b"]] }]
    })
    const { parseBinaryWorkbook } = await import("../binary-workbook")
    expect(parseBinaryWorkbook(input)).toBe("## Sheet: Sales\nR1C1\tleft\tright\nR2C1\tpart a\npart b")
  })

  it("preserves Chinese paragraphs and real table cells without touching source bytes", async () => {
    const input = docx(
      `<w:p><w:r><w:t>合成核验报告</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>N2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>-7.20</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    )
    const copy = Buffer.from(input)
    const result = await parseOfficeFilePreview(input, "报告.docx", () => {})
    expect(result.kind).toBe("docx")
    if (result.kind !== "docx") throw new Error("expected docx")
    expect(result.html).toContain("<p>合成核验报告</p>")
    expect(result.html).toContain("<table>")
    expect(result.html).toContain("N2")
    expect(result.html).toContain("-7.20")
    expect(input.equals(copy)).toBe(true)
  })

  it("previews only the embedded image and never reads links or returns resource URLs", async () => {
    const drawing = (relationship: string) =>
      `<w:p><w:r><w:drawing><wp:inline><wp:docPr descr="图片"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip ${relationship}/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
    const zip = new AdmZip(docx(drawing('r:embed="embedded"') + drawing('r:link="linked"')))
    zip.updateFile(
      "word/document.xml",
      Buffer.from(
        zip
          .getEntry("word/document.xml")!
          .getData()
          .toString()
          .replace(
            "<w:document ",
            '<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" '
          )
      )
    )
    zip.addFile(
      "word/_rels/document.xml.rels",
      Buffer.from(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="embedded" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image.png"/><Relationship Id="linked" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://example.invalid/private.png" TargetMode="External"/></Relationships>'
      )
    )
    zip.addFile(
      "word/media/image.png",
      await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
        .png()
        .toBuffer()
    )
    const mammoth = await import("mammoth")
    const originalConverter = mammoth.images.imgElement
    const imageReaders: ReturnType<typeof vi.spyOn>[] = []
    const converter = vi.spyOn(mammoth.images, "imgElement").mockImplementation((convert) =>
      originalConverter((image) => {
        for (const method of [
          "read",
          "readAsBuffer",
          "readAsArrayBuffer",
          "readAsBase64String"
        ] as const)
          imageReaders.push(vi.spyOn(image, method))
        return convert(image)
      })
    )
    try {
      const preview = await parseOfficeFilePreview(zip.toBuffer(), "images.docx", () => {})
      if (preview.kind !== "docx") throw new Error("expected docx")
      expect(preview.html).toContain('data-office-image="0"')
      expect(preview.images).toHaveLength(1)
      expect(preview.html).toContain("图片为外部链接或无法读取")
      expect(preview.html).not.toMatch(/<img\b|data:|https:|src=|example.invalid/)
      expect(imageReaders).toHaveLength(8)
      for (const reader of imageReaders.slice(4)) expect(reader).not.toHaveBeenCalled()
    } finally {
      converter.mockRestore()
    }
  })

  it("keeps only the authored Word caption and rejects hidden Word text", async () => {
    const png = await sharp({ create: { width: 2, height: 3, channels: 3, background: "blue" } })
      .png()
      .toBuffer()
    const zip = new AdmZip(visualDocx([png]))
    const part = "word/document.xml"
    const body = zip.readAsText(part)
    zip.updateFile(
      part,
      Buffer.from(
        body.replace("</w:body>", "<w:p><w:r><w:t>图 5 客户原题注</w:t></w:r></w:p></w:body>")
      )
    )
    const result = await parseOfficeFilePreview(zip.toBuffer(), "caption.docx", () => {})
    if (result.kind !== "docx") throw new Error("expected docx")
    expect(result.html).toMatch(
      /Row 1<span data-office-image="0".*<\/span><\/p><p>图 5 客户原题注<\/p>/
    )
    expect(result.html).not.toMatch(/原文第|【图|图 1/)
    zip.updateFile(part, Buffer.from(body.replace("<w:r>", "<w:r><w:rPr><w:vanish/></w:rPr>")))
    await expect(parseOfficeFilePreview(zip.toBuffer(), "hidden.docx", () => {})).rejects.toThrow()
  })

  it("previews high resolution Word diagrams beyond both old pixel cutoffs", async () => {
    const png = await sharp({
      create: { width: 4100, height: 4100, channels: 3, background: "red" }
    }).png().toBuffer()
    const preview = await parseOfficeFilePreview(visualDocx(Array(5).fill(png)), "large.docx", () => {})
    if (preview.kind !== "docx") throw new Error("expected docx")
    expect(preview.images).toHaveLength(5)
    expect(preview.images?.every(isOfficePreviewImage)).toBe(true)
    expect(preview.html).not.toMatch(/外部链接|超过预览|无法解码/)
  }, 15000)

  it("projects only Unicode text in the Word crop, escaping markup and rejecting invalid offsets", async () => {
    const parse = async (corrupt = false) => {
      const result = await parseOfficeFilePreview(croppedWord(["<图&>"], corrupt), "crop.docx", () => {})
      if (result.kind !== "docx") throw new Error("expected docx")
      expect(result.html).not.toMatch(/MATRIX_HIDDEN_VALUE|PRIVATE|<图/)
      return result.html
    }
    expect(await parse()).toContain("&lt;图&amp;&gt;")
    expect(await parse(true)).toContain("暂不支持预览此 EMF 图片")
  })

  it("refuses disguised vectors, over-wide images and more than 256 drawings", async () => {
    const png = async (width: number) =>
      sharp({ create: { width, height: 1, channels: 3, background: "blue" } })
        .png()
        .toBuffer()
    const data = visualDocx([
      Buffer.from('<svg><image href="file:///secret"/></svg>'),
      await png(8193),
      ...Array(255).fill(await png(4))
    ])
    const preview = await parseOfficeFilePreview(data, "images.docx", () => {})
    if (preview.kind !== "docx") throw new Error("expected docx")
    expect(preview.html.match(/图片格式或尺寸不支持/g)).toHaveLength(2)
    expect(preview.html).toContain("配图超过预览上限")
    expect(preview.images).toHaveLength(254)
    expect(preview.html).not.toMatch(/file:|secret|<svg/)
  })

  it("keeps uncached formulas visible without fabricating zero or executing them", async () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ["合计", 0],
      ["缓存零", 0],
      ["金额", -7.2]
    ])
    sheet.B1 = { t: "n", f: "SUM(B3:B3)" }
    sheet.B2 = { t: "n", v: 0, f: "1-1", z: "0.00" }
    sheet.B3.z = "0.00"
    const result = await parseOfficeFilePreview(workbook(sheet), "金额.xlsx", () => {})
    if (result.kind !== "spreadsheet") throw new Error("expected workbook")
    expect(result.sheets[0].rows).toEqual([
      ["合计", "=SUM(B3:B3)（未计算）"],
      ["缓存零", "0.00"],
      ["金额", "-7.20"]
    ])
    expect(uncachedOfficeFormula({ t: "z", v: 0, f: "SUM(A1:A3)" })).toBe("=SUM(A1:A3)（未计算）")
    expect(uncachedOfficeFormula({ t: "n", v: 0, f: "1-1" })).toBeUndefined()
  })

  it("limits rows before projecting cells and marks the preview as partial", async () => {
    const sheet = XLSX.utils.aoa_to_sheet(Array.from({ length: 205 }, (_, i) => [`行${i}`]))
    const result = await parseOfficeFilePreview(workbook(sheet), "rows.xlsx", () => {})
    if (result.kind !== "spreadsheet") throw new Error("expected workbook")
    expect(result.sheets[0].rows).toHaveLength(200)
    expect(result.sheets[0].rows.at(-1)).toEqual(["行199"])
    expect(result.sheets[0].truncated).toBe(true)
    expect(result.truncated).toBe(true)
  })

  it("rejects wide and too-many-sheet documents before the full workbook parser", async () => {
    await expect(
      parseOfficeFilePreview(
        workbook(XLSX.utils.aoa_to_sheet([Array(51).fill("x")])),
        "wide.xlsx",
        () => {}
      )
    ).rejects.toThrow(/50 列/)
    await expect(
      parseOfficeFilePreview(
        workbook(XLSX.utils.aoa_to_sheet([["x"]]), 21),
        "sheets.xlsx",
        () => {}
      )
    ).rejects.toThrow(/20 张/)
  })

  it("does not allow implicit cell coordinates to bypass the column budget", async () => {
    const zip = new AdmZip(workbook(XLSX.utils.aoa_to_sheet([["x"]])))
    zip.updateFile(
      "xl/worksheets/sheet1.xml",
      Buffer.from(
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row>${'<c t="n"><v>1</v></c>'.repeat(51)}</row></sheetData></worksheet>`
      )
    )
    await expect(parseOfficeFilePreview(zip.toBuffer(), "implicit.xlsx", () => {})).rejects.toThrow(
      /超过上限/
    )
  })

  it("keeps ordered slide text, tables, repeated images and omission notices without captions", async () => {
    const png = await sharp({ create: { width: 10, height: 8, channels: 3, background: "red" } })
      .png()
      .toBuffer()
    const zip = new AdmZip(visualPptx(png, 4))
    const change = (path: string, transform: (xml: string) => string) =>
      zip.updateFile(path, Buffer.from(transform(zip.readAsText(path))))
    change("ppt/presentation.xml", (xml) =>
      xml.replace("s1", "temp").replace("s3", "s1").replace("temp", "s3")
    )
    change("ppt/slides/slide2.xml", (xml) => xml.replace("<p:sld ", '<p:sld show="0" '))
    change("ppt/slides/slide3.xml", (xml) =>
      xml.replace(
        "</p:spTree>",
        "<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>表格&lt;img&gt;&amp;原文</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree>"
      )
    )
    change("ppt/slides/_rels/slide1.xml.rels", (xml) =>
      xml.replace(
        'Target="../media/image1.png"',
        'Target="https://example.invalid/bad.png" TargetMode="External"'
      )
    )
    const preview = await parseOfficeFilePreview(zip.toBuffer(), "slides.PPTX", () => {})
    if (preview.kind !== "pptx") throw new Error("expected pptx")
    expect(preview.html).toMatch(
      /第 1 张幻灯片.*D3_SLIDE_3.*data-office-image="0".*<table><tr><td><p>表格&lt;img&gt;&amp;原文.*第 3 张幻灯片.*D3_SLIDE_1.*外部链接.*第 4 张幻灯片.*data-office-image="1" data-office-ordinal="3"/
    )
    expect(preview.html).not.toMatch(/D3_HIDDEN|D3_SLIDE_2|原文第|【图|<img|https?:|src=/)
    expect(preview.images).toHaveLength(2)
    expect(preview.images?.every(isOfficePreviewImage)).toBe(true)
  })

  it("rejects forged presentation XML and never reinterprets legacy Office binaries", async () => {
    const zip = new AdmZip(visualPptx(Buffer.of(1), 1))
    const data = zip.toBuffer()
    const offset = data.lastIndexOf(Buffer.from("ppt/slides/slide1.xml")) - 46
    data.writeUInt32LE(1, offset + 24)
    await expect(parseOfficeFilePreview(data, "bad.pptx", () => {})).rejects.toThrow(/实际解压长度/)
    for (const ext of ["doc", "ppt", "xls"])
      await expect(
        parseOfficeFilePreview(zip.toBuffer(), "legacy." + ext, () => {})
      ).rejects.toThrow()
  })

  it.each(["external", "emf", "missing"] as const)(
    "keeps XLSX drawings in row order after a %s image",
    async (first) => {
      const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "green" } })
        .png()
        .toBuffer()
      const zip = new AdmZip(mixedSheetDrawings(png, first))
      const path = "xl/worksheets/sheet1.xml"
      zip.updateFile(
        path,
        Buffer.from(
          zip
            .readAsText(path)
            .replace('ref="A1:B1"', 'ref="A1:B6"')
            .replace("</sheetData>", '<row r="6"><c r="A6"><v>99</v></c></row></sheetData>')
        )
      )
      const result = await parseOfficeFilePreview(zip.toBuffer(), "报告.xlsx", () => {})
      if (result.kind !== "spreadsheet") throw new Error("expected workbook")
      expect(result.sheets[0].rows.at(-1)?.[0]).toBe("99")
      expect(result.sheets[0].drawings).toEqual([
        {
          row: 1,
          column: 2,
          ordinal: 1,
          reason: expect.stringMatching(first === "emf" ? /EMF/ : /外部链接|无法读取/)
        },
        { row: 4, column: 2, ordinal: 2, image: 0 }
      ])
      expect(result.images).toHaveLength(1)
      expect(isOfficePreviewImage(result.images?.[0])).toBe(true)
      expect(result.notice).toContain("图表")
      expect(JSON.stringify(result)).not.toContain("example.invalid")
    }
  )

  it("omits hidden sheets, rows, columns and merged cells, including hidden drawings", async () => {
    const book = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([
      ["head", "private-column", "amount"],
      ["private-row"],
      ["merged-secret", 1, "tail"]
    ])
    sheet["!rows"] = [{}, { hidden: true }]
    sheet["!cols"] = [{}, { hidden: true }]
    sheet["!merges"] = [XLSX.utils.decode_range("A3:B3")]
    XLSX.utils.book_append_sheet(book, sheet, "Visible")
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["private-sheet"]]), "Hidden")
    XLSX.utils.book_set_sheet_visibility(book, 1, 1)
    const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer
    const preview = await parseOfficeFilePreview(bytes, "private.xlsx", () => {})
    if (preview.kind !== "spreadsheet") throw new Error("expected workbook")
    expect(preview.sheets).toHaveLength(1)
    expect(preview.sheets[0].rows).toEqual([
      ["head", "", "amount"],
      ["", "", ""],
      ["", "", "tail"]
    ])
    expect(preview.notice).toMatch(/隐藏.*合并/)
    expect(JSON.stringify(preview)).not.toMatch(/private|merged-secret|Hidden/)

    const zip = new AdmZip(visualXlsx(Buffer.of(1)))
    const part = "xl/worksheets/sheet1.xml"
    zip.updateFile(
      part,
      Buffer.from(
        zip.readAsText(part).replace("</sheetData>", '<row r="5" hidden="1"></row></sheetData>')
      )
    )
    const hidden = await parseOfficeFilePreview(zip.toBuffer(), "hidden.xlsx", () => {})
    if (hidden.kind !== "spreadsheet") throw new Error("expected workbook")
    expect(hidden.sheets[0].drawings).toBeUndefined()
    expect(hidden.images).toBeUndefined()
  })

  it("retains bounded prefixes for oversized text, nodes, slides and cell grids", async () => {
    const text = "长".repeat(OFFICE_PREVIEW_MAX_OUTPUT_BYTES)
    const long = docx("<w:p><w:r><w:t>开头" + text + "结尾</w:t></w:r></w:p>")
    const nodes = docx("<w:p><w:r><w:t>开头</w:t></w:r></w:p>".repeat(2100))
    const slides = new AdmZip(visualPptx(Buffer.of(1), 1))
    const path = "ppt/slides/slide1.xml"
    slides.updateFile(
      path,
      Buffer.from(slides.readAsText(path).replace("D3_SLIDE_1", "开头" + text))
    )
    for (const input of [long, nodes, slides.toBuffer()]) {
      const result = await parseOfficeFilePreview(
        input,
        input === long || input === nodes ? "large.docx" : "large.pptx",
        () => {}
      )
      if (result.kind === "spreadsheet") throw new Error("expected document")
      expect(result.html).toContain("开头")
      expect(result.html).not.toContain("结尾")
      expect(result.html).toContain("仅显示部分内容")
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
        OFFICE_PREVIEW_MAX_OUTPUT_BYTES
      )
    }
    const sheet = XLSX.utils.aoa_to_sheet(
      Array.from({ length: 200 }, () => Array(50).fill("非空金额"))
    )
    const result = await parseOfficeFilePreview(workbook(sheet), "cells.xlsx", () => {})
    if (result.kind !== "spreadsheet") throw new Error("expected workbook")
    expect(result.truncated).toBe(true)
    expect(result.sheets[0].rows[0][0]).toBe("非空金额")
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      OFFICE_PREVIEW_MAX_OUTPUT_BYTES
    )
  })

  it("honors cancellation both before parsing and before returning a result", async () => {
    const input = docx("<w:p><w:r><w:t>核验</w:t></w:r></w:p>")
    await expect(
      parseOfficeFilePreview(input, "report.docx", () => {
        throw new Error("cancelled")
      })
    ).rejects.toThrow("cancelled")
    let checks = 0
    await expect(
      parseOfficeFilePreview(input, "report.docx", () => {
        if (++checks === 3) throw new Error("cancelled")
      })
    ).rejects.toThrow("cancelled")
  })

  it("rejects corrupt or unsupported formats without a fallback interpretation", async () => {
    await expect(parseOfficeFilePreview(Buffer.from("bad"), "bad.docx", () => {})).rejects.toThrow()
    await expect(parseOfficeFilePreview(Buffer.from("bad"), "bad.xlsx", () => {})).rejects.toThrow()
    await expect(parseOfficeFilePreview(Buffer.from("bad"), "bad.pdf", () => {})).rejects.toThrow(
      /不支持此格式/
    )
  })
})
