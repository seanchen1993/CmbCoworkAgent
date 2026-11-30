import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile, readdir } from "node:fs/promises"
import { join, normalize } from "node:path"

export const digest = bytes => createHash("sha256").update(bytes).digest("hex")

export async function sourceSnapshot(root) {
  // Include filenames, empty directories and every file's contents, including SQLite sidecars.
  // Never follow links in the generated fixture.
  const entries = []
  async function visit(relative) {
    const children = await readdir(join(root, relative), { withFileTypes: true })
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const path = join(relative, child.name)
      if (child.isDirectory()) {
        entries.push([path, "directory"])
        await visit(path)
      } else {
        assert.ok(child.isFile(), path)
        entries.push([path, digest(await readFile(join(root, path)))])
      }
    }
  }
  await visit("")
  return digest(JSON.stringify(entries))
}

export async function createTestThread(window, workspace, label, color) {
  const result = await window.evaluate(async ({ workspace, label, color }) => {
    const thread = await window.api.threads.create({ workspacePath: workspace })
    const id = thread.thread_id ?? thread.id
    const messageId = crypto.randomUUID()
    const filename = label + ".png"
    const text = label + " — storage acceptance " + messageId
    const canvas = document.createElement("canvas")
    canvas.width = 13
    canvas.height = 7
    const ctx = canvas.getContext("2d")
    ctx.fillStyle = color
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"))
    const parsed = await window.api.file.parseBytes({
      threadId: id, workspacePath: workspace, fileName: filename, bytes: await blob.arrayBuffer()
    })
    if (!parsed.attachment?.image) throw new Error(parsed.error ?? "Image import returned no image")
    const imageId = parsed.attachment.image.id
    const preview = await window.api.file.readDraftChatImage({
      threadId: id, workspacePath: workspace, imageId
    })
    return { id, workspace, text, imageId, filename, messageId, preview }
  }, { workspace, label, color })
  assert.match(result.preview, /^data:image\/webp;base64,/)
  const { preview, ...thread } = result
  return { ...thread, attachmentSha256: digest(Buffer.from(preview.split(",")[1], "base64")) }
}

export async function assertThreadOpens(window, thread) {
  const observation = await window.evaluate(async thread => {
    const row = await window.api.threads.get(thread.id)
    const { messages } = await window.api.threads.getMessagesPage(thread.id)
    const message = messages.find(item => item.id === thread.messageId)
    const request = { threadId: thread.id, workspacePath: thread.workspace }
    const statusRequest = {
      ...request, incarnation: "uuid:" + row.metadata.cmb_thread_incarnation,
      messageId: thread.messageId
    }
    if (message?.hasChatImages !== true ||
      await window.api.file.chatImageSubmissionStatus(statusRequest) !== "succeeded") {
      throw new Error("Desktop history did not report a successfully sent image")
    }
    const images = await window.api.file.readMessageChatImages(statusRequest)
    if (images.length !== 1 || images[0].filename !== thread.filename) {
      throw new Error("History returned the wrong sent attachment")
    }
    const preview = images[0].url
    const image = new Image()
    image.src = preview
    await image.decode()
    return { threadId: row.thread_id ?? row.id, text: message?.content, preview,
      width: image.naturalWidth, height: image.naturalHeight }
  }, thread)
  assert.equal(observation.threadId, thread.id)
  assert.equal(observation.text, thread.text)
  assert.deepEqual([observation.width, observation.height], [13, 7])
  assert.match(observation.preview, /^data:image\/webp;base64,/)
  assert.equal(digest(Buffer.from(observation.preview.split(",")[1], "base64")), thread.attachmentSha256)
}

export async function storedImage(root, thread) {
  const imageRoot = join(root, "chat-images")
  const matches = (await readdir(imageRoot, { recursive: true }))
    .filter(path => path.split(/[\\/]/).at(-1) === thread.imageId + ".webp")
  assert.equal(matches.length, 1)
  const path = join(imageRoot, matches[0])
  assert.equal(digest(await readFile(path)), thread.attachmentSha256)
  return path
}

export async function createDocument(window, thread) {
  const content = "验收附件 — " + thread.messageId + "\n归档的第二行。"
  const fileName = thread.messageId + ".txt"
  const document = await window.evaluate(async ({ content, fileName, message }) => {
    const bots = window.api.bots
    const bot = await bots.create({
      name: "附件 " + fileName.slice(0, 8), instructions: "", color: "#168bea",
      modelRef: null, memoryMode: "disabled"
    })
    const [attachment] = await bots.attachFileBytes(bot.id, [{
      fileName, bytes: new TextEncoder().encode(content).buffer
    }], 24000)
    if (!attachment.botInputId || !attachment.content.includes(content))
      throw new Error("The document import did not return its retained text and receipt")
    const requestId = crypto.randomUUID()
    const body = message + "\n📎 " + attachment.filePath
    const task = await bots.send({
      botId: bot.id, requestId, message: body, inputFileIds: [attachment.botInputId]
    })
    return { botId: bot.id, threadId: bot.threadId, requestId, taskId: task.id,
      inputId: attachment.botInputId, filePath: attachment.filePath }
  }, { content, fileName, message: thread.text })
  assert.match(document.filePath, /^shared\/[^/]+\/[^/]+$/)
  return { ...document, message: thread.text + "\n📎 " + document.filePath,
    fileName, sha256: digest(Buffer.from(content)),
    directory: join("bots", "workspaces", document.botId) }
}

export async function assertDocumentOpens(window, thread, root) {
  const doc = thread.document
  const result = await window.evaluate(async doc => {
    const api = window.api.bots
    const snapshot = await api.snapshot()
    const task = snapshot.tasks.find(t => t.id === doc.taskId)
    if (task?.origin.kind !== "user" || task.threadId !== doc.threadId ||
      task.botId !== doc.botId || task.requestId !== doc.requestId ||
      task.origin.inputFileIds?.length !== 1 || task.origin.inputFileIds[0] !== doc.inputId)
      throw new Error("The document is missing from the original Bot conversation")
    const preview = await api.filePreview.readFilePreview({
      source: { threadId: task.threadId, filePath: doc.filePath, workspacePathKind: "relative" },
      lane: "storage-document-preview", requestToken: crypto.randomUUID()
    })
    if (!preview.success || preview.hasMore) throw new Error(preview.error || "Incomplete document preview")
    return { message: task.message, text: preview.content, root: preview.canonicalWorkspaceRoot,
      path: preview.canonicalWorkspacePath }
  }, doc)
  assert.equal(result.message, doc.message)
  assert.equal(normalize(result.root), join(root, doc.directory))
  assert.equal(normalize(result.path), normalize(doc.filePath))
  assert.equal(digest(Buffer.from(result.text, "utf8")), doc.sha256)
}
