// Run with CMB_E2E_OUT pointing at the isolated build, after format-fixtures.py.
import assert from "node:assert/strict"
import { once } from "node:events"
import { readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { Worker } from "node:worker_threads"
import { performance } from "node:perf_hooks"

const root = process.argv[2]
const manifest = JSON.parse(readFileSync(join(root, "expected.json"), "utf8"))
const main = resolve(process.env.CMB_E2E_OUT || "out", "main")
const scripts = readdirSync(main).filter((file) => /^index-worker-.*\.js$/.test(file))
assert.equal(scripts.length, 1)
const sizes = { txt: 155, docx: 155, xlsx: 155, pptx: 145, pdf: 143 }
const rounds = 10

async function measure(name, bytes, target) {
  const start = performance.now()
  const worker = new Worker(join(main, scripts[0]), {
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
  })
  try {
    const original = Uint8Array.from(bytes)
    const usage = new Int32Array(new SharedArrayBuffer(8))
    const response = once(worker, "message", { signal: AbortSignal.timeout(15000) })
    worker.postMessage({ name, bytes: original, usage, target }, [original.buffer])
    const [result] = await response
    assert.ok(!result.error, name + " " + result.error)
    return { ...result, images: usage[1], ms: performance.now() - start }
  } finally {
    await worker.terminate()
  }
}

function stats(times) {
  const sorted = times.toSorted((a, b) => a - b)
  return {
    n: sorted.length,
    p50: +sorted[Math.ceil(sorted.length / 2) - 1].toFixed(2),
    max: +sorted.at(-1).toFixed(2)
  }
}

const before = process.memoryUsage.rss()
let peak = before
const sample = setInterval(() => {
  peak = Math.max(peak, process.memoryUsage.rss())
}, 25)
try {
  for (const [ext, count] of Object.entries(sizes)) {
    const name = "long." + ext
    const bytes = readFileSync(join(root, "files", name))
    const elapsed = [],
      searches = []
    const keys = Object.values(manifest[name])
    for (let trial = 0; trial < rounds; trial++) {
      const { projection, ms, images } = await measure(name, bytes)
      assert.equal(images, 0)
      elapsed.push(ms)
      const records = projection.passages.map((p) => p.text).join("")
      const ids = [...records.matchAll(/REC_(\d{3})/g)].map((m) => Number(m[1]))
      assert.deepEqual(
        ids,
        Array.from({ length: count }, (_, i) => i + 1)
      )
      const start = performance.now()
      const matches = keys.map((k) => projection.passages.find((p) => p.text.includes(k)))
      searches.push(performance.now() - start)
      assert.ok(matches.every(Boolean))
    }
    console.log(name, JSON.stringify({ count, indexMs: stats(elapsed), lookupMs: stats(searches) }))
  }
  const name = "many.pptx"
  const raw = readFileSync(join(root, "files", name))
  const index = await measure(name, raw)
  assert.equal(index.projection.candidates, 40)
  assert.equal(index.images, 0)
  const target = { index: 39, count: 40, sha256: index.projection.sha256 }
  const image = await measure(name, raw, target)
  assert.equal(image.images, 1)
  assert.ok(image.pixels.length)
  console.log(
    name,
    JSON.stringify({ indexMs: index.ms, image40Ms: image.ms, images: image.images })
  )
} finally {
  clearInterval(sample)
  console.log("Node process incl. worker, RSS increase MiB", ((peak - before) / 1048576).toFixed(2))
}
