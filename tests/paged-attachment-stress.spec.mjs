// npm run build && node tests/paged-attachment-stress.spec.mjs
import assert from "node:assert/strict"
import { once } from "node:events"
import { readdirSync, readFileSync } from "node:fs"
import { Worker } from "node:worker_threads"
import sharp from "sharp"
import { visualPdf, visualPptx } from "./support/document-attachment-fixtures.mjs"

const dir = new URL("../out/main/", import.meta.url)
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

async function parse(fileName, data, includeImageBytes = true, cancel = false) {
  const requestId = ++id
  const bytes = Uint8Array.from(data).buffer
  const cancellationBuffer = new SharedArrayBuffer(4)
  const start = performance.now()
  const before = worker.performance.eventLoopUtilization()
  worker.postMessage({
    type: "parse", requestId, cancellationBuffer, includeImageBytes, maxLength: 96000,
    source: { kind: "bytes", fileName, bytes, chatFile: true }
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
  for (const [name, data, marker] of [["long.pdf", pdf, "D3_PAGE_"], ["repeat.pptx", pptx, "D3_SLIDE_"]]) {
    const full = await parse(name, data)
    assert.ok(full.ok, full.error?.message)
    const { content, truncated, visualNotice, documentImages } = full.attachment
    assert.ok(truncated && content.includes(marker + 500) && !content.includes(marker + 501))
    assert.ok(visualNotice.includes("500") && visualNotice.includes("32"))
    assert.equal(documentImages.length, 32)
    const selected = await parse(name, data, { indices: [31], count: 32, sources: documentImages.map(i => i.sourceIndex) })
    assert.ok(selected.ok, selected.error?.message)
    assert.deepEqual(selected.attachment.documentImages, [documentImages[31]])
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
