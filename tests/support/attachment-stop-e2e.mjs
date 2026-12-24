// CMB_E2E_OUT=<isolated build> node tests/support/attachment-stop-e2e.mjs [ordinary|project|feature]
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import XLSX from "xlsx"
import { withFormatSession, pickFile, reply } from "./format-session.mjs"

const route = process.argv[2] ?? "ordinary"
assert.ok(["ordinary", "project", "feature"].includes(route))
const folder = await mkdtemp(join(tmpdir(), "stop-xlsx-"))
let requests = 0
let closed = false
let nextCalls = 0
let expandReply = false
const tag = "STREAM_STOP_FIXTURE"
const errors = []
const row = JSON.stringify({ id: "synthetic", url: "https://example.invalid/" + "abc".repeat(52) })
async function respond(body, response) {
  const raw = JSON.stringify(body.messages)
  if (raw.includes("NEXT_PROMPT")) {
    nextCalls++
    return reply(body, response, "FOLLOWUP_OK")
  }
  if (!raw.includes(tag)) return reply(body, response, "Fixture ready")
  requests++
  assert.ok(body.stream && raw.includes("# Excel 和 CSV 附件核对"))
  // Deliberately reproduce historical repeated reads, independent of model choice.
  if (requests <= 7) {
    const table = { columns: ["A", "B"], startRow: 20 * requests - 19, endRow: 20 * requests }
    return reply(body, response, null, [
      { name: "read_attachment_text", args: { position: 1, op: "table", table } }
    ])
  }
  response.writeHead(200, { "Content-Type": "text/event-stream" })
  response.on("close", () => { closed = true })
  for (let i = 0; i < 1500 && !response.destroyed; i++) {
    if (i === 1) {
      for (let j = 0; !expandReply && j < 240 && !response.destroyed; j++) await delay(50)
    }
    const delta = i === 0
      ? { role: "assistant", content: "BEGIN_JSON\n\n" }
      : { content: i === 1 ? "```json\n[\n" + (row + ",\n").repeat(400) : row + ",\n" }
    const data = {
      id: "long-stream",
      model: body.model,
      object: "chat.completion.chunk",
      created: 1,
      choices: [{ index: 0, delta, finish_reason: null }]
    }
    response.write("data: " + JSON.stringify(data) + "\n\n")
    await delay(12)
  }
  if (!response.destroyed) response.end("data: [DONE]\n\n")
}
try {
  const file = join(folder, "data.xlsx")
  const book = XLSX.utils.book_new()
  const rows = Array.from({ length: 143 }, (_, i) => ["point-" + i, "field-" + i])
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Data")
  await writeFile(file, XLSX.write(book, { type: "buffer", bookType: "xlsx" }))
  await withFormatSession({ route, respond, onError: e => errors.push(e) }, async ({
    app, page, chat, editor
  }) => {
    page.on("pageerror", error => errors.push(error))
    await pickFile(app, chat, false, file)
    await chat.getByRole("button", { name: "移除附件 data.xlsx", exact: true }).waitFor()
    await editor.fill(tag + " 读取 Excel 并生成 JSON")
    await editor.press("Enter")
    for (let i = 0; i < 200 && requests < 8 && !errors.length; i++) {
      const confirm = page.getByRole("button", { name: "确认发送", exact: true }).first()
      if (await confirm.isVisible()) await confirm.click()
      await delay(100)
    }
    assert.deepEqual(errors, [])
    assert.equal(requests, 8)
    await chat.getByText("BEGIN_JSON", { exact: false }).first().waitFor()
    const group = chat.locator("[data-compact-group] [data-summary-group-trigger]").first()
    await group.waitFor()
    assert.match(await group.getAttribute("aria-label"), /附件 7 次/)
    expandReply = true
    await chat.locator(".streaming-markdown-code-block").nth(1).waitFor()
    const stop = chat.getByRole("button", { name: "停止生成", exact: true }).first()
    const start = Date.now()
    await stop.click()
    await stop.waitFor({ state: "hidden", timeout: 3000 })
    const stopMs = Date.now() - start
    assert.ok(stopMs < 3000)
    for (let i = 0; i < 100 && !closed; i++) await delay(20)
    assert.ok(closed, "upstream still running")
    assert.equal(await chat.locator('.streaming-markdown a[href*="example.invalid"]').count(), 0)
    assert.ok((await chat.locator(".streaming-markdown-code-block").count()) >= 2)
    await editor.fill("NEXT_PROMPT")
    await editor.press("Enter")
    await chat.getByText("FOLLOWUP_OK", { exact: false }).first().waitFor()
    assert.equal(nextCalls, 1)
    assert.deepEqual(errors, [])
    console.log({ route, requests, stopMs, closed, nextCalls })
  })
} finally {
  await rm(folder, { recursive: true, force: true })
}
