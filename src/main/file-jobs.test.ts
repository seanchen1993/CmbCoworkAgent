import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "./db/native-sqlite-adapter"
import { initializeFileJobReceipts } from "./db/file-job-receipts"
import type { DraftSearchResult, FileJobTicket } from "../shared/file-jobs"
import { EventEmitter } from "node:events"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { visualDocx } from "../../tests/support/document-attachment-fixtures.mjs"
import { initializeDraftSelection } from "../renderer/src/lib/draft-selection"
import { botAttachmentSelections } from "../shared/attachment-selection"
import { selectedBotFiles } from "./bots/attachment-delivery"
import { inputAttachmentHash } from "./bots/input-files"
import * as images from "./chat-images"
import { getFileAttachmentParserClient } from "./file-attachment-parser/client"
import { parseFileBytes } from "./file-parser"
import * as delivery from "./ordinary-attachment-delivery"
import * as workspace from "./workspace-chat-image"
import { DesktopQuestions } from "./desktop-reader/controller"
import { DraftDocumentSnapshots } from "./draft-document-snapshots"
import { getDraftExcerpt } from "./draft-excerpts"
import type { FileAttachment } from "../shared/file-attachment"
import { registerBotFileJobAdapter, registerFileJobs, type FileJobAdapter } from "./file-jobs"
import { trackChatDocumentNavigation } from "./ipc/chat-attachment-window"

const { select } = vi.hoisted(() => ({ select: vi.fn() }))
vi.mock("electron", () => ({ dialog: { showOpenDialog: select } }))

const initial = { count: 0, bytes: 0, chars: 0, images: 0 }
const scope = { kind: "bot", botId: "member" }
const frame = { url: "file:///app/index.html" }
const sender = Object.assign(new EventEmitter(), { id: 42, mainFrame: frame, isDestroyed: () => false })
const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
const window = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow
const channel = new Map<string, (...args: unknown[]) => unknown>()
const call = async (action: string, ...args: unknown[]) => channel.get("file-jobs:" + action)!(event, ...args)
let database: NativeSqliteAdapter
vi.mock("./db", async original => ({ ...await original<typeof import("./db")>(), getDb: () => database }))
let stopSweep: () => void
let root: string
let allowed: boolean
let adapter: FileJobAdapter
const run = vi.fn<FileJobAdapter["run"]>()
const rollback = vi.fn<FileJobAdapter["rollback"]>()

