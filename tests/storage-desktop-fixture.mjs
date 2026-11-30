import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"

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
    await window.api.threads.appendMessages(id, [{
      id: messageId, role: "user", content: text, created_at: new Date()
    }])
    return { id, workspace, text, imageId, filename, messageId, preview }
  }, { workspace, label, color })
  assert.match(result.preview, /^data:image\/webp;base64,/)
  const { preview, ...thread } = result
  return { ...thread, attachmentSha256: digest(Buffer.from(preview.split(",")[1], "base64")) }
}

// Supply a previously sent message fixture without a provider account. Its thread, transcript,
// image import and WebP bytes were created via the normal desktop APIs. Only its existing
// sent-message receipt is seeded, while the business process is closed.
export function seedHistoricalReceipt(source, thread) {
  const db = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
  try {
    const images = [{ id: thread.imageId, filename: thread.filename, slot: 0 }]
    const { workspace_key } = db.prepare("SELECT workspace_key FROM chat_image_input_owners WHERE thread_id=? AND asset_id=?")
      .get(thread.id, thread.imageId)
    const metadata = db.prepare("SELECT metadata FROM threads WHERE thread_id=?").get(thread.id).metadata
    const scope = { workspace: workspace_key, incarnation: "uuid:" + JSON.parse(metadata).cmb_thread_incarnation }
    const fingerprint = [thread.text, [[thread.imageId, 0, thread.filename]], null, null,
      false, false, scope.workspace, scope.incarnation]
    const receipt = { images, phase: "completed", submissionId: thread.messageId, scope }
    db.prepare("INSERT INTO chat_image_messages(thread_id,message_id,request_digest,images_json) VALUES(?,?,?,?)")
      .run(thread.id, thread.messageId, "v3:" + digest(JSON.stringify(fingerprint)), JSON.stringify(receipt))
    db.prepare("DELETE FROM chat_image_input_owners WHERE thread_id=? AND asset_id=?")
      .run(thread.id, thread.imageId)
  } finally {
    db.close()
  }
}

export async function assertThreadOpens(window, thread, sent = false) {
  const observation = await window.evaluate(async ({ thread, sent }) => {
    const row = await window.api.threads.get(thread.id)
    const messages = await window.api.threads.getMessages(thread.id)
    const message = messages.find(item => item.id === thread.messageId)
    const request = { threadId: thread.id, workspacePath: thread.workspace }
    let preview
    if (sent) {
      const images = await window.api.file.readMessageChatImages({
        ...request, incarnation: "uuid:" + row.metadata.cmb_thread_incarnation,
        messageId: thread.messageId
      })
      if (images.length !== 1 || images[0].filename !== thread.filename) {
        throw new Error("History returned the wrong sent attachment")
      }
      preview = images[0].url
    } else {
      preview = await window.api.file.readDraftChatImage({ ...request, imageId: thread.imageId })
    }
    const image = new Image()
    image.src = preview
    await image.decode()
    return { threadId: row.thread_id ?? row.id, text: message?.content, preview,
      width: image.naturalWidth, height: image.naturalHeight }
  }, { thread, sent })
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

export async function createDocument(window, thread, root) {
  const result = await window.evaluate(async ({ thread, root }) => {
    const content = "验收附件 — " + thread.messageId
    const fileName = thread.messageId + ".txt"
    const created = await window.api.requirements.create({
      systemId: "storage-acceptance", title: thread.filename, workDir: root,
      source: { type: "text", fileName: "", initialDescription: thread.text,
        attachments: [{ fileName, bytes: new TextEncoder().encode(content).buffer }] }
    })
    if (!created.success) throw new Error(created.error)
    const { reqId, requirementPath } = created.requirement
    const bound = await window.api.requirements.attachThread({ reqId, threadId: thread.id })
    if (!bound.success) throw new Error(bound.error)
    return { reqId, requirementPath, fileName, content }
  }, { thread, root })
  const directory = relative(root, result.requirementPath)
  assert.ok(directory.startsWith("requirements" + sep) && !isAbsolute(directory))
  return { reqId: result.reqId, fileName: result.fileName, content: result.content,
    directory, sha256: digest(Buffer.from(result.content)) }
}

export async function assertDocumentOpens(window, thread, root, choiceFile) {
  const doc = thread.document
  const item = await window.evaluate(async id => {
    return (await window.api.requirements.list()).find(item => item.reqId === id)
  }, doc.reqId)
  assert.equal(item.requirementPath, join(root, doc.directory))
  assert.ok(item.threadIds.includes(thread.id))
  assert.deepEqual(item.source.attachmentNames, [doc.fileName])
  const path = join(item.requirementPath, "source", doc.fileName)
  assert.equal(digest(await readFile(path)), doc.sha256)
  await writeFile(choiceFile, path)
  const parsed = await window.evaluate(async () => {
    const selected = await window.api.file.select()
    if (selected.files.length !== 1) throw new Error("Document picker returned no grant")
    return window.api.file.parseSelected(selected.files[0])
  })
  assert.ok(parsed.success, parsed.error)
  assert.equal(parsed.attachment.content, doc.content)
}
