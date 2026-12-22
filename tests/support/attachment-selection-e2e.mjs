import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import AdmZip from "adm-zip"
import XLSX from "xlsx"
import { visualDocx } from "./document-attachment-fixtures.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"

export async function verifySelection(context) {
  const { page, workspacePath, png, requests } = context
  const { chat, editor, select, scope } = await setupChatFiles(context, "D4.2 attachment selection")
  await editor.fill("PREVIOUS_OUT_OF_SCOPE")
  await editor.press("Enter")
  const answers = chat.getByText("Image history fixture completed.", { exact: true })
  await answers.first().waitFor({ timeout: 30000 })
  const before = requests.length
  const paths = []
  for (const side of ["FIRST", "SECOND"]) {
    const zip = new AdmZip(visualDocx(Array(18).fill(png)))
    const doc = "word/document.xml"
    const paragraph = text => "<w:p><w:r><w:t>" + text + "</w:t></w:r></w:p>"
    const content = zip.readAsText(doc).replace("</w:body>",
      paragraph(side + "_HIDDEN_BODY_" + "x".repeat(98000)) +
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
  const question = "第二份最后一段是什么 D42_QUERY"
  await editor.fill("[coordinator] " + question)
  const panel = page.locator("[data-attachment-preview]")
  for (const index of [0, 1]) {
    await cards.nth(index).locator("[data-file-card]").click()
    await panel.getByRole("button", { name: "调整发送范围", expanded: false }).click()
    await panel.getByRole("button", { name: "开头与末尾", exact: true }).click()
    await panel.getByText((index ? "SECOND" : "FIRST") + "_TAIL_MARKER", { exact: true }).waitFor()
    const button = panel.getByRole("button", { name: index ? "只发末尾这段" : "只发开头这段" })
    await button.click()
    await panel.locator('button[aria-pressed="true"]').filter({
      hasText: index ? "只发末尾这段" : "只发开头这段"
    }).waitFor()
    if (index === 1 && process.env.ATTACHMENT_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "selection.png") })
    await button.press("Escape")
    await panel.waitFor({ state: "hidden" })
  }
  assert.equal(requests.length, before)
  await editor.press("Enter")
  await page.getByText(/Agent Team 无法隔离以往的协作记录/).first().waitFor()
  assert.ok((await editor.inputValue()).includes("[coordinator] " + question))
  assert.equal(await cards.count(), 2)
  assert.equal(requests.length, before, "restricted coordinator turn must not contact the model")
  await editor.fill(question)
  await editor.press("Enter")
  await answers.nth(1).waitFor({ timeout: 30000 })
  if (process.env.ATTACHMENT_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "selection-sent.png") })
  const matching = requests.filter(r => JSON.stringify(r.messages).includes("D42_QUERY"))
  assert.equal(matching.length, 1)
  const sent = JSON.stringify(matching[0].messages)
  assert.match(sent, /SECOND_TAIL_MARKER/)
  assert.doesNotMatch(sent, /PREVIOUS_OUT_OF_SCOPE|FIRST_TAIL_MARKER|HIDDEN_BODY|image_url|base64,/)
  console.log("F01 local same-name selection verified against loopback HTTP")

  // Beyond the saved preview and across a UTF-8 decoder block. Only the hit,
  // not its neighbours, should reach the recipient or the saved user turn.
  const marker = "SEARCH_MATCH_🌏"
  const prefix = "SEARCH_HEAD_PRIVATE\r\n".padEnd(33 * 32768 - 3, "x")
  await writeFile(join(workspacePath, "search.txt"), prefix + marker + "_SEARCH_TAIL_PRIVATE")
  await select(["search.txt"])
  await chat.getByRole("button", { name: "添加文件", exact: true }).click()
  await cards.first().locator("[data-file-card]").click()
  await panel.getByRole("button", { name: "调整发送范围", expanded: false }).click()
  await panel.getByRole("button", { name: "查找选段", exact: true }).click()
  const query = panel.getByRole("searchbox", { name: "查找已提取正文" })
  await query.fill(marker)
  await query.press("Enter")
  await panel.getByText(/命中位置 · 第 2 行/).waitFor()
  const selection = panel.getByRole("button", {
    name: "只发选段（第 " + (prefix.length + 1) + "–" + (prefix.length + marker.length) + " 字符）"
  })
  await selection.click()
  await panel.getByText(/仅发查找选段/).waitFor()
  await selection.press("Escape")
  await panel.waitFor({ state: "hidden" })
  await editor.fill("D42_INDEX_HIT")
  await editor.press("Enter")
  await answers.nth(2).waitFor({ timeout: 30000 })
  const hitRequest = requests.filter(r => JSON.stringify(r.messages).includes("D42_INDEX_HIT"))
  assert.equal(hitRequest.length, 1)
  const hitMessages = JSON.stringify(hitRequest[0].messages)
  assert.ok(hitMessages.includes(marker))
  assert.doesNotMatch(hitMessages, /SEARCH_HEAD_PRIVATE|SEARCH_TAIL_PRIVATE|xxxxSEARCH_MATCH|image_url/)
  console.log("Cross-block search and selected text verified against loopback HTTP")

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

async function verifySheetRange(context) {
  const { page, workspacePath, requests } = context
  const { chat, editor, select } = await setupChatFiles(context, "F05 worksheet selection")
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
    await panel.getByRole("button", { name: "调整发送范围", expanded: false }).click()
    await panel.getByRole("button", { name: "表格选区", exact: true }).click()
    await panel.getByLabel("工作表和可选范围").selectOption("2")
    const input = panel.getByLabel("单元格或矩形范围")
    const confirm = panel.getByRole("button", { name: "只发此范围", exact: true })
    const hint = panel.getByText("点击“只发此范围”后，新选区才会生效。", { exact: true })
    await hint.waitFor()
    assert.doesNotMatch(await panel.innerText(), /上方显示|附件详情|额度/)
    await input.fill("B1:F3")
    await panel.getByText(/超出可核对的工作表范围/).waitFor()
    assert.ok(await confirm.isDisabled())
    await input.fill("B1:D3")
    await panel.locator("pre").filter({ hasText: "_F05_VALUE" }).waitFor()
    await confirm.click()
    await panel.getByRole("button", { name: "已选择此范围" }).waitFor()
    await hint.waitFor({ state: "hidden" })
    if (index && process.env.ATTACHMENT_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "sheet-range.png") })
    await input.press("Escape")
    await panel.waitFor({ state: "hidden" })
  }
  assert.equal(requests.length, before)
  await editor.fill("F05_COMPARE")
  await editor.press("Enter")
  await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor({ timeout: 30000 })
  const sent = requests.slice(before).filter(r => JSON.stringify(r.messages).includes("F05_COMPARE"))
  assert.equal(sent.length, 1)
  const body = JSON.stringify(sent[0].messages)
  for (const marker of ["FIRST_F05_VALUE", "SECOND_F05_VALUE", "B1:D3", "Sales", "公式缓存"])
    assert.ok(body.includes(marker), marker)
  assert.doesNotMatch(body, /F05_(OTHER|COLUMN|ROW|FORMULA|OUTSIDE|MERGE)/)
  console.log("F05 worksheet rectangles verified against loopback HTTP")
}
