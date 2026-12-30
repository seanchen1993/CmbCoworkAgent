import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import sharp from "sharp"
import { visualDocx, visualPdf, visualPptx } from "./document-attachment-fixtures.mjs"
import { imageOnlySlides, checkPagedFigures, previewDocumentImages, waitForPreflight } from "./file-jobs-e2e.mjs"

const mib = 1024 * 1024

/** Synthetic local files and the loopback model from chat-attachment-e2e.spec.mjs. */
export async function setupChatFiles({ app, page, workspacePath }, title, model = "custom:image-history") {
  const scope = await page.evaluate(async ({ title, workspacePath, model }) => {
    const api = window.api
    const thread = await api.threads.create({ title, workspacePath, model })
    await api.workspace.set(thread.thread_id, workspacePath)
    return { kind: "thread", threadId: thread.thread_id, workspacePath }
  }, { title, workspacePath, model })
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText(title, { exact: true }).first().click()
  const chat = page.locator('[data-chat-thread-id="' + scope.threadId + '"]')
  const editor = chat.locator("textarea.composer-textarea")
  await editor.waitFor()
  const select = async names => {
    await app.evaluate(({ dialog }, paths) => {
      const original = dialog.showOpenDialog
      dialog.showOpenDialog = async (...args) => {
        dialog.showOpenDialog = original
        if (args.at(-1).filters?.length) throw new Error("Chat file picker is still filtered")
        return { canceled: false, filePaths: paths }
      }
    }, names.map(name => join(workspacePath, name)))
  }
  return { chat, editor, scope, select }
}

