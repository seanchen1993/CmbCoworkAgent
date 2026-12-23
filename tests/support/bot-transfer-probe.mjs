import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// Only replace the native button response. The production Host still decides
// whether to ask and which source records may become inputs of the target.
export async function withTransferProbe(app, page, run) {
  const handle = await app.browserWindow(page)
  const id = await handle.evaluate(win => win.id)
  await handle.dispose()
  await app.evaluate(({ dialog }, id) => {
    const previous = dialog.showMessageBox
    const p = globalThis.transferProbe = { prompts: [], previous }
    dialog.showMessageBox = async (win, options) => {
      if (options?.title !== "转交原文件") return previous.call(dialog, win, options)
      const { buttons, defaultId, cancelId, detail } = options
      p.prompts.push({ buttons, defaultId, cancelId, detail, owned: win.id === id, actualId: win.id, expectedId: id })
      if (p.release || p.prompts.length !== p.expected) return { response: 0 }
      return new Promise(resolve => {
        const timeout = setTimeout(() => p.release?.(0), 30000)
        p.release = response => {
          clearTimeout(timeout)
          delete p.release
          resolve({ response })
        }
      })
    }
  }, id)
  try {
    await run()
    assert.equal(await app.evaluate(() => globalThis.transferProbe.prompts.length), 2)
  } finally {
    await app.evaluate(({ dialog }) => {
      const p = globalThis.transferProbe
      p.release?.(0)
      dialog.showMessageBox = p.previous
      delete globalThis.transferProbe
    })
  }
}

function snapshot(home, botId) {
  const db = new DatabaseSync(join(home, "bots", "control.sqlite"), { readOnly: true })
  try {
    db.exec("BEGIN")
    const all = sql => db.prepare(sql).all(botId)
    const works = all("SELECT id,title FROM bot_work_items WHERE bot_id=? ORDER BY id")
    const tasks = all("SELECT id,state,message,work_id,origin_json FROM bot_tasks WHERE bot_id=? ORDER BY id")
      .map(t => ({ ...t, origin: JSON.parse(t.origin_json ?? "{}") }))
    const inputs = all("SELECT id,payload FROM bot_input_files WHERE bot_id=? ORDER BY id")
      .map(row => ({ id: row.id, ...JSON.parse(row.payload) })).filter(row => row.workId)
    return { works, tasks, inputs }
  } finally { db.close() }
}

export async function verifyTransfer({ app, home, botId, marker, index, requests, send, idle, name = "A2 visual" }) {
  const read = () => snapshot(home, botId)
  const before = read()
  const start = requests.length
  const delta = () => {
    const current = read()
    return {
      works: current.works.filter(w => !before.works.some(old => old.id === w.id)),
      tasks: current.tasks.filter(t => !!t.work_id && !before.tasks.some(old => old.id === t.id)),
      inputs: current.inputs.filter(f => !before.inputs.some(old => old.id === f.id))
    }
  }
  const unchanged = () => {
    assert.deepEqual(delta(), { works: [], tasks: [], inputs: [] })
    assert.equal(requests.slice(start).some(r =>
      JSON.stringify(r.messages?.filter(m => m.role === "user").at(-1)?.content ?? "")
        .includes("WORK_ONLY_" + marker)), false)
  }
  const prompts = () => app.evaluate(() => globalThis.transferProbe.prompts)
  assert.equal((await prompts()).length, index)
  await app.evaluate((_, n) => { globalThis.transferProbe.expected = n }, index + 1)
  await send()
  for (let i = 0; i < 300 && (await prompts()).length === index; i++)
    await new Promise(resolve => setTimeout(resolve, 100))
  const prompt = (await prompts())[index]
  assert.ok(prompt?.owned, marker + " missing owned prompt " + JSON.stringify(prompt))
  assert.deepEqual(prompt.buttons, ["不转交", "允许本次转交"])
  assert.equal(prompt.defaultId, 0)
  assert.equal(prompt.cancelId, 0)
  assert.match(prompt.detail, /消息中第 1 个附件/)
  for (const text of [name, "sample.txt", "Edit " + marker]) assert.ok(prompt.detail.includes(text))
  assert.doesNotMatch(prompt.detail, /other.txt|quota-text|explicit-original|bot-deliveries/)
  const sources = read().tasks.filter(t => !t.work_id && t.origin.kind === "user" && t.message.includes(marker) &&
    !before.tasks.some(old => old.id === t.id))
  assert.equal(sources.length, 1)
  assert.equal(sources[0].origin.inputFileIds.length, 2)
  const upstream = requests.slice(start).map(r =>
    JSON.stringify(r.messages?.filter(m => m.role === "user").at(-1)?.content ?? "")).join("")
  for (const text of ["SELECTED_" + marker, "CONTROL_" + marker]) assert.ok(upstream.includes(text))
  unchanged()
  await new Promise(resolve => setTimeout(resolve, 350))
  unchanged()
  await app.evaluate((_, response) => globalThis.transferProbe.release(response), index)
  await idle(marker)
  assert.equal(read().tasks.find(t => t.id === sources[0].id)?.state, "completed")
  assert.equal((await prompts()).length, index + 1)
  if (!index) unchanged()
  else {
    const { works, tasks, inputs } = delta()
    assert.equal(works.length, 1)
    assert.equal(works[0].title, "Edit " + marker)
    const target = tasks.filter(t => t.origin.sourceTaskId === sources[0].id)
    assert.equal(target.length, 1)
    assert.equal(target[0].work_id, works[0].id)
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].workId, works[0].id)
    assert.deepEqual(target[0].origin.inputFileIds, [inputs[0].id])
    assert.ok(!sources[0].origin.inputFileIds.includes(inputs[0].id))
    assert.doesNotMatch(target[0].message, /CONTROL_|other\.txt/)
    assert.deepEqual(await readFile(inputs[0].filePath), Buffer.from("SELECTED_" + marker))
  }
  console.log(marker, "verified pending, owner, source, target, input isolation", delta().works.length)
}
