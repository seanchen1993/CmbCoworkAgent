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

async function renderPage(page: PDFiumPage, check: () => void) {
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
  return sharp(data, { raw: { width, height, channels: 4 } })
    .jpeg({ quality: 85 })
    .toBuffer()
}

export async function parsePdf(bytes: Buffer, output: PagedDocument) {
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
    output.check()
    const pdf = await library.loadDocument(bytes)
    try {
      const count = pdf.getPageCount()
      for (let i = 0; i < count && output.page(i + 1, "页"); i++) {
        const page = pdf.getPage(i)
        try {
          if (!output.preview) {
            const text = page.getText().replace(/\r\n?/g, "\n").trim()
            if (text) output.append(text + "\n", true)
          }
          output.check()
          // A Form XObject may itself contain images. Render the composed page only once.
          for (const object of page.objects()) {
            if (object.type === "text") continue
            await output.figure("image/jpeg", () => renderPage(page, output.check))
            // DocumentImages can omit bad pictures. A heap refusal must fail the whole job.
            if (overflow) fail()
            break
          }
        } finally {
          page.close()
        }
      }
    } finally {
      pdf.destroy()
    }
  } catch (error) {
    output.check()
    if (overflow) fail()
    throw new UnreadableDocument("PDF 无法打开", { cause: error })
  } finally {
    library.destroy()
  }
}
