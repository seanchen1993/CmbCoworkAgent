/** Real renderer -> preload -> main -> bundled document and image Workers. Build first. */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { createServer as httpsServer } from "node:https"
import { loopbackTls } from "./support/format-session.mjs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron } from "playwright"
import { expect } from "playwright/test"
import sharp from "sharp"
import { require as requireTypeScript } from "tsx/cjs/api"
const { submittedAttachmentImages } = requireTypeScript("../src/shared/file-attachment.ts", import.meta.url)
const { buildAttachmentMessageParts } = requireTypeScript("../src/shared/attachment-message-parts.ts", import.meta.url)

import { visualDocx, visualXlsx, visualPdf, visualPptx } from "./support/document-attachment-fixtures.mjs"
import { useDiskAttachments, diskTransfer, waitForPreflight, previewDocumentImages, scrollTextPreviewToEnd, verifyBotJobs, verifyFileJobs, verifyInlineAttachment, verifyProjectJobs } from "./support/file-jobs-e2e.mjs"
import { openBotChats } from "./support/open-bot-chats.cjs"
const root = resolve(import.meta.dirname, "..")
const demand = process.argv.includes("--demand") || process.argv.includes("--bot-demand")
const viewerPerf = process.argv.includes("--viewer-perf")
const xlsxHidden = process.argv.includes("--xlsx-hidden")
const deferred = demand || viewerPerf || process.argv.includes("--deferred")
const desktopQa = deferred || process.argv.includes("--desktop-qa")
const botStopEarly = process.argv.includes("--bot-stop-early")
const botLibrary = process.argv.includes("--bot-library")
const botInlineOnly = botLibrary || botStopEarly || process.argv.includes("--bot-inline")
const rollbackOnly = process.argv.includes("--rollback")
const inlineOnly = rollbackOnly || process.argv.includes("--inline")
const stopEarly = process.argv.includes("--stop-early")
const stopCards = stopEarly || process.argv.includes("--stop-cards")
const stopQuestion = "STOP_AFTER_SEND 能看到吗"
const disconnectWhileRunning = process.argv.includes("--unconfirmed-running")
const unconfirmed = disconnectWhileRunning || process.argv.includes("--unconfirmed")
const disconnectedQuestion = "DISCONNECT_AFTER_SEND 能看到吗"
const cardsOnly = stopCards || unconfirmed || process.argv.includes("--cards")
const formats = process.argv.includes("--formats")
const selectionOnly = process.argv.includes("--selection")
const largeFiles = selectionOnly || process.argv.includes("--large-files")
const baseline = process.argv.includes("--fair-baseline")
const fairFiles = baseline || process.argv.includes("--fair-files")
const onlyFileJobs = process.argv.includes("--file-jobs")
const matrixOnly = process.argv.includes("--attachment-matrix")
const botMatrixOnly = process.argv.includes("--bot-matrix")
const profile = await mkdtemp(join(tmpdir(), "chat-attachment-e2e-"))
useDiskAttachments(profile)
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|systemroot|windir|comspec|pathext|os|processor_architecture|number_of_processors|programfiles.*)$/i.test(key)))
for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_CACHE_HOME", "CMB_COWORK_AGENT_HOME", "TEMP"]) {
  env[key] = join(profile, key)
  await mkdir(env[key])
}
// Legacy receipt and direct-delivery fixtures opt out. Deferred fixtures exercise the app default.
if (!deferred) env.CMB_ATTACHMENT_ON_DEMAND = "0"
env.HOME = env.USERPROFILE
env.TMP = env.TEMP
env.CMB_E2E_ELECTRON_BIN = createRequire(import.meta.url)("electron")
env.CMB_E2E_DISABLE_GPU = "1"
const legacyPreview = process.argv.includes("--legacy-preview")
if (legacyPreview) env.CMB_ATTACHMENT_D41_DISABLED = "1"
if (baseline && process.env.CMB_ATTACHMENT_D41_DISABLED === "1") env.CMB_ATTACHMENT_D41_DISABLED = "1"
env.HTTPS_PROXY = env.HTTP_PROXY = "http://127.0.0.1:9"
env.NO_PROXY = "localhost,127.0.0.1"
const packaged = process.env.CHAT_ATTACHMENT_PACKAGED_EXECUTABLE
let app
let launchFixture, tls
try {
  if (demand) {
    tls = await loopbackTls(profile)
    env.NODE_EXTRA_CA_CERTS = tls.caPath
  }
  const skillDir = join(env.CMB_COWORK_AGENT_HOME, "skills", "attachment-report")
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: attachment-report\ndescription: Inspect fixture reports.\n---\nDescribe the supplied report.")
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
  await seedFeatureWorkspace(profile)
  launchFixture = () => _electron.launch({
    executablePath: packaged || (process.platform === "win32"
      ? join(root, "tests/support/electron-launcher.cmd") : env.CMB_E2E_ELECTRON_BIN),
    args: [...(packaged ? [] : [join(root, process.env.CMB_E2E_OUT || "out", "main/index.js")]),
      "--disable-gpu", "--proxy-server=http://127.0.0.1:9", "--user-data-dir=" + join(profile, "electron")],
    cwd: root, env, timeout: 60_000
  }).then(instance => {
    instance.context().setDefaultTimeout(30_000)
    return instance
  })
  app = await launchFixture()
  const page = await app.firstWindow()
  // Keep historical galleries outside the initial transcript viewport on large monitors too.
  await page.setViewportSize({ width: 1024, height: 600 })
  await page.waitForFunction(() => Boolean(window.api?.file?.parseBytes))
  assert.equal(await page.evaluate(() => window.api.attachmentOnDemand), deferred)
  // Only the isolated bridge may derive native paths. Test both entry points
  // before creating a conversation, so malformed requests cannot touch disk.
  assert.deepEqual(await page.evaluate(async () => {
    const rejected = async promise => {
      try { await promise; return false } catch (error) { return String(error).includes("附件来源无效") }
    }
    return Promise.all([
      rejected(window.electron.ipcRenderer.invoke("file-jobs:reserve", {}, [], {}, [""])),
      rejected(window.api.file.reserveJobs({}, [], {}, { map: () => [] })),
      rejected(window.api.file.reserveJobs({}, [], {}, [null]))
    ])
  }), [true, true, true])
  const bytes = await sharp({ create: { width: 12, height: 6, channels: 3, background: "blue" } }).png().toBuffer()
  if (xlsxHidden || desktopQa || fairFiles || formats || cardsOnly || largeFiles || onlyFileJobs || inlineOnly || botInlineOnly || botMatrixOnly) await verifySentImageHistory(page, profile, bytes)
  else await verifyAllAttachments(page, bytes)
} finally {
  try {
    await app?.close()
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

// Reload can select a different chat. Older fixtures can be folded below
// the first five workspace rows, and titles need not be unique.
async function openAttachmentChat(page, threadId, title) {
  const row = page.locator(`[data-sidebar-thread-id="${threadId}"]:visible`).first()
  const expand = page.locator("aside:visible [data-sidebar-group]")
    .getByRole("button", { name: /展开显示/ }).first()
  const deadline = Date.now() + 30_000
  const target = title ? row.getByText(title, { exact: true }) : row
  // Reload hydrates the sidebar in stages. A previously visible row can be
  // folded again when the remaining groups arrive. Keep the exact ID check.
  while (true) {
    if (Date.now() >= deadline) throw new Error("Could not reveal attachment chat " + threadId)
    try {
      if (await target.isVisible()) {
        await target.click({ timeout: 1500 })
        break
      }
      if (await expand.isVisible()) await expand.click({ timeout: 1500 })
      else await row.or(expand).first().waitFor({ timeout: 1500 })
    } catch (error) {
      if (error.name !== "TimeoutError") throw error
    }
  }
  await page.locator(`[data-chat-thread-id="${threadId}"]:visible`).first().waitFor()
}

async function verifyAllAttachments(page, bytes) {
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
  if (legacyPreview || process.argv.includes("--busy")) return verifyImageSendPresentation(app, page, result.threadId, profile, bytes)
  await verifyBotAttachmentPreviews(page, bytes, docx)
  await verifyFeatureImageAttachments(page, profile, bytes, docx)
  await verifySentImageHistory(page, profile, bytes)
  await verifyImageSendPresentation(app, page, result.threadId, profile, bytes)
  await verifyBotDraftComposerPreview(page, bytes)
  console.log("Attachment previews, image send, cancellation, reload, stop and workspace recovery passed")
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
  let rejectFirstTextRecipient = true
  const modelRequests = []
  let dropConnection
  const groupQuestion = "Describe the group color swatch."
  const groupDocs = "Compare both group reports."
  const skillQuestion = "A2 selected skill attachment inspection"
  const revisitQuestion = "看一下上一份材料，第二个标记是哪种颜色？"
  const viewQuestion = "再看看上次发的图片。"
  let releaseSkillWorker
  let releasePrivate
  const privateGate = new Promise(resolve => { releasePrivate = resolve })
  let finishPrivate
  const privateReplyGate = new Promise(resolve => { finishPrivate = resolve })
  const skillWorkerGate = new Promise(resolve => { releaseSkillWorker = resolve })
  const dispatchedTransfers = new Set()
  const serve = tls ? handler => httpsServer({ key: tls.key, cert: tls.cert }, handler) : createServer
  const server = serve(async (request, response) => {
    try {
      let raw = ""
      for await (const part of request) raw += part
      const body = JSON.parse(raw)
      const requestId = modelRequests.push(body)
      if (desktopQa) {
        const { replyToReview } = await import("./support/document-review-e2e.mjs")
        if (await replyToReview(body, response)) return
      }
      if (desktopQa && /D6_[A-Z]+|用户仅附文件/.test(JSON.stringify(body.messages?.findLast(
        m => m.role === "user" && !String(m.content).startsWith("<bot_reply_reminder>")
      )))) {
        const { answerQuestion } = await import("./support/desktop-qa-e2e.mjs")
        answerQuestion(body, response)
        return
      }
      const latest = body.messages?.filter(m => m.role === "user").at(-1)?.content
      if (selectionOnly && JSON.stringify(latest ?? "").includes("D42_REDIRECT")) {
        if (request.url === "/forbidden") response.writeHead(400).end()
        else response.writeHead(307, { location: "/forbidden" }).end()
        return
      }
      if (unconfirmed && JSON.stringify(latest ?? "").includes(disconnectedQuestion)) {
        // Accept the entire body but drop the connection without an HTTP status or receipt.
        if (disconnectWhileRunning && !dropConnection) dropConnection = () => response.destroy()
        else response.destroy()
        return
      }
      if ((stopCards || botInlineOnly) && JSON.stringify(latest ?? "").includes(stopQuestion)) return
      if (botInlineOnly && JSON.stringify(latest ?? "").includes("D42_CONFIRMED_STOP")) {
        response.writeHead(200, { "Content-Type": "text/event-stream" })
        response.write("data: " + JSON.stringify({ id: "d42-private-stop", model: body.model,
          object: "chat.completion.chunk", created: 1, choices: [{ index: 0,
            delta: { role: "assistant", content: "D42_PRIVATE_REPLY" }, finish_reason: null }] }) + "\n\n")
        return
      }
      const livePrivate = botInlineOnly && raw.includes("private 能看到吗")
      if (livePrivate) await privateGate
      if (JSON.stringify(body.messages?.filter(m => m.role === "user").at(-1)?.content ?? "").includes("A2 rejected desktop input")) {
        response.writeHead(400, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "Fixture rejects the desktop attachment" } }))
        return
      }
      if (rejectFirstTextRecipient && (body.model === "attachment-text" && raw.includes("A2 mixed recipient report") ||
          fairFiles && body.model === "image-history" && raw.includes("D41_GROUP_DELIVERY"))) {
        rejectFirstTextRecipient = false
        response.writeHead(400, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "Fixture rejects the first text delivery" } }))
        return
      }
      receivedImage ||= body.messages?.some(message => Array.isArray(message.content) &&
        message.content.some(part => part.type === "image_url" &&
          part.image_url.url.startsWith("data:image/webp;base64,")))
      const skillTurn = request.url?.startsWith("/routed/v1/") && body.model === "routed-attachment"
      const transfer = (botMatrixOnly || process.argv.includes("--bot-transfer")) && JSON.stringify(latest ?? "").match(/TRANSFER_(DENY|ALLOW)/)?.[0]
      const original = transfer && !dispatchedTransfers.has(transfer) &&
        body.tools?.some(t => t.function?.name === "bot_work_create")
      if (original) dispatchedTransfers.add(transfer)
      if (botMatrixOnly && transfer) {
        const visible = await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some(win => win.isVisible()))
        console.log("Fixture transfer", transfer, { visible, dispatched: !!original,
          available: !!body.tools?.some(t => t.function?.name === "bot_work_create") })
      }
      const revisit = typeof latest === "string" && latest.includes(revisitQuestion) &&
        body.messages.at(-1)?.role === "user" && body.tools?.some(tool => tool.function?.name === "bot_work_input")
      const view = typeof latest === "string" && latest.includes(viewQuestion) &&
        body.messages.at(-1)?.role === "user" && body.tools?.some(tool => tool.function?.name === "view_image")
      const dispatch = original || view || revisit || (skillTurn && body.tool_choice?.function?.name === "bot_skill_dispatch")
      if (skillTurn && !dispatch && body.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === "image_url")))
        await skillWorkerGate
      // A group participant may end its task with (pass); this fixture asks for no public artifact.
      // The two group preview probes check attachment delivery. A plain final
      // reply would provoke repeated missing group-message receipt prompts.
      const groupPreview = [groupQuestion, groupDocs].some(question =>
        JSON.stringify(latest ?? "").includes(question))
      const noPublicReply = groupPreview || raw.includes("A2 mixed recipient report") || raw.includes("B mixed file job report") ||
        raw.includes("D42_GROUP_AUTO") ||
        (fairFiles && raw.includes("D41_GROUP_DELIVERY"))
      const content = livePrivate ? "Private card reply completed." : noPublicReply ? "(pass)" : answer
      // Reusing a provider message ID replaces an earlier turn in the tool loop.
      const base = { id: `inline-image-reply-${requestId}`, created: 1, model: body.model }
      const toolCall = original ? { id: "call-" + transfer, type: "function", function: {
        name: "bot_work_create", arguments: JSON.stringify({ title: "Edit " + transfer,
          goal: "WORK_ONLY_" + transfer, requestKey: "edit-" + transfer, inputFileIds: ["document-1"] })
      } } : view
        ? { id: "call-view", type: "function", function: {
            name: "view_image", arguments: JSON.stringify({ source: "previous" }) } }
        : revisit
        ? { id: "call-revisit", type: "function", function: {
            name: "bot_work_input", arguments: JSON.stringify({ previousImages: true }) } }
        : { id: "call-attachment-dispatch", type: "function", function: {
            name: "bot_skill_dispatch", arguments: JSON.stringify({ title: "A2 fixture inspection",
              ...(raw.includes("D42_WORK_REQUEST") ? { remainingRequest: { kind: "answer", quote: "顺便回答1+1" } } : {}),
              confirmation: {
              kind: "new", text: "I will inspect the selected report." } }) } }
      const message = dispatch ? { role: "assistant", content: null, tool_calls: [toolCall] } : { role: "assistant", content }
      const finishReason = dispatch ? "tool_calls" : "stop"
      if (body.stream) {
        response.writeHead(200, { "Content-Type": "text/event-stream" })
        const chunk = dispatch ? { ...message, tool_calls: [{ index: 0, ...toolCall }] } : message
        const chunks = livePrivate
          ? [[{ role: "assistant", content: "Private card reply " }, null],
            [{ content: "completed." }, null], [{}, finishReason]]
          : [[chunk, null], [{}, finishReason]]
        for (const [delta, finish] of chunks) {
          response.write("data: " + JSON.stringify({ ...base, object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n")
          if (livePrivate && delta.role === "assistant") await privateReplyGate
        }
        response.end("data: [DONE]\n\n")
      } else {
        response.writeHead(200, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [
          { index: 0, message, finish_reason: finishReason }
        ] }))
      }
    } catch {
      response.writeHead(400).end()
    }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const modelUrl = (tls ? "https" : "http") + "://127.0.0.1:" + server.address().port + "/v1"
  try {
    await page.evaluate(async ({ baseUrl, demand }) => {
      const api = window.api
      if (demand) for (const id of ["plain", "qa-text"]) {
        await api.models.setCustomConfig({ id, name: id, baseUrl, model: id,
          ...(id === "plain" ? { documentTools: "none" } : {}),
          apiKey: "fixture", maxTokens: 64000, maxOutputTokens: 2048, inputModalities: ["text"] })
      }
      await api.models.setCustomConfig({ id: "image-history", ...(demand ? { documentTools: "image" } : {}), name: "Image history", baseUrl,
        model: "image-history", apiKey: "fixture", maxTokens: 64000, maxOutputTokens: 2048,
        inputModalities: ["text", "image"], imageInputLimits: { estimatedTokensPerImage: 128 } })
      await api.models.setCustomConfig({ id: "routed-attachment", name: "Routed attachment",
        baseUrl: baseUrl.replace("/v1", "/routed/v1"), model: "routed-attachment", apiKey: "fixture",
        maxTokens: 64000, maxOutputTokens: 2048, inputModalities: ["text", "image"] })
      const model = "custom:image-history"
      await api.models.setDefault(model)
      await api.routing.setMode("pinned")
    }, { baseUrl: modelUrl, demand })
    if (xlsxHidden) {
      const { verifyHiddenWorkbook } = await import("./support/xlsx-hidden-e2e.mjs")
      return await verifyHiddenWorkbook({ app, page, workspacePath, requests: modelRequests, deferred })
    }
    if (desktopQa) {
      const { verifyDesktopQa } = viewerPerf
        ? { verifyDesktopQa: (await import("./support/viewer-performance-e2e.mjs")).verifyViewerPerformance }
        : deferred
        ? await import("./support/deferred-attachment-e2e.mjs")
        : await import("./support/desktop-qa-e2e.mjs")
      return await verifyDesktopQa({ app, page, workspacePath, home: env.CMB_COWORK_AGENT_HOME, png: bytes, requests: modelRequests,
        baseUrl: modelUrl,
        restart: async (seed) => {
          await app.close()
          seed?.(join(env.CMB_COWORK_AGENT_HOME, "cmbcoworkagent.sqlite"))
          app = await launchFixture()
          page = await app.firstWindow()
          return app
        } })
    }
    if (cardsOnly) {
      await configureTextEndpoint(page, server.address().port)
      await verifyAttachmentCards(page, workspacePath, bytes, modelRequests, () => dropConnection())
      return
    }
    if (fairFiles) {
      const { verifyFairFiles } = await import("./support/fair-files-e2e.mjs")
      await verifyFairFiles({ app, page, workspacePath, requests: modelRequests, baseline,
        baseUrl: "http://127.0.0.1:" + server.address().port + "/v1" })
      return
    }
    if (formats) {
      const { verifyChatFormats } = await import("./support/large-attachment-e2e.mjs")
      const context = { app, page, workspacePath, png: bytes, requests: modelRequests, formats,
        baseUrl: "http://127.0.0.1:" + server.address().port + "/v1" }
      await verifyChatFormats(context)
      await verifyProjectJobs(context)
      await verifyBotJobs(context)
      return
    }
    if (selectionOnly) {
      const { verifySelection } = await import("./support/attachment-selection-e2e.mjs")
      await verifySelection({ app, page, workspacePath, png: bytes, requests: modelRequests })
      await verifySelectedSkillHandoff(page, modelRequests)
      return
    }
    if (largeFiles) {
      const { verifyLargeFileJobs } = await import("./support/large-attachment-e2e.mjs")
      const context = { app, page, workspacePath, png: bytes, requests: modelRequests, large: true,
        baseUrl: "http://127.0.0.1:" + server.address().port + "/v1" }
      await verifyLargeFileJobs(context)
      await verifyProjectJobs(context)
      await verifyBotJobs(context)
      return
    }
    // History assertions navigate to questions 1 and 2, independent of the mixed-paste turn.
    const createThread = title => page.evaluate(async ({ title, workspacePath }) => {
      const api = window.api
      const thread = await api.threads.create({
        title, workspacePath, model: "custom:image-history", agentMode: "normal"
      })
      await api.workspace.set(thread.thread_id, workspacePath)
      return thread.thread_id
    }, { title, workspacePath })
    if (botMatrixOnly) {
      await configureTextEndpoint(page, server.address().port)
      const { withTransferProbe } = await import("./support/bot-transfer-probe.mjs")
      await withTransferProbe(app, page, async () => {
        await verifyBotTextDelivery(page, bytes, modelRequests)
        await verifyLinkedExcerptDelivery(page, workspacePath, bytes, modelRequests)
      })
      return
    }
    if (botLibrary) {
      await verifyBotLibrary(page, workspacePath, bytes)
      return
    }
    if (botInlineOnly) return await verifyBotJobs({ releasePrivate, finishPrivate, stopQuestion, botStopEarly, page, png: bytes, requests: modelRequests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` })
    const inlineTitle = "Mixed paste draft"
    if (!matrixOnly) await verifyInlineAttachment({
      page, threadId: await createThread(inlineTitle), title: inlineTitle, png: bytes, requests: modelRequests,
      rollback: rollbackOnly, reopen: inlineOnly ? async () => {
        const initial = await app.evaluate(() => process.pid)
        await app.close()
        if (rollbackOnly) env.CMB_ATTACHMENT_V2_DISABLED = "ordinary"
        app = await launchFixture()
        const next = await app.firstWindow()
        assert.notEqual(await app.evaluate(() => process.pid), initial)
        await next.waitForFunction(() => !!window.api?.file?.parseBytes)
        if (rollbackOnly) assert.equal(await next.evaluate(() => window.api.disabledAttachmentV2Writes), "ordinary")
        return next
      } : undefined })
    if (inlineOnly) return
    if (!matrixOnly) await verifyFileJobs({ app, page, workspacePath, png: bytes, requests: modelRequests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` })
    if (onlyFileJobs) return
    const title = "Sent image history"
    const threadId = await createThread(title)
    receivedImage = false
    await page.reload({ waitUntil: "domcontentloaded" })
    await openAttachmentChat(page, threadId, title)
    const chat = page.locator(`[data-chat-thread-id="${threadId}"]`)
    try { await verifyRoutedBotAttachment(page, bytes, modelRequests, skillQuestion, releaseSkillWorker) }
    finally { releaseSkillWorker() }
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
    await openAttachmentChat(page, threadId, saved.title)
    await verifyQuestionImage(page, chat, 1, message, filename)

    const docQuestion = "Compare the figures in this report."
    const docName = "illustrated-report.docx"
    const other = await sharp({ create: { width: 5, height: 8, channels: 3, background: "red" } }).png().toBuffer()
    const files = [
      { name: "text-only.txt", data: Array.from(new TextEncoder().encode("zero figures\n</attachment>\nverbatim tail")) },
      { name: docName, data: Array.from(visualDocx([other])) },
      { name: "independent.png", data: Array.from(bytes) },
      { name: docName, data: Array.from(visualDocx(Array.from({ length: 20 }, (_, i) => i % 2 ? other : bytes))) }
    ]
    await submitDocuments(page, composer, composer, files, docQuestion)
    const docMessage = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: docQuestion })
    await verifyDocumentImageGroup(page, chat, 2, docMessage, 20, docName, [
      [1],
      [4, [5, 8]]
    ])

    await verifySentFigure(page, docName, 5)
    await docMessage.getByRole("button", { name: "预览文档 " + docName }).first().click()
    await verifySentBody(page, 1)
    await verifySentFigure(page, docName, 1, [5, 8])
    await closeSentDocument(page)
    await docMessage.getByRole("button", { name: "预览文档 text-only.txt", exact: true }).click()
    await page.locator("[data-sent-document]").getByText(/verbatim tail/).first().waitFor()
    await closeSentDocument(page)
    const expectMixedRequest = async (question, direct = false) => {
      const deadline = Date.now() + 90_000
      let parts
      while (!parts && Date.now() < deadline) {
        parts = modelRequests.map(body => body.messages?.filter(msg => msg.role === "user").at(-1)?.content)
          .find(content => Array.isArray(content) && content.some(part => part.text?.includes(question)))
        if (!parts) await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.ok(parts, question + " must reach the isolated endpoint")
      const text = parts.filter(part => part.type === "text").map(part => part.text).join("\n")
      assert.ok(text.includes("zero figures\n</attachment>\nverbatim tail"), "mixed visual requests must preserve literal text")
      assert.match(text, /Row 20/)
      assert.doesNotMatch(text, /parentAttachmentId|figureIndex|previewImageBytes|embeddedImageSources/)
      const images = parts.filter(part => part.type === "image_url")
      const dimensions = await Promise.all(images.map(async part => {
        const meta = await sharp(Buffer.from(part.image_url.url.split(",")[1], "base64")).metadata()
        return [meta.width, meta.height]
      }))
      // Composer reads mixed documents on demand; legacy direct API sends all figures.
      assert.deepEqual(dimensions, direct
        ? [[5, 8], [12, 6], ...Array.from({ length: 20 }, (_, i) => i % 2 ? [5, 8] : [12, 6])]
        : [[12, 6]], question)
    }
    await expectMixedRequest(docQuestion)
    await verifyTextAttachmentDelivery(page, workspacePath, bytes, modelRequests, server.address().port, threadId)
    await verifyColdLegacyImageRouting(page, workspacePath, bytes, modelRequests, server.address().port)
    await page.reload({ waitUntil: "domcontentloaded" })
    await openAttachmentChat(page, threadId, saved.title)
    const docMarker = chat.getByRole("button", { name: "滚动到第 2 次提问", exact: true })
    for (const n of [1, 20]) {
      const restored = docMessage.getByRole("button", { name: "预览文档 " + docName }).nth(n === 20 ? 1 : 0)
      // Restoring scroll position can evict this virtual row after the initial jump.
      const deadline = Date.now() + 30_000
      for (;;) {
        await docMarker.click()
        await docMessage.evaluateAll(rows => rows[0]?.scrollIntoView({ block: "center", behavior: "instant" }))
        try {
          await restored.waitFor({ timeout: 1500 })
          break
        } catch (error) {
          if (error.name !== "TimeoutError" || Date.now() >= deadline) throw error
        }
      }
      assert.equal(await restored.getAttribute("aria-pressed"), "false")
      await restored.click()
      await verifySentBody(page, n)
      await closeSentDocument(page)
    }
    const botName = "Attachment Preview Bot"
    await chat.getByText(answer, { exact: true }).nth(1).waitFor({ timeout: 90_000 })
    await verifyLinkedImageHistory(page, { chat, threadId, workspacePath, botName, bytes, message, filename, modelRequests, revisitQuestion, viewQuestion })
    const resumed = modelRequests.find(body => JSON.stringify(
      body.messages?.filter(m => m.role === "user").at(-1)?.content
    )?.includes("Ordinary follow-up after unlinking the refused work"))
    assert.ok(resumed, "the new ordinary turn must reach the isolated HTTP endpoint")
    assert.equal(/A2 rejected desktop input from a linked work|refused-work\.png/.test(JSON.stringify(resumed.messages)),
      false, "the new ordinary request must omit the refused Bot attachment from provider history")
    assert.equal(modelRequests.filter(body => JSON.stringify(
      body.messages?.filter(m => m.role === "user").at(-1)?.content
    )?.includes("A2 rejected desktop input from a linked work")).length, 1,
    "unbinding and reloading a refused attachment must not dispatch it again")

    await openBotChat(page, botName)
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
    await openBotChat(page, botName)
    await verifyInlineImage(page, botMessage, botFilename)
    const beforeLookup = modelRequests.length
    await botComposer.fill(viewQuestion)
    await botComposer.press("Enter")
    const lookup = () => modelRequests.slice(beforeLookup).find(request =>
      request.messages?.some(message => message.role === "tool" && message.tool_call_id === "call-view"))
    await expect.poll(() => Boolean(lookup()), { timeout: 30_000 }).toBe(true)
    const botImages = request => request.messages.flatMap(message => Array.isArray(message.content)
      ? message.content.filter(part => part.type === "image_url").map(part => part.image_url.url) : [])
    assert.equal(botImages(modelRequests[beforeLookup]).length, 0)
    const original = modelRequests.find(request => request.messages?.some(m => m.role === "user" &&
      Array.isArray(m.content) && m.content.some(part => part.text?.includes(botQuestion))))
    assert.equal(botImages(original).length, 4)
    assert.deepEqual(botImages(lookup()), botImages(original))
    await bot.getByText(answer, { exact: true }).last().waitFor()
    async function verifyBotDocuments(drop, input, row, question) {
      await submitDocuments(page, drop, input, files, question)
      const reports = row.getByRole("button", { name: "预览文档 " + docName })
      const first = reports.first()
      const second = reports.nth(1)
      await second.waitFor()
      assert.equal(await first.getAttribute("aria-pressed"), "false")
      await second.click()
      await verifySentBody(page, 20)
      // Legacy Bot receipts can retain a selection label without a source position map.
      await verifySentFigure(page, docName, 5, undefined, true)
      await first.click()
      await verifySentBody(page, 1)
      await verifySentFigure(page, docName, 1, [5, 8], true)
      await closeSentDocument(page)
    }
    const botDocs = "Compare both private Bot reports."
    await verifyBotDocuments(bot.getByRole("button", { name: "添加文件", exact: true }), botComposer,
      bot.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: botDocs }), botDocs)
    const groupName = "Attachment Preview Group"
    await openBotChat(page, groupName)
    const groupComposer = page.locator(".bot-group-composer")
    const groupFilename = "group-history.png"
    await submitImage(page, groupComposer, groupComposer.getByRole("textbox"),
      groupFilename, bytes, groupQuestion, groupFilename, 4)
    const groupMessage = page.locator('.bot-group-message[data-user="true"]').filter({ hasText: groupQuestion })
    await verifyInlineImage(page, groupMessage, groupFilename)
    await groupMessage.locator('button[aria-label^="预览图片 "]').nth(3).waitFor()
    assert.equal(await groupMessage.locator('button[aria-label^="预览图片 "]').count(), 4)
    await page.reload({ waitUntil: "domcontentloaded" })
    await openBotChat(page, groupName)
    await verifyInlineImage(page, groupMessage, groupFilename)
    await verifyBotDocuments(groupComposer, groupComposer.getByRole("textbox"),
      page.locator('.bot-group-message[data-user="true"]').filter({ hasText: groupDocs }), groupDocs)
    console.log("Mixed same-name documents, ordered sidebar and full images passed in ordinary, private Bot and group chats")
    await expectMixedRequest(botDocs)
    await expectMixedRequest(groupDocs)
    await verifyProjectImageAttachments(page, workspacePath, bytes, modelRequests)
    await verifyMixedProjectMessages(page, workspacePath, files, expectMixedRequest)
    await verifyBotTextDelivery(page, bytes, modelRequests)
    await verifyLinkedExcerptDelivery(page, workspacePath, bytes, modelRequests)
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
    releasePrivate()
    finishPrivate()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

