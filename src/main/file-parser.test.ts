import { MAX_ATTACHMENT_DOCUMENT_BYTES, MAX_CHAT_IMAGE_REFERENCES } from "../shared/file-attachment"
import { mixedWorkbook, mixedWordDrawings, visualDocx, visualXlsx } from "../../tests/support/document-attachment-fixtures.mjs"
import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { legacyDocumentOptions } from "./file-attachment-parser/protocol"
import { DocumentImages } from "./document-attachment-images"
import { encode } from "iconv-lite"
import AdmZip from "adm-zip"
import {
  MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES,
  MAX_ATTACHMENT_TEXT_LENGTH,
  getSupportedExtensions,
  isSupportedFile,
  parseFileBytes
} from "./file-parser"

function bytes(value: string): ArrayBuffer {
  return Uint8Array.from(Buffer.from(value, "utf8")).buffer
}

describe("bounded attachment byte parser", () => {
  it("never emits part of a generated figure label or removes lookalike author text", async () => {
    const doc = bytes('<p>Hello<img src="data:image/png;base64,AAAA"></p>')
    const cut = await parseFileBytes("test.html", doc, 8, true)
    expect(cut).toMatchObject({ content: "Hello", figureAnchors: [], truncated: true, embeddedImageCount: 1 })
    expect((await parseFileBytes("test.html", doc, 10, true)).content).toBe("Hello【图 1】")
    expect((await parseFileBytes("test.html", bytes("<p>Hello【图 1】</p>"), 8)).content).toBe("Hello【图 ")
  })

  it("parses user-dropped text bytes without accepting a host file path", async () => {
    const result = await parseFileBytes("../../notes.md", bytes("# safe drop\ncontent"), 1_000)
    expect(result).toMatchObject({
      filename: "notes.md",
      filePath: "notes.md",
      content: "# safe drop\ncontent",
      mimeType: "text/markdown",
      truncated: false
    })
  })

  it("hard-bounds input bytes before format parsing", async () => {
    await expect(
      parseFileBytes("oversized.txt", new ArrayBuffer(MAX_ATTACHMENT_DOCUMENT_BYTES + 1))
    ).rejects.toThrow(/单个文档不能超过 50 MiB/)
  })

  it("hard-bounds output text and validates the requested character budget", async () => {
    const result = await parseFileBytes(
      "long.txt",
      bytes("x".repeat(MAX_ATTACHMENT_TEXT_LENGTH * 2))
    )
    expect(result.truncated).toBe(true)
    expect(result.content.length).toBeLessThan(32_000)
    await expect(parseFileBytes("bad.txt", bytes("x"), 0)).rejects.toThrow(
      /字符预算无效/
    )
  })

  it("decodes only the required prefix without breaking a multibyte sequence or surrogate pair", async () => {
    const text = "a".repeat(32767) + "中😀" + "z".repeat(100000)
    const short = await parseFileBytes("short.txt", bytes(text), 32769)
    expect(short.content).toBe("a".repeat(32767) + "中")
    expect(short.truncated).toBe(true)
    const long = await parseFileBytes("long.txt", bytes(text), 200_000)
    expect(long.content).toBe(text.slice(0, MAX_ATTACHMENT_TEXT_LENGTH))
    expect((await parseFileBytes("exact.txt", bytes("😀"), 2)).truncated).toBe(false)
  })

  it("rejects unsupported extensions without interpreting bytes", async () => {
    await expect(parseFileBytes("payload.exe", bytes("not executable"))).rejects.toThrow(
      /不支持的文件类型/
    )
  })

  it("matches supported attachment extensions consistently across POSIX and Windows paths", () => {
    for (const supported of [
      "report.txt",
      "REPORT.DOCX",
      "nested/dir/data.xlsx",
      "C:\\Users\\demo\\notes.MD",
      "dir/report.txt/",
      "..txt"
    ]) {
      expect(isSupportedFile(supported)).toBe(true)
    }
    for (const unsupported of ["", ".", "..", ".txt", "dir/.txt", "dir.txt/file", "photo.png", "archive.zip"]) {
      expect(isSupportedFile(unsupported)).toBe(false)
    }
  })

  it("uses the host filename rules for backslashes in attachment names", () => {
    expect(isSupportedFile("报告\\.txt")).toBe(process.platform !== "win32")
    expect(isSupportedFile("报告.txt\\")).toBe(process.platform === "win32")
  })

  it("keeps startup bot-files and document image helpers decoupled from static xlsx imports", () => {
    const botFilesSource = readFileSync(new URL("./ipc/bot-files.ts", import.meta.url), "utf8")
    const documentImagesSource = readFileSync(
      new URL("./document-attachment-images.ts", import.meta.url),
      "utf8"
    )
    expect(botFilesSource).not.toMatch(/from\s+["']\.\.\/file-parser["']/)
    expect(documentImagesSource).not.toMatch(/from\s+["']xlsx["']/)
  })

  it("rejects misleading ZIP expansion lengths before the Office library loads data", async () => {
    const archive = new AdmZip()
    archive.addFile("xl/workbook.xml", Buffer.alloc(1024 * 1024, 65))
    const payload = archive.toBuffer()
    const centralHeader = payload.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    payload.writeUInt32LE(1, centralHeader + 24)
    await expect(parseFileBytes("under.xlsx", Uint8Array.from(payload).buffer)).rejects.toThrow("实际解压")
  })

  it("rejects an Office archive whose declared expansion exceeds the hard budget", async () => {
    const archive = new AdmZip()
    archive.addFile("xl/workbook.xml", Buffer.from("x"))
    const payload = archive.toBuffer()
    const centralHeader = payload.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    expect(centralHeader).toBeGreaterThanOrEqual(0)
    payload.writeUInt32LE(MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES + 1, centralHeader + 24)
    await expect(
      parseFileBytes(
        "bomb.xlsx",
        Uint8Array.from(payload).buffer
      )
    ).rejects.toThrow(/解压|条目/)
  })
})

describe("chat document uploads", () => {
  it("extracts declared GBK HTML tables without script or template contents", async () => {
    const html = '<meta charset="gbk"><title>报告</title><script>hidden</script>' +
      '<table><tr><th>部门</th><th>金额</th></tr><tr><td>研发</td><td>42</td></tr></table>' +
      '<template>hidden</template><img src="https://example.invalid/">'
    const result = await parseFileBytes("report.HTM", Uint8Array.from(encode(html, "gbk")).buffer)
    expect(result.content).toContain("研发\t42")
    expect(result.content).toContain("报告")
    expect(result.content).not.toContain("hidden")
    expect(result.mimeType).toBe("text/html")
  })

  it("decodes undeclared GBK HTML beyond the ASCII detector sample", async () => {
    const html = "<p>" + "a".repeat(9000) + "价格核对</p>"
    const result = await parseFileBytes("report.html", Uint8Array.from(encode(html, "gbk")).buffer,
      24000, false, false, undefined, { chatFile: true, fairText: true, deferredPreview: true })
    expect(result.content).toContain("价格核对")
  })

  it("reads real encoding declarations after comments and raw script text", async () => {
    const html = "<!-- <meta charset=utf-8> -->" +
      "<script>const example = '<meta charset=utf-8>'</script>" +
      '<meta http-equiv="Content-Type" content="text/html; charset=gbk"><p>年度报告</p>'
    const file = Uint8Array.from(encode(html, "gbk")).buffer
    expect((await parseFileBytes("report.html", file)).content).toBe("年度报告")
    expect((await parseFileBytes("bom.html", bytes("\uFEFF<meta charset=gbk><p>年度报告</p>")))
      .content).toBe("年度报告")
  })

  it("preserves table columns across merged cells and resets spans between row groups", async () => {
    const html = `<table><thead><tr><th rowspan="0">组</th><th colspan="2">本期</th>
      <th>上期</th></tr><tr><td>A</td><td>B</td><td>C</td></tr></thead>
      <tbody><tr><td>新组</td><td rowspan="2">跨行</td><td>X</td></tr>
      <tr><td>末行</td><td>Y</td></tr></tbody></table>`
    const lines = (await parseFileBytes("table.html", bytes(html))).content.split(/\n+/)
    expect(lines).toEqual(["组\t本期\t\t上期", "\tA\tB\tC", "新组\t跨行\tX", "末行\t\tY"])
    await expect(parseFileBytes("wide.htm", bytes('<table><td colspan="9999999">x</td></table>')))
      .rejects.toThrow("表格列数")
  })

  it.each(["json", "jsonl", "yaml", "yml", "xml", "log", "tsv"])(
    "accepts %s and enforces the remaining character budget", async ext => {
      expect(getSupportedExtensions()).toContain("." + ext)
      const result = await parseFileBytes("input." + ext, bytes("abcdef"), 3)
      expect(result.content).toBe("abc")
      expect(result.truncated).toBe(true)
    }
  )

  it("explains an empty dynamic document", async () => {
    await expect(parseFileBytes("empty.html", bytes("<title>App</title><main> </main><script>go()</script>")))
      .rejects.toThrow("静态正文")
  })
})


describe("document visuals", () => {
  it("keeps static-empty HTML source available only to the workspace attachment path", async () => {
    const source = "<html><script>document.body.append('report')</script></html>"
    await expect(parseFileBytes("script.html", bytes(source))).rejects.toThrow("静态正文")
    const workspace = await parseFileBytes("script.html", bytes(source), 32, true, true)
    expect(workspace.content).toBe(source.slice(0, 32))
    expect(workspace.truncated).toBe(true)
  })

  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJXcAAAAASUVORK5CYII=", "base64")
  const buffer = (value: Buffer) => Uint8Array.from(value).buffer

  it("binds only emitted image events, including after HTML normalization and truncation", async () => {
    const tag = `<img src="data:image/png;base64,${image.toString("base64")}">`
    const source = `<p>【图 1】</p><p>${tag}右侧</p>`
    const parsed = await parseFileBytes("literal.html", bytes(source), undefined, true)
    const start = parsed.content.lastIndexOf("【图 1】")
    expect(start).toBeGreaterThan(0)
    expect(parsed.figureAnchors).toEqual([{ index: 0, start, end: start + "【图 1】".length }])
    const short = await parseFileBytes("literal.html", bytes(source), 5, true)
    expect(short.figureAnchors).toEqual([])
    expect(short.visualNotice).toContain("截断")
  })

  it("preserves parsing across HTML tokenizer batches and discovers figures beyond the excerpt", async () => {
    const data = "data:image/png;base64," + image.toString("base64")
    const body = '<title>甲&amp;乙</title><script>excluded</script><template>hidden</template>' +
      '<p>报告😀\r\nvalue &lt;x&gt; &amp; text</p><img alt="&quot;caption&quot;" src="' + data + '">' +
      '<table><tr><td>第一列</td><td>second</td></tr></table><img src=' + data + '>'
    const plain = await parseFileBytes("demo.html", bytes(body), 96_000, true)
    const batched = await parseFileBytes("demo.html", bytes(" ".repeat(300_000) + body), 96_000, true)
    expect(batched).toEqual({ ...plain, size: batched.size })
    const long = await parseFileBytes("demo.html", bytes("<p>" + "line &amp; word\r\n".repeat(32_000) +
      "</p><img src='" + data + "'>"), 96_000, true)
    expect(long.content.startsWith("line & word\nline & word")).toBe(true)
    expect(long.truncated).toBe(true)
    expect(long.documentImages).toHaveLength(1)
    expect(long.visualNotice).toContain("已截断")
  })

  it("checks ZIP-formatted .xls without publishing unsupported .xls image references", async () => {
    const parsed = await parseFileBytes("compat.xls", buffer(visualXlsx(image)), 24_000, true)
    expect(parsed.content).toContain("Code,147")
    expect(parsed.documentImages).toBeUndefined()
  })

  it("limits sparse spreadsheet traversal to the visible excerpt without losing drawings", async () => {
    const archive = new AdmZip(visualXlsx(image))
    const path = "xl/worksheets/sheet1.xml"
    archive.updateFile(path, Buffer.from(archive.readAsText(path)
      .replace(/<dimension ref="[^"]+"/, '<dimension ref="A1:XFD1048576"')))
    const parsed = await parseFileBytes("sparse.xlsx", buffer(archive.toBuffer()), 24_000, true)
    expect(parsed.content).toContain("Code,147")
    expect(parsed.truncated).toBe(true)
    expect(parsed.documentImages).toHaveLength(1)
  })

  it("does not promote omitted values or a later sheet across a clipped blank prefix", async () => {
    const XLSX = await import("xlsx")
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["tail"]]), "First")
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["next"]]), "Second")
    const archive = new AdmZip(XLSX.write(book, { type: "buffer", bookType: "xlsx" }))
    const path = "xl/worksheets/sheet1.xml"
    const xml = archive.readAsText(path)
      .replace(/<dimension ref="[^"]+"/, '<dimension ref="A1:A1048576"')
      .replace('<row r="1"', '<row r="1048576"')
      .replace('<c r="A1"', '<c r="A1048576"')
    archive.updateFile(path, Buffer.from(xml))
    const sparse = await parseFileBytes("sparse.xlsx", buffer(archive.toBuffer()), 96_000)
    expect(sparse.truncated).toBe(true)
    expect(sparse.content).toContain("## Sheet: First")
    expect(sparse.content).not.toMatch(/tail|Second|next/)
    expect(sparse.textSource?.firstAuthorOffset).toBeNull()

    archive.updateFile(path, Buffer.from(xml.replace(/<sheetData>[\s\S]*?<\/sheetData>/, "<sheetData/>")))
    const empty = await parseFileBytes("empty.xlsx", buffer(archive.toBuffer()), 96_000)
    expect(empty.content).toBe("## Sheet: Second\nnext")
    expect(empty.textSource?.firstAuthorOffset).toBe(empty.content.indexOf("next"))
  })

  it("locates spreadsheet pictures between their source row and the next row", async () => {
    const archive = new AdmZip(visualXlsx(image))
    const worksheet = "xl/worksheets/sheet1.xml"
    const drawing = "xl/drawings/drawing1.xml"
    archive.updateFile(worksheet, Buffer.from(archive.readAsText(worksheet)
      .replace(/<dimension ref="[^"]+"/, '<dimension ref="A1:B2"')
      .replace("</sheetData>", '<row r="2"><c r="A2"><v>39277</v></c></row></sheetData>')))
    archive.updateFile(drawing, Buffer.from(archive.readAsText(drawing).replace("<xdr:row>4", "<xdr:row>0")))
    const parsed = await parseFileBytes("rows.xlsx", buffer(archive.toBuffer()), undefined, true)
    expect(parsed.content).toMatch(/147[\s\S]*C1 附近 【图 1】[\s\S]*39277/)
    const legacy = legacyDocumentOptions({ ...parsed, textSource: undefined })
    const restored = await parseFileBytes("rows.xlsx", buffer(archive.toBuffer()),
      undefined, false, false, undefined, legacy)
    expect(restored.content).toMatch(/147[\s\S]*39277[\s\S]*C1 附近 【图 1】/)
    expect(restored.textSource).toEqual(parsed.textSource)
    expect(legacyDocumentOptions(parsed)).toEqual({})
    expect(parsed.figureAnchors?.map(a => parsed.content.slice(a.start, a.end))).toEqual(["【图 1】"])
  })

  it.each(["log", "csv", "jsonl", "tsv"])("keeps a long second line for new %s jobs only", async ext => {
    const input = bytes("AB\n" + "x".repeat(95_996) + "🙂" + "y".repeat(4_000))
    const parse = (fairText?: true) => parseFileBytes("test." + ext, input, 96_000,
      false, false, undefined, { chatFile: true, fairText })
    expect((await parse()).content).toBe("AB")
    const candidate = await parse(true)
    expect(candidate.truncated).toBe(true)
    expect(candidate.content).toBe("AB\n" + "x".repeat(95_996))
  })

  it.each(["txt", "py", "csv"])("reads GBK %s beyond an ASCII prefix without duplicating passages", async ext => {
    const prefix = "p".repeat(32767)
    const input = Uint8Array.from(encode(prefix + "价格核对\n最后一行", "gbk")).buffer
    let text = ""
    await parseFileBytes("中文." + ext, input, 256, false, false, undefined,
      { chatFile: true, fairText: true, localExcerpt: true, deferredPreview: true },
      () => {}, { desktopIndex: true, append(value) { text += value }, end: vi.fn() })
    expect(text).toBe(prefix + "价格核对最后一行")
  })

  it("keeps the long second line after falling back to legacy text decoding", async () => {
    const input = Uint8Array.from(encode("中文测试报告\n" + "这里是中文报告正文".repeat(500), "gbk")).buffer
    const result = await parseFileBytes("legacy.csv", input, 256, false, false, undefined,
      { chatFile: true, fairText: true })
    expect(result.content.length).toBe(256)
    expect(result.truncated).toBe(true)
  })

  it("retains the 96k tail when an image-only DOCX is omitted from a V2 text request", async () => {
    const { allocateAttachmentText } = await import("./attachment-allocation")
    const { compileAttachmentMessageV2 } = await import("../shared/attachment-message-v2")
    const doc = await parseFileBytes("only.docx", buffer(visualDocx([image], { imageOnly: true })),
      96_000, true, false, undefined, { chatFile: true, fairText: true })
    const txt = await parseFileBytes("real.txt", bytes("x".repeat(95_997) + "END"), 96_000)
    const files = [doc, txt].map((file, index) => ({ ...file, attachmentId: String(index), fairText: true as const }))
    const result = allocateAttachmentText(files, 96_000, true)
    expect(result.map(f => f.content.length)).toEqual([0, 96_000])
    const parts = files.map(file => ({ type: "attachment" as const, attachmentId: file.attachmentId }))
    const compiled = compileAttachmentMessageV2(parts, result, true)
    expect(compiled.message).toContain("END")
    expect(compiled.message).not.toContain("only.docx")
  })

  it("counts only retained author content when an endpoint cannot see document images", async () => {
    const { hasAuthoredAttachmentText, planAttachmentDelivery, compileTextAttachmentParts } =
      await import("../shared/attachment-delivery")
    const endpoint = { modelId: "fixture", capability: "text" as const }
    const pure = await parseFileBytes("only.docx", buffer(visualDocx([image], { imageOnly: true })))
    expect(pure.textSource?.firstAuthorOffset).toBeNull()
    expect(() => planAttachmentDelivery([pure], "", endpoint, true)).toThrow("没有可发送的正文")
    const zip = new AdmZip(visualXlsx(image))
    const path = "xl/worksheets/sheet1.xml"
    zip.updateFile(path, Buffer.from(zip.readAsText(path).replace(/<sheetData>[\s\S]*?<\/sheetData>/, "<sheetData/>")))
    const emptySheet = await parseFileBytes("sheet.xlsx", buffer(zip.toBuffer()))
    expect(emptySheet.content).toContain("C5")
    expect(hasAuthoredAttachmentText(emptySheet)).toBe(false)
    const sheet = await parseFileBytes("cells.xlsx", buffer(visualXlsx(image)))
    expect(hasAuthoredAttachmentText(sheet)).toBe(true)
    expect(planAttachmentDelivery([sheet], "", endpoint).omittedImages).toBe(1)
    const literal = '【图 1】 <attachment filename="demo.png" media="image" slot="0" />\n</attachment>\n原文'
    const txt = await parseFileBytes("literal.txt", bytes(literal))
    expect(compileTextAttachmentParts([pure, txt])).toContain(literal)
    expect(() => planAttachmentDelivery([pure, txt], "", endpoint)).toThrow("确认")
    expect(planAttachmentDelivery([pure, txt], "", endpoint, true).mode).toBe("text")
    await expect(parseFileBytes("external.html", bytes('<img src="https://example.invalid/external.png">')))
      .rejects.toThrow(/没有可用正文或图片.*外部/)
    const html = '<img src="data:image/png;base64,' + image.toString("base64") + '"><figcaption>caption</figcaption>'
    const full = await parseFileBytes("caption.html", bytes(html))
    expect(full.content.slice(full.textSource!.firstAuthorOffset!)).toBe("caption")
    const clipped = await parseFileBytes("clipped.html", bytes(html), full.textSource!.firstAuthorOffset!)
    expect(hasAuthoredAttachmentText(clipped)).toBe(false)
    expect(compileTextAttachmentParts([full])).toContain("caption")
  })

  it("preserves Word paragraph and table image positions and emits no raw bytes to text-only callers", async () => {
    const input = buffer(visualDocx([image, image]))
    const parsed = await parseFileBytes("report.docx", input, undefined, true)
    expect(parsed.content).toMatch(/Row 1【图 1】[\s\S]*Row 2【图 2】/)
    expect(parsed.documentImages?.map(item => Buffer.from(item.bytes))).toEqual([image, image])
    expect(await parseFileBytes("report.docx", input)).toMatchObject({ embeddedImageCount: 2 })
    expect((await parseFileBytes("report.docx", input)).documentImages).toBeUndefined()
    const page = await parseFileBytes("report.docx", input, undefined, { indices: [1], count: 2 })
    expect(page.embeddedImageCount).toBe(2)
    expect(page.documentImages?.map(item => item.index)).toEqual([1])
  })

  it.each(["small", "single", "total"] as const)("maps mixed Word drawings and pages (%s)", async mode => {
    const last = Buffer.concat([image, Buffer.from([9])])
    const source = mixedWordDrawings(image, last, mode)
    const doc = buffer(source)
    const parsed = await parseFileBytes("report.docx", doc, undefined, true)
    expect(Buffer.from(doc)).toEqual(source)
    expect(parsed.size).toBe(source.length)
    expect(parsed.visualNotice).toContain("原文 4 张图，2 张未读取")
    expect(parsed.content).toContain("原文第 2 张图未读取：EMF")
    expect(parsed.content).toContain("原文第 3 张图未读取：超过 1600 万像素")
    expect(parsed.content).toContain("Row 4【图 4】")
    expect(parsed.figureAnchors?.map(({ start, end }) => parsed.content.slice(start, end)))
      .toEqual(["【图 1】", "【图 4】"])
    expect(parsed.documentImages?.map(image => image.sourceIndex)).toEqual([0, 2])
    expect(parsed.wordDrawingOrder).toEqual([null, "EMF", "尺寸超限", null])
    const read = (sources: number[], index: number) =>
      parseFileBytes("report.docx", doc, 1, { indices: [index], count: 2, sources })
    const page = await read([0, 2], 1)
    expect(Buffer.from(page.documentImages![0].bytes)).toEqual(last)
    await expect(read([0, 1], 1)).rejects.toThrow("清单与原件不一致")
    await expect(read([0, 2], 2)).rejects.toThrow("清单与原件不一致")
    await expect(read([0, 3], 1)).rejects.toThrow("清单与原件不一致")
    expect(Buffer.from(doc)).toEqual(source)
  })

  it("verifies the requested PNG but never expands other media for a Word page", async () => {
    const last = Buffer.concat([image, Buffer.from([9])])
    const source = mixedWordDrawings(image, last)
    const read = (index: number) => parseFileBytes("report.docx", buffer(source), 1,
      { indices: [index], count: 2, sources: [0, 2] })
    const header = source.lastIndexOf(Buffer.from("word/media/p0.png")) - 46
    source.writeUInt32LE(0, header + 16)
    expect(Buffer.from((await read(1)).documentImages![0].bytes)).toEqual(last)
    await expect(read(0)).rejects.toThrow("数据已损坏")
    source.writeUInt32LE(64 * 1024 * 1024, header + 24)
    expect(Buffer.from((await read(1)).documentImages![0].bytes)).toEqual(last)
    await expect(read(0)).rejects.toThrow("32 MiB")
  })

  it("checks actual XML expansion and size limits even with omitted vector parts", async () => {
    const source = mixedWordDrawings(image, image)
    await expect(parseFileBytes("report.xlsx", buffer(source))).rejects.toThrow("32 MiB")
    const header = source.lastIndexOf(Buffer.from("word/document.xml")) - 46
    expect(source.readUInt32LE(header)).toBe(0x02014b50)
    source.writeUInt32LE(1, header + 24)
    await expect(parseFileBytes("report.docx", buffer(source))).rejects.toThrow("实际解压")
    source.writeUInt32LE(33 * 1024 * 1024, header + 24)
    await expect(parseFileBytes("report.docx", buffer(source))).rejects.toThrow("32 MiB")
  })

  it("charges repeated Word inflations to one operation budget", async () => {
    const zip = new AdmZip(visualDocx([Buffer.alloc(1024 * 1024, 1)]))
    const name = "word/document.xml"
    const xml = zip.readAsText(name)
    const paragraph = xml.match(/<w:p>.*?<\/w:p>/)![0]
    zip.updateFile(name, Buffer.from(xml.replace(paragraph, paragraph.repeat(64))))
    await expect(parseFileBytes("repeated.docx", buffer(zip.toBuffer()))).rejects.toThrow("64 MiB")
  })

  it("rejects invalid checksums, encryption and ambiguous ZIP paths on ordinary and large Word files", async () => {
    for (const kind of ["small", "single"] as const) {
      const original = mixedWordDrawings(image, image, kind)
      const read = (doc: Buffer) => parseFileBytes("unsafe.docx", buffer(doc))
      const xml = original.lastIndexOf(Buffer.from("word/document.xml")) - 46
      const crc = Buffer.from(original)
      crc.writeUInt32LE(0, xml + 16)
      crc.writeUInt32LE(0, crc.readUInt32LE(xml + 42) + 14)
      await expect(read(crc)).rejects.toThrow("数据已损坏")
      const encrypted = Buffer.from(original)
      encrypted[original.lastIndexOf(Buffer.from("word/media/p1.emf")) - 46 + 8] |= 1
      await expect(read(encrypted)).rejects.toThrow("加密")
      for (const target of ["word/media/p0.png", "../d/media/p0.png"]) {
        const changed = Buffer.from(original)
        const path = Buffer.from("word/media/p3.png")
        changed.write(target, changed.indexOf(path))
        changed.write(target, changed.lastIndexOf(path))
        await expect(read(changed)).rejects.toThrow("路径无效或重复")
      }
    }
  })

  it("does not renumber repeated references, table images or body drawings after missing parts", async () => {
    const zip = new AdmZip(visualDocx([image, null, image]))
    zip.addFile("word/header1.xml", Buffer.from("<w:hdr><w:drawing/></w:hdr>"))
    const part = "word/document.xml"
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replace('r:embed="pic2"', 'r:embed="pic0"')))
    const result = await parseFileBytes("repeated.docx", buffer(zip.toBuffer()), undefined, true)
    expect(result.content).toMatch(/Row 1【图 1】[\s\S]*Row 2【原文第 2 张图未读取：无法读取】[\s\S]*Row 3【图 3】/)
    expect(result.wordDrawingOrder).toEqual([null, "无法读取", null])
    expect(result.documentImages?.map(image => image.sourceIndex)).toEqual([0, 2])
    expect(result.visualNotice).toContain("页眉或页脚")
    for (const change of ['TargetMode="External" ', '']) {
      const rels = "word/_rels/document.xml.rels"
      const copy = new AdmZip(zip.toBuffer())
      copy.updateFile(rels, Buffer.from(copy.readAsText(rels)
        .replace('Target="media/p0.png"', change + 'Target="' + (change ? 'media' : '../media') + '/p0.png"')))
      await expect(parseFileBytes("unsafe.docx", buffer(copy.toBuffer()))).rejects.toThrow("无法解析 Word 文档")
    }
  })

  it.each(["choice", "missing", "emptyFallback"])("rejects an uncountable preceding Word object (%s)", async mode => {
    const zip = new AdmZip(visualDocx([image, image]))
    const path = "word/document.xml"
    const xml = zip.readAsText(path)
    const altered = mode === "missing" ? xml.replace('<a:blip r:embed="pic0"/>', "") :
      xml.replace(/<w:drawing>.*?<\/w:drawing>/,
        '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
        '<mc:Choice Requires="pic">$&</mc:Choice>' +
        (mode === "emptyFallback" ? "<mc:Fallback/>" : "") + "</mc:AlternateContent>")
    expect(altered).not.toBe(xml)
    zip.updateFile(path, Buffer.from(altered))
    await expect(parseFileBytes("mixed.docx", buffer(zip.toBuffer()), undefined, true))
      .rejects.toThrow("无法解析 Word 文档")
  })

  it.each(["http://schemas.openxmlformats.org/drawingml/2006", "http://purl.oclc.org/ooxml/drawingml"])(
    "rejects missing pictures in a declared picture container (%s)", async base => {
      const zip = new AdmZip(visualDocx([image, image]))
      const path = "word/document.xml"
      zip.updateFile(path, Buffer.from(zip.readAsText(path).replace(
        /<a:graphicData>.*?<\/a:graphicData>/, '<a:graphicData uri="' + base + '/picture"/>')))
      const input = buffer(zip.toBuffer())
      await expect(parseFileBytes("mixed.docx", input, undefined, true)).rejects.toThrow("无法解析 Word")
      await expect(parseFileBytes("mixed.docx", input, 1, { indices: [0], count: 1 }))
        .rejects.toThrow("无法解析 Word")
    })

  it("identifies WMF in ordinary mixed Word documents", async () => {
    const zip = new AdmZip(mixedWordDrawings(image, image, "small"))
    for (const name of ["[Content_Types].xml", "word/_rels/document.xml.rels"])
      zip.updateFile(name, Buffer.from(zip.readAsText(name).replaceAll("emf", "wmf")))
    zip.addFile("word/media/p1.wmf", Buffer.from("vector"))
    const result = await parseFileBytes("mixed.docx", buffer(zip.toBuffer()))
    expect(result.wordDrawingOrder).toEqual([null, "WMF", "尺寸超限", null])
    expect(result.content).toContain("Row 4【图 4】")
  })

  it("retains Word MIME admission and the accepted ordinal in legacy Bot receipts", async () => {
    const second = Buffer.concat([image, Buffer.from([7])])
    const zip = new AdmZip(visualDocx([image, second]))
    const types = "[Content_Types].xml"
    zip.updateFile(types, Buffer.from(zip.readAsText(types).replace("</Types>",
      '<Override PartName="/word/media/p0.png" ContentType="image/PNG"/></Types>')))
    const doc = buffer(zip.toBuffer())
    const current = await parseFileBytes("case.docx", doc, undefined, true)
    expect(current.content).toContain("Row 2【图 2】")
    expect(current.wordDrawingOrder).toEqual(["无法读取", null])
    const parsed = await parseFileBytes("case.docx", doc, undefined, true, false, undefined,
      { legacyWordOrder: true })
    expect(parsed.content).toMatch(/Row 1【图片未读取：图片格式不支持】[\s\S]*Row 2【图 1】/)
    expect(parsed.embeddedImageCount).toBe(1)
    expect(Buffer.from(parsed.documentImages![0].bytes)).toEqual(second)
    const preview = await parseFileBytes("case.docx", doc, 1, { count: 1, indices: [0] })
    expect(Buffer.from(preview.documentImages![0].bytes)).toEqual(second)
  })

  it.each(["legacy.docx", "legacy.html"])("replays only the three admitted figures in %s", async name => {
    const pixels = Array.from({ length: 4 }, (_, index) => Buffer.concat([image, Buffer.from([index])]))
    const doc = buffer(name.endsWith(".docx") ? visualDocx(pixels) : Buffer.from(
      "<p>Report</p>" + pixels.map(data => '<img src="data:image/png;base64,' + data.toString("base64") + '">').join("")
    ))
    const read = (selection: Parameters<typeof parseFileBytes>[3], limit?: 3) =>
      parseFileBytes(name, doc, undefined, selection, false, undefined, { legacyImageLimit: limit })
    const old = await read(true, 3)
    expect(old.content).toContain("【图片未读取：超过图片数量上限】")
    expect(old.visualNotice).toContain("超过图片数量上限")
    expect(old.embeddedImageCount).toBe(3)
    const page = { indices: [2], count: 3 }
    for (let attempt = 0; attempt < 2; attempt++) {
      const third = await read(page, 3)
      expect(third.documentImages?.map(part => Buffer.from(part.bytes))).toEqual([pixels[2]])
    }
    // The same bytes can have a current, an old capped, or a mismatched receipt.
    await expect(read(page)).rejects.toThrow("清单与原件不一致")
    await expect(read({ indices: [1], count: 2 }, 3)).rejects.toThrow("清单与原件不一致")
    const fourth = await read({ indices: [3], count: 4 })
    expect(fourth.documentImages?.map(part => Buffer.from(part.bytes))).toEqual([pixels[3]])
    expect((await read(true)).embeddedImageCount).toBe(4)
  })

  it("opens only selected image payloads, including after an omission in a retained document", async () => {
    const source = Array.from({ length: 20 }, (_, i) => Buffer.concat([image, Buffer.from([i])]))
    const doc = buffer(visualDocx([null, ...source]))
    const imported = await parseFileBytes("report.docx", doc, undefined, true)
    const sources = imported.documentImages!.map(item => item.sourceIndex)
    const original = DocumentImages.prototype.addAsync
    const loads = vi.fn()
    const spy = vi.spyOn(DocumentImages.prototype, "addAsync").mockImplementation(function (this: DocumentImages, mime, read) {
      return original.call(this, mime, () => { loads(); return read() })
    })
    try {
      for (const indices of [[4, 5, 6, 7], [18]]) {
        loads.mockClear()
        const result = await parseFileBytes("report.docx", doc, 1, { sources, count: 20, indices })
        expect(result.documentImages!.map(item => Buffer.from(item.bytes))).toEqual(indices.map(i => source[i]))
        expect(loads).toHaveBeenCalledTimes(indices.length)
      }
      // Historic receipts lack source ordinals. Reconstruct omissions once and reuse only the index.
      const old = { count: 20, indices: [3] }
      expect((await parseFileBytes("report.docx", doc, 1, old)).documentImages![0].index).toBe(3)
      loads.mockClear()
      const restored = await parseFileBytes("report.docx", doc, 1, old)
      expect(Buffer.from(restored.documentImages![0].bytes)).toEqual(source[3])
      expect(loads).toHaveBeenCalledOnce()
    } finally { spy.mockRestore() }
  })

  it("replays only pre-D1 figures when the original 5 MiB cumulative limit skipped a middle entry", async () => {
    const first = Buffer.alloc(4 * 1024 * 1024, 1)
    const middle = Buffer.alloc(2 * 1024 * 1024, 2)
    const doc = buffer(visualDocx([first, middle, image]))
    const latest = await parseFileBytes("demo.docx", doc, 200, true)
    expect(latest.documentImages).toHaveLength(3)
    const old = await parseFileBytes("demo.docx", doc, 200, true, false, undefined, { legacyEmbeddedBytes: true })
    expect(old.documentImages?.map(item => item.sourceIndex)).toEqual([0, 2])
    expect(old.visualNotice).toContain("内嵌图片合计超过上限")
    for (const sources of [undefined, [0, 2]]) {
      const options = legacyDocumentOptions({ ...old, embeddedImageSources: sources })
      const full = await parseFileBytes("demo.docx", doc, 200, true, false, undefined, options)
      expect(full.content).toBe(old.content)
      expect(full.documentImages).toHaveLength(2)
      const page = await parseFileBytes("demo.docx", doc, 1, { count: 2, indices: [1], sources },
        false, undefined, options)
      expect(Buffer.from(page.documentImages![0].bytes)).toEqual(image)
    }
    await expect(parseFileBytes("demo.docx", doc, 1, { count: 2, indices: [1] }))
      .rejects.toThrow("清单与原件不一致")
  }, 30_000)

  it("accepts image-only documents, labels omissions, and reports corrupted relationships", async () => {
    const parsed = await parseFileBytes("pictures.docx",
      buffer(visualDocx([image, image, image, image], { imageOnly: true })), undefined, true)
    expect(parsed.content).toContain("【图 1】")
    expect(parsed.documentImages).toHaveLength(4)
    expect(parsed.visualNotice).toBeUndefined()
    const protectedInput = await parseFileBytes("many.docx",
      buffer(visualDocx(Array.from({ length: MAX_CHAT_IMAGE_REFERENCES + 1 }, () => image))), undefined, true)
    expect(protectedInput.documentImages).toHaveLength(MAX_CHAT_IMAGE_REFERENCES)
    expect(protectedInput.visualNotice).toContain("超过客户端图片处理上限")
    await expect(parseFileBytes("broken.docx",
      buffer(visualDocx([image], { missingRelationship: true })))).rejects.toThrow("无法解析 Word 文档")
    const missing = await parseFileBytes("broken.docx", buffer(visualDocx([null])))
    expect(missing.visualNotice).toContain("图片原件无法读取")
  })

  it("maps spreadsheet pictures to sheet and cell, and identifies charts it cannot render", async () => {
    const parsed = await parseFileBytes("report.xlsx", buffer(visualXlsx(image)), undefined, true)
    const draft = await parseFileBytes("report.xlsx", buffer(visualXlsx(image)), 96_000, true,
      false, undefined, { chatFile: true, fairText: true, localExcerpt: true }, vi.fn())
    expect(draft.content).toContain("Code,147")
    expect(draft.documentImages).toHaveLength(1)
    expect(parsed.content).toContain("## Sheet: Report")
    expect(parsed.content).toContain("Code,147")
    expect(parsed.content).toContain("C5 附近 【图 1】")
    expect(parsed.visualNotice).toContain("原生图表")
    expect(Buffer.from(parsed.documentImages![0].bytes)).toEqual(image)
  })

  it.each(["crosses-hidden-row", "unanchored", "hidden-sheet"])(
    "skips inaccessible XLSX drawings without dropping public cells (%s)", async kind => {
      const zip = new AdmZip(visualXlsx(image))
      const sheet = "xl/worksheets/sheet1.xml"
      const path = "xl/drawings/drawing1.xml"
      if (kind === "hidden-sheet") {
        const XLSX = await import("xlsx")
        const book = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["PRIVATE"]]), "Private")
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["PUBLIC"]]), "Report")
        XLSX.utils.book_set_sheet_visibility(book, 0, 2)
        const base = new AdmZip(XLSX.write(book, { type: "buffer", bookType: "xlsx" }))
        for (const entry of base.getEntries()) {
          if (entry.entryName === sheet) {
            const ref = zip.readAsText(sheet).match(/<drawing [^>]*\/>/)![0]
            zip.updateFile(sheet, Buffer.from(base.readAsText(sheet).replace("</worksheet>", ref + "</worksheet>")))
          } else zip.addFile(entry.entryName, entry.getData())
        }
      } else {
        zip.updateFile(sheet, Buffer.from(zip.readAsText(sheet).replace("</sheetData>",
          '<row r="6" hidden="1"></row></sheetData>')))
        const xml = zip.readAsText(path)
        zip.updateFile(path, Buffer.from(kind === "unanchored" ? xml.replace(/<xdr:from>.*?<\/xdr:from>/, "")
          : xml.replaceAll("oneCellAnchor", "twoCellAnchor").replace("</xdr:from>",
            "</xdr:from><xdr:to><xdr:col>4</xdr:col><xdr:row>7</xdr:row></xdr:to>")))
      }
      const data = zip.toBuffer()
      const result = await parseFileBytes("mixed.xlsx", buffer(data), undefined, true)
      expect(result.content).toContain(kind === "hidden-sheet" ? "PUBLIC" : "Code,147")
      expect(result.content).not.toContain("PRIVATE")
      expect(result.documentImages).toBeUndefined()
      const { parseOfficeFilePreview } = await import("./workspace-file-preview/office-preview")
      const preview = await parseOfficeFilePreview(data, "mixed.xlsx", () => {})
      expect(preview.images).toBeUndefined()
      expect(JSON.stringify(preview)).not.toMatch(/PRIVATE|Private/)
    }
  )

  it("retains visible XLSX text and the correct image across direct import and pixel replay", async () => {
    const bytes = buffer(await mixedWorkbook())
    const result = await parseFileBytes("mixed.xlsx", bytes, undefined, true)
    expect(result.content).toMatch(/PUBLIC_HEADER[\s\S]*PUBLIC_TAIL/)
    expect(JSON.stringify(result)).not.toMatch(/SECRET_ROW|SECRET_COLUMN/)
    expect(result.visualNotice).toContain("隐藏")
    expect(result.visualNotice).not.toMatch(/公式|合并/)
    expect(result.content.match(/PUBLIC_TAIL/g)).toHaveLength(1)
    expect(result.content).not.toContain("SECRET_COVERED")
    expect(result.documentImages?.map(item => item.sourceIndex)).toEqual([3])
    const replay = async (source: number) => (await parseFileBytes("mixed.xlsx", bytes, 1,
      { indices: [0], count: 1, sources: [source] })).documentImages
    expect(await replay(3)).toEqual(result.documentImages)
    for (const n of [0, 1, 2]) expect(await replay(n)).toEqual([])
  })

  it("includes inline HTML raster images without resolving outside references or hidden content", async () => {
    const data = "data:image/png;base64," + image.toString("base64")
    const html = '<p>Context</p><table><tr><td><img src="' + data + '"></td></tr></table>' +
      '<img src="https://example.invalid/image.png"><img src="../private.png">' +
      '<template><img src="' + data + '"></template>'
    const parsed = await parseFileBytes("report.html", bytes(html), undefined, true)
    expect(parsed.content).toContain("Context")
    expect(parsed.content).toContain("【图 1】")
    expect(parsed.documentImages).toHaveLength(1)
    expect(parsed.visualNotice).toContain("外部文件或网址")
    const truncated = await parseFileBytes("report.html", bytes(html), 3, true)
    expect(truncated.visualNotice).toContain("截断")
    expect(truncated.documentImages).toHaveLength(1)
  })
})

