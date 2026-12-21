import { PDFiumLibrary, PDFiumPage } from "@hyzyla/pdfium"
import sharp from "sharp"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseFileBytes } from "./file-parser"
import { limitPdfHeap } from "./pdf-attachment"

// Build a real PDF with byte offsets, a text font, an RGB image and an independent Form XObject.
function fixture(pages: string[], mode?: "encrypted" | "unicode") {
  const stream = (body: string, attrs = "") =>
    `<< ${attrs} /Length ${body.length} >>\nstream\n${body}\nendstream`
  const kids = pages.map((_, i) => 7 + i * 2 + " 0 R").join(" ")
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica " +
      (mode === "unicode" ? "/ToUnicode 6 0 R" : "") +
      " >>",
    stream(
      "\xff\x00\x00",
      "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8"
    ),
    stream("0 0 1 rg 0 0 10000 5000 re f", "/Type /XObject /Subtype /Form /BBox [0 0 10000 5000]"),
    mode === "unicode"
      ? stream(
          "begincmap\n1 begincodespacerange\n<00> <ff>\nendcodespacerange\n5 beginbfchar\n" +
            "<41> <3010>\n<42> <56FE>\n<43> <0020>\n<44> <0031>\n<45> <3011>\nendbfchar\nendcmap"
        )
      : `<< /Filter /Standard /V 1 /R 2 /P -4 /O <${"11".repeat(32)}> /U <${"22".repeat(32)}> >>`,
    ...pages.flatMap((body, i) => [
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10000 5000] " +
        "/Resources << /Font << /F1 3 0 R >> /XObject << /Red 4 0 R /Blue 5 0 R >> >> " +
        `/Contents ${8 + i * 2} 0 R >>`,
      stream(body)
    ])
  ]
  let pdf = "%PDF-1.4\n"
  const xref = ["0000000000 65535 f "]
  objects.forEach((body, i) => {
    xref.push(String(pdf.length).padStart(10, "0") + " 00000 n ")
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const trailer = mode === "encrypted" ? "/Encrypt 6 0 R /ID [<00112233> <00112233>]" : ""
  pdf +=
    `xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n` +
    `<< /Size ${xref.length} /Root 1 0 R ${trailer} >>\nstartxref\n${pdf.length}\n%%EOF\n`
  return Uint8Array.from(Buffer.from(pdf, "latin1")).buffer
}

const scan = "q 10000 0 0 5000 0 0 cm /Red Do Q"
const text = (s: string) => `BT /F1 300 Tf 100 100 Td (${s}) Tj ET`
const chat = (bytes: ArrayBuffer, limit?: number, check?: () => void) =>
  parseFileBytes("sample.PDF", bytes, limit, true, false, check, { chatFile: true })

describe("PDF chat attachments", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("preserves page order, maps red scan and mixed form pages, and never images plain text", async () => {
    const bytes = fixture([scan, text("FIRST"), "/Blue Do " + text("SECOND")])
    const parsed = await chat(bytes)
    expect(parsed.mimeType).toBe("application/pdf")
    expect(parsed.content).toMatch(
      /第 1 页】\s*【图 1】\s*【第 2 页】\s*FIRST\s*【第 3 页】\s*SECOND\s*【图 2】/
    )
    expect(parsed.textSource?.firstAuthorOffset).toBe(parsed.content.indexOf("FIRST"))
    expect(parsed.figureAnchors?.map((a) => parsed.content.slice(a.start, a.end))).toEqual([
      "【图 1】",
      "【图 2】"
    ])
    expect(parsed.documentImages).toHaveLength(2)
    const [red, blue] = parsed.documentImages!
    const image = sharp(Buffer.from(red.bytes))
    expect(await image.metadata()).toMatchObject({ width: 1280, height: 640, format: "jpeg" })
    expect((await image.raw().toBuffer())[0]).toBeGreaterThan(240)
    const render = vi.spyOn(PDFiumPage.prototype, "render")
    const preview = (sources: number[]) =>
      parseFileBytes(
        "sample.pdf",
        bytes,
        1,
        { indices: [1], count: 2, sources },
        false,
        undefined,
        { chatFile: true }
      )
    const selected = await preview([0, 1])
    expect(render).toHaveBeenCalledTimes(1)
    expect(selected.documentImages).toHaveLength(1)
    expect(selected.documentImages![0]).toMatchObject({ index: 1, sourceIndex: 1 })
    expect(Buffer.from(selected.documentImages![0].bytes).equals(Buffer.from(blue.bytes))).toBe(
      true
    )
    expect((await sharp(Buffer.from(blue.bytes)).raw().toBuffer())[2]).toBeGreaterThan(240)
    await expect(preview([0, 4])).rejects.toThrow("清单")
    await expect(parseFileBytes("sample.pdf", bytes)).rejects.toThrow("不支持")
  })

  it("does not treat page numbers, figure markers or clipped text as authored text", async () => {
    const parsed = await chat(fixture([scan]))
    expect(parsed.textSource?.firstAuthorOffset).toBeNull()
    expect(parsed.embeddedImageCount).toBe(1)
    const clipped = await chat(fixture([scan, text("later")]), parsed.content.indexOf("图") + 1)
    expect(clipped.content).not.toContain("图")
    expect(clipped.truncated).toBe(true)
    expect(clipped.textSource?.firstAuthorOffset).toBeNull()
    const plain = await chat(fixture([text("only")]))
    expect(plain.content).toContain("only")
    expect(plain.embeddedImageCount).toBeUndefined()
  })

  it("keeps a Chinese figure label from the PDF text layer distinct from generated anchors", async () => {
    const parsed = await chat(fixture([text("ABCDE"), scan], "unicode"))
    expect(parsed.content.match(/【图 1】/g)).toHaveLength(2)
    expect(parsed.textSource?.firstAuthorOffset).toBe(parsed.content.indexOf("【图 1】"))
    expect(parsed.figureAnchors?.map((a) => a.start)).toEqual([
      parsed.content.lastIndexOf("【图 1】")
    ])
  })

  it("returns only metadata for locked, blank and damaged documents", async () => {
    for (const bytes of [
      fixture([text("SECRET")], "encrypted"),
      fixture([""]),
      new TextEncoder().encode("%PDF-1.7 SECRET").buffer
    ]) {
      expect(await chat(bytes)).toMatchObject({
        fileInfoOnly: true,
        filePath: "",
        content: "",
        textSource: { firstAuthorOffset: null }
      })
    }
  })

  it("rejects locked and damaged PDFs before publishing a new selection or preview", async () => {
    const preview = vi.fn()
    for (const input of [
      fixture([text("SECRET")], "encrypted"),
      new TextEncoder().encode("%PDF-1.7 SECRET").buffer,
      new TextEncoder().encode("wrong format").buffer
    ]) {
      await expect(parseFileBytes("locked.pdf", input, 100, true, false, undefined,
        { chatFile: true, fairText: true, localExcerpt: true }, preview)).rejects.toThrow(/加密、损坏/)
    }
    expect(preview).not.toHaveBeenCalled()
  })

  it("limits page and visual work independently, retaining text on the 33rd visual page", async () => {
    const pages = Array.from(
      { length: 501 },
      (_, i) => (i < 33 ? "0 1 0 rg 0 0 5 5 re f " : "") + text("VALUE" + (i + 1))
    )
    const parsed = await chat(fixture(pages))
    expect(parsed.content).toContain("VALUE33")
    expect(parsed.content).toContain("VALUE500")
    expect(parsed.content).not.toContain("VALUE501")
    expect(parsed.truncated).toBe(true)
    expect(parsed.visualNotice).toMatch(/500.*32/)
    expect(parsed.embeddedImageCount).toBe(32)
  })

  it("keeps cancellation distinct from a damaged document and can process another", async () => {
    let calls = 0
    await expect(
      chat(fixture([scan]), 200, () => {
        if (++calls >= 7) throw new Error("cancelled")
      })
    ).rejects.toThrow("cancelled")
    expect((await chat(fixture([text("again")]))).content).toContain("again")
  })

  it("rejects missing, failed and oversized heap growth before a PDF can exhaust native memory", () => {
    const failed = () => {
      throw new Error("denied")
    }
    expect(() => limitPdfHeap({}, failed)).toThrow("内存限制")
    const native = vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(0)
    const imports = { env: { emscripten_resize_heap: native } }
    limitPdfHeap(imports, failed)
    const resize = imports.env.emscripten_resize_heap
    const limit = 192 * 1024 * 1024
    expect(resize(limit)).toBe(1)
    expect(() => resize(limit + 1)).toThrow("denied")
    expect(() => resize(-1)).toThrow("denied")
    expect(native).toHaveBeenCalledTimes(1)
    expect(() => resize(32)).toThrow("denied")
  })

  it("propagates a refused resize during rendering rather than falling back to plain text", async () => {
    const init = PDFiumLibrary.init.bind(PDFiumLibrary)
    let env: WebAssembly.ModuleImports | undefined
    vi.spyOn(PDFiumLibrary, "init").mockImplementationOnce((options) =>
      init({
        instantiateWasm(imports, ready) {
          env = imports.env
          options!.instantiateWasm!(imports, ready)
        }
      })
    )
    vi.spyOn(PDFiumPage.prototype, "render").mockImplementationOnce(async () => {
      const resize = env?.emscripten_resize_heap
      if (typeof resize === "function") resize(193 * 1024 * 1024)
      throw new Error("missed heap guard")
    })
    await expect(chat(fixture([text("readable") + " " + scan]))).rejects.toThrow("内存超过上限")
  })
})
