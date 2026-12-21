import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileJobAdapter } from "../file-jobs"
import type { FileAttachment } from "../../shared/file-attachment"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { initializeQaHistory, revokeQaHistory } from "./history"
import { DesktopQuestions } from "./controller"

const h = vi.hoisted(() => ({
  approve: vi.fn(),
  send: vi.fn(),
  account: "one",
  route: "a",
  projection: "v1",
  archived: "",
  member: true
}))
let db: NativeSqliteAdapter
vi.mock("../db", () => ({ getDb: () => db }))
vi.mock("../storage", () => ({ getUserInfo: () => ({ sapId: h.account }) }))
vi.mock("electron", () => ({ dialog: { showMessageBox: h.approve } }))
vi.mock("./model", () => ({
  resolveReaderModel: () => ({
    fingerprint: h.route,
    vision: true,
    origin: "https://test.invalid",
    label: "test"
  }),
  askDesktopModel: h.send
}))
vi.mock("./indexer", () => ({
  DESKTOP_PROJECTION_VERSION: "1",
  indexDesktopDocuments: async (files: { name: string }[]) => ({
    documents: files.map((f) => ({
      name: f.name,
      sha256: "x".repeat(64),
      figures: [{}],
      passages: [{}]
    })),
    commitment: h.projection,
    missing: []
  })
}))
const frame = {}
const sender = { id: 7, mainFrame: frame, isDestroyed: () => false }
const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
const window = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow
const handlers = new Map<
  string,
  (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
>()
const ipc = {
  handle: (k: string, run: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>) =>
    handlers.set(k, run)
} as unknown as IpcMain
const call = (action: string, ...args: unknown[]) =>
  handlers.get("file-jobs:qa-" + action)!(event, ...args)
const scope = {
  kind: "thread",
  threadId: "t",
  workspacePath: null,
  entry: "ordinary",
  fairText: true
} as const
const key = randomUUID()
const ticket = { token: randomUUID(), attempt: 1, attachmentId: "123" }
const session = () => call("prepare", { scope }, key, { tickets: [ticket] })
const adapter = {
  receiptOwner: {
    threadId: "t",
    workspacePath: null,
    incarnation: { token: "token", legacyCreatedAt: 0 }
  },
  qaModel: async () => () => ({}),
  assertCurrent: () => {},
  qaRecipient: (id: string) => {
    if (!h.member || h.archived === id) throw new Error("lost access")
    return { name: id, endpoint: () => ({}) }
  }
} as unknown as FileJobAdapter
const file = { size: 5, filename: "a.txt" } as FileAttachment
let qa: DesktopQuestions
beforeEach(() => {
  h.route = "one"
  h.member = true
  h.archived = ""
  h.account = "one"
  h.projection = "v1"
  db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  db.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
  initializeQaHistory(db)
  h.approve.mockReset().mockResolvedValue({ response: 1 })
  h.send.mockReset().mockResolvedValue("ok")
  qa = new DesktopQuestions(
    ipc,
    () => window,
    () => adapter
  )
  qa.retain(7, scope, adapter, ticket.token, "a.txt", Buffer.from("hello"))
  qa.publish(ticket, file, () => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  qa.dispose()
  db.close()
})
describe("desktop attachment authority", () => {
  it("requires accepted tickets and a separate first-question approval", async () => {
    await expect(session()).rejects.toThrow()
    qa.accept([ticket])
    await expect(
      call("prepare", { scope }, randomUUID(), { tickets: [{ ...ticket, attempt: 2 }] })
    ).rejects.toThrow()
    await call("prepare", { scope }, randomUUID(), { tickets: [ticket] }).then(() => qa.dispose())
    expect(h.approve).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
  })
  it("rechecks staged ownership even without renderer release, keeping approved history", async () => {
    let available = true
    qa.publish(ticket, file, () => {
      if (!available) throw new Error("removed")
    })
    qa.accept([ticket])
    await session()
    const result = (await call("ask", key, 1, "approved", true)) as { id: string }
    available = false
    await expect(call("ask", key, 2, "revoked", true)).rejects.toThrow()
    await call("close", key)
    await expect(call("prepare", { scope }, randomUUID(), { tickets: [ticket] })).rejects.toThrow()
    const reopened = randomUUID()
    await call("prepare", { scope }, reopened, { id: result.id })
    await call("ask", reopened, 1, "confirmed original", true)
    expect(h.approve).toHaveBeenCalledTimes(2)
    expect(h.send).toHaveBeenCalledTimes(2)
  })
  it("reclaims invalid background tickets and admits new files after capacity pressure", async () => {
    let valid = true
    const tickets = Array.from({ length: 511 }, () => ({ ...ticket, token: randomUUID() }))
    const add = (t: typeof ticket) => {
      qa.retain(7, scope, adapter, t.token, "new.txt", Buffer.from("hello"))
      qa.publish(t, file, () => {
        if (!valid) throw new Error("thread removed")
      })
    }
    tickets.forEach(add)
    qa.accept([ticket, ...tickets])
    const missed = { ...ticket, token: randomUUID() }
    add(missed)
    await expect(call("prepare", { scope }, randomUUID(), { tickets: [missed] })).rejects.toThrow(
      "临时空间已满"
    )
    valid = false
    qa.sweep()
    await vi.waitFor(() => expect(qa["drafts"].size).toBe(1))
    expect(qa["used"]).toBe(5)
    valid = true
    const next = { ...ticket, token: randomUUID() }
    add(next)
    qa.accept([next])
    await call("prepare", { scope }, randomUUID(), { tickets: [next] })
    expect(h.send).not.toHaveBeenCalled()
  })
  it("invalidates a still-mounted draft after account change even without an active session", async () => {
    qa.accept([ticket])
    h.account = "another"
    qa.sweep()
    h.account = "one"
    await expect(session()).rejects.toThrow()
    expect(qa["used"]).toBe(0)
  })
  it("decline leaves no saved record or request", async () => {
    qa.accept([ticket])
    await session()
    h.approve.mockResolvedValueOnce({ response: 0 })
    await expect(call("ask", key, 1, "question", false)).rejects.toThrow("未授权")
    expect(h.send).not.toHaveBeenCalled()
    expect(await call("list", { scope })).toEqual([])
  })
  it("refuses cross-owner use, repeated sequences, stale selection, switches and late approvals", async () => {
    qa.accept([ticket])
    await session()
    const pending = Promise.withResolvers<{ response: number }>()
    h.approve.mockReturnValueOnce(pending.promise)
    const answer = call("ask", key, 1, "question", false)
    await vi.waitFor(() => expect(h.approve).toHaveBeenCalled())
    await expect(call("ask", key, 1, "question", false)).rejects.toThrow()
    await expect(call("prepare", { scope }, randomUUID(), { tickets: [ticket] })).rejects.toThrow()
    qa.release(7, ticket)
    pending.resolve({ response: 1 })
    await expect(answer).rejects.toThrow()
    await expect(call("prepare", { scope }, randomUUID(), { tickets: [ticket] })).rejects.toThrow()
    expect(h.send).not.toHaveBeenCalled()
  })
  it("keeps answers for the same owner but verifies projection and route on resume", async () => {
    qa.accept([ticket])
    await session()
    const result = (await call("ask", key, 1, "first", true)) as { id: string }
    await expect(call("ask", key, 2, "downgrade", false)).rejects.toThrow()
    await call("ask", key, 3, "second", true)
    expect(h.approve).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls[1][0].history).toEqual([{ question: "first", answer: "ok" }])
    await call("close", key)
    qa.release(7, ticket)
    const another = randomUUID()
    await call("prepare", { scope }, another, { id: result.id })
    await call("ask", another, 1, "third", true)
    expect(h.approve).toHaveBeenCalledTimes(2)
    h.route = "two"
    await expect(call("ask", another, 2, "fourth", true)).rejects.toThrow()
    await call("close", another)
    await expect(call("prepare", { scope }, randomUUID(), { id: result.id })).rejects.toThrow()
    h.route = "one"
    h.projection = "v2"
    await expect(call("prepare", { scope }, randomUUID(), { id: result.id })).rejects.toThrow()
    h.account = ""
    await expect(call("list", { scope })).rejects.toThrow()
    h.account = "two"
    expect(await call("list", { scope })).toEqual([])
    await expect(call("read", { scope }, result.id)).rejects.toThrow()
    expect(h.send).toHaveBeenCalledTimes(3)
  })
  it("checks member access at approval, after restore and on revoke", async () => {
    const group = {
      kind: "bot",
      groupId: "group",
      botId: "a",
      fairText: true,
      entry: "bot-group"
    } as const
    const t = { ...ticket, token: randomUUID() }
    const target = { scope: group, recipient: "b" }
    qa.retain(7, group, adapter, t.token, "a.txt", Buffer.from("hello"))
    qa.publish(t, file, () => {})
    qa.accept([t, ticket])
    await call("prepare", target, key, { tickets: [t] })
    const result = (await call("ask", key, 1, "group", false)) as { id: string }
    expect(await call("list", { ...target, recipient: "a" })).toEqual([])
    h.member = false
    await expect(call("ask", key, 2, "again", false)).rejects.toThrow()
    await call("close", key)
    await expect(call("read", target, result.id)).rejects.toThrow()
    h.member = true
    const reordered = { ...target, scope: { ...group, botId: "b" } }
    expect(await call("list", reordered)).toHaveLength(1)
    h.archived = "a"
    expect(await call("list", reordered)).toEqual([])
    await expect(call("read", reordered, result.id)).rejects.toThrow()
    h.archived = ""
    revokeQaHistory(db, { bot: "a", group: "group" })
    expect(await call("list", target)).toEqual([])
    expect(h.send).toHaveBeenCalledTimes(1)
  })
  it("rejects stale documents, cross-window tickets and disabled QA", async () => {
    qa.accept([ticket])
    await expect(
      handlers.get("file-jobs:qa-prepare")!(
        { ...event, senderFrame: null } as IpcMainInvokeEvent,
        { scope },
        key,
        { tickets: [ticket] }
      )
    ).rejects.toThrow()
    await session()
    vi.stubEnv("CMB_DESKTOP_ATTACHMENT_QA_DISABLED", "1")
    await expect(call("ask", key, 1, "question", true)).rejects.toThrow()
    expect(h.approve).not.toHaveBeenCalled()
  })
})
