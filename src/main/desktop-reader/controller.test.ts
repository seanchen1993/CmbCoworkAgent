import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileJobAdapter } from "../file-jobs"
import type { FileAttachment } from "../../shared/file-attachment"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { endPriorDocumentAccess, initializeQaHistory } from "./history"
import { DesktopQuestions } from "./controller"
import { issueCitationSource } from "./citations"

const h = vi.hoisted(() => ({ account: "one", metadata: "{}" }))
let db: NativeSqliteAdapter
vi.mock("../db", () => ({ getDb: () => db }))
vi.mock("../storage", () => ({ getUserInfo: () => ({ sapId: h.account }) }))
vi.mock("../workspace-chat-image", () => ({
  captureOrdinaryImageDraft: (_id: string, _workspace: unknown, check: () => void) => ({
    root: null,
    identity: { token: "token", legacyCreatedAt: 0 },
    assertCurrent: () => {
      check()
      return { metadata: h.metadata }
    }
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
const ticket = { token: randomUUID(), attempt: 1, attachmentId: "123" }
const adapter = {
  receiptOwner: {
    threadId: "t",
    workspacePath: null,
    incarnation: { token: "token", legacyCreatedAt: 0 }
  },
  assertCurrent: () => {}
} as unknown as FileJobAdapter
const file = {
  size: 5,
  filename: "a.txt",
  attachmentId: "123",
  draftTextToken: randomUUID(),
  selection: { entry: "ordinary", text: "auto", figures: [] },
  embeddedImageCount: 14
} as unknown as FileAttachment
let qa: DesktopQuestions
const turn = { owner: 7, threadId: "t", modelId: "mock", routeFingerprint: "r", check: () => {} }
const mark = (status: string) =>
  db.run("UPDATE chat_image_messages SET images_json=?", [
    JSON.stringify({ submissionId: "m", deliveryStatus: status })
  ])
function allocate() {
  const keys = qa.allocate(7, scope, adapter, [file], [ticket])
  qa.bind(keys)
  return keys?.get(file.draftTextToken!)
}
function submit(key?: string) {
  return qa.documents({
    ...turn,
    messageId: "m",
    delivery: {
      modelId: "mock",
      mode: "text",
      capability: "vision",
      version: 1,
      omittedImages: 0,
      routeFingerprint: "r"
    },
    files: [{ ...file, inlineKey: key, selection: { ...file.selection!, inline: true } }],
    parts: [{ type: "attachment", attachmentId: "123" }]
  })
}
beforeEach(() => {
  h.account = "one"
  h.metadata = "{}"
  db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  db.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
  db.run("CREATE TABLE chat_image_messages(thread_id TEXT,images_json TEXT)")
  db.run("INSERT INTO chat_image_messages VALUES('t', '{}')")
  mark("pending")
  initializeQaHistory(db)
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
describe("ordinary chat attachments", () => {
  it("never reserves an original before the projected files pass validation", () => {
    qa.accept([ticket])
    expect(qa.allocate(7, scope, adapter, [file], [ticket])?.size).toBe(1)
    qa.release(7, ticket)
    expect(qa["used"]).toBe(0)
  })
  it.each([true, false])(
    "returns pending capacity on cancellation, removal first=%s",
    async (early) => {
      qa.accept([ticket])
      const key = allocate()!
      if (early) qa.release(7, ticket)
      qa.discardPending(7, [key])
      await expect(submit(key)).rejects.toThrow()
      if (!early) {
        const retry = allocate()!
        expect(retry).toBeTruthy()
        expect(retry).not.toBe(key)
        qa.discardPending(7, [retry])
        qa.release(7, ticket)
      }
      expect(qa["used"]).toBe(0)
    }
  )
  it("keeps queued originals after draft images are released but discards removed queue entries", async () => {
    let draft = true
    qa.publish(ticket, file, () => {
      if (!draft) throw new Error("draft images released")
    })
    qa.accept([ticket])
    const key = allocate()!
    qa.release(7, ticket)
    draft = false
    qa.sweep()
    qa.discardPending(9, [key])
    expect((await submit(key))?.files[0].imageCount).toBe(14)
    mark("confirmed")
    endPriorDocumentAccess(db, "t")
    expect(await qa.documents(turn)).toBeUndefined()
    expect(await call("list", { scope })).toHaveLength(1)
  })
  it("drops the queued original on explicit removal", async () => {
    qa.accept([ticket])
    const key = allocate()!
    qa.discardPending(7, [key])
    await expect(submit(key)).rejects.toThrow()
    expect(await call("list", { scope })).toEqual([])
  })
  it("exposes only archive and citation operations, authorizes a signed matching import, and stores no second transcript", async () => {
    expect([...handlers.keys()].sort()).toEqual(
      ["citation", "list", "read", "release", "remove"].map((k) => "file-jobs:qa-" + k)
    )
    expect(allocate()).toBeUndefined()
    qa.accept([ticket])
    expect(qa.allocate(9, scope, adapter, [file], [ticket])?.size).toBe(0)
    expect(
      qa.allocate(7, scope, adapter, [{ ...file, draftTextToken: randomUUID() }], [ticket])?.size
    ).toBe(0)
    expect(
      qa.allocate(
        7,
        scope,
        adapter,
        [{ ...file, selection: { ...file.selection!, text: "head" } }],
        [ticket]
      )
    ).toBeUndefined()
    expect(
      qa.allocate(7, { ...scope, previewOnly: true }, adapter, [file], [ticket])
    ).toBeUndefined()
    const key = allocate()
    qa.release(7, ticket)
    const doc = await submit(key)
    expect(doc?.files).toEqual([{ name: "a.txt", imageCount: 14, position: 1 }])
    expect(await qa.documents(turn)).toBeUndefined()
    mark("confirmed")
    qa.dispose()
    qa = new DesktopQuestions(
      ipc,
      () => window,
      () => adapter
    )
    const restored = await qa.documents(turn)
    expect(restored?.vision).toBe(true)
    const cite = issueCitationSource(restored!)!
    cite.include(1, 1, 1)
    const [info] = (await call("list", { scope })) as { id: string }[]
    expect(await call("read", { scope }, info.id)).toMatchObject({ inline: true, turns: [] })
    await call("remove", { scope }, info.id)
    expect(() => restored?.assertCurrent()).toThrow()
    await expect(call("citation", "t", cite.prefix + "1-1")).rejects.toThrow()
    expect(await qa.documents(turn)).toBeUndefined()
  })
  it("rejects wrong routes and stops access after a later submission, account change or rejection", async () => {
    qa.accept([ticket])
    const doc = await submit(allocate())
    expect(doc).toBeDefined()
    mark("rejected")
    expect(() => doc!.assertCurrent()).toThrow()
    expect(await qa.documents(turn)).toBeUndefined()
    mark("confirmed")
    await expect(qa.documents({ ...turn, routeFingerprint: "new" })).rejects.toThrow()
    h.account = "two"
    expect(await qa.documents(turn)).toBeUndefined()
    expect(() => doc!.assertCurrent()).toThrow()
    h.account = "one"
    h.metadata = JSON.stringify({ harnessProjectSession: true })
    expect(() => doc!.assertCurrent()).toThrow()
    h.metadata = "{}"
    db.run("INSERT INTO chat_image_messages VALUES('t',?)", [
      JSON.stringify({ submissionId: "next", deliveryStatus: "confirmed" })
    ])
    expect(await qa.documents(turn)).toBeUndefined()
    expect(() => doc!.assertCurrent()).toThrow()
  })
  it("rejects revoked, mismatched or expired versions", async () => {
    qa.accept([ticket])
    await expect(submit(randomUUID())).rejects.toThrow()
    qa.sweep(7)
    expect(allocate()).toBeUndefined()
    expect(await call("list", { scope })).toEqual([])
  })
})
