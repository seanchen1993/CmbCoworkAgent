/** Real renderer -> preload -> main -> bundled document and image Workers. Build first. */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron } from "playwright"
import sharp from "sharp"
import { require as requireTypeScript } from "tsx/cjs/api"
const { submittedAttachmentImages } = requireTypeScript("../src/shared/file-attachment.ts", import.meta.url)
const { buildAttachmentMessageParts } = requireTypeScript("../src/shared/attachment-message-parts.ts", import.meta.url)

import { visualDocx, visualXlsx } from "./support/document-attachment-fixtures.mjs"
const root = resolve(import.meta.dirname, "..")
const profile = await mkdtemp(join(tmpdir(), "chat-attachment-e2e-"))
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|systemroot|windir|comspec|pathext|os|processor_architecture|number_of_processors|programfiles.*)$/i.test(key)))
for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_CACHE_HOME", "CMB_COWORK_AGENT_HOME", "TEMP"]) {
  env[key] = join(profile, key)
  await mkdir(env[key])
}
env.HOME = env.USERPROFILE
env.TMP = env.TEMP
env.CMB_E2E_ELECTRON_BIN = createRequire(import.meta.url)("electron")
env.CMB_E2E_DISABLE_GPU = "1"
env.HTTPS_PROXY = env.HTTP_PROXY = "http://127.0.0.1:9"
env.NO_PROXY = "localhost,127.0.0.1"
const packaged = process.env.CHAT_ATTACHMENT_PACKAGED_EXECUTABLE
let app
try {
  const pluginDir = join(profile, "image-project-adapter")
  const adapter = { id: "image-e2e", name: "Image fixture", version: "1.0.0", type: "plugin" }
  await mkdir(join(pluginDir, "board_core"), { recursive: true })
  await writeFile(join(pluginDir, "board_core", "board_config.json"), JSON.stringify({
    apiVersion: 1, inspectCommands: { [process.platform]: { system_prompt_inject: "Attachment preview fixture." } }
  }))
  await writeFile(join(env.CMB_COWORK_AGENT_HOME, "plugins.json"),
    JSON.stringify([{ ...adapter, path: pluginDir, enabled: true, skillCount: 0, mcpServerCount: 0 }]))
  const projects = ["image-regression", "feature-image-regression"].map(projectId => ({
    projectId, name: projectId, projectCode: projectId, projectDir: projectId, workspacePath: profile,
    lifecycle: { status: "active", createAt: new Date().toISOString() }, "harness-adapter": adapter
  }))
  for (const project of projects) await mkdir(join(profile, project.projectDir))
  await writeFile(join(env.CMB_COWORK_AGENT_HOME, "harness-board-projects.json"), JSON.stringify({ version: 1, projects }))
  app = await _electron.launch({
    executablePath: packaged || (process.platform === "win32"
      ? join(root, "tests/support/electron-launcher.cmd") : env.CMB_E2E_ELECTRON_BIN),
    args: [...(packaged ? [] : [join(root, "out/main/index.js")]),
      "--disable-gpu", "--proxy-server=http://127.0.0.1:9", "--user-data-dir=" + join(profile, "electron")],
    cwd: root, env, timeout: 60_000
  })
  const page = await app.firstWindow()
  // Keep historical galleries outside the initial transcript viewport on large monitors too.
  await page.setViewportSize({ width: 1024, height: 600 })
  await page.waitForFunction(() => Boolean(window.api?.file?.parseBytes))
  const bytes = await sharp({ create: { width: 12, height: 6, channels: 3, background: "blue" } }).png().toBuffer()
  const docx = visualDocx([bytes, bytes, bytes, bytes])
  await writeFile(join(profile, "word.docx"), docx)
  await writeFile(join(profile, "script.html"), "<script>document.body.append('scripted report')</script>")
  const result = await page.evaluate(async ({ profile, png, docx, xlsx, inline }) => {
    const thread = await window.api.threads.create({ title: "Attachment smoke", workspacePath: profile })
    const threadId = thread.thread_id ?? thread.id
    const html = new TextEncoder().encode("<h1>Report</h1><script>hidden()</script><table><tr><td>Q2</td><td>317</td></tr></table>")
    const document = await window.api.file.parseBytes({ threadId, workspacePath: profile, fileName: "report.html", bytes: html.buffer })
    const image = await window.api.file.parseBytes({ threadId, workspacePath: profile, fileName: "chart.png", bytes: Uint8Array.from(png).buffer })
    const upload = (fileName, bytes) => window.api.file.parseBytes({
      threadId, workspacePath: profile, fileName, bytes: Uint8Array.from(bytes).buffer
    })
    const word = await upload("word.docx", docx)
    const sheet = await upload("table.xlsx", xlsx)
    const web = await upload("inline.html", new TextEncoder().encode(inline))
    const atFile = await window.api.file.attachWorkspaceImage({
      threadId, workspacePath: profile, filePath: "word.docx"
    })
    const atHtml = await window.api.file.attachWorkspaceImage({
      threadId, workspacePath: profile, filePath: "script.html"
    })
    const bad = await upload("bad.html", new TextEncoder().encode('<img src="data:image/png;base64,AAAA">'))
    const token = thread.metadata?.cmb_thread_incarnation
    const incarnation = token ? "uuid:" + token : "legacy:" + new Date(thread.created_at).getTime()
    const messageId = crypto.randomUUID()
    const request = { threadId, workspacePath: profile, incarnation, messageId }
    const status = await window.api.file.chatImageSubmissionStatus(request)
    const stale = await window.api.file.chatImageSubmissionStatus({ ...request, incarnation: "uuid:old" })
      .then(() => false, () => true)
    const ids = [image.attachment.image.id, ...word.attachment.embeddedImages.map(image => image.id)]
    const previewRequest = { threadId, workspacePath: profile, imageId: ids[0] }
    const imagePreview = await window.api.file.readDraftChatImage(previewRequest)
    const wrongWorkspace = await window.api.file.readDraftChatImage({ ...previewRequest, workspacePath: null })
      .then(() => false, () => true)
    await window.api.file.updateImageOwners({ threadId, workspacePath: profile, action: "pin", messageId, ids })
    await window.api.file.updateImageOwners({ threadId, workspacePath: profile, action: "pin", messageId, ids })
    await window.api.file.updateImageOwners({ threadId, workspacePath: profile, action: "unpin", messageId })
    await window.api.file.updateImageOwners({ ...previewRequest, action: "discard", ids: [ids[0]] })
    const removedPreview = await window.api.file.readDraftChatImage(previewRequest)
      .then(() => false, () => true)
    return { threadId, document, image, word, sheet, web, atFile, atHtml, bad, status, stale,
      imagePreview, wrongWorkspace, removedPreview }
  }, {
    profile, png: Array.from(bytes), docx: Array.from(docx), xlsx: Array.from(visualXlsx(bytes)),
    inline: '<p>Inline test</p><img src="data:image/png;base64,' + bytes.toString("base64") +
      '"><img src="https://example.invalid/no-fetch.png">'
  })
  assert.equal(result.document.success, true, result.document.error)
  assert.match(result.document.attachment.content, /Q2\s+317/)
  assert.doesNotMatch(result.document.attachment.content, /hidden/)
  assert.equal(result.image.success, true, result.image.error)
  assert.equal(result.image.attachment.image.width, 12)
  assert.equal(result.image.attachment.image.height, 6)
  assert.equal(result.image.attachment.content, "")
  assert.equal(result.word.success, true, result.word.error)
  assert.match(result.word.attachment.content, /Row 1【图 1】[\s\S]*Row 2【图 2】/)
  assert.deepEqual(result.word.attachment.embeddedImages.map(image => [image.width, image.height]), [[12, 6], [12, 6], [12, 6], [12, 6]])
  assert.equal("documentImages" in result.word.attachment, false)
  assert.match(result.sheet.attachment.content, /C5 附近 【图 1】/)
  assert.match(result.sheet.attachment.visualNotice, /原生图表/)
  assert.equal(result.sheet.attachment.embeddedImages.length, 1)
  assert.equal(result.web.attachment.embeddedImages.length, 1)
  assert.match(result.web.attachment.visualNotice, /外部/)
  assert.equal(result.atFile.embeddedImages.length, 4)
  assert.match(result.atHtml.content, /scripted report/)
  assert.equal(result.bad.success, false)
  assert.equal(result.status, "missing")
  assert.equal(result.stale, true, "a recreated thread must reject an old image submission")
  assert.match(result.imagePreview, /^data:image\/webp;base64,/)
  assert.equal(result.wrongWorkspace, true)
  assert.equal(result.removedPreview, true)
  const highResolution = await sharp({
    create: { width: 2300, height: 2800, channels: 3, background: "blue" }
  }).png().toBuffer()
  const oversized = await sharp({
    create: { width: 4001, height: 4000, channels: 3, background: "blue" }
  }).png().toBuffer()
  const highResolutionResult = await page.evaluate(async ({ threadId, profile, png, oversized }) => {
    const upload = (fileName, bytes) => window.api.file.parseBytes({
      threadId, workspacePath: profile, fileName, bytes: Uint8Array.from(bytes).buffer
    })
    return {
      accepted: await upload("high-resolution.png", png),
      rejected: await upload("over-pixel-limit.png", oversized)
    }
  }, {
    threadId: result.threadId, profile,
    png: Array.from(highResolution), oversized: Array.from(oversized)
  })
  assert.equal(highResolutionResult.accepted.success, true, highResolutionResult.accepted.error)
  assert.deepEqual(
    [highResolutionResult.accepted.attachment.image.width, highResolutionResult.accepted.attachment.image.height],
    [1682, 2048], "image resizing is a separate bounded import policy"
  )
  assert.equal(highResolutionResult.rejected.success, false)
  assert.match(highResolutionResult.rejected.error, /1600 万像素/)
  console.log("HTML, DOCX, XLSX, PNG, workspace mentions, image validation and queue ownership passed through Electron IPC")
  await verifyBotAttachmentPreviews(page, bytes, docx)
  await verifyFeatureImageAttachments(page, profile, bytes, docx)
  await verifySentImageHistory(page, profile, bytes)
  await verifyImageSendPresentation(app, page, result.threadId, profile, bytes)
  await verifyBotDraftComposerPreview(page, bytes)
  console.log("Attachment previews, image send, cancellation, reload, stop and workspace recovery passed")

} finally {
  try {
    await app?.close()
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function verifyBotAttachmentPreviews(page, bytes, docx) {
  const { direct, embedded, groupImages, wrongBot, wrongGroup, neighboringCounts, nextUpload } = await page.evaluate(async ({ png, document }) => {
    const api = window.api.bots
    const settings = { instructions: "Fixture for local image previews", color: "#168bea",
      modelRef: null, memoryMode: "disabled" }
    const bot = await api.create({ ...settings, name: "Attachment Preview Bot" })
    const other = await api.create({ ...settings, name: "Other Attachment Bot" })
    const group = await api.saveGroup({ name: "Attachment Preview Group", memberIds: [bot.id, other.id] })
    const upload = (fileName, data) => ({ fileName, bytes: Uint8Array.from(data).buffer })
    const [photo, word] = await api.attachFileBytes(bot.id,
      [upload("bot-photo.png", png), upload("bot-document.docx", document)], 500)
    const [groupPhoto] = await api.attachFileBytes(bot.id, [upload("group-photo.png", png)], 500, group.id)
    const neighbors = await api.attachFileBytes(bot.id, ["one.png", "two.png", "three.png"]
      .map(name => upload(name, png)), 500)
    // A scroll can mount several message galleries while the user attaches their next image.
    const previews = [photo, ...neighbors, word, word].map(file =>
      api.readAttachmentImages(bot.id, file.botInputId))
    const [visible, next] = await Promise.all([Promise.all(previews),
      api.attachFileBytes(bot.id, [upload("next.png", png)], 500)])
    return {
      direct: visible[0],
      neighboringCounts: visible.map(images => images.length),
      nextUpload: next[0]?.filename,
      embedded: await api.readAttachmentImages(bot.id, word.botInputId),
      groupImages: await api.readAttachmentImages(other.id, groupPhoto.botInputId, group.id),
      wrongBot: await api.readAttachmentImages(other.id, photo.botInputId).then(() => false, () => true),
      wrongGroup: await api.readAttachmentImages(bot.id, groupPhoto.botInputId).then(() => false, () => true)
    }
  }, { png: Array.from(bytes), document: Array.from(docx) })
  assert.deepEqual(neighboringCounts, [1, 1, 1, 1, 4, 4])
  assert.equal(nextUpload, "next.png")
  assert.deepEqual(direct.map(image => image.filename), ["bot-photo.png"])
  assert.equal(embedded.length, 4)
  assert.deepEqual(groupImages.map(image => image.filename), ["group-photo.png"])
  for (const image of [...direct, ...embedded, ...groupImages]) {
    assert.match(image.url, /^data:image\/webp;base64,/)
    const { width, height } = await sharp(Buffer.from(image.url.split(",")[1], "base64")).metadata()
    assert.deepEqual([width, height], [12, 6])
  }
  assert.equal(wrongBot, true)
  assert.equal(wrongGroup, true)
}

// Keep routing and persistence real while making the model response deterministic and local.
async function verifySentImageHistory(page, workspacePath, bytes) {
  const answer = "Image history fixture completed."
  let receivedImage = false
  const modelRequests = []
  const server = createServer(async (request, response) => {
    try {
      let raw = ""
      for await (const part of request) raw += part
      const body = JSON.parse(raw)
      modelRequests.push(body)
      receivedImage ||= body.messages?.some(message => Array.isArray(message.content) &&
        message.content.some(part => part.type === "image_url" &&
          part.image_url.url.startsWith("data:image/webp;base64,")))
      const base = { id: "inline-image-reply", created: 1, model: body.model }
      if (body.stream) {
        response.writeHead(200, { "Content-Type": "text/event-stream" })
        for (const [delta, finish] of [[{ role: "assistant", content: answer }, null], [{}, "stop"]]) {
          response.write("data: " + JSON.stringify({ ...base, object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n")
        }
        response.end("data: [DONE]\n\n")
      } else {
        response.writeHead(200, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [
          { index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }
        ] }))
      }
    } catch {
      response.writeHead(400).end()
    }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  try {
    const title = "Sent image history"
    const threadId = await page.evaluate(async ({ baseUrl, workspacePath, title }) => {
      const api = window.api
      await api.models.setCustomConfig({ id: "image-history", name: "Image history", baseUrl,
        model: "image-history", apiKey: "fixture", maxTokens: 64000, maxOutputTokens: 2048,
        inputModalities: ["text", "image"], imageInputLimits: { estimatedTokensPerImage: 128 } })
      const model = "custom:image-history"
      await api.models.setDefault(model)
      await api.routing.setMode("pinned")
      const thread = await api.threads.create({ title, workspacePath, model, agentMode: "normal" })
      await api.workspace.set(thread.thread_id, workspacePath)
      return thread.thread_id
    }, { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, workspacePath, title })
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByText(title, { exact: true }).first().click()
    const chat = page.locator(`[data-chat-thread-id="${threadId}"]`)
    const filename = "sent-history.png"
    const question = "Describe the uploaded color swatch."
    const composer = chat.locator("textarea.composer-textarea")
    await submitImage(page, composer, composer, filename, bytes, question, filename, 4)
    const message = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: question })
    await verifyQuestionImage(page, chat, 1, message, filename)
    await chat.getByText(answer, { exact: true }).first().waitFor({ timeout: 90_000 })
    assert.ok(receivedImage, "the submitted image also reached the model")
    const currentImages = modelRequests.find(request => request.messages?.some(message =>
      Array.isArray(message.content) && message.content.some(part => part.text?.includes(question))))
      ?.messages.filter(message => message.role === "user").at(-1)?.content
    assert.equal(currentImages?.filter(part => part.type === "image_url").length, 4,
      "all four ordinary images must reach the real SDK HTTP request")
    await page.reload({ waitUntil: "domcontentloaded" })
    const saved = await page.evaluate(id => window.api.threads.get(id), threadId)
    await page.getByText(saved.title, { exact: true }).first().click()
    await verifyQuestionImage(page, chat, 1, message, filename)

    const docQuestion = "Compare the figures in this report."
    const docName = "illustrated-report.docx"
    const other = await sharp({ create: { width: 5, height: 8, channels: 3, background: "red" } }).png().toBuffer()
    const files = [
      { name: "text-only.html", data: Array.from(new TextEncoder().encode("<p>zero figures</p>")) },
      { name: docName, data: Array.from(visualDocx([other])) },
      { name: "independent.png", data: Array.from(bytes) },
      { name: docName, data: Array.from(visualDocx(Array.from({ length: 20 }, (_, i) => i % 2 ? other : bytes))) }
    ]
    await submitDocuments(page, composer, composer, files, docQuestion)
    const docMessage = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: docQuestion })
    await verifyDocumentImageGroup(page, chat, 2, docMessage, 20, [
      [docName + " · 图 1"],
      [docName + " · 图 4", [5, 8]]
    ])

    await docMessage.getByRole("button", { name: "下一页" }).click()
    await verifyInlineImage(page, docMessage, docName + " · 图 5")
    await docMessage.getByRole("button", { name: /含 20 张图$/ }).click()
    await docMessage.getByRole("button", { name: /含 1 张图$/ }).click()
    await verifyInlineImage(page, docMessage, docName + " · 图 1", [5, 8])
    const expectMixedRequest = async question => {
      const deadline = Date.now() + 90_000
      let parts
      while (!parts && Date.now() < deadline) {
        parts = modelRequests.map(body => body.messages?.filter(msg => msg.role === "user").at(-1)?.content)
          .find(content => Array.isArray(content) && content.some(part => part.text?.includes(question)))
        if (!parts) await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.ok(parts, question + " must reach the isolated endpoint")
      const text = parts.filter(part => part.type === "text").map(part => part.text).join("\n")
      assert.match(text, /zero figures/)
      assert.match(text, /Row 20/)
      assert.doesNotMatch(text, /parentAttachmentId|figureIndex|previewImageBytes|embeddedImageSources/)
      const images = parts.filter(part => part.type === "image_url")
      const dimensions = await Promise.all(images.map(async part => {
        const meta = await sharp(Buffer.from(part.image_url.url.split(",")[1], "base64")).metadata()
        return [meta.width, meta.height]
      }))
      assert.deepEqual(dimensions, [[5, 8], [12, 6], ...Array.from({ length: 20 }, (_, i) => i % 2 ? [5, 8] : [12, 6])], question)
    }
    await expectMixedRequest(docQuestion)
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByText(saved.title, { exact: true }).first().click()
    await chat.getByRole("button", { name: "滚动到第 2 次提问", exact: true }).click()
    for (const n of [1, 20]) {
      const restored = docMessage.getByRole("button", { name: new RegExp("含 " + n + " 张图$") })
      await restored.waitFor()
      assert.equal(await restored.getAttribute("aria-expanded"), "false")
    }
    const botName = "Attachment Preview Bot"
    await chat.getByText(answer, { exact: true }).nth(1).waitFor({ timeout: 90_000 })
    await verifyLinkedImageHistory(page, { chat, threadId, workspacePath, botName, bytes, message, filename })

    const openBot = async () => {
      await page.getByText("Bots", { exact: true }).first().click()
      await page.getByText(botName, { exact: true }).first().click()
    }
    await openBot()
    const bot = page.locator('[data-chat-surface="bot"]')
    const botComposer = bot.locator('textarea, [role="textbox"][contenteditable="true"]').last()
    const botFilename = "bot-history.png"
    const botQuestion = "Inspect the Bot color swatch."
    await submitImage(page, bot.getByRole("button", { name: "添加文件", exact: true }),
      botComposer, botFilename, bytes, botQuestion, botFilename, 4)
    const botMessage = bot.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: botQuestion })
    await verifyInlineImage(page, botMessage, botFilename)
    await botMessage.locator('button[aria-label^="预览图片 "]').nth(3).waitFor()
    assert.equal(await botMessage.locator('button[aria-label^="预览图片 "]').count(), 4)
    await page.reload({ waitUntil: "domcontentloaded" })
    await openBot()
    await verifyInlineImage(page, botMessage, botFilename)
    async function verifyBotDocuments(drop, input, row, question) {
      await submitDocuments(page, drop, input, files, question)
      const first = row.getByRole("button", { name: /含 1 张图$/ })
      const second = row.getByRole("button", { name: /含 20 张图$/ })
      await second.waitFor()
      assert.equal(await first.getAttribute("aria-expanded"), "false")
      await second.click()
      await row.getByRole("button", { name: "下一页" }).click()
      await verifyInlineImage(page, row, docName + " · 图片 5")
      await second.click()
      await first.click()
      await verifyInlineImage(page, row, docName + " · 图片 1", [5, 8])
    }
    const botDocs = "Compare both private Bot reports."
    await verifyBotDocuments(bot.getByRole("button", { name: "添加文件", exact: true }), botComposer,
      bot.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: botDocs }), botDocs)
    const groupName = "Attachment Preview Group"
    const openGroup = () => page.getByRole("button", { name: groupName, exact: true }).click()
    await openGroup()
    const groupComposer = page.locator(".bot-group-composer")
    const groupFilename = "group-history.png"
    const groupQuestion = "Describe the group color swatch."
    await submitImage(page, groupComposer, groupComposer.getByRole("textbox"),
      groupFilename, bytes, groupQuestion, groupFilename, 4)
    const groupMessage = page.locator('.bot-group-message[data-user="true"]').filter({ hasText: groupQuestion })
    await verifyInlineImage(page, groupMessage, groupFilename)
    await groupMessage.locator('button[aria-label^="预览图片 "]').nth(3).waitFor()
    assert.equal(await groupMessage.locator('button[aria-label^="预览图片 "]').count(), 4)
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByText("Bots", { exact: true }).first().click()
    await openGroup()
    await verifyInlineImage(page, groupMessage, groupFilename)
    const groupDocs = "Compare both group reports."
    await verifyBotDocuments(groupComposer, groupComposer.getByRole("textbox"),
      page.locator('.bot-group-message[data-user="true"]').filter({ hasText: groupDocs }), groupDocs)
    console.log("Mixed same-name documents, pagination and full images passed in ordinary, private Bot and group chats")
    await expectMixedRequest(botDocs)
    await expectMixedRequest(groupDocs)
    await verifyProjectImageAttachments(page, workspacePath, bytes, modelRequests)
    await verifyMixedProjectMessages(page, workspacePath, files, expectMixedRequest)
  } catch (error) {
    console.error("Image history fixture failed:", error)
    console.error("Image history fixture UI at failure:", (await page.locator("body").innerText()).slice(-3600))
    const history = await page.evaluate(async () => {
      const chat = document.querySelector("[data-chat-thread-id]")
      const threadId = chat?.getAttribute("data-chat-thread-id")
      if (!threadId) return { threadId }
      const thread = await window.api.threads.get(threadId)
      const token = thread.metadata?.cmb_thread_incarnation
      const incarnation = token ? "uuid:" + token : "legacy:" + new Date(thread.created_at).getTime()
      const rows = [...chat.querySelectorAll('[data-chat-message-row][data-message-role="user"]')].map(row => ({
        id: row.getAttribute("data-chat-message-id"), galleries: row.querySelectorAll('[data-testid="message-image-gallery"]').length,
        images: row.querySelectorAll('button[aria-label^="预览图片 "] img').length,
        galleryRect: row.querySelector('[data-testid="message-image-gallery"]')?.getBoundingClientRect(),
        viewport: row.closest("[data-radix-scroll-area-viewport]")?.getBoundingClientRect()
      }))
      const { messages } = await window.api.threads.getMessagesPage(threadId)
      const receipts = await Promise.all(messages.filter(m => m.role === "user").slice(-8).map(async m => ({
        id: m.id, hasChatImages: m.hasChatImages ?? false, hasBotInputImages: m.botHistoryInputOrigin?.hasInputImages ?? false,
        imageCount: await window.api.file.readMessageChatImages({
          threadId, messageId: m.id, workspacePath: thread.metadata?.workspacePath ?? null, incarnation
        }).then(images => images.length, error => String(error))
      })))
      return { threadId, rows, receipts }
    }).catch(cause => String(cause))
    console.error("Image history fixture rows and receipts:", JSON.stringify(history))
    throw error
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

async function verifyMixedProjectMessages(page, workspacePath, files, expectRequest) {
  // Drive the real preload and the same shared composer helpers used by both project surfaces.
  const surfaces = [
    { harnessProjectSession: { projectId: "image-regression", kind: "chat" } },
    { harnessFeature: { projectId: "feature-image-regression", slug: "image-feature", source: "harness" } }
  ]
  for (const surface of surfaces) {
    const question = "Inspect the mixed images for " + Object.keys(surface)[0]
    const { request, attachments } = await page.evaluate(async ({ workspacePath, files, surface, question }) => {
      const api = window.api
      const thread = await api.threads.create({ title: question, workspacePath, model: "custom:image-history",
        agentMode: "normal", ...surface })
      const request = { threadId: thread.thread_id, workspacePath, messageId: crypto.randomUUID(),
        incarnation: "uuid:" + thread.metadata.cmb_thread_incarnation }
      const attachments = []
      for (const file of files) {
        const parsed = await api.file.parseBytes({ threadId: request.threadId, workspacePath,
          fileName: file.name, bytes: Uint8Array.from(file.data).buffer })
        if (!parsed.success) throw new Error(parsed.error)
        attachments.push(parsed.attachment)
      }
      return { request, attachments }
    }, { workspacePath, files, surface, question })
    const message = question + buildAttachmentMessageParts(attachments).attachmentModelBlocks
    const refs = submittedAttachmentImages(attachments)
    await page.evaluate(({ request, message, refs }) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { stop(); reject(new Error("Mixed project turn timed out")) }, 90_000)
      const stop = window.api.agent.streamAgent(request.threadId, message, undefined, event => {
        if (event.type === "done" || event.type === "error") {
          clearTimeout(timeout)
          stop()
          if (event.type === "error") reject(new Error(event.error))
          else resolve()
        }
      }, "custom:image-history", "normal", false, request.messageId, refs)
    }), { request, message, refs })
    await expectRequest(question)
    await page.reload({ waitUntil: "domcontentloaded" })
    const manifest = await page.evaluate(request => window.api.file.previewMessageFigures(request, { kind: "manifest" }), request)
    assert.deepEqual(manifest.map(item => [item.id, item.parentAttachmentId, item.figureIndex]),
      refs.map(item => [item.id, item.parentAttachmentId, item.figureIndex]))
    assert.equal(new Set(manifest.map(item => item.parentAttachmentId).filter(Boolean)).size, 2)
    assert.ok(manifest.every(item => item.available && !item.url))
    const ids = manifest.slice(6, 10).map(item => item.id)
    const pageImages = await page.evaluate(({ request, ids }) =>
      window.api.file.previewMessageFigures(request, { kind: "thumbnail", ids }), { request, ids })
    assert.deepEqual(pageImages.map(item => item.id), ids)
    assert.ok(pageImages.every(item => item.url?.startsWith("data:image/webp;base64,")))
    console.log(Object.keys(surface)[0], "mixed HTTP content, authorized manifest and second thumbnail page passed")
  }
}

