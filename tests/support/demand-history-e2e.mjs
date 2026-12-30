import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { basename } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

// Cold application windows. Match identical message rows, varying only the
// number of large saved snapshots. Never open an original to populate a list.
export async function profileHistory(context) {
  assert.match(basename(context.workspacePath), /^chat-attachment-e2e-/)
  const cases = [[128, 1], [128, 4], [500, 1], [500, 4]]
  const ids = await context.page.evaluate(async ({ cases, workspacePath }) => {
    const ids = []
    for (const [rows, count] of cases) {
      const thread = await window.api.threads.create({
        title: "History " + rows + " " + count, workspacePath, model: "custom:image-history"
      })
      ids.push(thread.thread_id)
    }
    await window.api.threads.create({ title: "History idle", workspacePath })
    return ids
  }, { cases, workspacePath: context.workspacePath })
  function seed(path) {
    const db = new DatabaseSync(path)
    try {
      const insert = db.prepare(`INSERT INTO thread_messages
        (thread_id, message_id, role, content_json, created_at, ordinal, desktop_attachment_preview)
        VALUES (?, ?, 'user', ?, ?, ?, ?)`)
      const receipt = db.prepare("INSERT INTO chat_image_messages VALUES (?,?,?,?)")
      const bucket = db.prepare("INSERT OR REPLACE INTO thread_message_buckets VALUES (?,?,?,?)")
      db.exec("BEGIN")
      for (const [index, [rows, count]] of cases.entries()) {
        const id = ids[index]
        const snapshot = JSON.stringify({
          binding: "b".repeat(64), visual: false,
          documents: Array.from({ length: count }, (_, i) => ({
            file: { name: i + ".txt", size: 96000, content: "PRIVATE".padEnd(96000, "x") }
          }))
        })
        for (let i = 1; i <= rows; i++) {
          const m = "m-" + i
          insert.run(id, m, JSON.stringify("probe-" + index + "-" + i), Date.now(), i - 1, snapshot)
          receipt.run(id, m, "a".repeat(64), JSON.stringify({
            submissionId: m, deliveryStatus: ["confirmed", "pending", "rejected"][i % 3], images: []
          }))
        }
        bucket.run(id, rows, rows, Date.now())
      }
      db.exec("COMMIT")
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    } finally {
      db.close()
    }
  }
  for (const [index, [rows, count]] of cases.entries()) {
    const app = await context.restart(index === 0 ? seed : undefined)
    const page = await app.firstWindow()
    const row = page.locator('[data-sidebar-thread-id="' + ids[index] + '"]:visible').first()
    await row.waitFor()
    await wait(700)
    await app.evaluate(({ app }) => {
      const sample = () => app.getAppMetrics().reduce((sum, m) => sum + m.memory.workingSetSize, 0)
      globalThis.probe = { base: sample(), peak: 0 }
      globalThis.probeTimer = setInterval(() => {
        globalThis.probe.peak = Math.max(globalThis.probe.peak, sample())
      }, 20)
    })
    const start = performance.now()
    await row.click()
    const chat = page.locator('[data-chat-thread-id="' + ids[index] + '"]')
    await chat.getByText("probe-" + index + "-" + rows, { exact: true }).last().waitFor({ timeout: 9000 })
    const visibleMs = Math.round(performance.now() - start)
    assert.doesNotMatch(await chat.innerText(), /PRIVATE/)
    await wait(800)
    const { peak, base } = await app.evaluate(() => {
      clearInterval(globalThis.probeTimer)
      return globalThis.probe
    })
    assert.ok(peak > 0)
    console.log("P03 Electron", JSON.stringify({
      rows, count, visibleMs, baseMiB: Math.round(base / 1024), peakMiB: Math.round(peak / 1024),
      deltaMiB: Math.round((peak - base) / 1024)
    }))
  }
}
