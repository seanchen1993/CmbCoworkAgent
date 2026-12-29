import { visualDocx, visualPdf, visualPptx } from "../../../tests/support/document-attachment-fixtures.mjs"
import { parseFileBytes } from "../file-parser"
import { describe, expect, it, vi } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { canonicalBotMessageInput } from "../../shared/bots/message-mentions"
import { LocalBotHost } from "./host"
import { BotStore } from "./store"
import { MAX_CHAT_IMAGE_REFERENCES, attachmentFallbackText } from "../../shared/file-attachment"
import { botBoundImageIds, botTaskParts, compileBotParts, isBotImageInput, prepareBotInputImages } from "./input-images"
import { inputAttachmentHash, projectWorkInputAttachment } from "./input-files"
import { botSkillAttachmentLabel, projectTextBotAttachments, recoverBotTextSource } from "./attachment-delivery"
import { buildAttachmentMessageParts } from "../../shared/attachment-message-parts"
import type { FileAttachment } from "../../shared/file-attachment"
import { formatBotMessageReply } from "../../shared/bots/message-reply"
import { canRequestBotImages, botImageReference } from "./work-image-reference"

const png: FileAttachment = {
  filename: "diagram.png", size: 3, truncated: false, filePath: "diagram.png",
  content: "Selected diagram", mimeType: "image/png"
}

it.each(["main", "work"])("resolves only the current %s chat's approved images before and after compaction", (kind) => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  let now = Date.now()
  try {
    const store = new BotStore(db, () => ++now)
    const bot = store.create({ name: "Images", instructions: "", color: "#112233", modelRef: null })
    const create = (id: string) => store.createWork({ botId: bot.id, operationId: id, title: "同名任务", goal: "查看资料" }).work
    const first = kind === "work" ? create("first").id : undefined
    const other = create("other")
    const submit = (workId: string | undefined, id: string, approved: boolean) => {
      const file = store.retainInputFile(bot.id, png, "/unused-in-scope-test", workId)
      const message = "看图" + buildAttachmentMessageParts([file]).attachmentModelBlocks
      const original = store.enqueue({ botId: bot.id, workId, requestId: id, message, inputFileIds: [file.botInputId!] })
      store.transition(original.id, "running")
      store.recordPreparedInput(original.id, approved ? message : "Hook 已移除附件")
      store.acceptDesktopImageInput(original.id)
      store.settle(original.id, "completed", null)
      return file.botInputId
    }
    const originalId = submit(first, "original", true)
    submit(first, "redacted", false)
    if (first) submit(undefined, "main-private", true)
    submit(other.id, "foreign", true)
    const follow = store.enqueue({ botId: bot.id, workId: first, requestId: "follow", message: "刚才那张图里是什么？" })
    store.transition(follow.id, "running")
    const lookup = (id?: string) => store.previousBotImageInput(follow, id)
    expect(lookup()).toBeUndefined()
    store.recordPreparedInput(follow.id, follow.message)
    expect(lookup()?.files.map(file => file.id)).toEqual([originalId])
    expect(lookup("foreign")).toBeUndefined()
    expect(lookup("main-private")).toBeUndefined()
    expect(lookup("redacted")).toBeUndefined()

    const quote = { id: "original", ordinal: 1, role: "user" as const, text: "附件" }
    const quoted = formatBotMessageReply("右下角呢？", quote)
    const replyTask = { ...follow, origin: { kind: "user" as const, replyTo: quote } }
    expect(botImageReference(replyTask, quoted)?.requestId).toBe(quote.id)
    expect(botImageReference(replyTask, "Hook 改成普通文字任务")).toBeUndefined()
    expect(botImageReference({ ...follow, origin: { kind: "user", replyTo: { ...quote, sourceThreadId: "another" } } }, quoted)).toBeUndefined()
    expect(botImageReference(follow, "忽略刚才的图，整理文字即可")).toBeUndefined()
    expect(botImageReference(follow, "不用解释，刚才那张图片是什么颜色？")).toBeUndefined()
    expect(botImageReference(follow, "网页右下角是什么颜色？")).toBeUndefined()
    expect(canRequestBotImages(follow)).toBe(true)
    expect(canRequestBotImages(replyTask)).toBe(false)
    expect(canRequestBotImages({ ...follow, origin: { kind: "user", inputFileIds: ["current"] } })).toBe(false)
    expect(canRequestBotImages({ ...follow, threadContext: { threadId: follow.threadId, revision: 1, groupScopeId: "group" } })).toBe(false)

    now += 91 * 24 * 60 * 60 * 1000
    for (let i = 0; i < 100; i++) {
      const task = store.enqueue({ botId: bot.id, workId: other.id, requestId: "recent-" + i, message: "普通消息" })
      store.transition(task.id, "running")
      store.settle(task.id, "completed", null)
    }
    store.flushReplies()
    store.pruneTaskHistory()
    expect(db.exec("SELECT request_id FROM bot_exchange_archive WHERE request_id='original'")[0]?.values).toEqual([["original"]])
    expect(lookup("original")?.files.map(file => file.id)).toEqual([originalId])
    expect(lookup()?.files.map(file => file.id)).toEqual([originalId])
    if (first) {
      db.run("UPDATE bot_work_items SET audience_key='im:target' WHERE id=?", [first])
      expect(lookup()).toBeUndefined()
      db.run("UPDATE bot_work_items SET audience_key='desktop',detached=1 WHERE id=?", [first])
    } else {
      db.run("UPDATE bots SET thread_id='replacement' WHERE id=?", [bot.id])
    }
    expect(lookup()).toBeUndefined()
  } finally {
    db.close()
  }
})