async function verifyProjectImageAttachments(page, workspacePath, bytes, modelRequests) {
  const requestOffset = modelRequests.length
  const docx = visualDocx([bytes, bytes, bytes, bytes])
  const alternateWorkspace = join(workspacePath, "project-alternate-workspace")
  await mkdir(alternateWorkspace)
  const result = await page.evaluate(
    async ({ workspacePath, alternateWorkspace, png, docx, xlsx }) => {
      const api = window.api
      const model = "custom:image-history"
      const thread = await api.threads.create({
        title: "Project multimodal regression",
        workspacePath,
        model,
        agentMode: "normal",
        harnessProjectSession: { projectId: "image-regression", kind: "chat" }
      })
      const threadId = thread.thread_id
      const upload = async (fileName, bytes) => {
        const result = await api.file.parseBytes({
          threadId,
          workspacePath,
          fileName,
          bytes: Uint8Array.from(bytes).buffer
        })
        if (!result.success) throw new Error(fileName + ": " + result.error)
        return result.attachment
      }
      const image = await upload("project.png", png)
      const word = await upload("project.docx", docx)
      const sheet = await upload("project.xlsx", xlsx)
      const html = await upload(
        "project.html",
        new TextEncoder().encode(
          "<h1>Project report</h1><table><tr><td>Q2</td><td>317</td></tr></table>" +
            '<img src="data:image/png;base64,' +
            btoa(String.fromCharCode(...png)) +
            '">'
        )
      )
      const mentioned = await api.file.attachWorkspaceImage({
        threadId,
        workspacePath,
        filePath: "word.docx"
      })
      const preview = await api.file.readDraftChatImage({
        threadId,
        workspacePath,
        imageId: image.image.id
      })
      const incarnation = thread.metadata.cmb_thread_incarnation
        ? "uuid:" + thread.metadata.cmb_thread_incarnation
        : "legacy:" + new Date(thread.created_at).getTime()
      const messages = []
      for (const [question, attachments] of [
        ["Describe the project image.", [image.image]],
        ["Compare the project report figures.", mentioned.embeddedImages]
      ]) {
        const images = attachments.map(({ id, filename }, slot) => ({ id, filename, slot }))
        const messageId = crypto.randomUUID()
        const message =
          question +
          images
            .map(
              (image) =>
                '\n\n<attachment filename="' +
                image.filename +
                '" media="image" slot="' +
                image.slot +
                '" />'
            )
            .join("")
        await new Promise((resolve, reject) => {
          let unsubscribe = () => {}
          const timer = setTimeout(() => {
            unsubscribe()
            reject(new Error("Project image turn timed out"))
          }, 90_000)
          unsubscribe = api.agent.streamAgent(
            threadId,
            message,
            undefined,
            (event) => {
              if (event.type !== "done" && event.type !== "error") return
              clearTimeout(timer)
              unsubscribe()
              if (event.type === "error") reject(new Error(event.error))
              else resolve()
            },
            model,
            "normal",
            false,
            messageId,
            images
          )
        })
        messages.push({ threadId, workspacePath, incarnation, messageId })
      }
      const draftThread = await api.threads.create({
        title: "Project workspace switch",
        workspacePath,
        harnessProjectSession: { projectId: "image-regression", kind: "chat" }
      })
      const draft = await api.file.parseBytes({
        threadId: draftThread.thread_id,
        workspacePath,
        fileName: "stale-project.png",
        bytes: Uint8Array.from(png).buffer
      })
      if (!draft.success) throw new Error(draft.error)
      await api.workspace.set(draftThread.thread_id, alternateWorkspace)
      const staleDraftRejected = await api.file
        .readDraftChatImage({
          threadId: draftThread.thread_id,
          workspacePath,
          imageId: draft.attachment.image.id
        })
        .then(
          () => false,
          () => true
        )
      return {
        threadId,
        messages,
        preview,
        wordCount: word.embeddedImages.length,
        sheetCount: sheet.embeddedImages.length,
        html: html.content,
        htmlCount: html.embeddedImages.length,
        staleDraftRejected
      }
    },
    {
      workspacePath,
      alternateWorkspace,
      png: Array.from(bytes),
      docx: Array.from(docx),
      xlsx: Array.from(visualXlsx(bytes))
    }
  )
  assert.match(result.preview, /^data:image\/webp;base64,/)
  assert.equal(result.wordCount, 4)
  assert.equal(result.sheetCount, 1)
  assert.equal(result.htmlCount, 1)
  assert.equal(result.staleDraftRejected, true)
  assert.match(result.html, /Q2\s+317/)
  for (const [question, expected] of [
    ["Describe the project image.", 1],
    ["Compare the project report figures.", 4]
  ]) {
    const matched = modelRequests.slice(requestOffset).some((request) => {
      const last = request.messages?.filter((message) => message.role === "user").at(-1)
      return (
        Array.isArray(last?.content) &&
        last.content.some((part) => part.text?.includes(question)) &&
        last.content.filter(
          (part) =>
            part.type === "image_url" && part.image_url.url.startsWith("data:image/webp;base64,")
        ).length === expected
      )
    })
    assert.ok(matched, question + " must reach the model with all image pixels")
  }
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => Boolean(window.api?.file?.readMessageChatImages))
  const restored = await page.evaluate(async (requests) => {
    const api = window.api
    const images = await Promise.all(
      requests.map((request) => api.file.readMessageChatImages(request))
    )
    const foreign = await api.threads.create({
      title: "Other project images",
      workspacePath: requests[0].workspacePath,
      harnessProjectSession: { projectId: "other-project", kind: "chat" }
    })
    const foreignImages = await api.file
      .readMessageChatImages({
        ...requests[0],
        threadId: foreign.thread_id,
        incarnation: "uuid:" + foreign.metadata.cmb_thread_incarnation
      })
      .then(
        (value) => value.length,
        () => 0
      )
    return { counts: images.map((value) => value.length), foreignImages }
  }, result.messages)
  assert.deepEqual(restored.counts, [1, 4])
  assert.equal(restored.foreignImages, 0)
  console.log(
    "Project images and document figures reached the model and survived reload with cross-thread isolation"
  )
}

