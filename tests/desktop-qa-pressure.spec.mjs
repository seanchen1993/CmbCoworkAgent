// node tests/desktop-qa-pressure.spec.mjs
// Each write and subsequent recovery uses its own Node process, local SQLite and real V8 worker.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const root = fileURLToPath(new URL("../", import.meta.url))
const lengths = [5000, 40000]
const markers = ["甲🚀版", "乙🚀版"]
const filename = "same-name.txt"
const mib = 1024 ** 2

// Emulate electron-vite's ?nodeWorker launcher only. Keep native packages external.
async function bundle(dir) {
  const options = { bundle: true, platform: "node", format: "cjs", packages: "external" }
  await build({
    ...options,
    entryPoints: [join(root, "src/main/desktop-reader/index-worker.ts")],
    outfile: join(dir, "worker.cjs"),
    define: { "import.meta.url": JSON.stringify(import.meta.url) }
  })
  await build({
    ...options,
    stdin: {
      resolveDir: join(root, "src/main"),
      contents: `
        export * from "./db/native-sqlite-adapter"
        export * from "./desktop-reader/history"
        export * from "./desktop-reader/indexer"
        export * from "./attachment-reader/round"`
    },
    outfile: join(dir, "qa.cjs"),
    plugins: [
      {
        name: "node-worker",
        setup(builder) {
          builder.onResolve({ filter: /index-worker\?nodeWorker$/ }, () => ({
            path: "index",
            namespace: "worker"
          }))
          builder.onLoad({ filter: /.*/, namespace: "worker" }, () => ({
            contents: `import { Worker } from "node:worker_threads"
            export default options => new Worker(__dirname + "/worker.cjs", options)`
          }))
        }
      }
    ]
  })
}

async function sample(dir, save) {
  const {
    openNativeSqliteDatabase,
    initializeQaHistory,
    QaHistory,
    indexDesktopDocuments,
    DESKTOP_PROJECTION_VERSION,
    AttachmentReadRound,
    READ_TEXT
  } = createRequire(import.meta.url)(join(dir, "qa.cjs"))
  const owner = { thread: "sample", domain: "local" }
  const question = "查找末段"
  const signal = new AbortController().signal
  const check = () => signal.throwIfAborted()
  const metrics = { initialMiB: process.memoryUsage.rss() / mib, searchMs: [] }
  const started = performance.now()
  const { database: db } = openNativeSqliteDatabase(join(dir, "qa.sqlite"))
  try {
    if (save) db.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
    initializeQaHistory(db)
    const history = new QaHistory(db, owner)
    let id, files
    if (save) {
      files = lengths.map((n, i) => ({
        name: filename,
        bytes: Buffer.from("x".repeat(440 * n + 439) + markers[i] + "\n末段 " + i)
      }))
    } else {
      const list = history.list()
      assert.equal(list.length, 1)
      id = list[0].id
      assert.equal(JSON.stringify(list).includes(question), false)
      const before = performance.now()
      files = await history.restore(id, check)
      metrics.restoreMs = performance.now() - before
    }
    metrics.bytes = files.map((file) => file.bytes.length)
    const beforeIndex = performance.now()
    const { documents, commitment, missing } = await indexDesktopDocuments(files, signal)
    metrics.indexMs = performance.now() - beforeIndex
    const seal = { route: "local", projection: commitment, version: DESKTOP_PROJECTION_VERSION }
    assert.deepEqual(missing, [])
    assert.deepEqual(
      documents.map((doc) => doc.name),
      [filename, filename]
    )
    assert.deepEqual(
      documents.map((doc) => doc.passages.length),
      lengths.map((n) => n + 3)
    )
    assert.notEqual(documents[0].sha256, documents[1].sha256)
    if (save) {
      const details = { model: "local", recipient: "sample", images: false }
      const before = performance.now()
      id = await history.create(files, details, seal, question, check)
      metrics.saveMs = performance.now() - before
      assert.equal(history.read(id).turns[0].status, "unknown")
      history.finish(id, 1, { question, answer: "ok", evidence: [], status: "answered" })
    } else {
      history.verify(id, seal)
      metrics.reopenThroughVerifyMs = performance.now() - started
      assert.throws(() => history.verify(id, { ...seal, version: "changed" }))
      assert.throws(() => history.verify(id, { ...seal, projection: "changed" }))
      assert.equal(history.read(id).turns[0].answer, "ok")
      for (let i = 0; i < 4; i++) {
        const which = i % 2
        const start = performance.now()
        const round = new AttachmentReadRound(documents, {
          text: true,
          image: false,
          visionToolResults: false,
          remainingTokens: 16384,
          signal,
          assertCurrent: check
        })
        try {
          const ref = round.directory()[which].ref
          const hit = await round.invoke("search", READ_TEXT, {
            op: "search",
            ref,
            query: markers[which]
          })
          metrics.searchMs.push(performance.now() - start)
          const n = lengths[which]
          assert.deepEqual(hit.positions, [n + 1, n + 2])
          assert.ok(hit.content.includes(markers[which]))
          const tail = await round.invoke("tail", READ_TEXT, { op: "tail", ref })
          assert.deepEqual(tail.positions, [n + 3])
          assert.ok(tail.content.includes("末段 " + which))
        } finally {
          round.close()
        }
      }
      history.remove(id)
      assert.deepEqual(history.list(), [])
      for (const table of ["attachment_qa_chunks", "attachment_qa_turns"])
        assert.equal(db.exec("SELECT count(*) FROM " + table)[0].values[0][0], 0)
    }
  } finally {
    db.close()
  }
  metrics.peakMiB = process.resourceUsage().maxRSS / 1024
  return metrics
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b)
  const p = (fraction) => +sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2)
  return { n: sorted.length, p50: p(0.5), p95: p(0.95), max: p(1) }
}

async function run() {
  const saves = [],
    restores = []
  for (let i = 0; i < 5; i++) {
    const dir = mkdtempSync(join(tmpdir(), "cmb-qa-pressure-"))
    try {
      await bundle(dir)
      for (const mode of ["save", "restore"]) {
        const result = execFileSync(process.execPath, [fileURLToPath(import.meta.url), mode, dir], {
          windowsHide: true,
          env: { ...process.env, NODE_PATH: join(root, "node_modules") },
          encoding: "utf8",
          timeout: 60000
        })
        const data = JSON.parse(result)
        if (mode === "save") saves.push(data)
        else {
          assert.deepEqual(data.bytes, saves[i].bytes)
          restores.push(data)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
      assert.ok(!existsSync(dir))
    }
  }
  const all = saves.concat(restores)
  const results = {
    node: process.version,
    platform: process.platform,
    bytes: saves[0].bytes,
    indexMs: stats(saves.map((s) => s.indexMs)),
    saveMs: stats(saves.map((s) => s.saveMs)),
    restoreMs: stats(restores.map((s) => s.restoreMs)),
    reindexMs: stats(restores.map((s) => s.indexMs)),
    reopenThroughVerifyMs: stats(restores.map((s) => s.reopenThroughVerifyMs)),
    searchMs: stats(restores.flatMap((s) => s.searchMs)),
    initialMiB: stats(all.map((s) => s.initialMiB)),
    peakMiB: stats(all.map((s) => s.peakMiB))
  }
  console.log(JSON.stringify(results))
  assert.ok(results.searchMs.p95 <= 1000)
  assert.ok(Math.max(results.indexMs.max, results.reindexMs.max) <= 15000)
}

if (process.argv[2] === "save" || process.argv[2] === "restore")
  process.stdout.write(JSON.stringify(await sample(process.argv[3], process.argv[2] === "save")))
else await run()
