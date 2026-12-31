import { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"
import { NativeSqliteAdapter } from "./db/native-sqlite-adapter"
import { beginPendingFileJob, initializeFileJobReceipts, matchFileJobHandoffs, recordFileJobHandoffs } from "./db/file-job-receipts"
import type { DraftSearchResult, FileJobTicket } from "../shared/file-jobs"
import { EventEmitter } from "node:events"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as capabilities from "./models/document-tools"
import { mixedWordDrawings, visualDocx, visualXlsx } from "../../tests/support/document-attachment-fixtures.mjs"
import { initializeDraftSelection } from "../renderer/src/lib/draft-selection"
import { botAttachmentSelections } from "../shared/attachment-selection"
import { selectedBotFiles } from "./bots/attachment-delivery"
import { inputAttachmentHash } from "./bots/input-files"
import * as images from "./chat-images"
import { getFileAttachmentParserClient } from "./file-attachment-parser/client"
import { parseFileBytes } from "./file-parser"
import * as delivery from "./ordinary-attachment-delivery"
import * as storage from "./storage"
import * as workspace from "./workspace-chat-image"
import { initializeQaHistory } from "./desktop-reader/history"
import { DesktopQuestions } from "./desktop-reader/controller"
import { DraftDocumentSnapshots } from "./draft-document-snapshots"
import { getDraftExcerpt, isDeferredBotEnabled } from "./draft-excerpts"
import type { FileAttachment } from "../shared/file-attachment"
import { registerBotFileJobAdapter, registerFileJobs, type FileJobAdapter } from "./file-jobs"
import { trackChatDocumentNavigation } from "./ipc/chat-attachment-window"
import { readDesignAttachmentSource, releaseDesignAttachment } from "./services/design/design-attachment-store"

const { select } = vi.hoisted(() => ({ select: vi.fn() }))
vi.mock("electron", () => ({ dialog: { showOpenDialog: select } }))

const initial = { count: 0, bytes: 0, chars: 0, images: 0 }
const scope = { kind: "bot", botId: "member" }
const frame = { url: "file:///app/index.html" }
const sender = Object.assign(new EventEmitter(), { id: 42, mainFrame: frame, isDestroyed: () => false })
const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
const window = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow
const channel = new Map<string, (...args: unknown[]) => unknown>()
const invoke = async (action: string, ...args: unknown[]) => channel.get("file-jobs:" + action)!({ ...event }, ...args)
// Mirror real file drops. Explicit pathless cases use invoke instead.
const disk = new Map<string, string>()
const call = async (action: string, ...args: unknown[]) => {
  if (action === "reserve" && Array.isArray(args[1])) {
    const files = await Promise.all(args[1].map(async ({ source }) =>
      source?.kind === "bytes" && typeof source.filename === "string" &&
      source.filename === path.basename(source.filename) && ![".", ".."].includes(source.filename)
        ? path.join(await mkdtemp(path.join(root, "drop-")), source.filename) : ""))
    const jobs = await invoke(action, ...args, files) as FileJobTicket[]
    jobs.forEach((t, i) => { if (files[i]) disk.set(t.token, files[i]) })
    return jobs
  }
  if (action === "run" && args[1] instanceof ArrayBuffer) {
    const file = disk.get((args[0] as FileJobTicket)?.token)
    if (file) await writeFile(file, new Uint8Array(args[1]))
  }
  return invoke(action, ...args)
}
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
    disk.clear()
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

  describe("on-demand thread registration", () => {
    let metadata = "{}"
    const local = (entry: "ordinary" | "project" | "feature" = "ordinary") => ({
      kind: "thread", threadId: "thread", workspacePath: root, entry, fairText: true
    } as const)
    const reserve = async (filename: string, size: number, target = local()) => {
      const item = { attachmentId: crypto.randomUUID(), attempt: 1,
        source: { kind: "bytes", filename, size } }
      const [ticket] = await call("reserve", target, [item], initial) as FileJobTicket[]
      await call("activate", ticket)
      return ticket
    }
    beforeEach(() => {
      metadata = "{}"
      database.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
      initializeQaHistory(database)
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
      vi.spyOn(capabilities, "documentToolsFor").mockImplementation(id => id === "tools" ? "text" : "none")
      database.run("CREATE TABLE chat_attachment_parser_key(id INTEGER PRIMARY KEY, secret BLOB)")
      vi.spyOn(storage, "getUserInfo").mockReturnValue(null)
      vi.spyOn(workspace, "captureOrdinaryImageDraft").mockReturnValue({
        root, identity: adapter.receiptOwner.incarnation, assertCurrent: vi.fn(() => {
          if (!allowed) throw new Error("workspace changed")
          return { metadata }
        }) as unknown as ReturnType<typeof workspace.captureOrdinaryImageDraft>["assertCurrent"]
      })
      vi.spyOn(delivery, "ordinaryAttachmentTextBudget").mockResolvedValue({ chars: 0, textOnly: true })
      vi.spyOn(getFileAttachmentParserClient(), "parse").mockRejectedValue(new Error("unexpected parse"))
      vi.spyOn(getFileAttachmentParserClient("preview"), "parse").mockImplementation(
        async (source, _limit, _key, _pixels, _signal, preview) => {
          const content = new TextDecoder().decode(source.bytes)
          preview?.({ content, truncated: false })
          return { filename: source.fileName, size: source.bytes.byteLength,
            mimeType: "text/plain", filePath: "", content, truncated: false }
        }
      )
    })
    afterEach(() => {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    })

    it("revokes both the picker and a retained draft across an unobserved account round trip", async () => {
      const { resolveSidebarSession } = await import("./services/sidebar-session")
      const filePath = path.join(root, "draft.txt")
      await writeFile(filePath, "hello")
      select.mockResolvedValue({ canceled: false, filePaths: [filePath] })
      const { files } = await call("select", local()) as { files: { filePath: string; grant: string }[] }
      const items = [{ attachmentId: "login", attempt: 1, source: { kind: "selected", ...files[0] } }]
      const t = await reserve("unopened.txt", 5)
      await call("run", t, new TextEncoder().encode("draft").buffer)
      await call("accept", t)
      resolveSidebarSession({ sapId: "12345678" })
      resolveSidebarSession(null)
      await expect(call("reserve", local(), items, initial)).rejects.toThrow("变更")
      await expect(call("read-document", t)).rejects.toThrow("变更")
      expect(await call("read-document", t)).toBeNull()
      expect(getFileAttachmentParserClient("preview").parse).not.toHaveBeenCalled()
    })

    it("pins the registration policy and rejects forged preview and fair-text options", async () => {
      const filePath = path.join(root, "r1.docx")
      await writeFile(filePath, "PK-RETAIN")
      select.mockResolvedValue({ canceled: false, filePaths: [filePath] })
      const { files } = await call("select", local()) as { files: { filePath: string; grant: string }[] }
      const items = [{ attachmentId: "r1", attempt: 1, source: { kind: "selected", ...files[0] } }]
      for (const flags of [{ previewOnly: true }, { fairText: "true" }, { fairText: 1 }]) {
        const forged = { ...local(), ...flags }
        await expect(call("select", forged)).rejects.toThrow("注册参数")
        await expect(call("reserve", forged, items, initial)).rejects.toThrow("注册参数")
      }
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "0")
      await expect(call("reserve", local(), items, initial)).rejects.toThrow("选择已失效")
      expect(getFileAttachmentParserClient().parse).not.toHaveBeenCalled()
    })

    it.each(["ordinary", "project", "feature"] as const)(
      "retains and seals %s documents without parsing, sending or disclosing bytes", async entry => {
        metadata = JSON.stringify(entry === "feature" ? { harnessFeature: { projectId: "p", slug: "a" } }
          : entry === "project" ? { harnessProjectSession: { projectId: "p", kind: "chat" } } : {})
        const target = local(entry)
        const files: FileAttachment[] = []
        const tickets: FileJobTicket[] = []
        for (const filename of ["a.docx", "b.xlsx", "c.xls", "d.pptx", "e.pdf", "f.txt", "code"]) {
          const header = filename.endsWith(".pdf") ? "%PDF-" : /\.(docx|pptx|xlsx?)$/.test(filename)
            ? "PK\x03\x04" : ""
          const bytes = new TextEncoder().encode(header + "PRIVATE_🌐")
          const ticket = await reserve(filename, bytes.length, target)
          const file = initializeDraftSelection(await call("run", ticket, bytes.buffer, 0) as FileAttachment, target)
          expect(file).toMatchObject({ deferredDocument: true, filePath: "", content: "",
            truncated: false, textSource: { firstAuthorOffset: null }, fairText: true,
            selection: { entry, text: "auto", figures: [] }, draftTextToken: expect.any(String),
            sourceSeal: expect.stringMatching(/^[a-f0-9]{64}$/) })
          expect(file.inlineAvailable).toBeUndefined()
          expect(file.embeddedImageCount).toBeUndefined()
          expect(await call("read-document", ticket)).toBeNull()
          await call("accept", ticket, true)
          bytes.fill(0)
          files.push(file)
          tickets.push(ticket)
        }
        const preview = { ...target, previewOnly: true, fairText: undefined }
        expect(await call("allocate", preview, files)).toEqual(files)
        vi.mocked(delivery.ordinaryAttachmentTextBudget).mockResolvedValue({
          chars: 96_000, textOnly: true, modelId: "tools", routeFingerprint: "a".repeat(64)
        })
        const output = await call("allocate", target, files, tickets) as FileAttachment[]
        expect(output.slice(0, 5).every(file => file.onDemand && file.selection?.inline &&
          file.inlineKey && file.deferredRoute === "a".repeat(64) && !file.content &&
          !file.filePath && !file.truncated)).toBe(true)
        expect(output.slice(5).map(file => file.content)).toEqual(["PRIVATE_🌐", "PRIVATE_🌐"])
        expect(output.slice(5).every(file => !file.inlineKey)).toBe(true)
        expect(output.every(file => !file.deferredDocument && !file.draftTextToken &&
          !file.fairText && file.deferredDelivery && file.deferredRoute === "a".repeat(64) && file.sourceSeal)).toBe(true)
        await call("release-text", output.slice(0, 5).map(file => file.inlineKey))
        await expect(call("allocate", preview, [{ ...files[0], filename: "bad.docx" }])).rejects.toThrow()
        await expect(call("allocate", preview, [files[0], files[0]])).rejects.toThrow()
        await expect(call("allocate", preview, [{ ...files[0], deferredDocument: undefined }])).rejects.toThrow()
        expect(getFileAttachmentParserClient().parse).not.toHaveBeenCalled()
        expect(getFileAttachmentParserClient("preview").parse).not.toHaveBeenCalled()
        expect(JSON.stringify(files)).not.toContain("PRIVATE_")
        expect(database.exec("SELECT count(*) FROM file_job_pending")[0].values).toEqual([[0]])
        expect(database.exec("SELECT count(*) FROM file_job_handoffs")[0].values).toEqual([[files.length]])
        sender.id++
        expect(await call("read-document", tickets[0])).toBeNull()
        await expect(call("allocate", preview, files)).rejects.toThrow()
        sender.id--
        expect(await call("read-document", { ...tickets[0], attempt: 2 })).toBeNull()
        expect(await call("read-document", tickets[0])).toMatchObject({ content: "PK\x03\x04PRIVATE_🌐" })
        expect(getFileAttachmentParserClient("preview").parse).toHaveBeenCalledOnce()
        await call("close-preview", tickets[0])
        expect(await call("read-document", tickets[0])).toMatchObject({ content: "PK\x03\x04PRIVATE_🌐" })
        await call("release-document", tickets[0])
        expect(await call("read-document", tickets[0])).toBeNull()
        await expect(call("allocate", preview, files)).rejects.toThrow()
        const previous = metadata
        metadata = JSON.stringify({ harnessFeature: { projectId: "p", slug: "other" } })
        await expect(call("read-document", tickets[1])).rejects.toThrow("变更")
        metadata = previous
        expect(await call("read-document", tickets[1])).toBeNull()
        vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "0")
        await expect(call("read-document", tickets[2])).rejects.toThrow("变更")
        vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
        expect(await call("read-document", tickets[2])).toBeNull()
      }
    )

    it("keeps a pathless document usable for delivery without opening a saved preview", async () => {
      const item = { attachmentId: "bytes", attempt: 1, source: { kind: "bytes", filename: "x.txt", size: 3 } }
      const [ticket] = await invoke("reserve", local(), [item], initial) as FileJobTicket[]
      await invoke("activate", ticket)
      const file = await invoke("run", ticket, Uint8Array.of(65, 66, 67).buffer)
      await invoke("accept", ticket)
      expect(file).toMatchObject({ filename: "x.txt", deferredDocument: true })
      expect(await invoke("read-document", ticket)).toBeNull()
    })

    it("requires the original version for picker and workspace previews", async () => {
      const filePath = path.join(root, "same.txt")
      await writeFile(filePath, "original")
      select.mockResolvedValue({ canceled: false, filePaths: [filePath] })
      const { files } = await call("select", local()) as { files: { filePath: string; grant: string }[] }
      const items = [{ attachmentId: "pick", attempt: 1, source: { kind: "selected", ...files[0] } },
        { attachmentId: "workspace", attempt: 1, source: { kind: "workspace", filePath: "same.txt" } }]
      const cards: FileAttachment[] = []
      const tickets: FileJobTicket[] = []
      for (const item of items) {
        const [t] = await call("reserve", local(), [item], initial) as FileJobTicket[]
        await call("activate", t)
        const card = await call("run", t) as FileAttachment
        expect(card).toMatchObject({ filePath: "", filename: "same.txt", size: 8, content: "" })
        await call("accept", t)
        cards.push(card)
        tickets.push(t)
        expect(await call("read-document", t)).toMatchObject({ content: item === items[0] ? "original" : "replaced" })
        if (item === items[0]) await writeFile(filePath, "replaced")
        expect(await call("read-document", tickets[0])).toBeNull()
      }
      await rm(filePath)
      expect(cards[0].draftTextToken).not.toEqual(cards[1].draftTextToken)
      expect(await call("read-document", tickets[0])).toBeNull()
      expect(await call("read-document", tickets[1])).toBeNull()
      sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
      expect(await call("read-document", tickets[1])).toBeNull()
    })

    it("rejects protected drops before reserving a job, with and without a disk path", async () => {
      const retain = vi.spyOn(DesktopQuestions.prototype, "retain")
      await expect(reserve(".env", 16)).rejects.toThrow("受保护")
      for (const [filename, dropped] of [
        [".env.test", ""], ["secret.txt", path.join(root, ".ssh", "secret.txt")],
        ["note.png", path.join(root, ".aws", "note.png")]
      ]) {
        const source = { kind: "bytes", filename, size: 16 }
        const items = [{ attachmentId: crypto.randomUUID(), attempt: 1, source }]
        await expect(invoke("reserve", local(), items, initial, [dropped])).rejects.toThrow("受保护")
      }
      expect(retain).not.toHaveBeenCalled()
    })

    it("bypasses original storage for empty or opaque files and keeps the image validator", async () => {
      const retain = vi.spyOn(DesktopQuestions.prototype, "retain")
      const info: FileAttachment[] = []
      for (const [name, data] of [["old.doc", "old"], ["empty.txt", ""],
        ["archive.ts", "PK\x03\x04"], ["mystery", "abc\x00"], ["opaque", "\x01\x02"]]) {
        const bytes = new TextEncoder().encode(data)
        const t = await reserve(name, bytes.length)
        const card = await call("run", t, bytes.buffer) as FileAttachment
        expect(card).toMatchObject({ fileInfoOnly: true, content: "", filePath: "" })
        expect(card.deferredDocument).toBeUndefined()
        await call("accept", t)
        expect(await call("read-document", t)).toBeNull()
        info.push(card)
      }
      const image = vi.spyOn(images, "stageChatImage").mockRejectedValue(new Error("invalid image"))
      const t = await reserve("spoof.png", 4)
      await expect(call("run", t, new ArrayBuffer(4))).rejects.toThrow("invalid image")
      expect(image).toHaveBeenCalledOnce()
      expect(retain).not.toHaveBeenCalled()
      const bytes = Uint8Array.from([255, 254, 65, 0])
      const text = await reserve("code", bytes.length)
      const card = initializeDraftSelection(await call("run", text, bytes.buffer) as FileAttachment, local())
      expect(card.deferredDocument).toBe(true)
      await call("accept", text)
      expect(retain).toHaveBeenCalledOnce()
      const mixed = [info[0], card, ...info.slice(1)]
      expect(await call("allocate", { ...local(), previewOnly: true }, mixed)).toEqual(mixed)
      await expect(call("allocate", local(), mixed)).rejects.toThrow("核对当前模型")
      plan(0, "plain")
      await expect(call("allocate", local(), mixed)).rejects.toThrow("可用额度")
      plan(1, "plain")
      const result = await call("allocate", local(), mixed) as FileAttachment[]
      expect(result[1]).toMatchObject({ content: "A", truncated: false })
      expect(result.filter(file => file.fileInfoOnly)).toEqual(info)
      expect(getFileAttachmentParserClient().parse).not.toHaveBeenCalled()
      expect(getFileAttachmentParserClient("preview").parse).not.toHaveBeenCalled()
    })

    const add = async (filename: string, input: Buffer) => {
      const ticket = await reserve(filename, input.length)
      const file = initializeDraftSelection(
        await call("run", ticket, Uint8Array.from(input).buffer) as FileAttachment, local()
      )
      await call("accept", ticket)
      return { ticket, file }
    }
    it("opens only the bound original and cancels an in-flight read without invoking the model parser", async () => {
      const { ticket, file } = await add("viewer.txt", Buffer.from("原件 <image:3>"))
      const open = () => call("preview-original", ticket, local(), file)
      expect(await call("preview-original", undefined, local(), file)).toBeNull()
      expect(await call("preview-original", ticket, local(), { ...file, filename: "alias.txt" })).toBeNull()
      expect(await call("preview-original", { ...ticket, attempt: 2 }, local(), file)).toBeNull()
      const pending = open()
      await call("close-preview", ticket)
      expect(await pending).toBeNull()
      expect(await open()).toEqual({ text: "原件 <image:3>", truncated: false })
      await rm(disk.get(ticket.token)!)
      expect(await open()).toBeNull()
      expect(getFileAttachmentParserClient().parse).not.toHaveBeenCalled()
      expect(getFileAttachmentParserClient("preview").parse).not.toHaveBeenCalled()
    })

    const plan = (chars: number, modelId = "tools", textOnly = true) =>
      vi.mocked(delivery.ordinaryAttachmentTextBudget).mockResolvedValue({
        chars, textOnly, modelId, routeFingerprint: "b".repeat(64)
      })
    const parsePreview = () => vi.mocked(getFileAttachmentParserClient("preview").parse).mockImplementation(
      async (source, limit, _key, pixels, _signal, preview) => {
        let captured = false
        const result = await parseFileBytes(source.fileName, source.bytes, limit, pixels, false,
          undefined, source, preview && (view => { captured = true; preview(view) }))
        if (!captured) preview?.(result)
        return result
      }
    )

    it.each(["ordinary", "project", "feature"] as const)(
      "builds %s search and boundary samples only from a verified preview and sends selected text without re-parsing",
      async entry => {
        metadata = JSON.stringify(entry === "feature" ? { harnessFeature: { projectId: "p", slug: "a" } }
          : entry === "project" ? { harnessProjectSession: { projectId: "p", kind: "chat" } } : {})
        const scope = local(entry)
        const parse = parsePreview()
        plan(128)
        const marker = "SEARCH_🌐"
        const prefix = "PRIVATE_HEAD\r\n".padEnd(33 * 32768 - 3, "x")
        const bytes = new TextEncoder().encode(prefix + marker + "PRIVATE_OTHER\nPRIVATE_TAIL")
        const ticket = await reserve("long.txt", bytes.length, scope)
        const file = initializeDraftSelection(await call("run", ticket, bytes.buffer) as FileAttachment, scope)
        await call("accept", ticket)
        const find = async () => await call("search-draft", scope, file,
          { query: marker, backward: false }) as DraftSearchResult | null
        const selected = async (text: NonNullable<FileAttachment["selection"]>["text"]) =>
          (await call("allocate", scope, [{ ...file, selection: { entry, text, figures: [] } }]) as FileAttachment[])[0]
        expect(await find()).toBeNull()
        await expect(selected("tail")).rejects.toThrow("失效")
        expect(parse).not.toHaveBeenCalled()
        const snapshot = await call("read-document", ticket)
        expect(JSON.stringify(snapshot)).not.toContain(marker)
        expect(snapshot).not.toHaveProperty("excerpt")
        expect(parse.mock.calls[0][0].localExcerpt).toBe(true)
        await call("close-preview", ticket)
        const excerpt = await call("read-excerpt", scope, file)
        expect(excerpt).toMatchObject({ head: { text: "PRIVATE_HEAD" }, tail: { text: "PRIVATE_TAIL" } })
        expect(excerpt).not.toHaveProperty("search")
        expect(await call("read-excerpt", scope, { ...file, filename: "other.txt" })).toBeNull()
        sender.id++
        expect(await find()).toBeNull()
        sender.id--
        const { start, end, location } = (await find())!.hit!
        expect(start).toBe(prefix.length)
        const hit = await selected({ kind: "search", start, end })
        expect(hit).toMatchObject({ content: marker, selectionLocation: location, filePath: "" })
        expect(JSON.stringify(hit)).not.toMatch(/PRIVATE_|draftTextToken|searchIndex|inlineKey/)
        expect((await selected("head")).content).toBe("PRIVATE_HEAD")
        expect((await selected("tail")).content).toBe("PRIVATE_TAIL")
        await expect(selected({ kind: "search", start, end: end - 1 })).rejects.toThrow()
        await call("release-document", ticket)
        expect(getDraftExcerpt(file)).toBeNull()
        expect(await find()).toBeNull()
        await expect(selected("head")).rejects.toThrow()
        expect(parse).toHaveBeenCalledOnce()
      }
    )

    it("uses only authorized workbook cells after closing the deferred preview", async () => {
      const parse = parsePreview()
      plan(128)
      const { ticket, file } = await add("sheet.xlsx", visualXlsx(png))
      await call("read-document", ticket)
      await call("close-preview", ticket)
      const excerpt = await call("read-excerpt", local(), file)
      expect(excerpt).toMatchObject({ workbook: { sheets: [{ sheet: 1, name: "Report" }] } })
      const send = async (sheet: number, range: string) => (await call("allocate", local(),
        [{ ...file, selection: { ...file.selection!, text: { sheet, range } } }]) as FileAttachment[])[0]
      const cell = await send(1, "B1")
      expect(cell.content).toContain('B1 "147"')
      expect(JSON.stringify(cell)).not.toMatch(/Code|workbook|inlineKey/)
      await expect(send(1, "C1")).rejects.toThrow("范围")
      await expect(send(2, "A1")).rejects.toThrow("范围")
      await call("release-text", [file.draftTextToken])
      await expect(send(1, "B1")).rejects.toThrow("失效")
      expect(parse).toHaveBeenCalledOnce()
    })

    it("cancels an opening during the original check without cancelling a later reopen", async () => {
      const parse = parsePreview()
      const { ticket, file } = await add("close.txt", Buffer.from("allowed"))
      const first = call("read-document", ticket)
      await call("close-preview", ticket)
      expect(await first).toBeNull()
      expect(parse).not.toHaveBeenCalled()
      expect(getDraftExcerpt(file)).toBeNull()
      const stale = call("read-document", ticket)
      await call("close-preview", ticket)
      const current = call("read-document", ticket)
      expect(await stale).toBeNull()
      expect(await current).toMatchObject({ content: "allowed" })
      expect(parse).toHaveBeenCalledOnce()
      const pending = call("read-document", ticket)
      await call("release-document", ticket)
      expect(await pending).toBeNull()
      expect(getDraftExcerpt(file)).toBeNull()
    })

    it("never publishes a failed or stale excerpt, including a worker result after panel closure", async () => {
      const parse = parsePreview()
      const { ticket, file } = await add("same.txt", Buffer.from("allowed"))
      parse.mockImplementationOnce(async (source, _limit, _key, _pixels, _signal, preview) => {
        preview?.({ content: "wrong", truncated: false, excerpt: {
          parserVersion: 1, sha256: "0".repeat(64), tail: { text: "wrong", location: "1" }
        } })
        return { filename: source.fileName, content: "wrong", truncated: false, filePath: "",
          mimeType: "text/plain", size: source.bytes.byteLength }
      })
      await expect(call("read-document", ticket)).rejects.toThrow("选区")
      expect(getDraftExcerpt(file)).toBeNull()
      const waiting = Promise.withResolvers<void>()
      const done = Promise.withResolvers<void>()
      parse.mockImplementationOnce(async (source, limit, _key, pixels, _signal, preview) => {
        const result = await parseFileBytes(source.fileName, source.bytes, limit, pixels, false,
          undefined, source, preview)
        waiting.resolve()
        await done.promise
        return result
      })
      const opening = call("read-document", ticket)
      await waiting.promise
      await call("close-preview", ticket)
      done.resolve()
      await expect(opening).rejects.toThrow()
      expect(getDraftExcerpt(file)).toBeNull()
      await call("read-document", ticket)
      expect(getDraftExcerpt(file)?.tail?.text).toBe("allowed")
      const { invalidateSidebarSession } = await import("./services/sidebar-session")
      invalidateSidebarSession()
      expect(getDraftExcerpt(file)).toBeNull()
      expect(await call("read-document", ticket)).toBeNull()
    })

    it("only grants eight automatic readers after admitting complete small texts", async () => {
      const inputs: Awaited<ReturnType<typeof add>>[] = []
      for (let i = 0; i < 9; i++) inputs.push(await add("d" + i + ".pdf", Buffer.from("%PDF-")))
      const short = await add("source", Buffer.alloc(16 * 1024, 65))
      const items = [short, ...inputs]
      const allocate = async (n: number) => await call("allocate", local(),
        items.slice(0, n).map(item => item.file), items.slice(0, n).map(item => item.ticket)) as FileAttachment[]
      plan(16384)
      await expect(allocate(10)).rejects.toThrow(/d8.pdf.*8 份/)
      const result = await allocate(9)
      expect(result[0].content.length).toBe(16384)
      expect(result.filter(file => file.onDemand)).toHaveLength(8)
      await call("release-text", result.flatMap(file => file.inlineKey ? [file.inlineKey] : []))
      plan(16383)
      await expect(allocate(9)).rejects.toThrow(/d7.pdf.*8 份/)
      expect((await allocate(8)).every(file => file.onDemand)).toBe(true)
      expect(getFileAttachmentParserClient("preview").parse).not.toHaveBeenCalled()
    })

    it.each([0, 1])("rejects a legacy / deferred pair when card %i is narrowed", async index => {
      plan(96_000)
      vi.mocked(getFileAttachmentParserClient().parse).mockImplementation(
        (source, limit, _key, pixels, _signal, preview) =>
          parseFileBytes(source.fileName, source.bytes, limit, pixels, false, undefined, source, preview)
      )
      const bytes = Buffer.from("ONLY-PRIVATE")
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "0")
      const old = await add("old.txt", bytes)
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
      const items = [old, await add("renamed.txt", bytes)]
      items[index].file.selection = { entry: "ordinary", text: { start: 0, end: 4 }, figures: [] }
      await expect(call("allocate", local(), items.map(o => o.file), items.map(o => o.ticket)))
        .rejects.toThrow("旧草稿")
    })

    it.each(["bad.txt", "bad.html"])("never sends malformed %s as complete text", async name => {
      parsePreview()
      plan(96_000, "plain")
      const raw = Buffer.concat([Buffer.from("A".repeat(8192)), Buffer.from([0xf0, 0x9f])])
      const { file, ticket } = await add(name, raw)
      await expect(call("allocate", local(), [file], [ticket])).rejects.toThrow()
      const bom = await add("valid.txt", Buffer.from("\uFEFF中文和🌐", "utf16le"))
      const result = await call("allocate", local(), [bom.file], [bom.ticket])
      expect(result).toMatchObject([{ content: "中文和🌐", truncated: false }])
    })

    it("counts mixed legacy tickets after small-text delivery and preserves the old signed projection", async () => {
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "0")
      plan(96_000)
      vi.mocked(getFileAttachmentParserClient().parse).mockImplementation(
        (source, limit, _key, pixels, _signal, preview) =>
          parseFileBytes(source.fileName, source.bytes, limit, pixels, false, undefined, source, preview)
      )
      const old = await add("old.txt", Buffer.from("legacy"))
      expect(old.file.inlineAvailable).toBe(true)
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
      const inputs = [old, await add("short.ts", Buffer.from("small"))]
      for (let i = 0; i < 7; i++) inputs.push(await add(i + ".docx", Buffer.from("PK")))
      const output = await call("allocate", local(), inputs.map(item => item.file),
        inputs.map(item => item.ticket)) as FileAttachment[]
      expect(output[0]).toMatchObject({ content: "legacy", inlineKey: expect.any(String) })
      expect(output[0].onDemand).toBeUndefined()
      expect(output[1].content).toBe("small")
      expect(output.filter(file => file.inlineKey)).toHaveLength(8)
      expect(output.filter(file => file.onDemand)).toHaveLength(7)
    })

    it("delivers bounded coordinator text without minting any original-file grants", async () => {
      plan(96_000)
      const { file, ticket } = await add("simple.csv", Buffer.from("id,n\na,3"))
      await expect(call("allocate", local(), [file])).rejects.toThrow("授权")
      const direct = { ...local(), directDocumentsOnly: true }
      await expect(call("allocate", direct, [file], [ticket])).rejects.toThrow("授权")
      const [sent] = await call("allocate", direct, [file]) as FileAttachment[]
      expect(sent.content).toContain("a,3")
      expect(sent.onDemand).toBeUndefined()
      expect(sent.inlineKey).toBeUndefined()
      expect(sent.deferredRoute).toBe("b".repeat(64))
    })

    it("rejects missing or mismatched grants without parsing a container or leaking partial text", async () => {
      const a = await add("a.ts", Buffer.alloc(16385, 65))
      const b = await add("b.docx", Buffer.from("FAKE-PACKAGE"))
      plan(96_000)
      for (const tickets of [[], [{ ...a.ticket, attempt: 2 }], [b.ticket]]) {
        await expect(call("allocate", local(), [a.file], tickets)).rejects.toThrow("授权")
      }
      const output = await call("allocate", local(), [a.file, b.file], [a.ticket, b.ticket]) as FileAttachment[]
      expect(output.every(file => !file.content && file.onDemand)).toBe(true)
      await expect(call("allocate", local(), [a.file], [a.ticket])).rejects.toThrow("重复提交")
      await expect(call("allocate", local(), output, [a.ticket, b.ticket])).rejects.toThrow()
      expect(getFileAttachmentParserClient("preview").parse).not.toHaveBeenCalled()
    })

    it("requires complete direct delivery without tools and keeps selected content isolated", async () => {
      const parse = parsePreview()
      const a = await add("author.txt", Buffer.from("ONLY-HIDDEN" + "x".repeat(18000)))
      const b = await add("b.txt", Buffer.from("other"))
      const pass = (text: "none" | { start: number; end: number }) =>
        ({ ...a.file, selection: { ...a.file.selection!, text } })
      plan(64, "unknown")
      await expect(call("allocate", local(), [a.file], [a.ticket])).rejects.toThrow("正文超出当前可用额度。请分批发送或更换模型。")
      plan(96_000, "unknown")
      const [full] = await call("allocate", local(), [a.file], [a.ticket]) as FileAttachment[]
      expect(full.content).toBe("ONLY-HIDDEN" + "x".repeat(18000))
      expect(full.inlineKey).toBeUndefined()
      plan(64)
      const selected = await call("allocate", local(), [pass({ start: 0, end: 4 }), b.file],
        [a.ticket, b.ticket]) as FileAttachment[]
      expect(selected.map(file => file.content)).toEqual(["ONLY", "other"])
      expect(JSON.stringify(selected)).not.toContain("HIDDEN")
      expect(selected.every(file => !file.inlineKey && !file.onDemand && file.sourceSeal)).toBe(true)
      const duplicate = await add("renamed.txt", Buffer.from(full.content))
      await expect(call("allocate", local(), [pass("none"), duplicate.file],
        [a.ticket, duplicate.ticket])).rejects.toThrow("相同")
      parse.mockClear()
      const [info] = await call("allocate", local(), [pass("none")]) as FileAttachment[]
      expect(info).toMatchObject({ fileInfoOnly: true, content: "", sourceSeal: expect.any(String),
        selectionLocation: "仅文件名和大小", selection: { text: "none", figures: [] } })
      expect(parse).not.toHaveBeenCalled()
      await expect(call("allocate", local(), [pass({ start: 0, end: 20000 })])).rejects.toThrow()
    })

    it("delivers exact preview offsets beyond the first 96k without expanding the delivery ceiling", async () => {
      parsePreview()
      plan(12)
      const { file } = await add("large.txt", Buffer.from("hidden".repeat(20_000) + "final🌐"))
      const range = (start: number, end: number) => call("allocate", local(),
        [{ ...file, selection: { ...file.selection!, text: { start, end } } }])
      const [part] = await range(120_000, 120_007) as FileAttachment[]
      expect(part.content).toBe("final🌐")
      expect(part.inlineKey).toBeUndefined()
      await expect(range(120_000, 120_006)).rejects.toThrow()
      await expect(range(120_000, 120_008)).rejects.toThrow()
      await expect(range(0, 120_000)).rejects.toThrow()
    })

    it("stages only the requested Word object and refuses text-only routes before reading", async () => {
      const parse = parsePreview()
      const bytes = mixedWordDrawings(png, png, "small")
      const header = bytes.lastIndexOf(Buffer.from("word/media/p0.png")) - 46
      bytes.writeUInt32LE(0, header + 16)
      const { file } = await add("order.docx", bytes)
      const selected = { ...file, selection: { ...file.selection!, text: "none", figures: [3] } }
      const stage = vi.spyOn(images, "stageChatImage").mockResolvedValue({
        image: { id: crypto.randomUUID(), filename: "scan.png", width: 1, height: 1 },
        filename: "scan.png", content: "", filePath: "", size: png.length, truncated: false, mimeType: "image/webp"
      })
      plan(100)
      await expect(call("allocate", local(), [selected])).rejects.toThrow("图片")
      expect(parse).not.toHaveBeenCalled()
      plan(100, "none", false)
      const [out] = await call("allocate", local(), [selected]) as FileAttachment[]
      expect(out).toMatchObject({ content: "", documentFigureNumbers: [4],
        embeddedImages: [{ filename: "order.docx · 图 4" }] })
      expect(out.inlineKey).toBeUndefined()
      expect(JSON.stringify(out)).not.toContain("Row 1")
      expect(stage).toHaveBeenCalledOnce()
      expect(Buffer.from(stage.mock.calls[0][2])).toEqual(png)
      expect(parse.mock.calls[1][3]).toEqual({ indices: [2], count: 3, sources: [0, 1, 2] })
    })

    it("rolls back retention failure and refuses a revoked handoff without parsing", async () => {
      const bytes = new TextEncoder().encode("PRIVATE")
      const t = await reserve("x.txt", bytes.length)
      vi.spyOn(DesktopQuestions.prototype, "retain").mockReturnValueOnce(undefined)
      await expect(call("run", t, bytes.buffer)).rejects.toThrow("减少草稿附件")
      await expect(call("accept", t)).rejects.toThrow("失效")
      const next = await reserve("x.txt", bytes.length)
      await call("run", next, bytes.buffer)
      await call("release-document", next)
      await expect(call("accept", next, true)).rejects.toThrow("变更")
      expect(database.exec("SELECT count(*) FROM file_job_pending")[0].values).toEqual([[0]])
      expect(database.exec("SELECT count(*) FROM file_job_handoffs")[0].values).toEqual([[0]])
      expect(getFileAttachmentParserClient().parse).not.toHaveBeenCalled()
    })

    it("denies mislabelled entry and account changes before staging the bytes", async () => {
      await expect(reserve("x.txt", 1, local("project"))).rejects.toThrow("变更")
      const t = await reserve("x.txt", 1)
      vi.mocked(storage.getUserInfo).mockReturnValue({ sapId: "other" })
      await expect(call("run", t, new ArrayBuffer(1))).rejects.toThrow("变更")
      expect(await call("read-document", t)).toBeNull()
    })

    it("keeps the old parser when desktop reading is disabled", async () => {
      vi.stubEnv("CMB_DESKTOP_ATTACHMENT_QA_DISABLED", "1")
      const t = await reserve("legacy.txt", 4)
      await expect(call("run", t, new ArrayBuffer(4))).rejects.toThrow("unexpected parse")
      expect(getFileAttachmentParserClient().parse).toHaveBeenCalledOnce()
    })
  })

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
        expect(file.previewOrigin).toMatch(/^[a-f0-9]{64}$/)
        const changed = { ...file, previewOrigin: "0".repeat(64) }
        await expect(call("allocate", local, [changed])).rejects.toThrow("版本或来源")
        expect(await call("preview-original", undefined, local, changed)).toBeNull()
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
    const pending = call("read-document", first)
    valid = false
    expect(await pending).toBeNull()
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
    const parseDesignFile = vi.spyOn(getFileAttachmentParserClient(), "parse")
    try {
      const item = { attachmentId: "design-job-attachment", attempt: 1,
        source: { kind: "bytes" as const, filename: "brief.txt", size: bytes.byteLength } }
      const [ticket] = await call("reserve", designScope, [item], initial) as FileJobTicket[]
      await call("activate", ticket)
      parseDesignFile.mockImplementationOnce(async (source) => {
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
      expect(database.exec("SELECT COUNT(*) FROM file_job_origins")[0].values[0][0]).toBe(0)
      await releaseDesignAttachment({ kind: "design", id: designScope.designSessionId }, item.attachmentId)

      const zero = { attachmentId: "design-zero-quota", attempt: 1,
        source: { kind: "bytes" as const, filename: "brief.txt", size: bytes.byteLength } }
      const [zeroTicket] = await call("reserve", designScope, [zero], initial) as FileJobTicket[]
      await call("activate", zeroTicket)
      await expect(call("run", zeroTicket, bytes.buffer, 0)).rejects.toThrow("附件正文额度已用尽")
    } finally {
      parseDesignFile.mockRestore()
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

  it("requires the enabled Bot entry and the eventual owner before preparing on demand", () => {
    const names = ["CMB_ATTACHMENT_ON_DEMAND", "CMB_ATTACHMENT_D41_DISABLED",
      "CMB_ATTACHMENT_V2_DISABLED", "CMB_DESKTOP_ATTACHMENT_QA_DISABLED"]
    const before = names.map(key => process.env[key])
    try {
      for (const key of names) delete process.env[key]
      const local = { kind: "bot", botId: "bot", fairText: true, entry: "bot-new" } as const
      expect(isDeferredBotEnabled(local)).toBe(false)
      process.env.CMB_ATTACHMENT_ON_DEMAND = "1"
      expect(isDeferredBotEnabled(local)).toBe(true)
      expect(isDeferredBotEnabled({ ...local, previewOnly: true })).toBe(false)
      expect(isDeferredBotEnabled({ ...local, workId: "work" })).toBe(false)
      expect(isDeferredBotEnabled({ ...local, entry: "bot-group" })).toBe(false)
      expect(isDeferredBotEnabled({ ...local, fairText: undefined })).toBe(false)
      for (const key of ["CMB_ATTACHMENT_D41_DISABLED", "CMB_DESKTOP_ATTACHMENT_QA_DISABLED"]) {
        process.env[key] = "1"
        expect(isDeferredBotEnabled(local)).toBe(false)
        delete process.env[key]
      }
      for (const disabled of ["all", "bot-new", "ordinary, bot-private"]) {
        process.env.CMB_ATTACHMENT_V2_DISABLED = disabled
        expect(isDeferredBotEnabled(local)).toBe(false)
      }
      expect(isDeferredBotEnabled({ ...local, groupId: "group" })).toBe(true)
      process.env.CMB_ATTACHMENT_V2_DISABLED = "bot-group"
      expect(isDeferredBotEnabled({ ...local, groupId: "group" })).toBe(false)
    } finally {
      names.forEach((key, index) => {
        if (before[index] === undefined) delete process.env[key]
        else process.env[key] = before[index]
      })
    }
  })

  it.each(["bot-private", "bot-group", "bot-new"] as const)(
    "opens %s only from an accepted Bot receipt and revokes its excerpt with the ticket", async entry => {
      const local = { ...scope, fairText: true, entry, ...(entry === "bot-group" ? { groupId: "group" } : {}) }
      const bytes = new TextEncoder().encode("private second line")
      const source = { kind: "bytes", filename: "same.txt", size: bytes.length }
      const item = { attachmentId: "item", attempt: 1, source }
      const id = "input-11111111-1111-1111-1111-111111111111"
      const excerpt = { parserVersion: 1 as const,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        tail: { location: "第 1 行", text: "private second line" } }
      const open = vi.fn(async () => bytes)
      adapter.deferDocuments = true
      adapter.loadBotPreview = open
      const { assertActiveBotDraft } = await import("./bots/draft-session")
      const release = vi.fn(async () => {})
      adapter.releaseBotDraft = release
      adapter.textBudget = vi.fn(() => { throw new Error("unexpected model lookup") })
      run.mockResolvedValue({ filename: source.filename, size: bytes.length, filePath: "", content: "",
        truncated: false, botInputId: id, botDocumentVersion: 2, deferredDocument: true,
        selectionEntry: entry, mimeType: "text/plain", fairText: true })
      const parse = vi.spyOn(getFileAttachmentParserClient("preview"), "parse")
        .mockImplementation(async (input, _size, _lane, images, _signal, capture) => {
          expect(input.deferredPreview).toBe(true)
          expect(images).toBe(false)
          const file = { filename: source.filename, mimeType: "text/plain", size: bytes.length,
            filePath: "", content: new TextDecoder().decode(input.bytes), truncated: false }
          capture?.({ ...file, excerpt })
          return file
        })
      const retain = vi.spyOn(DesktopQuestions.prototype, "retain")
      const publish = vi.spyOn(DesktopQuestions.prototype, "publish")
      try {
        const [ticket] = await call("reserve", local, [item], initial) as FileJobTicket[]
        await call("activate", ticket)
        const card = await call("run", ticket, bytes.buffer, 0) as FileAttachment
        expect(card.botInputId).toBe(id)
        expect(() => assertActiveBotDraft(id)).toThrow("失效")
        if (entry === "bot-new") expect(() => assertActiveBotDraft(id, false)).not.toThrow()
        else expect(() => assertActiveBotDraft(id, false)).toThrow()
        expect(card.content).toBe("")
        expect(await call("read-document", ticket)).toBeNull()
        await call("accept", ticket)
        expect(() => assertActiveBotDraft(id)).not.toThrow()
        expect(await call("read-document", { ...ticket, attempt: 2 })).toBeNull()
        expect(await call("read-excerpt", local, card)).toBeNull()
        expect(retain).not.toHaveBeenCalled()
        expect(publish).not.toHaveBeenCalled()
        const opening = call("read-document", ticket)
        await call("close-preview", ticket)
        expect(await opening).toBeNull()
        expect(await call("read-excerpt", local, card)).toBeNull()
        expect(open).not.toHaveBeenCalled()
        expect(parse).not.toHaveBeenCalled()
        const view = await call("read-document", ticket)
        expect(view).toMatchObject({ content: "private second line", deferredFigures: [] })
        expect(view).not.toHaveProperty("excerpt")
        expect(open).toHaveBeenCalledWith(id)
        await call("close-preview", ticket)
        expect(await call("read-excerpt", local, card)).toEqual(excerpt)
        expect(await call("read-excerpt", { ...local, botId: "other" }, card)).toBeNull()
        allowed = false
        await expect(call("read-document", ticket)).rejects.toThrow("失效")
        allowed = true
        expect(await call("read-document", ticket)).toBeNull()
        expect(getDraftExcerpt(card)).toBeNull()
        expect(() => assertActiveBotDraft(id)).toThrow("失效")
        expect(release).toHaveBeenCalledExactlyOnceWith(id)
      } finally {
        parse.mockRestore()
        retain.mockRestore()
        publish.mockRestore()
      }
    }
  )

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

  it("checks sensitive workspace paths and market protection added between reservation and read", async () => {
    const item = (filePath: string) => ({ attachmentId: crypto.randomUUID(), attempt: 1,
      source: { kind: "workspace", filePath } })
    await writeFile(path.join(root, ".env"), "secret")
    await expect(call("reserve", scope, [item(".env")], initial)).rejects.toThrow("受保护")
    await writeFile(path.join(root, "note.txt"), "content")
    const [ticket] = await call("reserve", scope, [item("note.txt")], initial) as unknown[]
    await call("activate", ticket)
    await writeFile(path.join(root, ".cmb-market-content.json"), "{}")
    await expect(call("run", ticket, undefined, 24_000, initial)).rejects.toThrow("受保护")
    expect(run).not.toHaveBeenCalled()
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