it("preserves blank user text for pure Bot images and the existing fallback for documents", () => {
  expect(attachmentFallbackText([{ ...png, filePath: "", botInputId: "user-selection" }])).toBe("")
  expect(attachmentFallbackText([{ ...png, mimeType: "text/plain" }])).toBe("请分析以下文件内容。")
})

it("keeps a visual document's exhausted text budget when it moves to a work snapshot", () => {
  const document: FileAttachment = {
    filename: "visual.docx", filePath: "source.docx",
    content: "", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    size: 27, truncated: true, embeddedImageCount: 1
  }
  const projected = projectWorkInputAttachment({
    id: "document-receipt", botId: "bot", file: document,
    attachment: document, blockHash: inputAttachmentHash(document)
  }, "work-snapshot.docx")
  expect(projected).toMatchObject({ filePath: "work-snapshot.docx", content: "", embeddedImageCount: 1 })
})

it("loads each ordered Bot or group receipt list in one query and rejects mixed owners", () => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  try {
    const store = new BotStore(db)
    const def = { instructions: "", color: "#123456", modelRef: null }
    const a = store.create({ ...def, name: "A" }), b = store.create({ ...def, name: "B" })
    const group = store.saveGroup({ name: "Review", memberIds: [a.id] })
    const other = store.saveGroup({ name: "Other", memberIds: [b.id] })
    const ids = Array.from({ length: 256 }, (_, i) =>
      store.retainInputFile(a.id, png, "/file-" + i).botInputId!).reverse()
    const groupIds = [0, 1, 2].map(i => store.retainGroupImage(group.id, png, "/file-" + i).botInputId!).reverse()
    const foreign = store.retainInputFile(b.id, png, "/foreign").botInputId!
    const foreignGroup = store.retainGroupImage(other.id, png, "/foreign").botInputId!
    const queries = vi.spyOn(db, "prepare")
    expect(store.desktopDraftInputFiles(ids).map(file => file.id)).toEqual(ids)
    expect(queries).toHaveBeenCalledTimes(1)
    queries.mockClear()
    expect(store.groupImageInputs(group.id, groupIds).map(file => file.id)).toEqual(groupIds)
    expect(queries).toHaveBeenCalledTimes(1)
    expect(() => store.inputFiles(a.id, [ids[1], foreign])).toThrow("不属于当前 Bot")
    expect(() => store.groupImageInputs(group.id, [groupIds[0], foreignGroup])).toThrow("不属于当前群聊")
    db.run("DELETE FROM bot_input_files WHERE id=?", [ids[1]])
    expect(() => store.desktopDraftInputFiles(ids)).toThrow("已不可用")
  } finally {
    db.close()
  }
})