async function dropDeliveryFiles(page, drop, files) {
  const transfer = await diskTransfer(page, files.map(file => [file.filename, file.bytes]))
  try { await drop.dispatchEvent("drop", { dataTransfer: transfer }) } finally { await transfer.dispose() }
}

async function checkDeliveryConfirmation(page, composer, expected, accept) {
  const dialog = page.locator("[data-attachment-confirmation]")
  await composer.press("Enter")
  await dialog.waitFor({ timeout: 10_000 })
  const message = await dialog.innerText()
  for (const line of expected) assert.ok(message.includes(line), message)
  assert.doesNotMatch(message, /文本端点|custom:|发送 0 张图/)
  if (process.env.ATTACHMENT_SCREENSHOTS && !accept)
    await dialog.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "confirm.png") })
  await dialog.getByRole("button", { name: accept ? /不带图片发送|确认发送/ : "返回修改" }).click()
  await dialog.waitFor({ state: "hidden" })
}

async function verifySelectedSkillHandoff(page, requests) {
  const state = await page.evaluate(async () => {
    const { bots, file, skills } = window.api
    const bot = await bots.create({ name: "D42 selected work", modelRef: "custom:routed-attachment",
      instructions: "Inspect the selected passage", color: "#168bea", memoryMode: "disabled" })
    const { name, path } = (await skills.list()).find(s => s.name === "attachment-report")
    const bytes = new TextEncoder().encode("D42_EXCLUDED_WORK_HEAD\nD42_PRIVATE_WORK_TAIL").buffer
    const [ticket] = await file.reserveJobs({ kind: "bot", botId: bot.id, fairText: true, entry: "bot-private" },
      [{ attachmentId: crypto.randomUUID(), attempt: 1, source: { kind: "bytes", filename: "work.txt", size: bytes.byteLength } }],
      { bytes: 0, count: 0, images: 0, chars: 0 })
    try {
      await file.activateJob(ticket)
      const document = await file.runJob(ticket, bytes, 96000)
      await file.acceptJob(ticket)
      const inputId = document.botInputId, requestId = crypto.randomUUID(), userText = "D42_WORK_REQUEST 顺便回答1+1"
      const selections = [{ inputId, selection: { entry: "bot-private", text: "tail", figures: [] } }]
      const recipients = (await bots.preflightAttachments({ botId: bot.id, inputIds: [inputId], userText, selections }))
        .map(({ botId, scope }) => ({ botId, scope }))
      const parts = [{ type: "attachment", attachmentId: inputId }, { type: "text", text: userText }]
      await bots.send({ botId: bot.id, requestId, message: userText, inputFileIds: [inputId],
        explicitSkill: { name, path }, attachmentSubmission: { userText, recipients, parts, selections } })
      return { botId: bot.id, requestId }
    } finally { await file.releaseDraftDocument(ticket) }
  })
  const snapshot = await page.waitForFunction(async ({ botId, requestId }) => {
    const tasks = (await window.api.bots.snapshot()).tasks.filter(task => task.botId === botId)
    const parent = tasks.find(task => task.requestId === requestId)
    const child = tasks.find(task => task.id === parent?.origin.attachmentTargetTaskId)
    return child?.origin.attachmentDeliveryConfirmed && parent?.origin.attachmentDeliveryConfirmed && tasks
  }, state, { timeout: 30000 })
  assert.doesNotMatch(JSON.stringify(await snapshot.jsonValue()), /D42_PRIVATE_WORK_TAIL|D42_EXCLUDED_WORK_HEAD/)
  const bodies = requests.filter(body => body.model === "routed-attachment")
  const router = bodies.filter(body => body.tool_choice?.function?.name === "bot_skill_dispatch")
  assert.equal(router.length, 1)
  const hasFeedback = () => requests.some(body => body.model === "routed-attachment" &&
    body.tool_choice === "none" && body.messages.some(m => m.role === "tool"))
  for (let i = 0; i < 100 && !hasFeedback(); i++) await page.waitForTimeout(100)
  assert.ok(hasFeedback(), "Missing dispatcher follow-up")
  const caller = requests.filter(body => body.model === "routed-attachment" && body.tool_choice === "none")
  assert.doesNotMatch(JSON.stringify([...router, ...caller]), /D42_PRIVATE_WORK_TAIL|D42_EXCLUDED_WORK_HEAD|\.bot-deliveries|deferredProjection/)
  // The worker can request a second model step to update the task status.
  // Only its original, identical user message may contain the selected tail.
  const workerInputs = bodies.filter(body => JSON.stringify(body).includes("D42_PRIVATE_WORK_TAIL")).map(body => {
    assert.ok(body.tools?.some(tool => tool.function?.name === "bot_work_update"))
    const matches = body.messages.filter(m => JSON.stringify(m).includes("D42_PRIVATE_WORK_TAIL"))
    assert.equal(matches.length, 1)
    assert.equal(matches[0].role, "user")
    return JSON.stringify(matches[0])
  })
  assert.equal(new Set(workerInputs).size, 1)
  assert.doesNotMatch(JSON.stringify(bodies), /D42_EXCLUDED_WORK_HEAD/)
  console.log("Selected skill handoff: private tail only in worker HTTP, absent from dispatcher and task views")
}

