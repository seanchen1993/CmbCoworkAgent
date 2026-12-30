import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import AdmZip from "adm-zip"
import XLSX from "xlsx"
import { visualDocx } from "./document-attachment-fixtures.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"

export async function verifySelection(context) {
  const { page, workspacePath, png, requests } = context
  const { chat, editor, select, scope } = await setupChatFiles(context, "Automatic document previews")
  await editor.fill("PREVIOUS_AUTHORIZED_TURN")
  await editor.press("Enter")
  const answers = chat.getByText("Image history fixture completed.", { exact: true })
  await answers.first().waitFor({ timeout: 30000 })
  const before = requests.length
  const paths = []
  for (const side of ["FIRST", "SECOND"]) {
    const zip = new AdmZip(visualDocx(Array(2).fill(png)))
    const doc = "word/document.xml"
    const paragraph = text => "<w:p><w:r><w:t>" + text + "</w:t></w:r></w:p>"
    const content = zip.readAsText(doc).replace("</w:body>",
      paragraph(side + "_DOC_BODY_" + "x".repeat(2500)) +
      paragraph(side + "_TAIL_MARKER") + "</w:body>")
    zip.updateFile(doc, Buffer.from(content))
    await mkdir(join(workspacePath, side))
    const path = join(side, "report.docx")
    await writeFile(join(workspacePath, path), zip.toBuffer())
    paths.push(path)
  }
  await select(paths)
  await chat.getByRole("button", { name: "添加文件", exact: true }).click()
  const cards = chat.locator("[data-draft-attachment]")
  await cards.nth(1).locator("[data-file-card]").waitFor({ timeout: 25000 })
  const question = "比较两份文件 D42_QUERY"
  await editor.fill(question)
  const panel = page.locator("[data-attachment-preview]")
  for (const index of [0, 1]) {
    await cards.nth(index).locator("[data-file-card]").click()
    const own = index ? "SECOND" : "FIRST"
    const other = index ? "FIRST" : "SECOND"
    const doc = panel.getByRole("document", { name: "report.docx" })
    await doc.getByText(own + "_TAIL_MARKER", { exact: true }).waitFor()
    assert.ok((await doc.textContent()).includes(own + "_DOC_BODY_"))
    assert.ok(!(await doc.textContent()).includes(other + "_DOC_BODY_"))
    assert.equal(await doc.locator("img").count(), 2)
    await assertPreviewOnly(panel)
    if (index === 1 && process.env.ATTACHMENT_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "same-name-preview.png") })
    await panel.press("Escape")
    await panel.waitFor({ state: "hidden" })
  }
  assert.equal(requests.length, before)
  assert.equal(await editor.inputValue(), question)
  assert.equal(await cards.count(), 2)
  await editor.press("Enter")
  await answers.nth(1).waitFor({ timeout: 30000 })
  if (process.env.ATTACHMENT_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "same-name-sent.png") })
  const matching = requests.filter(r => JSON.stringify(r.messages).includes("D42_QUERY"))
  assert.equal(matching.length, 1)
  const sent = JSON.stringify(matching[0].messages)
  assert.match(sent, /FIRST_DOC_BODY_[\s\S]*FIRST_TAIL_MARKER[\s\S]*SECOND_DOC_BODY_[\s\S]*SECOND_TAIL_MARKER/)
  console.log("F01 same-name originals and default delivery verified against loopback HTTP")

  // Preview across a UTF-8 decoder boundary without changing the draft.
  const marker = "SEARCH_MATCH_🌏"
  const prefix = "SEARCH_HEAD\r\n".padEnd(32768 - 3, "x")
  await writeFile(join(workspacePath, "search.txt"), prefix + marker + "_SEARCH_TAIL")
  await select(["search.txt"])
  await chat.getByRole("button", { name: "添加文件", exact: true }).click()
  await cards.first().locator("[data-file-card]").click()
  await panel.getByText(/SEARCH_HEAD/).first().waitFor()
  assert.ok((await panel.textContent()).includes(marker + "_SEARCH_TAIL"))
  await assertPreviewOnly(panel)
  assert.equal(requests.filter(r => JSON.stringify(r.messages).includes("D42_QUERY")).length, 1)
  await panel.press("Escape")
  await panel.waitFor({ state: "hidden" })
  await editor.fill("D42_INDEX_HIT")
  await editor.press("Enter")
  await answers.nth(2).waitFor({ timeout: 30000 })
  const hitRequest = requests.filter(r => JSON.stringify(r.messages).includes("D42_INDEX_HIT"))
  assert.equal(hitRequest.length, 1)
  const hitMessages = JSON.stringify(hitRequest[0].messages)
  assert.match(hitMessages, /SEARCH_HEAD/)
  console.log("Cross-block text preview and default HTTP delivery verified")

  await writeFile(join(workspacePath, "guarded.txt"), "PRIVATE_TEXT_BODY")
  await select(["guarded.txt"])
  await chat.getByRole("button", { name: "添加文件", exact: true }).click()
  await cards.first().locator("[data-file-card]").waitFor()
  await editor.fill("D42_REDIRECT")
  await editor.press("Enter")
  const attempts = () => requests.filter(r => JSON.stringify(r.messages).includes("D42_REDIRECT"))
  // Dispatching already projects an unknown receipt before the HTTP server
  // sees a single byte. Synchronize on the server first, then await settlement.
  for (let i = 0; i < 300 && !attempts().length; ++i) await new Promise(resolve => setTimeout(resolve, 100))
  await page.waitForFunction(async id => {
    if ((await window.api.threads.get(id)).status !== "idle") return false
    const { messages } = await window.api.threads.getMessagesPage(id)
    return messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("D42_REDIRECT") &&
      m.attachmentDeliveryStatus === "unknown")
  }, scope.threadId, { timeout: 30000 })
  assert.equal(attempts().length, 1, "text-only input must not follow a redirect or retry")
  assert.match(JSON.stringify(attempts()[0].messages), /PRIVATE_TEXT_BODY/)
  const review = chat.getByRole("button", { name: "不重发，继续" })
  if (await review.isVisible()) await review.click()
  const followUp = async (target, id, question) => {
    const start = requests.length
    await target.fill(question)
    await target.press("Enter")
    const delivered = () => requests.slice(start).find(body => JSON.stringify(
      body.messages?.filter(m => m.role === "user").at(-1)?.content ?? "").includes(question))
    for (let i = 0; i < 300 && !delivered(); ++i) await new Promise(resolve => setTimeout(resolve, 100))
    assert.ok(delivered(), question + " must reach the loopback model")
    assert.doesNotMatch(JSON.stringify(delivered().messages), /D42_REDIRECT|PRIVATE_TEXT_BODY/)
    await page.waitForFunction(async id => (await window.api.threads.get(id)).status === "idle",
      id, { timeout: 30000 })
    return delivered()
  }
  await followUp(editor, scope.threadId, "D42_AFTER_FAILURE")
  await followUp(editor, scope.threadId, "D42_LATER_TURN")
  let boundary
  for (let i = 0; i < 60 && !boundary; i++) {
    const list = await page.evaluate(id => window.api.threads.listForkableCheckpoints(id), scope.threadId)
    boundary = list.find(item => item.isStableTurnBoundary &&
      item.lastUserMessagePreview?.includes("D42_AFTER_FAILURE"))?.checkpointId
    if (!boundary) await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.ok(boundary, "the authorized follow-up must be forkable")
  const fork = await page.evaluate(async ({ sourceThreadId, checkpointId }) => {
    const { thread } = await window.api.threads.fork({ sourceThreadId, checkpointId, title: "D42 fork after failure" })
    return thread.thread_id
  }, { sourceThreadId: scope.threadId, checkpointId: boundary })
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.locator('[data-sidebar-thread-id="' + fork + '"]:visible').first().click()
  const forkEditor = page.locator('[data-chat-thread-id="' + fork + '"] textarea.composer-textarea')
  const next = await followUp(forkEditor, fork, "D42_FORK_CHECK")
  assert.match(JSON.stringify(next.messages), /D42_AFTER_FAILURE/, "the fork must carry authorized history")
  assert.doesNotMatch(JSON.stringify(next.messages), /D42_LATER_TURN/)
  assert.equal(attempts().length, 1)
  console.log("Text-only 307 was not replayed in the source or its fork")
  await verifySheetRange(context)
}

