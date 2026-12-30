import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import sharp from "sharp"
import AdmZip from "adm-zip"
import { openBotChats } from "./open-bot-chats.cjs"
import { visualDocx, visualPdf, visualPptx } from "./document-attachment-fixtures.mjs"

export async function waitForPreflight(root) {
  const status = root.locator('[data-attachment-preflight][aria-busy="false"]')
    .filter({ hasNotText: "正在核对所选范围" }).first()
  await status.waitFor({ state: "attached", timeout: 15000 })
  assert.doesNotMatch(await status.textContent(), /附件详情|自动文档允许|首轮 ·|发送文字和可读附件内容/)
  return status
}

export async function previewDocumentImages(page, chat, filename, count = 1, index = 0) {
  const options = { name: "预览文档 " + filename, exact: true }
  const card = chat.locator("[data-draft-attachment]")
    .filter({ has: page.getByRole("button", options) }).nth(index)
  await card.waitFor()
  assert.equal(await card.getByText(/默认不发.*内嵌图/).count(), 0)
  await card.getByRole("button", options).click()
  const panel = page.locator("[data-attachment-preview]")
  if (/\.pdf$/i.test(filename)) {
    await panel.locator('object[type="application/pdf"][data^="blob:"]').waitFor({ state: "attached" })
  } else {
    const figures = panel.locator("article [data-draft-figure]")
    await figures.nth(count - 1).waitFor({ state: "attached" })
    assert.equal(await figures.count(), count)
    const first = figures.first().locator("img")
    await first.scrollIntoViewIfNeeded()
    assert.ok(await first.evaluate(async img => { await img.decode(); return img.naturalWidth }))
  }
  assert.doesNotMatch(await panel.innerText(), /调整发送范围|开头与末尾|表格选区|查找选段|选图|发送正文和图片/)
  await page.keyboard.press("Escape")
  await panel.waitFor({ state: "hidden" })
}

export async function scrollTextPreviewToEnd(region, firstLine) {
  await region.getByText(firstLine, { exact: true }).first().waitFor({ timeout: 8000 })
  await region.locator("[data-draft-document-body]").evaluate(root => {
    const list = Array.from(root.querySelectorAll("*")).find(node =>
      node.scrollHeight > 100000 && /auto|scroll/.test(getComputedStyle(node).overflowY))
    if (!list) throw new Error("Missing virtual text viewport")
    list.scrollTop = list.scrollHeight
  })
}

function callsFor(requests, question, model) {
  return requests.filter(call => (!model || call.model === model) &&
    JSON.stringify(call.messages?.filter(message => message.role === "user").at(-1)?.content ?? "").includes(question))
}

export async function waitForCall(requests, question, model) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const call = callsFor(requests, question, model)[0]
    if (call) return call.messages.filter(message => message.role === "user").at(-1).content
    await delay(100)
  }
  throw new Error(`No HTTP delivery for ${model}: ${question}`)
}

let fixtureRoot
export function useDiskAttachments(directory) {
  fixtureRoot = directory
}

// Chromium must create a real File backed by the isolated test directory. A synthetic
// new File() has no original path, which is a separate failure case.
export async function diskTransfer(page, files, pastedText) {
  const paths = []
  for (const [name, data] of files) {
    assert.ok(name && name === basename(name) && name !== "." && name !== ".." && !name.includes(":"))
    const path = join(await mkdtemp(join(fixtureRoot, "drop-")), name)
    await writeFile(path, data?.largeExcerpt
      ? data.largeExcerpt.padEnd(30000, "x").concat("D1_LONG_BODY").padEnd(6 * 1024 * 1024, "z")
      : typeof data === "string" ? data : Buffer.from(data))
    paths.push(path)
  }
  const input = await page.evaluateHandle(() => {
    const el = document.createElement("input")
    el.type = "file"
    el.multiple = true
    el.hidden = true
    document.body.append(el)
    return el
  })
  try {
    await input.setInputFiles(paths)
    return await input.evaluateHandle((el, text) => {
      const data = new DataTransfer()
      for (const file of el.files) data.items.add(file)
      if (text !== undefined) {
        data.setData("text/plain", text)
        data.setData("text/html", '<p>HTML copy</p><img src="https://invalid.example/b-remote.png">')
      }
      return data
    }, pastedText)
  } finally {
    await input.evaluate(el => el.remove())
    await input.dispose()
  }
}

export async function dispatchFiles(page, target, files, pastedText, requireFocusedEditor = false) {
  const data = fixtureRoot && !requireFocusedEditor ? await diskTransfer(page, files, pastedText) : await page.evaluateHandle(({ files, pastedText }) => {
    const transfer = new DataTransfer()
    for (const [name, data, type] of files) {
      const bytes = data?.largeExcerpt
        ? data.largeExcerpt.padEnd(30000, "x").concat("D1_LONG_BODY").padEnd(6 * 1024 * 1024, "z")
        : typeof data === "string" ? data : Uint8Array.from(data)
      transfer.items.add(new File([bytes], name, { type }))
    }
    if (pastedText !== undefined) {
      transfer.setData("text/plain", pastedText)
      transfer.setData("text/html", '<p>HTML copy</p><img src="https://invalid.example/b-remote.png">')
    }
    return transfer
  }, { files, pastedText })
  try {
    if (pastedText === undefined) await target.dispatchEvent("drop", { dataTransfer: data })
    else {
      const handled = await target.evaluate((element, { clipboardData, requireFocusedEditor }) => {
        if (requireFocusedEditor && (!element.isContentEditable || element !== document.activeElement))
          throw new Error("The private Bot editor must be focused and editable before paste")
        return !element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }))
      }, { clipboardData: data, requireFocusedEditor })
      if (requireFocusedEditor) assert.equal(handled, true, "The focused Bot editor must consume the file paste")
    }
  } finally { await data.dispose() }
}

async function setNextPickerResult(app, path) {
  await app.evaluate(({ dialog }, selected) => {
    const original = dialog.showOpenDialog
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original
      return { canceled: false, filePaths: [selected] }
    }
  }, path)
}

async function verifyBitmapPaste(app, page, editor, png) {
  // Stub only the OS bitmap source in the preload's world, keeping the user's clipboard intact.
  // The Chromium paste event, trusted-gesture gate, one-shot Blob claim and upload are real.
  const session = await page.context().newCDPSession(page)
  const contexts = []
  session.on("Runtime.executionContextCreated", ({ context }) => contexts.push(context))
  await session.send("Runtime.enable")
  const preload = contexts.find(context => context.name === "Electron Isolated Context")
  assert.ok(preload, "Electron preload world available")
  const inPreload = expression => session.send("Runtime.evaluate", { contextId: preload.id, expression })
  const mask = await inPreload(`
    let bitmapReads = 0
    const bitmapGate = new Promise(resolve => { globalThis.releaseBitmapMetadata = resolve })
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { read: async () => {
      if (++bitmapReads === 1) return []
      await bitmapGate
      return [{ types: ["image/png"], getType: async () => new Blob([Uint8Array.from(${JSON.stringify(Array.from(png))})], { type: "image/png" }) }]
    } } })`)
  assert.ok(!mask.exceptionDetails)
  const paste = async () => {
    await editor.focus()
    await page.evaluate(() => window.addEventListener("paste", event => {
      const transfer = new DataTransfer()
      transfer.setData("image/png", "fixture bitmap without a File")
      Object.defineProperty(event, "clipboardData", { value: transfer })
      window.bTrustedBitmap = event.isTrusted
    }, { capture: true, once: true }))
    // Target this exact renderer even if the test window is running offscreen.
    const win = await app.browserWindow(page)
    try { await win.evaluate(window => window.webContents.paste()) }
    finally { await win.dispose() }
  }
  try {
    assert.equal(await page.evaluate(() => window.api.file.clipboardImage()), null)
    const before = await editor.inputValue()
    await paste()
    await page.getByRole("button", { name: "重新选择 剪贴板图片", exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "发送消息", exact: true }).isDisabled(), true)
    await page.getByRole("button", { name: "移除附件 剪贴板图片", exact: true }).click()
    assert.equal(await editor.inputValue(), before, "removing the empty claim also removes its inline anchor")

    await paste()
    await page.getByRole("button", { name: "取消读取 剪贴板图片", exact: true }).waitFor()
    await editor.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End")
    await page.keyboard.insertText("BITMAP_TAIL_317")
    const state = () => editor.evaluate(el => [el.value, el.selectionStart, el.selectionEnd])
    const editing = await state()
    await inPreload("releaseBitmapMetadata()")
    await page.getByRole("button", { name: "移除附件 粘贴图片.png", exact: true }).waitFor()
    assert.deepEqual(await state(), editing, "late metadata must leave the draft and its current caret alone")
    assert.equal(await page.evaluate(() => window.bTrustedBitmap), true)
    assert.equal(await page.evaluate(() => window.api.file.clipboardImage()), null)
  } finally {
    await inPreload("releaseBitmapMetadata(); delete globalThis.releaseBitmapMetadata; delete navigator.clipboard")
    await session.detach()
  }
}

