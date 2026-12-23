// npm run build && node tests/paged-attachment-stress.spec.mjs
import assert from "node:assert/strict"
import { once } from "node:events"
import { readdirSync, readFileSync } from "node:fs"
import { Worker } from "node:worker_threads"
import sharp from "sharp"
import AdmZip from "adm-zip"
import XLSX from "xlsx"
import { visualPdf, visualPptx } from "./support/document-attachment-fixtures.mjs"

const dir = new URL("../" + (process.env.CMB_E2E_OUT || "out") + "/main/", import.meta.url)
const built = readdirSync(dir).filter(name => /^worker-.*\.js$/.test(name) &&
  readFileSync(new URL(name, dir), "utf8").includes("File attachment parser worker requires parentPort"))
assert.equal(built.length, 1, "Build the app before running the paged attachment stress test")
const png = await sharp({ create: { width: 200, height: 100, channels: 3, background: "green" } }).png().toBuffer()
const pdf = visualPdf(501)
const pptx = visualPptx(png, 501)
const worker = new Worker(new URL(built[0], dir), {
  resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
})
let id = 0
const baselineKiB = Math.ceil(process.memoryUsage.rss() / 1024)
let peakKiB = baselineKiB
const sample = () => { peakKiB = Math.max(peakKiB, Math.ceil(process.memoryUsage.rss() / 1024)) }
const timer = setInterval(sample, 10)

async function parse(fileName, data, includeImageBytes = true, cancel = false, selection = false) {
  const requestId = ++id
  const bytes = Uint8Array.from(data).buffer
  const cancellationBuffer = new SharedArrayBuffer(4)
  const start = performance.now()
  const before = worker.performance.eventLoopUtilization()
  worker.postMessage({
    type: "parse", requestId, cancellationBuffer, includeImageBytes, maxLength: 96000,
    capturePreview: selection,
    source: { kind: "bytes", fileName, bytes, chatFile: true,
      ...(selection ? { fairText: true, localExcerpt: true } : {}) }
  }, [bytes])
  // This warmed worker has only one job. Wait for it to spend time parsing before cancelling.
  let cancelledAt
  const interrupt = cancel ? setInterval(() => {
    if (worker.performance.eventLoopUtilization(before).active < 10) return
    clearInterval(interrupt)
    cancelledAt = performance.now()
    Atomics.store(new Int32Array(cancellationBuffer), 0, 1)
  }, 5) : null
  try {
    const [result] = await once(worker, "message", { signal: AbortSignal.timeout(15000) })
    const ms = Math.round(performance.now() - start)
    assert.equal(result.requestId, requestId)
    if (cancel) {
      assert.ok(cancelledAt, "worker did not begin the job before cancellation")
      console.log("In-flight cancellation latency (ms)", Math.round(performance.now() - cancelledAt))
    }
    if (!result.ok) {
      console.log(fileName, { ms, code: result.error.code })
      return result
    }
    const { documentImages = [], ...metadata } = result.attachment
    const jsonBytes = Buffer.byteLength(JSON.stringify(metadata))
    const imageBytes = documentImages.reduce((total, image) => total + image.bytes.byteLength, 0)
    assert.ok(jsonBytes <= 6 * 96000 + 65536 && imageBytes <= 24 * 1024 * 1024)
    console.log(fileName, { ms, jsonBytes, imageBytes, images: documentImages.length })
    return result
  } finally {
    clearInterval(interrupt)
  }
}

try {
  // Exercise the actual bundled decoder. Source-only tests cannot detect a
  // build that has dropped the observer, or the unknown-encoding rejection.
  const sample = Buffer.from("首行\n" + "A".repeat(1100000) + "\n真正末行")
  const text = await parse("sample.txt", sample, true, false, true)
  assert.ok(text.ok, text.error?.message)
  assert.equal(text.preview.excerpt.head.text, "首行")
  assert.equal(text.preview.excerpt.tail.text, "真正末行")
  assert.ok(!text.preview.content.includes("真正末行"))
  const unknown = await parse("data.unknown", Buffer.from([0xff, 0x41]), true, false, true)
  assert.ok(unknown.ok && unknown.attachment.fileInfoOnly && !unknown.preview)
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([["VISIBLE"], ["HIDDEN_SENTINEL"]])
  sheet["!rows"] = [{}, { hidden: true }]
  XLSX.utils.book_append_sheet(book, sheet, "Report")
  const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsx" })
  const visible = await parse("visible.xlsx", bytes, true, false, true)
  assert.ok(visible.ok, visible.error?.message)
  assert.equal(visible.preview.excerpt.tail.text, "VISIBLE")
  assert.doesNotMatch(JSON.stringify(visible), /HIDDEN_SENTINEL/)
  const zip = new AdmZip(bytes)
  const path = "xl/worksheets/sheet1.xml"
  const xml = zip.readAsText(path)
  assert.match(xml, /hidden="1"/)
  zip.updateFile(path, Buffer.from(xml.replace('hidden="1"', 'hidden=\n"1"')))
  const ambiguous = await parse("ambiguous.xlsx", zip.toBuffer(), true, false, true)
  assert.ok(!ambiguous.ok && !ambiguous.preview)
  assert.match(ambiguous.error.message, /隐藏状态/)
  for (const [name, data, marker] of [["long.pdf", pdf, "D3_PAGE_"], ["repeat.pptx", pptx, "D3_SLIDE_"]]) {
    const full = await parse(name, data)
    assert.ok(full.ok, full.error?.message)
    const { content, truncated, visualNotice, documentImages } = full.attachment
    assert.ok(truncated && content.includes(marker + 500) && !content.includes(marker + 501))
    assert.ok(visualNotice.includes("500") && visualNotice.includes("256"))
    assert.equal(documentImages.length, 256)
    const selected = await parse(name, data, { indices: [255], count: 256, sources: documentImages.map(i => i.sourceIndex) })
    assert.ok(selected.ok, selected.error?.message)
    assert.deepEqual(selected.attachment.documentImages, [documentImages[255]])
  }
  const oversized = await parse("oversized.pdf", Buffer.alloc(50 * 1024 * 1024 + 1))
  assert.equal(oversized.ok, false)
  assert.match(oversized.error.message, /50 MiB/)
  const cancelled = await parse("cancel.pdf", pdf, true, true)
  assert.equal(cancelled.error?.code, "FILE_ATTACHMENT_PARSE_CANCELLED")
  const next = await parse("recovered.txt", Buffer.from("recovered"))
  assert.equal(next.attachment?.content, "recovered")
} finally {
  clearInterval(timer)
  sample()
  await worker.terminate()
  console.log("D3 Node process RSS including parser thread", { baselineKiB, peakKiB })
}
