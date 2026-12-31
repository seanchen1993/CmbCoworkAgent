import { afterEach, expect, it, vi } from "vitest"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { QueuedMessage } from "../types"
import {
  getDraftDocumentTicket, openDraftOriginal, rememberDraftDocument,
  useDraftDocumentLifetime
} from "./draft-document-tickets"

// One mounted owner. Reproduce the sequence of draft and queue snapshots seen by the hook.
const previous = vi.hoisted(() => ({ current: null }))
vi.mock("react", () => ({
  useEffect: (effect: () => void) => effect(),
  useRef: () => previous
}))
afterEach(() => { previous.current = null; vi.unstubAllGlobals() })

function useDeferredCardFixture() {
  const ticket = { token: crypto.randomUUID(), attachmentId: crypto.randomUUID(), attempt: 1 }
  const file: FileAttachment = {
    filename: "报告.docx", filePath: "", size: 4, content: "", mimeType: "application/docx",
    truncated: false, attachmentId: ticket.attachmentId, deferredDocument: true,
    draftTextToken: crypto.randomUUID()
  }
  rememberDraftDocument(file, ticket)
  useDraftDocumentLifetime("thread", [file])
  return { ticket, file }
}

it("opens and closes the original without preparing selection text or pixels", async () => {
  const original = { text: "only from original" }
  const previewOriginal = vi.fn().mockResolvedValue(original)
  const readDraftDocument = vi.fn()
  const readDraftFigures = vi.fn()
  const closeDraftPreview = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal("window", { api: { file: {
    previewOriginal, readDraftDocument, readDraftFigures, closeDraftPreview
  } } })
  const { ticket, file } = useDeferredCardFixture()
  const publish = vi.fn()
  openDraftOriginal(ticket, undefined, file, publish)()
  const close = openDraftOriginal(ticket, undefined, file, publish)
  await Promise.resolve()
  expect(previewOriginal).toHaveBeenLastCalledWith(ticket, undefined, file)
  expect(publish).toHaveBeenCalledExactlyOnceWith(original)
  expect(readDraftDocument).not.toHaveBeenCalled()
  expect(readDraftFigures).not.toHaveBeenCalled()
  expect(closeDraftPreview).toHaveBeenCalledExactlyOnceWith(ticket)
  close()
  expect(getDraftDocumentTicket(file)).toBe(ticket)
  useDraftDocumentLifetime("thread", [])
})

it("drops a revoked original and requests a fresh read with scope for restored drafts", async () => {
  const previewOriginal = vi.fn().mockResolvedValueOnce({ text: "revoked" })
    .mockResolvedValueOnce({ text: "restored" })
    .mockRejectedValueOnce(new Error("private-path"))
  vi.stubGlobal("window", { api: { file: { previewOriginal } } })
  const { ticket, file } = useDeferredCardFixture()
  const scope = { kind: "thread", threadId: "thread", workspacePath: null } as const
  const publish = vi.fn()
  expect(getDraftDocumentTicket(file)).toBe(ticket)
  const close = openDraftOriginal(ticket, scope, file, publish)
  useDraftDocumentLifetime("thread", [])
  await Promise.resolve()
  expect(publish).toHaveBeenCalledExactlyOnceWith(null)
  close()
  const restored = { ...file, deferredDocument: undefined, content: "stale" }
  const retry = openDraftOriginal(undefined, scope, restored, publish)
  await Promise.resolve()
  expect(previewOriginal).toHaveBeenLastCalledWith(undefined, scope, restored)
  expect(publish).toHaveBeenLastCalledWith({ text: "restored" })
  retry()
  const failed = openDraftOriginal(undefined, scope, restored, publish)
  await Promise.resolve()
  expect(publish).toHaveBeenLastCalledWith(null)
  failed()
})

it("cancels an original read before a remount and ignores stale responses", async () => {
  const order: string[] = []
  const previewOriginal = vi.fn(async () => {
    order.push("open")
    return { text: "read " + order.length }
  })
  const closeDraftPreview = vi.fn(async () => { order.push("close") })
  const releaseDraftDocument = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal("window", { api: { file: {
    previewOriginal, closeDraftPreview, releaseDraftDocument
  } } })
  const { ticket, file } = useDeferredCardFixture()
  const publish = vi.fn()
  openDraftOriginal(ticket, undefined, file, publish)()
  const close = openDraftOriginal(ticket, undefined, file, publish)
  expect(order).toEqual(["open", "close", "open"])
  await Promise.resolve()
  expect(publish).toHaveBeenCalledExactlyOnceWith({ text: "read 3" })
  close()
  expect(getDraftDocumentTicket(file)).toBe(ticket)
  expect(closeDraftPreview).toHaveBeenLastCalledWith(ticket)
  expect(releaseDraftDocument).not.toHaveBeenCalled()
  useDraftDocumentLifetime("thread", [])
  expect(releaseDraftDocument).toHaveBeenCalledExactlyOnceWith(ticket)
})

it.each(["auto", "none", "tail", { sheet: 1, range: "C2:E4" }, { kind: "search", start: 2, end: 4 }] as const)(
  "holds a queued Bot passage ticket through preflight for %j", text => {
  const releaseDraftDocument = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal("window", { api: { file: { releaseDraftDocument, previewOriginal: vi.fn() } } })
  const file = (): FileAttachment => ({
    attachmentId: crypto.randomUUID(), botInputId: "input-" + crypto.randomUUID(),
    filename: "同名.txt", filePath: "", content: "摘录", mimeType: "text/plain", size: 100, truncated: true
  })
  const files = [file(), file()]
  const tickets = files.map(file => ({
    token: crypto.randomUUID(), attachmentId: file.attachmentId!, attempt: 1
  }))
  files.forEach((file, i) => rememberDraftDocument(file, tickets[i]))
  const item: QueuedMessage = {
    id: crypto.randomUUID(), text: "末行", created_at: new Date(), updated_at: new Date(),
    botAttachmentSubmission: {
      userText: "末行", recipients: [],
      selections: [{ inputId: files[1].botInputId!,
        selection: { entry: "bot-private", text, figures: [] } }]
    }
  }
  useDraftDocumentLifetime("bot", files, undefined, [])
  useDraftDocumentLifetime("bot", [], undefined, [item])
  expect(getDraftDocumentTicket(files[1])).toBe(tickets[1])
  expect(releaseDraftDocument).toHaveBeenCalledExactlyOnceWith(tickets[0])
  useDraftDocumentLifetime("bot", [], undefined, [])
  expect(releaseDraftDocument).toHaveBeenLastCalledWith(tickets[1])
  expect(getDraftDocumentTicket(files[1])).toBeUndefined()
})
