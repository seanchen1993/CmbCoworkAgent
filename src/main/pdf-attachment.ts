import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { PDFiumLibrary, type PDFiumPage } from "@hyzyla/pdfium"
import sharp from "sharp"
import { type PagedDocument, UnreadableDocument } from "./paged-document"

// Only compiled instructions are reusable. Every document gets a new heap and file system.
let code: WebAssembly.Module | undefined

export function limitPdfHeap(imports: WebAssembly.Imports, exceeded: () => never) {
  const resize = imports.env?.emscripten_resize_heap
  if (typeof resize !== "function") throw new Error("PDF 引擎内存限制不可用")
  imports.env.emscripten_resize_heap = (size: number) => {
    if (size >>> 0 > 192 * 1024 * 1024) return exceeded()
    const ok = resize(size)
    if (!ok) return exceeded()
    return ok
  }
}

async function renderPage(page: PDFiumPage, check: () => void, webp = false) {
  const { originalWidth: w, originalHeight: h } = page.getOriginalSize()
  if (![w, h].every((n) => Number.isFinite(n) && n > 0)) throw new Error("PDF 页面尺寸无效")
  const longest = Math.max(w, h)
  const width = Math.max(1, Math.round((w / longest) * 1280))
  const height = Math.max(1, Math.round((h / longest) * 1280))
  const { data } = await page.render({
    width,
    height,
    scale: 1,
    colorSpace: "RGBA",
    renderFormFields: false,
    transparent: false,
    render: "bitmap"
  })
  check()
  const image = sharp(data, { raw: { width, height, channels: 4 } })
  return (webp ? image.webp({ quality: 92 }) : image.jpeg({ quality: 85 })).toBuffer()
}

export async function parsePdf(
  bytes: Buffer, output: PagedDocument, countPages?: (total: number) => void
) {
  return withPdf(bytes, output.check, async (pdf, checkOverflow) => {
    const count = pdf.getPageCount()
    countPages?.(count)
    for (let i = 0; i < count && output.page(i + 1, "页"); i++) {
      const page = pdf.getPage(i)
      try {
        if (!output.preview) {
          const text = page.getText().replace(/\r\n?/g, "\n").trim()
          if (text) output.append(text + "\n", true)
        }
        output.check()
        // Keep the legacy graphic-candidate numbering stable for existing grants.
        for (const object of page.objects()) {
          if (object.type === "text") continue
          await output.figure("image/jpeg", () => renderPage(page, output.check))
          checkOverflow()
          break
        }
      } finally {
        page.close()
      }
    }
  })
}

// File page numbers are independent of the old graphic candidate list.
export async function renderPdfPage(bytes: Buffer, number: number, check: () => void) {
  return withPdf(bytes, check, async (pdf, checkOverflow) => {
    if (!Number.isSafeInteger(number) || number < 1 || number > pdf.getPageCount())
      throw new Error("页码不存在")
    const page = pdf.getPage(number - 1)
    try {
      const result = await renderPage(page, check, true)
      checkOverflow()
      return result
    } finally {
      page.close()
    }
  })
}

async function withPdf<T>(
  bytes: Buffer, check: () => void,
  run: (pdf: Awaited<ReturnType<PDFiumLibrary["loadDocument"]>>, checkOverflow: () => void) => Promise<T>
) {
  if (bytes.toString("latin1", 0, 5) !== "%PDF-") throw new UnreadableDocument()
  const local = createRequire(import.meta.url)
  const module = (code ??= new WebAssembly.Module(
    Uint8Array.from(readFileSync(local.resolve("@hyzyla/pdfium/pdfium.wasm")))
  ))
  let overflow = false
  const fail = (): never => {
    overflow = true
    throw new Error("PDF 解析内存超过上限")
  }
  const library = await PDFiumLibrary.init({
    instantiateWasm(imports, ready) {
      limitPdfHeap(imports, fail)
      ready(new WebAssembly.Instance(module, imports), module)
    }
  })
  try {
    check()
    const pdf = await library.loadDocument(bytes)
    try {
      return await run(pdf, () => { if (overflow) fail() })
    } finally {
      pdf.destroy()
    }
  } catch (error) {
    check()
    if (overflow) fail()
    throw new UnreadableDocument("PDF 无法打开", { cause: error })
  } finally {
    library.destroy()
  }
}
