import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { AttachmentQaApi, AttachmentQaRecord } from "../../../shared/attachment-qa"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { FileJobScope, FileJobTicket } from "../../../shared/file-jobs"
import { QaTurns } from "../components/chat/LegacyAttachmentTurns"
import {
  assertBotDocumentSubmission,
  assertLiveDeferredImports,
  listArchiveEntries,
  documentBatchWarning,
  documentTickets,
  releaseQaImports,
  rememberQaImport,
  withBotDocumentScope
} from "./attachment-qa"
import { getDraftDocumentTicket, rememberDraftDocument } from "./draft-document-tickets"
import { detachFileDraft } from "./submitting-file-draft"

const scope: FileJobScope = {
  kind: "thread",
  threadId: "T",
  workspacePath: null,
  entry: "ordinary",
  fairText: true
}

const ready = {
  files: ["<img src=hidden>"],
  recipient: "A",
  model: "测试",
  vision: true,
  hasImages: true,
  hasText: true,
  missing: []
}
const record: AttachmentQaRecord = {
  ...ready,
  id: "R",
  images: false,
  created: 1,
  expires: 2,
  turns: [{ question: "Q", status: "answered", evidence: [], answer: "A" }]
}
function draft(fields: Partial<FileAttachment> = {}) {
  const attachmentId = crypto.randomUUID()
  const file: FileAttachment = {
    filename: "同名.txt",
    inlineAvailable: true,
    filePath: "",
    mimeType: "text/plain",
    size: 12,
    truncated: false,
    content: "不要传输原始内容",
    draftTextToken: crypto.randomUUID(),
    selectionEntry: "ordinary",
    selection: { entry: "ordinary", text: "auto", figures: [] },
    attachmentId,
    ...fields
  }
  const ticket: FileJobTicket = { attachmentId, token: crypto.randomUUID(), attempt: 1 }
  return { file, ticket }
}
function mockApi() {
  return {
    list: vi.fn(async () => [record]),
    read: vi.fn(async () => record),
    remove: vi.fn(async () => {}),
    release: vi.fn(async () => {})
  } satisfies AttachmentQaApi
}
afterEach(() => {
  vi.unstubAllGlobals()
})