export async function verifyChatFormats(context) {
  const { page, workspacePath, requests } = context
  await page.setViewportSize({ width: 1360, height: 768 })
  const { chat, editor, scope, select } = await setupChatFiles(context, "D2 chat files")
  const add = async names => {
    await select(names)
    await chat.getByRole("button", { name: "添加文件", exact: true }).click()
    for (const name of names)
      await chat.getByRole("button", { name: "移除附件 " + name, exact: true }).waitFor({ timeout: 12000 })
  }
  for (const name of ["deck.pptx", "reader.pdf", "deck.bin", "reader.bin", "opaque.dat"]) {
    await writeFile(join(workspacePath, name), "BINARY_SECRET_336" + "\0")
  }
  await writeFile(join(workspacePath, "Dockerfile"), "FROM D2_BUILD_IMAGE")
  await writeFile(join(workspacePath, "demo.ts"), "let D2_SOURCE = true")
  await writeFile(join(workspacePath, "report.pdf"), visualPdf())
  await writeFile(join(workspacePath, "slides.pptx"), visualPptx(context.png))
  await writeFile(join(workspacePath, "scan.pdf"), visualPdf(1, true))
  await writeFile(join(workspacePath, "photo.pptx"), imageOnlySlides(context.png))
  const inspect = (filePath, current = false) => page.evaluate(async ({ scope, filePath, current }) => {
    if (current) scope = { ...scope, entry: "ordinary", fairText: true }
    const api = window.api.file
    const request = { threadId: scope.threadId, workspacePath: scope.workspacePath, filePath }
    const preview = await api.inspectMentionAttachment(request, "custom:image-history")
    const [ticket] = await api.reserveJobs(scope, [{ attachmentId: crypto.randomUUID(), attempt: 1,
      source: { kind: "workspace", filePath: request.filePath } }], { bytes: 0, count: 0, images: 0, chars: 0 })
    try {
      await api.activateJob(ticket)
      const saved = await api.runJob(ticket, undefined, 100)
      if (preview.fileInfoOnly) return [preview.chars, saved.fileInfoOnly, saved.content, saved.filePath, !!saved.sourceSeal]
      return [preview.imageCount, preview.firstAuthorOffset, saved.embeddedImages?.length, saved.content]
    } finally { await api.cancelJob(ticket) }
  }, { scope, filePath, current })
  // Old D3 receipts keep their display, fresh jobs must reject corrupt containers.
  assert.deepEqual(await inspect("reader.pdf"), [0, true, "", "", false])
  await assert.rejects(inspect("reader.pdf", true), /PDF|损坏|解析/)
  await assert.rejects(inspect("deck.pptx", true), /PPTX|损坏|解析/)
  for (const [file, term] of [["report.pdf", "D3_PAGE_1"], ["slides.pptx", "D3_SLIDE_1"]]) {
    const [count, start, actual, content] = await inspect(file)
    assert.deepEqual([count, actual], [1, 1])
    assert.ok(start != null && content.startsWith(term, start))
  }
  await add(["reader.bin", "deck.bin", "opaque.dat"])
  const warnings = chat.locator("[data-draft-attachment]").filter({ hasText: "仅发文件名和大小" })
  await warnings.nth(2).waitFor()
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText("D2 chat files", { exact: true }).first().click()
  await warnings.nth(2).waitFor({ timeout: 10000 })
  await editor.press("Enter")
  await chat.getByText("请先输入问题，或换成可读取的文件。", { exact: true }).waitFor({ timeout: 5000 })
  assert.equal(await warnings.count(), 3)
  assert.equal(requests.length, 0)
  await add(["Dockerfile", "demo.ts", "report.pdf", "slides.pptx", "scan.pdf", "photo.pptx"])
  await previewDocumentImages(page, chat, "report.pdf")
  await previewDocumentImages(page, chat, "slides.pptx")
  const question = "D2_CHECK_FORMATS"
  await editor.fill(question)
  const status = await waitForPreflight(chat)
  assert.doesNotMatch(await status.textContent(), /slides\.pptx — 发送文档内容|report\.pdf — 发送文档内容/)
  await chat.getByText("请先输入问题，或换成可读取的文件。", { exact: true }).waitFor({ state: "hidden", timeout: 8000 })
  assert.equal(await warnings.count(), 3)
  assert.doesNotMatch(await status.innerText(), /只发送文件名和大小|仅发文件名和大小/)
  for (const name of ["reader.bin", "deck.bin", "opaque.dat"]) {
    await warnings.filter({ hasText: name }).getByText("仅发文件名和大小", { exact: true }).waitFor()
  }
  await chat.getByRole("button", { name: "查看文件信息 opaque.dat", exact: true }).click()
  await page.locator("[data-draft-document-body]").filter({ hasText: "暂不支持预览此格式" }).waitFor()
  if (process.env.ATTACHMENT_SCREENSHOTS) await page.screenshot({
    path: join(process.env.ATTACHMENT_SCREENSHOTS, "formats.png")
  })
  await editor.press("Enter")
  await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor({ timeout: 15000 })
  const turns = requests.map(r => r.messages.filter(m => m.role === "user").at(-1)?.content)
    .filter(body => JSON.stringify(body ?? "").includes(question))
  assert.equal(turns.length, 1)
  assert.equal(turns[0].filter(part => part.type === "image_url").length, 2)
  await checkPagedFigures(turns[0])
  const text = turns[0].filter(part => part.type === "text").map(part => part.text).join("")
  for (const term of ["D2_BUILD_IMAGE", "D2_SOURCE", "deck.bin", "reader.bin", "opaque.dat", "18 字节", "D3_PAGE_1", "D3_SLIDE_1"])
    assert.ok(text.includes(term), term)
  assert.doesNotMatch(text, /BINARY_SECRET|D3_HIDDEN|\.bot-deliveries/)
  assert.ok(!text.includes(workspacePath))
  const bubble = chat.locator('[data-message-bubble="user"]').filter({ hasText: question }).last()
  await bubble.locator("[data-file-card]").nth(8).waitFor()
  assert.equal(await bubble.locator("[data-file-card]").filter({ hasText: "仅发文件名和大小" }).count(), 3)
  assert.doesNotMatch(await bubble.innerText(), /D2_BUILD_IMAGE|BINARY_SECRET|D2_SOURCE|D3_PAGE_1|D3_SLIDE_1/)
  const start = requests.length
  await editor.fill("@opaque.dat Please inspect this file.")
  await editor.press("Escape")
  await editor.press("Enter")
  await chat.getByRole("button", { name: "查看文件信息 opaque.dat", exact: true }).waitFor()
  assert.equal(requests.length, start)
  await editor.press("Enter")
  await chat.locator('[data-message-bubble="user"]').filter({ hasText: "Please inspect this file." })
    .getByText("仅发文件名和大小", { exact: true }).waitFor()
  await page.setViewportSize({ width: 1024, height: 600 })
  console.log("D2 + D3 picker, workspace mentions, empty question, mixed files and HTTP passed", text.length)
}