async function verifyRoutedBotAttachment(page, png, requests, question, releaseWorker) {
  await app.evaluate(({ dialog }) => {
    const previous = dialog.showMessageBox
    dialog.showMessageBox = async (owner, options) => {
      if (options?.title !== "转交原文件") return previous.call(dialog, owner, options)
      dialog.showMessageBox = previous
      return { response: options.detail.includes("routed.png") ? 1 : 0 }
    }
  })
  const state = await page.evaluate(async photo => {
    const api = window.api.bots
    const bot = await api.create({ name: "A2 skill routing", modelRef: "custom:routed-attachment",
      instructions: "Inspect the image with the selected skill", color: "#168bea", memoryMode: "disabled" })
    const [file] = await api.attachFileBytes(bot.id, [{ fileName: "routed.png", bytes: Uint8Array.from(photo).buffer }], 1000)
    const { name, path } = (await window.api.skills.list()).find(s => s.name === "attachment-report")
    return { botId: bot.id, file, skill: { name, path }, requestId: crypto.randomUUID() }
  }, Array.from(png))
  const message = question + buildAttachmentMessageParts([state.file], true).attachmentModelBlocks
  const sending = page.evaluate(async ({ state, question, message }) => {
    const api = window.api.bots, ids = [state.file.botInputId]
    const recipients = (await api.preflightAttachments({ botId: state.botId, inputIds: ids, userText: question }))
      .map(({ botId, scope }) => ({ botId, scope }))
    return api.send({ botId: state.botId, requestId: state.requestId, message, inputFileIds: ids,
      explicitSkill: state.skill, attachmentSubmission: { userText: question, recipients } })
  }, { state, question, message })
  let error
  void sending.catch(reason => { error = reason })
  const started = Date.now()
  let routed, worker
  do {
    if (error) throw error
    const taskState = await page.evaluate(async ({ botId, requestId }) => {
      const tasks = (await window.api.bots.snapshot()).tasks.filter(task => task.botId === botId)
      const routed = tasks.find(task => task.requestId === requestId)
      return { routed, worker: tasks.find(task => task.id === routed?.origin.attachmentTargetTaskId) }
    }, state)
    routed = taskState.routed
    worker = taskState.worker
    if (worker && requests.some(body => body.model === "routed-attachment" && body.messages.some(m =>
      m.role === "user" && Array.isArray(m.content) && m.content.some(p => p.type === "image_url")))) break
    await new Promise(resolve => setTimeout(resolve, 100))
  } while (Date.now() - started < 45_000)
  assert.ok(worker, JSON.stringify({ routed }))
  const relevant = requests.filter(body => body.model === "routed-attachment")
  const routers = relevant.filter(body => body.tool_choice?.function?.name === "bot_skill_dispatch")
  assert.equal(routers.length, 1)
  assert.doesNotMatch(JSON.stringify(routers[0].messages.filter(m => m.role === "user")), /data:image\/|image_url/)
  assert.equal(worker.origin.sourceTaskId, routed.id)
  assert.equal(routed.requestId, state.requestId)
  assert.equal(routed.origin.attachmentDeliveryConfirmed, undefined)
  assert.equal(worker.origin.attachmentDelivery.modelId, "custom:routed-attachment")
  const visuals = relevant.filter(body => body.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === "image_url")))
  assert.equal(visuals.length, 1)
  assert.equal(visuals[0].model, "routed-attachment")
  assert.ok(JSON.stringify(visuals[0].messages).includes(question), "Original question missing from the routed worker request")
  releaseWorker()
  assert.equal((await sending).requestId, state.requestId)
  await page.waitForFunction(async ({ botId, requestId }) => {
    const tasks = (await window.api.bots.snapshot()).tasks.filter(task => task.botId === botId)
    const parent = tasks.find(task => task.requestId === requestId)
    return parent?.origin.attachmentDeliveryConfirmed &&
      tasks.find(task => task.id === parent.origin.attachmentTargetTaskId)?.origin.attachmentDeliveryConfirmed
  }, state, { timeout: 30_000 })
  console.log("A2 selected-skill dispatcher sent no pixels and the worker's HTTP response confirmed the original submission")
}

async function writeTypedBotFiles(root, folder, label) {
  const directory = join(root, folder)
  await mkdir(directory, { recursive: true })
  const files = ["first", "second"].map(name => ({
    path: `${folder}/${name}.txt`, head: `${label}_${name}_HEAD`,
    kept: `${label}_${name}_KEPT`, omitted: `${label}_${name}_OMITTED`
  }))
  for (const file of files) {
    const text = (file.head.padEnd(22_000, "x") + file.kept).padEnd(23_500, "y") + file.omitted
    await writeFile(join(root, file.path), text.padEnd(29_000, "z"))
  }
  return files
}

