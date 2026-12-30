import { registerTestOriginal } from "../../../tests/support/preview-origin"
import { mixedWordDrawings, visualDocx, visualPdf, visualPptx } from "../../../tests/support/document-attachment-fixtures.mjs"
import { parseFileBytes } from "../file-parser"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as appDatabase from "../db"
import { initializeFileJobReceipts } from "../db/file-job-receipts"
import { DatabaseSync } from "node:sqlite"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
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
import sharp from "sharp"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { buildSync } from "esbuild"
import { fileURLToPath } from "node:url"
import { previewBotDocument, previewBotFigures } from "./image-import"
import { botSkillAttachmentLabel, projectTextBotAttachments, recoverBotTextSource } from "./attachment-delivery"
import { buildAttachmentMessageParts } from "../../shared/attachment-message-parts"
import type { FileAttachment } from "../../shared/file-attachment"
import { formatBotMessageReply } from "../../shared/bots/message-reply"
import { canRequestBotImages, botImageReference } from "./work-image-reference"

const png: FileAttachment = {
  filename: "diagram.png", size: 3, truncated: false, filePath: "diagram.png",
  content: "Selected diagram", mimeType: "image/png"
}

let originDb: NativeSqliteAdapter
beforeEach(() => {
  originDb = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  initializeFileJobReceipts(originDb)
  vi.spyOn(appDatabase, "getDb").mockReturnValue(originDb)
})
afterEach(() => {
  vi.mocked(appDatabase.getDb).mockRestore()
  originDb.close()
})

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

vi.mock("../chat-image-worker?nodeWorker", () => ({
  default(options: WorkerOptions) {
    const code = buildSync({
      entryPoints: [fileURLToPath(new URL("../chat-image-worker.ts", import.meta.url))],
      platform: "node", bundle: true, packages: "external", write: false
    }).outputFiles[0].text
    return new Worker(code, { ...options, eval: true })
  }
}))

vi.mock("../workspace-file-preview/client", () => ({
  getWorkspaceFilePreviewClient: () => ({
    readOfficeBytes: async (name: string, bytes: ArrayBuffer) =>
      (await import("../workspace-file-preview/office-preview")).parseOfficeFilePreview(Buffer.from(bytes), name, () => {})
  })
}))

vi.mock("../file-attachment-parser/client", () => ({
  getFileAttachmentParserClient: () => ({
    parse: async (source: import("../file-attachment-parser/protocol").FileAttachmentParserSource,
      maxLength?: number, _key?: string, includeImageBytes?: Parameters<typeof parseFileBytes>[3],
      _signal?: AbortSignal, onPreview?: Parameters<typeof parseFileBytes>[7]) => {
      let preview: import("../file-attachment-parser/protocol").DraftPreviewText | undefined
      const parsed = await parseFileBytes(source.fileName, source.bytes, maxLength, includeImageBytes,
        false, undefined, source, onPreview && (value => { preview = value }))
      onPreview?.(preview ?? parsed)
      return parsed
    },
    cancelLatest: () => undefined
  })
}))