describe("automatic document imports", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { api: { file: { attachmentQa: mockApi() } } })
  })

  it("keeps direct delivery when the reader is disabled", () => {
    vi.stubGlobal("window", { api: { file: {} } })
    const { file, ticket } = draft()
    rememberQaImport(file, ticket, scope)
    expect(documentTickets([file])).toEqual([])
    expect(documentBatchWarning([file])).toBeUndefined()
  })
  it("allows only presented live cards and never serialized, copied or submit-time imports", () => {
    const a = draft(),
      b = draft()
    for (const { file, ticket } of [a, b]) rememberQaImport(file, ticket, scope)
    expect(documentTickets([a.file, b.file], [a.file])).toEqual([a.ticket])
    expect(documentTickets([{ ...a.file }, JSON.parse(JSON.stringify(b.file))])).toEqual([])
    expect(JSON.stringify(a.file)).not.toContain(a.ticket.token)
    expect(documentBatchWarning([a.file])).toBeUndefined()
    expect(documentBatchWarning([{ ...a.file }])).toBeUndefined()
  })

  it.each(["ordinary", "project", "feature"] as const)(
    "leaves all %s deferred candidates for main to budget, including a typed ninth", entry => {
      const docs = Array.from({ length: 9 }, () => {
        const { file, ticket } = draft({
          inlineAvailable: undefined, deferredDocument: true, selectionEntry: entry, content: "",
          selection: { entry, text: "auto", figures: [] }
        })
        rememberQaImport(file, ticket, { ...scope, entry })
        return file
      })
      expect(documentTickets(docs, docs.slice(0, 8)).map(t => t.attachmentId))
        .toEqual(docs.map(file => file.attachmentId))
      expect(documentBatchWarning(docs)).toBeUndefined()
      expect(() => assertLiveDeferredImports(docs)).not.toThrow()
      for (const figures of [[], [1]]) {
        const restricted: FileAttachment = { ...docs[0], selection: { entry, text: "none", figures } }
        expect(documentTickets([restricted, ...docs.slice(1)])).toEqual([])
        expect(() => assertLiveDeferredImports([restricted])).toThrow("重新添加")
      }
      releaseQaImports(docs, [])
      expect(documentTickets(docs)).toEqual([])
      expect(() => assertLiveDeferredImports(docs)).toThrow("重新添加")
    }
  )

  it("keeps the first eight eligible documents readable and sends the rest directly", () => {
    const docs = Array.from({ length: 9 }, () => {
      const { file, ticket } = draft()
      rememberQaImport(file, ticket, scope)
      return file
    })
    expect(documentTickets(docs.slice(0, 8))).toHaveLength(8)
    expect(documentTickets(docs)).toEqual(documentTickets(docs.slice(0, 8)))
    expect(documentTickets([...docs].reverse(), docs)).toEqual(documentTickets(docs))
    expect(documentBatchWarning(docs)).toContain("第 9 份「同名.txt」")
    expect(documentTickets(docs.slice(1)).at(-1)?.attachmentId).toBe(docs[8].attachmentId)
    expect(documentTickets(docs, docs.slice(1))).toEqual(documentTickets(docs.slice(1)))
  })

  it("retains only the live proof while awaiting admission, retries on rejection and releases on acceptance", () => {
    const api = mockApi()
    vi.stubGlobal("window", { api: { file: { attachmentQa: api, previewOriginal: vi.fn() } } })
    const { file, ticket } = draft({ deferredDocument: true })
    rememberDraftDocument(file, ticket)
    rememberQaImport(file, ticket, scope)
    const state: ReturnType<Parameters<typeof detachFileDraft>[0]> = {
      draftInput: "Q", draftAttachments: [file], draftMentionedWorkspaceFiles: [],
      workspacePath: null, draftBuiltinBrowser: false, draftSkill: null
    }
    const send = () => detachFileDraft(() => state, {
      setDraftInput(text, _cursor, files) {
        state.draftInput = text
        state.draftAttachments = files ?? []
      },
      setDraftMentionedWorkspaceFiles(files) {
        if (Array.isArray(files)) state.draftMentionedWorkspaceFiles = files
      },
      setDraftSkill: vi.fn(), setDraftBuiltinBrowser: vi.fn()
    }, vi.fn())
    const reject = send()
    releaseQaImports([file], state.draftAttachments)
    expect(() => assertLiveDeferredImports([{ ...file }])).toThrow()
    reject(false)
    expect(() => assertLiveDeferredImports(state.draftAttachments)).not.toThrow()
    expect(documentTickets(state.draftAttachments)).toEqual([ticket])
    expect(getDraftDocumentTicket(file)).toBe(ticket)
    expect(api.release).not.toHaveBeenCalled()
    const accept = send()
    releaseQaImports([file], state.draftAttachments)
    accept(true)
    expect(documentTickets([file])).toEqual([])
    expect(getDraftDocumentTicket(file)).toBeUndefined()
    expect(api.release).toHaveBeenCalledExactlyOnceWith(ticket)
  })

  it("revokes the ticket on replacement despite preview undo", () => {
    const api = mockApi()
    vi.stubGlobal("window", { api: { file: { attachmentQa: api, previewOriginal: vi.fn() } } })
    const { file, ticket } = draft()
    rememberDraftDocument(file, ticket)
    rememberQaImport(file, ticket, scope)
    const restored = { ...file }
    releaseQaImports([file], [restored])
    expect(documentTickets([file])).toEqual([])
    expect(api.release).toHaveBeenCalledExactlyOnceWith(ticket)
    expect(documentTickets([restored])).toEqual([])
    expect(getDraftDocumentTicket(restored)).toBe(ticket)
  })

  it("excludes standalone images, pure scans, manual, info-only, detached or unverified cards", () => {
    const bad = [
      { fileInfoOnly: true as const },
      { draftImageOnly: true as const },
      { originalUnavailable: true as const },
      { image: { id: "staged", filename: "a.png", width: 1, height: 1 } },
      { selection: undefined },
      { selectionEntry: "bot-new" as const },
      { selection: { entry: "ordinary" as const, text: "auto" as const, figures: [1] } },
      { selection: { entry: "ordinary" as const, text: "all" as const, figures: [] } }
    ]
    for (const fields of bad) {
      const { file, ticket } = draft(fields)
      rememberQaImport(file, ticket, scope)
      expect(documentTickets([file])).toEqual([])
    }
    const a = draft(),
      b = draft()
    rememberQaImport(a.file, a.ticket, scope)
    for (const text of ["head", "tail", "none", { sheet: 1, range: "A1:B2" }] as const) {
      const manual = { ...b.file, selection: { entry: "ordinary" as const, text, figures: [] } }
      expect(documentTickets([a.file, manual])).toEqual([])
      expect(documentBatchWarning([a.file, manual])).toBeUndefined()
    }
  })

  it.each(["bot-private", "bot-group", "bot-new"] as const)(
    "leaves the deferred ninth %s file to the host and prevents proof recovery", entry => {
      const api = { attachmentOnDemand: true, disabledAttachmentD41: false, file: { attachmentQa: mockApi() } }
      vi.stubGlobal("window", { api })
      const files = Array.from({ length: 9 }, () => {
        const { file, ticket } = draft({
          content: "", deferredDocument: true, botDocumentVersion: 2, fairText: true,
          botInputId: "input-" + crypto.randomUUID(), botInlineReader: "owner", selectionEntry: entry,
          selection: { entry, text: "auto", figures: [] }
        })
        rememberQaImport(file, ticket, { kind: "bot", botId: "a", fairText: true, entry })
        return file
      })
      expect(() => assertBotDocumentSubmission(files, entry)).not.toThrow()
      // A typed @file need not have appeared in the earlier render.
      expect(withBotDocumentScope(files, files.slice(0, 8)).every(f => f.selection?.inline)).toBe(true)
      expect(files.some(file => file.selection?.inline)).toBe(false)
      expect(() => assertBotDocumentSubmission(structuredClone(files), entry)).toThrow("重新添加")
      const manual = { ...files[0], selection: { entry, text: "none" as const, figures: [2] } }
      expect(withBotDocumentScope([manual, ...files.slice(1)]).some(file => file.selection?.inline)).toBe(false)
      if (entry === "bot-new") {
        expect(() => assertBotDocumentSubmission(files, "bot-group")).not.toThrow()
        expect(() => assertBotDocumentSubmission(files, "bot-private")).not.toThrow()
      } else expect(() => assertBotDocumentSubmission(files, "bot-new")).toThrow("重新添加")
      api.disabledAttachmentD41 = true
      expect(() => assertBotDocumentSubmission(files, entry)).toThrow("重新添加")
      releaseQaImports(files, [])
      expect(() => assertBotDocumentSubmission(files, entry)).toThrow("重新添加")
    })

  it.each(["bot-private", "bot-group"] as const)("limits %s to eight live proofs", (entry) => {
    const docs = Array.from({ length: 9 }, () => {
      const { file, ticket } = draft({
        botInputId: crypto.randomUUID(),
        botInlineReader: "reader-owner",
        selectionEntry: entry,
        selection: { entry, text: "auto", figures: [] }
      })
      rememberQaImport(file, ticket, { kind: "bot", botId: "a", fairText: true, entry })
      return file
    })
    const sent = withBotDocumentScope(docs)
    expect(sent.map((file) => !!file.selection?.inline)).toEqual([...Array(8).fill(true), false])
    expect(docs.every((file) => !file.selection?.inline)).toBe(true)
    const limited = { ...docs[8], selection: { entry, text: "head" as const, figures: [] } }
    expect(documentTickets([...docs.slice(0, 8), limited])).toEqual([])
  })

  it.each(["bot-private", "bot-group"] as const)("grants %s on a send copy only", (entry) => {
    const { file, ticket } = draft({
      botInputId: "input-" + crypto.randomUUID(),
      botInlineReader: "reader-owner",
      selectionEntry: entry,
      selection: { entry, text: "auto", figures: [] }
    })
    rememberQaImport(file, ticket, { kind: "bot", botId: "a", fairText: true, entry })
    const granted = withBotDocumentScope([file])
    expect(granted[0].selection?.inline).toBe(true)
    expect(documentBatchWarning([file])).toBeUndefined()
    expect(withBotDocumentScope([file], [])[0].selection).not.toHaveProperty("inline")
    expect(withBotDocumentScope(granted)[0].selection).not.toHaveProperty("inline")
    expect(file.selection).not.toHaveProperty("inline")
    expect(JSON.stringify(granted)).not.toContain(ticket.token)
    delete file.botInlineReader
    expect(withBotDocumentScope([file])[0].selection).not.toHaveProperty("inline")
  })
})

