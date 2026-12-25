import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import sharp from "sharp"
import { seedLegacy, verifyLegacy, verifyPartial } from "./archive-regression.mjs"
import { writeFile, unlink } from "node:fs/promises"
import { join } from "node:path"
import { verifyLongReview } from "./document-review-e2e.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"
import { dispatchFiles, waitForPreflight } from "./file-jobs-e2e.mjs"
import { mixedWordDrawings, visualDocx, visualPptx } from "./document-attachment-fixtures.mjs"

export async function verifyBlueFigure(url) {
  if (typeof url !== "string") url = await url.evaluate(async node => {
    await node.decode()
    if (!node.src.startsWith("blob:")) return node.src
    const blob = await (await fetch(node.src)).blob()
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = reject
      reader.readAsDataURL(blob)
    })
  })
  assert.match(url, /^data:image\/webp;base64,/)
  const data = Buffer.from(url.split(",")[1], "base64")
  const { channels } = await sharp(data).stats()
  // WebP is lossy. Every pixel of the fourth image must still be blue.
  const [red, green, blue] = channels
  assert.ok(red.max < 20 && green.max < 20 && blue.min > 235, "Expected blue Word figure 4")
  return channels.slice(0, 3).map((channel) => Math.round(channel.mean))
}

export function verifySingleBlueRequest({ model, messages }) {
  assert.equal(model, "image-history")
  assert.equal(JSON.stringify(messages).match(/data:image/g)?.length, 1)
  const content = messages.findLast((message) => message.role === "user").content
  const images = content.filter((part) => part.type === "image_url")
  assert.equal(images.length, 1)
  return verifyBlueFigure(images[0].image_url.url)
}