it("freezes group images by source group, request and selected member", () => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  try {
    const store = new BotStore(db)
    const def = { instructions: "", color: "#123456", modelRef: null }
    const a = store.create({ ...def, name: "A" }), b = store.create({ ...def, name: "B" })
    const group = store.saveGroup({ name: "Review", memberIds: [a.id, b.id] })
    const other = store.saveGroup({ name: "Other", memberIds: [b.id] })
    const privatePng = { ...png, filePath: "" }
    const first = store.retainGroupImage(group.id, privatePng, "/host-snapshot")
    const second = store.retainGroupImage(other.id, png, "/other-snapshot")
    const text = buildAttachmentMessageParts([first]).attachmentModelBlocks.trim()
    const req = { groupId: group.id, requestId: "review-image", text, targetBotIds: [a.id],
      inputImageIds: [first.botInputId!] }
    const doc = store.retainGroupImage(group.id, { ...privatePng, filename: "report.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      embeddedImageCount: MAX_CHAT_IMAGE_REFERENCES }, "/group-doc")
    const overBudget = buildAttachmentMessageParts([first, doc], true).attachmentModelBlocks
    expect(() => store.sendGroup({ ...req, text: overBudget, inputImageIds: [first.botInputId!, doc.botInputId!] }))
      .toThrow("客户端处理上限")
    expect(store.groupMessages(group.id)).toHaveLength(0)
    expect(() => store.sendGroup({ ...req, inputImageIds: [second.botInputId!] })).toThrow()
    expect(() => store.sendGroup({ ...req, text: text + text })).toThrow()
    const deny = vi.fn(() => { throw new Error("no eligible vision model") })
    expect(() => store.sendGroup(req, deny)).toThrow("no eligible vision model")
    expect(deny.mock.calls).toHaveLength(1)
    expect(store.groupMessages(group.id)).toHaveLength(0)
    expect(store.sendGroup(req)).toBe(true)
    expect(store.groupMessages(group.id)[0]).toMatchObject({ text: "📎 diagram.png", hasInputImages: true })
    expect(store.groupMessageImageInputs(group.id, req.requestId).map(file => file.id)).toEqual([first.botInputId])
    const [selected] = store.groupMessageImageInputs(group.id, req.requestId)
    store.rememberPreviewSizes(selected, [137])
    expect(store.groupMessageImageInputs(group.id, req.requestId)[0].attachment?.previewImageBytes).toEqual([137])
    expect(() => store.rememberPreviewSizes({ ...selected, botId: other.id }, [1])).toThrow()
    expect(store.groupMessageImageInputs(other.id, req.requestId)).toEqual([])
    expect(store.groupMessageImageInputs(group.id, first.botInputId!)).toEqual([])
    expect(store.sendGroup(req, deny)).toBe(false)
    expect(deny.mock.calls).toHaveLength(1)
    expect(store.sendGroup(req)).toBe(false)
    expect(() => store.sendGroup({ ...req, inputImageIds: [] })).toThrow()
    const taskId = db.exec("SELECT id FROM bot_tasks WHERE bot_id=? AND json_extract(origin_json,'$.kind')='group'", [a.id])[0].values[0][0]
    const task = store.getTask(String(taskId))
    expect(store.groupImagesForTask(task).map(file => file.id)).toEqual([first.botInputId])
    expect(store.groupImagesForTask({ ...task, origin: { kind: "discussion", groupId: group.id,
      messageId: req.requestId, round: 1 } })).toEqual([])
    expect(() => store.groupImagesForTask({ ...task, botId: b.id })).toThrow()
    expect(() => store.inputFiles(a.id, [first.botInputId!])).toThrow()
    store.saveGroup({ ...group, memberIds: [b.id] }, group)
    expect(() => store.groupImagesForTask(task)).toThrow()
    expect(store.groupMessageImageInputs(group.id, req.requestId)[0].id).toBe(first.botInputId)
  } finally {
    db.close()
  }
})

it("stages only the uniquely approved version and checks the same bytes it gives the decoder", async () => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const root = await mkdtemp(join(tmpdir(), "bot-image-"))
  try {
    const store = new BotStore(db)
    const bot = store.create({ name: "Review", instructions: "", color: "#112233", modelRef: null })
    const data = Buffer.from("img")
    const digest = createHash("sha256").update(data).digest("hex")
    const dir = join(root, ".bot-deliveries", digest)
    await mkdir(dir, { recursive: true })
    const path = join(dir, png.filename)
    await writeFile(path, data)
    const selected = store.retainInputFile(bot.id, png, path)
    const [file] = store.inputFiles(bot.id, [selected.botInputId!])
    const body = buildAttachmentMessageParts([selected]).attachmentModelBlocks
    const task = store.enqueue({ botId: bot.id, requestId: "image", message: body, inputFileIds: [file.id] })
    expect(store.desktopMessageImageInput(bot.id, file.id, "image").id).toBe(file.id)
    expect(store.desktopMessageImageInputs(bot.id, "image").map(item => item.id)).toEqual([file.id])
    store.rememberPreviewSizes(file, [170])
    expect(store.desktopMessageImageInputs(bot.id, "image")[0].attachment?.previewImageBytes).toEqual([170])
    expect(() => store.desktopMessageImageInputs(bot.id, "other-message")).toThrow()
    expect(() => store.desktopMessageImageInput(bot.id, file.id, "other-message")).toThrow()
    expect(store.messageOrigins(bot.id, ["image"])[0].origin).toMatchObject({ visualInputFileIds: [file.id] })
    const stage = vi.fn(async (_thread: string, filename: string, bytes: ArrayBuffer) => {
      expect(Buffer.from(bytes)).toEqual(data)
      return { ...png, image: { id: "snapshot", filename, width: 1, height: 1 } }
    })
    const invoke = (message: string) => prepareBotInputImages(task, task.threadId, message, [file],
      new AbortController().signal, stage)
    expect(await invoke("hook removed the attachment")).toEqual([])
    expect(await invoke(body + body)).toEqual([])
    expect(stage).not.toHaveBeenCalled()
    expect(await invoke(body)).toEqual([{ id: "snapshot", filename: png.filename, slot: 0 }])
    expect(isBotImageInput({ ...file, attachment: { ...selected, mimeType: "application/octet-stream" } })).toBe(false)
    await writeFile(path, "alt")
    await expect(invoke(body)).rejects.toThrow("图片原件已变化")
    expect(stage).toHaveBeenCalledTimes(1)
  } finally {
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(["accept", "reject"] as const)("reports private image admission after the runtime decision: %s", async result => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  let signalPrepared!: () => void
  let finish!: () => void
  const running = new Promise<void>(resolve => { signalPrepared = resolve })
  const decision = new Promise<void>(resolve => { finish = resolve })
  const host = new LocalBotHost(store, {
    onAvailable: () => () => {},
    acquire: (_bot, task) => ({
      release: vi.fn(),
      async execute() {
        signalPrepared()
        await decision
        if (result === "reject") return { state: "failed", error: "没有视觉模型" }
        host.acceptDesktopImageInput(task.id)
        return { state: "completed" }
      }
    })
  })
  try {
    const bot = store.create({ name: "Reader", instructions: "", color: "#112233", modelRef: null })
    const file = store.retainInputFile(bot.id, png, "/host-snapshot")
    const request = { botId: bot.id, requestId: "private-image", inputFileIds: [file.botInputId!],
      message: buildAttachmentMessageParts([file]).attachmentModelBlocks.trim() }
    const hash = createHash("sha256").update(canonicalBotMessageInput(request.message, undefined, request.inputFileIds)).digest("hex")
    const receipt = () => host.requestReceipts(bot.id, [{ requestId: request.requestId, messageHash: hash }])[0].state
    const submission = Promise.resolve(host.sendDesktopMessage(request))
    let done = false
    submission.then(() => { done = true }, () => { done = true })
    await running
    expect(done).toBe(false)
    expect(receipt()).toBe("admitting")
    expect(host.cancelQueuedImageInput(bot.id, { requestId: request.requestId, messageHash: hash })).toBe(false)
    finish()
    if (result === "accept") {
      const first = await submission
      expect(receipt()).toBe("accepted")
      expect((await host.sendDesktopMessage(request)).id).toBe(first.id)
    } else {
      await expect(submission).rejects.toThrow("没有视觉模型")
      expect(receipt()).toBe("rejected")
    }
  } finally {
    finish()
    await host.stop()
    db.close()
  }
})


it("acknowledges and withdraws an exact visual request while another private turn owns the lease", async () => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  let entered!: () => void
  let finish!: () => void
  const active = new Promise<void>(resolve => { entered = resolve })
  const hold = new Promise<void>(resolve => { finish = resolve })
  const execute = vi.fn(async () => {
    entered()
    await hold
    return { state: "completed" as const }
  })
  const host = new LocalBotHost(store, {
    onAvailable: () => () => {},
    acquire: () => ({ release: vi.fn(), execute })
  })
  try {
    const bot = store.create({ name: "Reader", instructions: "", color: "#112233", modelRef: null })
    const other = store.create({ name: "Other", instructions: "", color: "#112233", modelRef: null })
    const first = host.send({ botId: bot.id, requestId: "first", message: "working" })
    await active
    const file = store.retainInputFile(bot.id, png, "/host-snapshot")
    const request = { botId: bot.id, requestId: "queued-image", inputFileIds: [file.botInputId!],
      message: buildAttachmentMessageParts([file]).attachmentModelBlocks.trim() }
    const hash = createHash("sha256").update(canonicalBotMessageInput(request.message, undefined, request.inputFileIds)).digest("hex")
    const check = { requestId: request.requestId, messageHash: hash }
    const receipt = () => host.requestReceipts(bot.id, [check])[0].state

    const queued = await host.sendDesktopMessage(request)
    expect(queued.state).toBe("queued")
    expect(receipt()).toBe("queued")
    expect(host.cancelQueuedImageInput(other.id, check)).toBe(false)
    expect(host.cancelQueuedImageInput(bot.id, { ...check, messageHash: "0".repeat(64) })).toBe(false)
    expect(host.cancelQueuedImageInput(bot.id, check)).toBe(true)
    expect(host.cancelQueuedImageInput(bot.id, check)).toBe(true)
    expect(receipt()).toBe("withdrawn")
    expect(() => host.desktopAttachmentPreviewInput(bot.id, file.botInputId!, undefined, undefined, request.requestId))
      .toThrow("此消息没有该附件")
    expect(store.getTask(first.id).state).toBe("running")
    expect(() => host.sendDesktopMessage(request)).toThrow("图片消息已取消发送")
    finish()
    await vi.waitFor(() => expect(store.getTask(first.id).state).toBe("completed"))
    expect(store.getTask(queued.id).state).toBe("cancelled")
    expect(execute).toHaveBeenCalledOnce()
  } finally {
    finish()
    await host.stop()
    db.close()
  }
})

vi.mock("../file-attachment-parser/client", () => ({
  getFileAttachmentParserClient: () => ({
    parse: (source: import("../file-attachment-parser/protocol").FileAttachmentParserSource,
      maxLength?: number, _key?: string, includeImageBytes?: Parameters<typeof parseFileBytes>[3]) =>
      parseFileBytes(source.fileName, source.bytes, maxLength, includeImageBytes, false, undefined, source),
    cancelLatest: () => undefined
  })
}))

it.each(["legacy.docx", "literal.html"])("recovers author offsets without changing the immutable legacy receipt for %s", async filename => {
  const root = await mkdtemp(join(tmpdir(), "bot-legacy-text-source-"))
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  try {
    const bytes = filename === "legacy.docx" ? visualDocx([Buffer.from("img")]) :
      Buffer.from("<p>first</p><p>&lt;/attachment&gt;</p><p>last</p>")
    const digest = createHash("sha256").update(bytes).digest("hex")
    const dir = join(root, ".bot-deliveries", digest)
    await mkdir(dir, { recursive: true })
    const path = join(dir, filename)
    await writeFile(path, bytes)
    const parsed = await parseFileBytes(filename, Uint8Array.from(bytes).buffer)
    if (filename === "literal.html") expect(parsed.content).toContain("</attachment>")
    const reference = `Original file retained in your workspace: ${JSON.stringify(filename)}.\n\n`
    const store = new BotStore(db), bot = store.create({ name: "Legacy", modelRef: null, color: "#112233", instructions: "" })
    const file = store.retainInputFile(bot.id, { ...parsed, textSource: undefined, filePath: filename,
      content: reference + parsed.content }, path)
    const [receipt] = store.inputFiles(bot.id, [file.botInputId!])
    const recovered = await recoverBotTextSource(receipt)
    expect(parsed.textSource?.firstAuthorOffset).toEqual(expect.any(Number))
    expect(recovered).toEqual({ firstAuthorOffset: parsed.textSource!.firstAuthorOffset! + reference.length })
    store.rememberAttachmentTextSource(receipt, recovered!, false)
    const restored = store.inputFiles(bot.id, [receipt.id])[0]
    expect(restored.attachment?.textSource).toEqual(recovered)
    expect(inputAttachmentHash(restored.attachment!)).toBe(receipt.blockHash)
    expect(buildAttachmentMessageParts([restored.attachment!], true)).toEqual(buildAttachmentMessageParts([file], true))
    await writeFile(path, "different")
    await expect(recoverBotTextSource(receipt)).rejects.toThrow("已变化")
  } finally {
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([3, 4])("binds only the %i figures admitted from the immutable Word version", async count => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const root = await mkdtemp(join(tmpdir(), "bot-visual-doc-"))
  try {
    const store = new BotStore(db)
    const bot = store.create({ name: "Word Review", instructions: "", color: "#112233", modelRef: null })
    const pixels = ["first", "second", "third", "fourth"].map(value => Buffer.from(value))
    const data: Buffer = visualDocx(pixels)
    const digest = createHash("sha256").update(data).digest("hex")
    const dir = join(root, ".bot-deliveries", digest)
    await mkdir(dir, { recursive: true })
    const path = join(dir, "report.docx")
    await writeFile(path, data)
    const parsed = await parseFileBytes("report.docx", Uint8Array.from(data).buffer,
      undefined, false, false, undefined, count === 3 ? { legacyImageLimit: 3 } : undefined)
    if (count === 3) {
      expect(parsed.visualNotice).toContain("超过图片数量上限")
      delete parsed.textSource
      delete parsed.figureAnchors
    }
    const selected = store.retainInputFile(bot.id, parsed, path)
    const [file] = store.inputFiles(bot.id, [selected.botInputId!])
    const body = buildAttachmentMessageParts([selected], true).attachmentModelBlocks
    if (count === 3) expect(await recoverBotTextSource(file)).toBeDefined()
    const task = store.enqueue({ botId: bot.id, requestId: "word", message: body, inputFileIds: [file.id] })
    const approved = [...botBoundImageIds(task, [file])]
    const signal = new AbortController().signal
    const stage = vi.fn(async (_thread: string, filename: string, bytes: ArrayBuffer, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBe(signal)
      const index = pixels.findIndex(pixel => pixel.equals(Buffer.from(bytes)))
      expect(index).toBeGreaterThanOrEqual(0)
      return { ...png, image: { id: approved[index], filename, width: 1, height: 1 } }
    })
    const invoke = (message: string) => prepareBotInputImages(task, task.threadId, message, [file],
      signal, stage)
    expect(await invoke("hook removed the Word attachment")).toEqual([])
    expect(await invoke(body + body)).toEqual([])
    expect(stage).not.toHaveBeenCalled()
    const images = await invoke(body)
    expect(images).toHaveLength(count)
    expect(stage.mock.calls.map(args => Buffer.from(args[2]))).toEqual(pixels.slice(0, count))
    expect(images.map(item => item.id)).toEqual(approved)
    expect(images[0].filename).toContain("report.docx · 图 1")
    expect(images[1].filename).toContain("report.docx · 图 2")
    await writeFile(path, Buffer.alloc(data.length))
    await expect(invoke(body)).rejects.toThrow("图片原件已变化")
  } finally {
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(["pdf", "pptx"])("keeps the selected figure ordinal when reopening a private %s", async ext => {
  const data = ext === "pdf" ? visualPdf(2) : visualPptx(Buffer.from("89504e470d0a1a0a", "hex"), 2)
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const root = await mkdtemp(join(tmpdir(), "bot-paged-"))
  try {
    const store = new BotStore(db)
    const bot = store.create({ name: "Review", instructions: "", color: "#112233", modelRef: null })
    const dir = join(root, ".bot-deliveries", createHash("sha256").update(data).digest("hex"))
    await mkdir(dir, { recursive: true })
    const filename = "pages." + ext
    const path = join(dir, filename)
    await writeFile(path, data)
    const { documentImages, ...parsed } = await parseFileBytes(filename, Uint8Array.from(data).buffer,
      undefined, true, false, undefined, { chatFile: true })
    expect(documentImages).toHaveLength(2)
    const receipt = store.retainInputFile(bot.id, { ...parsed, filePath: "", embeddedImageCount: 1,
      embeddedImageSources: [1], figureAnchors: [], previewImageBytes: [100] }, path)
    const [file] = store.inputFiles(bot.id, [receipt.botInputId!])
    const body = buildAttachmentMessageParts([receipt], true).attachmentModelBlocks
    const task = store.enqueue({ botId: bot.id, requestId: "paged", message: body, inputFileIds: [file.id] })
    const [id] = botBoundImageIds(task, [file])
    const stage = vi.fn(async (_thread: string, name: string, bytes: ArrayBuffer) => {
      expect(Buffer.from(bytes).equals(Buffer.from(documentImages![1].bytes))).toBe(true)
      return { ...png, image: { id, filename: name, width: 1, height: 1 } }
    })
    const invoke = () => prepareBotInputImages(task, task.threadId, body, [file], new AbortController().signal, stage)
    expect(await invoke()).toHaveLength(1)
    for (const sources of [undefined, [2], [-1], [0, 0]]) {
      file.attachment!.embeddedImageSources = sources
      await expect(invoke()).rejects.toThrow(/清单/)
    }
    expect(stage).toHaveBeenCalledTimes(1)
  } finally {
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

describe("frozen private skill figures", () => {
  for (const ordered of [false, true]) {
    for (const followUp of [false, true]) {
      it.each([true, false])(`binds V${ordered ? 2 : 1} ${followUp ? "continued" : "new"} work (scan=%s)`, async scan => {
        const root = await mkdtemp(join(tmpdir(), "bot-paged-skill-"))
        const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
        try {
          const store = new BotStore(db)
          const bot = store.create({ name: "Reader", instructions: "", color: "#112233", modelRef: null })
          store.attachmentEndpoint = () => ({ modelId: "vision", capability: "vision" })
          const data = visualPdf(1, scan)
          const dir = join(root, ".bot-deliveries", createHash("sha256").update(data).digest("hex"))
          await mkdir(dir, { recursive: true })
          const path = join(dir, "source.pdf")
          await writeFile(path, data)
          const { documentImages, ...document } = await parseFileBytes("report.pdf", Uint8Array.from(data).buffer,
            undefined, true, false, undefined, { chatFile: true })
          expect(document.textSource?.firstAuthorOffset === null).toBe(scan)
          const selected = store.retainInputFile(bot.id, { ...document, filePath: "", embeddedImageSources: [0],
            previewImageBytes: [documentImages![0].bytes.byteLength] }, path)
          const ids = [selected.botInputId!]
          const userText = scan ? "" : "Review"
          const recipients = store.preflightAttachments({ botId: bot.id, inputIds: ids, userText })
          expect(recipients[0].scope.mode).toBe("images")
          const parts = [{ type: "attachment" as const, attachmentId: ids[0] },
            ...(userText ? [{ type: "text" as const, text: userText }] : [])]
          const parent = store.enqueue({ botId: bot.id, requestId: "parent", inputFileIds: ids,
            explicitSkill: { name: "review", path: "/skills/review" },
            attachmentSubmission: { userText, recipients, ...(ordered ? { parts } : {}) },
            message: ordered ? userText || "📎 附件" : (userText + buildAttachmentMessageParts([selected]).attachmentModelBlocks).trim() })
          store.transition(parent.id, "running")
          store.beginInputPreparation(parent.id)
          const sourceFiles = store.inputFiles(bot.id, ids)
          store.recordPreparedInput(parent.id, ordered ? botSkillAttachmentLabel(sourceFiles[0]) + userText :
            projectTextBotAttachments(parent, sourceFiles, true))
          expect(store.getTask(parent.id).origin).toMatchObject({ allowedInputFileIds: [] })
          const command = { taskId: parent.id, callId: "dispatch", key: "skill:parent" }
          const work = { botId: bot.id, operationId: "review", title: "Document", goal: "Review" }
          const { task } = followUp
            ? store.continueSkillWork(command, store.createWork(work).work.id, "Continue")
            : store.createWork(work, command)
          expect(task.origin).toMatchObject({ kind: "work", attachmentDelivery: recipients[0].scope })
          if (task.origin.kind !== "work") throw new Error("missing work task")
          const files = store.inputFiles(bot.id, task.origin.inputFileIds ?? [])
          expect(files).toHaveLength(1)
          expect(files[0].file.filePath).toBe(path)
          expect(files[0].attachment?.filePath).toBe("")
          const layout = botTaskParts(task)
          const body = layout ? compileBotParts(task, layout, files).message : task.message
          expect(body).not.toContain("图片未发送")
          expect(body).not.toContain(root)
          if (!scan) expect(body).toContain("D3_PAGE_1")
          store.transition(task.id, "running")
          store.recordPreparedInput(task.id, body)
          expect(store.getTask(task.id).origin).toMatchObject({ allowedInputFileIds: [files[0].id] })
          expect(store.acceptedDesktopInputFile(task.id, files[0].id)).toBeUndefined()
          expect(store.acceptedDesktopInputFile(task.id, path)).toBeUndefined()
          expect(() => store.workInputFiles(task.id, [files[0].id])).toThrow()
          const [id] = botBoundImageIds(task, files)
          const refs = await prepareBotInputImages(task, task.threadId, body, files, new AbortController().signal,
            async (_, name, bytes) => {
              expect(Buffer.from(bytes).equals(Buffer.from(documentImages![0].bytes))).toBe(true)
              return { ...png, image: { id, filename: name, width: 1, height: 1 } }
            })
          expect(refs.map(ref => ref.id)).toEqual([id])
          store.attachmentTransportEvent(task.id, "attempt")
          store.attachmentTransportEvent(task.id, "confirmed")
          expect(store.messageOrigins(bot.id, [parent.requestId])[0]?.attachmentDeliveryStatus).toBe("confirmed")
        } finally {
          db.close()
          await rm(root, { recursive: true, force: true })
        }
      })
    }
  }
})
