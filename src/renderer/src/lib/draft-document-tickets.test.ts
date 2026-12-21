import { afterEach, expect, it, vi } from "vitest"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { QueuedMessage } from "../types"
import {
  getDraftDocumentTicket, rememberDraftDocument, useDraftDocumentLifetime
} from "./draft-document-tickets"

// One mounted owner. Reproduce the sequence of draft and queue snapshots seen by the hook.
const previous = vi.hoisted(() => ({ current: null }))
vi.mock("react", () => ({
  useEffect: (effect: () => void) => effect(),
  useRef: () => previous
}))
afterEach(() => { previous.current = null; vi.unstubAllGlobals() })

it.each(["tail", { sheet: 1, range: "C2:E4" }, { kind: "search", start: 2, end: 4 }] as const)(
  "holds a queued Bot passage ticket through preflight for %j", text => {
  const releaseDraftDocument = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal("window", { api: { file: { releaseDraftDocument, readDraftDocument: vi.fn() } } })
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