async function verifyTypedBotWorkspaceFiles(
  editor,
  requests,
  model,
  files,
  question,
  filesOnly = false
) {
  const start = requests.length
  // Keep the caret outside the @ token and submit without clicking a suggestion.
  const draft = [...files.map(file => "@" + file.path), question].join(" ")
  // Finishing the preceding Bot turn refreshes its history and temporarily locks/remounts the editor.
  const contents = () => editor.evaluate(element => (element.value ?? element.innerText).trim())
  for (let i = 0; i < 20 && !(await contents()); i++) {
    await editor.click()
    await editor.page().keyboard.insertText(draft)
    if (!(await contents())) await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(await contents(), draft)
  // Private chat names may contain spaces. Work has no such candidates and must allow Enter.
  if (!filesOnly) await editor.press("Escape")
  // A sent receipt precedes the end of the Bot turn. Do not press Enter
  // while the form still shows the preceding turn's stop control.
  await editor.locator("xpath=ancestor::form[1]").getByRole("button", { name: "发送消息", exact: true })
    .click({ trial: true, timeout: 20000 })
  await editor.press("Enter")
  const findTurn = () => requests.slice(start).filter(body => body.model === model)
    .map(body => JSON.stringify(body.messages?.filter(m => m.role === "user").at(-1)?.content))
    .find(content => content?.includes(question))
  for (let i = 0; i < 900 && !findTurn(); i++) await new Promise(resolve => setTimeout(resolve, 100))
  const turn = findTurn()
  assert.ok(turn, `The two exact typed paths must reach ${model}`)
  const content = JSON.parse(turn)
  const text = typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("\n")
  let last = -1
  const lengths = []
  for (const { path, head, kept, omitted } of files) {
    const offset = text.indexOf(head)
    assert.ok(offset > last, `@${path} must occur once, in selection order`)
    assert.equal(offset, text.lastIndexOf(head))
    const filename = path.split("/").at(-1)
    const heading = text.lastIndexOf(filename + "\n", offset)
    assert.ok(heading > last, `@${path} must own its own excerpt`)
    assert.equal(text.slice(heading + filename.length, offset), "\n")
    assert.doesNotMatch(text, /Original file retained (?:in your workspace:|at )/)
    assert.doesNotMatch(text, /<\/?attachment\b/)
    const prefix = head.padEnd(22_000, "x") + kept
    assert.ok(text.startsWith(prefix, offset), `@${path} must retain at least 22,000 original characters`)
    assert.ok(!text.includes(omitted), `@${path} must stay within its excerpt budget`)
    // Count the original fixture bytes independently of the transport delimiters.
    const chars = prefix.length + (text.slice(offset + prefix.length).match(/^y*/)?.[0].length ?? 0)
    assert.ok(chars >= 22_000 && chars <= 23_357, `@${path} delivered ${chars} original characters`)
    lengths.push(chars)
    last = offset
  }
  assert.deepEqual(lengths.sort((a, b) => a - b), [23_356, 23_357],
    "Two equally large inputs share all 46,713 units without a generated path prefix")
}

function linkedWorkEditor(chat) {
  return chat.locator('[data-bot-owner-composer] [role="textbox"][contenteditable="true"]')
}

async function verifyLinkedExcerptDelivery(page, workspacePath, png, requests) {
  const title = "A2 linked excerpt draft", botName = "A2 excerpt recipient"
  // 64k context minus 2048 output, 1000 safety, 20% reserve and 2048 for the question.
  const text = "A2 saved excerpt without an original file.".padEnd(46_713, "x")
  const docName = "budget-mention.docx"
  await writeFile(join(workspacePath, docName), visualDocx([png]))
  const typedWork = await writeTypedBotFiles(workspacePath, "nested-work", "WORK_TYPED_1481")
  const thread = await page.evaluate(
    async ({ title, botName, workspacePath }) => {
      for (const name of [botName, "budget-mention peer"]) {
        await window.api.bots.create({
          name,
          modelRef: "custom:attachment-text",
          instructions: "Read the existing excerpt",
          color: "#168bea",
          memoryMode: "disabled"
        })
      }
      const thread = await window.api.threads.create({
        title,
        workspacePath,
        model: "custom:attachment-text",
        agentMode: "normal"
      })
      await window.api.workspace.set(thread.thread_id, workspacePath)
      return thread.thread_id
    },
    { title, botName, workspacePath }
  )
  await page.reload({ waitUntil: "domcontentloaded" })
  await openAttachmentChat(page, thread, title)
  const chat = page.locator(`[data-chat-thread-id="${thread}"]`)
  await dropDeliveryFiles(page, chat.locator("textarea.composer-textarea"), [
    { filename: "archived.txt", bytes: Array.from(Buffer.from(text)) }])
  await chat.getByRole("listitem").filter({ hasNot: page.getByRole("status") })
    .getByRole("button", { name: "移除附件 archived.txt", exact: true }).waitFor()
  await page.getByRole("button", { name: "关联为 Bot 任务", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("combobox").selectOption({ label: botName })
  await dialog.getByLabel("任务名称").fill("Linked excerpt work")
  await dialog.locator("summary").filter({ hasText: "补充目标" }).click()
  await dialog.getByLabel("任务目标").fill("Read the excerpt.")
  await dialog.getByRole("button", { name: "关联", exact: true }).click()
  await chat.locator("[data-bot-owner-composer]").waitFor()
  assert.equal(await chat.locator("[data-control-state]").count(), 0)
  const editor = linkedWorkEditor(chat)
  const atoms = editor.locator("[data-bot-attachment]")
  await atoms.waitFor({ state: "attached" })
  await editor.press("Control+End")
  await dropDeliveryFiles(page, editor, [{ filename: "new.png", bytes: Array.from(png) }])
  await atoms.nth(1).waitFor({ state: "attached" })
  await typeWithFiles(page, editor, " @budget-mention", true)
  const documentOption = chat.getByRole("option", { name: /budget-mention\.docx/ })
  await documentOption.waitFor()
  assert.equal(await chat.getByRole("option", { name: /budget-mention peer/ }).count(), 0)
  await documentOption.click()
  await atoms.nth(2).waitFor({ state: "attached" })
  assert.deepEqual(await atoms.allTextContents(), ["", "", ""])
  assert.doesNotMatch(await editor.innerText(), /@budget-mention/)
  // This legacy fixture disables on-demand access. The saved excerpt uses the entire text budget.
  const lines = ["附件 1 · archived.txt — 仅发送已保存的文字摘要（无原件）", "附件 2 · new.png — 不发送这张图片",
    "附件 3 · budget-mention.docx — 未发送附件正文"]
  for (const line of lines) await chat.getByRole("status").filter({ hasText: line }).first().waitFor()
  await checkDeliveryConfirmation(page, editor, lines, true)
  const request = () => requests.find(body => body.model === "attachment-text" && body.messages.some(m =>
    m.role === "user" && JSON.stringify(m.content).includes(text)))
  for (let i = 0; i < 900 && !request(); i++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(request(), "The text endpoint must receive the declared excerpt")
  const users = JSON.stringify(request().messages.filter(m => m.role === "user"))
  assert.match(users, /Only extracted text is available/)
  assert.ok(users.includes(docName), "The workspace document must still be identified")
  assert.doesNotMatch(users, /Row [12]/, "No document body fits alongside the saved excerpt")
  assert.doesNotMatch(users, /data:image\/|image_url|input_id=|path=\\"/)
  await chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: "archived.txt" })
    .getByText(/已发送/).waitFor({ timeout: 90_000 })
  await verifyTypedBotWorkspaceFiles(
    editor,
    requests,
    "attachment-text",
    typedWork,
    "Read the typed work references.",
    true
  )
  console.log("Linked work: the full excerpt, selected document name and exact typed workspace file reached HTTP")
}

async function configureTextEndpoint(page, port) {
  await page.evaluate(async ({ port }) => {
    await window.api.models.setCustomConfig({ id: "attachment-text", name: "Attachment text",
      baseUrl: "http://127.0.0.1:" + port + "/v1", model: "attachment-text", apiKey: "fixture",
      maxTokens: 64000, maxOutputTokens: 2048, inputModalities: ["text"] })
  }, { port })
}

async function verifyBotTextDelivery(page, png, requests) {
  const start = requests.length
  const groupQuestion = "A2 mixed recipient report"
  const privateQuestion = "A2 private report"
  const state = await page.evaluate(async ({ data, seed }) => {
    const api = window.api.bots
    const make = (name, modelRef) => api.create({ name, modelRef, instructions: "Read the synthetic table",
      color: "#168bea", memoryMode: "disabled" })
    const a = await make("A2 visual", "custom:image-history")
    if (seed) {
      const attachmentId = crypto.randomUUID()
      const before = "BEFORE_EXCERPT", after = "AFTER_EXCERPT"
      const text = before + after
      localStorage.setItem("cmb-bot-conversation-draft-v1:" + JSON.stringify(["local", a.id]),
        JSON.stringify({ version: 2, text, mentions: [], attachments: [{
          filename: "legacy.txt", filePath: "legacy.txt", originalUnavailable: true,
          content: "STALE_EXCERPT", size: 13, mimeType: "text/plain", truncated: false, attachmentId
        }] }))
      const left = { type: "text", text: before }, right = { type: "text", text: after }
      localStorage.setItem("bot-editor-v2:private:" + a.threadId, JSON.stringify({
        parts: [left, { type: "attachment", attachmentId }, right], text, mentions: [], from: 1, to: 1,
        doc: { type: "doc", content: [{ type: "paragraph", content: [
          left, { type: "botAttachment", attrs: { attachmentId, label: "附件" } }, right
        ] }] }
      }))
    }
    const b = await make("A2 text", "custom:attachment-text")
    const group = await api.saveGroup({ name: "A2 mixed", memberIds: [a.id, b.id] })
    const upload = (botId, groupId) => api.attachFileBytes(botId,
      [{ fileName: "report.docx", bytes: Uint8Array.from(data).buffer }], 1000, groupId)
    return { a: a.id, b: b.id, group: group.id, groupFiles: await upload(a.id, group.id),
      privateFiles: await upload(b.id), groupRequestId: crypto.randomUUID(), privateRequestId: crypto.randomUUID() }
  }, { data: Array.from(visualDocx([png, png])), seed: botMatrixOnly })
  const groupIds = state.groupFiles.map(f => f.botInputId)
  const privateIds = state.privateFiles.map(f => f.botInputId)
  const groupBody = groupQuestion + buildAttachmentMessageParts(state.groupFiles, true).attachmentModelBlocks
  const privateBody = privateQuestion + buildAttachmentMessageParts(state.privateFiles, true).attachmentModelBlocks
  const scopes = await page.evaluate(async ({ state, groupIds, privateIds, groupBody, privateBody, groupQuestion, privateQuestion }) => {
    const api = window.api.bots
    const privateTarget = { botId: state.b, inputIds: privateIds, userText: privateQuestion }
    const freezeRecipients = result => result.map(({ botId, scope }) => ({ botId, scope }))
    const one = freezeRecipients(await api.preflightAttachments(privateTarget))
    await api.send({ botId: state.b, message: privateBody, requestId: state.privateRequestId, inputFileIds: privateIds,
      attachmentSubmission: { userText: privateQuestion, recipients: one } })
    const targets = { groupId: state.group, targetBotIds: [state.a, state.b] }
    const recipients = freezeRecipients(await api.preflightAttachments({ ...targets, inputIds: groupIds, userText: groupQuestion }))
    await api.sendGroup({ ...targets, requestId: state.groupRequestId, text: groupBody, inputImageIds: groupIds,
      attachmentSubmission: { userText: groupQuestion, recipients } })
    return recipients
  }, { state, groupIds, privateIds, groupBody, privateBody, groupQuestion, privateQuestion })
  assert.equal(scopes.find(r => r.botId === state.a)?.scope.mode, "images")
  assert.equal(scopes.find(r => r.botId === state.b)?.scope.mode, "text")
  const wait = async (a, b) => {
    const deadline = Date.now() + 90_000
    let statuses
    do {
      statuses = await page.evaluate(async state => {
        const rows = await window.api.bots.groupMessages(state.group)
        return rows.find(row => row.id === state.groupRequestId)?.attachmentDeliveries
      }, state)
      if (statuses?.find(r => r.botId === state.a)?.status === a && statuses?.find(r => r.botId === state.b)?.status === b) return
      await new Promise(resolve => setTimeout(resolve, 150))
    } while (Date.now() < deadline)
    assert.fail("Timed out waiting for frozen recipient receipts " + JSON.stringify(statuses))
  }
  await wait("succeeded", "failed")
  await page.reload({ waitUntil: "domcontentloaded" })
  await wait("succeeded", "failed")
  await page.evaluate(s => window.api.bots.retryGroupAttachment(s.group, s.groupRequestId, s.b, 1), state)
  await wait("succeeded", "succeeded")
  // Count initial delivery requests independently from subsequent tool and completion-gate continuations.
  const matches = (model, question) => requests.slice(start).filter(body => body.model === model &&
    JSON.stringify(body.messages?.filter(m => m.role === "user").at(-1)?.content ?? "").includes(question))
  const visual = matches("image-history", groupQuestion)
  assert.equal(visual.length, 1, JSON.stringify(requests.slice(start).map(body => ({
    model: body.model, user: body.messages?.filter(m => m.role === "user").map(m => ({
      question: JSON.stringify(m.content).includes(groupQuestion), prefix: JSON.stringify(m.content).slice(0, 110),
      pixels: Array.isArray(m.content) ? m.content.filter(p => p.type === "image_url").length : 0
    }))
  }))))
  assert.equal(visual[0].messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === "image_url").length, 2)
  for (const [question, count] of [[privateQuestion, 1], [groupQuestion, 2]]) {
    const matching = matches("attachment-text", question)
    assert.equal(matching.length, count)
    for (const request of matching) {
      const users = request.messages.filter(m => m.role === "user")
      assert.doesNotMatch(JSON.stringify(users), /data:image\/|image_url|media=\\"image\\"/)
      assert.equal(users.filter(m => JSON.stringify(m.content).includes(question)).length, 1)
      assert.match(JSON.stringify(users), /Row 2/)
      assert.match(JSON.stringify(users), /2 张图片未发送/)
    }
  }
  await openBotChat(page, "A2 mixed")
  const composer = page.locator(".bot-group-composer")
  const input = composer.getByRole("textbox")
  const noteQuestion = "Compare the selected nonvisual attachment."
  const privateText = "Private fixture row 314159"
  await dropDeliveryFiles(page, composer, [{ filename: "private-notes.txt", bytes: Array.from(Buffer.from(privateText)) }])
  await composer.getByRole("listitem").filter({ hasNot: page.getByRole("status") })
    .getByRole("button", { name: "移除附件 private-notes.txt", exact: true }).waitFor()
  await typeWithFiles(page, input, noteQuestion)
  await input.press("Enter")
  const publicRow = page.locator('.bot-group-message[data-user="true"]').filter({ hasText: noteQuestion })
  await publicRow.waitFor({ timeout: 30_000 })
  assert.match(await publicRow.innerText(), /private-notes\.txt/)
  assert.ok(!(await publicRow.innerText()).includes(privateText))
  const hasNote = model => matches(model, noteQuestion).some(call => JSON.stringify(call.messages).includes(privateText))
  for (let i = 0; i < 450 && (!hasNote("image-history") || !hasNote("attachment-text")); i++)
    await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(hasNote("image-history") && hasNote("attachment-text"), "selected recipients must receive the nonvisual file")
  await dropDeliveryFiles(page, composer, [
    { filename: "report.docx", bytes: Array.from(visualDocx([png, png])) },
    { filename: "direct.png", bytes: Array.from(png) },
    { filename: "report.docx", bytes: Array.from(visualDocx([png], { imageOnly: true })) }
  ])
  await typeWithFiles(page, input, "Inspect the selected files.")
  // The smaller, image-only third attachment may parse before the first one.
  const reports = composer.getByRole("button", { name: "预览文档 report.docx", exact: true })
  await reports.nth(1).waitFor()
  await previewDocumentImages(page, composer, "report.docx", 2)
  const textLines = ["A2 text：", "附件 1 · report.docx — 发送文字和可读附件内容",
    "附件 2 · direct.png — 不发送这张图片", "附件 3 · report.docx — 文档只有图片，不发送（共 1 张）"]
  const visualLines = ["A2 visual：", "附件 1 · report.docx — 发送文字和可读附件内容",
    "附件 2 · direct.png — 发送独立图片", "附件 3 · report.docx — 发送文档内容和 1 张图"]
  // The compact notice lists affected images only. Confirmation lists every file.
  for (const line of [...textLines, ...visualLines].filter(line => !line.startsWith("附件 1 ·")))
    await composer.getByRole("status").filter({ hasText: line }).first().waitFor()
  await checkDeliveryConfirmation(page, input, [...textLines, ...visualLines], false)
  assert.match(await input.evaluate(el => el.isContentEditable ? el.textContent : el.value), /Inspect the selected files/)
  await composer.getByRole("status").filter({ hasText: textLines[2] }).first().waitFor()
  const privateWorkspace = join(env.CMB_COWORK_AGENT_HOME, "bots", "workspaces", state.a)
  await mkdir(privateWorkspace, { recursive: true })
  await writeFile(join(privateWorkspace, "quota-photo.png"), png)
  const typedPrivate = await writeTypedBotFiles(privateWorkspace, "nested-private", "PRIVATE_TYPED_1493")
  await page.getByRole("button", { name: "A2 visual", exact: true }).click()
  const privateChat = page.locator('[data-chat-surface="bot"]')
  const privateEditor = privateChat.locator('[role="textbox"][contenteditable="true"]')
  const checkPrivatePrompt = async (stage) => {
    await privateEditor.waitFor()
    const result = await privateEditor.evaluate(el => {
      const line = el.querySelector("p")
      const rect = line.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + 6, rect.top + rect.height / 2)
      return {
        hint: getComputedStyle(line, "::before").content,
        expected: JSON.stringify(el.getAttribute("aria-placeholder")),
        editable: el.contains(hit),
        overlapping: [...el.closest("[data-bot-composer]").querySelectorAll("[data-composer-actions] button")]
          .filter(button => {
            const b = button.getBoundingClientRect()
            return b.width && b.right > rect.left && b.left < rect.right && b.bottom > rect.top && b.top < rect.bottom
          }).map(button => button.textContent || button.getAttribute("aria-label"))
      }
    })
    assert.equal(result.hint, result.expected, stage)
    assert.deepEqual(result.overlapping, [], stage)
    assert.ok(result.editable, stage)
    if (process.env.ATTACHMENT_SCREENSHOTS) await privateChat.locator("[data-bot-composer]").screenshot({
      path: join(process.env.ATTACHMENT_SCREENSHOTS, "private-" + stage + ".png")
    })
  }
  const quotaText = "A2 private full-budget document."
  const add = privateChat.getByRole("button", { name: "添加文件", exact: true })
  if (botMatrixOnly) {
    const pick = async (name, text) => {
      const path = join(profile, name)
      await writeFile(path, text)
      await app.evaluate(({ dialog }, path) => {
        const previous = dialog.showOpenDialog
        dialog.showOpenDialog = async () => {
          dialog.showOpenDialog = previous
          return { canceled: false, filePaths: [path] }
        }
      }, path)
    }
    const oldCard = privateChat.getByRole("button", { name: "重新选择原文件 legacy.txt" })
    await oldCard.waitFor()
    const beforeCancel = await privateEditor.innerText()
    await app.evaluate(({ dialog }) => {
      const previous = dialog.showOpenDialog
      globalThis.cancelledOldPicker = false
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = previous
        globalThis.cancelledOldPicker = true
        return { canceled: true, filePaths: [] }
      }
    })
    await oldCard.click()
    await oldCard.click({ trial: true })
    assert.equal(await app.evaluate(() => globalThis.cancelledOldPicker), true)
    assert.equal(await privateEditor.innerText(), beforeCancel)
    await pick("replacement.txt", "FRESH_REPLACEMENT")
    await privateChat.getByRole("button", { name: "重新选择原文件 legacy.txt" }).click()
    await privateChat.getByRole("button", { name: "移除附件 replacement.txt" }).waitFor()
    await waitForPreflight(privateChat)
    await privateChat.getByRole("button", { name: "发送消息", exact: true }).click()
    const replaced = () => requests.map(r => JSON.stringify(r.messages?.filter(m => m.role === "user").at(-1)?.content))
      .find(t => t?.includes("FRESH_REPLACEMENT"))
    for (let i = 0; i < 300 && !replaced(); i++) await page.waitForTimeout(100)
    assert.equal(replaced().split("FRESH_REPLACEMENT").length, 2)
    assert.match(replaced() ?? "", /BEFORE_EXCERPT.*FRESH_REPLACEMENT.*AFTER_EXCERPT/)
    assert.doesNotMatch(replaced(), /STALE_EXCERPT/)
    // The greeting is already an assistant row. Wait for this submission's receipt
    // and for the old draft to clear before checking the empty editor's placeholder.
    await privateChat.locator('[data-chat-message-row][data-message-role="user"]')
      .filter({ hasText: "replacement.txt" }).getByText(/已发送/).waitFor({ timeout: 15000 })
    await privateEditor.locator("p").first().filter({ hasText: /^\s*$/ }).waitFor({ timeout: 5000 })
    await pick("explicit-original.txt", "ONLY_FOR_EXPLICIT_ORIGINAL")
    await checkPrivatePrompt("empty")
    await add.hover()
    assert.equal(await page.getByRole("button", { name: /转交原文件/ }).count(), 0)
    await add.click()
    assert.equal(await page.locator("[data-attachment-confirmation]").count(), 0)
    await privateChat.getByRole("button", { name: "移除附件 explicit-original.txt" }).click()
    await pick("quota-text.txt", quotaText.padEnd(25_000, "z"))
    await add.click()
  } else {
    await dropDeliveryFiles(page, add, [
      { filename: "quota-text.txt", bytes: Array.from(Buffer.from(quotaText.padEnd(25_000, "z"))) }
    ])
  }
  await privateChat.getByRole("button", { name: "移除附件 quota-text.txt" }).waitFor()
  await typeWithFiles(page, privateEditor, " @quota-photo", true)
  await privateChat.getByRole("option", { name: /quota-photo\.png/ }).click()
  // Picking an @ suggestion starts a file job. The text-only preview can still be idle
  // until the image becomes a draft card and invalidates the previous preflight.
  await privateChat.getByRole("button", { name: "预览图片 quota-photo.png", exact: true }).waitFor()
  const deliveryDetails = await waitForPreflight(privateChat)
  assert.equal(await privateChat.getByRole("button", { name: "发送消息", exact: true }).isEnabled(), true)
  assert.doesNotMatch(await deliveryDetails.textContent(), /quota-photo\.png — 发送独立图片/)
  await privateEditor.press("Enter")
  const unexpectedReview = page.getByText("请确认发送内容", { exact: true })
  for (let i = 0; i < 900 && !matches("image-history", quotaText).length; i++) {
    assert.equal(await unexpectedReview.isVisible(), false, "Unchanged private @image scope prompted for review")
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const photoRequest = matches("image-history", quotaText)[0]?.messages.filter(m => m.role === "user").at(-1)?.content
  assert.ok(Array.isArray(photoRequest), "A private Bot must receive the full-budget excerpt and @photo")
  assert.doesNotMatch(JSON.stringify(photoRequest), /ONLY_FOR_EXPLICIT_ORIGINAL/)
  assert.equal(photoRequest.filter(part => part.type === "image_url").length, 1)
  await privateChat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: "quota-photo.png" })
    .getByText(/已发送/).waitFor({ timeout: 90_000 })
  if (botMatrixOnly) await checkPrivatePrompt("sent")
  await verifyTypedBotWorkspaceFiles(privateEditor, requests, "image-history", typedPrivate, "Read the typed private references.")
  if (botMatrixOnly) {
    const { verifyTransfer } = await import("./support/bot-transfer-probe.mjs")
    const waitIdle = async marker => {
      for (let i = 0; i < 200; i++) {
        const tasks = await page.evaluate(async id => (await window.api.bots.snapshot()).tasks
          .filter(t => t.botId === id && !t.workId).map(t => [t.message, t.state]), state.a)
        if (tasks.some(([message, status]) => message.includes(marker) && status === "completed") &&
            !tasks.some(([, status]) => ["running", "queued", "waiting_user"].includes(status))) return
        await page.waitForTimeout(300)
      }
      throw new Error("Bot did not finish " + marker)
    }
    await waitIdle("Read the typed private references.")
    for (const [index, marker] of ["TRANSFER_DENY", "TRANSFER_ALLOW"].entries()) {
      await privateEditor.waitFor()
      await dropDeliveryFiles(page, add, [
        { filename: "sample.txt", bytes: Array.from(Buffer.from("SELECTED_" + marker)) },
        { filename: "other.txt", bytes: Array.from(Buffer.from("CONTROL_" + marker)) }
      ])
      for (const name of ["sample.txt", "other.txt"])
        await privateChat.getByRole("button", { name: "移除附件 " + name }).waitFor()
      await typeWithFiles(page, privateEditor, "Create a task to edit the first original " + marker, true)
      await waitForPreflight(privateChat)
      await verifyTransfer({
        app, home: env.CMB_COWORK_AGENT_HOME, botId: state.a, marker, index, requests,
        send: () => privateChat.getByRole("button", { name: "发送消息", exact: true }).click(),
        idle: waitIdle
      })
      assert.doesNotMatch(await privateChat.innerText(), /任务交办遇到问题/)
    }
  }
  await verifyNewChatDeliveryReview(page, png, requests)
  console.log("A2 private and mixed group HTTP scopes, itemized confirmation, failed-recipient retry and durable receipts passed")
}