export async function verifyWordSelection(context, word, add, send, capture) {
  const { page, requests } = context
  const { chat, editor } = context.selectionTarget ?? await setupChatFiles(context, "D6 Word preview")
  const before = requests.length
  const start = performance.now()
  await add(editor, chat, "mixed.docx", word)
  if (!process.argv.includes("--demand")) await waitForPreflight(chat)
  const ready = performance.now()
  await chat.getByRole("button", { name: "预览文档 mixed.docx", exact: true }).click()
  const draft = page.locator("[data-attachment-preview]")
  const fourth = draft.locator('[data-draft-figure][aria-label="第 4 张图片"]')
  await fourth.scrollIntoViewIfNeeded()
  await fourth.locator("img").waitFor()
  const preview = performance.now()
  assert.equal(await draft.locator("figcaption, article [data-chat-search-text]").count(), 0)
  assert.doesNotMatch(await draft.locator("article").textContent(), /mixed\.docx/)
  assert.match(await draft.innerText(), /Row 1[\s\S]*Row 2[\s\S]*Row 3[\s\S]*Row 4/)
  const expanding = performance.now()
  await fourth.getByRole("button", { name: "预览图片 mixed.docx · 第 4 张", exact: true }).click()
  const full = page.getByRole("dialog", { name: "mixed.docx", exact: true })
  await full.locator("img").waitFor()
  const enlarged = performance.now()
  await verifyBlueFigure(full.locator("img"))
  await page.keyboard.press("Escape")
  await full.waitFor({ state: "hidden" })

  assert.doesNotMatch(await draft.innerText(), /调整发送范围|核对末尾|选图|选段|表格选区|只发|恢复自动/)
  assert.equal(await draft.locator("select, textarea, input").count(), 0)
  const rgb = await verifyBlueFigure(fourth.locator("img"))
  await capture("ordinary-word-preview")
  await draft.press("Escape")
  await draft.waitFor({ state: "hidden" })
  assert.equal(requests.length, before, "Preview contacted the model")

  const calls = await send(editor, "D6_DEFAULT")
  assert.equal(calls.length, 1)
  const raw = JSON.stringify(calls[0].messages)
  assert.match(raw, /mixed\.docx/)
  assert.doesNotMatch(raw, /data:image/)
  assert.equal(calls[0].tools.some(t => t.function.name === "read_attachment_text"), !!context.bot)
  assert.ok(calls[0].tools.some(t => t.function.name === "view_attachment_image"))
  if (process.argv.includes("--demand")) assert.doesNotMatch(raw, /Row [1-4]/)
  else assert.match(raw, /originalImageCount\\?":4/)

  const opening = performance.now()
  await chat.getByRole("button", { name: /预览文档 mixed\.docx/ }).click()
  const book = page.locator("[data-sent-document]")
  const figure = book.locator('[data-draft-figure][aria-label="第 4 张图片"]')
  await figure.locator("img").waitFor()
  const history = performance.now()
  await book.locator('[data-draft-figure][aria-label="第 1 张图片"] img').waitFor()
  assert.equal(await book.locator("figcaption, article [data-chat-search-text]").count(), 0)
  assert.match(await book.innerText(), /Row 1[\s\S]*Row 4/)
  await verifyBlueFigure(figure.locator("img"))
  await capture("ordinary-word-history")
  const uploadedImage = figure.getByRole("button")
  assert.equal(await uploadedImage.getAttribute("aria-label"),
    "预览图片 mixed.docx · 第 4 张")
  await uploadedImage.press("Escape")
  await book.waitFor({ state: "hidden" })
  console.log(
    context.bot ? "R3 W02 Bot Word" : context.selectionTarget ? "R2 W02 project Word" : "R0 W02 P00 ordinary Word",
    JSON.stringify({
      bytes: word.length,
      sha256: createHash("sha256").update(word).digest("hex"),
      rgb,
      addMs: Math.round(ready - start),
      previewMs: Math.round(preview - ready),
      fullMs: Math.round(enlarged - expanding),
      historyMs: Math.round(history - opening)
    })
  )
}

export function answerQuestion(body, response) {
  const latest = body.messages.findLastIndex((m) =>
    m.role === "user" && !String(m.content).startsWith("<bot_reply_reminder>"))
  const question = JSON.stringify(body.messages[latest])
    .match(/D6_[A-Z]+/g)?.at(-1) ?? "D6_EMPTY"
  const replies = body.messages.slice(latest + 1).filter(m => m.role === "tool")
  if (question === "D6_HOLD" && process.argv.includes("--stress")) return
  const room = question.startsWith("D6_ROOM")
  const peer = room && JSON.stringify(body.messages[latest]).includes("ACCEPTED_" + question)
  const publish = room ? !peer && replies.length === (body.model === "plain" ? 0 : 1)
    : question === "D6_GROUPBATCH" && replies.length === 2
  const image = question === "D6_IMAGE" || question === "D6_FOURTH"
  const name = publish
    ? "bot_send_message"
    : image
      ? "view_attachment_image"
      : "read_attachment_text"
  const nine = ["D6_PRIVATEBATCH", "D6_GROUPBATCH"].includes(question)
  const call =
    (publish || replies.length === 0) &&
    body.tools?.some((t) => t.function?.name === name) &&
    (room || nine || image || ["D6_SEARCH", "D6_TAIL", "D6_STRUCTURE"].includes(question))
  const args = publish
    ? { content: "ACCEPTED_" + question + "_" + body.model }
    : nine
      ? { position: 8, op: "tail" }
      : image
        ? { position: 1, figureId: question === "D6_FOURTH" ? 4 : 1 }
        : question === "D6_ROOMBATCH" ? { position: 8, op: "tail" }
        : room || question === "D6_STRUCTURE" ? { position: 1, op: "structure" }
        : question === "D6_SEARCH"
          ? { position: 1, op: "search", query: "MATCH_VERY_LATE" }
          : { position: 1, op: "tail" }
  const base = { id: crypto.randomUUID(), model: body.model, created: 1 }
  const message = call
    ? {
        role: "assistant",
        tool_calls: (nine && !publish ? [args, { position: 9, op: "directory" }] : [args]).map(input => ({
          id: crypto.randomUUID(),
          type: "function",
          function: { name, arguments: JSON.stringify(input) }
        }))
      }
    : { role: "assistant", content: peer ? "(pass)" : "ACCEPTED_" + question }
  const finish = call ? "tool_calls" : "stop"
  if (!call && process.argv.includes("--stress"))
    Object.defineProperty(body, "answerTime", { value: Date.now() })
  if (body.stream) {
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    const delta = call
      ? { role: "assistant", tool_calls: message.tool_calls.map((tool, index) => ({ index, ...tool })) }
      : message
    for (const [part, reason] of [
      [delta, null],
      [{}, finish]
    ]) {
      response.write(
        "data: " +
          JSON.stringify({
            ...base,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: part, finish_reason: reason }]
          }) +
          "\n\n"
      )
    }
    response.end("data: [DONE]\n\n")
  } else {
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: finish }]
      })
    )
  }
}

