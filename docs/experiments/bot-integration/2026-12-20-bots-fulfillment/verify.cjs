// Offline audit of this one synthetic case. Reproduces the findings, including the two incorrect files.
const fs = require("node:fs"),
  assert = require("node:assert/strict")
const sessions = ["20261220T123113399Z-2e07fc7b", "20261220T123919449Z-f97fbbcc"].map((f) =>
  require("./" + f + "/record.json")
)
const [run, recheck] = sessions
const totals = (supplement) => {
  const { csv, shipments } = run,
    expected = {},
    actual = {}
  for (const line of csv.trim().split("\n").slice(1)) {
    const [id, , n] = line.split(",")
    expected[id] = Number(n)
  }
  for (const [id, n] of shipments) actual[id] = (actual[id] || 0) + n
  actual.P102 += supplement
  const ids = [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
  return {
    ordered: Object.values(expected).reduce((a, b) => a + b),
    issued: Object.values(actual).reduce((a, b) => a + b),
    deltas: Object.fromEntries(
      ids
        .filter((id) => expected[id] !== actual[id])
        .map((id) => [id, (actual[id] || 0) - (expected[id] || 0)])
    )
  }
}
const validate = (version, supplement, save) => {
  const truth = totals(supplement)
  const rows = save.csv
    .trim()
    .split("\n")
    .slice(1)
    .map((l) => l.split(","))
  const deltas = Object.fromEntries(rows.map((row) => [row[1], Number(row[5])]))
  return {
    version,
    truth,
    deltas,
    missing: Object.keys(truth.deltas).filter((id) => !(id in deltas)),
    sum: Object.values(deltas).reduce((a, b) => a + b),
    valid:
      rows.length === Object.keys(truth.deltas).length &&
      Object.keys(truth.deltas).every((id) => truth.deltas[id] === deltas[id])
  }
}
const results = [
  validate("initial", 0, run.saves[0]),
  validate("supplement", 3, run.saves[4]),
  validate("recheck", 3, recheck.saves[0])
]
for (const result of results) console.log(result)
assert.deepEqual(
  results.map((r) => r.valid),
  [false, false, true]
)
for (const name of new Set(sessions.flatMap((r) => r.saves.map((s) => s.label)))) {
  const files = sessions.flatMap((r) => r.saves).filter((s) => s.label === name)
  assert.equal(new Set(files.map((s) => s.sha256)).size, 1)
  console.log(name, files.length, files[0].size)
}
const s = recheck.snapshot,
  work = s.works[0],
  all = [...s.main, ...work.rows]
const calls = all.filter((t) => t.call)
console.log(
  "tools",
  calls.length,
  calls.map((c) => [c.name, c.action ?? c.status].filter(Boolean).join("/")).join(", ")
)
console.log(
  "failed flags",
  all.filter((t) => t.failed).length,
  "without matching receipt",
  calls.filter((c) => !all.some((t) => t.receipt === c.call)).length,
  "phases",
  s.ownership.map((t) => t.review).filter(Boolean)
)
console.log("one work", s.works.length, work.key === run.snapshot.works[0].key, "board", work.board)
const history = require("./observations.json")
assert(history.exportsMatched.length === 15 && history.exportsMatched.every((x) => x.ok))
assert.equal(s.works.length, 1)
assert.equal(work.key, run.snapshot.works[0].key)
assert.equal(work.board, "done")
assert.equal(calls.filter((t) => t.name === "bot_work_update").length, 3)
assert(calls.every((t) => all.some((a) => a.receipt === t.call && !a.failed)))
assert.equal(
  s.ownership.filter(
    (t) =>
      t.preview &&
      t.location === "main" &&
      work.rows.some((m) => m.internalReview && m.requestId === t.requestId)
  ).length,
  2
)
assert.equal(sessions.flatMap((r) => r.pageLoads).length, 1)
assert(sessions.every((r) => r.exitCode === 0 && r.requests.every((q) => q.http === 200 && q.end)))
console.log(
  "http",
  sessions.map((r) => r.requests.length),
  sessions.map((r) => r.requests.every((t) => t.http === 200))
)