async function verifyNewChatDeliveryReview(page, png, requests) {
  const newChat = page.locator(".bot-new-chat")
  const recipients = newChat.getByRole("combobox", { name: "选择聊天收件人" })
  const report = join(profile, "first-report.docx")
  await writeFile(report, visualDocx([png, png]))
  const figures = join(profile, "first-images.docx")
  await writeFile(figures, visualDocx([png, png], { imageOnly: true }))
  const selectMember = async name => {
    await recipients.fill(name)
    await page.getByRole("option", { name, exact: true }).click()
  }
  const prepare = async (question, privateBot) => {
    await page.keyboard.press("Control+Shift+N")
    await selectMember("A2 visual")
    if (privateBot) {
      await recipients.fill(privateBot)
      await page.getByRole("option", { name: `将“${privateBot}”添加为新 Bot` }).click()
      await newChat.getByRole("button", { name: "移除 A2 visual", exact: true }).click()
    } else await selectMember("A2 text")
    await typeWithFiles(page, newChat.getByRole("textbox", { name: "新聊天草稿" }), question)
    await newChat.locator('input[type="file"]').setInputFiles([report, figures])
    assert.equal(await newChat.getByText("先选段").count(), 0)
    await newChat.getByRole("button", { name: "查看附件发送范围" }).click()
  }
  const calls = question => requests.filter(call => call.messages?.some(message =>
    message.role === "user" && JSON.stringify(message.content).includes(question)))
  const waitForCall = async (question, model) => {
    for (let i = 0; i < 600; i++) {
      const call = calls(question).find(item => item.model === model)
      if (call) return call.messages.filter(m => m.role === "user").at(-1).content
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`First attachment did not reach ${model}`)
  }
  const question = "First private report requires an authored excerpt."
  await prepare(question, "A2 new report reviewer")
  const botProfile = page.getByRole("dialog")
  await botProfile.getByRole("button", { name: "更多设置" }).click()
  await botProfile.getByRole("combobox", { name: "模型" }).click()
  await page.getByRole("option", { name: "Attachment text", exact: true }).click()
  await botProfile.getByRole("button", { name: "创建", exact: true }).click()
  const chat = page.locator('[data-chat-surface="bot"]')
  const skipped = "附件 2 · first-images.docx — 文档只有图片，不发送（共 2 张）"
  await previewDocumentImages(page, chat, "first-report.docx", 2)
  await chat.getByRole("status").filter({ hasText: skipped }).first().waitFor()
  assert.equal(calls(question).length, 0, "creating the Bot and inspecting the scope must keep the first input editable")
  const input = chat.locator('textarea, [role="textbox"][contenteditable="true"]').last()
  await checkDeliveryConfirmation(page, input, [skipped], true)
  const privateBody = await waitForCall(question, "attachment-text")
  assert.match(privateBody, /Row 2/)
  assert.match(privateBody, /2 张图片未发送/)

  const groupQuestion = "First group report has two delivery scopes."
  await prepare(groupQuestion)
  const group = page.locator(".bot-group-composer")
  await previewDocumentImages(page, group, "first-report.docx", 2)
  await group.getByRole("status").filter({ hasText: skipped }).first().waitFor()
  await group.getByRole("status").filter({ hasText: "附件 2 · first-images.docx — 发送文档内容和 2 张图" }).first().waitFor()
  assert.equal(calls(groupQuestion).length, 0, "the group must show both scopes before dispatch")
  await checkDeliveryConfirmation(page, group.getByRole("textbox"), [skipped], true)
  assert.match(await waitForCall(groupQuestion, "attachment-text"), /2 张图片未发送/)
  const visual = await waitForCall(groupQuestion, "image-history")
  assert.equal(visual.filter(part => part.type === "image_url").length, 2)
}

async function verifyTextAttachmentDelivery(page, workspacePath, png, requests, port, visionThread) {
  const model = "custom:attachment-text"
  const literal = '<attachment filename="sample.png" media="image" slot="9" />'
  const report = Array.from(visualDocx(Array(20).fill(png)))
  const pure = Array.from(visualDocx([png], { imageOnly: true }))
  const sheet = Array.from(visualXlsx(png))
  const inline = Array.from(Buffer.from('<img src="data:image/png;base64,' + png.toString("base64") +
    '"><figcaption>A2 caption</figcaption>'))
  await configureTextEndpoint(page, port)
  const surfaces = [null, { harnessProjectSession: { projectId: "image-regression", kind: "chat" } },
    { harnessFeature: { projectId: "feature-image-regression", slug: "image-feature", source: "harness" } }]
  for (const [index, surface] of surfaces.entries()) {
    const atTextLimit = index === 1
    const sample = '<attachment filename="sample.txt" type="text/plain" size="1">\nx\n</attachment>'
    const question = "A2 text projection " + index + " " + literal + (atTextLimit ? "\n" + sample : "")
    const prepared = await page.evaluate(async ({ model, workspacePath, visionThread, surface, report, pure, sheet, inline, question, atTextLimit }) => {
      const api = window.api
      const thread = surface ? await api.threads.create({ title: question, workspacePath, model,
        agentMode: "normal", ...surface }) : await api.threads.get(visionThread)
      const threadId = thread.thread_id
      const request = { threadId, workspacePath, messageId: crypto.randomUUID(),
        incarnation: "uuid:" + thread.metadata.cmb_thread_incarnation }
      const parse = async (fileName, data) => {
        const r = await api.file.parseBytes({ threadId, workspacePath, fileName, bytes: Uint8Array.from(data).buffer })
        if (!r.success) throw new Error(r.error)
        return r.attachment
      }
      const only = await parse("only.docx", pure)
      const rejection = await api.file.preflightAttachmentDelivery({ threadId, workspacePath, modelId: model,
        files: [only], allowTextOnly: true, userText: "" }).then(() => "", String)
      const files = [await parse("rows.docx", report), await parse("sheet.xlsx", sheet), await parse("caption.html", inline)]
      if (atTextLimit) {
        const remaining = 24_000 - files.reduce((count, file) => count + file.content.length, 0)
        files.push(await parse("notes.txt", new TextEncoder().encode("x".repeat(remaining))))
      }
      const inputs = { files, userText: question, allowTextOnly: false }
      const { textAttachmentBlocks, fileSummaries, ...scope } = await api.file.preflightAttachmentDelivery({
        threadId, workspacePath, modelId: model, ...inputs })
      return { rejection, request, inputs, scope, fileSummaries, message: question + textAttachmentBlocks }
    }, { model, workspacePath, visionThread, surface, report, pure, sheet, inline, question, atTextLimit })
    if (atTextLimit) assert.equal(prepared.inputs.files.reduce((count, file) => count + file.content.length, 0), 24_000)
    assert.match(prepared.rejection, /没有可发送的正文/)
    assert.equal(prepared.scope.mode, "text")
    assert.equal(prepared.scope.omittedImages, 22)
    assert.deepEqual(prepared.fileSummaries.map(item => [item.position, item.filename, item.mode, item.imageCount]),
      [[1, "rows.docx", "text", 20], [2, "sheet.xlsx", "text", 1], [3, "caption.html", "text", 1],
        ...(atTextLimit ? [[4, "notes.txt", "text", 0]] : [])])
    const send = (input = prepared) => page.evaluate(({ p, refs }) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { stop(); reject(new Error("A2 text delivery timed out")) }, 90_000)
      const stop = window.api.agent.streamAgent(p.request.threadId, p.message, undefined, event => {
        if (event.type !== "done" && event.type !== "error") return
        clearTimeout(timeout)
        stop()
        if (event.type === "error") reject(new Error(event.error))
        else resolve()
      }, p.scope.modelId, "normal", false, p.request.messageId, refs, p.scope, p.inputs)
    }), { p: input, refs: submittedAttachmentImages(input.inputs.files) })
    await send()
    const matching = () => requests.filter(body => body.model === "attachment-text" && body.messages?.some(message =>
      message.role === "user" && typeof message.content === "string" && message.content.includes(question)))
    assert.equal(matching().length, 1)
    const users = matching()[0].messages.filter(message => message.role === "user")
    assert.ok(users.every(message => typeof message.content === "string" &&
      !/data:image\//.test(message.content) && !message.content.replaceAll(literal, "").includes('media="image"')))
    const current = users.at(-1).content
    if (atTextLimit) assert.ok(current.includes(sample) && current.includes(prepared.inputs.files.at(-1).content))
    for (const text of ["Row 20", "147", "A2 caption", "22 张图片未发送", literal]) assert.ok(current.includes(text), text)
    await page.reload({ waitUntil: "domcontentloaded" })
    const restored = await page.evaluate(async request => {
      const api = window.api
      const history = await api.threads.getMessagesPage(request.threadId)
      const manifest = await api.file.previewMessageFigures(request, { kind: "manifest" })
      const page = await api.file.previewMessageFigures(request, { kind: "thumbnail", ids: manifest.slice(0, 4).map(ref => ref.id) })
      const message = history.messages.find(message => message.id === request.messageId)
      return { count: manifest.length, pixels: page.every(item => item.url?.startsWith("data:image/webp;")),
        scope: message?.attachmentDelivery, status: message?.attachmentDeliveryStatus }
    }, prepared.request)
    assert.deepEqual(restored, { count: 22, pixels: true, scope: prepared.scope, status: "confirmed" })
    await send()
    assert.equal(matching().length, 1, "replaying a confirmed submission must reuse its original receipt")
    if (index === 0) {
      const rejected = "A2 rejected desktop input"
      const nextInput = await page.evaluate(async ({ request, rejected, inline, model }) => {
        const { threadId, workspacePath } = request
        const parsed = await window.api.file.parseBytes({ threadId, workspacePath, fileName: "rejected.html",
          bytes: Uint8Array.from(inline).buffer })
        if (!parsed.success) throw new Error(parsed.error)
        const inputs = { files: [parsed.attachment], userText: rejected, allowTextOnly: false }
        const { textAttachmentBlocks, fileSummaries, ...scope } = await window.api.file.preflightAttachmentDelivery({
          threadId, workspacePath, modelId: model, ...inputs })
        if (fileSummaries?.length !== 1 || fileSummaries[0].mode !== "text") throw new Error("Expected one document with text-only delivery")
        return { request: { ...request, messageId: crypto.randomUUID() }, message: rejected + textAttachmentBlocks, inputs, scope }
      }, { request: prepared.request, rejected, inline, model })
      const rejection = await send(nextInput).then(() => "", String)
      assert.ok(rejection, "fixture must reject the request")
      assert.ok(requests.some(call => JSON.stringify(call.messages?.filter(m => m.role === "user").at(-1)?.content ?? "").includes(rejected)), rejection)
      for (const selected of [model, "custom:image-history"]) {
        const next = "A2 check historical projection for " + selected
        await page.evaluate(({ threadId, selected, next }) => new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { stop(); reject(new Error("Projection timed out")) }, 90_000)
          const stop = window.api.agent.streamAgent(threadId, next, undefined, event => {
            if (event.type !== "done" && event.type !== "error") return
            clearTimeout(timeout)
            stop()
            if (event.type === "error") reject(new Error(event.error))
            else resolve()
          }, selected, "normal", false, crypto.randomUUID())
        }), { threadId: prepared.request.threadId, selected, next })
        const call = requests.find(body => body.model === selected.slice(7) && body.messages?.some(m =>
          m.role === "user" && typeof m.content === "string" && m.content.includes(next)))
        assert.ok(call)
        assert.ok(!call.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(rejected)))
        const history = call.messages.find(m => m.role === "user" && JSON.stringify(m.content).includes(question.split(literal)[0]))
        assert.equal(typeof history?.content, "string", "preview-only report must never acquire pixels on later turns")
        if (selected === model) assert.ok(call.messages.every(m => !Array.isArray(m.content) ||
          !m.content.some(part => part.type === "image_url")))
      }
    }
  }
  const mentionName = "mention-plan.docx"
  await writeFile(join(workspacePath, mentionName), visualDocx([png, png]))
  const title = "A2 text composer"
  const uiThread = await page.evaluate(async ({ title, workspacePath, model }) => {
    const api = window.api
    const thread = await api.threads.create({ title, workspacePath, model, agentMode: "normal" })
    await api.workspace.set(thread.thread_id, workspacePath)
    return thread.thread_id
  }, { title, workspacePath, model })
  await page.reload({ waitUntil: "domcontentloaded" })
  await openAttachmentChat(page, uiThread, title)
  const chat = page.locator(`[data-chat-thread-id="${uiThread}"]`)
  const composer = chat.locator("textarea.composer-textarea")
  async function dropDocument(filename, bytes) {
    const data = await diskTransfer(page, [[filename, bytes]])
    try { await composer.dispatchEvent("drop", { dataTransfer: data }) } finally { await data.dispose() }
  }
  await dropDocument("only.docx", pure)
  await chat.getByText(/没有可发送的文字/).first().waitFor()
  const count = () => requests.filter(r => r.model === "attachment-text").length
  const before = count()
  await composer.press("Enter")
  const remove = chat.getByRole("button", { name: "移除附件 only.docx" })
  await remove.click()
  assert.equal(count(), before, "pure image with no authored question remains in the composer")
  await dropDocument("authored-report.docx", report)
  await previewDocumentImages(page, chat, "authored-report.docx", 20)
  await waitForPreflight(chat)
  await dropDocument("photos.docx", visualDocx(Array(20).fill(png), { imageOnly: true }))
  const compactNotice = chat.getByText("当前模型不支持图片，20 张图片不会发送", { exact: true })
  await compactNotice.waitFor()
  assert.equal(await chat.getByText(/文档只有图片，不发送（共 20 张）/).isVisible(), false)
  if (process.env.ATTACHMENT_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "notice.png") })
  await chat.getByRole("button", { name: "切换模型", exact: true }).click()
  await page.getByRole("button", { name: /Image history.*支持图片/ }).waitFor()
  await page.keyboard.press("Escape")
  const changeCapability = async visual => page.evaluate(async ({ port, visual }) => {
    await window.api.models.setCustomConfig({ id: "attachment-text", name: "Attachment text",
      baseUrl: "http://127.0.0.1:" + port + "/v1", model: "attachment-text", apiKey: "fixture",
      maxTokens: 64000, maxOutputTokens: 2048, inputModalities: visual ? ["text", "image"] : ["text"] })
  }, { port, visual })
  const reportNotice = chat.getByRole("status").filter({ hasText: "photos.docx" })
  await changeCapability(true)
  await reportNotice.waitFor({ state: "hidden" })
  assert.equal(await (await waitForPreflight(chat)).isVisible(), false)
  const disclosure = reportNotice.locator("summary")
  await changeCapability(false)
  await reportNotice.filter({ hasText: "文档只有图片，不发送（共 20 张）" }).waitFor()
  if (!await reportNotice.locator("details[open]").count()) await disclosure.click()
  assert.match(await reportNotice.innerText(), /文档只有图片，不发送（共 20 张）/)
  const savedDefault = await page.evaluate(async model => {
    const previous = await window.api.models.getDefault()
    await window.api.models.setDefault(model)
    await window.api.routing.setMode("auto")
    return previous
  }, model)
  try {
    await chat.getByText(/本次消息将使用.*处理/).first().waitFor()
    assert.doesNotMatch(await (await waitForPreflight(chat)).textContent(), /省略 20 张图|发送文档内容/)
    await page.evaluate(() => window.api.routing.setMode("pinned"))
    await reportNotice.filter({ hasText: "文档只有图片，不发送（共 20 张）" }).waitFor()
  } finally {
    await page.evaluate(async previous => {
      await window.api.routing.setMode("pinned")
      await window.api.models.setDefault(previous)
    }, savedDefault)
  }
  await dropDeliveryFiles(page, composer, [
    { filename: "authored-report.docx", bytes: pure }, { filename: "independent.png", bytes: Array.from(png) }
  ])
  const expected = ["附件 1 · authored-report.docx — 发送文字和可读附件内容",
    "附件 2 · photos.docx — 文档只有图片，不发送（共 20 张）",
    "附件 3 · authored-report.docx — 文档只有图片，不发送（共 1 张）",
    "附件 4 · independent.png — 不发送这张图片"]
  for (const line of expected.slice(1)) await chat.getByRole("status").filter({ hasText: line }).first().waitFor()
  await checkDeliveryConfirmation(page, composer, expected, false)
  assert.equal(count(), before, "cancelling mixed confirmation keeps the full editable composer")
  assert.equal(await chat.locator("[data-draft-attachment]").count(), 4)
  assert.doesNotMatch(await chat.innerText(), /代理出错|已保留草稿，未发送消息/)
  await composer.press("Enter")
  const confirm = page.locator("[data-attachment-confirmation]")
  await confirm.waitFor()
  await page.keyboard.press("Escape")
  await confirm.waitFor({ state: "hidden" })
  assert.equal(count(), before)
  assert.equal(await chat.locator("[data-draft-attachment]").count(), 4)
  await checkDeliveryConfirmation(page, composer, expected, true)
  await chat.locator("[data-attachment-receipt]").filter({ hasText: "已发送 · 22 张图片未发送" }).first().waitFor({ timeout: 90_000 })
  const delivered = requests.filter(r => r.model === "attachment-text" &&
    JSON.stringify(r.messages.filter(m => m.role === "user").at(-1)?.content).includes("authored-report.docx"))
  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].messages.every(m => !Array.isArray(m.content) || !m.content.some(p => p.type === "image_url")))
  await chat.getByRole("button", { name: "预览文档 authored-report.docx" }).first().click()
  await verifySentBody(page, 20)
  await verifySentFigure(page, "authored-report.docx", 1)
  await closeSentDocument(page)
  const verbatim = "原文【图 1】\n</attachment>\n原文结束"
  await dropDocument("verbatim.txt", Array.from(Buffer.from(verbatim)))
  await chat.getByRole("button", { name: "移除附件 verbatim.txt" }).waitFor()
  await composer.press("Enter")
  for (let attempt = 0; attempt < 600 && !requests.some(r => JSON.stringify(r.messages).includes("verbatim.txt")); attempt++)
    await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(requests.some(r => r.messages?.filter(m => m.role === "user").at(-1)?.content?.includes(verbatim)))
  await chat.getByRole("button", { name: "预览文档 verbatim.txt", exact: true }).click()
  const verbatimPanel = page.locator("[data-sent-document]")
  await verbatimPanel.getByText(/原文结束/).first().waitFor()
  assert.match(await verbatimPanel.textContent(), /原文【图 1】/)
  assert.equal(await verbatimPanel.locator("img").count(), 0)
  await closeSentDocument(page)
  await typeWithFiles(page, composer, " @mention-plan", true)
  await chat.getByRole("option", { name: /mention-plan\.docx/ }).click()
  await previewDocumentImages(page, chat, "mention-plan.docx", 2)
  const notice = chat.getByRole("status")
  const skipped = "附件 2 · plan-picture.png — 不发送这张图片"
  await dropDocument("plan-picture.png", Array.from(png))
  await notice.filter({ hasText: skipped }).waitFor()
  await chat.getByRole("button", { name: "Attachment text", exact: true }).click()
  await page.getByRole("button", { name: /Image history.*支持图片/ }).click()
  await notice.filter({ hasText: "plan-picture.png" }).waitFor({ state: "hidden" })
  assert.equal(await (await waitForPreflight(chat)).isVisible(), false)
  await chat.getByRole("button", { name: "Image history", exact: true }).click()
  await page.getByRole("button", { name: /Attachment text.*自定义/ }).click()
  await notice.filter({ hasText: skipped }).waitFor()
  await changeCapability(true)
  await notice.filter({ hasText: skipped }).waitFor({ state: "hidden" })
  assert.equal(await (await waitForPreflight(chat)).isVisible(), false)
  await changeCapability(false)
  await notice.filter({ hasText: skipped }).waitFor()
  await checkDeliveryConfirmation(page, composer, [skipped], true)
  const sentMention = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: mentionName }).last()
  await sentMention.getByText(/已发送/).waitFor({ timeout: 90_000 })
  const mentionRequests = requests.filter(request => JSON.stringify(request.messages?.filter(m => m.role === "user").at(-1)?.content ?? "").includes(mentionName))
  assert.equal(mentionRequests.length, 1)
  assert.equal(mentionRequests[0].model, "attachment-text")
  assert.ok(JSON.stringify(mentionRequests[0].messages).includes("1 张图片未发送"))
  console.log("Workspace mention preview, mixed attachments, model changes and text HTTP verified")
  await verifyRejectedComposerRecovery(page, chat, composer, uiThread, workspacePath, png, requests)
  console.log("A2 text HTTP, composer, literal XML, historical projection, independent preview and receipt replay passed on all three desktop surfaces")
}