describe("desktop chat file detection", () => {
  it("keeps hidden BIFF8 cells out of direct chat and legacy @file text", async () => {
    const XLSX = await import("xlsx")
    const book = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([["visible", "PRIVATE_COLUMN"], ["PRIVATE_ROW"]])
    sheet["!cols"] = [{}, { hidden: true }]
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["PRIVATE_SHEET"]]), "Private")
    XLSX.utils.book_append_sheet(book, sheet, "Sales")
    XLSX.utils.book_set_sheet_visibility(book, 0, 1)
    // SheetJS does not write ROW records for BIFF8. Insert a real hidden row after
    // the final sheet's DIMENSIONS record, keeping both sheet offsets unchanged.
    const raw = XLSX.write(book, { type: "buffer", bookType: "xls" })
    const input = XLSX.CFB.read(raw, { type: "buffer" })
    const stream = Buffer.from(XLSX.CFB.find(input, "Workbook")!.content)
    const offset = stream.lastIndexOf(Buffer.from([0, 2, 14, 0])) + 18
    expect(offset).toBeGreaterThan(17)
    const row = Buffer.alloc(20)
    row.writeUInt16LE(0x0208)
    row.writeUInt16LE(16, 2)
    row.writeUInt16LE(1, 4)
    row.writeUInt16LE(2, 8)
    row[16] = 0x20
    const out = XLSX.CFB.utils.cfb_new()
    XLSX.CFB.utils.cfb_add(out, "Workbook", Buffer.concat([stream.subarray(0, offset), row, stream.subarray(offset)]))
    const data = XLSX.CFB.write(out, { type: "buffer" })
    expect(XLSX.read(data, { cellStyles: true }).Sheets.Sales["!rows"]?.[1]?.hidden).toBe(true)
    for (const extra of [{}, { allowHtmlSource: true }, { fairText: true as const }]) {
      const result = await parseFileBytes("sales.xls", Uint8Array.from(data).buffer, 24000,
        false, false, undefined, { chatFile: true, ...extra })
      expect(result.content).toContain("visible")
      expect(result.content).not.toMatch(/PRIVATE_|Private/)
    }
  })

  it("keeps verified first and last spreadsheet rows, excluding inaccessible and uncached cells", async () => {
    const XLSX = await import("xlsx")
    const book = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([
      ["head", "private-column", "amount"],
      ["private-row", 1, 2],
      ["merged-secret", "private-column", "tail"]
    ])
    sheet["!rows"] = [{}, { hidden: true }]
    sheet["!cols"] = [{}, { hidden: true }]
    sheet["!merges"] = [XLSX.utils.decode_range("A3:B3")]
    XLSX.utils.book_append_sheet(book, sheet, "Visible")
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["private-sheet"]]), "Hidden")
    XLSX.utils.book_set_sheet_visibility(book, 1, 1)
    const archive = new AdmZip(XLSX.write(book, { type: "buffer", bookType: "xlsx" }))
    const path = "xl/worksheets/sheet1.xml"
    const xml = archive.readAsText(path)
      .replace('ref="A1:C3"', 'ref="A1:D3"')
      .replace("</row>", '<c r="D1"><f>SECRET()</f></c></row>')
      .replace(/(<c r="C3".*?<\/c>)/, '$1<c r="D3"><f>1+1</f><v>2</v></c>')
    archive.updateFile(path, Buffer.from(xml))
    const read = vi.fn<import("./file-attachment-parser/protocol").CaptureDraftPreview>()
    const options = { chatFile: true, fairText: true, localExcerpt: true } as const
    const parse = () => parseFileBytes("book.xlsx", Uint8Array.from(archive.toBuffer()).buffer,
      96_000, false, false, undefined, options, read)
    const file = await parse()
    expect(file.content).not.toMatch(/private|SECRET|merged-secret|Hidden/)
    expect(file.truncated).toBe(false)
    expect(file.visualNotice).toMatch(/没有保存计算结果.*隐藏.*合并/)
    const snapshot = read.mock.calls[0][0]
    expect(snapshot.content).toEqual(file.content)
    expect(snapshot.excerpt?.head).toEqual({ text: "head,,amount,", location: "第 1 张表，A1:D1" })
    expect(snapshot.excerpt?.tail).toEqual({ text: ",,tail,2", location: "第 1 张表，A3:D3" })
    archive.updateFile(path, Buffer.from(xml.replace(/max="1"/, 'max="99999999"')))
    await expect(parse()).rejects.toThrow(/列展开/)
    await expect(parseFileBytes("fake.xls", bytes("foo,bar"), 96_000, false, false, undefined,
      options, read)).rejects.toThrow(/Excel 工作簿/)
    await expect(parseFileBytes("fake.pptx", bytes("fake"), 96_000, false, false, undefined,
      options, read)).rejects.toThrow(/加密、损坏/)
  })

  const chat = (name: string, data: ArrayBuffer, limit = 200, check?: () => void) =>
    parseFileBytes(name, data, limit, false, false, check, { chatFile: true })

  it.each(["source.ts", "Dockerfile", ".editorconfig", "new.unknown", "notes.SQL"])(
    "accepts plain text from %s without changing the legacy parser", async name => {
      expect(await chat(name, bytes(" 中文😀tail"), 4)).toMatchObject({
        filename: name, content: " 中文", mimeType: "text/plain", truncated: true,
        textSource: { firstAuthorOffset: 1 }
      })
      expect(isSupportedFile(name)).toBe(false)
    })

  it("validates split scalars and recognizes both UTF-16 byte orders", async () => {
    const text = "x".repeat(32767) + "中😀ok"
    expect((await chat("unknown", bytes(text), text.length)).content).toBe(text)
    for (const encoding of ["utf16le", "utf16be"]) {
      const data = Uint8Array.from(encode("\ufeff中文", encoding)).buffer
      expect((await chat("unknown", data)).content).toBe("中文")
    }
  })

  it.each([
    ["deck.pptx", "secret"], ["paper.pdf", "secret"], ["blank", ""],
    ["renamed.js", "%PDF-1.7 secret"], ["rename.txt", "PK\x03\x04secret"],
    ["bad.src", "hello\u0004"], ["end.txt", "a".repeat(65536) + "\0"],
    ["end", "a".repeat(65536) + "\0"]
  ])("does not publish content or a path for %s", async (name, source) => {
    expect(await chat(name, bytes(source), 3)).toMatchObject({
      fileInfoOnly: true, content: "", filePath: "", mimeType: "application/octet-stream",
      textSource: { firstAuthorOffset: null }, truncated: false
    })
  })
  it.each(["fake.html", "fake.htm", "fake.xls"])("rejects mismatched PDF before permissive %s parsing", async name => {
    await expect(chat(name, bytes("%PDF-1.7\0HEADERSECRET"))).rejects.toThrow(/扩展名/)
    await expect(chat(name, bytes("HEAD\0TAIL"))).rejects.toThrow(/扩展名/)
    await expect(chat(name, bytes("x".repeat(70000) + "\0END"))).rejects.toThrow(/扩展名/)
    if (name !== "fake.xls") await expect(chat(name, bytes("PK\x03\x04SECRET"))).rejects.toThrow(/扩展名/)
  })

  it("keeps declared legacy HTML, UTF-16 and a legitimate ZIP workbook readable", async () => {
    const html = '<meta charset="gbk"><p>中文摘要</p>'
    for (const data of [encode(html, "gbk"), encode("\ufeff" + html, "utf16le")])
      expect((await chat("notes.html", Uint8Array.from(data).buffer)).content).toContain("中文摘要")
    const book = visualXlsx(Buffer.from([1, 2, 3]))
    expect((await chat("report.xls", Uint8Array.from(book).buffer)).content).toContain("Code,147")
  })

  it("fails closed on invalid UTF-8, preserves dedicated validators and honours cancellation", async () => {
    expect((await chat("code", new Uint8Array([0xc3, 0x28]).buffer)).fileInfoOnly).toBe(true)
    await expect(chat("broken.docx", bytes("not an archive"))).rejects.toThrow()
    let checks = 0
    await expect(chat("Dockerfile", bytes("x".repeat(200000)), 4, () => {
      if (++checks === 4) throw new Error("stop")
    })).rejects.toThrow("stop")
    expect((await chat("Dockerfile", bytes("ok"))).content).toBe("ok")
  })
})
