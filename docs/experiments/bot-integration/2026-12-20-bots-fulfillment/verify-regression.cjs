// Offline acceptance checks for the four P1/P2 runs. No model or local profile needed.
const assert = require("node:assert/strict")
const { createHash } = require("node:crypto")
const runs = [
  "20261220T141601993Z-4c357d58",
  "20261220T143512599Z-b50f918a",
  "20261220T143821019Z-a7cd26c6",
  "20261220T144236248Z-48a9bd29"
].map(id => require("./" + id + "/record.json"))
const [first, revision, interrupted, final] = runs
const task = r => r.snapshot.works[0]
const screen = (r, name) => r.steps.find(s => s.line === "shot " + name).ui.visible
for (const run of runs) {
  assert.equal(run.snapshot.works.length, 1)
  assert.equal(task(run).key, task(first).key)
  assert.deepEqual(run.errors, [])
  for (const s of run.steps.filter(s => s.ui)) {
    assert.equal(s.ui.extraWidth, 0)
    assert(!s.ui.visible.includes("host_work_result"))
  }
  for (const s of run.saves.filter(s => s.csv))
    assert.equal(createHash("sha256").update(s.csv).digest("hex"), s.sha256)
  console.log(run.id, task(run).board, "requests", run.requests.length, "UI step errors", run.steps.filter(s => s.problem).length)
}
assert.deepEqual(runs.map(r => task(r).board), ["in_progress", "blocked", "blocked", "done"])
assert(!first.steps.some(s => s.line.includes("跳过问题")))
const [intro, input, work] = first.state.at(-1).data.tasks
assert.equal(intro[2], "superseded")
assert.equal(input[2], "completed")
assert.equal(work[1], "create")
assert(first.snapshot.ownership.some(event => event.attachment && event.kind === "user"))
assert(screen(first, "wait-reply").includes("有操作等你审批"))
assert(!/本会话允许|始终允许/.test(screen(first, "after-board")))
console.log("Enqueue to dispatch (ms)", work[3] - input[3])

// The synthetic export has seven fields with no embedded ASCII commas.
const file = (run, name) => run.saves.find(s => s.label === name)
const read = save => save.csv.trim().split(/\r?\n/).slice(1).map(line => {
  const fields = line.split(",")
  assert.equal(fields.length, 7)
  return fields
})
const baseline = read(file(first, "差异清单.csv"))
const amended = read(file(revision, "复核清单.csv"))
function check(rows, additional) {
  const expected = new Map(first.csv.trim().split("\n").slice(1).map(line => {
    const [id, , quantity] = line.split(",")
    return [id, Number(quantity)]
  }))
  const issued = new Map()
  for (const [id, quantity] of first.shipments) issued.set(id, (issued.get(id) || 0) + quantity)
  issued.set("P102", issued.get("P102") + additional)
  const keys = new Set([...expected.keys(), ...issued.keys()])
  const missing = new Set([...keys].filter(id => expected.get(id) !== issued.get(id)))
  const seen = new Set()
  let total = 0
  for (const [, id, , order, shipped, delta] of rows) {
    assert(keys.has(id) && !seen.has(id))
    seen.add(id)
    assert.equal(+order, expected.get(id) ?? 0)
    assert.equal(+shipped, issued.get(id) ?? 0)
    assert.equal(+delta, +shipped - +order)
    missing.delete(id)
    total += +delta
  }
  assert.equal(missing.size, 0)
  const sum = map => [...map.values()].reduce((a, b) => a + b, 0)
  assert.equal(total, sum(issued) - sum(expected))
  console.log("Ordered, issued, net", sum(expected), sum(issued), total)
}
check(baseline, 0)
check(amended, 3)
assert.deepEqual(amended.filter(r => r[1] !== "P102"), baseline.filter(r => r[1] !== "P102"))
assert.equal(file(interrupted, "差异清单.csv").sha256, file(first, "差异清单.csv").sha256)
assert.equal(final.saves.length, 2)
for (const save of final.saves) assert.equal(save.sha256, file(revision, "复核清单.csv").sha256)
const messages = [...final.snapshot.main, ...task(final).rows].filter(m => m.at >= final.start)
const calls = messages.filter(m => m.call).sort((a, b) => a.at.localeCompare(b.at))
assert.deepEqual(calls.map(c => c.name), ["bot_work_read", "bot_work_send", "bot_deliver_files", "bot_work_update", "bot_work_result_select_files"])
for (const c of calls) assert(messages.some(m => m.receipt === c.call && !m.failed))
assert.equal(messages.find(m => m.columnCheck).columnCheck.sums.find(s => s.column === "差额").sum, "-4")
assert(screen(final, "done").includes("已回传主对话"))
assert(screen(final, "done").includes("复核清单.csv"))
assert(!screen(final, "board").includes("等待验收"))
console.log("Verified receipts, attachment versions and final acceptance")
