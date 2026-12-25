// CMB_E2E_OUT points at an isolated build. --live sends only a synthetic
// question and two verified synthetic counts to DeepSeek.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import AdmZip from "adm-zip"
import XLSX from "xlsx"
import { visualDocx } from "./document-attachment-fixtures.mjs"
import { pickFile, reply, withFormatSession, loopbackTls, approveGroupPrograms } from "./format-session.mjs"

const live = process.argv.includes("--live")
const key = live && process.env.READER_KEY
delete process.env.READER_KEY
assert.ok(process.env.CMB_E2E_OUT && (!live || key))
const routes = ["ordinary", "project", "feature", "private", "group"]
const selected = process.argv.slice(2).filter(v => v !== "--live")
const word = "manual.docx"
const sheet = "audit.xlsx"
const question = "查阅两份附件，分别检索 Word 和 Excel 中的 CODE，读取其后的整数，相加。仅回答总和。"
async function ask(messages) {
  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(60000),
    body: JSON.stringify({
      model: "deepseek-v4-flash", messages, thinking: { type: "disabled" },
      temperature: 0, max_tokens: 512
    })
  })
  assert.ok(res.ok, "HTTP " + res.status)
  return (await res.json()).choices[0].message
}

async function run(route, folder) {
  const tls = await loopbackTls(folder)
  const room = route === "group"
  let turn, failure
  const onError = e => { failure ??= e }
  async function respond(body, response) {
    const state = turn?.states.get(body.model)
    const at = body.messages.findLastIndex(m =>
      m.role === "user" && turn && JSON.stringify(m.content).includes(turn.tag))
    const tool = body.tools?.find(t => t.function?.name === "run_file_program")
    if (!state || state.done || failure || at < 0 || !tool)
      return reply(body, response, room ? "(pass)" : "Fixture ready")
    assert.doesNotMatch(JSON.stringify(body.tools), /read_attachment_text/)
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
        { name:"run_file_program",args:{positions:[2],title:"统计图片",source:"import zipfile\nprint(sum(x.startswith('word/media/') for x in zipfile.ZipFile(inputs['r1']).namelist()))"} }])
      if (visual) {
        const url = message.content.find(block => block.type === "image_url").image_url.url
        const [r, g, b] = (await sharp(Buffer.from(url.split(",")[1], "base64")).stats()).channels
        assert.ok(b.mean > 220 && g.mean < 20 && r.mean < 20)
      } else assert.match(records[0].content, /本轮程序报告.*5/)
    }
    if (index === 3) {
      state.positions ??= new Set()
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
      assert.equal(state.positions.size, 2)
      assert.match(JSON.stringify(records), /CODE 317/)
      assert.match(JSON.stringify(records), /CODE 528/)
      if (live) assert.match((await ask([{role:"user",content:question+"\nCODE 317\nCODE 528"}])).content.trim(), /^845[。.]?$/)
    }
    state.done = true
    return room
      ? send([{ name: "bot_send_message", args: { content: state.marker } }])
      : reply(body, response, state.marker)
  }
  await withFormatSession({ route, respond, onError, tls }, async ({ app, chat, page, editor, models }) => {
    if (room) await approveGroupPrograms(app)
    await page.evaluate(async () => {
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
        assert.ok(Date.now() - start < 150000, "turn timeout " + index)
        if (await confirm.isVisible()) await confirm.click()
        const approve = page.getByRole("button",{name:"执行脚本",exact:true}).first()
        if (await approve.isVisible()) await approve.click()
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
    assert.ok(!live || route === "private" || route === "group", "--live tests Bot answers only")
    await run(route, folder)
  }
} finally {
  await rm(folder, { recursive: true, force: true })
}