export async function verifyDesktopQa(context) {
  let { page, app } = context
  const { png, workspacePath, requests, baseUrl } = context
  const button = (name) =>
    page.getByRole("button", { name, exact: true }).filter({ visible: true }).first()
  const blockedCards = []
  const capture = async (name) => {
    const dir = process.env.ATTACHMENT_SCREENSHOTS
    if (!dir && name !== "ordinary-info") return
    const size = page.viewportSize()
    try {
      for (const width of [1280, 900]) {
        await page.setViewportSize({ width, height: 740 })
        await page.mouse.move(1, 1)
        await page.waitForTimeout(350)
        if (dir) {
          await page.screenshot({ path: join(dir, name + "-" + width + ".png"), animations: "disabled" })
        }
        if (name === "private-ready") {
          const height = await page.locator(".bot-personal-header:visible").evaluate(header => ({
            expected: Math.ceil(header.getBoundingClientRect().height),
            actual: parseFloat(header.parentElement.style.getPropertyValue("--chat-floating-header-height"))
          }))
          assert.ok(height.expected > 0)
          assert.equal(height.actual, height.expected)
          console.log("Bot floating header", width, height.actual)
        }
        if (name === "ordinary-info") {
          const link = button("关联为 Bot 任务")
          const card = page.locator('[data-file-card][aria-label*="fourteen.docx"]:visible').first()
          await card.waitFor()
          const rect = await link.boundingBox()
          assert.ok(rect, "Missing task link control")
          const hit = await card.evaluate((node, rect) => {
            const box = node.getBoundingClientRect()
            const x = Math.max(rect.x, box.x), y = Math.max(rect.y, box.y)
            const w = Math.min(rect.x + rect.width, box.right) - x
            const h = Math.min(rect.y + rect.height, box.bottom) - y
            if (w <= 0 || h <= 0) return null
            const top = document.elementFromPoint(x + w / 2, y + h / 2)
            return { x, y, w, h, hit: top?.closest("button")?.textContent?.trim(), card: node.contains(top) }
          }, rect)
          console.log("Sent card hit test", width, JSON.stringify(hit))
          if (hit && !hit.card) blockedCards.push({ width, ...hit })
          // Exercise the area previously covered by the task link, not just the card centre.
          if (!hit && width === 900) {
            assert.ok(await card.evaluate(node => {
              const box = node.getBoundingClientRect()
              return node.contains(document.elementFromPoint(box.left + 24, box.top + 13))
            }), "Card is clipped before Playwright can scroll it into view")
            const label = page.getByText("仅发文件名和大小", { exact: true }).first()
            assert.equal(await label.evaluate(el => {
              const range = document.createRange()
              range.selectNodeContents(el)
              return range.getClientRects().length
            }), 1, "File information label wraps at 900px")
            await card.click({ position: { x: 24, y: 13 }, timeout: 5000 })
            await book.getByRole("button", { name: "查找正文" }).press("Escape", { timeout: 5000 })
            await book.waitFor({ state: "hidden", timeout: 5000 })
          }
        }
        if (name === "project-history") {
          const box = await page.locator("textarea.composer-textarea:visible").last().boundingBox()
          assert.ok(box && box.width >= 165, "Preview crowded out project input at " + width)
        }
        if (name.endsWith("-ready") || name === "project-mixed") {
          const editor = page.locator("textarea.composer-textarea:visible, .bot-group-editor:visible").last()
          const box = await editor.boundingBox()
          assert.ok(box && box.width >= 135, name + " composer at " + width)
          const send = page.locator('form button[type="submit"]:visible').last()
          await send.click({ trial: true, timeout: 5000 })
        }
      }
    } finally {
      if (size) await page.setViewportSize(size)
    }
  }
  const expectQuiet = async (root) => {
    const status = await waitForPreflight(root)
    assert.equal(await status.textContent(), "")
    assert.equal(await status.isVisible(), false)
  }
  const add = async (editor, root, name, bytes) => {
    await dispatchFiles(page, editor, [[name, Array.from(bytes)]])
    await root.getByRole("button", { name: "移除附件 " + name }).waitFor({ timeout: 20000 })
    assert.equal(await page.getByRole("button", { name: "附件问答", exact: true }).count(), 0)
  }
  const send = async (editor, question, expected) => {
    const n = requests.length
    await editor.fill(question)
    // A restored thread can already show its messages while the stream is still starting.
    await editor.locator("xpath=ancestor::form[1]").getByRole("button", {
      name: "发送消息", exact: true
    }).click({ trial: true, timeout: 12000 })
    await editor.press("Enter")
    try {
      await page
        .getByText("ACCEPTED_" + question.match(/D6_[A-Z]+/)[0], { exact: true })
        .last()
        .waitFor({ timeout: 30000 })
    } catch (e) {
      console.log(
        "Missing response",
        question,
        requests.length - n,
        (await page.locator("body").innerText()).slice(-560)
      )
      throw e
    }
    const sent = requests
      .slice(n)
      .filter((r) =>
        JSON.stringify(r.messages?.filter((m) => m.role === "user").at(-1))
          .includes(JSON.stringify(question).slice(1, -1))
      )
    console.log(
      question,
      sent.map((r) => [
        r.model,
        r.stream,
        r.tools?.map((t) => t.function?.name).filter((n) => n?.includes("attachment"))
      ])
    )
    assert.ok(sent.length)
    const first = JSON.stringify(sent[0].messages)
    if (question === "D6_MIXED") {
      assert.equal(first.match(/data:image/g)?.length, 1, "Only the standalone PNG is sent")
      assert.match(first, /独立图片/)
      assert.doesNotMatch(first, /FINAL_MARK_582/)
    } else assert.doesNotMatch(first, /data:image|FINAL_MARK_582/)
    if (["D6_AFTER", "D6_INFO", "D6_FENCE"].includes(question)) {
      assert.doesNotMatch(first, /imageCount/)
      assert.ok(
        !sent[0].tools?.some((tool) =>
          ["read_attachment_text", "view_attachment_image"].includes(tool.function?.name)
        )
      )
    } else assert.ok(first.includes("imageCount"), "Missing document directory")
    const last = sent.at(-1).messages
    if (expected)
      assert.ok(
        expected.test(
          JSON.stringify(question === "D6_SEARCH" ? last.filter((m) => m.role === "tool") : last)
        ),
        JSON.stringify(last.at(-1)).slice(-340)
      )
    return sent
  }
  await page.setViewportSize({ width: 1280, height: 780 })
  if (process.platform === "win32") await page.evaluate(() => window.api.sandbox.setMode("none"))
  const { chat, editor, select, scope } = await setupChatFiles(context, "D6 chat")
  await capture("ordinary-empty")
  await add(editor, chat, "slides.pptx", visualPptx(png))
  await waitForPreflight(chat)
  await chat.getByText("幻灯片使用嵌入原图，可能包含裁剪区域之外的内容。", { exact: true })
    .waitFor({ timeout: 12000 })
  assert.equal(await chat.getByText("幻灯片原图可能包含被裁掉的内容").count(), 0)
  await capture("ordinary-slides")
  await chat.getByRole("button", { name: "移除附件 slides.pptx" }).click()
  const original = join(workspacePath, "long.txt")
  await writeFile(original, "HEADER\n" + "x".repeat(2200000) + "MATCH_VERY_LATE\nFINAL_MARK_582")
  await select(["long.txt"])
  await chat.getByRole("button", { name: "添加文件", exact: true }).click()
  await chat.getByRole("button", { name: "移除附件 long.txt" }).waitFor()
  await waitForPreflight(chat)
  assert.doesNotMatch(await chat.innerText(), /仅发送部分正文|部分正文不会随消息发送/)
  const sent = await send(editor, "D6_SEARCH")
  assert.equal(sent.length, 1)
  assert.doesNotMatch(JSON.stringify(sent[0].tools), /read_attachment_text/)
  assert.doesNotMatch(JSON.stringify(sent[0].messages), /MATCH_VERY_LATE/)
  await chat.getByRole("button", { name: "预览文档 long.txt" }).click()
  const preview = page.locator("[data-sent-document]")
  const search = preview.getByRole("button", { name: "查找正文" })
  await search.waitFor()
  await preview.locator("[data-draft-document-body]").waitFor()
  assert.doesNotMatch(await preview.innerText(), /所选范围|按额度|已保留|追问|模型|投递|首轮/)
  await search.press("Escape")
  await preview.waitFor({ state: "hidden" })
  const addFile = chat.getByRole("button", { name: "添加文件", exact: true })
  await addFile.hover()
  assert.equal(await page.getByText("会话附件", { exact: true }).count(), 0)
  const openArchive = async () => {
    await button("更多会话设置").click()
    const summary = page.locator("summary").filter({ hasText: "会话附件" })
    await summary.waitFor({ timeout: 5000 })
    assert.equal(await page.getByTestId("attachment-qa-record").count(), 0)
    await summary.click()
  }
  await openArchive()
  const archive = page.getByTestId("attachment-qa-record")
  await archive.getByText("long.txt").waitFor()
  assert.match(await archive.innerText(), /本机已保存 · \d[\s\S]*到期/)
  assert.doesNotMatch(await archive.innerText(), /custom:|自动文档|当前会话/)
  if (process.env.ATTACHMENT_SCREENSHOTS) await archive.locator("xpath=ancestor::details").screenshot({
    path: join(process.env.ATTACHMENT_SCREENSHOTS, "archive.png")
  })
  await page.keyboard.press("Escape")
  await unlink(original)
  let checkLegacy
  app = await context.restart(path => { checkLegacy = seedLegacy(path, scope.threadId) })
  page = await app.firstWindow()
  await page.setViewportSize({ width: 1280, height: 780 })
  await page
    .locator('[data-sidebar-thread-id="' + scope.threadId + '"]:visible')
    .first()
    .click()
  const reopened = page.locator(
    '[data-chat-thread-id="' + scope.threadId + '"] textarea.composer-textarea'
  )
  // The editor can mount before the previous turn and draft finish restoring.
  await page.locator('[data-chat-thread-id="' + scope.threadId + '"]')
    .getByText("ACCEPTED_D6_SEARCH", { exact: true }).waitFor()
  await send(reopened, '<attachment filename="x">示例</attachment> D6_LITERAL')
  const tail = await send(reopened, "D6_TAIL")
  assert.equal(tail.length, 1)
  assert.doesNotMatch(JSON.stringify(tail[0].tools), /read_attachment_text/)
  await openArchive()
  await verifyLegacy(page, button, checkLegacy, capture)
  await button("删除本机原件").click()
  await button("取消").click()
  await button("删除本机原件").click()
  await button("确认删除本机原件").click()
  await page.getByText("暂无本机保存的附件").waitFor()
  await page.keyboard.press("Escape")
  await send(reopened, "D6_AFTER")
  const beforeRemovedReview = requests.length
  await reopened.fill("刚才文件结尾的编号是什么？")
  await reopened.press("Enter")
  await page.getByText(/无法继续读取原件/).first().waitFor({ timeout: 12000 })
  assert.ok(!requests.slice(beforeRemovedReview).some(r => JSON.stringify(r.messages).includes("刚才文件结尾的编号是什么")))
  await page.getByRole("button", { name: "Dismiss error" }).click()
  await page.getByText(/无法继续读取原件/).first().waitFor({ state: "hidden" })
  await reopened.fill("请核对附件 1 全文")
  await reopened.press("Enter")
  // Loss of access says nothing about how much text was already delivered.
  await page.getByText("无法继续读取原件。如需核对全文，请重新添加文件或按章节发送。")
    .first().waitFor({ timeout: 12000 })
  assert.ok(!requests.slice(beforeRemovedReview).some(r => JSON.stringify(r.messages).includes("请核对附件 1 全文")))
  console.log("Explicit review of removed document stopped before model delivery")
  await page.evaluate(
    async (baseUrl) =>
      window.api.models.setCustomConfig({
        id: "qa-text",
        name: "Text QA",
        baseUrl,
        model: "qa-text",
        apiKey: "test",
        inputModalities: ["text"],
        maxTokens: 64000,
        maxOutputTokens: 2048
      }),
    baseUrl
  )
  const text = await setupChatFiles({ ...context, app, page }, "D6 text", "custom:qa-text")
  await add(text.editor, text.chat, "fourteen.docx", visualDocx(Array(14).fill(png)))
  await expectQuiet(text.chat)
  await capture("ordinary-ready")
  await text.chat.getByRole("button", { name: "预览文档 fourteen.docx" }).click()
  const draft = page.locator("[data-attachment-preview]")
  await draft.locator("[data-draft-document-body]").waitFor()
  assert.doesNotMatch(await draft.innerText(), /额度|首轮|输入框上方|附件详情/)
  await capture("ordinary-preview")
  await draft.press("Escape")
  await draft.waitFor({ state: "hidden" })
  const count = await send(text.editor, "有多少张图片 D6_COUNT")
  assert.equal(count[0].model, "qa-text")
  assert.match(JSON.stringify(count[0].messages), /imageCount\\?":14/)
  assert.ok(!count[0].tools.some((t) => t.function?.name === "view_attachment_image"))
  // Automatic image omission is a model policy, not a change to the local preview.
  await text.chat.getByRole("button", { name: /预览文档 fourteen\.docx/ }).click()
  const book = page.locator("[data-sent-document]")
  const figures = book.locator("[data-draft-figure]")
  await figures.nth(13).waitFor({ state: "attached", timeout: 10000 })
  assert.equal(await figures.count(), 14)
  for (const index of [0, 13]) {
    await figures.nth(index).scrollIntoViewIfNeeded()
    await figures.nth(index).locator("img").waitFor({ timeout: 10000 })
  }
  await capture("ordinary-history")
  await book.getByRole("button", { name: "查找正文" }).press("Escape")
  await book.waitFor({ state: "hidden" })
  await add(text.editor, text.chat, "unknown.dat", Buffer.from([0, 255, 0, 129]))
  await capture("ordinary-info")
  await send(text.editor, "D6_INFO")
  await send(text.editor, "D6_FENCE")
  const red = await sharp({
    create: { width: 12, height: 6, channels: 3, background: "red" }
  })
    .png()
    .toBuffer()
  const word = mixedWordDrawings(red, png)
  await add(text.editor, text.chat, "mixed.docx", word)
  await text.chat.getByText(/原文 4 张图，2 张未读取/).first().waitFor()
  const [drawingRequest] = await send(text.editor, "有几张图，第 2 张是什么 D6_DRAWINGS")
  assert.match(JSON.stringify(drawingRequest.messages), /originalImageCount\\?":4/)
  assert.match(JSON.stringify(drawingRequest.messages), /figureId\\?":2,\\?"reason\\?":\\?"EMF/)
  await text.chat.getByRole("button", { name: /预览文档 mixed\.docx/ }).click()
  await book.locator('[data-draft-figure][aria-label="第 4 张图片"]').waitFor({ state: "attached" })
  assert.match(await book.innerText(), /暂不支持预览此 EMF 图片/)
  await book.getByRole("button", { name: "查找正文" }).press("Escape")
  await book.waitFor({ state: "hidden" })

  const names = Array.from({ length: 9 }, (_, i) => "batch-" + (i + 1) + ".txt")
  await dispatchFiles(page, text.editor, names.map((name, i) => [name, "BATCH_FILE_" + (i + 1)]))
  await text.chat.getByRole("button", { name: "移除附件 batch-9.txt" }).waitFor()
  await text.chat.locator("[data-attachment-preflight]").getByText(/第 9 份「batch-9.txt」/).waitFor()
  const [batch] = await send(text.editor, "D6_BATCH")
  assert.match(JSON.stringify(batch.messages.at(-1)), /BATCH_FILE_9/)
  await openArchive()
  const saved = page.getByTestId("attachment-qa-record").filter({ hasText: "batch-1.txt" })
  await saved.waitFor({ timeout: 5000 })
  const savedNames = await saved.innerText()
  for (const name of names.slice(0, 8)) assert.ok(savedNames.includes(name))
  assert.ok(!savedNames.includes(names[8]))
  await page.keyboard.press("Escape")
  console.log("Nine documents: direct ninth and retained first eight verified")
  await verifyLongReview(page, text.chat, text.editor, "ORDINARY")
  await verifyWordSelection({ ...context, app, page }, word, add, send, capture)
  // Exercise a separate automatic thread with no preview reads before restart.
  const automatic = await setupChatFiles({ ...context, app, page }, "D6 Word automatic")
  await add(automatic.editor, automatic.chat, "mixed.docx", word)
  await waitForPreflight(automatic.chat)
  await send(automatic.editor, "D6_AUTOWORD", /originalImageCount\\?":4/)
  const id = automatic.scope.threadId
  await page.waitForFunction(async (id) => (await window.api.threads.get(id)).status === "idle", id)
  app = await context.restart()
  page = await app.firstWindow()
  await page.setViewportSize({ width: 1280, height: 780 })
  await page
    .locator('[data-sidebar-thread-id="' + id + '"]:visible')
    .first()
    .click()
  const restored = page.locator('[data-chat-thread-id="' + id + '"]')
  await restored.getByText("ACCEPTED_D6_AUTOWORD", { exact: true }).waitFor()
  const followUp = await send(
    restored.locator("textarea.composer-textarea"),
    "刚才文件第 4 张图是什么 D6_FOURTH",
    /按需读取的文档内嵌图 4/
  )
  assert.equal(followUp.length, 2)
  const tool = followUp[1].messages.findLast((message) => message.tool_calls?.length).tool_calls[0]
  assert.equal(tool.function.name, "view_attachment_image")
  assert.deepEqual(JSON.parse(tool.function.arguments), { position: 1, figureId: 4 })
  console.log("R0 W02 automatic Word after restart RGB", await verifySingleBlueRequest(followUp[1]))
  const mixed = visualDocx([png])
  const threads = await page.evaluate(async (workspacePath) => {
    const result = []
    for (const metadata of [
      { harnessProjectSession: { projectId: "image-regression", kind: "chat" } },
      { harnessProjectSession: { projectId: "image-regression", kind: "chat" } },
      {
        harnessFeature: {
          projectId: "feature-image-regression",
          slug: "image-feature",
          source: "harness"
        }
      }
    ]) {
      const title = "D6 Project " + result.length
      const row = await window.api.threads.create({
        title,
        workspacePath,
        ...metadata,
        model: "custom:image-history"
      })
      result.push({ title, id: row.thread_id })
    }
    return result
  }, workspacePath)
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByRole("tab", { name: "项目模式" }).click()
  await button("知道了，不再提示")
    .click({ timeout: 3000 })
    .catch(() => {})
  for (const thread of threads) {
    await page.getByText(thread.title, { exact: true }).first().click()
    const root = page.locator('[data-chat-thread-id="' + thread.id + '"]')
    const editor = root.locator("textarea.composer-textarea")
    await editor.waitFor()
    const view = thread === threads[2] ? "feature" : "project"
    await capture(view + "-empty")
    if (thread === threads[1]) await verifyLongReview(page, root, editor, "PROJECT")
    await add(editor, root, "mixed.docx", mixed)
    await expectQuiet(root)
    if (thread === threads[0]) {
      // Queue consumption discards draft ownership before the sent row is created.
      await add(editor, root, "standalone.png", png)
      await waitForPreflight(root)
      await capture("project-mixed")
      await send(editor, "D6_MIXED")
      await root.getByRole("button", { name: /预览文档 mixed\.docx/ }).click()
      await page.locator("[data-sent-document] [data-draft-figure] img").first().waitFor()
      await capture("project-history")
      await page.locator("[data-sent-document]").getByRole("button", { name: "查找正文" }).press("Escape")
      await page.locator("[data-sent-document]").waitFor({ state: "hidden" })
      continue
    }
    await capture(view + "-ready")
    await send(editor, "D6_IMAGE", /data:image\/webp;base64/)
    await capture(view + "-sent")
  }
  const [a] = await page.evaluate(async (baseUrl) => {
    const api = window.api
    await api.models.setCustomConfig({
      id: "qa-text",
      name: "Text QA",
      baseUrl,
      model: "qa-text",
      apiKey: "test",
      inputModalities: ["text"],
      maxTokens: 64000,
      maxOutputTokens: 2048
    })
    const make = (name, modelRef) =>
      api.bots.create({
        name,
        modelRef,
        instructions: "Review file",
        color: "#336699",
        memoryMode: "disabled"
      })
    const a = await make("QA visual", "custom:image-history"),
      b = await make("QA plain", "custom:qa-text")
    await api.bots.saveGroup({ name: "QA Room", memberIds: [a.id, b.id] })
    return [a, b]
  }, baseUrl)
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText("Bots", { exact: true }).first().click()
  await button("QA visual").click()
  const root = page.locator('[data-chat-surface="bot"][data-chat-thread-id="' + a.threadId + '"]')
  const box = root.locator('[role="textbox"][contenteditable="true"]')
  await box.waitFor()
  await root.getByText("Image history fixture completed.", { exact: true }).first().waitFor()
  await capture("private-empty")
  await page.locator("summary:visible").filter({ hasText: "会话附件" }).click({ timeout: 5000 })
  await page.getByText("暂无本机保存的附件").waitFor({ timeout: 5000 })
  await page.locator("summary:visible").filter({ hasText: "会话附件" }).click()
  await verifyLongReview(page, root, box, "PRIVATE")
  await add(box, root, "mixed.docx", mixed)
  await expectQuiet(root)
  await capture("private-ready")
  if (process.env.ATTACHMENT_SCREENSHOTS) {
    await root.getByRole("button", { name: "预览文档 mixed.docx" }).click()
    await page.locator("[data-attachment-preview] [data-draft-document-body]").waitFor()
    await capture("private-preview")
    await page.locator("[data-attachment-preview]").press("Escape")
    await page.locator("[data-attachment-preview]").waitFor({ state: "hidden" })
  }
  await send(box, "D6_IMAGE", /data:image\/webp;base64/)
  await capture("private-sent")
  async function nineFiles(editor, container, tag, models) {
    const n = requests.length
    const files = names.map((name, i) => [name, tag + "_FILE_" + (i + 1)])
    await dispatchFiles(page, editor, files)
    await container.locator("[data-attachment-preflight]").getByText(/第 9 份「batch-9.txt」/).waitFor({ timeout: 8000 })
    await editor.fill(tag)
    await editor.press("Enter")
    for (const model of models) {
      const matching = () => requests.slice(n).filter(r => r.model === model &&
        JSON.stringify(r.messages.findLast(m => m.role === "user" &&
          !String(m.content).startsWith("<bot_reply_reminder>"))).includes(tag))
      for (let i = 0; i < 150 && matching().length < 2; i++) await page.waitForTimeout(200)
      const calls = matching()
      assert.ok(calls.length >= 2, tag + " " + model + " turns=" + calls.length)
      const first = JSON.stringify(calls[0].messages.at(-1))
      assert.ok(first.includes(tag + "_FILE_9"))
      const dir = first.slice(first.lastIndexOf("附件目录（"))
      for (const name of names.slice(0, 8)) assert.ok(dir.includes(name))
      assert.ok(!dir.includes(names[8]))
      const follow = calls[1].messages
      const results = follow.slice(follow.findLastIndex(m => m.role === "user" && JSON.stringify(m.content).includes(tag)) + 1)
        .filter(m => m.role === "tool").map(m => JSON.stringify(m.content))
      assert.equal(results.length, 2, JSON.stringify(results).slice(-400))
      assert.ok(results.some(value => value.includes(tag + "_FILE_8")))
      assert.ok(results.some(value => /超出当前授权范围|已失效/.test(value)))
      assert.ok(!results.some(value => value.includes(tag + "_FILE_9")))
      console.log(tag, model, "ninth direct, eight in directory, read 8, denied 9")
    }
    for (const model of models) {
      const answer = "ACCEPTED_" + tag + (models.length > 1 ? "_" + model : "")
      await page.getByText(answer, { exact: true }).first().waitFor({ timeout: 10000 })
    }
  }
  await nineFiles(box, root, "D6_PRIVATEBATCH", ["image-history"])
  await button("QA Room").click()
  const group = page.locator(".bot-group-composer")
  await group.getByRole("textbox").waitFor()
  await capture("group-empty")
  await verifyPartial(app, page, capture)
  await page.locator("summary:visible").filter({ hasText: "会话附件" }).click({ timeout: 5000 })
  await page.getByText("暂无本机保存的附件").waitFor({ timeout: 5000 })
  await page.locator("summary:visible").filter({ hasText: "会话附件" }).click()
  await verifyLongReview(page, group, group.getByRole("textbox"), "GROUP")
  await add(group, group, "mixed.docx", mixed)
  await expectQuiet(group)
  const start = requests.length
  const input = group.getByRole("textbox")
  await capture("group-ready")
  if (process.env.ATTACHMENT_SCREENSHOTS) {
    await group.getByRole("button", { name: "预览文档 mixed.docx" }).click()
    await page.locator("[data-attachment-preview] [data-draft-document-body]").waitFor()
    await capture("group-preview")
    await page.locator("[data-attachment-preview]").press("Escape")
    await page.locator("[data-attachment-preview]").waitFor({ state: "hidden" })
  }
  await input.fill("D6_GROUP")
  await input.press("Enter")
  const sentTo = (model) =>
    requests
      .slice(start)
      .find((r) => r.model === model && JSON.stringify(r.messages).includes("D6_GROUP"))
  await expectBoth()
  async function expectBoth() {
    for (let i = 0; i < 150 && (!sentTo("qa-text") || !sentTo("image-history")); i++)
      await page.waitForTimeout(200)
    for (const model of ["qa-text", "image-history"]) {
      const request = sentTo(model)
      assert.ok(request, model)
      assert.match(JSON.stringify(request.messages), /imageCount/)
      assert.equal(
        request.tools.some((t) => t.function?.name === "view_attachment_image"),
        model === "image-history"
      )
    }
  }
  const row = page.locator(".bot-group-message").filter({ hasText: "D6_GROUP" }).first()
  await row.getByRole("button", { name: /预览文档 mixed\.docx/ }).waitFor()
  assert.doesNotMatch(await row.innerText(), /📎 mixed\.docx/)
  await capture("group-sent")
  await nineFiles(input, group, "D6_GROUPBATCH", ["image-history", "qa-text"])
  console.log("Inline file and follow-up requests verified")
  assert.deepEqual(blockedCards, [], "The task link intercepts clicks on a sent attachment")
}