async function verifyFeatureImageAttachments(page, workspacePath, bytes, docx) {
  // Bind the fixture feature to its isolated directory through the production workspace store.
  await writeFile(
    join(env.CMB_COWORK_AGENT_HOME, "harness-board-features.v2.json"),
    JSON.stringify({
      version: 2,
      bindings: [
        {
          projectId: "feature-image-regression",
          featureId: "image-feature",
          selectedDeployUnitMappings: [],
          sessionContextInjectionSource: "cmbdevclaw",
          sessionWorkspace: { source: "directory", path: workspacePath }
        }
      ]
    })
  )
  const result = await page.evaluate(
    async ({ workspacePath, png, docx }) => {
      const api = window.api
      const thread = await api.threads.create({
        title: "Feature image regression",
        workspacePath,
        harnessFeature: {
          projectId: "feature-image-regression",
          slug: "image-feature",
          source: "harness"
        }
      })
      const threadId = thread.thread_id
      const upload = async (fileName, bytes) => {
        const result = await api.file.parseBytes({
          threadId,
          workspacePath,
          fileName,
          bytes: Uint8Array.from(bytes).buffer
        })
        if (!result.success) throw new Error(fileName + ": " + result.error)
        return result.attachment
      }
      const image = await upload("feature.png", png)
      const document = await upload("feature.docx", docx)
      const mention = await api.file.attachWorkspaceImage({
        threadId,
        workspacePath,
        filePath: "word.docx"
      })
      const draftRequest = { threadId, workspacePath, imageId: image.image.id }
      const preview = await api.file.readDraftChatImage(draftRequest)
      const historyRequest = {
        threadId,
        workspacePath,
        messageId: crypto.randomUUID(),
        incarnation: "uuid:" + thread.metadata.cmb_thread_incarnation
      }
      const history = await api.file.readMessageChatImages(historyRequest)
      const wrongWorkspace = await api.file
        .readDraftChatImage({ ...draftRequest, workspacePath: null })
        .then(
          () => false,
          () => true
        )
      return {
        draftRequest,
        historyRequest,
        preview,
        history,
        wrongWorkspace,
        documentImages: document.embeddedImages.length,
        mentionImages: mention.embeddedImages.length
      }
    },
    { workspacePath, png: Array.from(bytes), docx: Array.from(docx) }
  )
  assert.equal(result.documentImages, 4)
  assert.equal(result.mentionImages, 4)
  assert.match(result.preview, /^data:image\/webp;base64,/)
  assert.deepEqual(
    result.history,
    [],
    "a feature without sent images still has valid history access"
  )
  assert.equal(result.wrongWorkspace, true)
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => Boolean(window.api?.file?.readDraftChatImage))
  const restored = await page.evaluate(
    async ({ draftRequest, historyRequest }) => ({
      preview: await window.api.file.readDraftChatImage(draftRequest),
      history: await window.api.file.readMessageChatImages(historyRequest)
    }),
    result
  )
  assert.match(restored.preview, /^data:image\/webp;base64,/)
  assert.deepEqual(restored.history, [])
  console.log(
    "Feature image and document uploads, workspace mentions, persisted drafts and history authorization passed"
  )
}

