// node --import tsx tests/attachment-receipt-performance.spec.mjs
// One private SQLite file, a loopback responder and no installed service.
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const require = createRequire(import.meta.url)
const { ReaderJournal } = require("../src/main/attachment-reader/journal.ts")
const { READ_TEXT } = require("../src/main/attachment-reader/round.ts")
const home = mkdtempSync(join(tmpdir(), "cmb-receipt-pressure-"))
const host = {
  key: randomBytes(32),
  account: "synthetic",
  isolated: () => true,
  authorized: () => true
}
const scope = {
  recipient: "local",
  workspace: "w",
  threadIncarnation: "t",
  draft: "d",
  endpoint: "e"
}
let calls = 0
const server = createServer(async (req, res) => {
  let payload = ""
  for await (const part of req) payload += part
  const { messages } = JSON.parse(payload)
  const { directory } = JSON.parse(messages[1].content)
  calls++
  const message = { role: "assistant" }
  if (messages.length === 2) {
    const args = { op: "tail", ref: directory[0].ref }
    message.tool_calls = [
      {
        type: "function",
        id: "tail",
        function: { name: READ_TEXT, arguments: JSON.stringify(args) }
      }
    ]
  } else message.content = "received"
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({ choices: [{ message }] }))
})

let journal, db
function open() {
  db = new DatabaseSync(join(home, "synthetic.sqlite"))
  journal = new ReaderJournal(db, host)
}
function stats(values) {
  values.sort((a, b) => a - b)
  return [0.5, 0.95, 1].map((p) => Number(values[Math.ceil(values.length * p) - 1].toFixed(3)))
}
try {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const route = {
    account: "local",
    model: "test",
    key: "fixture",
    inputBudget: 64000,
    url: "http://127.0.0.1:" + server.address().port
  }
  open()
  const original = Buffer.from("SYNTHETIC_TAIL")
  const ref = journal.vault.publish(scope, {
    name: "synthetic.txt",
    original,
    operation: "sample",
    consent: true,
    parserVersion: "1",
    completeTail: true,
    sha256: createHash("sha256").update(original).digest("hex"),
    passages: [{ number: 3, text: original.toString(), location: "p3" }],
    figures: []
  })
  function enqueue(submission) {
    const task = {
      scope,
      submission,
      question: "tail",
      sources: [{ ref, range: { passages: [3], figures: [] } }]
    }
    assert.equal(journal.enqueue(task, route), "queued")
    return task
  }
  let count = 0
  function sample(completed) {
    const cold = [],
      hot = [],
      opens = []
    for (let i = 0; i < 5; i++) {
      journal.close()
      const start = performance.now()
      open()
      opens.push(performance.now() - start)
      for (let j = 0; j < 5; j++) {
        const t = performance.now()
        const result = journal.progress(scope, ref)
        const group = j ? hot : cold
        group.push(performance.now() - t)
        assert.deepEqual(result, {
          passages: completed ? [3] : [],
          figures: [],
          excerpts: [],
          uncertain: 0
        })
      }
    }
    const bytes = db
      .prepare("SELECT page_count * page_size AS n FROM pragma_page_count(),pragma_page_size()")
      .get().n
    assert.equal(db.prepare("SELECT count(*) AS n FROM reader_evidence").get().n, completed ? 1 : 0)
    assert.equal(db.prepare("SELECT count(*) AS n FROM reader_journal").get().n, count + completed)
    console.log(
      JSON.stringify({
        cancelled: count,
        completed,
        bytes,
        reopen: stats(opens),
        cold: stats(cold),
        hot: stats(hot)
      })
    )
  }
  for (const n of [128, 500, 2000, 10000]) {
    // Group fixture setup only. The measured reads always reopen a committed database.
    db.exec("BEGIN")
    while (count < n) journal.cancel(scope, enqueue("cancel-" + ++count).submission)
    db.exec("COMMIT")
    sample(0)
  }
  for (let i = 1; i <= 100; i++) {
    const task = enqueue("read-" + i)
    assert.equal(await journal.run(task, () => route, new AbortController().signal), "received")
  }
  sample(100)
  // Simulate opening a pre-index database without changing any original receipt.
  db.exec("DROP TRIGGER reader_track; DROP VIEW reader_witnesses; DROP TABLE reader_evidence")
  journal.close()
  const start = performance.now()
  open()
  console.log("Migration ms", (performance.now() - start).toFixed(2))
  sample(100)
  assert.equal(calls, 200)
  assert.equal(journal.lookup(scope, "read-1").state, "completed")
  assert.equal(journal.lookup(scope, "cancel-10000").state, "cancelled")
} finally {
  server.closeAllConnections()
  server.close()
  journal?.close()
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
}
