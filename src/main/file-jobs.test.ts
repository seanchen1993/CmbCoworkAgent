import { EventEmitter } from "node:events"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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
let stopSweep: () => void
let root: string
let allowed: boolean
let adapter: FileJobAdapter
const run = vi.fn<FileJobAdapter["run"]>()
const rollback = vi.fn<FileJobAdapter["rollback"]>()

describe("file job IPC with native selection and workspace adapters", () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "file-job-ipc-"))
    trackChatDocumentNavigation(window.webContents)
    stopSweep = registerFileJobs({ handle: (name: string, callback: (...args: unknown[]) => unknown) => channel.set(name, callback) } as unknown as IpcMain, () => window)
    allowed = true
    run.mockReset().mockImplementation(async request => ({
      filename: request.filename, content: new TextDecoder().decode(request.bytes), filePath: "",
      size: request.bytes.byteLength, truncated: false, mimeType: "text/plain"
    }))
    rollback.mockReset().mockResolvedValue(undefined)
    adapter = { assertCurrent() { if (!allowed) throw new Error("workspace changed") },
      workspaceSource: async filename => ({ root, path: path.resolve(root, filename) }), run, rollback }
    registerBotFileJobAdapter(() => adapter)
  })
  afterEach(async () => {
    stopSweep()
    sender.emit("destroyed")
    sender.removeAllListeners()
    await rm(root, { recursive: true, force: true })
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