async function verifyLinkedImageHistory(page, { chat, threadId, workspacePath, botName, bytes, message, filename }) {
  const openQuestionImage = (number, row, name) => verifyQuestionImage(page, chat, number, row, name)
  const waitForIdle = () => page.waitForFunction(async id =>
    (await window.api.threads.get(id)).status === "idle", threadId, { timeout: 90_000 })
  const link = page.getByRole("button", { name: "关联为 Bot 任务", exact: true })
  const more = page.getByRole("button", { name: "更多任务操作", exact: true })
  const associate = async title => {
    await waitForIdle()
    await link.click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("combobox").selectOption({ label: botName })
    await dialog.getByLabel("任务名称").fill(title)
    await dialog.getByLabel("任务目标").fill("Keep the figures visible throughout this conversation.")
    await dialog.getByRole("button", { name: "关联此会话", exact: true }).click()
    await more.waitFor()
  }
  await associate("Image history work")
  await openQuestionImage(1, message, filename)

  await page.getByRole("button", { name: "获取控制权", exact: true }).click()
  const editor = chat.locator('[data-bot-owner-composer]').locator('textarea, [role="textbox"][contenteditable="true"]').last()
  const workFilename = "linked-work-figure.png"
  const workQuestion = "Inspect the linked work figure."
  await submitImage(page, chat.getByRole("button", { name: "添加文件", exact: true }),
    editor, workFilename, bytes, workQuestion)
  const workMessage = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: workQuestion })
  await page.waitForFunction(async id => {
    const snapshot = await window.api.bots.snapshot()
    const tasks = snapshot.tasks.filter(task => task.threadId === id)
    return tasks.length > 0 && tasks.every(task => !["queued", "running", "waiting_user"].includes(task.state))
  }, threadId, { timeout: 90_000 })
  await waitForIdle()
  await openQuestionImage(3, workMessage, workFilename)
  await more.click()
  await page.getByRole("button", { name: "解除任务关联", exact: true }).click()
  await page.getByRole("button", { name: "确认解除", exact: true }).click()
  await link.waitFor()
  await openQuestionImage(3, workMessage, workFilename)
  await page.reload({ waitUntil: "domcontentloaded" })
  const saved = await page.evaluate(id => window.api.threads.get(id), threadId)
  await page.getByText(saved.title, { exact: true }).first().click()
  const ids = [
    await openQuestionImage(1, message, filename),
    await openQuestionImage(3, workMessage, workFilename)
  ]
  assert.ok(ids.every(Boolean))
  const foreignResults = await page.evaluate(async ({ ids, workspacePath }) => {
    const api = window.api
    const other = await api.threads.create({ title: "Unrelated image history", workspacePath })
    const token = other.metadata?.cmb_thread_incarnation
    const incarnation = token ? "uuid:" + token : "legacy:" + new Date(other.created_at).getTime()
    return Promise.all(ids.map(async messageId => {
      const images = await api.file.readMessageChatImages({
        threadId: other.thread_id, messageId, workspacePath, incarnation
      })
      return images.length
    }))
  }, { ids, workspacePath })
  assert.deepEqual(foreignResults, [0, 0], "another thread cannot read these messages' image receipts")
  await associate("New work on the same conversation")
  await openQuestionImage(1, message, filename)
  await openQuestionImage(3, workMessage, workFilename)
  console.log("Ordinary and work images survived link, unlink, reload and reassociation with cross-thread isolation")
}

