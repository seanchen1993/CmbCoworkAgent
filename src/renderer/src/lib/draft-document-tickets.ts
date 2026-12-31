import { useEffect, useRef } from "react"
import type { LocalFilePreview } from "../../../shared/attachment-preview"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { FileJobScope, FileJobTicket } from "../../../shared/file-jobs"
import type { QueuedMessage } from "../types"

// Never serialize a preview capability into a draft, queue, or outgoing prompt.
// Immutable replacements during draft handoff may keep the same selection and proof.
const tickets = new Map<string, FileJobTicket>()
const botInputs = new WeakMap<FileJobTicket, string>()

// Legacy text jobs have no signed excerpt. Bind only the live imported object,
// never a recovered copy that merely carries the same name and attachment ID.
const legacyProofs = new WeakMap<FileAttachment, string>()

function identity(file: FileAttachment, ticket?: FileJobTicket) {
  const signed = file.botInputId ?? file.draftTextToken ?? file.sourceSeal
  if (!signed && ticket) legacyProofs.set(file, ticket.token)
  const proof = signed ?? legacyProofs.get(file)
  if (!proof || !file.attachmentId || file.image || file.fileInfoOnly) return
  return JSON.stringify([file.attachmentId, proof, file.filename, file.size])
}

function release(key: string) {
  const ticket = tickets.get(key)
  tickets.delete(key)
  if (ticket) void window.api.file.releaseDraftDocument?.(ticket).catch(() => undefined)
}

export function rememberDraftDocument(file: FileAttachment, ticket: FileJobTicket) {
  const key = identity(file, ticket)
  if (!key || !window.api.file.previewOriginal) return
  if (tickets.has(key)) release(key)
  if (tickets.size >= 512) release(tickets.keys().next().value!)
  tickets.set(key, ticket)
  if (file.botInputId) botInputs.set(ticket, file.botInputId)
}

export function getDraftDocumentTicket(file: FileAttachment) {
  const key = identity(file)
  return key ? tickets.get(key) : undefined
}

/** Read the original only. A restored draft may have scope and proof but no live ticket. */
export function openDraftOriginal(
  ticket: FileJobTicket | undefined,
  scope: FileJobScope | undefined,
  file: FileAttachment,
  publish: (preview: LocalFilePreview | null) => void
) {
  const api = window.api.file
  let active = true
  const complete = (preview: LocalFilePreview | null) => {
    if (active) publish(getDraftDocumentTicket(file) === ticket ? preview : null)
  }
  const request = api.previewOriginal?.(ticket, scope, file)
  void (request ?? Promise.resolve(null)).then(complete, () => complete(null))
  return () => {
    active = false
    if (ticket) void api.closeDraftPreview?.(ticket).catch(() => undefined)
  }
}

// ProseMirror owns a separate, bounded undo cache. A temporarily removed card
// must keep its original ticket until it is restored or leaves that cache.
const pendingUndo = new WeakMap<FileJobTicket, symbol>()

export function retainDocumentForUndo(file: FileAttachment) {
  const key = identity(file)
  const ticket = key && tickets.get(key)
  if (!key || !ticket) return
  const hold = Symbol()
  pendingUndo.set(ticket, hold)
  return (restored: boolean) => {
    if (pendingUndo.get(ticket) !== hold) return
    pendingUndo.delete(ticket)
    if (!restored && tickets.get(key) === ticket) release(key)
  }
}

export function releaseDraftDocuments(expired: readonly FileAttachment[], live: readonly FileAttachment[]) {
  const keep = new Set(live.map(file => identity(file)))
  for (const file of expired) {
    const key = identity(file)
    if (key && !keep.has(key)) release(key)
  }
}

export function useDraftDocumentLifetime(
  owner: string,
  files: readonly FileAttachment[],
  undo?: ReadonlyMap<string, FileAttachment>,
  queue?: readonly QueuedMessage[]
) {
  const previous = useRef<{ owner: string; keys: Set<string> } | null>(null)
  useEffect(() => {
    const keys = new Set(files.flatMap((file) => identity(file) ?? []))
    // The private Bot composer clears before the Host can verify and freeze a
    // submission. Keep the grant through preflight and the durable handoff.
    if (queue?.length) {
      const pending = new Set(queue.flatMap(item => [
        ...(item.botInputFileIds ?? []),
        ...(item.botAttachmentSubmission?.selections?.map(({ inputId }) => inputId) ?? [])
      ]))
      if (pending.size) {
        for (const [key, ticket] of tickets) {
          const inputId = botInputs.get(ticket)
          if (inputId && pending.has(inputId)) keys.add(key)
        }
      }
    }
    for (const file of undo?.values() ?? []) {
      // Undo may restore a deferred card's label, never the removed original.
      if (file.deferredDocument) continue
      const key = identity(file)
      if (key) keys.add(key)
    }
    const prior = previous.current
    previous.current = { owner, keys }
    // Switching conversations is not a removal. The main process also bounds
    // inactive drafts by owner, elapsed time and aggregate bytes.
    if (prior?.owner === owner) {
      for (const key of prior.keys) {
        const ticket = tickets.get(key)
        if (ticket && !keys.has(key) && !pendingUndo.has(ticket)) release(key)
      }
    }
  }, [owner, files, undo, queue])
}