async function verifyLostHandoffReply({ app, page, workspacePath, png, requests }) {
  const title = "B accepted job source", otherTitle = "B accepted job neighbor"
  const filename = "accepted-before-reload.docx", question = "B recover my committed report"
  const [thread, other] = await page.evaluate(async ({ titles, workspacePath }) => {
    const ids = []
    for (const title of titles) {
      const row = await window.api.threads.create({ title, workspacePath, model: "custom:image-history", agentMode: "normal" })
      await window.api.workspace.set(row.thread_id, workspacePath)
      ids.push(row.thread_id)
    }
    return ids
  }, { titles: [title, otherTitle], workspacePath })
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText(title, { exact: true }).first().click()
  const chat = page.locator(`[data-chat-thread-id="${thread}"]`)
  const editor = chat.locator("textarea.composer-textarea")
  const neighbor = page.locator(`[data-chat-thread-id="${other}"]`)
  await app.evaluate(({ ipcMain }) => {
    const key = "file-jobs:accept"
    const original = ipcMain._invokeHandlers.get(key)
    if (!original) throw new Error("Missing file job accept handler")
    const state = { ticket: null, accepts: 0 }
    const gate = new Promise(resolve => { state.release = resolve })
    state.restore = () => {
      state.release()
      ipcMain.removeHandler(key)
      ipcMain.handle(key, original)
      delete globalThis.bHandoffReply
    }
    globalThis.bHandoffReply = state
    ipcMain.removeHandler(key)
    ipcMain.handle(key, async (event, ticket, ...args) => {
      const result = await original(event, ticket, ...args)
      state.accepts++
      if (state.accepts === 1) {
        state.ticket = ticket
        await gate
      }
      return result
    })
  })
  try {
    await editor.fill(question)
    await dispatchFiles(page, editor, [[filename, Array.from(visualDocx([png], { imageOnly: true }))]])
    let ticket
    for (let i = 0; i < 300 && !ticket; i++) {
      ticket = await app.evaluate(() => globalThis.bHandoffReply.ticket)
      if (!ticket) await delay(100)
    }
    assert.ok(ticket, "the original IPC handler committed before the renderer switched threads")
    const saving = chat.locator('[data-draft-attachment][data-file-job-state="saving"]')
    await saving.getByRole("status").filter({ hasText: "正在保存到草稿" }).waitFor()
    assert.equal(await saving.getByRole("button").count(), 0, "no preview or cancellation during handoff")
    const pendingValue = await editor.inputValue()
    assert.equal(pendingValue, question)
    await editor.selectText()
    await dispatchFiles(page, editor, [["blocked.txt", [65], "text/plain"]], "BLOCKED_REPLACEMENT")
    await page.waitForFunction(() => document.body.innerText.includes("附件正在保存到草稿"))
    assert.equal(await editor.inputValue(), pendingValue)
    assert.equal(await chat.getByText("blocked.txt", { exact: true }).count(), 0)
    const scope = { kind: "thread", threadId: thread, workspacePath }
    assert.deepEqual(await page.evaluate(({ scope, ticket }) => window.api.file.acceptedJobIds(scope, [ticket]),
      { scope, ticket }), [ticket.attachmentId])
    assert.equal(await chat.getByRole("button", { name: "发送消息", exact: true }).isDisabled(), true)
    await page.getByText(otherTitle, { exact: true }).first().click()
    await neighbor.locator("textarea.composer-textarea").waitFor()
    assert.equal(await neighbor.locator("textarea.composer-textarea").inputValue(), "")
    assert.equal(await neighbor.getByText(filename, { exact: true }).count(), 0)
    assert.deepEqual(await page.evaluate(({ scope, ticket }) => window.api.file.acceptedJobIds(scope, [ticket]),
      { scope: { ...scope, threadId: other }, ticket }), [])
    // Destroy the old isolated world while the reply is still held. Recovery must use the receipt.
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByText(title, { exact: true }).first().click()
    await chat.getByRole("button", { name: "移除附件 " + filename, exact: true }).waitFor()
    await previewDocumentImages(page, chat, filename)
    await waitForPreflight(chat)
    assert.equal(await editor.inputValue(), question)
    assert.equal(await chat.getByRole("button", { name: "发送消息", exact: true }).isEnabled(), true)
    assert.equal(await chat.getByRole("button", { name: "重新选择 " + filename, exact: true }).count(), 0)
    assert.equal(callsFor(requests, question).length, 0)
    await app.evaluate(() => globalThis.bHandoffReply.release())
    await editor.press("Enter")
    const parts = await waitForCall(requests, question, "image-history")
    const body = parts.filter(part => part.type === "text").map(part => part.text).join("\n")
    assert.ok(body.includes(question) && body.includes(filename))
    const photos = parts.filter(part => part.type === "image_url")
    assert.equal(photos.length, 1)
    const { data, info } = await sharp(Buffer.from(photos[0].image_url.url.split(",")[1], "base64")).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([info.width, info.height], [12, 6])
    assert.ok(data[2] > 240 && data[0] < 16 && data[1] < 16, "the decoded figure is the uploaded blue swatch")
    await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor()
    assert.equal(callsFor(requests, question, "image-history").length, 1)
    assert.equal(await app.evaluate(() => globalThis.bHandoffReply.accepts), 1)
  } finally { await app.evaluate(() => globalThis.bHandoffReply.restore()) }
  console.log("Lost main-process reply: the original thread recovered its committed report and sent it once after reload")
}

async function verifyPendingDraftReload(page, threadId, title, project = false) {
  const chart = page.locator(`[data-chat-thread-id="${threadId}"]`)
  const editor = chart.locator("textarea.composer-textarea")
  const name = "unfinished-only.txt"
  const question = "待处理附件的问题 " + title
  // Stop before the file's native read so there can be no ready attachment that
  // would independently activate the ordinary draft snapshot.
  await page.evaluate(name => {
    const read = FileReader.prototype.readAsArrayBuffer
    FileReader.prototype.readAsArrayBuffer = function (file) {
      if (file.name !== name) return read.call(this, file)
    }
  }, name)
  await editor.fill("L")
  await dispatchFiles(page, editor, [[name, "must not reach the endpoint"]])
  const pending = chart.locator('[data-draft-attachment][data-file-job-state="reading"]')
  const cancel = pending.getByRole("button", { name: "取消读取 " + name, exact: true })
  await cancel.waitFor()
  const tile = await pending.boundingBox()
  assert.ok(tile && tile.width >= 110 && tile.width <= 130 && tile.height >= 110 && tile.height <= 130,
    "a full-size tile appears before any file bytes are available")
  assert.equal(await pending.getByText(name, { exact: true }).isVisible(), true)
  assert.equal(await pending.getByRole("status").innerText(), "读取或解析中")
  assert.equal(await pending.locator("[data-file-card]").count(), 0)
  assert.equal(await cancel.evaluate(el => el.tabIndex), 0)
  await editor.press("End")
  await page.keyboard.insertText("R" + question)
  const job = () => page.evaluate(id => {
    const key = Object.keys(localStorage).find(key => key.startsWith("attachment-jobs:v1:") && key.includes(JSON.stringify(id)))
    return key && JSON.parse(localStorage.getItem(key))[0]
  }, threadId)
  const original = await job()
  assert.ok(original?.id)
  const move = async toEnd => {
    const clipboard = await editor.evaluateHandle(el => {
      const start = el.value.indexOf("LR")
      if (start < 0) throw Error("Missing text on either side of the internal anchor")
      el.setSelectionRange(start, start + 2)
      const data = new DataTransfer()
      el.dispatchEvent(new ClipboardEvent("cut", { clipboardData: data, bubbles: true, cancelable: true }))
      return data
    })
    try {
      await chart.getByTitle(name, { exact: true }).waitFor({ state: "detached" })
      assert.equal(await editor.inputValue(), question)
      await editor.evaluate((el, { data, toEnd }) => {
        const pos = toEnd ? el.value.length : 0
        el.setSelectionRange(pos, pos)
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
      }, { data: clipboard, toEnd })
    } finally { await clipboard.dispose() }
    await chart.getByRole("button", { name: "重新选择 " + name }).waitFor()
    assert.equal(await editor.inputValue(), toEnd ? question + "LR" : "LR" + question)
    const restored = await job()
    assert.equal(restored.id, original.id)
    assert.equal(restored.attempt, original.attempt)
    assert.equal(restored.state, "failed")
    assert.equal(await chart.getByRole("button", { name: "发送消息", exact: true }).isDisabled(), true)
  }
  await move(true)
  await page.reload({ waitUntil: "domcontentloaded" })
  if (project) await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
  if (project) await page.getByRole("option", { name: "项目模式", exact: true }).click()
  await page.getByText(title, { exact: true }).first().click()
  await chart.getByRole("button", { name: "重新选择 " + name }).waitFor()
  assert.equal(await editor.inputValue(), question + "LR")
  await move(false)
  assert.equal(await chart.getByRole("button", { name: "发送消息", exact: true }).isDisabled(), true)
  await chart.getByRole("button", { name: "移除附件 " + name, exact: true }).click()
  assert.equal(await editor.inputValue(), "LR" + question)
  const leftovers = await page.evaluate(id => Object.keys(localStorage).filter(key =>
    key.includes(JSON.stringify(id)) && /^(attachment-jobs:v1:|cmb-ordinary-image-draft-v1:)/.test(key)), threadId)
  assert.deepEqual(leftovers, [], "discarding the last incomplete file clears both persistent records")
  await editor.fill("")
}