async function submitImage(page, drop, composer, filename, bytes, question, previewName = filename, copies = 1) {
  const dataTransfer = await page.evaluateHandle(({ filename, bytes, copies }) => {
    const data = new DataTransfer()
    for (let index = 0; index < copies; index++)
      data.items.add(new File([Uint8Array.from(bytes)], index ? `extra-${index}-${filename}` : filename))
    return data
  }, { filename, bytes: Array.from(bytes), copies })
  try {
    await drop.dispatchEvent("drop", { dataTransfer })
    await page.getByRole("button", { name: `预览图片 ${previewName}`, exact: true }).waitFor()
    if (copies > 1) await page.getByRole("button", { name: `预览图片 extra-${copies - 1}-${filename}`, exact: true }).waitFor()
    await composer.fill(question)
    await composer.press("Enter")
  } finally {
    await dataTransfer.dispose()
  }
}

async function submitDocuments(page, drop, composer, files, question) {
  const dataTransfer = await page.evaluateHandle(files => {
    const data = new DataTransfer()
    for (const file of files) data.items.add(new File([Uint8Array.from(file.data)], file.name))
    return data
  }, files)
  try {
    await drop.dispatchEvent("drop", { dataTransfer })
    for (const count of [1, 20])
      await page.getByRole("button", { name: `含 ${count} 张图`, exact: true }).waitFor()
    await composer.fill(question)
    await composer.press("Enter")
  } finally {
    await dataTransfer.dispose()
  }
}

