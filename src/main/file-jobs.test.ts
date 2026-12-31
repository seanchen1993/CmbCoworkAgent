import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "./db/native-sqlite-adapter"
import { beginPendingFileJob, initializeFileJobReceipts, matchFileJobHandoffs, recordFileJobHandoffs } from "./db/file-job-receipts"
import type { FileJobTicket } from "../shared/file-jobs"
import { EventEmitter } from "node:events"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DraftDocumentSnapshots } from "./draft-document-snapshots"
import { registerBotFileJobAdapter, registerFileJobs, type FileJobAdapter } from "./file-jobs"
import { trackChatDocumentNavigation } from "./ipc/chat-attachment-window"
import { readDesignAttachmentSource, releaseDesignAttachment } from "./services/design/design-attachment-store"

const { select, parseDesignFile } = vi.hoisted(() => ({ select: vi.fn(), parseDesignFile: vi.fn() }))
vi.mock("electron", () => ({ dialog: { showOpenDialog: select } }))
vi.mock("./file-attachment-parser/client", () => ({
  getFileAttachmentParserClient: () => ({ parse: parseDesignFile })
}))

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
    parseDesignFile.mockReset().mockResolvedValue({
      filename: "brief.txt", filePath: "", content: "design attachment", mimeType: "text/plain",
      size: 17, truncated: false
    })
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

  it("migrates a legacy six-column handoff table and keeps Design receipts scoped", async () => {
    const legacy = new NativeSqliteAdapter(new DatabaseSync(path.join(root, "legacy.sqlite")))
    legacy.run(`CREATE TABLE file_job_pending (
      token TEXT PRIMARY KEY NOT NULL, scope_json TEXT NOT NULL, owner_json TEXT NOT NULL,
      assets TEXT NOT NULL DEFAULT '[]', bot_preparation TEXT
    )`)
    legacy.run(`CREATE TABLE file_job_handoffs (
      token TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, scope TEXT NOT NULL,
      attachment_id TEXT NOT NULL, attempt INTEGER NOT NULL, accepted_at INTEGER NOT NULL
    )`)
    initializeFileJobReceipts(legacy)
    const ticket = { token: "00000000-0000-4000-8000-000000000001", attachmentId: "design-image", attempt: 1 }
    beginPendingFileJob(legacy, {
      token: ticket.token,
      scope: { kind: "design", designSessionId: "ds_legacy", workspacePath: null },
      owner: {
        kind: "design", threadId: "design:ds_legacy", designSessionId: "ds_legacy",
        workspacePath: null, incarnation: { token: "legacy", legacyCreatedAt: 0 }
      }
    })
    recordFileJobHandoffs(legacy, "design:ds_legacy", "design-scope", [ticket], true)
    expect(legacy.exec("PRAGMA table_info(file_job_handoffs)")[0].values.map(row => row[1]))
      .toContain("owner_kind")
    expect(matchFileJobHandoffs(legacy, "design-scope", [ticket], false)).toEqual(["design-image"])
    expect(matchFileJobHandoffs(legacy, "thread-scope", [ticket], false)).toEqual([])
    legacy.close()
  })

  it("keeps the Design job id on disk and rejects a document with zero text quota", async () => {
    const previousHome = process.env.CMB_COWORK_AGENT_HOME
    process.env.CMB_COWORK_AGENT_HOME = root
    const designScope = { kind: "design" as const, designSessionId: "ds_file_job", workspacePath: null }
    const bytes = new TextEncoder().encode("design attachment")
    try {
      const item = { attachmentId: "design-job-attachment", attempt: 1,
        source: { kind: "bytes" as const, filename: "brief.txt", size: bytes.byteLength } }
      const [ticket] = await call("reserve", designScope, [item], initial) as FileJobTicket[]
      await call("activate", ticket)
      parseDesignFile.mockImplementationOnce(async (source: { bytes: ArrayBuffer }) => {
        // Match the worker transfer performed by FileAttachmentParserClient.
        structuredClone(source.bytes, { transfer: [source.bytes] })
        return {
          filename: "brief.txt", filePath: "", content: "design attachment", mimeType: "text/plain",
          size: bytes.byteLength, truncated: false
        }
      })
      const originalBytes = bytes.slice()
      const file = await call("run", ticket, bytes.buffer, 100) as { attachmentId?: string; size?: number }
      expect(file.attachmentId).toBe(item.attachmentId)
      expect(file.size).toBe(originalBytes.byteLength)
      expect(parseDesignFile).toHaveBeenCalledWith(expect.objectContaining({ allowHtmlSource: true }), expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything())
      await expect(readDesignAttachmentSource({ kind: "design", id: designScope.designSessionId }, item.attachmentId))
        .resolves.toEqual(Buffer.from(originalBytes))
      await call("accept", ticket)
      await releaseDesignAttachment({ kind: "design", id: designScope.designSessionId }, item.attachmentId)

      const zero = { attachmentId: "design-zero-quota", attempt: 1,
        source: { kind: "bytes" as const, filename: "brief.txt", size: bytes.byteLength } }
      const [zeroTicket] = await call("reserve", designScope, [zero], initial) as FileJobTicket[]
      await call("activate", zeroTicket)
      await expect(call("run", zeroTicket, bytes.buffer, 0)).rejects.toThrow("附件正文额度已用尽")
    } finally {
      if (previousHome === undefined) delete process.env.CMB_COWORK_AGENT_HOME
      else process.env.CMB_COWORK_AGENT_HOME = previousHome
    }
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
      INSERT INTO file_job_handoffs(token,thread_id,scope,attachment_id,attempt,accepted_at)
      SELECT 'filler-'||n,'t','s','s',1,0 FROM filler`)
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