async function verifyOrdinaryJobs({ app, page, workspacePath: profileRoot, png, requests }) {
  // Keep both picker targets separate from the application's own storage.
  const workspacePath = join(profileRoot, "ordinary-draft-A")
  await mkdir(workspacePath, { recursive: true })
  const title = "B file job ordinary"
  const question = "B ordinary ordered files"
  const mention = "b-mention.txt"
  const picker = "b-picker.txt"
  await writeFile(join(workspacePath, mention), "WORKSPACE_SOURCE_314")
  await writeFile(join(workspacePath, picker), "PICKED_SOURCE_315")
  const thread = await page.evaluate(async ({ title, workspacePath }) => {
    const created = await window.api.threads.create({ title, workspacePath, model: "custom:image-history", agentMode: "normal" })
    await window.api.workspace.set(created.thread_id, workspacePath)
    return created.thread_id
  }, { title, workspacePath })
  // A hover popover for the previous workspace can otherwise cover the new sidebar row.
  await page.mouse.move(2, 2)
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText(title, { exact: true }).first().click()
  const chat = page.locator(`[data-chat-thread-id="${thread}"]`)
  const editor = chat.locator("textarea.composer-textarea")
  await verifyPendingDraftReload(page, thread, title)
  const alternative = join(profileRoot, "ordinary-draft-B")
  await mkdir(alternative, { recursive: true })
  const switchFolder = async (from, to) => {
    await chat.getByRole("button", { name: basename(from), exact: true }).first().click()
    await setNextPickerResult(app, to)
    await page.getByRole("button", { name: "更换文件夹", exact: true }).click()
    await chat.getByRole("button", { name: basename(to), exact: true }).first().waitFor({ timeout: 12000 }).catch(async error => {
      console.error("Workspace picker:", await page.evaluate(id => window.api.workspace.get(id), thread),
        (await page.locator("body").innerText()).slice(-950))
      throw error
    })
  }
  for (const [from, to, id] of [[workspacePath, alternative, "A"], [alternative, workspacePath, "B"]]) {
    await editor.fill("left-right-" + id)
    await editor.evaluate(el => el.setSelectionRange(4, 4))
    await dispatchFiles(page, editor, [[id + ".txt", "WORKSPACE_DRAFT_" + id]])
    await chat.getByRole("button", { name: "移除附件 " + id + ".txt" }).waitFor()
    assert.equal(await editor.inputValue(), "left-right-" + id)
    await switchFolder(from, to)
    await chat.getByRole("button", { name: "移除附件 " + id + ".txt" }).waitFor({ state: "detached" })
  }
  await chat.getByRole("button", { name: "移除附件 A.txt" }).waitFor()
  assert.equal(await editor.inputValue(), "left-right-A")
  await chat.getByRole("button", { name: "移除附件 A.txt" }).click()
  await editor.fill("")
  console.log("Workspace picker A to B to A restored the original draft without crossing attachment scopes")
  await page.evaluate(() => {
    const read = FileReader.prototype.readAsArrayBuffer
    const legacy = File.prototype.arrayBuffer
    const state = { slow: 0, retry: 0, oversize: 0, completed: 0, aborted: 0, activeAtCancel: false, start: null }
    File.prototype.arrayBuffer = function () {
      if (this.name === "oversize.txt") state.oversize++
      return legacy.call(this)
    }
    FileReader.prototype.readAsArrayBuffer = function (file) {
      if (file.name === "oversize.txt") state.oversize++
      if (file.name === "slow.txt" && !state.slow++) {
        // Defer this native read until its fast sibling is visible. Clicking on native
        // loadstart keeps cancellation deterministic even when a tiny Blob finishes in one tick.
        this.addEventListener("loadstart", () => {
          state.activeAtCancel = this.readyState === FileReader.LOADING
          document.querySelector('[aria-label="取消读取 slow.txt"]')?.click()
        }, { once: true })
        this.addEventListener("abort", () => { state.aborted++ }, { once: true })
        this.addEventListener("load", () => { state.completed++ }, { once: true })
        state.start = () => read.call(this, file)
        return
      }
      if (file.name === "retry.txt" && !state.retry++)
        this.addEventListener("loadstart", () => this.abort(), { once: true })
      return read.call(this, file)
    }
    state.restore = () => {
      FileReader.prototype.readAsArrayBuffer = read
      File.prototype.arrayBuffer = legacy
    }
    window.bFileJobProbe = state
  })
  const ready = name => chat.getByRole("button", { name: "移除附件 " + name, exact: true })
  const row = name => chat.locator("li").filter({ has: page.getByText(name, { exact: true }) })
  assert.equal(await editor.evaluate(element => {
    const text = new DataTransfer()
    text.setData("text/plain", "ordinary clipboard text")
    return element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: text, bubbles: true, cancelable: true }))
  }), true, "plain text retains the browser's normal insertion behavior")
  const excess = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.items.add(new File([new ArrayBuffer(50 * 1024 * 1024 + 1)], "oversize.txt"))
    return data
  })
  try { await editor.dispatchEvent("drop", { dataTransfer: excess }) } finally { await excess.dispose() }
  await page.getByText(/单个.*50\s*(?:MB|MiB)|单文件.*50\s*(?:MB|MiB)|文件过大/).first().waitFor()
  assert.equal(await page.evaluate(() => window.bFileJobProbe.oversize), 0)
  await dispatchFiles(page, editor, [["slow.txt", "FIRST_SOURCE_311"], ["fast.txt", "SECOND_SOURCE_312"], ["retry.txt", "THIRD_SOURCE_313"]])
  await ready("fast.txt").waitFor()
  await row("retry.txt").getByRole("button", { name: /重试/ }).waitFor()
  await chat.getByRole("button", { name: "取消读取 slow.txt" }).waitFor()
  await page.evaluate(() => window.bFileJobProbe.start())
  await page.waitForFunction(() => window.bFileJobProbe.aborted === 1)
  assert.equal(await page.evaluate(() => window.bFileJobProbe.activeAtCancel), true)
  await editor.press("End")
  await page.keyboard.insertText(question)
  await editor.press("Enter")
  await row("slow.txt").getByRole("button", { name: /重试/ }).waitFor()
  assert.equal(await editor.inputValue(), question)
  assert.equal(callsFor(requests, question).length, 0)
  await row("slow.txt").getByRole("button", { name: /重试/ }).click()
  await row("retry.txt").getByRole("button", { name: /重试/ }).click()
  await ready("slow.txt").waitFor()
  await ready("retry.txt").waitFor()
  assert.deepEqual(await page.evaluate(() => {
    const probe = window.bFileJobProbe
    probe.restore()
    return [probe.slow, probe.aborted, probe.completed, probe.oversize]
  }), [2, 1, 0, 0], "the first native read aborted before completion and the retry used a new FileReader")
  await setNextPickerResult(app, join(workspacePath, picker))
  await chat.getByRole("button", { name: "添加文件", exact: true }).click()
  await ready(picker).waitFor()
  await editor.press("End")
  await page.keyboard.insertText(" @b-mention")
  await chat.getByRole("option", { name: /b-mention\.txt/ }).click()
  await ready(mention).waitFor()
  await verifyBitmapPaste(app, page, editor, png)
  await editor.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End")
  await page.keyboard.insertText(" ")
  let externalReads = 0
  const watch = request => { if (request.url().includes("invalid.example/b-remote.png")) externalReads++ }
  page.on("request", watch)
  try {
    await dispatchFiles(page, editor, [["b-mixed.png", Array.from(png), "image/png"]], "BROWSER_TEXT_316")
    await ready("b-mixed.png").waitFor()
    assert.ok((await editor.inputValue()).endsWith(" BROWSER_TEXT_316"))
    await waitForPreflight(chat)
    await editor.press("Enter")
    const content = await waitForCall(requests, question, "image-history")
    assert.ok(Array.isArray(content))
    assert.equal(content.filter(part => part.type === "image_url").length, 2)
    const text = content.filter(part => part.type === "text").map(part => part.text).join("\n")
    const markers = ["FIRST_SOURCE_311", "SECOND_SOURCE_312", "THIRD_SOURCE_313", "PICKED_SOURCE_315", "WORKSPACE_SOURCE_314"]
    let position = -1
    for (const marker of markers) {
      const at = text.indexOf(marker)
      assert.ok(at > position, marker + " missing or out of selection order")
      assert.equal(text.lastIndexOf(marker), at, "an old read must not publish a second time")
      position = at
    }
    assert.ok(text.includes("BROWSER_TEXT_316"))
    assert.ok(text.includes("BITMAP_TAIL_317"))
    assert.equal(externalReads, 0)
  } finally { page.off("request", watch) }
  console.log("Ordinary file jobs: late read, failed read, cancel/retry, picker, workspace and mixed paste verified on HTTP")
}