async function verifyDocumentImageGroup(page, chat, number, row, imageCount, samples) {
  await chat.getByRole("button", { name: `滚动到第 ${number} 次提问`, exact: true }).click()
  const toggle = row.getByRole("button", { name: new RegExp(`含 ${imageCount} 张图$`) })
  await toggle.waitFor()
  const started = performance.now()
  await toggle.click()
  const firstPage = toggle.locator("..").locator("img")
  await firstPage.nth(Math.min(4, imageCount) - 1).waitFor({ state: "attached" })
  await firstPage.evaluateAll(images => Promise.all(images.map(img => img.decode())))
  const elapsed = Math.round(performance.now() - started)
  const peakKiB = await app.evaluate(({ app }) => Math.max(0, ...app.getAppMetrics()
    .filter(process => process.type === "Tab").map(process => process.memory.peakWorkingSetSize)))
  console.log(`Document of ${imageCount} figures, first page ${elapsed} ms, renderer peak ${peakKiB} KiB`)
  for (const [filename, dimensions] of samples)
    await verifyInlineImage(page, row, filename, dimensions)
}

async function verifyQuestionImage(page, chat, number, row, filename, dimensions) {
  const marker = chat.getByRole("button", { name: `滚动到第 ${number} 次提问`, exact: true })
  await verifyInlineImage(page, row, filename, dimensions, marker)
  return row.getAttribute("data-chat-message-id")
}