async function verifyColdLegacyImageRouting(page, workspacePath, png, requests, port) {
  const selected = "custom:legacy-replay-target"
  const previous = await page.evaluate(async ({ selected, port }) => {
    const api = window.api
    const settings = { model: await api.models.getDefault(), routing: await api.routing.getMode() }
    await api.models.setCustomConfig({ id: "legacy-replay-target", name: "Legacy replay alternate", apiKey: "fixture",
      baseUrl: "http://127.0.0.1:" + port + "/v1", model: "legacy-replay-target", maxTokens: 64000,
      maxOutputTokens: 2048, inputModalities: ["text", "image"] })
    await api.models.setDefault(selected)
    await api.routing.setMode("auto")
    return settings
  }, { selected, port })
  try {
    for (const [label, original] of [["available", "custom:image-history"], ["removed", "custom:removed-replay-model"], ["no-model-id", null]]) {
      const title = "Legacy frozen recovery · " + label
      const question = "Legacy frozen image " + label
      const fixture = await page.evaluate(async ({ selected, original, workspacePath, title, question, png }) => {
        const api = window.api
        const thread = await api.threads.create({ title, workspacePath, model: selected, agentMode: "normal" })
        const threadId = thread.thread_id
        await api.workspace.set(threadId, workspacePath)
        const incarnation = "uuid:" + thread.metadata.cmb_thread_incarnation
        const parsed = await api.file.parseBytes({ threadId, workspacePath, fileName: "frozen.png", bytes: Uint8Array.from(png).buffer })
        const ref = { id: parsed.attachment.image.id, filename: "frozen.png", slot: 0 }
        const key = "cmbcowork:message-queue:" + threadId
        const id = crypto.randomUUID()
        const attachmentModelBlocks = '\n\n<attachment filename="frozen.png" media="image" slot="0" />'
        const draft = { id, text: question, modelId: original, attachmentModelBlocks, chatImages: [ref],
          created_at: new Date(), updated_at: new Date(), imageDelivery: { workspacePath, incarnation, source: "old persisted draft",
            frozen: { message: question + attachmentModelBlocks, ...(original ? { modelId: original } : {}), mode: "normal" } } }
        await api.file.updateImageOwners({ action: "pin", threadId, workspacePath, incarnation, messageId: id, ids: [ref.id] })
        const raw = JSON.stringify([draft])
        localStorage.setItem(key, raw)
        return { threadId, workspacePath, incarnation, messageId: id, key, raw }
      }, { selected, original, workspacePath, title, question, png: Array.from(png) })
      const open = async () => {
        await page.reload({ waitUntil: "domcontentloaded" })
        await openAttachmentChat(page, fixture.threadId, title)
      }
      const waitSettled = async () => {
        const deadline = Date.now() + 90_000
        let stored
        do {
          stored = await page.evaluate(async ({ threadId, key, question }) => {
            const { messages } = await window.api.threads.getMessagesPage(threadId)
            return { queue: JSON.parse(localStorage.getItem(key) ?? "[]"),
              id: messages.find(m => m.role === "user" && JSON.stringify(m.content).includes(question))?.id }
          }, { ...fixture, question })
          if (stored.id && !stored.queue.length) return stored.id
          await new Promise(resolve => setTimeout(resolve, 100))
        } while (Date.now() < deadline)
        throw new Error("Legacy queue did not settle: " + JSON.stringify(stored))
      }
      const received = () => requests.filter(r => r.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(question)))
      await open()
      if (label === "available") {
        assert.equal(await waitSettled(), fixture.messageId)
        assert.deepEqual(received().map(r => r.model), ["image-history"])
        await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), fixture)
        await open()
        assert.equal(await waitSettled(), fixture.messageId)
        assert.equal(received().length, 1, "a settled original ID cannot reach the endpoint twice")
      } else {
        const chat = page.locator(`[data-chat-thread-id="${fixture.threadId}"]`)
        const retry = chat.getByRole("button", { name: "按当前视觉模型作为新提交发送" })
        await retry.waitFor()
        assert.deepEqual(JSON.parse(await page.evaluate(key => localStorage.getItem(key), fixture.key)), JSON.parse(fixture.raw))
        assert.equal(received().length, 0)
        await retry.click()
        assert.notEqual(await waitSettled(), fixture.messageId)
        assert.deepEqual(received().map(r => r.model), ["legacy-replay-target"])
      }
    }
    console.log("Cold legacy outboxes preserved model and ID, replayed the confirmed receipt, and reissued unavailable inputs only after explicit consent")
  } finally {
    await page.evaluate(async original => {
      await window.api.routing.setMode(original.routing)
      await window.api.models.setDefault(original.model)
    }, previous)
  }
}

async function verifyRejectedComposerRecovery(page, chat, composer, threadId, workspacePath, png, requests) {
  const first = "A2 rejected desktop input from the composer"
  const edited = "A2 revised question after rejection"
  const matches = question => requests.filter(r => typeof r.messages?.filter(m => m.role === "user").at(-1)?.content === "string" &&
    r.messages.filter(m => m.role === "user").at(-1).content.includes(question))
  await dropDeliveryFiles(page, composer, [
    { filename: "recovery.docx", bytes: Array.from(visualDocx([png])) },
    { filename: "recovery.png", bytes: Array.from(png) }
  ])
  await previewDocumentImages(page, chat, "recovery.docx", 1)
  await chat.getByRole("status").filter({ hasText: "附件 2 · recovery.png — 不发送这张图片" }).first().waitFor()
  await typeWithFiles(page, composer, first)
  await checkDeliveryConfirmation(page, composer, ["附件 2 · recovery.png — 不发送这张图片"], true)
  const queue = chat.locator("[data-chat-queued-list]")
  await queue.getByRole("button", { name: "按当前模型重新发送" }).waitFor({ timeout: 90_000 })
  assert.equal(matches(first).length, 1)
  await queue.getByRole("button", { name: "更多", exact: true }).click()
  await page.getByRole("button", { name: "编辑消息", exact: true }).click()
  assert.equal(await queue.getByRole("textbox").inputValue(), first)
  await queue.getByRole("textbox").fill(edited)
  await queue.getByRole("button", { name: "保存", exact: true }).click()
  const revised = page.locator("[data-attachment-confirmation]")
  await revised.getByText(/recovery\.png .*不发送这张图片/).waitFor()
  assert.equal(matches(edited).length, 0)
  await revised.getByRole("button", { name: "不带图片发送" }).click()
  const deadline = Date.now() + 90_000
  let n = 0, submitted
  do {
    submitted = await page.evaluate(async threadId => {
      const { messages } = await window.api.threads.getMessagesPage(threadId)
      return messages.filter(m => m.role === "user").map(m => ({ content: m.content, status: m.attachmentDeliveryStatus }))
    }, threadId)
    n = submitted.findIndex(m => JSON.stringify(m.content).includes(edited) && m.status === "confirmed") + 1
    if (!n) await new Promise(resolve => setTimeout(resolve, 150))
  } while (!n && Date.now() < deadline)
  assert.ok(n, JSON.stringify({ editedRequests: matches(edited).length, users: submitted.map(m =>
    ({ edited: JSON.stringify(m.content).includes(edited), status: m.status })) }))
  await chat.getByRole("button", { name: `滚动到第 ${n} 次提问`, exact: true }).click()
  const row = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: edited })
  await row.getByText(/已发送/).waitFor({ timeout: 90_000 })
  assert.equal(matches(first).length, 1)
  assert.equal(matches(edited).length, 1)
  assert.ok(matches(edited)[0].messages.filter(m => m.role === "user").at(-1).content.includes("Row 1"))
  const entries = await page.evaluate(async ({ threadId, workspacePath, first, edited }) => {
    const api = window.api
    const { messages } = await api.threads.getMessagesPage(threadId)
    const thread = await api.threads.get(threadId)
    return Promise.all([first, edited].map(async text => {
      const entry = messages.find(m => m.role === "user" && (typeof m.content === "string" ? m.content.includes(text)
        : Array.isArray(m.content) && m.content.some(part => part.type === "text" && part.text?.includes(text))))
      if (!entry) throw Error("Missing submitted turn " + text + "; user rows: " + JSON.stringify(messages.filter(m => m.role === "user")
        .map(m => ({ id: m.id, status: m.attachmentDeliveryStatus, content: JSON.stringify(m.content)?.slice(0, 160) }))))
      const figures = await api.file.previewMessageFigures({ threadId, workspacePath, messageId: entry.id,
        incarnation: "uuid:" + thread.metadata.cmb_thread_incarnation }, { kind: "manifest" })
      return { id: entry.id, status: entry.attachmentDeliveryStatus, images: figures.map(ref => ref.id) }
    }))
  }, { threadId, workspacePath, first, edited })
  assert.notEqual(entries[0].id, entries[1].id)
  assert.deepEqual(entries.map(item => item.status), ["rejected", "confirmed"])
  assert.equal(entries[1].images.length, 1)
  assert.deepEqual(entries[0].images, entries[1].images)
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
    await expectRequest(question, true)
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

async function seedFeatureWorkspace(workspacePath) {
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
}

async function verifyFeatureImageAttachments(page, workspacePath, bytes, docx) {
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

async function verifyLinkedImageHistory(page, { chat, threadId, workspacePath, botName, bytes, message, filename, modelRequests, revisitQuestion, viewQuestion }) {
  const openQuestionImage = async (number, row, name) => {
    const marker = chat.getByRole("button", { name: `滚动到第 ${number} 次提问`, exact: true })
    await verifyInlineImage(page, row, name, [12, 6], marker)
    return row.getAttribute("data-chat-message-id")
  }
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
    await dialog.locator("summary").filter({ hasText: "补充目标" }).click()
    await dialog.getByLabel("任务目标").fill("Keep the figures visible throughout this conversation.")
    await dialog.getByRole("button", { name: "关联", exact: true }).click()
    await more.waitFor()
  }
  await associate("Image history work")
  await openQuestionImage(1, message, filename)

  await chat.locator("[data-bot-owner-composer]").waitFor()
  assert.equal(await chat.locator("[data-control-state]").count(), 0)
  const editor = linkedWorkEditor(chat)
  const workFilename = "linked-work-figure.png"
  const workQuestion = "Inspect the linked work figure."
  const requestOffset = modelRequests.length
  await submitImage(page, chat.getByRole("button", { name: "添加文件", exact: true }),
    editor, workFilename, bytes, workQuestion)
  const workMessage = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: workQuestion })
  await expect.poll(() => page.evaluate(async ({ threadId, workQuestion }) => {
    const { tasks } = await window.api.bots.snapshot()
    return tasks.find(task => task.threadId === threadId && task.message.includes(workQuestion))?.state
  }, { threadId, workQuestion }), { timeout: 90_000 }).toBe("completed")
  await waitForIdle()
  const userRequest = (question, since) => modelRequests.slice(since).find(request =>
    request.messages?.some(message => message.role === "user" && (typeof message.content === "string"
      ? message.content.includes(question) : message.content.some(part => part.text?.includes(question)))))
  const imageUrls = request => request.messages.flatMap(message => Array.isArray(message.content)
    ? message.content.filter(part => part.type === "image_url").map(part => part.image_url.url) : [])
  const original = userRequest(workQuestion, requestOffset)
  assert.ok(original?.messages.some(message => message.role === "user" && Array.isArray(message.content) &&
    message.content.some(part => part.text?.includes(workQuestion)) &&
    message.content.some(part => part.type === "image_url" && part.image_url.url.startsWith("data:image/webp;base64,"))))
  const originalImages = imageUrls(original)
  assert.equal(originalImages.length, 1)
  // Follow-ups move the latest marker away from the image-bearing question.
  const workNumber = await chat.locator('[data-chat-scroll-marker=""]').count()
  await openQuestionImage(workNumber, workMessage, workFilename)
  for (const [question, expected, callId] of [
    [revisitQuestion, originalImages, "call-revisit"],
    [viewQuestion, originalImages, "call-view"],
    ["网页右下角是什么颜色？不要参考之前的附件。", []],
    ["列出本周的文字工作安排。", []]
  ]) {
    const since = modelRequests.length
    await editor.fill(question)
    await chat.getByRole("button", { name: "发送消息", exact: true }).click()
    await expect.poll(() => Boolean(userRequest(question, since)), { timeout: 90_000 }).toBe(true)
    assert.deepEqual(imageUrls(userRequest(question, since)), [], "No automatic recall from free text")
    if (expected.length) {
      const afterTool = () => modelRequests.slice(since).find(request =>
        request.messages?.some(message => message.role === "tool" && message.tool_call_id === callId))
      await expect.poll(() => Boolean(afterTool()), { timeout: 30_000 }).toBe(true)
      const receipt = afterTool().messages.find(message => message.tool_call_id === callId)
      const result = JSON.parse(receipt.content)
      assert.equal((result.receipt ?? result).count, expected.length)
      assert.deepEqual(imageUrls(afterTool()), expected, question)
    }
    await expect.poll(() => page.evaluate(async id => (await window.api.bots.snapshot()).tasks.some(task =>
      task.threadId === id && ["queued", "running", "waiting_user"].includes(task.state)), threadId),
      { timeout: 90_000 }).toBe(false)
    await waitForIdle()
  }
  await more.click()
  await page.getByRole("button", { name: "解除任务关联", exact: true }).click()
  await page.getByRole("button", { name: "确认解除", exact: true }).click()
  await link.waitFor()
  await openQuestionImage(workNumber, workMessage, workFilename)
  await page.reload({ waitUntil: "domcontentloaded" })
  const saved = await page.evaluate(id => window.api.threads.get(id), threadId)
  await openAttachmentChat(page, threadId, saved.title)
  const ids = [
    await openQuestionImage(1, message, filename),
    await openQuestionImage(workNumber, workMessage, workFilename)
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
  await openQuestionImage(workNumber, workMessage, workFilename)
  await chat.locator("[data-bot-owner-composer]").waitFor()
  assert.equal(await chat.locator("[data-control-state]").count(), 0)
  const refusedQuestion = "A2 rejected desktop input from a linked work"
  await submitImage(page, chat.getByRole("button", { name: "添加文件", exact: true }), editor,
    "refused-work.png", bytes, refusedQuestion)
  const refused = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: refusedQuestion })
  await refused.getByText(/发送被拒绝/).waitFor({ timeout: 90_000 })
  const workOwner = await page.evaluate(async id => {
    const { metadata } = await window.api.threads.get(id)
    return { botId: metadata.botId, workId: metadata.botWorkId }
  }, threadId)
  const reports = () => modelRequests.filter(body => {
    const latest = body.messages?.filter(m => m.role === "user").at(-1)?.content
    return typeof latest === "string" && latest.includes(`"workId":"${workOwner.workId}"`) &&
      latest.includes('"executionState":"failed"') && latest.includes('"requestContext"')
  })
  for (let i = 0; i < 600 && !reports().length; i++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(reports().length, "the failed work must report its status to the Bot")
  for (const report of reports()) {
    assert.equal(/A2 rejected desktop input from a linked work|refused-work\.png/.test(JSON.stringify(report.messages)),
      false, "the result notice and its provider history must omit the refused input")
    assert.ok(report.messages.some(message => typeof message.content === "string" &&
      message.content.includes('"requestContext":{"messages":[],"messagesOmitted":true}')))
  }
  await page.waitForFunction(async id => {
    const tasks = (await window.api.bots.snapshot()).tasks.filter(t => t.threadId === id)
    return tasks.every(t => !["queued", "running", "waiting_user"].includes(t.state))
  }, threadId, { timeout: 90_000 })
  await more.click()
  await page.getByRole("button", { name: "解除任务关联", exact: true }).click()
  await page.getByRole("button", { name: "确认解除", exact: true }).click()
  await link.waitFor()
  // Unlinking can restore a previous scroll position and unmount the last row.
  await chat.locator("[data-chat-scroll-marker]").last().click()
  await refused.getByText(/发送被拒绝/).waitFor()
  const retained = await page.evaluate(({ threadId, refusedQuestion }) => {
    const drafts = JSON.parse(localStorage.getItem("cmbcowork:message-queue:" + threadId) ?? "[]")
    return drafts.find(draft => draft.text === refusedQuestion)
  }, { threadId, refusedQuestion })
  assert.equal(retained?.parkedForConversationLink, true)
  assert.deepEqual(retained.botHandoffTarget, workOwner)
  assert.equal(retained.botInputFileIds.length, 1)
  assert.equal(retained.botAttachmentSubmission.recipients.length, 1)
  assert.equal(retained.handoffRequestedAt, undefined)
  await page.reload({ waitUntil: "domcontentloaded" })
  // Linking can change the visible title. The persisted thread ID must stay the same.
  await openAttachmentChat(page, threadId)
  await chat.locator("[data-chat-scroll-marker]").last().click()
  await refused.getByText(/发送被拒绝/).waitFor()
  const followUp = "Ordinary follow-up after unlinking the refused work"
  const composer = chat.locator('textarea, [role="textbox"][contenteditable="true"]').last()
  await composer.fill(followUp)
  await composer.press("Enter")
  const followUpRow = chat.locator('[data-chat-message-row][data-message-role="user"]').filter({ hasText: followUp })
  await followUpRow.waitFor()
  await followUpRow.locator('xpath=following::*[@data-chat-message-row and @data-message-role="assistant"][1]')
    .getByText("Image history fixture completed.", { exact: true }).waitFor({ timeout: 90_000 })
  await waitForIdle()
  console.log("Ordinary and work images survived link, unlink, reload and reassociation with cross-thread isolation")
}