async function verifyJobLifetime({ page, app, workspacePath }) {
  const changed = join(workspacePath, "b-changing.txt")
  await writeFile(changed, "original")
  const other = join(workspacePath, "b-other-workspace")
  await mkdir(other)
  const scope = await page.evaluate(async workspacePath => {
    const api = window.api
    const thread = await api.threads.create({ title: "B authority checks", workspacePath, model: "custom:image-history" })
    await api.workspace.set(thread.thread_id, workspacePath)
    return { kind: "thread", threadId: thread.thread_id, workspacePath }
  }, workspacePath)
  await setNextPickerResult(app, changed)
  const { grant } = await page.evaluate(async scope => {
    const pick = await window.api.file.select(scope)
    return { grant: pick.files[0] }
  }, scope)
  const budget = { count: 0, bytes: 0, images: 0, chars: 0 }
  const reserve = (source, existing = budget) => page.evaluate(async ({ scope, source, existing }) => {
    const [ticket] = await window.api.file.reserveJobs(scope, [{ source, attachmentId: crypto.randomUUID(), attempt: 1 }], existing)
    await window.api.file.activateJob(ticket)
    return ticket
  }, { scope, source, existing })
  const file = { kind: "selected", ...grant }
  const stale = await reserve(file)
  await assert.rejects(() => reserve(file), /失效|重新选择/)
  await writeFile(changed, "replacement source")
  await assert.rejects(() => page.evaluate(ticket => window.api.file.runJob(ticket), stale), /变更|重新选择/)
  await setNextPickerResult(app, changed)
  const replacement = await page.evaluate(async scope => {
    const pick = await window.api.file.select(scope)
    return pick.files[0]
  }, scope)
  const retry = await reserve({ kind: "selected", ...replacement })
  assert.equal(await page.evaluate(async ticket => {
    const result = await window.api.file.runJob(ticket)
    await window.api.file.acceptJob(ticket)
    return result.content
  }, retry), "replacement source")
  const bytes = { kind: "bytes", filename: "limit.txt", size: 1 }
  await assert.rejects(() => reserve(bytes, { ...budget, bytes: 100 * 1024 * 1024 }), /附件原始大小合计超限.*100 MiB/)
  const oldWorkspace = await reserve({ kind: "workspace", filePath: "b-changing.txt" })
  await page.evaluate(({ scope, other }) => window.api.workspace.set(scope.threadId, other), { scope, other })
  await assert.rejects(() => page.evaluate(ticket => window.api.file.runJob(ticket), oldWorkspace), /变更|失效|工作区/)
  await page.evaluate(scope => window.api.workspace.set(scope.threadId, scope.workspacePath), scope)
  const reload = await reserve(bytes)
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => !!window.api?.file?.runJob)
  await assert.rejects(() => page.evaluate(ticket => window.api.file.runJob(ticket, new ArrayBuffer(1)), reload), /失效|撤销|取消/)
  console.log("Host rejected the used grant, replaced original, full budget, old workspace and pre-reload ticket")
}

// Mixed documents deliver their text automatically. Include two image-only originals
// alongside them so a first-turn HTTP assertion can distinguish all four documents.
export function imageOnlySlides(png) {
  const slides = new AdmZip(visualPptx(png))
  const path = "ppt/slides/slide1.xml"
  const xml = slides.readAsText(path)
  assert.ok(xml.includes("D3_SLIDE_1"))
  slides.updateFile(path, Buffer.from(xml.replace("D3_SLIDE_1", "")))
  return slides.toBuffer()
}

async function dropFormats(page, target, chat, png, name, marker) {
  await dispatchFiles(page, target, [
    ["payload.bin", "BINARY_SENTINEL\0"], [name, marker],
    ["report.pdf", Array.from(visualPdf())], ["slides.pptx", Array.from(visualPptx(png))],
    ["scan.pdf", Array.from(visualPdf(1, true))], ["photo.pptx", Array.from(imageOnlySlides(png))]
  ])
  await chat.getByRole("button", { name: "移除附件 " + name }).waitFor()
  await previewDocumentImages(page, chat, "report.pdf")
  await previewDocumentImages(page, chat, "slides.pptx")
  const card = chat.locator("[data-draft-attachment]").filter({ hasText: "payload.bin" })
  await card.getByText("仅发文件名和大小", { exact: true }).waitFor()
  const status = await waitForPreflight(chat)
  assert.doesNotMatch(await status.innerText(), /payload\.bin — 只发送文件名和大小/)
}

// The red PDF page must precede the blue slide. Count alone misses swapped or duplicated pictures.
export async function checkPagedFigures(parts) {
  const images = parts.filter(part => part.type === "image_url").slice(-2)
  const decode = part => sharp(Buffer.from(part.image_url.url.split(",")[1], "base64"))
    .removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const pdf = await decode(images[0])
  const slide = await decode(images[1])
  const { width, height, channels } = pdf.info
  const pixel = (Math.floor(height * 0.65) * width + Math.floor(width * 0.25)) * channels
  assert.ok(pdf.data[pixel] > 230 && pdf.data[pixel + 2] < 25, "red PDF rectangle")
  assert.deepEqual([slide.info.width, slide.info.height], [12, 6])
  assert.ok(slide.data[2] > 230 && slide.data[0] < 25, "blue PPTX image")
}

function checkFormats(body, marker) {
  const text = JSON.stringify(body)
  assert.ok(text.includes(marker) && text.includes("payload.bin") && text.includes("仅文件信息"), marker)
  assert.ok(text.includes("D3_PAGE_1") && text.includes("D3_SLIDE_1"), marker)
  assert.doesNotMatch(text, /BINARY_SENTINEL|D3_HIDDEN|bot-image-inputs/)
}

export async function verifyProjectJobs({ page, workspacePath, requests, png, large = false, formats = false }) {
  const threads = await page.evaluate(async workspacePath => {
    const threads = []
    for (const [kind, metadata] of [
      ["project", { harnessProjectSession: { projectId: "image-regression", kind: "chat" } }],
      ["feature", { harnessFeature: { projectId: "feature-image-regression", slug: "image-feature", source: "harness" } }]
    ]) {
      const title = "B file jobs " + kind + " session"
      const thread = await window.api.threads.create({ title, workspacePath, ...metadata,
        model: "custom:image-history", agentMode: "normal" })
      threads.push({ kind, title, id: thread.thread_id })
    }
    return threads
  }, workspacePath)
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
  await page.getByRole("option", { name: "项目模式", exact: true }).click()
  const guide = page.getByRole("button", { name: "知道了，不再提示" })
  await guide.waitFor({ timeout: 3000 }).catch(() => undefined)
  if (await guide.isVisible()) await guide.click()
  for (const thread of threads) {
    await page.getByText(thread.title, { exact: true }).first().click()
    const chat = page.locator(`[data-chat-thread-id="${thread.id}"]`)
    const editor = chat.locator("textarea.composer-textarea")
    await editor.waitFor()
    assert.equal(await chat.getAttribute("data-chat-surface"),
      thread.kind === "project" ? "harness-feature-session" : "harness-project")
    await verifyPendingDraftReload(page, thread.id, thread.title, true)
    const filename = "project-" + thread.kind + ".docx"
    const question = "B ordered file in " + thread.kind
    const after = "C following the figure in " + thread.kind
    await editor.fill(question + " ")
    await dispatchFiles(page, editor, [[filename, Array.from(visualDocx([png]))],
      ["project.png", Array.from(png), "image/png"]])
    await previewDocumentImages(page, chat, filename)
    await waitForPreflight(chat)
    if (formats) await dropFormats(page, editor, chat, png, "settings.toml", "D2_PROJECT_CONFIG")
    if (large) {
      await dispatchFiles(page, editor, [["project.txt", { largeExcerpt: "D1_PROJECT" }]])
      await chat.getByRole("button", { name: "移除附件 project.txt" }).waitFor()
      await waitForPreflight(chat)
    }
    await editor.press("End")
    await page.keyboard.insertText(after)
    await editor.press("Enter")
    const content = await waitForCall(requests, question, "image-history")
    assert.equal(content.filter(part => part.type === "image_url").length, formats ? 3 : 1)
    const image = content.findIndex(part => part.type === "image_url")
    const beforeImage = JSON.stringify(content.slice(0, image))
    assert.ok(beforeImage.includes(question) && beforeImage.includes("Row 1"))
    if (formats) {
      checkFormats(content, "D2_PROJECT_CONFIG")
      await checkPagedFigures(content)
    }
    if (large) assert.ok(JSON.stringify(content).includes("D1_LONG_BODY"))
    assert.ok(JSON.stringify(content.slice(image + 1)).includes(after))
  }
  await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
  await page.getByRole("option", { name: "对话模式", exact: true }).click()
  console.log("Both project composers opened from project mode, parsed a dropped report and delivered its row and figure on HTTP")
}