describe("file job IPC with native selection and workspace adapters", () => {
  beforeEach(async () => {
    sender.id = 42
    root = await mkdtemp(path.join(tmpdir(), "file-job-ipc-"))
    database = new NativeSqliteAdapter(new DatabaseSync(path.join(root, "receipts.sqlite")))
    initializeFileJobReceipts(database)
    trackChatDocumentNavigation(window.webContents)
    stopSweep = registerFileJobs({ handle: (name: string, callback: (...args: unknown[]) => unknown) => channel.set(name, callback) } as unknown as IpcMain, () => window)
    allowed = true
    run.mockReset().mockImplementation(async request => ({
      filename: request.filename, content: new TextDecoder().decode(request.bytes), filePath: "",
      size: request.bytes.byteLength, truncated: false, mimeType: "text/plain"
    }))
    rollback.mockReset().mockResolvedValue(undefined)
    adapter = { receiptOwner: { threadId: "thread", workspacePath: root, incarnation: { token: "first", legacyCreatedAt: 0 } },
      assertCurrent() { if (!allowed) throw new Error("workspace changed") },
      workspaceSource: async filename => ({ root, path: path.resolve(root, filename) }), run, rollback }
    registerBotFileJobAdapter(() => adapter)
  })
  afterEach(async () => {
    stopSweep()
    sender.emit("destroyed")
    sender.removeAllListeners()
    database.close()
    await rm(root, { recursive: true, force: true })
  })
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJXcAAAAASUVORK5CYII=",
    "base64"
  )
  const full = { ...initial, count: 1, chars: 96_000, bytes: 96_000, jobIds: ["long"] }

  it.each(["ordinary", "project", "feature"] as const)(
    "searches past the saved preview and commits only an authenticated %s hit", async entry => {
      const local = { kind: "thread", threadId: "thread", workspacePath: root,
        entry, fairText: true } as const
      const marker = "INDEX_🌐"
      const prefix = "PRIVATE_HEAD\r\n".padEnd(33 * 32768 - 3, "a")
      const bytes = new TextEncoder().encode(prefix + marker + "_PRIVATE_AFTER\nPRIVATE_TAIL")
      const item = { attachmentId: crypto.randomUUID(), attempt: 1,
        source: { kind: "bytes", filename: "same.txt", size: bytes.length } }
      database.run("CREATE TABLE chat_attachment_parser_key(id INTEGER PRIMARY KEY, secret BLOB)")
      try {
        vi.spyOn(workspace, "captureOrdinaryImageDraft").mockReturnValue({
          root, identity: adapter.receiptOwner.incarnation, assertCurrent: vi.fn()
        })
        vi.spyOn(delivery, "ordinaryAttachmentTextBudget").mockResolvedValue({ chars: 96_000, textOnly: false })
        vi.spyOn(getFileAttachmentParserClient(), "parse").mockImplementation(
          (source, limit, _key, pixels, _signal, preview) =>
            parseFileBytes(source.fileName, source.bytes, limit, pixels, false, undefined, source, preview)
        )
        const [ticket] = await call("reserve", local, [item], initial) as FileJobTicket[]
        await call("activate", ticket)
        const file = initializeDraftSelection(await call("run", ticket, bytes.buffer) as FileAttachment, local)
        await call("accept", ticket)
        expect(file.content).not.toContain(marker)
        expect(JSON.stringify(await call("read-document", ticket))).not.toContain(marker)
        expect(JSON.stringify(await call("read-excerpt", local, file))).not.toContain(marker)
        const find = async (receipt = file) => await call("search-draft", local, receipt,
          { query: marker, backward: false }) as DraftSearchResult | null
        expect(await find({ ...file, filename: "other.txt" })).toBeNull()
        const result = await find()
        const { start, end, location, content } = result!.hit!
        expect(result?.partial).toBe(false)
        expect(content.length).toBeLessThan(2200)
        expect(content).toContain(marker)
        expect(content).not.toContain("PRIVATE_HEAD")
        expect(start).toBe(prefix.length)
        expect(location).toContain("第 2 行")
        const selected = { ...file,
          selection: { entry, text: { kind: "search" as const, start, end }, figures: [] } }
        const allocate = async () => (await call("allocate", local, [selected]) as FileAttachment[])[0]
        const outgoing = await allocate()
        expect(outgoing).toMatchObject({ content: marker, selectionLocation: location, filePath: "" })
        expect(JSON.stringify(outgoing)).not.toMatch(/PRIVATE_|draftTextToken|searchIndex/)
        await call("release-text", [file.draftTextToken])
        expect(await find()).toBeNull()
        await expect(allocate()).rejects.toThrow("失效")
      } finally { vi.restoreAllMocks() }
    }
  )

  it.each(["bot-new", "bot-private", "bot-group"] as const)(
    "checks %s search authority and freezes only the selected hit for replay", async entry => {
      const local = { kind: "bot" as const, botId: "member", fairText: true as const, entry,
        ...(entry === "bot-group" ? { groupId: "g" } : {}) }
      const prefix = "PRIVATE_HEAD\n".padEnd(4 * 32768 - 1, "x")
      const bytes = new TextEncoder().encode(prefix + "MATCH_🌐_PRIVATE_TAIL")
      const id = "input-" + crypto.randomUUID()
      const item = { attachmentId: crypto.randomUUID(), attempt: 1,
        source: { kind: "bytes", filename: "same.txt", size: bytes.length } }
      let valid = true
      adapter.assertPreviewInput = input => { if (!valid || input !== id) throw new Error("revoked") }
      run.mockImplementation(async request => ({
        ...await parseFileBytes("same.txt", request.bytes, 96_000, false, false, undefined,
          { chatFile: true, fairText: true, localExcerpt: true }, request.onPreview),
        fairText: true, selectionEntry: entry, botInputId: id
      }))
      const [ticket] = await call("reserve", local, [item], initial) as FileJobTicket[]
      await call("activate", ticket)
      const receipt = await call("run", ticket, bytes.buffer) as FileAttachment
      await call("accept", ticket)
      const query = { query: "MATCH_🌐", backward: false }
      const find = async () => await call("search-draft", local, receipt, query) as DraftSearchResult | null
      expect(await call("search-draft", { ...local, botId: "other" }, receipt, query)).toBeNull()
      sender.id++
      expect(await find()).toBeNull()
      sender.id--
      const { start, end, location } = (await find())!.hit!
      expect(start).toBe(prefix.length)
      const input = { id, botId: local.botId, file: receipt,
        attachment: receipt, blockHash: inputAttachmentHash(receipt) }
      const selections = botAttachmentSelections([{ ...receipt,
        selection: { entry, text: { kind: "search", start, end }, figures: [] } }]).selections
      const selected = selectedBotFiles([input], selections)
      expect(selected.files[0].attachment?.content).toBe(query.query)
      expect(selected.selections[0].passage).toEqual({ text: query.query, location })
      expect(JSON.stringify(selected.selections)).not.toContain("PRIVATE_")
      valid = false
      expect(await find()).toBeNull()
      valid = true
      expect(() => selectedBotFiles([input], selections)).toThrow("失效")
      expect(selectedBotFiles([input], selected.selections, true)).toEqual(selected)
    }
  )

  it.each(["scan.png", "scan.docx"])("revokes the QA image lease with the actual %s draft", async filename => {
    const local = { kind: "thread", threadId: "thread", workspacePath: root,
      entry: "ordinary", fairText: true } as const
    const bytes = Uint8Array.from(filename.endsWith("png") ? png : visualDocx([png])).buffer
    const item = { attachmentId: crypto.randomUUID(), attempt: 1,
      source: { kind: "bytes", filename, size: bytes.byteLength } }
    const id = crypto.randomUUID()
    database.run("CREATE TABLE chat_attachment_parser_key(id INTEGER PRIMARY KEY, secret BLOB)")
    try {
      vi.spyOn(workspace, "captureOrdinaryImageDraft").mockReturnValue({
        root, identity: adapter.receiptOwner.incarnation, assertCurrent: vi.fn()
      })
      vi.spyOn(delivery, "ordinaryAttachmentTextBudget").mockResolvedValue({ chars: 96_000, textOnly: false })
      vi.spyOn(getFileAttachmentParserClient(), "parse").mockImplementation(
        (source, limit, _key, pixels, _signal, preview) =>
          parseFileBytes(source.fileName, source.bytes, limit, pixels, false, undefined, source, preview)
      )
      vi.spyOn(images, "stageChatImage").mockResolvedValue({
        image: { id, filename: "scan.png", width: 1, height: 1 },
        filename: "scan.png", content: "", filePath: "", size: png.length, truncated: false, mimeType: "image/webp"
      })
      vi.spyOn(images, "getChatImageSize").mockReturnValue(png.length)
      const owners = vi.spyOn(images, "draftChatImageBytes").mockReturnValue(png.length)
      const publish = vi.spyOn(DesktopQuestions.prototype, "publish")
      const [ticket] = await call("reserve", local, [item], initial) as FileJobTicket[]
      await call("activate", ticket)
      await call("run", ticket, bytes)
      await call("accept", ticket)
      const verify = publish.mock.calls[0][2]
      verify()
      expect(owners).toHaveBeenCalledWith("thread", [id])
      owners.mockImplementation(() => { throw new Error("revoked") })
      expect(verify).toThrow("revoked")
    } finally { vi.restoreAllMocks() }
  })

  it.each([[0, true], [1, true], [4, true], [0, false]] as const)(
    "checks ordinary auto selection with %i preview characters, image-only=%s",
    async (remaining, imageOnly) => {
      const local = { kind: "thread", threadId: "thread", workspacePath: root,
        entry: "ordinary", fairText: true } as const
      const bytes = Uint8Array.from(visualDocx([png], { imageOnly })).buffer
      const item = { attachmentId: crypto.randomUUID(), attempt: 1,
        source: { kind: "bytes", filename: "scan.docx", size: bytes.byteLength } }
      database.run("CREATE TABLE chat_attachment_parser_key(id INTEGER PRIMARY KEY, secret BLOB)")
      try {
        vi.spyOn(workspace, "captureOrdinaryImageDraft").mockReturnValue({
          root, identity: adapter.receiptOwner.incarnation, assertCurrent: vi.fn()
        })
        vi.spyOn(delivery, "ordinaryAttachmentTextBudget").mockResolvedValue({ chars: 96_000, textOnly: false })
        vi.spyOn(getFileAttachmentParserClient(), "parse").mockImplementation(
          (source, limit, _key, pixels, _signal, preview) =>
            parseFileBytes(source.fileName, source.bytes, limit, pixels, false, undefined, source, preview)
        )
        vi.spyOn(images, "stageChatImage").mockResolvedValue({
          image: { id: crypto.randomUUID(), filename: "scan.png", width: 1, height: 1 },
          filename: "scan.png", content: "", filePath: "", size: png.length, truncated: false, mimeType: "image/webp"
        })
        vi.spyOn(images, "getChatImageSize").mockReturnValue(png.length)
        const [ticket] = await call("reserve", local, [item],
          { ...full, chars: full.chars - remaining }) as FileJobTicket[]
        await call("activate", ticket)
        const receipt = await call("run", ticket, bytes) as FileAttachment
        await call("accept", ticket)
        expect(receipt).toMatchObject({ content: "", truncated: true, embeddedImageCount: 1,
          textSource: { firstAuthorOffset: null } })
        const file = initializeDraftSelection(receipt, local)
        const figures = imageOnly ? [1] : []
        expect(file.selection?.figures).toEqual(figures)
        const allocate = async (previewOnly = false) =>
          (await call("allocate", { ...local, previewOnly }, [file]) as FileAttachment[])[0]
        expect((await allocate(true)).embeddedImageCount).toBe(figures.length)
        expect((await allocate()).content).toContain(imageOnly ? "【图 1】" : "Row 1")
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_001)
        const expired = await allocate()
        expect(expired).toMatchObject({ content: "", embeddedImageCount: figures.length })
        expect(expired).not.toHaveProperty("draftImageOnly")
        const forged = { ...file, draftImageOnly: imageOnly ? undefined : true,
          selection: { ...file.selection, figures: imageOnly ? [] : [1] } }
        await expect(call("allocate", local, [forged])).rejects.toThrow("版本或来源")
      } finally { vi.restoreAllMocks() }
    }
  )

  it.each([true, false])("checks the clipped Bot preview against its stored input, image-only=%s",
    async imageOnly => {
      const local = { kind: "bot", botId: "member", entry: "bot-private", fairText: true } as const
      const bytes = Uint8Array.from(visualDocx([png], { imageOnly })).buffer
      const item = { attachmentId: crypto.randomUUID(), attempt: 1,
        source: { kind: "bytes", filename: "scan.docx", size: bytes.byteLength } }
      const id = "input-" + crypto.randomUUID()
      const parsed = await parseFileBytes("scan.docx", bytes, 96_000, false, false, undefined,
        { chatFile: true, fairText: true, localExcerpt: true })
      const attachment = { ...parsed, botInputId: id, fairText: true as const, filePath: "",
        selectionEntry: local.entry, embeddedImageSources: [0] }
      const input = { id, botId: local.botId, file: parsed, attachment, blockHash: inputAttachmentHash(attachment) }
      run.mockResolvedValue(attachment)
      const [ticket] = await call("reserve", local, [item], full) as FileJobTicket[]
      await call("activate", ticket)
      const file = initializeDraftSelection(await call("run", ticket, bytes) as FileAttachment, local)
      await call("accept", ticket)
      expect(file).toMatchObject({ truncated: true, content: "", selection: {
        text: "auto", figures: imageOnly ? [1] : []
      } })
      const select = (value: FileAttachment) =>
        selectedBotFiles([input], botAttachmentSelections([value]).selections).files[0].attachment!
      expect(select(file).embeddedImageSources).toEqual(imageOnly ? [0] : [])
      expect(() => select({ ...file, selection: { ...file.selection!, figures: imageOnly ? [] : [1] } }))
        .toThrow("不一致")
    }
  )

  it("keeps the local reading snapshot out of model allocation and retires revoked job tickets", async () => {
    const input = new TextEncoder().encode("original")
    const item = { attachmentId: "one", attempt: 1, source: { kind: "bytes", filename: "draft.txt", size: input.length } }
    let valid = true
    adapter.assertPreviewInput = id => {
      if (!valid || id !== "valid") throw new Error("revoked")
    }
    run.mockImplementation(async request => {
      const file = { filename: "draft.txt", filePath: "never shown", content: "original",
        size: input.length, truncated: false, mimeType: "text/plain", botInputId: "valid" }
      request.onPreview?.(file)
      return file
    })
    const importJob = async () => {
      const [ticket] = await call("reserve", { ...scope, fairText: true }, [item], initial) as FileJobTicket[]
      expect(await call("read-document", ticket)).toBeNull()
      await call("activate", ticket)
      const result = await call("run", ticket, input.buffer, 2)
      expect(result).toMatchObject({ content: "or", truncated: true })
      return ticket
    }
    const first = await importJob()
    await call("accept", first)
    const snapshot = await call("read-document", first)
    expect(snapshot).toMatchObject({ content: "original", truncated: false })
    expect(snapshot).not.toHaveProperty("filePath")
    expect(snapshot).not.toHaveProperty("botInputId")
    expect(await call("read-document", { ...first, attempt: 2 })).toBeNull()
    expect(await call("read-document", { ...first, attachmentId: "forged" })).toBeNull()
    sender.id++
    expect(await call("read-document", first)).toBeNull()
    await call("release-document", first)
    sender.id--
    expect(await call("read-document", first)).toEqual(snapshot)
    valid = false
    expect(await call("read-document", first)).toBeNull()
    valid = true
    expect(await call("read-document", first)).toBeNull()
    const second = await importJob()
    await call("cancel", second)
    expect(await call("read-document", second)).toBeNull()
    const third = await importJob()
    await call("accept", third)
    await call("release-document", third)
    expect(await call("read-document", third)).toBeNull()
    const fourth = await importJob()
    await call("accept", fourth)
    allowed = false
    expect(await call("read-document", fourth)).toBeNull()
    allowed = true
    expect(await call("read-document", fourth)).toBeNull()
  })

  it("limits retained preview memory and lifetime independently of admission", () => {
    const cache = new DraftDocumentSnapshots(8)
    const file = { content: "abcd", truncated: false }
    const first = { token: "x", attachmentId: "one", attempt: 1 }
    const second = { ...first, token: "y" }
    cache.remember(1, first, file, () => {})
    cache.remember(1, second, file, () => {})
    expect(cache.read(1, first)).toBeNull()
    expect(cache.read(1, second)).toEqual(file)
    cache.expire(Date.now() + 3600_001)
    expect(cache.read(1, second)).toBeNull()
    cache.remember(1, first, { ...file, pdf: new ArrayBuffer(1) }, () => {})
    expect(cache.read(1, first)).toBeNull()
    cache.remember(1, first, file, () => {})
    cache.expire(Date.now(), 1)
    expect(cache.read(1, first)).toBeNull()
  })

  it("binds local passages to the importing window, recipient, entry and live version", async () => {
    const input = new TextEncoder().encode("first\nsecond")
    const item = { attachmentId: "item", attempt: 1,
      source: { kind: "bytes", filename: "same.txt", size: input.length } }
    const local = { ...scope, fairText: true, groupId: "group", entry: "bot-group" }
    const excerpt = { parserVersion: 1 as const, sha256: "f".repeat(64),
      tail: { location: "第 2 行", text: "second" } }
    let valid = true
    adapter.assertPreviewInput = id => { if (!valid || id !== "input-x") throw new Error("revoked") }
    run.mockImplementation(async request => {
      request.onPreview?.({ content: "first", truncated: true, excerpt })
      return { filename: item.source.filename, filePath: "", content: "first", fairText: true,
        selectionEntry: request.selectionEntry, size: input.length, truncated: true,
        mimeType: "text/plain", botInputId: "input-x" }
    })
    const prepare = async () => {
      const [ticket] = await call("reserve", local, [item], initial) as FileJobTicket[]
      await call("activate", ticket)
      const file = await call("run", ticket, input.buffer) as FileAttachment
      expect(file.selectionEntry).toBe("bot-group")
      expect(JSON.stringify(file)).not.toContain("second")
      expect(await call("read-document", ticket)).not.toHaveProperty("excerpt")
      expect(await call("read-excerpt", local, file)).toEqual(excerpt)
      return { file, ticket }
    }
    const { file, ticket } = await prepare()
    await call("accept", ticket)
    expect(getDraftExcerpt(file)).toEqual(excerpt)
    for (const forged of [{ groupId: "other" }, { botId: "other" }, { entry: "bot-new" }])
      expect(await call("read-excerpt", { ...local, ...forged }, file)).toBeNull()
    expect(await call("read-excerpt", local, { ...file, botInputId: "input-y" })).toBeNull()
    sender.id++
    expect(await call("read-excerpt", local, file)).toBeNull()
    sender.id--
    adapter.receiptOwner.incarnation.token = "other"
    expect(await call("read-excerpt", local, file)).toBeNull()
    adapter.receiptOwner.incarnation.token = "first"
    await call("release-document", { ...ticket, attempt: 99 })
    expect(await call("read-excerpt", local, file)).toEqual(excerpt)
    await call("release-document", ticket)
    expect(getDraftExcerpt(file)).toBeNull()
    const cancelled = await prepare()
    await call("cancel", cancelled.ticket)
    expect(getDraftExcerpt(file)).toBeNull()
    const stale = await prepare()
    await call("accept", stale.ticket)
    valid = false
    expect(await call("read-excerpt", local, file)).toBeNull()
    valid = true
    expect(getDraftExcerpt(file)).toBeNull()
  })

  it("never downgrades an explicit selection import when the entry is disabled or changes", async () => {
    const item = { attachmentId: "one", attempt: 1,
      source: { kind: "bytes", filename: "tracked.txt", size: 1 } }
    const local = { ...scope, fairText: true, entry: "bot-private" }
    try {
      await expect(call("reserve", { ...local, entry: "project" }, [item], initial)).rejects.toThrow("选段")
      vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", "bot-private")
      await expect(call("reserve", local, [item], initial)).rejects.toThrow("选段")
      vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", "")
      const [ticket] = await call("reserve", local, [item], initial) as FileJobTicket[]
      await call("activate", ticket)
      vi.stubEnv("CMB_ATTACHMENT_D41_DISABLED", "1")
      await expect(call("run", ticket, new ArrayBuffer(1))).rejects.toThrow("选段")
      await expect(call("reserve", local, [item], initial)).rejects.toThrow("选段")
      expect(run).not.toHaveBeenCalled()
      const [legacy] = await call("reserve", scope, [item], initial) as FileJobTicket[]
      await call("cancel", legacy)
    } finally { vi.unstubAllEnvs() }
  })

  it("requires one recipient for atomic handoff even when the group shares its budget", async () => {
    const tickets: unknown[] = []
    for (const botId of ["first", "second"]) {
      const item = { attachmentId: botId, attempt: 1, source: { kind: "bytes", filename: "a.txt", size: 3 } }
      const [ticket] = await call("reserve", { kind: "bot", groupId: "group", botId }, [item], initial) as unknown[]
      await call("activate", ticket)
      await call("run", ticket, new TextEncoder().encode("abc").buffer)
      tickets.push(ticket)
    }
    await expect(call("accept-batch", tickets)).rejects.toThrow("同一草稿")
    for (const ticket of tickets) await call("accept-batch", [ticket])
    expect(rollback).not.toHaveBeenCalled()
  })

  it("cancels a measuring activation without granting raw bytes, then lets its sibling proceed", async () => {
    const started = Promise.withResolvers<void>()
    const siblingMayFinish = Promise.withResolvers<void>()
    let measured = false
    adapter.draftImages = () => measured ? { count: 1, bytes: 40 } : { count: 1, bytes: 0, missing: ["old"] }
    adapter.measureDraftImages = vi.fn().mockImplementationOnce(async (_ids, signal: AbortSignal) => {
      started.resolve()
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    }).mockImplementation(async (_ids, signal: AbortSignal) => {
      await siblingMayFinish.promise
      signal.throwIfAborted()
      measured = true
    })
    const old = { ...initial, images: 1, count: 1, jobIds: [], imageRefs: ["old"] }
    const item = (attachmentId: string) => ({ attachmentId, attempt: 1, source: { kind: "bytes", filename: "a.txt", size: 3 } })
    const [a, b] = await call("reserve", scope, [item("a"), item("b")], old) as unknown[]
    expect(adapter.measureDraftImages).not.toHaveBeenCalled()
    expect(channel.has("file-jobs:measure-draft-images")).toBe(false)
    const denied = expect(call("activate", a)).rejects.toThrow("取消")
    await started.promise
    await expect(call("allow-clipboard-bytes", a, 3)).rejects.toThrow("读取额度")
    await expect(call("accept", b)).rejects.toThrow("尚未就绪")
    const surviving = call("activate", b)
    await call("cancel", a)
    await denied
    siblingMayFinish.resolve()
    await surviving
    await call("allow-clipboard-bytes", b, 3)
    await call("run", b, new ArrayBuffer(3), undefined, old)
    await call("accept", b)
    expect(adapter.measureDraftImages).toHaveBeenCalledTimes(2)
  })

  it("recovers only complete committed handoffs after reopening SQLite under the same authority", async () => {
    const items = ["first", "second"].map(attachmentId => ({ attachmentId, attempt: 1,
      source: { kind: "bytes", filename: "note.txt", size: 1 } }))
    const [first, second] = await call("reserve", scope, items, initial) as FileJobTicket[]
    for (const ticket of [first, second]) await call("activate", ticket)
    await call("run", first, Uint8Array.of(42).buffer)
    await expect(call("accept-batch", [first, second], true)).rejects.toThrow("尚未就绪")
    expect(await call("accepted", scope, [first, second])).toEqual([])
    await call("run", second, Uint8Array.of(42).buffer)
    database.run("CREATE TRIGGER abort_accept BEFORE INSERT ON file_job_handoffs WHEN new.attachment_id='second' BEGIN SELECT RAISE(ABORT,'failed'); END")
    await expect(call("accept-batch", [first, second], true)).rejects.toThrow("failed")
    expect(await call("accepted", scope, [first, second])).toEqual([])
    expect(database.exec("SELECT count(*) FROM file_job_pending")[0].values).toEqual([[2]])
    database.run("DROP TRIGGER abort_accept")
    await call("accept-batch", [first, second], true)
    expect(database.exec("SELECT count(*) FROM file_job_pending")[0].values).toEqual([[0]])
    database.close()
    database = new NativeSqliteAdapter(new DatabaseSync(path.join(root, "receipts.sqlite")))
    stopSweep()
    sender.id = 84
    stopSweep = registerFileJobs({ handle: (name: string, callback: (...args: unknown[]) => unknown) => channel.set(name, callback) } as unknown as IpcMain, () => window)
    expect(await call("accepted", scope, [first, second])).toEqual(expect.arrayContaining(["first", "second"]))
    expect(await call("accepted", scope, [{ ...first, token: second.token }])).toEqual([])
    expect(await call("accepted", scope, [{ ...first, attempt: 2 }])).toEqual([])
    expect(await call("accepted", { ...scope, botId: "other" }, [first])).toEqual([])
    adapter.receiptOwner.incarnation.token = "replacement"
    expect(await call("accepted", scope, [first])).toEqual([])
    adapter.receiptOwner.incarnation.token = "first"
    adapter.receiptOwner.workspacePath = "/other"
    expect(await call("accepted", scope, [first])).toEqual([])
    adapter.receiptOwner.workspacePath = root
    allowed = false
    await expect(call("accepted", scope, [first])).rejects.toThrow("workspace changed")
    allowed = true
    await call("forget-accepted", scope, [{ ...first, attempt: 2 }])
    expect(await call("accepted", scope, [first])).toEqual(["first"])
    await call("forget-accepted", scope, [first])
    expect(await call("accepted", scope, [first, second])).toEqual(["second"])
    // A sparsely numbered table with a very old outstanding marker still has room.
    database.run("UPDATE file_job_handoffs SET accepted_at=0 WHERE token=?", [second.token])
    const makeReady = async (names: string[]) => {
      const batch = await call("reserve", scope, names.map(attachmentId => ({ ...items[0], attachmentId })), initial) as FileJobTicket[]
      for (const ticket of batch) {
        await call("activate", ticket)
        await call("run", ticket, Uint8Array.of(43).buffer)
      }
      return batch
    }
    const [legacy, newer] = await makeReady(["legacy", "first"])
    await call("accept", legacy)
    expect(await call("accepted", scope, [legacy])).toEqual([])
    database.run("INSERT INTO file_job_handoffs(rowid,token,thread_id,scope,attachment_id,attempt,accepted_at) VALUES(90000,'sparse','t','s','s',1,0)")
    await call("accept", newer, true)
    expect(await call("accepted", scope, [first])).toEqual([])
    expect(await call("accepted", scope, [newer, second])).toEqual(expect.arrayContaining(["first", "second"]))
    // Leave two free slots; accepting three must neither evict any old proof nor transfer part of the batch.
    database.run(`WITH RECURSIVE filler(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM filler WHERE n<32763)
      INSERT INTO file_job_handoffs SELECT 'filler-'||n,'t','s','s',1,0 FROM filler`)
    const batch = await makeReady(["third", "fourth", "fifth"])
    await expect(call("accept-batch", batch, true)).rejects.toThrow("接管记录已满")
    expect(await call("accepted", scope, batch)).toEqual([])
    expect(await call("accepted", scope, [second])).toEqual(["second"])
    await call("forget-accepted", scope, [newer])
    await call("accept-batch", batch, true)
    expect(await call("accepted", scope, batch)).toEqual(expect.arrayContaining(["third", "fourth", "fifth"]))
    expect(await call("accepted", scope, [second])).toEqual(["second"])
    expect(database.exec("SELECT count(*) FROM file_job_handoffs")[0].values).toEqual([[32768]])
  })

  it("settles new visual bytes against trusted old originals despite a zero-byte UI snapshot", async () => {
    const snapshot = { ...initial, images: 17, count: 1, jobIds: [], imageRefs: ["old"], imageBytes: 0 }
    adapter.draftImages = vi.fn(() => ({ count: 17, bytes: 24_305_784 }))
    run.mockResolvedValue({ filename: "more.png", mimeType: "image/png", size: 1, content: "", truncated: false,
      filePath: "", embeddedImageCount: 1, previewImageBytes: [1_429_752] })
    const item = { attachmentId: "more", attempt: 1, source: { kind: "bytes", filename: "more.png", size: 1 } }
    const [ticket] = await call("reserve", scope, [item], snapshot) as unknown[]
    await call("activate", ticket)
    await expect(call("run", ticket, new ArrayBuffer(1), 24_000, snapshot)).rejects.toThrow("24 MiB")
    await expect(call("accept", ticket)).rejects.toThrow("失效")
    expect(rollback).toHaveBeenCalledOnce()
    expect(adapter.draftImages).toHaveBeenCalledTimes(2)
    await expect(call("reserve", scope, [item], { ...snapshot, imageRefs: [] })).rejects.toThrow("不完整")
  })

  it("gives a new file all 25 characters after removing a handed-off 23,999-character file", async () => {
    const snapshot = { ...initial, jobIds: [] }
    const source = (attachmentId: string, size: number) => ({ attachmentId, attempt: 1,
      source: { kind: "bytes", filename: attachmentId + ".txt", size } })
    run.mockImplementation(async request => {
      const original = new TextDecoder().decode(request.bytes)
      return { filename: request.filename, content: original.slice(0, request.maxLength),
        filePath: "", size: request.bytes.byteLength, truncated: original.length > request.maxLength,
        mimeType: "text/plain" }
    })
    const [a, b] = await call("reserve", scope, [source("A", 23_999), source("B", 1)], snapshot) as unknown[]
    await call("activate", a)
    await call("activate", b)
    await call("run", a, new TextEncoder().encode("A".repeat(23_999)).buffer, 24_000, snapshot)
    await call("accept", a)

    const [c] = await call("reserve", scope, [source("C", 25)], snapshot) as unknown[]
    await call("activate", c)
    const content = "0123456789012345678901234"
    await expect(call("run", c, new TextEncoder().encode(content).buffer, 24_000, snapshot))
      .resolves.toMatchObject({ content, truncated: false })
    expect(run.mock.lastCall?.[0].maxLength).toBe(24_000)
    await call("accept", c)
    await call("cancel", b)
  })

  it("observes snapshots at IPC arrival and retains newer handoffs during asynchronous file lookup", async () => {
    const filePath = path.join(root, "pending.txt")
    await writeFile(filePath, "content")
    let resume!: () => void, entered!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    adapter.workspaceSource = async () => { entered(); await paused; return { root, path: filePath } }
    const workspaceItem = { attachmentId: "slow", attempt: 1, source: { kind: "workspace", filePath: "pending.txt" } }
    const slow = call("reserve", scope, [workspaceItem], { ...initial, jobIds: [] })
    await started
    const fastItem = { attachmentId: "fast", attempt: 1, source: { kind: "bytes", filename: "a.txt", size: 3 } }
    const newer = { ...initial, count: 255, jobIds: [] }
    const [fast] = await call("reserve", scope, [fastItem], newer) as unknown[]
    await call("activate", fast)
    await call("run", fast, new ArrayBuffer(3), undefined, newer)
    await call("accept", fast)
    resume()
    await expect(slow).rejects.toThrow("额度")
    // A fresh request after the UI has removed its files can use the released capacity.
    const [retry] = await call("reserve", scope, [workspaceItem], { ...initial, jobIds: [] }) as unknown[]
    await call("cancel", retry)
  })

  it.skipIf(process.platform === "win32")("passes POSIX picker names unchanged to the Bot adapter", async () => {
    const names = ["报告\\.txt", "报告.txt\\"]
    const filePaths = names.map(name => path.join(root, name))
    await Promise.all(filePaths.map((file, i) => writeFile(file, "report" + i)))
    select.mockResolvedValue({ canceled: false, filePaths })
    const { files } = await call("select", scope) as { files: { filePath: string; grant: string }[] }
    const items = files.map((file, i) => ({
      attachmentId: "picked" + i, attempt: 1, source: { kind: "selected", ...file }
    }))
    const tickets = await call("reserve", scope, items, initial) as FileJobTicket[]
    expect(tickets).toHaveLength(names.length)
    for (const [i, ticket] of tickets.entries()) {
      await call("activate", ticket)
      await expect(call("run", ticket)).resolves.toMatchObject({
        filename: names[i], content: "report" + i
      })
      await call("accept", ticket)
    }
  })

  it.each(["报告\\.txt", "报告.txt\\", "../file.txt", "file\0.txt", "file\n.txt", " ", ".", ".."])(
    "rejects an untrusted byte name %j before running the adapter",
    async filename => {
      const source = { kind: "bytes", filename, size: 1 }
      const item = { attachmentId: "bytes", attempt: 1, source }
      await expect(call("reserve", scope, [item], initial)).rejects.toThrow("附件名称无效")
      expect(run).not.toHaveBeenCalled()
    }
  )

  it("does not let a scoped Bot pick become a transferable original by dropping the entry", async () => {
    const filePath = path.join(root, "limited.txt")
    await writeFile(filePath, "private")
    select.mockResolvedValue({ canceled: false, filePaths: [filePath] })
    const scoped = { ...scope, entry: "bot-private", fairText: true }
    const { files } = await call("select", scoped) as { files: { filePath: string; grant: string }[] }
    const items = [{ attachmentId: "a", attempt: 1, source: { kind: "selected", ...files[0] } }]
    await expect(call("reserve", { ...scope, fairText: true }, items, initial)).rejects.toThrow("选择已失效")
    const [ticket] = await call("reserve", scoped, items, initial) as FileJobTicket[]
    await call("cancel", ticket)
  })

  it("pins the selected file, binds its grant to one draft, and consumes it once", async () => {
    const filePath = path.join(root, "picked.txt")
    await writeFile(filePath, "old")
    select.mockResolvedValue({ canceled: false, filePaths: [filePath] })
    const { files } = await call("select", scope) as { files: { filePath: string; grant: string }[] }
    const source = { kind: "selected", ...files[0] }
    const items = [{ attachmentId: "a", attempt: 1, source }]
    await expect(call("reserve", { ...scope, botId: "other" }, items, initial)).rejects.toThrow()
    const [ticket] = await call("reserve", scope, items, initial) as unknown[]
    await expect(call("reserve", scope, items, initial)).rejects.toThrow()
    await writeFile(filePath, "different contents")
    await call("activate", ticket)
    await expect(call("run", ticket)).rejects.toThrow("文件已变更")
    expect(run).not.toHaveBeenCalled()
  })
  it("checks the trusted frame, the workspace path, and the immutable file on disk", async () => {
    const reserve = channel.get("file-jobs:reserve")!
    const item = { attachmentId: "a", attempt: 1, source: { kind: "workspace", filePath: "a.txt" } }
    await writeFile(path.join(root, "a.txt"), "original")
    await expect(reserve({ ...event, senderFrame: {} }, scope, [item], initial)).rejects.toThrow()
    await expect(call("reserve", scope, [{ ...item, source: { kind: "workspace", filePath: "../outside" } }], initial)).rejects.toThrow()
    const [ticket] = await call("reserve", scope, [item], initial) as unknown[]
    await call("activate", ticket)
    await expect(call("run", ticket, new ArrayBuffer(2))).rejects.toThrow("不能替换")
    const [retry] = await call("reserve", scope, [{ ...item, attempt: 2 }], initial) as unknown[]
    await call("activate", retry)
    await expect(call("run", retry)).resolves.toMatchObject({ filename: "a.txt", content: "original" })
    allowed = false
    await expect(call("accept", retry)).rejects.toThrow("workspace changed")
    expect(rollback).toHaveBeenCalledOnce()
  })
  it("refuses an unreserved buffer, rolls back navigation, and revokes an expired frame", async () => {
    const item = { attachmentId: "a", attempt: 1, source: { kind: "bytes", filename: "a.txt", size: 3 } }
    const [ticket] = await call("reserve", scope, [item], initial) as unknown[]
    await expect(call("allow-clipboard-bytes", ticket, 3)).rejects.toThrow()
    await call("activate", ticket)
    await call("allow-clipboard-bytes", ticket, 3)
    await expect(call("allow-clipboard-bytes", ticket, 4)).rejects.toThrow()
    await expect(call("run", ticket, new ArrayBuffer(4))).rejects.toThrow("附件大小")
    const [retry] = await call("reserve", scope, [{ ...item, attempt: 2 }], initial) as unknown[]
    await call("activate", retry)
    await call("run", retry, new TextEncoder().encode("abc").buffer)
    sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
    await expect(call("accept", retry)).rejects.toThrow()
    expect(rollback).toHaveBeenCalledOnce()
  })
})