describe("local attachment archive", () => {
  it("keeps each group record bound to its recipient despite a removed member", async () => {
    const api = mockApi()
    api.list.mockRejectedValueOnce(Error("denied"))
    const targets = ["removed", "active"].map((recipient) => ({ scope, recipient }))
    const { rows, partial } = await listArchiveEntries(api, targets)
    expect(partial).toBe(true)
    expect(rows.map((row) => row.target)).toEqual([targets[1]])
    expect(api.read).not.toHaveBeenCalled()
  })

  it("does not present partial group results as an empty archive", async () => {
    const api = mockApi()
    const targets = ["first", "second"].map((recipient) => ({ scope, recipient }))
    api.list.mockRejectedValueOnce(Error("offline")).mockResolvedValue([])
    await expect(listArchiveEntries(api, targets)).resolves.toEqual({ rows: [], partial: true })
    await expect(listArchiveEntries(api, targets)).resolves.toEqual({ rows: [], partial: false })
  })

  it("distinguishes an inaccessible archive from an empty one", async () => {
    const api = mockApi()
    api.list.mockRejectedValueOnce(Error("denied"))
    await expect(listArchiveEntries(api, [{ scope }])).rejects.toThrow("无法读取")
  })

  it("renders untrusted answers and evidence as text, including unknown outcomes", () => {
    const payload = "<img src=https://invalid.invalid> ![x](file:///dummy)"
    const html = renderToStaticMarkup(
      createElement(QaTurns, {
        record: {
          ...record,
          turns: [
            { question: payload, status: "answered", answer: payload, evidence: [payload] },
            { question: "Q", status: "unknown", evidence: [] }
          ]
        }
      })
    )
    expect(html).not.toMatch(/<(img|a)\b/i)
    expect(html).toContain("&lt;img")
    expect(html).toContain("结果未知")
  })
})