export async function verifyLargeFileJobs(context) {
  const { app, page, workspacePath, requests } = context
  const { chat, editor, scope, select } = await setupChatFiles(context, "D1 large file allocations")
  const doc = Buffer.alloc(50 * mib, "x")
  doc.write("D1_START")
  doc.write("D1_AFTER_24K", 30000)
  doc.write("D1_PAST_EXCERPT", 60000)
  await writeFile(join(workspacePath, "exact.txt"), doc)
  await writeFile(join(workspacePath, "other.txt"), doc)
  await writeFile(join(workspacePath, "Dockerfile"), doc)
  doc[doc.length - 1] = 0
  await writeFile(join(workspacePath, "tail.unknown"), doc)
  const png = await sharp({ create: { width: 2600, height: 2600, channels: 3, background: "blue" } })
    .png({ compressionLevel: 0 }).toBuffer()
  assert.ok(png.length > 19 * mib && png.length <= 20 * mib)
  await writeFile(join(workspacePath, "large.png"), png)
  const figure = await sharp(randomBytes(1600 * 1500 * 3), {
    raw: { width: 1600, height: 1500, channels: 3 }
  }).png().toBuffer()
  const report = visualDocx([figure])
  assert.ok(report.length > 5 * mib)
  await writeFile(join(workspacePath, "large.docx"), report)
  const metrics = await app.evaluate(({ app }) => {
    const samples = []
    const sample = () => samples.push(app.getAppMetrics().reduce((n, m) => n + m.memory.workingSetSize, 0))
    sample()
    const timer = setInterval(sample, 100)
    globalThis.finishAttachmentSample = () => {
      clearInterval(timer)
      sample()
      return { samples: samples.length, peakKiB: Math.max(...samples) }
    }
    return { baselineKiB: samples[0] }
  })
  const started = Date.now()
  try {
    const batchTimes = []
    for (let i = 0; i < 4; i++) {
      await select(i === 3 ? ["Dockerfile", "tail.unknown"] : ["exact.txt", "other.txt"])
      const batch = await page.evaluate(async scope => {
        const api = window.api.file
        const { files } = await api.select(scope)
        const tasks = files.map(file => ({
          attachmentId: crypto.randomUUID(), attempt: 1, source: { kind: "selected", ...file }
        }))
        const budget = { count: 0, bytes: 0, images: 0, chars: 0 }
        const tickets = await api.reserveJobs(scope, tasks, budget)
        const start = performance.now()
        try {
          await Promise.all(tickets.map(ticket => api.activateJob(ticket)))
          let rejected = false
          try {
            await api.reserveJobs(scope, [{
              attachmentId: crypto.randomUUID(), attempt: 1, source: { kind: "bytes", filename: "extra.txt", size: 1 }
            }], budget)
          } catch (e) { rejected = /100 MiB|额度/.test(String(e)) }
          if (!rejected) throw new Error("Additional byte admitted after two 50 MiB reservations")
          const files = await Promise.all(tickets.map(ticket => api.runJob(ticket, undefined, 16000)))
          return { ms: Math.round(performance.now() - start),
            sizes: files.map(f => [f.size, f.content.length, f.truncated, !!f.fileInfoOnly]) }
        } finally {
          await Promise.all(tickets.map(ticket => api.cancelJob(ticket)))
        }
      }, scope)
      const full = [50 * mib, 16000, true, false]
      assert.deepEqual(batch.sizes, [full, i === 3 ? [50 * mib, 0, false, true] : full])
      batchTimes.push(batch.ms)
    }
    console.log("D1 batch read and parse", { batchTimes: batchTimes.slice(0, 3), d2TailCheckMs: batchTimes[3] })
    // The long text can finish before the photo in the same picker batch.
    const importTimes = []
    for (const names of [["large.docx"], ["exact.txt", "large.png"]]) {
      await select(names)
      const start = Date.now()
      await chat.getByRole("button", { name: "添加文件", exact: true }).click()
      await Promise.all(names.map(name => chat.getByRole("button", { name: "移除附件 " + name, exact: true })
        .waitFor({ timeout: 30000 })))
      importTimes.push(Date.now() - start)
    }
    assert.equal(await editor.inputValue(), "")
    await previewDocumentImages(page, chat, "large.docx")
    const question = "D1 payload evidence"
    await editor.fill(question)
    await waitForPreflight(chat)
    await editor.press("Enter")
    const match = () => requests.filter(r => r.model === "image-history" &&
      JSON.stringify(r.messages?.filter(m => m.role === "user").at(-1)?.content).includes(question))
    for (let i = 0; i < 600 && !match().length; i++) await delay(100)
    assert.equal(match().length, 1, "expected one large attachment turn on the isolated endpoint")
    const body = match()[0]
    const content = body.messages.filter(m => m.role === "user").at(-1).content
    const text = content.filter(p => p.type === "text").map(p => p.text).join("")
    assert.equal(content.filter(p => p.type === "image_url").length, 1)
    assert.ok(text.includes("Row 1") && text.includes("D1_START") && text.includes("D1_AFTER_24K"))
    assert.ok(!text.includes("D1_PAST_EXCERPT") && text.length < 50000)
    const requestBytes = Buffer.byteLength(JSON.stringify(body))
    assert.ok(requestBytes <= 32 * mib)
    console.log("D1 isolated HTTP", { importTimes, requestBytes, textChars: text.length })
  } finally {
    Object.assign(metrics, await app.evaluate(() => globalThis.finishAttachmentSample()))
    console.log("D1 Electron working sets (process sum)", { ...metrics, ms: Date.now() - started })
  }
}