async function verifyInlineImage(page, message, filename, dimensions = [12, 6], marker) {
  const preview = message.getByRole("button", { name: `预览图片 ${filename}`, exact: true })
  const thumbnail = preview.locator("img")
  const gallery = message.getByTestId("message-image-gallery")
  // A reload, new reply or image decode can replace the virtual row and shift its scroll
  // anchor. Reacquire the current gallery as a reader would until the thumbnail arrives.
  const deadline = Date.now() + 30_000
  if (marker) await marker.click()
  for (;;) {
    const mounted = await gallery.evaluateAll(elements => {
      elements[0]?.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
      return elements.length > 0
    })
    if (!mounted && marker) await marker.click()
    try {
      await thumbnail.waitFor({ state: "attached", timeout: 750 })
      break
    } catch (error) {
      if (error.name !== "TimeoutError" || Date.now() >= deadline) throw error
    }
  }
  const pixels = await thumbnail.evaluate(async img => {
    await img.decode()
    return [img.naturalWidth, img.naturalHeight]
  }, undefined, { timeout: 60_000 })
  assert.deepEqual(pixels, dimensions)
  await preview.click()
  const dialog = page.getByRole("dialog", { name: filename })
  await dialog.getByRole("img", { name: filename }).evaluate(img => img.decode())
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
}

async function verifyBotDraftComposerPreview(page, bytes) {
  await page.getByText("Bots", { exact: true }).first().click()
  await page.getByText("Attachment Preview Bot", { exact: true }).first().click()
  const chat = page.locator('[data-chat-surface="bot"]')
  const attach = chat.getByRole("button", { name: "添加文件", exact: true })
  await attach.waitFor()
  const filename = "bot-composer-preview.png"
  const dataTransfer = await page.evaluateHandle(({ filename, bytes }) => {
    const data = new DataTransfer()
    data.items.add(new File([Uint8Array.from(bytes)], filename))
    return data
  }, { filename, bytes: Array.from(bytes) })
  try {
    await attach.dispatchEvent("drop", { dataTransfer })
    const preview = chat.getByRole("button", { name: `预览图片 ${filename}` })
    await preview.click()
    const dialog = page.getByRole("dialog", { name: filename })
    await dialog.getByRole("img", { name: filename }).evaluate(node => node.decode())
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await chat.getByRole("button", { name: `移除附件 ${filename}` }).click()
    await preview.waitFor({ state: "detached" })
  } finally {
    await dataTransfer.dispose()
  }
}

