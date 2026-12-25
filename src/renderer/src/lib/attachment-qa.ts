import type { AttachmentQaApi, AttachmentQaTarget } from "../../../shared/attachment-qa"
import { botOnDemandEnabled } from "./attachment-write-rollout"
import { useLayoutEffect, useRef } from "react"
import {
  automaticFigureCount,
  hasNarrowedAttachmentSelection
} from "../../../shared/attachment-selection"
import { readableAttachmentName, type FileAttachment } from "../../../shared/file-attachment"
import type { FileJobScope, FileJobTicket } from "../../../shared/file-jobs"

// Only the live card has a proof. Never recover one from a persisted descriptor,
// a matching ID, or the longer-lived preview ticket retained for editor undo.
const proofs = new WeakMap<FileAttachment, FileJobTicket>()
const submitting = new WeakSet<FileAttachment>()

// A pending submission still owns its exact live cards. Never restore a proof
// from a serialized descriptor or from a different card with the same ID.
export function holdSubmittingImports(files: readonly FileAttachment[]) {
  for (const file of files) if (proofs.has(file)) submitting.add(file)
  return (live: readonly FileAttachment[]) => {
    for (const file of files) submitting.delete(file)
    releaseQaImports(files, live)
  }
}

export function rememberQaImport(file: FileAttachment, ticket: FileJobTicket, scope: FileJobScope) {
  if (
    window.api.file?.attachmentQa &&
    scope.entry &&
    (scope.entry !== "bot-new" || (scope.kind === "bot" && scope.botId &&
      file.botDocumentVersion === 2 && file.deferredDocument && file.botInlineReader)) &&
    scope.fairText &&
    (scope.kind === "bot" || file.inlineAvailable || file.deferredDocument) &&
    !file.fileInfoOnly
  )
    proofs.set(file, ticket)
}

export function releaseQaImports(
  previous: readonly FileAttachment[],
  files: readonly FileAttachment[]
) {
  const retained = new Set(files.map((file) => proofs.get(file)))
  for (const file of previous) {
    const ticket = proofs.get(file)
    if (!ticket || files.includes(file) || submitting.has(file)) continue
    proofs.delete(file)
    if (!retained.has(ticket))
      void window.api.file.attachmentQa?.release(ticket).catch(() => undefined)
  }
}

export function useDocumentImports(owner: string, files: readonly FileAttachment[]) {
  const previous = useRef({ owner, files })
  useLayoutEffect(() => {
    if (owner === previous.current.owner) releaseQaImports(previous.current.files, files)
    previous.current = { owner, files }
  }, [owner, files])
}

// Only live deferred imports may use this path. A label restored from storage
// or undo has no authority to send a document, even as a direct excerpt.
export function assertLiveDeferredImports(files: readonly FileAttachment[]) {
  for (const file of files) {
    if (file.deferredDocument && (!file.attachmentId || proofs.get(file)?.attachmentId !== file.attachmentId))
      throw new Error("文档原件已失效，草稿已保留。请移除后重新添加。")
  }
}

const maxAutomaticDocuments = 8

function eligibleDocumentTickets(files: readonly FileAttachment[], shown = files) {
  if (hasNarrowedAttachmentSelection(files)) return []
  // Rank by the visible draft, even when submission parts reorder inline anchors.
  const submitted = new Set(files)
  // A typed @path is first imported during submit. Unlike legacy excerpts,
  // deferred cards need a live proof even if they haven't rendered yet.
  const candidates = shown === files ? shown :
    [...shown, ...files.filter(file => file.deferredDocument && !shown.includes(file))]
  return candidates.flatMap((file) => {
    const ticket = proofs.get(file)
    const selection = file.selection
    if (
      !ticket ||
      !submitted.has(file) ||
      file.attachmentId !== ticket.attachmentId ||
      (file.botInputId && (!file.botInlineReader || file.filePath)) ||
      file.fileInfoOnly ||
      file.originalUnavailable ||
      file.draftImageOnly ||
      file.image ||
      !selection ||
      selection.entry !== file.selectionEntry ||
      selection.text !== "auto" ||
      selection.figures.length ||
      automaticFigureCount(file)
    )
      return []
    return [ticket]
  })
}

export function documentTickets(files: readonly FileAttachment[], shown = files) {
  const tickets = eligibleDocumentTickets(files, shown)
  // Main excludes complete small texts before enforcing the automatic limit.
  // Trimming here would silently change the ninth document's delivery.
  return files.some(file => file.deferredDocument) ? tickets : tickets.slice(0, maxAutomaticDocuments)
}

/** Check the live import before projecting any selections onto the real send. */
export function assertBotDocumentSubmission(
  files: readonly FileAttachment[], entry: "bot-new" | "bot-group" | "bot-private"
) {
  assertLiveDeferredImports(files)
  for (const file of files) {
    if (!file.deferredDocument && file.botDocumentVersion !== 2) continue
    const original = file.selectionEntry
    if (!file.deferredDocument || file.botDocumentVersion !== 2 || !file.botInlineReader ||
        !file.botInputId || file.filePath || !file.selection || file.selection.entry !== original ||
        (original !== entry && original !== "bot-new") ||
        !botOnDemandEnabled(entry) || !botOnDemandEnabled(original))
      throw new Error("当前聊天无法核实按需文档的发送范围，草稿已保留。请移除后重新添加。")
  }
}

export function withBotDocumentScope(
  files: FileAttachment[],
  shown: readonly FileAttachment[] = files
): FileAttachment[] {
  const allowed = new Set(documentTickets(files, shown))
  return files.map((file) => {
    if (!file.selection) return file
    const { inline, ...selection } = file.selection
    const ticket = proofs.get(file)
    if (ticket && allowed.has(ticket) && file.botInputId)
      return { ...file, selection: { ...selection, inline: true as const } }
    return inline ? { ...file, selection } : file
  })
}

export function documentBatchWarning(files: readonly FileAttachment[]) {
  if (files.some(file => file.deferredDocument)) return
  const overflow = eligibleDocumentTickets(files).slice(maxAutomaticDocuments)
  if (!overflow.length) return
  const ids = new Set(overflow.map((ticket) => ticket.attachmentId))
  const names = files.flatMap((file, index) =>
    file.attachmentId && ids.has(file.attachmentId)
      ? [`第 ${index + 1} 份「${readableAttachmentName(file.filename)}」`]
      : []
  )
  return `一次最多可继续查阅 ${maxAutomaticDocuments} 份文档。${names.slice(0, 2).join("、")}${names.length > 2 ? `等 ${names.length} 份` : ""}仅随本次消息发送，需要追问时请单独添加。`
}

export async function listArchiveEntries(api: AttachmentQaApi, targets: AttachmentQaTarget[]) {
  const groups = await Promise.allSettled(
    targets.map(async (target) => {
      // Membership may change while enumerating. One inaccessible member should
      // never hide the remaining members' records.
      const records = await api.list(target)
      return records.map((row) => ({ ...row, target }))
    })
  )
  if (groups.length && groups.every((group) => group.status === "rejected"))
    throw new Error("无法读取会话附件")
  return {
    partial: groups.some((group) => group.status === "rejected"),
    rows: groups
      .flatMap((group) => (group.status === "fulfilled" ? group.value : []))
      .sort((a, b) => b.created - a.created)
  }
}
