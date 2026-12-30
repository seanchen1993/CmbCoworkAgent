import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileJobAdapter } from "../file-jobs"
import type { FileAttachment } from "../../shared/file-attachment"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { endPriorDocumentAccess, initializeQaHistory } from "./history"
import { checkpointFileContext } from "../../shared/checkpoint-transcript"
import { DesktopQuestions, desktopTurnDocuments, restoreSentSource } from "./controller"
import { DeferredPreview } from "../deferred-preview"

const h = vi.hoisted(() => ({ account: "one", metadata: "{}", capability: "text" }))
vi.mock("../models/document-tools", () => ({ documentToolsFor: () => h.capability }))
let db: NativeSqliteAdapter
vi.mock("../db", () => ({ getDb: () => db }))
vi.mock("../storage", () => ({ getUserInfo: () => ({ sapId: h.account }) }))
vi.mock("../workspace-chat-image", () => ({
  captureMessageImageHistory: (_id: string, _workspace: unknown, check: () => void) => {
    const bound = JSON.parse(h.metadata).botLocalConversation
    return {
      root: null, identity: { token: "token", legacyCreatedAt: 0 },
      assertCurrent() {
        check()
        if (bound !== JSON.parse(h.metadata).botLocalConversation) throw new Error("会话已变更")
        return { metadata: h.metadata }
      }
    }
  },
  captureOrdinaryImageDraft: (_id: string, _workspace: unknown, check: () => void) => ({
    root: null,
    identity: { token: "token", legacyCreatedAt: 0 },
    assertCurrent: () => {
      check()
      if (JSON.parse(h.metadata).botLocalConversation) throw new Error("不能新建普通草稿")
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
  describe("deferred preview leases", () => {
    const pixels = { kind: "full" as const, ids: ["figure"] }
    beforeEach(() => {
      qa.publish(ticket, { ...file, deferredDocument: true }, vi.fn())
      qa.accept([ticket])
      vi.spyOn(DeferredPreview.prototype, "read").mockResolvedValue({ content: "private", truncated: false })
      vi.spyOn(DeferredPreview.prototype, "pixels").mockResolvedValue([
        { id: "figure", filename: "a", available: true, url: "private" }
      ])
      vi.spyOn(DeferredPreview.prototype, "dispose")
    })
    afterEach(() => vi.restoreAllMocks())

    it("rejects forged tickets, stale reads, unbounded pixels, and all legacy tool grants", async () => {
      expect(allocate()).toBeUndefined()
      await expect(qa.readFigures(7, ticket, pixels)).rejects.toThrow()
      expect(await qa.readDocument(7, { ...ticket, attachmentId: "other" })).toBeNull()
      expect(await qa.readDocument(6, ticket)).toBeNull()
      expect(DeferredPreview.prototype.read).not.toHaveBeenCalled()
      expect(await qa.readDocument(7, ticket)).toMatchObject({ content: "private" })
      await expect(qa.readFigures(6, ticket, pixels)).rejects.toThrow()
      await expect(qa.readFigures(7, ticket, { ...pixels, ids: ["x", "y"] })).rejects.toThrow()
      expect(DeferredPreview.prototype.pixels).not.toHaveBeenCalled()
      expect(await qa.readFigures(7, ticket, pixels)).toMatchObject([{ url: "private" }])
      const late = qa.readFigures(7, ticket, pixels)
      qa.release(7, ticket)
      await expect(late).rejects.toThrow()
      expect(DeferredPreview.prototype.dispose).toHaveBeenCalledOnce()
      expect(qa["used"]).toBe(0)
    })

    it.each(["account", "desktop", "v2", "d41", "expiry", "sweep", "draft", "dispose"])(
      "discards late content and permanently retires a lease on %s", async reason => {
        let valid = true
        qa.publish(ticket, { ...file, deferredDocument: true }, () => {
          if (!valid) throw new Error("expired")
        })
        const late = qa.readDocument(7, ticket)
        expect(DeferredPreview.prototype.read).toHaveBeenCalledOnce()
        if (reason === "account") h.account = "other"
        if (reason === "desktop") vi.stubEnv("CMB_DESKTOP_ATTACHMENT_QA_DISABLED", "1")
        if (reason === "v2") vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", "ordinary")
        if (reason === "d41") vi.stubEnv("CMB_ATTACHMENT_D41_DISABLED", "1")
        if (reason === "expiry") vi.spyOn(Date, "now").mockReturnValue(qa["drafts"].get(ticket.token)!.expires)
        if (reason === "sweep") qa.sweep(7)
        if (reason === "draft") valid = false
        if (reason === "dispose") qa.dispose()
        await expect(late).rejects.toThrow()
        h.account = "one"
        valid = true
        vi.unstubAllEnvs()
        expect(await qa.readDocument(7, ticket)).toBeNull()
        expect(DeferredPreview.prototype.dispose).toHaveBeenCalledOnce()
        expect(qa["used"]).toBe(0)
      }
    )

    it("closes only the matched preview, blocks late output and reopens the same version", async () => {
      const late = qa.readDocument(7, ticket)
      const pixelsInFlight = qa.readFigures(7, ticket, pixels)
      qa.closePreview(6, ticket)
      qa.closePreview(7, { ...ticket, attempt: 2 })
      expect(DeferredPreview.prototype.dispose).not.toHaveBeenCalled()
      qa.closePreview(7, ticket)
      qa.closePreview(7, ticket)
      expect(DeferredPreview.prototype.dispose).toHaveBeenCalledOnce()
      expect(qa["used"]).toBe(file.size)
      const reopened = qa.readDocument(7, ticket)
      await expect(late).rejects.toThrow()
      await expect(pixelsInFlight).rejects.toThrow()
      expect(await reopened).toMatchObject({ content: "private" })
      const reads = vi.mocked(DeferredPreview.prototype.read).mock.contexts
      expect(reads[0]).not.toBe(reads[1])
      qa.release(7, ticket)
      expect(DeferredPreview.prototype.dispose).toHaveBeenCalledTimes(2)
    })

    it("enforces the process item and byte boundaries without evicting accepted files", async () => {
      const retain = (token: string, size: number) =>
        qa.retain(7, scope, adapter, token, "a.txt", new Uint8Array(size))
      const mib = 1024 * 1024
      const block = new Uint8Array(32 * mib)
      for (let n = 0; n < 4; n++)
        expect(qa.retain(7, scope, adapter, "block" + n, "a.txt",
          n === 0 ? block.subarray(file.size) : block)).toBe(true)
      expect(qa["used"]).toBe(128 * mib)
      expect(retain("excess", 1)).toBeUndefined()
      for (let n = 0; n < 4; n++) qa.rollback("block" + n)
      for (let i = 1; i < 512; i++) expect(retain(String(i), 1)).toBe(true)
      expect(retain("overflow", 1)).toBeUndefined()
      expect(await qa.readDocument(7, ticket)).toMatchObject({ content: "private" })
      qa.sweep(7)
      expect(qa["used"]).toBe(0)
      expect(retain("retry", 1)).toBe(true)
    })
  })
  describe("on-demand delivery", () => {
    const key = randomUUID()
    const send = (route = "r", messageId = "m", direct: Partial<FileAttachment> = {}) => desktopTurnDocuments({
      ...turn, messageId,
      delivery: {
        modelId: "mock", mode: "text", capability: "vision", version: 1, omittedImages: 0,
        routeFingerprint: "r"
      },
      files: [{ ...file, onDemand: true, inlineKey: key, deferredRoute: route,
        selection: { ...file.selection!, inline: true } },
        { ...file, attachmentId: "short", content: "small", ...direct }],
      parts: [{ type: "attachment", attachmentId: "short" }, { type: "attachment", attachmentId: "123" }]
    })
    const preview = (position = 2, name = "a.txt", input = "hello") =>
      restoreSentSource("t", "m", position, name, () => {}, async () => Buffer.from(input))
    const confirm = () => db.run("UPDATE chat_image_messages SET images_json=?", [
      JSON.stringify({ submissionId: "m", deliveryStatus: "confirmed",
        attachmentDelivery: { routeFingerprint: "r" } })
    ])
    beforeEach(() => {
      h.capability = "text"
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
      qa.publish(ticket, { ...file, embeddedImageCount: undefined, deferredDocument: true }, vi.fn())
      qa.accept([ticket])
      qa.bind(new Map([[file.draftTextToken!, key]]))
    })

    it.each(["ordinary", "project", "feature"] as const)(
      "reopens only the exact %s checkpoint directory after restart", async entry => {
        h.metadata = JSON.stringify(entry === "feature" ? { harnessFeature: { projectId: "p", slug: "a" } } :
          entry === "project" ? { harnessProjectSession: true } : {})
        qa.rollback(ticket.token)
        qa.retain(7, { ...scope, entry }, adapter, ticket.token, "a.txt", Buffer.from("hello"))
        qa.publish(ticket, { ...file, embeddedImageCount: undefined, deferredDocument: true }, vi.fn())
        qa.accept([ticket])
        qa.bind(new Map([[file.draftTextToken!, key]]))
        const current = await send("r", "m", { deferredDelivery: "batch" })
        const additional_kwargs = { cmb_file_context: current?.directoryKey }
        const checkpoint = { channel_values: { messages: [
          { type: "human", id: "followup", content: "附件里有哪些内容？", additional_kwargs }
        ] } }
        const directoryKey = checkpointFileContext(checkpoint, "followup")
        expect(directoryKey).toMatch(/^[a-f0-9]{64}$/)
        expect(checkpointFileContext(checkpoint, "other")).toBeUndefined()
        const resume = { directoryKey }
        expect(await desktopTurnDocuments({ ...turn, resume })).toBeUndefined()
        confirm()
        qa.dispose()
        qa = new DesktopQuestions(ipc, () => window, () => adapter)
        for (const scope of [resume, { submission: "m" }, { ...resume, submission: "m" }]) {
          const restored = await desktopTurnDocuments({ ...turn, owner: 23, resume: scope })
          expect(restored?.files).toEqual(current?.files)
          expect(Buffer.from(await restored!.authorizedOriginal!(2, new AbortController().signal)).toString()).toBe("hello")
          await expect(restored!.authorizedOriginal!(1, new AbortController().signal)).rejects.toThrow()
        }
        expect(await desktopTurnDocuments({ ...turn, resume: { ...resume, submission: "other" } })).toBeUndefined()
        expect(await desktopTurnDocuments({ ...turn, resume: { directoryKey: "a".repeat(64) } })).toBeUndefined()
        expect(await desktopTurnDocuments({ ...turn, resume, routeFingerprint: "other" })).toBeUndefined()
        const live = await desktopTurnDocuments({ ...turn, resume })
        mark("rejected")
        expect(live?.assertCurrent).toThrow()
        expect(await desktopTurnDocuments({ ...turn, resume })).toBeUndefined()
      })

    it.each([{}, {truncated: true}, {fileInfoOnly: true}] as const)(
      "grants only the retained original alongside complete direct text (%o)", async extra => {
        const current = await send("r", "m", {deferredDelivery: "batch", ...extra})
        confirm()
        const resumed = await qa.documents(turn)
        const complete = !Object.keys(extra).length
        for (const docs of [current, resumed]) {
          expect(docs?.files.map(f => f.position)).toEqual([2])
          expect(docs?.incompleteBatch).toBe(!complete)
          expect(!!docs?.hasDirectText).toBe(complete)
          const load = (n: number) => docs!.authorizedOriginal!(n, new AbortController().signal)
          await expect(load(1)).rejects.toThrow()
          if (complete) expect(Buffer.from(await load(2)).toString()).toBe("hello")
          else await expect(load(2)).rejects.toThrow()
        }
      }
    )

    it.each([false, true])("reserves trailing slots across restart and rechecks deletion (image=%s)", async image => {
      const first = await send()
      confirm()
      const [old] = await call("list", { scope }) as { id: string }[]
      db.run("INSERT INTO chat_image_messages VALUES('t', ?)", [
        JSON.stringify({ submissionId: "second", deliveryStatus: "pending" })
      ])
      const next = { ...ticket, token: randomUUID() }
      qa.retain(7, scope, adapter, next.token, file.filename, Buffer.from("world"))
      qa.publish(next, { ...file, embeddedImageCount: undefined, deferredDocument: true }, vi.fn())
      qa.accept([next])
      qa.bind(new Map([[file.draftTextToken!, key]]))
      const uploaded = await qa.documents({
        ...turn, messageId: "second",
        delivery: { modelId: "mock", mode: "text", capability: "vision", version: 1,
          omittedImages: 0, routeFingerprint: "r" },
        files: [{ ...file, onDemand: true, inlineKey: key, deferredRoute: "r",
          selection: { ...file.selection!, inline: true } },
          { ...file, attachmentId: "trailing", content: "direct",
            image: image ? { id: "one", filename: "a.png", width: 2, height: 2 } : undefined }],
        parts: [{ type: "attachment", attachmentId: "123" },
          { type: "attachment", attachmentId: "trailing" }]
      })
      expect(uploaded?.files).toMatchObject([
        { name: "a.txt", batch: 0, position: 1 }, { name: "a.txt", batch: 1, position: 3 }
      ])
      expect(uploaded?.files[1].reference).toBe(first?.files[0].reference)
      expect(new Set(uploaded?.files.map(f => f.reference)).size).toBe(2)
      db.run("UPDATE chat_image_messages SET images_json=json_set(images_json,'$.deliveryStatus','confirmed')")
      qa.dispose()
      qa = new DesktopQuestions(ipc, () => window, () => adapter)
      const resumed = await qa.documents(turn)
      expect(resumed?.files).toEqual(uploaded?.files)
      const resume = { directoryKey: uploaded?.directoryKey }
      expect((await desktopTurnDocuments({ ...turn, resume }))?.files).toEqual(uploaded?.files)
      expect(await desktopTurnDocuments({ ...turn, resume: { directoryKey: first?.directoryKey } })).toBeUndefined()
      expect(await qa.documents({ ...turn, modelId: "another" })).toBeUndefined()
      const change = (status: string) => db.run(
        "UPDATE chat_image_messages SET images_json=json_set(images_json,'$.deliveryStatus',?) WHERE rowid=1", [status])
      change("failed")
      expect(await desktopTurnDocuments({ ...turn, resume })).toBeUndefined()
      expect(resumed?.assertCurrent).toThrow()
      expect((await qa.documents(turn))?.files).toHaveLength(1)
      change("confirmed")
      const live = await qa.documents(turn)
      expect(live?.files).toHaveLength(2)
      await call("remove", { scope }, old.id)
      expect(live?.assertCurrent).toThrow()
      expect((await qa.documents(turn))?.files).toHaveLength(1)
    })

    it("opens 64 batches by metadata alone and excludes expired or mismatched grants", async () => {
      await send()
      confirm()
      db.run("CREATE UNIQUE INDEX by_submission ON chat_image_messages(thread_id, json_extract(images_json,'$.submissionId'))")
      for (let n = 1; n < 64; n++) {
        const messageId = "upload" + n
        db.run("INSERT INTO chat_image_messages VALUES('t', ?)", [
          JSON.stringify({ submissionId: messageId, deliveryStatus: "pending" })
        ])
        const next = { ...ticket, token: randomUUID() }
        qa.retain(7, scope, adapter, next.token, file.filename, Buffer.from("hello"))
        qa.publish(next, { ...file, embeddedImageCount: undefined, deferredDocument: true }, vi.fn())
        qa.accept([next])
        qa.bind(new Map([[file.draftTextToken!, key]]))
        await send("r", messageId)
        db.run("UPDATE chat_image_messages SET images_json=json_set(images_json,'$.deliveryStatus','confirmed') WHERE rowid=?", [n + 1])
      }
      const read = vi.spyOn(db, "exec")
      const times: number[] = []
      for (let n = 0; n < 20; n++) {
        const start = performance.now()
        const docs = await qa.documents(turn)
        docs?.assertCurrent()
        times.push(performance.now() - start)
        expect(docs?.files).toHaveLength(64)
        expect(new Set(docs?.files.map(f => f.position)).size).toBe(64)
      }
      expect(read.mock.calls.some(([sql]) => sql.includes("attachment_qa_chunks"))).toBe(false)
      read.mockRestore()
      if (process.env.CMB_READER_STRESS) {
        times.sort((a, b) => a - b)
        console.log("SESSION_DIRECTORY_MS", { batches: 64, p50: times[9], p95: times[18] })
      }
      db.run("UPDATE attachment_qa SET expires=0 WHERE rowid=1")
      db.run("UPDATE attachment_qa SET seal=json_set(seal,'$.route','other') WHERE rowid=2")
      db.run("UPDATE attachment_qa SET seal=json_set(seal,'$.version','obsolete') WHERE rowid=3")
      db.run("UPDATE attachment_qa SET info=json_remove(info,'$.messageId') WHERE rowid=4")
      expect((await qa.documents(turn))?.files).toHaveLength(60)
    })

    it("previews only a live pending original without granting follow-up access", async () => {
      let active = true
      const read = () => restoreSentSource("t", "m", 2, "a.txt", () => {},
        async () => Buffer.from("hello"), () => active)
      const markReceipt = (status?: string) => db.run("UPDATE chat_image_messages SET images_json=?", [
        JSON.stringify({ submissionId: "m", deliveryStatus: status, attachmentDelivery: { routeFingerprint: "r" } })
      ])
      markReceipt()
      const early = read()
      await send()
      const opened = await early
      markReceipt("pending")
      opened.check()
      await expect(preview()).rejects.toThrow()
      expect(await qa.documents(turn)).toBeUndefined()
      active = false
      expect(opened.check).toThrow()
      active = true
      markReceipt("rejected")
      expect(opened.check).toThrow()
      await expect(read()).rejects.toThrow()
      confirm()
      active = false
      opened.check()
    })

    it("allows an ordinary sent preview while linked but invalidates it on ownership changes", async () => {
      await send()
      confirm()
      const original = await preview()
      h.metadata = JSON.stringify({ botLocalConversation: true, botWorkOrigin: "existing" })
      expect(original.check).toThrow()
      const linked = await preview()
      expect(Buffer.from(linked.bytes).toString()).toBe("hello")
      h.metadata = "{}"
      expect(linked.check).toThrow()
      await expect(preview()).resolves.toMatchObject({ bytes: Buffer.from("hello") })
    })

    it("restores a confirmed source at its real position after restart, independent of model access", async () => {
      const first = await send()
      expect(first?.vision).toBe(false)
      expect(first?.files).toMatchObject([{ size: 5, name: "a.txt", imageCount: 0, unscanned: true, position: 2 }])
      expect(await qa.documents(turn)).toBeUndefined()
      await expect(preview()).rejects.toThrow()
      confirm()
      qa.dispose()
      qa = new DesktopQuestions(ipc, () => window, () => adapter)
      expect((await qa.documents(turn))?.files).toEqual(first?.files)
      await expect(preview(1)).rejects.toThrow()
      await expect(preview(2, "other")).rejects.toThrow()
      await expect(preview(2, "a.txt", "other")).rejects.toThrow()
      const opened = await preview()
      expect(Buffer.from(opened.bytes).toString()).toBe("hello")
      h.account = "other"
      expect(opened.check).toThrow()
      await expect(preview()).rejects.toThrow()
      h.account = "one"
      expect(opened.check).toThrow()
      endPriorDocumentAccess(db, "t")
      expect(await qa.documents(turn)).toBeUndefined()
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "0")
      const previous = await preview()
      expect(Buffer.from(previous.bytes).toString()).toBe("hello")
      const [item] = await call("list", { scope }) as { id: string }[]
      await call("remove", { scope }, item.id)
      expect(previous.check).toThrow()
      await expect(preview()).rejects.toThrow()
    })

    it("binds history to project identity including the feature within the same project", async () => {
      h.metadata = JSON.stringify({ harnessFeature: { projectId: "project", slug: "a" } })
      const featureScope = { ...scope, entry: "feature" as const }
      qa.rollback(ticket.token)
      qa.retain(7, featureScope, adapter, ticket.token, "a.txt", Buffer.from("hello"))
      qa.publish(ticket, { ...file, embeddedImageCount: undefined, deferredDocument: true }, vi.fn())
      qa.accept([ticket])
      qa.bind(new Map([[file.draftTextToken!, key]]))
      const current = await send()
      confirm()
      expect((await preview()).bytes.length).toBe(5)
      const [record] = await call("list", { scope: featureScope }) as { id: string }[]
      expect(record).not.toHaveProperty("entries")
      expect(record).not.toHaveProperty("previewSubmission")
      h.metadata = JSON.stringify({ harnessFeature: { projectId: "project", slug: "b" } })
      expect(await call("list", { scope: featureScope })).toEqual([])
      await expect(call("read", { scope: featureScope }, record.id)).rejects.toThrow()
      await expect(call("remove", { scope: featureScope }, record.id)).rejects.toThrow()
      expect(current?.assertCurrent).toThrow()
      await expect(qa.documents(turn)).rejects.toThrow()
      await expect(preview()).rejects.toThrow()
      h.metadata = JSON.stringify({ harnessFeature: { projectId: "project", slug: "a" } })
      // A revoked in-flight grant stays revoked. A retained confirmed source
      // in its original domain can issue a fresh grant, just as after restart.
      expect(current?.assertCurrent).toThrow()
      const fresh = await qa.documents(turn)
      expect(fresh).toBeDefined()
      fresh!.assertCurrent()
      await call("remove", { scope: featureScope }, record.id)
      expect(fresh!.assertCurrent).toThrow()
      h.metadata = JSON.stringify({ harnessFeature: { projectId: "project", slug: "b" } })
      h.metadata = JSON.stringify({ harnessFeature: { projectId: "project", slug: "a" } })
      expect(await qa.documents(turn)).toBeUndefined()
      await expect(preview()).rejects.toThrow()
    })

    it("refuses stale grants and tools, never publishes a revoked pending submission", async () => {
      await expect(send("stale")).rejects.toThrow()
      h.capability = "none"
      await expect(send()).rejects.toThrow()
      h.capability = "image"
      const pending = send()
      qa.discardPending(7, [key])
      await expect(pending).rejects.toThrow()
      expect(await call("list", { scope })).toEqual([])
      expect(db.exec("SELECT count(*) FROM attachment_qa_chunks")[0].values).toEqual([[0]])
      qa.bind(new Map([[file.draftTextToken!, key]]))
      const doc = await send()
      expect(doc?.vision).toBe(true)
      confirm()
      h.capability = "text"
      expect(doc?.assertCurrent).toThrow()
      await expect(qa.documents(turn)).rejects.toThrow()
      h.capability = "image"
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "0")
      await expect(qa.documents(turn)).rejects.toThrow()
      expect((await preview()).bytes.length).toBe(5)
    })
  })

  it("checks capacity before binding so the same draft can be retried", async () => {
    qa.accept([ticket])
    db.run("INSERT INTO attachment_qa(id,domain,thread,expires,size,info,seal,manifest,published) VALUES(?,?,?,?,?,?,?,?,1)",
      ["full", "other", "other", Date.now() + 60000, 2 ** 31, "{}", "{}", "[]"])
    expect(allocate).toThrow("2 GiB")
    db.run("DELETE FROM attachment_qa WHERE id='full'")
    const key = allocate()!
    expect(await submit(key)).toBeDefined()
  })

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
  it("exposes only archive operations, authorizes a signed matching import, and stores no second transcript", async () => {
    expect([...handlers.keys()].sort()).toEqual(
      ["list", "read", "release", "remove"].map((k) => "file-jobs:qa-" + k)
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
    const [info] = (await call("list", { scope })) as { id: string }[]
    expect(await call("read", { scope }, info.id)).toMatchObject({ inline: true, turns: [] })
    await call("remove", { scope }, info.id)
    expect(() => restored?.assertCurrent()).toThrow()
    expect(await qa.documents(turn)).toBeUndefined()
  })
  it("restores original figure positions for a follow-up after restart", async () => {
    const wordDrawingOrder = [null, "EMF", null] satisfies FileAttachment["wordDrawingOrder"]
    qa.publish(ticket, { ...file, embeddedImageCount: 2, wordDrawingOrder }, vi.fn())
    qa.accept([ticket])
    expect((await submit(allocate()))?.files[0].wordDrawingOrder).toEqual(wordDrawingOrder)
    mark("confirmed")
    qa.dispose()
    qa = new DesktopQuestions(ipc, () => window, () => adapter)
    expect((await qa.documents(turn))?.files[0].wordDrawingOrder).toEqual(wordDrawingOrder)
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