async function verifyImageSendPresentation(app, page, threadId, workspacePath, bytes) {
  await page.evaluate(async ({ threadId, workspacePath }) => {
    await window.api.models.setCustomConfig({
      id: "attachment-queue-fixture", name: "Attachment queue fixture",
      baseUrl: "http://127.0.0.1:9/v1", model: "fixture", apiKey: "fixture",
      maxTokens: 64000, maxOutputTokens: 2048, inputModalities: ["text", "image"]
    })
    await window.api.models.setDefault("custom:attachment-queue-fixture")
    await window.api.routing.setMode("pinned")
    await window.api.workspace.set(threadId, workspacePath)
    await window.api.threads.patchMetadata(threadId, { set: { model: "custom:attachment-queue-fixture" } })
  }, { threadId, workspacePath })
  await app.evaluate(({ ipcMain }) => {
    const statusChannel = "workspace:chatImageSubmissionStatus"
    const originalStatus = ipcMain._invokeHandlers.get(statusChannel)
    const fixture = globalThis.attachmentQueueFixture = { hold: true, runs: [], cancelled: false }
    ipcMain.removeHandler(statusChannel)
    ipcMain.handle(statusChannel, async (event, request) => {
      if (fixture.hold) {
        fixture.hold = false
        await new Promise(resolve => { fixture.releaseStatus = resolve })
      }
      if (fixture.runs.some(run => run.request.userMessageId === request.messageId))
        return fixture.cancelled ? "cancelled" : "running"
      return originalStatus(event, request)
    })
    const originalCancel = ipcMain._invokeHandlers.get("agent:cancel")
    ipcMain.removeHandler("agent:cancel")
    ipcMain.handle("agent:cancel", (event, request) => {
      if (!fixture.runs.some(run => run.request.threadId === request.threadId)) return originalCancel(event, request)
      fixture.cancelled = true
    })
    ipcMain.removeAllListeners("agent:invoke")
    ipcMain.on("agent:invoke", (event, request) => {
      fixture.runs.push({ request, sender: event.sender,
        channel: "agent:stream:" + request.threadId + ":request:" + encodeURIComponent(request.streamRequestId) })
    })
  })
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText("Attachment smoke", { exact: true }).first().click()
  const chat = page.locator('[data-chat-thread-id="' + threadId + '"]')
  const composer = chat.locator("textarea.composer-textarea")
  const queue = chat.locator("[data-chat-queued-list]")
  const sending = chat.getByText("正在发送图片消息…", { exact: true })
  const waitForFixture = async predicate => {
    for (let tries = 0; tries < 200; tries++) {
      if (await app.evaluate(predicate)) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error("Timed out waiting for attachment submission fixture")
  }
  const dropFile = async (name, content) => {
    const dataTransfer = await page.evaluateHandle(({ name, content }) => {
      const data = new DataTransfer()
      data.items.add(new File([Uint8Array.from(content)], name))
      return data
    }, { name, content: Array.from(content) })
    try {
      await composer.dispatchEvent("drop", { dataTransfer })
      await chat.getByText(name, { exact: true }).waitFor()
    } finally {
      await dataTransfer.dispose()
    }
  }
  const sendImage = async (name, question) => {
    await dropFile(name, bytes)
    await composer.fill(question)
    await composer.press("Enter")
  }

  await dropFile("draft-preview.png", bytes)
  const preview = chat.getByRole("button", { name: "预览图片 draft-preview.png" })
  await preview.click()
  const dialog = page.getByRole("dialog", { name: "draft-preview.png" })
  const image = dialog.getByRole("img", { name: "draft-preview.png" })
  assert.equal(await image.evaluate(async node => { await node.decode(); return node.naturalWidth }), 12)
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  await chat.getByRole("button", { name: "移除附件 draft-preview.png" }).click()
  await preview.waitFor({ state: "detached" })

  await dropFile("draft-preview.docx", visualDocx([bytes, bytes]))
  const docToggle = chat.getByRole("button", { name: "含 2 张图", exact: true })
  await docToggle.waitFor()
  await docToggle.click()
  await chat.getByRole("button", { name: /预览图片.*draft-preview\.docx/ }).nth(1).waitFor()
  await chat.getByRole("button", { name: "移除附件 draft-preview.docx" }).click()

  await sendImage("cancel-before-handoff.png", "Cancel this visual turn")
  await waitForFixture(() => Boolean(globalThis.attachmentQueueFixture.releaseStatus))
  await sending.waitFor()
  assert.equal(await queue.count(), 0, "an idle first image has no queue badge")
  await chat.getByRole("button", { name: "取消发送" }).click()
  await sending.waitFor({ state: "hidden" })
  await app.evaluate(() => globalThis.attachmentQueueFixture.releaseStatus())

  await composer.fill("/browser")
  await chat.getByRole("option", { name: /^内置浏览器(?:\s|$)/ }).click()
  await chat.getByRole("button", { name: "移除内置浏览器" }).waitFor()
  await sendImage("send-now.png", "First accepted image")
  await waitForFixture(() => globalThis.attachmentQueueFixture.runs.length > 0)
  const accepted = await app.evaluate((_electron, workspace) => {
    const { runs } = globalThis.attachmentQueueFixture
    const run = runs[0]
    run.sender.send(run.channel, { type: "custom", data: { type: "user_prompt_accepted", workspacePath: workspace } })
    return {
      total: runs.length, id: run.request.userMessageId,
      files: run.request.chatImages, message: run.request.message
    }
  }, workspacePath)
  assert.equal(accepted.total, 1)
  assert.deepEqual(accepted.files.map(file => file.filename), ["send-now.png"])
  assert.match(accepted.message, /^<builtin-browser-instructions>[\s\S]*devclaw-in-app-browser 技能/)
  assert.ok(accepted.message.includes("</builtin-browser-instructions>\nFirst accepted image"))
  await chat.locator('[data-chat-message-id="' + accepted.id + '"]').waitFor()
  await sending.waitFor({ state: "hidden" })
  assert.equal(await queue.count(), 0, "an acknowledged image is only shown in the transcript")
  await chat.getByRole("button", { name: "停止生成" }).waitFor()
  await sendImage("wait-behind-turn.png", "Remove this waiting image")
  await queue.getByText(/Remove this waiting image/).waitFor()
  await queue.getByRole("button", { name: "删除", exact: true }).click()
  await queue.waitFor({ state: "hidden" })
  // Lose the renderer stream, then hold the first receipt read after reload.
  await app.evaluate(() => {
    const fixture = globalThis.attachmentQueueFixture
    fixture.hold = true
    fixture.releaseStatus = undefined
  })
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText("Attachment smoke", { exact: true }).first().click()
  await waitForFixture(() => Boolean(globalThis.attachmentQueueFixture.releaseStatus))
  await composer.fill("Wait until the existing image settles")
  // Receipt recovery can start before the renderer stream is ready after reload.
  // Click waits for the real submit control to become enabled; Enter does not.
  await chat.getByRole("button", { name: "发送消息", exact: true }).click()
  await queue.getByText(/Wait until the existing image settles/).waitFor()
  assert.equal(await app.evaluate(() => globalThis.attachmentQueueFixture.runs.length), 1,
    "ordinary chat cannot preempt an in-flight image during receipt recovery")
  await app.evaluate(() => globalThis.attachmentQueueFixture.releaseStatus())
  await chat.getByText("图片消息正在处理…", { exact: true }).waitFor()
  await queue.getByRole("button", { name: "删除", exact: true }).click()
  await queue.waitFor({ state: "hidden" })
  await chat.getByRole("button", { name: "停止生成" }).click()
  await waitForFixture(() => globalThis.attachmentQueueFixture.cancelled)
  await chat.getByText("图片消息正在处理…", { exact: true }).waitFor({ state: "hidden" })
  assert.equal(await queue.count(), 0, "a confirmed stop clears the outbox")
  const total = await app.evaluate(() => globalThis.attachmentQueueFixture.runs.length)
  assert.equal(total, 1, "cancelling the preparation or deleting the waiting image never invokes the model")

  const nextWorkspace = join(workspacePath, "alternate-workspace")
  await mkdir(nextWorkspace)
  await page.evaluate(async ({ threadId, workspacePath, nextWorkspace, png }) => {
    const thread = await window.api.threads.get(threadId)
    const token = thread.metadata?.cmb_thread_incarnation
    const incarnation = token ? "uuid:" + token : "legacy:" + new Date(thread.created_at).getTime()
    const id = crypto.randomUUID()
    const staged = await window.api.file.parseBytes({
      threadId, workspacePath, fileName: "old-workspace.png", bytes: Uint8Array.from(png).buffer
    })
    if (!staged.attachment?.image) throw new Error(staged.error || "Image staging failed")
    const image = { id: staged.attachment.image.id, filename: "old-workspace.png", slot: 0 }
    await window.api.file.updateImageOwners({
      action: "pin", threadId, workspacePath, incarnation, messageId: id, ids: [image.id]
    })
    const common = { created_at: new Date(), updated_at: new Date(), modelId: "custom:attachment-queue-fixture" }
    localStorage.setItem("cmbcowork:message-queue:" + threadId, JSON.stringify([
      { ...common, id, text: "Old workspace image", chatImages: [image],
        attachmentModelBlocks: '\n<attachment filename="old-workspace.png" media="image" slot="0" />',
        imageDelivery: { workspacePath, incarnation, source: "fixture" } },
      { ...common, id: crypto.randomUUID(), text: "Successor in new workspace" }
    ]))
    await window.api.workspace.set(threadId, nextWorkspace)
  }, { threadId, workspacePath, nextWorkspace, png: Array.from(bytes) })
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText("Attachment smoke", { exact: true }).first().click()
  await chat.getByText(/图片消息属于原工作区或原会话/).waitFor()
  await queue.getByText(/Old workspace image/).locator("..").getByRole("button", { name: "删除", exact: true }).click()
  await waitForFixture(() => globalThis.attachmentQueueFixture.runs.length === 2)
  assert.match(await app.evaluate(() => globalThis.attachmentQueueFixture.runs[1].request.message),
    /Successor in new workspace/)
}