async function verifyLiteralCopy(page, row, button, literal) {
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async text => { window.__copiedFixtureText = text } })
    window.__copiedFixtureText = null
  })
  try {
    await row.hover()
    await row.getByRole("button", { name: "更多消息操作", exact: true }).click()
    await page.getByRole("button", { name: button, exact: true }).click()
    assert.equal(await page.evaluate(() => window.__copiedFixtureText), literal)
  } finally {
    await page.evaluate(() => {
      delete navigator.clipboard.writeText
      delete window.__copiedFixtureText
    })
  }
}

export async function verifyBotJobs({ page, png, requests, baseUrl, large = false, formats = false, releasePrivate, finishPrivate, stopQuestion, botStopEarly }) {
  const groupTitle = "B file job group"
  const privateTitle = "B file job visual"
  const privateThread = await page.evaluate(async ({ baseUrl, groupTitle, privateTitle }) => {
    const api = window.api
    await api.models.setCustomConfig({ id: "b-job-text", name: "B text endpoint", baseUrl, model: "b-job-text",
      apiKey: "fixture", inputModalities: ["text"], maxTokens: 64000, maxOutputTokens: 2048 })
    const make = (name, modelRef) => api.bots.create({ name, modelRef, instructions: "Review this file",
      color: "#336699", memoryMode: "disabled" })
    const a = await make(privateTitle, "custom:image-history"), b = await make("B file job text", "custom:b-job-text")
    await api.bots.saveGroup({ name: groupTitle, memberIds: [a.id, b.id] })
    return a.threadId
  }, { baseUrl, groupTitle, privateTitle })
  await page.reload({ waitUntil: "domcontentloaded" })
  const chats = await openBotChats(page)
  await chats.getByRole("button", { name: privateTitle, exact: true }).click()
  const privateChat = page.locator(`[data-chat-surface="bot"][data-chat-thread-id="${privateThread}"]`)
  const privateEditor = privateChat.locator('[role="textbox"][contenteditable="true"]')
  const privateQuestion = "B private pasted content"
  // Opening a newly created Bot starts its introduction. While history refreshes,
  // ProseMirror temporarily turns the same editor read-only. Paste after its reply is visible.
  await privateChat.locator('[data-chat-message-row][data-message-role="assistant"]')
    .getByText("Image history fixture completed.", { exact: true }).waitFor()
  if (formats) {
    const plus = privateChat.getByRole("button", { name: "添加文件", exact: true })
    await plus.focus()
    await plus.hover()
    assert.equal(await page.getByRole("button", { name: /转交原文件/ }).count(), 0)
    await page.keyboard.press("Escape")
    assert.equal(await privateChat.locator("[data-draft-attachment]").count(), 0)
  }
  await privateEditor.click()
  await dispatchFiles(page, privateEditor, [["b-private.txt", large ? { largeExcerpt: "PRIVATE_SOURCE_318" } : "PRIVATE_SOURCE_318", "text/plain"]], privateQuestion, true)
  await privateChat.getByRole("button", { name: "移除附件 b-private.txt" }).waitFor()
  if (formats) await dropFormats(page, privateEditor, privateChat, png, "build.rs", "D2_PRIVATE_SOURCE")
  await privateEditor.press("End")
  await page.keyboard.insertText(" private trailing question")
  await privateEditor.press("Enter")
  const privateTurn = await waitForCall(requests, privateQuestion, "image-history")
  if (formats) {
    assert.equal(privateTurn.filter(part => part.type === "image_url").length, 4)
    await checkPagedFigures(privateTurn.filter(part => part.type === "image_url").slice(0, 2))
    await checkPagedFigures(privateTurn)
    await privateChat.getByRole("button", { name: "查看文件信息 payload.bin · 仅发文件名和大小" }).first().waitFor()
  }
  const privateBody = JSON.stringify(privateTurn)
  assert.match(privateBody, /B private pasted content[\s\S]*PRIVATE_SOURCE_318[\s\S]*private trailing question/)
  assert.doesNotMatch(privateBody, /<attachment filename=/)
  if (formats) checkFormats(privateBody, "D2_PRIVATE_SOURCE")
  if (large) assert.ok(privateBody.includes("D1_LONG_BODY"))
  const literal = '[附件 1] <attachment filename="typed-only.txt">LITERAL_BOT_1207</attachment>'
  await privateChat.locator('[data-chat-message-row][data-message-role="assistant"]').getByText("Image history fixture completed.", { exact: true }).nth(1).waitFor()
  await privateEditor.click()
  await page.keyboard.insertText(literal)
  assert.equal(await privateEditor.innerText(), literal)
  await privateChat.getByRole("button", { name: "发送消息", exact: true }).click()
  const literalTurn = await waitForCall(requests, "LITERAL_BOT_1207", "image-history")
  assert.ok(typeof literalTurn === "string" ? literalTurn.includes(literal) : literalTurn.some(p => p.text?.includes(literal)))
  const literalRow = privateChat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: literal }).first()
  await literalRow.getByText(literal, { exact: true }).waitFor()
  await verifyLiteralCopy(page, literalRow, "复制消息", literal)
  await privateChat.locator('[data-chat-message-row][data-message-role="assistant"]')
    .getByText("Image history fixture completed.", { exact: true }).nth(2).waitFor()
  await privateEditor.click()
  await page.keyboard.insertText("@B")
  await privateChat.getByRole("option", { name: "B file job text Bot", exact: true }).click()
  await privateEditor.press("End")
  await dispatchFiles(page, privateEditor, [["after.txt", "PRIVATE_AFTER_848", "text/plain"]])
  await privateChat.getByRole("button", { name: "移除附件 after.txt" }).waitFor()
  await privateEditor.press("Home")
  await dispatchFiles(page, privateEditor, [["before.txt", "PRIVATE_BEFORE_847", "text/plain"]])
  await privateChat.getByRole("button", { name: "移除附件 before.txt" }).waitFor()
  assert.equal((await privateEditor.innerText()).trim(), "B file job text")
  assert.equal(await privateEditor.locator(".bot-composer-mention").count(), 1)
  await privateEditor.press("Enter")
  const mentioned = JSON.stringify(await waitForCall(requests, "PRIVATE_BEFORE_847", "image-history"))
  assert.match(mentioned, /PRIVATE_BEFORE_847[\s\S]*@B file job text[\s\S]*PRIVATE_AFTER_848/)
  assert.doesNotMatch(mentioned, /<attachment filename=/)
  const mentionRow = privateChat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: "before.txt" })
  await mentionRow.locator("button.bot-inline-mention").waitFor()
  console.log("Private mention-only question kept reversed file order on HTTP and a clickable identity")
  await page.getByRole("button", { name: groupTitle, exact: true }).click()
  const group = page.locator(".bot-group-composer")
  const groupQuestion = "B mixed file job report"
  if (formats) {
    await group.getByRole("button", { name: "添加群附件" }).hover()
    assert.equal(await group.getByRole("button", { name: "添加群附件" }).isEnabled(), true)
    assert.equal(await page.getByText(/群附件会保存在本机/).count(), 0)
    assert.equal(await page.getByRole("button", { name: "允许 Bot 转交原文件…" }).count(), 0)
    await page.keyboard.press("Escape")
  }
  await group.getByRole("textbox").fill(groupQuestion)
  await group.getByRole("textbox").press("End")
  await dispatchFiles(page, group, [["b-group.docx", Array.from(visualDocx([png]))],
    ["b-group.png", Array.from(png), "image/png"]])
  await previewDocumentImages(page, group, "b-group.docx")
  await group.getByRole("status").filter({ hasText: "b-group.png — 不发送这张图片" }).first().waitFor()
  if (formats) await dropFormats(page, group, group, png, "main.go", "D2_GROUP_SOURCE")
  if (large) {
    await dispatchFiles(page, group, [["group.txt", { largeExcerpt: "D1_GROUP" }]])
    const notice = group.getByRole("status").filter({ hasText: "group.txt — 仅发送部分正文" }).first()
    await notice.waitFor()
    if (!await notice.locator("details[open]").count()) await notice.locator("summary").click()
    const details = await notice.innerText()
    assert.match(details, /B file job visual：[\s\S]*b-group\.png — 发送独立图片\n附件 3 · group\.txt — 仅发送部分正文/)
    assert.match(details, /B file job text：[\s\S]*b-group\.png — 不发送这张图片\n附件 3 · group\.txt — 仅发送部分正文/)
  }
  await group.getByRole("textbox").press("End")
  await page.keyboard.insertText(" group trailing question")
  await group.getByRole("textbox").press("Enter")
  const consent = page.locator("[data-attachment-confirmation]")
  await consent.getByText("部分成员收不到图片", { exact: true }).waitFor()
  await consent.getByRole("button", { name: "确认发送", exact: true }).click()
  const visual = await waitForCall(requests, groupQuestion, "image-history")
  assert.equal(visual.filter(part => part.type === "image_url").length, formats ? 6 : 2)
  assert.match(JSON.stringify(visual.filter(part => part.type === "text")), /Row 1/)
  const v = visual.findIndex(part => part.type === "image_url")
  assert.match(JSON.stringify(visual.slice(0, v)), /B mixed file job report/)
  assert.match(JSON.stringify(visual.slice(v + 1)), /group trailing question/)
  assert.doesNotMatch(JSON.stringify(visual), /<attachment filename=/)
  const text = await waitForCall(requests, groupQuestion, "b-job-text")
  assert.match(JSON.stringify(text), /Row 1/)
  assert.doesNotMatch(JSON.stringify(text), /image_url|data:image/)
  if (formats) {
    for (const body of [visual, text]) checkFormats(body, "D2_GROUP_SOURCE")
    await checkPagedFigures(visual.filter(part => part.type === "image_url").slice(2, 4))
    await checkPagedFigures(visual)
    await page.locator(".bot-group-message").getByRole("button", { name: "查看文件信息 payload.bin · 仅发文件名和大小" }).first().waitFor()
  }
  if (large) {
    // Both models reserve output, safety, history and the minimum question allowance.
    // The vision recipient receives both the embedded and standalone images.
    const available = Math.floor((64_000 - 2048 - 1000) * 0.8) - 2048
    const length = body => JSON.stringify(body).match(/D1_GROUPx+D1_LONG_BODYz+/)?.[0].length
    assert.equal(length(visual), available - 2 * 128 - "Row 1【图 1】".length)
    assert.equal(length(text), available - "Row 1".length)
    console.log("Large group HTTP text units", length(visual), length(text))
  }
  const groupLiteral = literal.replace("LITERAL_BOT_1207", "LITERAL_GROUP_1207")
  await group.getByRole("textbox").fill(groupLiteral)
  await group.getByRole("textbox").press("Enter")
  await waitForCall(requests, "LITERAL_GROUP_1207", "b-job-text")
  const groupLiteralRow = page.locator(".bot-group-message").filter({ hasText: groupLiteral }).first()
  await groupLiteralRow.getByText(groupLiteral, { exact: true }).waitFor()
  await verifyLiteralCopy(page, groupLiteralRow, "复制群消息", groupLiteral)
  console.log("Private and group Bots preserved ordered attachments and literal markup at HTTP and in sent bubbles")
  if (stopQuestion) {
    await page.setViewportSize({ width: 1480, height: 800 })
    if (!botStopEarly) {
      await dispatchFiles(page, group, [["group-guard.txt", "D42_GROUP_OLD_LINE\nD42_GROUP_TAIL", "text/plain"]])
      await group.locator("[data-draft-attachment]").getByRole("button", { name: "预览文档 group-guard.txt" }).click()
      const panel = page.locator("[data-attachment-preview]")
      await panel.getByText(/D42_GROUP_TAIL/).first().waitFor()
      assert.doesNotMatch(await panel.innerText(), /调整发送范围|只发末尾|开头与末尾/)
      await page.keyboard.press("Escape")
      await panel.waitFor({ state: "hidden" })
      const question = "D42_GROUP_AUTO"
      await group.getByRole("textbox").fill(question)
      await group.getByRole("textbox").press("Enter")
      for (const model of ["image-history", "b-job-text"]) {
        const latest = await waitForCall(requests, question, model)
        assert.equal(callsFor(requests, question, model).length, 1)
        assert.match(JSON.stringify(latest), /D42_GROUP_OLD_LINE[\s\S]*D42_GROUP_TAIL/)
        assert.doesNotMatch(JSON.stringify(latest), /D42_OLD_PRIVATE_LINE|PRIVATE_SOURCE_318/)
      }
      console.log("Both group recipients received the unmodified document without private Bot content")
    }
    await verifyBotCardInput(page, group, png, requests, "group")
    await page.locator("button[data-bot-row-key]").and(page.getByRole("button", {
      name: privateTitle, exact: true
    })).click()
    await verifyBotCardInput(page, privateChat.locator("[data-bot-composer]"), png, requests, "private", releasePrivate, finishPrivate)
    await dispatchFiles(page, privateEditor, [
      ["cancel.docx", Array.from(visualDocx([png]))], ["cancel.png", Array.from(png), "image/png"]
    ])
    await privateChat.getByRole("button", { name: "预览图片 cancel.png" }).waitFor()
    await privateChat.getByRole("button", { name: "移除附件 cancel.docx" }).waitFor()
    await privateEditor.fill(stopQuestion)
    await waitForPreflight(privateChat)
    await privateChat.evaluate(chat => {
      const seen = new Set()
      const capture = () => {
        for (const marker of ["图片消息正在处理", "附件投递结果待核对", "代理出错"])
          if (chat.innerText.includes(marker)) seen.add(marker)
      }
      const observer = new MutationObserver(capture)
      observer.observe(chat, { childList: true, subtree: true, characterData: true })
      globalThis.stopFeedback = () => {
        observer.disconnect()
        return { seen: [...seen], connected: chat.isConnected }
      }
    })
    const start = Date.now()
    await privateEditor.press("Enter")
    const stop = privateChat.getByRole("button", { name: "停止生成" })
    if (botStopEarly) await stop.waitFor()
    else await waitForCall(requests, stopQuestion, "image-history")
    const stopping = Date.now()
    if (botStopEarly) await stop.evaluate(button => button.click())
    else await stop.click()
    await stop.waitFor({ state: "hidden", timeout: 10000 })
    const stopped = Date.now()
    const calls = botStopEarly ? 0 : 1
    const checkStopped = async () => {
      const row = privateChat.locator('[data-message-bubble="user"]').filter({ hasText: stopQuestion })
      await privateEditor.waitFor()
      await stop.waitFor({ state: "hidden", timeout: 5000 })
      if (!botStopEarly || await row.count()) {
        const label = botStopEarly ? "已停止，未发送" : "已停止，未收到投递确认"
        await row.locator("[data-attachment-receipt]").filter({ hasText: label })
          .waitFor({ timeout: 10000 })
        assert.equal(await row.locator("[data-user-message-text]").innerText(), stopQuestion)
        assert.equal(await row.locator("[data-file-card]").count(), 1)
      }
      // Both the host warning and the recoverable draft sit outside the message row.
      await page.getByText(/待确认 1 条/).waitFor({ state: "hidden", timeout: 5000 })
      assert.doesNotMatch(await page.locator("body").innerText(),
        /代理出错|附件投递结果待核对|待确认 1 条|重试发送|Row 1|\uFFF9image:/)
      assert.equal(callsFor(requests, stopQuestion).length, calls)
    }
    await checkStopped()
    const feedback = await page.evaluate(() => globalThis.stopFeedback())
    console.log("Bot stop DOM feedback", feedback)
    assert.deepEqual(feedback, { seen: [], connected: true })
    if (process.env.ATTACHMENT_SCREENSHOTS) await page.screenshot({
      path: join(process.env.ATTACHMENT_SCREENSHOTS, "bot-stopped.png")
    })
    await page.reload({ waitUntil: "domcontentloaded" })
    const chats = await openBotChats(page)
    await chats.getByRole("button", { name: privateTitle, exact: true }).click()
    await checkStopped()
    const next = "AFTER_BOT_STOP"
    await privateEditor.fill(next)
    // On reload the editor can mount before the thread stream is available.
    // Wait for the real send control to accept this draft. Press Enter exactly once.
    await privateChat.locator('button[type="submit"][aria-label="发送消息"]:enabled').waitFor()
    assert.equal(await privateEditor.innerText(), next)
    await privateEditor.press("Enter")
    await waitForCall(requests, next, "image-history")
    const call = callsFor(requests, next, "image-history")[0]
    for (const message of call.messages) {
      const match = JSON.stringify(message.content).match(/.{0,100}(?:STOP_AFTER_SEND|cancel\.docx|cancel\.png).{0,100}/)
      assert.equal(match?.[0], undefined, message.role + " included " + match?.[0])
    }
    assert.equal(callsFor(requests, stopQuestion).length, calls)
    console.log("Private Bot stopped and reloaded", { calls, sendToStopMs: stopping - start, stopMs: stopped - stopping })
    if (!botStopEarly) {
      const document = ["private-guard.txt", "D42_OLD_PRIVATE_LINE\nD42_AUTHORIZED_TAIL", "text/plain"]
      await stop.waitFor({ state: "hidden" })
      await dispatchFiles(page, privateEditor, [document])
      const preview = privateChat.locator("[data-draft-attachment]")
        .getByRole("button", { name: "预览文档 private-guard.txt" })
      await preview.waitFor()
      await waitForPreflight(privateChat)
      await privateEditor.fill("D42_CONFIRMED_STOP")
      await privateChat.locator('button[type="submit"][aria-label="发送消息"]:enabled').waitFor()
      await privateEditor.press("Enter")
      const previous = await waitForCall(requests, "D42_CONFIRMED_STOP", "image-history")
      assert.match(JSON.stringify(previous), /D42_OLD_PRIVATE_LINE/)
      await privateChat.locator(".bot-activity").filter({ hasText: "正在生成回复" }).waitFor()
      await stop.click()
      await stop.waitFor({ state: "hidden" })
      await dispatchFiles(page, privateEditor, [["private-guard.txt", "D42_NEW_PRIVATE_LINE\nD42_NEW_PRIVATE_TAIL", "text/plain"]])
      await preview.click()
      const panel = page.locator("[data-attachment-preview]")
      await panel.getByText(/D42_NEW_PRIVATE_TAIL/).first().waitFor()
      assert.doesNotMatch(await panel.innerText(), /调整发送范围|只发末尾|开头与末尾|D42_OLD_PRIVATE_LINE/)
      await page.keyboard.press("Escape")
      await panel.waitFor({ state: "hidden" })
      await privateEditor.fill("D42_AUTOMATIC_FOLLOWUP")
      await waitForPreflight(privateChat)
      await privateEditor.press("Enter")
      const latest = await waitForCall(requests, "D42_AUTOMATIC_FOLLOWUP", "image-history")
      const outgoing = callsFor(requests, "D42_AUTOMATIC_FOLLOWUP", "image-history")
      assert.equal(outgoing.length, 1)
      assert.match(JSON.stringify(latest), /D42_NEW_PRIVATE_LINE[\s\S]*D42_NEW_PRIVATE_TAIL/)
      // A confirmed turn may remain once in its original user history row. The new
      // question, host metadata and any other role must not reinsert the old document.
      const messages = outgoing[0].messages
      const previousInput = /D42_OLD_PRIVATE_LINE|D42_CONFIRMED_STOP|D42_AUTHORIZED_TAIL/
      assert.doesNotMatch(JSON.stringify(latest), previousInput)
      assert.doesNotMatch(JSON.stringify(latest), /D42_PRIVATE_REPLY/)
      const history = messages.filter(message => previousInput.test(JSON.stringify(message.content)))
      assert.ok(history.length <= 1, "confirmed input was duplicated")
      if (history.length) {
        const [previous] = history
        assert.equal(previous.role, "user")
        assert.ok(messages.indexOf(previous) < messages.findLastIndex(message => message.role === "user"))
        const [question, ...host] = JSON.stringify(previous.content).split("<bot_runtime_context")
        assert.match(question, /D42_OLD_PRIVATE_LINE[\s\S]*D42_AUTHORIZED_TAIL[\s\S]*D42_CONFIRMED_STOP/)
        assert.doesNotMatch(host.join(""), previousInput)
      }
      // This earlier stop had no confirmed delivery. It cannot appear anywhere, even in history.
      assert.doesNotMatch(JSON.stringify(messages), /STOP_AFTER_SEND|cancel\.docx|cancel\.png/)
      console.log("After stopping, the same-name follow-up attached only the new document")
    }
  }
}

