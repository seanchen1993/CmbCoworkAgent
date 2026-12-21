import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { AttachmentQaApi, AttachmentQaRecord } from "../../../shared/attachment-qa"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { FileJobScope, FileJobTicket } from "../../../shared/file-jobs"
import { QaTurns } from "../components/chat/AttachmentQa"
import { AttachmentQaSession, qaDraft, releaseQaImports, rememberQaImport } from "./attachment-qa"
import { getDraftDocumentTicket, rememberDraftDocument } from "./draft-document-tickets"

const scope: FileJobScope = {
  kind: "thread",
  threadId: "T",
  workspacePath: null,
  entry: "ordinary",
  fairText: true
}
const target = { scope }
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
    filePath: "",
    mimeType: "text/plain",
    size: 12,
    truncated: false,
    content: "不要传输原始内容",
    draftTextToken: crypto.randomUUID(),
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
    close: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    prepare: vi.fn<AttachmentQaApi["prepare"]>(async () => ready),
    ask: vi.fn<AttachmentQaApi["ask"]>(async () => record)
  } satisfies AttachmentQaApi
}
afterEach(() => {
  vi.unstubAllGlobals()
})

describe("desktop attachment QA draft", () => {
  it("imports single images by the live ticket and never grants a cloned or restored descriptor", () => {
    const image = { id: "staged", filename: "同名.png", width: 1, height: 1 }
    const { file, ticket } = draft({ image, filename: image.filename, draftTextToken: undefined })
    rememberQaImport(file, ticket, scope)
    expect(qaDraft([file], "ordinary").tickets).toEqual([ticket])
    expect(qaDraft([{ ...file }], "ordinary").tickets).toEqual([])
    const other = draft({ botInputId: "B", filename: image.filename })
    rememberQaImport(other.file, other.ticket, {
      kind: "bot",
      botId: "B",
      entry: "bot-private",
      fairText: true
    })
    expect(qaDraft([other.file], "bot-private").tickets).toEqual([other.ticket])
    expect(JSON.stringify(other.file)).not.toContain(other.ticket.token)
  })

  it("revokes on removal or immutable re-selection, even while undo retains preview proofs", () => {
    const api = mockApi()
    vi.stubGlobal("window", { api: { file: { attachmentQa: api, readDraftDocument: vi.fn() } } })
    const a = draft(),
      b = draft()
    for (const { file, ticket } of [a, b]) {
      rememberDraftDocument(file, ticket)
      rememberQaImport(file, ticket, scope)
    }
    const files = [a.file, b.file]
    expect(qaDraft(files, "ordinary").tickets).toEqual([a.ticket, b.ticket])
    releaseQaImports(files, [b.file])
    expect(api.release).toHaveBeenCalledExactlyOnceWith(a.ticket)
    expect(qaDraft(files, "ordinary").tickets).toEqual([])
    expect(qaDraft([b.file], "ordinary").tickets).toEqual([b.ticket])
    releaseQaImports(
      [b.file],
      [{ ...b.file, selection: { text: "tail", figures: [], entry: "ordinary" } }]
    )
    expect(api.release).toHaveBeenLastCalledWith(b.ticket)
    expect(getDraftDocumentTicket(a.file)).toBe(a.ticket)
    expect(getDraftDocumentTicket(b.file)).toBe(b.ticket)
  })

  it("refuses the entire batch when a card is manual, a transfer, metadata-only or bot-new", () => {
    const bad: FileAttachment[] = [
      draft({ fileInfoOnly: true }).file,
      draft({ botInputId: "legacy" }).file,
      draft({ selectionEntry: "bot-new" }).file
    ]
    for (const text of ["all", "head", "tail", "none", { sheet: 1, range: "A1:B2" }] as const) {
      const { file, ticket } = draft({
        selection: { entry: "ordinary", text, figures: text === "none" ? [1] : [] }
      })
      rememberQaImport(file, ticket, scope)
      bad.push(file)
    }
    const good = draft()
    rememberQaImport(good.file, good.ticket, scope)
    const result = qaDraft([good.file, ...bad], "ordinary")
    expect(result.tickets).toEqual([])
    expect(result.problems.filter((problem) => problem.includes("同名.txt"))).toHaveLength(
      bad.length
    )
    expect(qaDraft([], "ordinary").problems[0]).toContain("历史")
  })
})

describe("desktop attachment QA session", () => {
  it("closes during prepare and waits for close before switching, ignoring the late result", async () => {
    const api = mockApi()
    let finish!: () => void
    let resolveClose!: () => void
    api.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(ready)
        })
    )
    api.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClose = resolve
        })
    )
    const first = new AttachmentQaSession(api)
    const preparing = first.prepare(target, { id: "old" })
    await Promise.resolve()
    expect(await first.ask("not ready", false)).toBeUndefined()
    first.close()
    first.close()
    const second = new AttachmentQaSession(api)
    const next = second.prepare(target, { id: "new" })
    await Promise.resolve()
    expect(api.close).toHaveBeenCalledOnce()
    expect(api.prepare).toHaveBeenCalledOnce()
    resolveClose()
    expect(await next).toBe(ready)
    finish()
    expect(await preparing).toBeUndefined()
    expect(api.prepare.mock.calls[0][1]).not.toEqual(api.prepare.mock.calls[1][1])
    second.close()
  })

  it("numbers single-flight questions in order, with no automatic retry, and drops a late reply", async () => {
    const api = mockApi()
    const session = new AttachmentQaSession(api)
    await session.prepare(target, { id: record.id })
    expect(api.ask).not.toHaveBeenCalled()
    api.ask.mockRejectedValueOnce(new Error("denied"))
    await expect(session.ask("first", false)).rejects.toThrow("denied")
    expect(await session.ask("second", false)).toEqual(record)
    let answer!: () => void
    api.ask.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(record)
        })
    )
    const late = session.ask("third", false)
    expect(await session.ask("duplicate", false)).toBeUndefined()
    session.close()
    answer()
    expect(await late).toBeUndefined()
    expect(await session.ask("closed", false)).toBeUndefined()
    expect(api.ask.mock.calls.map((call) => call.slice(1))).toEqual([
      [1, "first", false],
      [2, "second", false],
      [3, "third", false]
    ])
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