async function typeWithFiles(page, editor, text, atEnd = false) {
  await editor.press(atEnd ? "Control+End" : "Control+Home")
  await page.keyboard.insertText(text)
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
    await typeWithFiles(page, composer, question)
    await composer.press("Enter")
  } finally {
    await dataTransfer.dispose()
  }
}

async function submitDocuments(page, drop, composer, files, question) {
  const dataTransfer = await diskTransfer(page, files.map(file => [file.name, file.data]))
  try {
    await drop.dispatchEvent("drop", { dataTransfer })
    const documents = page.getByRole("button", { name: "预览文档 illustrated-report.docx", exact: true })
    await documents.nth(1).waitFor()
    await documents.nth(1).click()
    const preview = page.getByRole("region", { name: "illustrated-report.docx", exact: true })
    await preview.getByText(/Row 20/).waitFor()
    await verifyDocumentOrder(preview.locator("article"), 20)
    await preview.locator('[data-draft-figure="4"]').scrollIntoViewIfNeeded()
    await preview.getByRole("button", { name: /预览图片.* · 第 5 张$/ }).waitFor()
    await page.keyboard.press("Escape")
    await preview.waitFor({ state: "hidden" })
    await typeWithFiles(page, composer, question)
    await previewDocumentImages(page, page, "illustrated-report.docx", 1)
    await previewDocumentImages(page, page, "illustrated-report.docx", 20, 1)
    // Opening either file must leave the default delivery plan intact.
    await waitForPreflight(page)
    await composer.press("Enter")
  } finally {
    await dataTransfer.dispose()
  }
}

async function verifyDocumentOrder(article, count) {
  const { text, order } = await article.evaluate(el => {
    const copy = el.cloneNode(true)
    for (const figure of copy.querySelectorAll("[data-draft-figure]"))
      figure.replaceWith("[image " + figure.dataset.draftFigure + "]")
    return { text: el.textContent, order: copy.textContent }
  })
  assert.doesNotMatch(text, /图\s*\d/)
  assert.equal(await article.locator("[data-draft-figure]").count(), count)
  let cursor = 0
  for (let index = 0; index < count; index++) {
    const row = order.indexOf("Row " + (index + 1), cursor)
    const image = order.indexOf("[image " + index + "]", cursor)
    assert.ok(row >= cursor && image > row, "image order " + index)
    cursor = image + 1
  }
  if (count === 1) assert.doesNotMatch(text, /Row 2/)
}

async function verifySentBody(page, count) {
  const panel = page.locator("[data-sent-document]")
  await panel.getByText(new RegExp("Row " + count + "\\b")).first().waitFor({ timeout: 15000 })
  const article = panel.locator("article")
  await verifyDocumentOrder(article, count)
  return article
}

async function closeSentDocument(page) {
  await page.keyboard.press("Escape")
  await page.locator("[data-sent-document]").waitFor({ state: "hidden" })
}

async function verifySentFigure(page, name, number, dimensions, legacyBot = false) {
  const figure = page.locator('[data-sent-document] [data-draft-figure="' + (number - 1) + '"]')
  await figure.scrollIntoViewIfNeeded()
  const ordinal = await figure.getAttribute("aria-label")
  const unknown = legacyBot && ordinal === "文档附图"
  if (!unknown) assert.equal(ordinal, `第 ${number} 张图片`)
  await verifyInlineImage(page, figure, name, dimensions, undefined, unknown ? undefined : number)
}

async function verifyDocumentImageGroup(page, chat, number, row, imageCount, filename, samples) {
  await chat.getByRole("button", { name: `滚动到第 ${number} 次提问`, exact: true }).click()
  const toggle = row.getByRole("button", { name: "预览文档 " + filename }).nth(1)
  await toggle.waitFor()
  const started = performance.now()
  await toggle.click()
  const article = await verifySentBody(page, imageCount)
  assert.equal(await row.getByText("下一页").count(), 0)
  const firstPage = article.locator("img")
  await firstPage.first().waitFor({ state: "attached" })
  // Invisible images use native lazy loading and may never decode without scrolling.
  assert.equal(await firstPage.count(), imageCount)
  for (let i = 0; i < imageCount; i++) {
    const image = firstPage.nth(i)
    await image.scrollIntoViewIfNeeded({ timeout: 5000 })
    await page.waitForFunction(img => img.complete && img.naturalWidth > 0,
      await image.elementHandle(), { timeout: 5000 })
  }
  const elapsed = Math.round(performance.now() - started)
  const peakKiB = await app.evaluate(({ app }) => Math.max(0, ...app.getAppMetrics()
    .filter(process => process.type === "Tab").map(process => process.memory.peakWorkingSetSize)))
  console.log(`Document of ${imageCount} figures, opened and scrolled through all images ${elapsed} ms, renderer peak ${peakKiB} KiB`)
  for (const [position, dimensions] of samples)
    await verifySentFigure(page, filename, position, dimensions)
}

async function verifyQuestionImage(page, chat, number, row, filename, dimensions) {
  const marker = chat.getByRole("button", { name: `滚动到第 ${number} 次提问`, exact: true })
  await verifyInlineImage(page, row, filename, dimensions, marker)
  return row.getAttribute("data-chat-message-id")
}

async function verifyInlineImage(page, message, filename, dimensions = [12, 6], marker, position) {
  const label = position ? `${filename} · 第 ${position} 张` : filename
  const preview = message.getByRole("button", { name: `预览图片 ${label}`, exact: true })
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

async function openBotChat(page, conversationName) {
  const chats = await openBotChats(page)
  await chats.getByRole("button", { name: conversationName, exact: true }).click()
}

async function verifyBotDraftComposerPreview(page, bytes) {
  await openBotChat(page, "Attachment Preview Bot")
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

async function verifyBotLibrary(page, profile, png) {
  const { default: AdmZip } = await import("adm-zip")
  const { randomBytes } = await import("node:crypto")
  const { relative, isAbsolute } = await import("node:path")
  const name = "Recent document fixture"
  const threadId = await page.evaluate(async name => (await window.api.bots.create({
    name, modelRef: "custom:image-history", instructions: "Review",
    color: "#336699", memoryMode: "disabled"
  })).threadId, name)
  await page.setViewportSize({ width: 1480, height: 800 })
  await page.reload({ waitUntil: "domcontentloaded" })
  await openBotChat(page, name)
  const chat = page.locator('[data-chat-surface="bot"]')
  await chat.getByText("Image history fixture completed.", { exact: true }).waitFor()
  const root = await page.evaluate(async id => (await window.api.threads.get(id)).metadata.workspacePath, threadId)
  assert.ok(root && !isAbsolute(relative(profile, root)) && !relative(profile, root).startsWith(".."))
  const dense = await sharp(randomBytes(1024 * 1024 * 3), {
    raw: { width: 1024, height: 1024, channels: 3 }
  }).png().toBuffer()
  const zip = new AdmZip(visualDocx([dense, png, dense]))
  const target = 9_368_059
  zip.addFile("word/media/padding.bin", randomBytes(target - zip.toBuffer().length - 16384))
  zip.addZipComment("x".repeat(target - zip.toBuffer().length))
  const bytes = zip.toBuffer()
  assert.equal(bytes.length, target)
  await writeFile(join(root, "Library.docx"), bytes, { flag: "wx" })
  await page.getByRole("tab", { name: "资料库" }).click({ timeout: 5000 })
  const entry = page.locator("button.bot-file-name").filter({ hasText: "Library.docx" }).first()
  await entry.waitFor({ timeout: 7000 })
  const start = Date.now()
  await entry.click()
  const panel = page.locator("[data-document-panel]")
  await panel.getByText(/Row 1/).first().waitFor({ timeout: 12000 })
  const image = panel.locator('img[alt="第 1 张图片"]')
  await image.scrollIntoViewIfNeeded({ timeout: 5000 })
  assert.equal(await image.evaluate(async img => { await img.decode(); return img.naturalWidth }), 512)
  assert.equal(await panel.locator("img[alt^='第 '][alt$=' 张图片']").count(), 3)
  console.log("Bot library", target, "bytes to decoded image in", Date.now() - start, "ms")
  await page.setViewportSize({ width: 1024, height: 800 })
  await page.locator(".bot-details").waitFor({ state: "hidden" })
  const editor = chat.locator('[role="textbox"][contenteditable="true"]')
  await page.locator(".bots-workspace > .bots-sidebar").waitFor({ state: "hidden", timeout: 5000 })
  const width = (await editor.boundingBox()).width
  assert.ok(width > 270, "Editor width with document preview open: " + width)
  await editor.fill("阅读中")
  assert.equal(await editor.innerText(), "阅读中")
  await page.getByRole("button", { name: "关闭面板", exact: true }).click()
  await panel.waitFor({ state: "hidden" })
  await entry.waitFor()
  assert.equal(await editor.innerText(), "阅读中")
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
    const allocate = ipcMain._invokeHandlers.get("file-jobs:allocate")
    ipcMain.removeHandler("file-jobs:allocate")
    ipcMain.handle("file-jobs:allocate", async (event, scope, files) => {
      const result = await allocate(event, scope, files)
      if (scope.previewOnly && fixture.deferPreview && scope.userTextChars === 2050) {
        fixture.deferPreview = false
        await new Promise(resolve => { fixture.finishPreview = resolve })
      }
      if (scope.previewOnly) fixture.projectedChars = scope.userTextChars
      return result
    })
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
      if (fixture.cancelMode === "reject") throw new Error("Simulated cancel IPC failure")
      if (fixture.cancelMode === "unsettled") return
      fixture.cancelled = true
    })
    ipcMain.removeAllListeners("agent:invoke")
    ipcMain.on("agent:invoke", (event, request) => {
      fixture.runs.push({ request, sender: event.sender,
        channel: "agent:stream:" + request.threadId + ":request:" + encodeURIComponent(request.streamRequestId) })
    })
  })
  await page.reload({ waitUntil: "domcontentloaded" })
  await openAttachmentChat(page, threadId, "Attachment smoke")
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
    const dataTransfer = await diskTransfer(page, [[name, content]])
    try {
      await composer.dispatchEvent("drop", { dataTransfer })
      await chat.getByRole("button", { name: "移除附件 " + name, exact: true }).waitFor()
    } finally {
      await dataTransfer.dispose()
    }
  }
  const sendImage = async (name, question) => {
    await dropFile(name, bytes)
    await typeWithFiles(page, composer, question)
    await chat.getByRole("button", { name: "移除附件 " + name }).waitFor()
    await waitForPreflight(chat)
    await composer.press("Enter")
  }

  if (process.argv.includes("--delayed-ack")) {
    await dropFile("waiting.txt", Buffer.from("ACK_TEST_FILE"))
    const accept = async () => {
      await app.evaluate((_electron, workspace) => {
        const [run] = globalThis.attachmentQueueFixture.runs
        run.sender.send(run.channel, { type: "custom", data: { type: "user_prompt_accepted", workspacePath: workspace } })
      }, workspacePath)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    }
    if (process.argv.includes("--expand-paste")) {
      const pasted = "长文本".repeat(350)
      await composer.evaluate((el, text) => {
        const data = new DataTransfer()
        data.setData("text/plain", text)
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
      }, pasted)
      assert.match(await composer.inputValue(), /^\[粘贴文本/)
      await composer.press("Enter")
      await waitForFixture(() => globalThis.attachmentQueueFixture.runs.length === 1)
      await composer.evaluate(el => el.setSelectionRange(1, 1))
      await composer.press("Alt+Enter")
      assert.equal(await composer.inputValue(), pasted)
      await composer.press("Enter")
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      assert.equal(await composer.inputValue(), pasted)
      assert.equal(await queue.count(), 0)
      await accept()
      assert.equal(await composer.inputValue(), "")
      assert.equal(await app.evaluate(() => globalThis.attachmentQueueFixture.runs.length), 1)
      console.log("Expanding a long paste preserved the in-flight submission identity")
      return
    }
    await typeWithFiles(page, composer, "Wait for admission")
    await composer.press("Enter")
    await waitForFixture(() => globalThis.attachmentQueueFixture.runs.length === 1)
    await composer.press("Enter")
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await composer.inputValue(), "Wait for admission")
    assert.equal(await queue.count(), 0)
    if (process.argv.includes("--pending-file")) {
      // The second insertion only changes the internal layout until its read completes.
      await page.evaluate(() => {
        const read = FileReader.prototype.readAsArrayBuffer
        FileReader.prototype.readAsArrayBuffer = function (file) {
          if (file.name !== "second.txt") return read.call(this, file)
          FileReader.prototype.readAsArrayBuffer = read
          globalThis.finishSecondRead = () => read.call(this, file)
        }
      })
      await composer.press("End")
      const ready = dropFile("second.txt", Buffer.from("LATER_FILE"))
      await page.waitForFunction(() => typeof globalThis.finishSecondRead === "function")
      await accept()
      const retained = await composer.inputValue()
      await composer.press("End")
      await page.keyboard.insertText(" AFTER")
      await page.evaluate(() => globalThis.finishSecondRead())
      await ready
      assert.equal(retained, "Wait for admission")
      assert.equal(await composer.inputValue(), "Wait for admission AFTER")
      await composer.press("Enter")
      await queue.first().waitFor({ timeout: 8000 })
      const [queued] = await page.evaluate(id =>
        JSON.parse(localStorage.getItem("cmbcowork:message-queue:" + id)), threadId)
      const { files, partsV2 } = queued.attachmentInputs
      assert.equal(files.length, 2)
      assert.equal(files[1].content, "LATER_FILE")
      assert.deepEqual(partsV2.slice(-2), [
        { type: "attachment", attachmentId: files[1].attachmentId },
        { type: "text", text: " AFTER" }
      ])
      console.log("Prompt acceptance preserved a pending file's position before subsequent text")
      return
    }
    // Even before the live handler settles, a different draft can enqueue.
    await composer.press("End")
    await page.keyboard.insertText(" again")
    await composer.press("Enter")
    await queue.getByText(/Wait for admission again/).first().waitFor()
    const parked = await page.evaluate(id =>
      JSON.parse(localStorage.getItem("cmbcowork:message-queue:" + id)), threadId)
    assert.equal(parked.length, 1)
    assert.equal(parked[0].attachmentInputs.userText, "Wait for admission again")
    assert.equal(parked[0].attachmentInputs.files[0].content, "ACK_TEST_FILE")
    await composer.fill("New draft")
    await accept()
    assert.equal(await composer.inputValue(), "New draft")
    assert.equal(await app.evaluate(() => globalThis.attachmentQueueFixture.runs.length), 1)
    console.log("Delayed prompt acceptance blocked duplicate TXT submission and preserved a later edit")
    return
  }

  for (const [name, data, marker] of [
    ["source.txt", Buffer.from("0123456789\n".repeat(12500) + "PREVIEW_TAIL"), "PREVIEW_TAIL"],
    ["report.xlsx", visualXlsx(bytes), "147"],
    ["report.pptx", visualPptx(bytes, 2), "D3_SLIDE_2"],
    ["report.pdf", visualPdf(2), "D3_PAGE_2"]
  ]) {
    await dropFile(name, data)
    const started = Date.now()
    await chat.getByRole("button", { name: "预览文档 " + name, exact: true }).click()
    const region = page.getByRole("region", { name, exact: true }).and(page.locator("[data-attachment-preview]"))
    const verifyPreview = async () => {
      if (name.endsWith(".pdf")) {
        const viewer = region.locator('object[type="application/pdf"]')
        await viewer.waitFor({ state: "attached", timeout: 8000 })
        const contents = await viewer.evaluate(async node => Array.from(new Uint8Array(
          await (await fetch(node.data)).arrayBuffer())))
        assert.deepEqual(Buffer.from(contents), data, "PDF viewer must receive the original bytes")
        return
      }
      if (name === "source.txt") await scrollTextPreviewToEnd(region, "0123456789")
      await region.getByText(new RegExp(marker)).first().waitFor({ timeout: 8000 })
    }
    await verifyPreview()
    assert.doesNotMatch(await region.innerText(), /预览已失效|D3_HIDDEN/)
    console.log("Opened", name, "through Electron in", Date.now() - started, "ms")
    await chat.getByRole("button", { name: "移除附件 " + name }).click()
    await region.waitFor({ state: "hidden" })
    if (name === "source.txt" && !legacyPreview) {
      await composer.press("Control+z")
      await chat.getByRole("button", { name: "预览文档 " + name, exact: true }).click({ timeout: 5000 })
      await verifyPreview()
      await chat.getByRole("button", { name: "移除附件 " + name }).click()
      await region.waitFor({ state: "hidden" })
    }
    if (legacyPreview) return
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
  const docToggle = chat.getByRole("button", { name: "预览文档 draft-preview.docx", exact: true })
  await docToggle.waitFor()
  await app.evaluate(() => { globalThis.attachmentQueueFixture.deferPreview = true })
  await composer.fill("x".repeat(2050))
  await docToggle.click()
  const docDialog = page.getByRole("region", { name: "draft-preview.docx", exact: true })
  await docDialog.getByText(/Row 1/).waitFor()
  assert.equal(await page.getByRole("dialog", { name: "draft-preview.docx" }).count(), 0)
  const second = docDialog.locator('[data-draft-figure="1"]')
  await second.scrollIntoViewIfNeeded()
  const secondFigure = second.getByRole("button", { name: /预览图片.*draft-preview\.docx/ })
  await secondFigure.waitFor()
  // Crossing the question reserve schedules a new text projection. The expanded
  // gallery and decoded thumbnails must survive that asynchronous update.
  const original = await secondFigure.elementHandle()
  await waitForFixture(() => Boolean(globalThis.attachmentQueueFixture.finishPreview))
  await app.evaluate(() => globalThis.attachmentQueueFixture.finishPreview())
  await waitForFixture(() => globalThis.attachmentQueueFixture.projectedChars === 2050)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.ok(await original.evaluate(node => node.isConnected), "text reallocation closed the draft gallery")
  assert.equal(await composer.inputValue(), "x".repeat(2050))
  await composer.fill("边看边写")
  assert.equal(await composer.inputValue(), "边看边写")
  assert.ok(await docDialog.isVisible())
  await composer.fill("")
  await original.dispose()
  await chat.getByRole("button", { name: "移除附件 draft-preview.docx" }).click()
  await docDialog.waitFor({ state: "hidden" })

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
  const firstImage = accepted.files[0]
  assert.equal(firstImage.layoutVersion, 2)
  assert.ok(accepted.message.endsWith("</builtin-browser-instructions>\n" +
    `\uFFF9image:${firstImage.id}:${firstImage.slot}\uFFFBFirst accepted image`), accepted.message.slice(-240))
  await chat.locator('[data-chat-message-id="' + accepted.id + '"]').waitFor()
  await sending.waitFor({ state: "hidden" })
  assert.equal(await queue.count(), 0, "an acknowledged image is only shown in the transcript")
  await chat.getByRole("button", { name: "停止生成" }).waitFor()
  await dropFile("busy.txt", Buffer.from("UNIQUE_BUSY_FILE"))
  await typeWithFiles(page, composer, "Park one document")
  const pendingDraft = await composer.inputValue()
  await page.evaluate(threadId => {
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === "cmbcowork:message-queue:" + threadId && value.includes("UNIQUE_BUSY_FILE")) {
        Storage.prototype.setItem = original
        window.busyWriteFailed = true
        throw new Error("Synthetic quota failure")
      }
      return original.call(this, key, value)
    }
  }, threadId)
  await composer.press("Enter")
  await page.waitForFunction(() => window.busyWriteFailed)
  assert.equal(await composer.inputValue(), pendingDraft)
  assert.equal(await queue.count(), 0)
  await composer.press("Enter")
  await queue.getByText(/Park one document/).waitFor()
  assert.equal(await composer.inputValue(), "")
  assert.equal(await queue.getByRole("button", { name: "引导", exact: true }).count(), 0)
  await composer.fill("Independent next draft")
  const parked = await page.evaluate(id => JSON.parse(localStorage.getItem("cmbcowork:message-queue:" + id)), threadId)
  // The active image remains in the durable outbox until its run settles.
  const waiting = parked.filter(entry => entry.id !== accepted.id)
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0].attachmentInputs.files[0].content, "UNIQUE_BUSY_FILE")
  await queue.getByRole("button", { name: "删除", exact: true }).click()
  await queue.waitFor({ state: "hidden" })
  assert.equal(await composer.inputValue(), "Independent next draft")
  await composer.fill("")
  console.log("Busy TXT draft survived quota failure, was consumed once and left the next edit independent")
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
  await openAttachmentChat(page, threadId, "Attachment smoke")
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
  const recoveredStop = chat.getByRole("button", { name: "停止生成" })
  const processing = chat.getByText("图片消息正在处理…", { exact: true })
  // Keep a real recovery action when cancellation fails or never settles.
  await app.evaluate(() => { globalThis.attachmentQueueFixture.cancelMode = "reject" })
  await recoveredStop.click()
  await page.getByText("停止失败，请重试", { exact: true }).first().waitFor({ timeout: 3000 })
  await recoveredStop.waitFor({ timeout: 1000 })
  await app.evaluate(() => { globalThis.attachmentQueueFixture.cancelMode = "unsettled" })
  await recoveredStop.click()
  await processing.waitFor({ state: "hidden", timeout: 1000 })
  await recoveredStop.waitFor({ timeout: 8000 })
  await app.evaluate(() => { globalThis.attachmentQueueFixture.cancelMode = "success" })
  await recoveredStop.click()
  await waitForFixture(() => globalThis.attachmentQueueFixture.cancelled)
  await processing.waitFor({ state: "hidden" })
  await page.waitForFunction(id => !JSON.parse(localStorage.getItem("cmbcowork:message-queue:" + id) || "[]").length,
    threadId, { timeout: 5000 })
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
  await openAttachmentChat(page, threadId, "Attachment smoke")
  await chat.getByText(/图片消息属于原工作区或原会话/).waitFor()
  await queue.getByText(/Old workspace image/).locator("..").getByRole("button", { name: "删除", exact: true }).click()
  await waitForFixture(() => globalThis.attachmentQueueFixture.runs.length === 2)
  assert.match(await app.evaluate(() => globalThis.attachmentQueueFixture.runs[1].request.message),
    /Successor in new workspace/)
}