async function verifyBotCardInput(page, composer, png, requests, kind, releasePrivate, finishPrivate) {
  const editor = composer.locator('[role="textbox"][contenteditable="true"]')
  await editor.waitFor()
  const longName = "undo-" + kind + ".txt"
  await dispatchFiles(page, editor, [[longName, "1234567890\n".repeat(11000) + "UNDO_TAIL", "text/plain"]])
  const preview = composer.getByRole("button", { name: "预览文档 " + longName })
  const region = page.getByRole("region", { name: longName })
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await editor.press("Control+z")
    await preview.click({ timeout: 10000 })
    const article = region.locator("article")
    await article.getByText(/^1234567890/).first().waitFor({ timeout: 8000 })
    assert.ok(await article.evaluate(node => {
      node.scrollTop = node.scrollHeight
      return node.scrollTop > 0 && node.textContent.endsWith("UNDO_TAIL")
    }))
    await region.getByText(/UNDO_TAIL/).first().waitFor({ timeout: 8000 })
    await composer.getByRole("button", { name: "移除附件 " + longName }).click()
    await region.waitFor({ state: "hidden" })
  }
  console.log(kind, "Bot restored the preview tail after undo")
  const blur = () => editor.evaluate(el => el.blur())
  const focused = () => editor.evaluate(el => document.activeElement === el)
  const prompt = () => editor.evaluate(el => getComputedStyle(el.querySelector("p"), "::before").content)
  await editor.click()
  await blur()
  await dispatchFiles(page, editor, [
    ["报告一.docx", Array.from(visualDocx([png]))],
    ["报告二.docx", Array.from(visualDocx([png]))],
    ["说明.png", Array.from(png), "image/png"]
  ])
  const cards = composer.locator("[data-draft-attachment]")
  await cards.nth(2).waitFor()
  await cards.nth(2).getByRole("button", { name: "预览图片 说明.png" }).waitFor()
  await cards.nth(0).getByRole("button", { name: "预览文档 报告一.docx" }).waitFor()
  await cards.nth(1).getByRole("button", { name: "预览文档 报告二.docx" }).waitFor()
  assert.equal(await composer.locator("[data-file-job-state]").count(), 0)
  assert.equal(await focused(), true, kind + ": dropping files focuses the editor")
  await previewDocumentImages(page, composer, "报告一.docx")
  await previewDocumentImages(page, composer, "报告二.docx")
  await page.waitForFunction(el => document.activeElement === el, await editor.elementHandle(), { timeout: 3000 })
  assert.equal(await focused(), true, kind + ": closing a preview restores the editor")
  assert.equal(await prompt(), JSON.stringify(await editor.getAttribute("aria-placeholder")))
  if (process.env.ATTACHMENT_SCREENSHOTS) await composer.screenshot({
    path: join(process.env.ATTACHMENT_SCREENSHOTS, kind + "-ready.png")
  })
  await blur()
  const tray = composer.locator("ul").filter({ has: page.locator("[data-draft-attachment]") })
  const bounds = await tray.boundingBox()
  await tray.click({ position: { x: bounds.width - 20, y: 40 } })
  await page.waitForFunction(el => document.activeElement === el, await editor.elementHandle(), { timeout: 3000 })
  await blur()
  // Use the actual pointer in the upper padding, not locator.press() which focuses the target.
  const row = await composer.locator(".bot-group-input").boundingBox()
  await page.mouse.click(row.x + row.width / 2, row.y + 5)
  assert.equal(await focused(), true, kind + ": the entire input row accepts a click")
  await page.keyboard.type(kind + " ")
  const ime = await page.context().newCDPSession(page)
  try {
    await ime.send("Input.imeSetComposition", { text: "kan", selectionStart: 3, selectionEnd: 3 })
    await ime.send("Input.insertText", { text: "能看到吗" })
  } finally { await ime.detach() }
  const question = kind + " 能看到吗"
  assert.equal(await editor.innerText(), question)
  assert.equal(await prompt(), "none")
  assert.equal(await editor.locator("[data-bot-attachment]").count(), 3)
  if (kind === "group") {
    await composer.getByRole("status").filter({ hasText: "省略 3 张图" }).waitFor()
  } else {
    await waitForPreflight(composer)
  }
  if (process.env.ATTACHMENT_SCREENSHOTS) await composer.screenshot({
    path: join(process.env.ATTACHMENT_SCREENSHOTS, kind + "-typed.png")
  })
  const confirmation = page.locator("[data-attachment-confirmation]")
  // The initial announcement, streaming snapshot and saved history can each
  // replace the same bubble. Detect even a transient delivery payload.
  const watch = kind === "private" && await page.evaluateHandle(question => {
    const state = { exposed: false }
    const observer = new MutationObserver(() => {
      for (const el of document.querySelectorAll('[data-chat-surface="bot"] [data-message-bubble="user"]')) {
        const text = el.textContent
        if (text.includes(question) && /Row 1|\uFFF9image:|Original file retained/.test(text))
          state.exposed = true
      }
    })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    return { state, observer }
  }, question)
  await page.keyboard.press("Enter")
  if (kind === "group") {
    await confirmation.waitFor({ timeout: 10000 })
    assert.match(await confirmation.innerText(), /省略 3 张图/)
    await confirmation.getByRole("button", { name: /确认发送|不带图片发送/ }).click()
  }
  const body = await waitForCall(requests, question, "image-history")
  assert.equal(body.filter(part => part.type === "image_url").length, 3)
  const image = body.findLastIndex(part => part.type === "image_url")
  assert.match(JSON.stringify(body.slice(0, image)), /Row 1[\s\S]*Row 1/)
  assert.ok(body.slice(image + 1).some(part => part.text?.includes(question)),
    "typed question must follow the independent picture, before any tool hints")
  if (kind === "private") {
    const bubble = page.locator('[data-chat-surface="bot"] [data-message-bubble="user"]')
      .filter({ hasText: question }).last()
    const check = async () => {
      await bubble.waitFor({ timeout: 5000 })
      assert.doesNotMatch(await bubble.innerText(), /Row 1|\uFFF9image:/)
      assert.equal(await bubble.locator("[data-user-message-text]").innerText(), question)
      assert.equal(await bubble.locator("[data-file-card]").count(), 2)
    }
    const chat = page.locator('[data-chat-surface="bot"]').filter({ has: page.getByText(question, { exact: true }) }).last()
    const checkActive = async label => {
      await chat.locator(".bot-activity").filter({ hasText: label }).waitFor({ timeout: 10000 })
      assert.equal(await chat.locator("[data-chat-queued-list], .bot-composer-queue").count(), 0)
      await chat.getByRole("button", { name: "停止生成" }).waitFor()
      assert.equal(await chat.getByText(/Private card reply/).count(), 0, "unclassified draft exposed")
    }
    try {
      assert.match(JSON.stringify(body), /Row 1/)
      await check()
      await checkActive("正在等待模型响应")
      console.log("Private Bot waiting without queue before reply")
      if (process.env.ATTACHMENT_SCREENSHOTS) await page.screenshot({
        path: join(process.env.ATTACHMENT_SCREENSHOTS, "bot-live.png")
      })
    } finally { releasePrivate() }
    try {
      await checkActive("正在生成回复")
      console.log("Private Bot streaming without queue before completion")
      await check()
    } finally { finishPrivate() }
    await page.locator('[data-chat-surface="bot"]').getByText("Private card reply completed.",
      { exact: true }).last().waitFor()
    await check()
    const exposed = await watch.evaluate(({ state, observer }) => {
      observer.disconnect()
      return state.exposed
    })
    await watch.dispose()
    assert.equal(exposed, false, "private Bot exposed provider input while generating")
  }
  console.log(kind + " Bot: file-only drop, prompt, tray click, row padding, IME and ordered HTTP passed")
}