it("replays the signed workbook policy for sent, group and transitional Bot receipts", async () => {
  const XLSX = await import("xlsx")
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([
    ["head", "private-column", "amount"], ["private-row"], ["merged-secret", 1, "tail"]
  ])
  sheet["!rows"] = [{}, { hidden: true }]
  sheet["!cols"] = [{}, { hidden: true }]
  sheet["!merges"] = [XLSX.utils.decode_range("A3:B3")]
  XLSX.utils.book_append_sheet(book, sheet, "Visible")
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["private-sheet"]]), "Hidden")
  XLSX.utils.book_set_sheet_visibility(book, 1, 1)
  const bytes: Buffer = XLSX.write(book, { type: "buffer", bookType: "xlsx" })
  const filename = "report.xlsx"
  const query = { position: 0, filename }
  const root = await mkdtemp(join(tmpdir(), "bot-sheet-replay-"))
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  try {
    const store = new BotStore(db)
    const bot = store.create({ name: "Reader", instructions: "", color: "#112233", modelRef: null })
    store.attachmentEndpoint = () => ({ modelId: "text", capability: "text" })
    const dir = join(root, ".bot-deliveries", createHash("sha256").update(bytes).digest("hex"))
    await mkdir(dir, { recursive: true })
    const path = join(dir, filename)
    await writeFile(path, bytes)
    const parse = (localExcerpt?: true) => parseFileBytes(filename, Uint8Array.from(bytes).buffer,
      undefined, false, false, undefined, { chatFile: true, fairText: true, localExcerpt })
    const parsed = await parse(true)
    const attachment = { ...parsed, filePath: "", fairText: true, selectionEntry: "bot-private" } as const
    const current = store.retainInputFile(bot.id, { ...attachment, botDocumentVersion: 1 }, path)
    const inputId = current.botInputId!, inputIds = [inputId], userText = "read"
    const selections = [{ inputId, selection: {
      entry: "bot-private" as const, text: "auto" as const, figures: []
    } }]
    const parts = [{ type: "attachment" as const, attachmentId: inputId },
      { type: "text" as const, text: userText }]
    const recipients = store.preflightAttachments({ botId: bot.id, inputIds, userText, selections })
    store.enqueue({ botId: bot.id, requestId: "sheet", message: userText, inputFileIds: inputIds,
      attachmentSubmission: { parts, selections, recipients, userText } })
    const history = () => store.desktopMessageImageInputs(bot.id, "sheet", undefined, "document")
    expect(await previewBotDocument(history, query)).toBeNull()
    await registerTestOriginal(root, undefined, current, bytes)
    expect(() => store.assertPreviewDraft(store.inputFiles(bot.id, [inputId]))).toThrow()
    const sent = await previewBotDocument(history, query)
    expect(sent?.file.content).toBe(parsed.content)
    expect(sent?.file.content).toContain("tail")
    expect(sent?.file.content).not.toMatch(/private|merged-secret|Hidden/)
    expect(sent?.preview?.office?.kind).toBe("spreadsheet")
    expect(JSON.stringify(sent?.preview)).toContain("tail")
    expect(JSON.stringify(sent?.preview)).not.toMatch(/private|merged-secret|Hidden/)
    expect(JSON.stringify(sent?.preview)).toMatch(/隐藏.*合并/)
    const [retained] = history()
    expect(retained.attachment?.botDocumentVersion).toBe(1)
    const stripped = { ...retained.attachment!, botDocumentVersion: undefined }
    await expect(previewBotDocument(() => [{ ...retained, attachment: stripped }], query))
      .rejects.toThrow("无法读取")

    const group = store.saveGroup({ name: "Group", memberIds: [bot.id] })
    const transition = store.retainGroupImage(group.id, { ...attachment, selectionEntry: "bot-group" }, path)
    const lookup = () => store.groupImageInputs(group.id, [transition.botInputId!])
    expect(() => store.assertPreviewDraft(lookup(), group.id)).not.toThrow()
    await registerTestOriginal(root, undefined, transition, bytes)
    expect((await previewBotDocument(lookup, query))?.file.content).toBe(parsed.content)
    const legacy = await parse()
    expect(legacy.content).toEqual(parsed.content)
    expect(legacy.content).not.toMatch(/private|merged-secret|Hidden/)
    const older = store.retainInputFile(bot.id, { ...legacy, filePath: "", fairText: true }, path)
    const old = () => store.inputFiles(bot.id, [older.botInputId!])
    await registerTestOriginal(root, undefined, older, bytes)
    expect((await previewBotDocument(old, query))?.file.content).toBe(legacy.content)
  } finally {
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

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

it.each([false, true])("stages just the selected Word figure with gaps=%s and denies the original", async gaps => {
  const ordinal = gaps ? 4 : 2
  const allowed = await sharp({ create: { width: 6, height: 6, channels: 3, background: "blue" } }).png().toBuffer()
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const root = await mkdtemp(join(tmpdir(), "bot-selected-figure-"))
  try {
    const store = new BotStore(db)
    const bot = store.create({ name: "Reader", instructions: "", color: "#112233", modelRef: null })
    store.attachmentEndpoint = (_, __, images) => ({ modelId: "vision", capability: images ? "vision" : "text" })
    const data = gaps
      ? mixedWordDrawings(Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex"), allowed)
      : visualDocx([Buffer.from("private"), allowed, Buffer.from("other")])
    const dir = join(root, ".bot-deliveries", createHash("sha256").update(data).digest("hex"))
    await mkdir(dir, { recursive: true })
    const path = join(dir, "report.docx")
    await writeFile(path, data)
    const { documentImages, ...parsed } = await parseFileBytes("report.docx", Uint8Array.from(data).buffer,
      undefined, true, false, undefined, { chatFile: true })
    const file = store.retainInputFile(bot.id, { ...parsed, filePath: "", fairText: true,
      selectionEntry: "bot-private", embeddedImageSources: documentImages!.map(image => image.sourceIndex),
      previewImageBytes: gaps ? [24, 30] : [7, 7, 5] }, path)
    const inputId = file.botInputId!, inputIds = [inputId], userText = "read"
    const selection = { entry: "bot-private" as const, text: "none" as const, figures: [2] }
    const selections = [{ inputId, selection }]
    const input = { botId: bot.id, inputIds, userText }
    expect(() => store.preflightAttachments(input)).toThrow("选区")
    const automatic = store.preflightAttachments({ ...input,
      selections: [{ inputId, selection: { ...selection, text: "auto", figures: [] } }] })
    expect(automatic[0].scope.mode).toBe("text")
    const recipients = store.preflightAttachments({ ...input, selections })
    expect(recipients[0].fileSummaries?.[0]).toMatchObject({ imageCount: 1, mode: "images" })
    const parts = [{ type: "attachment" as const, attachmentId: inputId },
      { type: "text" as const, text: userText }]
    const request = { botId: bot.id, requestId: "selected", message: userText, inputFileIds: inputIds,
      attachmentSubmission: { parts, selections, recipients, userText } }
    expect(() => store.enqueue({ ...request, attachmentSubmission: { ...request.attachmentSubmission,
      selections: [{ inputId, selection: { ...selection, figures: [1] } }] } })).toThrow("变化")
    const task = store.enqueue(request)
    const files = store.inputFiles(bot.id, inputIds)
    expect(store.desktopMessageImageInputs(bot.id, "selected", undefined, "document")[0])
      .toMatchObject({ selectionLocation: "不含正文 · 图 " + ordinal })
    const selected = store.desktopMessageImageInputs(bot.id, "selected")[0]
    expect(selected.attachment?.embeddedImageSources).toEqual([gaps ? 2 : 1])
    const lookup = () => store.desktopMessageImageInputs(bot.id, "selected")
    const remember = vi.fn()
    const manifest = await previewBotFigures(lookup, { kind: "manifest" }, remember)
    expect(manifest).toHaveLength(1)
    expect(manifest[0].filename).toBe("report.docx · 图片 " + ordinal)
    const [full] = await previewBotFigures(lookup, { kind: "full", ids: [manifest[0].id] }, remember)
    expect(full.filename).toBe(manifest[0].filename)
    expect(full.available).toBe(true)
    const rgb = await sharp(Buffer.from(full.url!.split(",")[1], "base64")).raw().toBuffer()
    expect(rgb[2]).toBeGreaterThan(rgb[0])
    expect(remember).not.toHaveBeenCalled()
    await registerTestOriginal(root, undefined, file, data)
    const snapshot = await previewBotDocument(
      () => store.desktopMessageImageInputs(bot.id, "selected", undefined, "document"),
      { position: 0, filename: "report.docx", parentAttachmentId: inputId }
    )
    expect(snapshot?.file).toMatchObject({ content: "", documentFigureNumbers: [ordinal] })
    const { message, toolReferences, chatImages } = compileBotParts(task, parts, files)
    expect(toolReferences.description).toContain("none")
    expect(chatImages).toHaveLength(1)
    expect(message).not.toContain("【图")
    expect([...botBoundImageIds(task, files)]).toEqual([chatImages[0].id])
    const stage = vi.fn(async (_thread: string, filename: string, bytes: ArrayBuffer) => {
      expect(Buffer.from(bytes)).toEqual(allowed)
      return { ...png, image: { id: chatImages[0].id, filename, width: 1, height: 1 } }
    })
    const result = await prepareBotInputImages(task, task.threadId, message, files,
      new AbortController().signal, stage)
    expect(result[0].filename).toContain("图 " + ordinal)
    expect(stage).toHaveBeenCalledTimes(1)
    store.transition(task.id, "running")
    store.beginInputPreparation(task.id)
    store.recordPreparedInput(task.id, message)
    expect(store.acceptedDesktopInputFile(task.id, inputId)).toBeUndefined()
    expect(() => store.workInputFiles(task.id, inputIds)).toThrow("不能转交原件")
  } finally {
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("opens an automatic Bot Word locally and reopens only blue figure 4 for a narrowed receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-deferred-figures-"))
  const base = vi.spyOn(await import("../app-data-root"), "getCmbCoworkAgentDataRoot").mockReturnValue(root)
  try {
    const { prepareRestrictedInput, readRestrictedImages } = await import("./restricted-input")
    const { managedRoot, readBotAttachmentImages, readVerifiedBotInput, sweepBotImageInputs } = await import("./image-import")
    const { inputFileSnapshot, pinBotInputFile, verifyInputFiles } = await import("./input-files")
    const raster = (background: string) => sharp({ create: {
      width: 6, height: 6, channels: 3, background
    } }).png().toBuffer()
    const blue = await raster("blue")
    const data = mixedWordDrawings(await raster("red"), blue)
    const dir = join(root, ".bot-deliveries", createHash("sha256").update(data).digest("hex"))
    await mkdir(dir, { recursive: true })
    const filename = "memo\u202etxt.docx", path = join(dir, "source.docx")
    await writeFile(path, data)
    const id = "input-11111111-1111-1111-1111-111111111111"
    const draft: FileAttachment = { filename, filePath: "", mimeType: "application/octet-stream",
      content: "", size: data.length, truncated: false, botInputId: id, botDocumentVersion: 2,
      botInlineReader: "owner", fairText: true, selectionEntry: "bot-private", deferredDocument: true }
    const input = (attachment: FileAttachment) => ({
      id, botId: "bot", attachment, blockHash: inputAttachmentHash(attachment),
      file: { filename, filePath: path, size: data.length, mimeType: draft.mimeType }
    })
    const { prepareBotProjection } = await import("./deferred-projection")
    const signal = new AbortController().signal
    const automatic = await prepareBotProjection(input(draft),
      { entry: "bot-private", text: "auto", inline: true, figures: [] }, false, signal, () => {})
    const auto = () => [input(automatic)]
    const query = { position: 0, filename }
    const originalPath = await registerTestOriginal(root, undefined, draft, data)
    expect(await previewBotDocument(() => [input(draft)], query)).toBeNull()
    const direct = await prepareBotProjection(input(draft),
      { entry: "bot-private", text: "auto", figures: [] }, true, signal, () => {})
    expect(direct.onDemand).toBeUndefined()
    expect(automatic.onDemand).toBe(true)
    for (const file of [automatic, direct]) {
      const read = () => [input(file)]
      const display = buildAttachmentMessageParts([file], true).attachmentDisplayPrefix
      expect(display).toBe("📎 memotxt.docx")
      const card = { position: 0, filename: display.slice("📎 ".length) }
      expect(JSON.stringify((await previewBotDocument(read, card))?.preview?.office)).toContain("EMF")
      expect(await previewBotDocument(read, { ...card, filename: "other.docx" })).toBeNull()
      expect(await previewBotDocument(read, { ...card, parentAttachmentId: id })).toBeNull()
      expect(await previewBotDocument(read, { ...card, position: 1 })).toBeNull()
    }
    const local = await previewBotDocument(auto, query)
    expect(local?.preview?.office?.kind).toBe("docx")
    const office = local?.preview?.office
    if (office?.kind !== "docx") throw new Error("missing document")
    expect(office.html).toMatch(/Row 1[\s\S]*EMF[\s\S]*Row 4/)
    expect(office.images).toHaveLength(2)
    const [red, , bluePixel] = (await sharp(Buffer.from(office.images![1])).stats()).channels
    expect(bluePixel.mean).toBeGreaterThan(red.mean)
    const mixed = () => [{ id: "independent", botId: "bot", file: png }, ...auto()]
    const second = await previewBotDocument(mixed, { ...query, position: 1 })
    expect(second?.preview?.office).toEqual(office)
    expect(await previewBotDocument(auto, { ...query, position: 1 })).toBeNull()
    const full = { kind: "full" as const, ids: ["bot-source:0:2"] }
    await expect(previewBotFigures(auto, full, vi.fn())).rejects.toThrow("不属于")
    let pixels: import("../document-attachment-images").DocumentImage[] | undefined
    const selected = await prepareBotProjection(input(draft),
      { entry: "bot-private", text: "none", figures: [3] }, false, signal, () => {},
      images => { pixels = images })
    expect(selected).toMatchObject({ content: "", embeddedImageSources: [2], documentFigureNumbers: [4] })
    const prepare = (check = () => {}) => prepareRestrictedInput(input(draft), selected, signal, check, pixels)
    let checks = 0
    await expect(prepare(() => { if (++checks === 4) throw new Error("revoked") })).rejects.toThrow("revoked")
    const storage = await managedRoot(false)
    expect(await readdir(storage)).toEqual([])
    const lease = await prepare(), cancelled = await prepare()
    expect(lease.path).not.toBe(cancelled.path)
    await sweepBotImageInputs(() => [])
    const persisted = await readFile(lease.path)
    expect(persisted.length).toBe(blue.byteLength + 45)
    expect(persisted.subarray(-blue.byteLength)).toEqual(blue)
    lease.release()
    cancelled.release()
    await sweepBotImageInputs(() => [lease.path])
    await expect(readFile(cancelled.path)).rejects.toMatchObject({ code: "ENOENT" })
    const saved = (file: FileAttachment) => {
      const value = input(file)
      value.file.filePath = lease.path
      return value
    }
    const lookup = () => [saved(selected)]
    await rm(path)
    await verifyInputFiles([saved(draft), saved(selected)], signal)
    expect(inputFileSnapshot(saved(draft)).digest).toBe(inputFileSnapshot(input(draft)).digest)
    await expect(readVerifiedBotInput(saved(draft))).rejects.toThrow("原件")
    await expect(pinBotInputFile(saved(selected), root, signal)).rejects.toThrow("原件")
    await expect(readRestrictedImages(saved({ ...selected, documentFigureNumbers: [5] }))).rejects.toThrow()
    expect(() => inputFileSnapshot(saved({ ...selected, botSelectionDigest: "f".repeat(64) }))).toThrow()
    expect((await readBotAttachmentImages(saved(selected), "replay"))[0].filename).toContain("图片 4")
    expect(await previewBotDocument(lookup, query)).toBeNull()
    await expect(previewBotFigures(lookup, full, vi.fn())).rejects.toThrow("不属于")
    const only = await previewBotDocument(lookup, { ...query, parentAttachmentId: id })
    expect(only?.file).toMatchObject({ content: "", documentFigureNumbers: [4] })
    expect(only?.figures).toBeUndefined()
    const manifest = await previewBotFigures(lookup, { kind: "manifest" }, vi.fn())
    expect(manifest.map(item => item.filename)).toEqual([filename + " · 图片 4"])
    const picture = await previewBotFigures(lookup, { kind: "full", ids: [manifest[0].id] }, vi.fn())
    const rgb = await sharp(Buffer.from(picture[0].url!.split(",")[1], "base64")).raw().toBuffer()
    expect(rgb[2]).toBeGreaterThan(rgb[0])
    const task = { origin: { kind: "work" }, requestId: "selected" } as import("../../shared/bots/contracts").BotTask
    const stage = vi.fn(async (_thread: string, name: string, bytes: ArrayBuffer) => {
      expect(Buffer.from(bytes)).toEqual(blue)
      return { ...png, image: { id: "selected", filename: name, width: 1, height: 1 } }
    })
    const body = buildAttachmentMessageParts([selected], true).attachmentModelBlocks
    const sent = await prepareBotInputImages(task, "thread", body, lookup(), signal, stage)
    expect(sent[0].filename).toContain("图 4")
    expect(stage).toHaveBeenCalledOnce()
    await writeFile(lease.path, Buffer.alloc(persisted.length))
    await expect(prepareBotInputImages(task, "thread", body, lookup(), signal, stage)).rejects.toThrow()
    await expect(verifyInputFiles([saved(draft)], signal)).rejects.toThrow()
    expect(stage).toHaveBeenCalledOnce()
    // The delivery lease is unusable, but the separately authorized local file is intact.
    expect(JSON.stringify((await previewBotDocument(auto, query))?.preview?.office)).toContain("EMF")
    await rm(originalPath)
    expect(await previewBotDocument(auto, query)).toBeNull()
  } finally {
    base.mockRestore()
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
