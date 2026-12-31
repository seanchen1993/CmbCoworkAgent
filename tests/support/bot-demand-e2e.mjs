import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { isAbsolute, join, relative } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { openBotChats } from "./open-bot-chats.cjs"
import { dispatchFiles } from "./file-jobs-e2e.mjs"
import { verifyBlueFigure, verifySingleBlueRequest, verifyWordSelection } from "./desktop-qa-e2e.mjs"
import { verifyLongReview } from "./document-review-e2e.mjs"

const visual = "image-history"
const tools = "qa-text"
const direct = "plain"
const models = [visual, tools, direct]

export async function verifyBotDemand(context, { small, big }, observeParses, measurePicker) {
  const { app, page, requests } = context
  const speed = process.argv.includes("--bot-speed")
  const parses = await observeParses(app)
  const open = async name => page.getByRole("button", { name, exact: true })
    .filter({ visible: true }).first().click()
  await page.setViewportSize({ width: 1280, height: 780 })
  const [a] = await page.evaluate(async models => {
    const bots = []
    for (const model of models) {
      bots.push(await window.api.bots.create({
        name: "Probe " + model, modelRef: "custom:" + model, instructions: "Review file",
        color: "#336699", memoryMode: "disabled"
      }))
    }
    await window.api.bots.saveGroup({ name: "Probe Room", memberIds: bots.map(bot => bot.id) })
    await window.api.bots.saveGroup({ name: "Tool Room", memberIds: bots.slice(0, 2).map(bot => bot.id) })
    return bots
  }, models)
  await page.reload({ waitUntil: "domcontentloaded" })
  await openBotChats(page)
  let stage = "open"
  const has = (request, name) => request.tools?.some(t => t.function?.name === name) ?? false
  const button = (root, name) => root.getByRole("button", { name, exact: true })
  const wait = async (name, root = page) =>
    root.getByText(name, { exact: true }).last().waitFor({ timeout: 25000 })
  async function add(root, target, files) {
    const before = (await parses()).length
    const start = performance.now()
    await dispatchFiles(page, target, files)
    for (const [name] of files) {
      await button(root, "移除附件 " + name).waitFor({ timeout: 10000 })
      await button(root.locator("[data-draft-attachment]"), "预览文档 " + name).waitFor({ timeout: 12000 })
    }
    console.log("R3 import", stage, files.length, Math.round(performance.now() - start))
    assert.deepEqual((await parses()).slice(before).filter(n => files.some(([name]) => name === n)), [])
  }
  async function removeDraft(root, editor, room) {
    const name = room ? "drop-group.docx" : "drop-private.docx"
    await add(root, editor, [[name, Array.from(small)]])
    const db = new DatabaseSync(join(context.home, "bots", "control.sqlite"), { readOnly: true })
    try {
      const read = db.prepare(room
        ? "SELECT json_extract(payload,'$.file.filePath') AS path FROM bot_group_image_inputs"
        : "SELECT json_extract(payload,'$.filePath') AS path FROM bot_input_files")
      const rows = read.all()
      assert.equal(rows.length, 1)
      const path = rows[0].path
      const local = relative(context.home, path)
      assert.ok(!isAbsolute(local) && !local.startsWith("..") && existsSync(path))
      await button(root, "移除附件 " + name).click()
      for (let i = 0; i < 100 && (read.all().length || existsSync(path)); i++)
        await page.waitForTimeout(100)
      console.log("R3 removed", stage, "remaining", read.all().length, "file", existsSync(path))
      assert.equal(read.all().length, 0)
      assert.equal(existsSync(path), false)
    } finally {
      db.close()
    }
  }
  async function send(editor, tag, recipients = [visual], question = tag) {
    stage = tag
    const offset = requests.length
    await editor.fill(question)
    if (!tag.startsWith("D6_ROOM")) {
      await page.locator('[data-chat-surface="bot"] button[type="submit"][aria-label="发送消息"]:enabled')
        .filter({ visible: true }).first().waitFor()
    }
    await editor.press("Enter")
    if (tag === "D6_ROOMBATCH") {
      await page.getByText(/doc9\.txt.*上限/).first().waitFor({ state: "hidden", timeout: 1000 })
    }
    if (tag === "D6_ROOM") {
      const dialog = page.getByRole("dialog")
      await button(dialog, "返回修改").click({ timeout: 6000 })
      await button(page.locator(".bot-group-composer"), "移除附件 mixed.docx").waitFor({ timeout: 2500 })
      assert.equal(requests.slice(offset).some(r => JSON.stringify(r.messages).includes(tag)), false)
      await editor.press("Enter")
      await button(dialog, "确认发送").waitFor({ timeout: 5000 })
      const summary = await dialog.innerText()
      for (const [model, scope] of [[visual, "按需读取正文和图片"], [tools, "按需读取正文"], [direct, "不含文档内图"]]) {
        const part = summary.split("Probe " + model)[1]?.split("Probe ")[0]
        assert.ok(part && part.trim().split("\n").some(line => line.endsWith(scope)), summary)
      }
      await button(dialog, "确认发送").click()
    }
    const start = performance.now()
    const room = tag.startsWith("D6_ROOM")
    for (const model of recipients)
      await wait("ACCEPTED_" + tag + (room ? "_" + model : ""))
    const calls = requests.slice(offset).filter(body => JSON.stringify(body.messages).includes(tag))
    console.log("R3 reply", tag, Math.round(performance.now() - start),
      calls.map(c => [c.model, has(c, "read_attachment_text"), has(c, "view_attachment_image"),
        JSON.stringify(c.messages).length]))
    assert.deepEqual([...new Set(calls.map(c => c.model))].sort(), [...recipients].sort())
    return calls
  }
  function verifyDirectory(request) {
    const first = JSON.stringify(request.messages)
    assert.match(first, /mixed\.docx/)
    assert.doesNotMatch(first, /Row [1-4]|data:image|word\/media|\.bot-deliveries|p0\.png/i)
    assert.equal(has(request, "read_attachment_text"), false)
    assert.equal(has(request, "view_attachment_image"), request.model === visual)
  }
  async function sent(root) {
    const documents = () => requests.filter(c => /附件目录|Row 1/.test(JSON.stringify(c.messages)))
    if (stage.startsWith("D6_ROOM")) {
      // The Bots receive each other's public replies after the initial delivery.
      await page.waitForTimeout(2000)
      for (const req of requests.filter(r => r.model !== direct && JSON.stringify(r.messages).includes("ACCEPTED_D6_ROOM"))) {
        assert.doesNotMatch(JSON.stringify(req.messages), /Row [1-4]|data:image/)
      }
    }
    const before = documents().length
    await root.getByRole("button", { name: /预览文档 mixed\.docx/ }).last().click({ timeout: 8000 })
    const panel = page.locator("[data-sent-document]")
    const figure = panel.locator('[data-draft-figure][aria-label="第 4 张图片"]')
    await figure.scrollIntoViewIfNeeded({ timeout: 10000 })
    await figure.locator("img").waitFor({ timeout: 8000 })
    await verifyBlueFigure(figure.locator("img"))
    await figure.getByRole("button", { name: "预览图片 mixed.docx · 第 4 张" }).press("Escape")
    await panel.waitFor({ state: "hidden" })
    assert.equal(documents().length, before)
  }
  try {
    if (process.argv.includes("--new-only")) {
      stage = "new chat"
      await open("Probe " + direct)
      await wait("Image history fixture completed.")
      await page.keyboard.press("Control+Shift+N")
      const draft = page.locator(".bot-new-chat")
      const picker = draft.getByRole("combobox", { name: "选择聊天收件人" })
      await picker.fill("Probe " + visual)
      await page.getByRole("option", { name: "Probe " + visual, exact: true }).click()
      await picker.fill("First reader")
      await page.getByRole("option", { name: "将“First reader”添加为新 Bot" }).click()
      await button(draft, "移除 Probe " + visual).click()
      const editor = draft.getByRole("textbox", { name: "新聊天草稿" })
      await editor.fill("D6_STRUCTURE")
      const before = (await parses()).length
      const original = join(context.workspacePath, "mixed.docx")
      await writeFile(original, small)
      await draft.locator('input[type="file"]').setInputFiles(original)
      await draft.getByText("mixed.docx", { exact: true }).first().waitFor({ timeout: 5000 })
      assert.doesNotMatch(await draft.innerText(), /先选段|调整发送范围|选图|表格选区/)
      const offset = requests.length
      assert.equal((await parses()).length, before)
      await button(draft, "发送新聊天消息").click({ timeout: 5000 })
      const profile = page.getByRole("dialog")
      await button(profile, "更多设置").click({ timeout: 6000 })
      await profile.getByRole("combobox", { name: "模型" }).click()
      await page.getByRole("option", { name: "Image history", exact: true }).click({ timeout: 6000 })
      await button(profile, "创建").click()
      await wait("ACCEPTED_D6_STRUCTURE")
      verifyDirectory((requests.slice(offset).filter(body => JSON.stringify(body.messages).includes("D6_STRUCTURE")))[0])
      await sent(page.locator('[data-chat-surface="bot"]'))
      console.log("R3 new chat directory and sent image verified")
      return
    }
    if (!process.argv.includes("--group-only")) {
      await open("Probe " + visual)
      const chat = page.locator('[data-chat-surface="bot"][data-chat-thread-id="' + a.threadId + '"]')
      const box = chat.locator('[role="textbox"][contenteditable="true"]')
      await box.waitFor()
      await wait("Image history fixture completed.", chat)
      stage = "private"
      if (process.argv.includes("--bot-context")) {
        const ask = async (tag, question) => {
          const [call] = await send(box, tag, [visual], question + " " + tag)
          assert.equal(has(call, "read_attachment_text"), false)
          assert.equal(has(call, "run_file_program"), false)
          return JSON.stringify(call.messages)
        }
        await ask("D6_ABSENT", "附件里有哪些内容？")
        await add(chat, box, [["brief.txt", Array.from(Buffer.from("BRIEF_CONTENT_SENT"))]])
        assert.match(await ask("D6_BRIEF", "记录这段文字"), /BRIEF_CONTENT_SENT/)
        assert.match(await ask("D6_CONTEXT", "刚才上传的附件里有哪些数据？"), /BRIEF_CONTENT_SENT/)
        return
      }
      if (process.argv.includes("--bot-transfer")) {
        const { verifyTransfer, withTransferProbe } = await import("./bot-transfer-probe.mjs")
        const idle = async marker => {
          for (let run = 0; run < 200; run++) {
            const done = await page.evaluate(async ({ id, marker }) => {
              const tasks = (await window.api.bots.snapshot()).tasks.filter(t => t.botId === id && !t.workId)
              return tasks.some(t => t.message.includes(marker) && t.state === "completed") &&
                !tasks.some(t => ["running", "queued", "waiting_user"].includes(t.state))
            }, { id: a.id, marker })
            if (done) return
            await page.waitForTimeout(200)
          }
          throw new Error("Transfer did not finish")
        }
        return await withTransferProbe(app, page, async () => {
          for (const [index, marker] of ["TRANSFER_DENY", "TRANSFER_ALLOW"].entries()) {
            await add(chat, box, [["sample.txt", "SELECTED_" + marker], ["other.txt", "CONTROL_" + marker]])
            await box.fill("Create a task to edit the first original " + marker)
            await verifyTransfer({
              app, home: context.home, botId: a.id, name: "Probe " + visual, marker, index, requests,
              send: () => box.press("Enter"), idle
            })
          }
        })
      }
      if (process.argv.includes("--remove-only")) await removeDraft(chat, box, false)
      else if (speed) {
        await measurePicker(context, "private", chat, box, big, parses)
      } else if (process.argv.includes("--pick-only")) {
        await verifyWordSelection({ ...context, selectionTarget: { chat, editor: box }, bot: true }, small,
          (editor, root, name, buf) => add(root, editor, [[name, Array.from(buf)]]), send, () => {})
        return
      } else {
      await add(chat, box, [["mixed.docx", Array.from(small)]])
      verifyDirectory((await send(box, "D6_STRUCTURE"))[0])
      await sent(chat)
      const fourth = await send(box, "D6_FOURTH")
      console.log("R3 private fourth", await verifySingleBlueRequest(fourth[1]))
      if (process.argv.includes("--private-only")) return
      if (!process.argv.includes("--skip-long")) await verifyLongReview(page, chat, box, "PRIVATE")
      }
    }
    stage = "room"
    await open("Probe Room")
    const group = page.locator(".bot-group-composer")
    const input = group.getByRole("textbox")
    await input.waitFor()
    if (process.argv.includes("--remove-only")) return await removeDraft(group, group, true)
    if (speed) return await measurePicker(context, "group", group, input, big, parses)
    await add(group, group, [["mixed.docx", Array.from(small)]])
    const draft = page.locator("[data-attachment-preview]")
    const countBeforePreview = requests.length
    const parsesBeforePreview = await parses()
    await button(group, "预览文档 mixed.docx").click()
    await draft.getByRole("document", { name: "mixed.docx" }).waitFor()
    assert.match(await draft.innerText(), /Row 1[\s\S]*Row 4/)
    assert.doesNotMatch(await draft.innerText(), /调整发送范围|核对末尾|选图|选段|表格选区|只发|恢复自动/)
    await draft.press("Escape")
    await draft.waitFor({ state: "hidden" })
    assert.equal(requests.length, countBeforePreview)
    assert.deepEqual(await parses(), parsesBeforePreview)
    const recipients = await send(input, "D6_ROOM", models)
    for (const recipient of models) {
      const calls = recipients.filter(c => c.model === recipient)
      if (recipient === direct) {
        assert.equal(has(calls[0], "read_attachment_text"), false)
        const message = JSON.stringify(calls[0].messages)
        for (let i = 1; i <= 4; i++) assert.ok(message.includes("Row " + i))
        assert.doesNotMatch(message, /data:image|\.bot-deliveries/)
      } else verifyDirectory((calls)[0])
    }
    await sent(page.locator(".bot-group-message").filter({ hasText: "D6_ROOM" }).first())
    await open("Tool Room")
    await input.waitFor()
    stage = "batch"
    const files = Array.from({ length: 9 }, (_, index) =>
      ["doc" + (index + 1) + ".txt", "x".repeat(18000) + "\nMARKER_" + (index + 1)])
    await add(group, group, files)
    const offset = requests.length
    await input.fill("D6_NINE")
    await input.press("Enter")
    await page.getByText(/8 份|8 个|拆批|第 9 份/).first().waitFor({ timeout: 10000 })
    assert.equal(requests.slice(offset).some(r => JSON.stringify(r.messages).includes("D6_NINE")), false)
    await button(group, "移除附件 doc9.txt").click()
    await add(group, group, [["tiny.txt", "NINTH_DIRECT"]])
    const batch = await send(input, "D6_ROOMBATCH", [visual, tools])
    for (const model of [visual, tools]) {
      const [first] = batch.filter(c => c.model === model)
      assert.match(JSON.stringify(first.messages), /NINTH_DIRECT/)
      assert.doesNotMatch(JSON.stringify(first.messages), /MARKER_|doc9\.txt/)
      assert.match(JSON.stringify(first.messages), /doc8\.txt/)
      assert.ok(!has(first,"read_attachment_text"))
    }
    if (!process.argv.includes("--skip-long")) await verifyLongReview(page, group, input, "GROUP")
  } catch (error) {
    console.log("Bot stage", stage, await page.locator("body").innerText().then(t => t.slice(-950)))
    console.log("Recent calls", requests.slice(-10).map(c => [c.model, has(c, "read_attachment_text"),
      has(c, "view_attachment_image"), JSON.stringify(c.messages.at(-1)).slice(-100)]))
    throw error
  } finally {
    await app.evaluate(() => globalThis.restoreParser?.())
  }
}
