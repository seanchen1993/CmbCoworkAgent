// Supply a local baseline source tree containing the same revision's parser dependencies.
// Runs on synthetic data only, without starting Electron or contacting any provider.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { freemem, cpus, release } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import "tsx/cjs"

const require = createRequire(import.meta.url)
const parser = "src/main/file-parser.ts"
const runs = 5
function measure(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const percentile = (p) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2))
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) }
}
async function sample(root, candidate) {
  const { parseFileBytes } = require(join(root, parser))
  const times = []
  for (let i = 0; i < 5; i++) {
    const data = Buffer.from("a".repeat(2044) + "\nEND")
    const start = performance.now()
    let excerpt
    const file = await parseFileBytes(
      "sample.txt",
      Uint8Array.from(data).buffer,
      96000,
      true,
      false,
      undefined,
      { chatFile: true, fairText: true, localExcerpt: true },
      (view) => {
        excerpt = view.excerpt
      }
    )
    times.push(performance.now() - start)
    assert.equal(file.content.length, 2048)
    if (candidate) assert.equal(excerpt.tail.text, "END")
  }
  process.stdout.write(JSON.stringify(times))
}
async function search() {
  const { parseFileBytes } = require("../src/main/file-parser.ts")
  const { searchDraft } = require("../src/main/draft-search.ts")
  const { AttachmentVault } = require("../src/main/attachment-reader/vault.ts")
  const { AttachmentReadRound, READ_TEXT } = require("../src/main/attachment-reader/round.ts")
  const { indexProtectedSource } = require("../src/main/attachment-reader/index-source.ts")
  const original = Buffer.from("0123456789abcdef".repeat(125000) + "END_OF_FILE")
  const rss = process.memoryUsage.rss()
  let index
  await parseFileBytes(
    "demo.txt",
    Uint8Array.from(original).buffer,
    96000,
    true,
    false,
    undefined,
    { chatFile: true, fairText: true, localExcerpt: true },
    (view) => {
      index = view.excerpt.search
    }
  )
  assert.equal(index.text.length, original.length)
  const basic = [],
    managed = []
  const controller = new AbortController()
  const vault = new AttachmentVault(new DatabaseSync(":memory:"), {
    account: "perf",
    key: randomBytes(32),
    isolated: () => true,
    authorized: () => true
  })
  try {
    const start = performance.now()
    const { snapshot } = await indexProtectedSource(
      {
        operation: randomUUID(),
        name: "demo.txt",
        consent: true,
        original,
        sha256: createHash("sha256").update(original).digest("hex")
      },
      { signal: controller.signal, authorized: () => true }
    )
    const scope = {
      workspace: "p",
      threadIncarnation: "t",
      draft: "d",
      recipient: "r",
      endpoint: "local"
    }
    const ref = vault.publish(scope, snapshot)
    const range = { passages: snapshot.passages.map((p) => p.number), figures: [] }
    const doc = vault.grant(scope, ref, range)
    const prepared = performance.now() - start
    let peak = process.memoryUsage.rss()
    for (let i = 0; i < 20; i++) {
      const query = "END_OF_FILE"
      const then = performance.now()
      const hit = searchDraft(index, { query, backward: false })
      basic.push(performance.now() - then)
      assert.equal(hit.hit.start, 2000000)
      const round = new AttachmentReadRound([doc], {
        text: true,
        image: false,
        visionToolResults: false,
        remainingTokens: 64000,
        assertCurrent: () => {},
        signal: controller.signal
      })
      const before = performance.now()
      const result = await round.invoke("search", READ_TEXT, {
        ref: round.directory()[0].ref,
        op: "search",
        query
      })
      managed.push(performance.now() - before)
      assert.ok(result.content.includes(query))
      round.close()
      peak = Math.max(peak, process.memoryUsage.rss())
    }
    console.log(
      "2MB search",
      JSON.stringify({
        locations: range.passages.length,
        prepared,
        local: measure(basic),
        protected: measure(managed),
        rssSampleDeltaMiB: (peak - rss) / 1048576
      })
    )
  } finally {
    controller.abort()
    vault.close()
  }
}

if (process.argv[2] === "--sample") await sample(process.argv[3], process.argv[4] === "current")
else {
  assert.ok(process.argv[2], "Pass a baseline source root")
  const data = { base: [], current: [] }
  console.log("host", process.version, release(), cpus()[0].model, freemem())
  for (let i = 0; i < runs; i++) {
    for (const [label, source] of [
      ["base", resolve(process.argv[2])],
      ["current", process.cwd()]
    ]) {
      const sample = execFileSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(import.meta.url), "--sample", source, label],
        {
          encoding: "utf8",
          windowsHide: true,
          env: { ...process.env, NODE_PATH: resolve("node_modules") }
        }
      )
      data[label].push(JSON.parse(sample))
    }
  }
  for (const [label, times] of Object.entries(data))
    console.log(
      "2KiB",
      label,
      JSON.stringify({
        cold: measure(times.map((t) => t[0])),
        hot: measure(times.flatMap((t) => t.slice(1)))
      })
    )
  await search()
}