async function assertPreviewOnly(panel) {
  assert.doesNotMatch(await panel.innerText(), /调整发送范围|核对末尾|选图|选段|表格选区|只发|恢复自动/)
  assert.equal(await panel.locator("select, textarea, input").count(), 0)
}

async function verifySheetRange(context) {
  const { page, workspacePath, requests } = context
  const { chat, editor, select } = await setupChatFiles(context, "F05 worksheet preview")
  const files = []
  for (const label of ["FIRST", "SECOND"]) {
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["F05_OTHER"]]), "Summary")
    const data = XLSX.utils.aoa_to_sheet([
      ["F05_OUTSIDE", label + "_F05_VALUE", "F05_COLUMN", 43, "F05_OUTSIDE"],
      ["F05_MERGE", "F05_MERGE", "F05_COLUMN", 3, "F05_OUTSIDE"],
      ["F05_OUTSIDE", "F05_ROW", "F05_COLUMN", 5, "F05_OUTSIDE"]
    ])
    data["!rows"] = [{}, {}, { hidden: true }]
    data["!cols"] = [{}, {}, { hidden: true }]
    data["!merges"] = [XLSX.utils.decode_range("A2:B2")]
    data.D1.f = "F05_FORMULA()"
    XLSX.utils.book_append_sheet(book, data, "Sales")
    const filename = label + "-sales.xlsx"
    await writeFile(join(workspacePath, filename), XLSX.write(book, { type: "buffer", bookType: "xlsx" }))
    files.push(filename)
  }
  const before = requests.length
  await select(files)
  await chat.getByRole("button", { name: "添加文件", exact: true }).click()
  const cards = chat.locator("[data-draft-attachment]")
  const panel = page.locator("[data-attachment-preview]")
  for (const index of [0, 1]) {
    await cards.nth(index).locator("[data-file-card]").click({ timeout: 25000 })
    await panel.getByText("F05_OTHER", { exact: true }).waitFor()
    await panel.getByRole("tab", { name: "Sales" }).click()
    await panel.getByText((index ? "SECOND" : "FIRST") + "_F05_VALUE", { exact: true }).waitFor()
    await assertPreviewOnly(panel)
    assert.doesNotMatch(await panel.innerText(), /F05_(COLUMN|ROW|FORMULA)|附件详情|额度/)
    await panel.getByRole("tab", { name: "Summary" }).click()
    await panel.getByText("F05_OTHER", { exact: true }).waitFor()
    if (index && process.env.ATTACHMENT_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "sheet-preview.png") })
    await panel.press("Escape")
    await panel.waitFor({ state: "hidden" })
  }
  assert.equal(requests.length, before)
  await editor.fill("F05_COMPARE")
  await editor.press("Enter")
  await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor({ timeout: 30000 })
  const sent = requests.slice(before).filter(r => JSON.stringify(r.messages).includes("F05_COMPARE"))
  assert.equal(sent.length, 1)
  const body = JSON.stringify(sent[0].messages)
  for (const marker of ["FIRST_F05_VALUE", "SECOND_F05_VALUE", "F05_OTHER", "Sales", "F05_OUTSIDE"])
    assert.ok(body.includes(marker), marker)
  assert.doesNotMatch(body, /F05_FORMULA/)
  console.log("F05 switching tabs did not restrict automatic workbook delivery verified against loopback HTTP")
}
