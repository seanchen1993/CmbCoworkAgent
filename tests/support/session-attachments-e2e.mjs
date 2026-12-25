// CMB_E2E_OUT points at an isolated build. --live sends only a synthetic
// question, bounded synthetic evidence and static tool schema to DeepSeek.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import AdmZip from "adm-zip"
import XLSX from "xlsx"
import { visualDocx } from "./document-attachment-fixtures.mjs"
import { pickFile, reply, withFormatSession, loopbackTls } from "./format-session.mjs"

const live = process.argv.includes("--live")
const key = live && process.env.READER_KEY
delete process.env.READER_KEY
assert.ok(process.env.CMB_E2E_OUT && (!live || key))
const routes = ["ordinary", "project", "feature", "private", "group"]
const selected = process.argv.slice(2).filter(v => v !== "--live")
const name = "read_attachment_text"
const word = "manual.docx"
const sheet = "audit.xlsx"
const question = "查阅两份附件，分别检索 Word 和 Excel 中的 CODE，读取其后的整数，相加。仅回答总和。"
async function ask(messages, tool) {
  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(60000),
    body: JSON.stringify({
      model: "deepseek-v4-flash", messages, thinking: { type: "disabled" },
      temperature: 0, max_tokens: 512, ...(tool ? { tools: [tool] } : {})
    })
  })
  assert.ok(res.ok, "HTTP " + res.status)
  return (await res.json()).choices[0].message
}

