import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"

// Seed the pre-inline format in the isolated profile while Electron is closed.
// Copy only the active fixture's domain, never the underlying document.
export function seedLegacy(path, thread) {
  const db = new DatabaseSync(path)
  try {
    const { domain } = db.prepare("SELECT domain FROM attachment_qa WHERE thread=? AND published=1").get(thread)
    const id = crypto.randomUUID()
    const data = Buffer.from("legacy fixture")
    const created = Date.now()
    const info = { id, files: ["legacy.txt"], created, expires: created + 86400000,
      model: "qa-text", images: false, recipient: "旧版会话" }
    db.prepare(`INSERT INTO attachment_qa(id,domain,thread,expires,size,info,seal,manifest,published)
      VALUES(?,?,?,?,?,?,?,?,1)`).run(id, domain, thread, info.expires, data.length,
      JSON.stringify(info), JSON.stringify({ route: "legacy", projection: "test", version: "v1" }),
      JSON.stringify([{ name: "legacy.txt", size: data.length, sha: createHash("sha256").update(data).digest("hex") }]))
    db.prepare("INSERT INTO attachment_qa_chunks VALUES(?,0,0,?)").run(id, data)
    const insert = db.prepare("INSERT INTO attachment_qa_turns VALUES(?,?,?)")
    insert.run(id, 1, JSON.stringify({ question: "LEGACY_QUESTION", answer: "LEGACY_ANSWER",
      status: "answered", evidence: ["LEGACY_EVIDENCE"] }))
    insert.run(id, 2, JSON.stringify({ question: "LEGACY_PENDING", status: "unknown", evidence: [] }))
    return () => {
      const check = new DatabaseSync(path, { readOnly: true })
      try {
        for (const table of ["attachment_qa", "attachment_qa_chunks", "attachment_qa_turns"])
          assert.equal(check.prepare("SELECT count(*) AS n FROM " + table + " WHERE id=?").get(id).n, 0)
      } finally { check.close() }
    }
  } finally { db.close() }
}

export async function verifyLegacy(page, button, check, capture) {
  const old = page.getByTestId("attachment-qa-record").filter({ hasText: "legacy.txt" })
  await old.click({ timeout: 5000 })
  const turns = page.getByTestId("attachment-qa-turn")
  await turns.nth(1).waitFor({ timeout: 5000 })
  assert.match(await turns.first().innerText(), /LEGACY_QUESTION[\s\S]*LEGACY_ANSWER[\s\S]*LEGACY_EVIDENCE/)
  assert.match(await turns.nth(1).innerText(), /LEGACY_PENDING[\s\S]*结果未知/)
  await capture("legacy")
  await button("删除附件问答").click()
  await button("取消").click()
  assert.equal(await turns.count(), 2)
  await button("删除附件问答").click()
  await button("确认删除附件问答").click()
  await old.waitFor({ state: "detached", timeout: 5000 })
  await page.getByTestId("attachment-qa-record").filter({ hasText: "long.txt" }).waitFor()
  check()
  console.log("LEGACY read answered and interrupted, cancel, delete with chunks and turns, adjacent row preserved")
}

export async function verifyPartial(app, page, group) {
  // The Bot archive has no UI entry. Exercise the same recipient scopes via preload.
  const list = () => page.evaluate(async ({ id, memberIds }) => {
    const scope = { kind: "bot", entry: "bot-group", fairText: true, groupId: id, botId: memberIds[0] }
    const results = await Promise.allSettled(memberIds.map(recipient =>
      window.api.file.attachmentQa.list({ scope, recipient })
    ))
    return results.map(result => result.status === "fulfilled" ? result.value : "failed")
  }, group)
  await app.evaluate(({ ipcMain }) => {
    const handlers = ipcMain._invokeHandlers
    const key = "file-jobs:qa-list"
    const original = handlers.get(key)
    if (!original) throw Error("Missing list handler")
    handlers.set(key, (event, target) => {
      if (!target.recipient) return original(event, target)
      handlers.set(key, original)
      throw Error("Synthetic offline member")
    })
    globalThis.restoreList = () => handlers.set(key, original)
  })
  try {
    assert.deepEqual(await list(), ["failed", []])
  } finally {
    await app.evaluate(() => { globalThis.restoreList(); delete globalThis.restoreList })
  }
  assert.deepEqual(await list(), [[], []])
}
