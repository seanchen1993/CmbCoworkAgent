import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

// Offline only. Preserve the original exit code and every observation, including failed tool calls.
const run = JSON.parse(readFileSync(new URL("./record.json", import.meta.url), "utf8"))
assert.deepEqual(run.selectedCases, ["auto", "human"])
assert.equal(run.hidden, true)
assert.equal(run.results.length, 2)
assert.equal(run.error, undefined)
assert.ok(run.requests.length && run.requests.every(r => r.status === 200))
for (const key of run.selectedCases) {
  const row = run.results.find(r => r.key === key)
  assert.equal(row.status, "passed")
  assert.ok(row.tasks.every(t => t.state === "completed"))
  assert.ok(row.tasks.some(t => t.phase === "publish"))
  assert.ok(row.dispatchMs > 0 && row.elapsedMs > row.dispatchMs)
  const { parent, tasks } = row.observed
  assert.equal(tasks.length, 1)
  const [work] = tasks
  assert.ok(work.receipt)
  assert.ok(parent.some(m => m.tool === "bot_work_create"))
  assert.ok(work.activity.some(m => m.tool === "bot_work_update"))
  assert.ok([...work.activity, ...parent].every(m => !m.error))
  assert.ok(parent.some(m => /library/i.test(m.reply) && /saturday/i.test(m.reply) && /9|nine/i.test(m.reply)))
  assert.equal(parent.filter(m => m.tool === "bot_work_complete" && m.staged).length, key === "auto" ? 1 : 0)
  assert.equal(work.policy, key === "auto" ? "bot_review" : "review_required")
  assert.equal(work.status, key === "auto" ? "done" : "in_review")
  if (key === "human") assert.equal(row.manualTransition, "done")
  console.log(key, work.policy, work.status, row.manualTransition ?? "", "OK")
}