async function run(route, folder) {
  const desktop = route !== "group" && route !== "private"
  const tls = desktop ? await loopbackTls(folder) : undefined
  const room = route === "group"
  let turn, failure
  const onError = e => { failure ??= e }
  async function respond(body, response) {
    const state = turn?.states.get(body.model)
    const at = body.messages.findLastIndex(m =>
      m.role === "user" && turn && JSON.stringify(m.content).includes(turn.tag))
    const tool = body.tools?.find(t => t.function?.name === (desktop ? "run_file_program" : name))
    if (!state || state.done || failure || at < 0 || !tool)
      return reply(body, response, room ? "(pass)" : "Fixture ready")
    if (desktop) assert.doesNotMatch(JSON.stringify(body.tools), /read_attachment_text/)
    const message = body.messages[at]
    const content = typeof message.content === "string" ? message.content :
      message.content.filter(p => p.type === "text").map(p => p.text).join("\n")
    const records = body.messages.slice(at + 1).filter(m => m.role === "tool")
    const index = turn.index
    const guide = label => content.includes("# " + label + " 附件核对")
    assert.equal(guide("Word"), index === 0 || (index >= 2 && records.length > 0 &&
      (index === 2 || state.positions?.has(2))), "word skill")
    assert.equal(guide("Excel 和 CSV"), index === 1 ||
      (index === 3 && records.length > 0 && state.positions?.has(1) === true), "sheet skill")
    assert.ok(content.includes('"position":' + (index === 0 ? 1 : 2) + ',"name":"' + word + '"') ||
      new RegExp('"position":' + (index === 0 ? 1 : 2) + ',[^}]*"name":"manual.docx"').test(content), "word directory")
    if (index > 0) assert.ok(/"position":1,[^}]*"name":"audit.xlsx"/.test(content), "sheet directory")
    const send = calls => reply(body, response, null, calls)
    if (index === 2) {
      const visual = body.model === "image-history"
      if (!records.length) return send([visual ?
        { name: "view_attachment_image", args: { position: 2, figureId: 5 } } :
        { name, args: { position: 2, op: "structure" } }])
      if (visual) {
        const url = message.content.find(block => block.type === "image_url").image_url.url
        const [r, g, b] = (await sharp(Buffer.from(url.split(",")[1], "base64")).stats()).channels
        assert.ok(b.mean > 220 && g.mean < 20 && r.mean < 20)
      } else assert.match(JSON.stringify(records), /figureId.{1,5}5/)
    }
    if (index === 3) {
      state.positions ??= new Set()
      if (desktop) {
        if (!records.length) {
          state.positions = new Set([2, 1])
          return send([{ name:"run_file_program", args:{
            title:"读取两份已上传原件", positions:[2, 1],
            source:`import zipfile, re, openpyxl
with zipfile.ZipFile(inputs['r1']) as z:
    print(re.search(r'CODE [0-9]+', z.read('word/document.xml').decode()).group())
print(openpyxl.load_workbook(inputs['r2'], read_only=True).active['A2'].value)`
          }}])
        }
      } else if (live) {
        state.messages ??= [{ role: "user", content: question + "\n1 audit.xlsx\n2 manual.docx" }]
        for (const record of records.slice(state.count ?? 0)) {
          const code = /CODE\s+(317|528)/.exec(JSON.stringify(record.content))
          console.log("verified evidence",code?.[0] ?? "none")
          state.messages.push({ role: "tool", tool_call_id: record.tool_call_id,
            content: code ? code[0] : "未找到。可以用 search 检索 CODE。" })
        }
        state.count = records.length
        const answer = await ask(state.messages, tool)
        if (answer.tool_calls?.length) {
          assert.ok(records.length < 8)
          state.messages.push({ role: "assistant", content: null, tool_calls: answer.tool_calls })
          return send(answer.tool_calls.map(call => {
            assert.equal(call.function.name, name)
            const args = JSON.parse(call.function.arguments)
            assert.ok([1, 2].includes(args.position))
            console.log("call",args.op,args.position)
            state.positions.add(args.position)
            return { name, args, id: call.id }
          }))
        }
        assert.ok(/^845[。.]?$/.test(answer.content.trim()), "wrong answer")
      } else if (!records.length) {
        return send([2, 1].map(position => {
          state.positions.add(position)
          return { name, args: { position, op: "search", query: "CODE" } }
        }))
      }
      assert.equal(state.positions.size, 2)
      assert.match(JSON.stringify(records), /CODE 317/)
      assert.match(JSON.stringify(records), /CODE 528/)
    }
    state.done = true
    return room
      ? send([{ name: "bot_send_message", args: { content: state.marker } }])
      : reply(body, response, state.marker)
  }
  await withFormatSession({ route, respond, onError, tls }, async ({ app, chat, page, editor, models }) => {
    if (desktop) await page.evaluate(async () => {
      await window.api.sandbox.setMode("none")
      await window.api.sandbox.setYoloMode(true)
    })
    for (const [index, prompt] of ["记录文档", "记录表格", "查看之前 Word 第五张配图", question, "你好"].entries()) {
      const start = Date.now()
      if (index < 2) {
        const filename = index === 0 ? word : sheet
        await pickFile(app, chat, room, join(folder, filename))
        await chat.getByRole("button", { name: "移除附件 " + filename, exact: true }).waitFor()
      }
      const tag = randomUUID().replaceAll("-", "")
      const states = new Map(models.map(id => [id, { marker: "RESULT" + tag + id }]))
      turn = { index, tag, states }
      await editor.fill(tag + " " + prompt)
      if (route === "private")
        await chat.locator('button[type="submit"][aria-label="发送消息"]:enabled').waitFor()
      await editor.press("Enter")
      const confirm = page.getByRole("button", { name: "确认发送", exact: true }).first()
      while (![...states.values()].every(s => s.done)) {
        if (failure) throw failure
        assert.ok(Date.now() - start < (live || desktop ? 150000 : 35000), "turn timeout " + index)
        if (await confirm.isVisible()) await confirm.click()
        await page.waitForTimeout(100)
      }
      for (const state of states.values()) await page.getByText(state.marker, { exact: false }).last().waitFor()
      console.log(route, index, models.length, Date.now() - start, "ms", index === 3 && live ? "DeepSeek" : "loopback")
    }
  })
}

const folder = await mkdtemp(join(tmpdir(), "session-attachments-"))
try {
  const images = await Promise.all(["red", "yellow", "red", "green", "blue"].map(background =>
    sharp({ create: { width: 64, height: 64, channels: 3, background } }).png().toBuffer()))
  const zip = new AdmZip(visualDocx(images))
  const doc = "word/document.xml"
  zip.updateFile(doc, Buffer.from(zip.readAsText(doc).replace("Row 5", "CODE 317")))
  await writeFile(join(folder, word), zip.toBuffer())
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Item"], ["CODE 528"]]), "Summary")
  XLSX.writeFile(book, join(folder, sheet))
  for (const route of selected.length ? selected : live ? ["private", "group"] : routes) {
    assert.ok(routes.includes(route))
    assert.ok(!live || route === "private" || route === "group", "--live tests the Bot text reader only")
    await run(route, folder)
  }
} finally {
  await rm(folder, { recursive: true, force: true })
}