export async function verifyInlineAttachment({ page, threadId, title, png, requests, reopen, rollback = false }) {
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText(title, { exact: true }).first().click()
  const chat = page.locator(`[data-chat-thread-id="${threadId}"]`)
  const editor = chat.locator("textarea.composer-textarea")
  await editor.fill("X😀Y")
  await editor.evaluate(input => input.setSelectionRange(3, 3))
  const ime = await page.context().newCDPSession(page)
  try {
    await ime.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 })
    await ime.send("Input.insertText", { text: "中文" })
    assert.equal(await editor.inputValue(), "X😀中文Y")
  } finally { await ime.detach() }
  await editor.fill("")
  const folded = "段落😀".repeat(350)
  await editor.evaluate((el, text) => {
    const data = new DataTransfer()
    data.setData("text/plain", text)
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
  }, folded)
  assert.match(await editor.inputValue(), /^\[粘贴文本/)
  assert.equal(await editor.evaluate(el => {
    el.select()
    const data = new DataTransfer()
    el.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }))
    return data.getData("text/plain")
  }), folded)
  await editor.fill("C_LEFT_BC_RIGHT")
  await editor.evaluate(input => input.setSelectionRange(7, 9))
  await dispatchFiles(page, editor, [["ordered.png", Array.from(png), "image/png"]], "PASTED\r\nA\rB")
  await chat.getByRole("button", { name: "移除附件 ordered.png" }).waitFor()
  assert.equal(await editor.evaluate(input => input.value.slice(input.selectionStart)), "_RIGHT",
    "mixed-paste transaction preserves the insertion point")
  const beforeCut = await editor.inputValue()
  assert.equal(beforeCut, "C_LEFT_PASTED\nA\nB_RIGHT")
  await editor.press("Control+z")
  assert.equal(await editor.inputValue(), "C_LEFT_BC_RIGHT", "one undo restores the pre-paste selection")
  await chat.getByRole("button", { name: "移除附件 ordered.png" }).waitFor({ state: "detached" })
  await editor.press("Control+y")
  assert.equal(await editor.inputValue(), beforeCut)
  await chat.getByRole("button", { name: "移除附件 ordered.png" }).waitFor()
  const afterCut = await editor.evaluate(input => {
    const start = input.value.indexOf("B_RIGHT")
    if (start === -1) throw Error("missing adjacent text")
    input.setSelectionRange(start, start + 2)
    const data = new DataTransfer()
    input.dispatchEvent(new ClipboardEvent("cut", { clipboardData: data, bubbles: true, cancelable: true }))
    return input.value
  })
  assert.equal(afterCut, "C_LEFT_PASTED\nA\nRIGHT")
  await chat.getByRole("button", { name: "移除附件 ordered.png" }).waitFor({ state: "detached" })
  await editor.press("Control+z")
  assert.equal(await editor.inputValue(), beforeCut)
  await editor.press("Control+y")
  assert.equal(await editor.inputValue(), afterCut)
  await editor.press("Control+z")
  await editor.evaluate(input => {
    const caret = input.value.indexOf("_RIGHT")
    input.setSelectionRange(caret, caret)
  })
  const caret = await editor.evaluate(input => input.value.slice(input.selectionStart))
  assert.equal(caret, "_RIGHT", "typing after mixed paste must precede the untouched suffix")
  await page.keyboard.insertText("NEXT")
  const example = "<CMBDEVCLAW-SKILL-USE-V1><name>demo</name><path>demo/SKILL.md</path></CMBDEVCLAW-SKILL-USE-V1>"
  const browser = "<builtin-browser-instructions>示例</builtin-browser-instructions>\n"
  if (reopen && !rollback) {
    await editor.press("Control+End")
    await page.keyboard.insertText(example)
    await editor.press("Control+Home")
    await page.keyboard.insertText(browser)
  }
  if (reopen) {
    const value = await editor.inputValue()
    const next = await reopen()
    page = next
    await next.getByText(title, { exact: true }).first().click()
    const restored = next.locator(`[data-chat-thread-id="${threadId}"]`)
    await restored.getByRole("button", { name: "移除附件 ordered.png" }).waitFor()
    const restoredEditor = restored.locator("textarea.composer-textarea")
    assert.equal(await restoredEditor.inputValue(), value)
    await waitForPreflight(restored)
    await restored.getByRole("button", { name: "发送消息", exact: true }).click()
    console.log("A new Electron process recovered the editable text and its image position")
  } else await editor.press("Enter")
  const body = await waitForCall(requests, "C_LEFT_", "image-history").catch(async error => {
    const chat = page.locator(`[data-chat-thread-id="${threadId}"]`)
    console.error("Inline delivery state:", (await chat.innerText()).slice(-1600))
    throw error
  })
  assert.ok(Array.isArray(body))
  const image = body.findIndex(part => part.type === "image_url")
  assert.ok(image >= 0 && body.filter(part => part.type === "image_url").length === 1)
  assert.match(JSON.stringify(body.slice(0, image)), /C_LEFT_/)
  assert.match(JSON.stringify(rollback ? body.slice(0, image) : body.slice(image + 1)), /NEXT_RIGHT/)
  assert.doesNotMatch(JSON.stringify(body), /<attachment|<chat_image|cmb-figure-/)
  if (!rollback) {
    const current = page.locator(`[data-chat-thread-id="${threadId}"]`)
    const sent = current.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: "C_LEFT_" }).last()
    await sent.hover()
    await sent.getByRole("button", { name: "编辑后重新发送" }).click()
    const refilled = current.locator("textarea.composer-textarea")
    const typed = "C_LEFT_PASTED\nA\nBNEXT_RIGHT"
    assert.equal(await refilled.inputValue(), reopen ? browser + typed + example : typed)
    await refilled.fill("")
  }
  console.log(rollback ? "After switching off V2 writes, Electron sent a recovered ordered draft in legacy text/image order" :
    "Electron mixed paste preserves the caret and sends text, image and trailing text in order")
}

export async function verifyFileJobs(context) {
  await verifyLostHandoffReply(context)
  await verifyOrdinaryJobs(context)
  await verifyJobLifetime(context)
  await verifyProjectJobs(context)
  await verifyBotJobs(context)
}