async function verifyAttachmentCards(page, workspacePath, png, requests, dropConnection) {
  const threadId = await page.evaluate(async workspacePath => {
    await window.api.routing.setMode("auto")
    const thread = await window.api.threads.create({
      title: "Attachment cards", workspacePath, model: "custom:attachment-text", agentMode: "normal"
    })
    await window.api.workspace.set(thread.thread_id, workspacePath)
    return thread.thread_id
  }, workspacePath)
  await page.setViewportSize({ width: 1120, height: 820 })
  await page.reload({ waitUntil: "domcontentloaded" })
  await openAttachmentChat(page, threadId, "Attachment cards")
  const chat = page.locator('[data-chat-thread-id="' + threadId + '"]')
  const editor = chat.locator("textarea.composer-textarea")
  await editor.waitFor()
  const files = [
    ["创新之星奖提案申请表与年度项目总结.docx", Array.from(visualDocx([png, png]))],
    ["历史创新文档.docx", Array.from(visualDocx([png]))],
    ["图文说明.png", Array.from(await page.screenshot())]
  ]
  const dataTransfer = await diskTransfer(page, files)
  try { await editor.dispatchEvent("drop", { dataTransfer }) } finally { await dataTransfer.dispose() }
  await chat.getByRole("button", { name: "预览图片 图文说明.png" }).waitFor()
  const cards = chat.locator("[data-draft-attachment]")
  await cards.nth(2).waitFor()
  const status = chat.getByRole("status").filter({ hasText: /本次消息将使用/ }).first()
  await status.waitFor()
  const question = stopCards ? stopQuestion : unconfirmed ? disconnectedQuestion : "能看到吗"
  await typeWithFiles(page, editor, question)
  await status.waitFor()
  if (process.env.ATTACHMENT_SCREENSHOTS) await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "draft.png") })
  assert.doesNotMatch(await status.innerText(), /custom:/)
  assert.match(await status.innerText(), /本次.*将使用/)
  assert.equal(await editor.inputValue(), question)
  const widths = await cards.evaluateAll(list => list.map(el => el.getBoundingClientRect().width))
  assert.ok(widths.length === 3 && widths.every(w => w >= 110 && w <= 130), String(widths))
  const started = Date.now()
  await editor.press("Enter")
  if (unconfirmed) {
    const review = chat.locator("[data-attachment-review]")
    const calls = () => requests.filter(r => JSON.stringify(
      r.messages?.filter(m => m.role === "user").at(-1)?.content).includes(question)).length
    const verifyReview = async () => {
      await review.getByRole("button", { name: "不重发，继续", disabled: false }).waitFor({ timeout: 60000 })
      assert.match(await review.innerText(), /未收到模型确认.*连接.*不会自动重发/)
      assert.doesNotMatch(await chat.innerText(), /代理出错|附件投递结果待核对|排队中|已发送/)
      assert.equal(await chat.locator("[data-chat-queued-list]").count(), 0)
      assert.equal(await chat.locator('[data-message-bubble="user"]').filter({ hasText: question }).count(), 1)
    }
    if (disconnectWhileRunning) {
      for (let i = 0; !calls() && i < 600; i++) await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(calls(), 1)
      await page.reload({ waitUntil: "domcontentloaded" })
      await openAttachmentChat(page, threadId, "Attachment cards")
      await chat.locator('[data-message-bubble="user"]').filter({ hasText: question }).waitFor()
      assert.equal(await review.count(), 0)
      assert.equal(await chat.locator("[data-chat-queued-list]").count(), 0)
      dropConnection()
    }
    await verifyReview()
    const attempts = calls()
    assert.equal(attempts, 1)
    await page.reload({ waitUntil: "domcontentloaded" })
    await openAttachmentChat(page, threadId, "Attachment cards")
    await verifyReview()
    assert.equal(calls(), attempts)
    const next = "FOLLOW_UP_AFTER_DISCONNECT"
    await review.locator("button:enabled").waitFor()
    await typeWithFiles(page, editor, next)
    assert.equal(await editor.inputValue(), next)
    await chat.getByRole("button", { name: "发送消息", exact: true }).click()
    await chat.locator("[data-chat-queued-list]").getByText(next, { exact: false }).first().waitFor()
    assert.match(await review.innerText(), /后续消息已暂停/)
    assert.ok(!requests.some(r => JSON.stringify(r).includes(next)))
    await review.getByRole("button", { name: "不重发，继续" }).click()
    await review.waitFor({ state: "hidden" })
    await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor()
    assert.equal(calls(), attempts)
    const followUp = requests.find(r => JSON.stringify(r).includes(next))
    assert.ok(followUp)
    assert.doesNotMatch(JSON.stringify(followUp.messages), /Row 1|image_url|DISCONNECT_AFTER_SEND/)
    await page.reload({ waitUntil: "domcontentloaded" })
    await openAttachmentChat(page, threadId, "Attachment cards")
    await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor()
    assert.equal(await review.count(), 0)
    assert.equal(await chat.locator('[data-message-bubble="user"]').filter({ hasText: question }).count(), 1)
    assert.equal(calls(), attempts)
    console.log("Disconnected attachment recovered", { attempts, elapsedMs: Date.now() - started })
    return
  }
  if (stopCards) {
    const matches = () => requests.filter(r => JSON.stringify(
      r.messages.filter(m => m.role === "user").at(-1).content).includes(question))
    const stop = chat.getByRole("button", { name: "停止生成" })
    if (stopEarly) await stop.waitFor()
    else {
      while (!matches().length && Date.now() - started < 15000) await new Promise(r => setTimeout(r, 20))
      assert.equal(matches().length, 1)
    }
    // A stopped stream can hand off to receipt reconciliation between two
    // Playwright assertions. Watch the whole transition, including the first paint.
    const stopWatch = await stop.evaluateHandle(button => {
      const chat = button.closest("[data-chat-thread-id]")
      const seen = new Set()
      let started
      const check = () => {
        if (started === undefined) return
        for (const node of chat.querySelectorAll('[role="status"],button')) {
          if (node === button) continue
          const label = node.getAttribute("aria-label") || node.textContent.trim()
          if (/^(图片消息正在处理…|正在发送图片消息…|停止生成)$/.test(label) && node.getClientRects().length)
            seen.add(label)
        }
      }
      const observer = new MutationObserver(check)
      button.addEventListener("click", () => {
        started = performance.now()
        observer.observe(chat, { subtree: true, childList: true, characterData: true })
      }, { capture: true, once: true })
      return () => {
        observer.disconnect()
        return { clicked: started !== undefined, seen: [...seen] }
      }
    })
    const stopping = Date.now()
    if (stopEarly) await stop.evaluate(button => button.click())
    else await stop.click()
    await stop.waitFor({ state: "hidden", timeout: 10000 })
    const stopped = Date.now()
    const next = "FOLLOW_UP_AFTER_STOP"
    await editor.fill(next)
    assert.equal(await editor.inputValue(), next)
    const calls = matches().length
    assert.equal(calls, stopEarly ? 0 : 1)
    console.log("Stopped attachment", { calls, sendToStopMs: stopping - started, stopMs: stopped - stopping,
      inputMs: Date.now() - stopped })
    const checkStopped = async () => {
      const bubble = chat.locator('[data-message-bubble="user"]').filter({ hasText: question })
      await editor.waitFor()
      assert.equal(matches().length, calls)
      assert.doesNotMatch(await page.locator("body").innerText(), /代理出错|附件投递结果待核对|排队中 1 条/)
      // Before admission the thread may have no durable user row.
      if (stopEarly && !calls && !(await bubble.count())) return
      await bubble.waitFor()
      const label = calls ? "已停止，未收到投递确认" : /已停止，未发送|已停止，未收到投递确认/
      await bubble.locator("[data-attachment-receipt]").filter({ hasText: label })
        .waitFor({ timeout: 5000 })
      assert.equal(await bubble.locator("[data-user-message-text]").innerText(), question)
      assert.equal(await bubble.locator("[data-file-card]").count(), 2)
    }
    await checkStopped()
    const transition = await stopWatch.evaluate(finish => finish())
    await stopWatch.dispose()
    assert.deepEqual(transition, { clicked: true, seen: [] }, "a stopped attachment must not offer a second Stop")
    if (process.env.ATTACHMENT_SCREENSHOTS) await page.screenshot({
      path: join(process.env.ATTACHMENT_SCREENSHOTS, "stopped.png")
    })
    await editor.press("Enter")
    await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor()
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Row 1|image_url|STOP_AFTER_SEND/)
    await page.reload({ waitUntil: "domcontentloaded" })
    await openAttachmentChat(page, threadId, "Attachment cards")
    await checkStopped()
    return
  }
  const bubble = chat.locator('[data-message-bubble="user"]').filter({ hasText: question }).last()
  await bubble.getByRole("button", { name: "预览图片 图文说明.png" }).waitFor()
  const check = async () => {
    await bubble.locator("[data-file-card]").nth(1).waitFor()
    assert.equal(await bubble.locator("[data-file-card]").count(), 2)
    await bubble.locator("[data-message-actions] summary").filter({ hasText: "已发送" }).waitFor()
    assert.equal(await bubble.locator("[data-user-message-text]").innerText(), question)
    assert.equal(await bubble.locator("[data-message-body] [data-file-card]").count(), 0)
    assert.ok((await bubble.getByRole("button", { name: "预览图片 图文说明.png" }).boundingBox()).width <= 84)
  }
  await check()
  if (process.env.ATTACHMENT_SCREENSHOTS) await page.screenshot({ path: join(process.env.ATTACHMENT_SCREENSHOTS, "sent.png") })
  await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor()
  await page.reload({ waitUntil: "domcontentloaded" })
  await openAttachmentChat(page, threadId, "Attachment cards")
  await check()
  console.log("Attachment draft tiles, readable automatic routing, separate sent cards and reloaded message passed")
}
