import type { FileAttachment } from "../shared/file-attachment"
import type { DraftExcerpt, FileJobScope, FileJobTicket } from "../shared/file-jobs"
import { workbookBytes } from "../shared/sheet-range"
import { boundedSearchIndex, searchBytes } from "./draft-search"

export { resolveDraftSearch } from "./draft-search"

type Proof = Pick<FileAttachment, "draftTextToken" | "botInputId">

function keyOf(file: Proof) {
  if (file.draftTextToken && !file.botInputId) return "text:" + file.draftTextToken
  if (file.botInputId && !file.draftTextToken) return "bot:" + file.botInputId
  return ""
}

type Grant = {
  owner: number
  ticket: FileJobTicket
  draft: string
  authority: string
  entry: NonNullable<FileJobScope["entry"]>
  assertCurrent(): void
}

export function desktopAttachmentEnabled(scope: FileJobScope) {
  return (
    process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED !== "1" &&
    scope.entry !== "bot-new" &&
    !scope.previewOnly &&
    !!enabledSelectionEntry(scope)
  )
}

export function isDeferredDocumentEnabled(scope: FileJobScope): boolean {
  return (
    scope.kind === "thread" &&
    scope.fairText === true &&
    process.env.CMB_ATTACHMENT_ON_DEMAND === "1" &&
    desktopAttachmentEnabled(scope)
  )
}

/** A new Bot's private snapshot may be prepared before the first message.
 * Only a bound task may later obtain model access to it. */
export function isDeferredBotEnabled(scope: FileJobScope): boolean {
  return scope.kind === "bot" && process.env.CMB_ATTACHMENT_ON_DEMAND === "1" &&
    process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED !== "1" && !scope.previewOnly &&
    scope.fairText === true && !!enabledSelectionEntry(scope) &&
    (scope.entry !== "bot-new" || !!enabledSelectionEntry({
      ...scope, entry: scope.groupId ? "bot-group" : "bot-private"
    }))
}

export function enabledSelectionEntry(scope: FileJobScope) {
  const entry = scope.entry
  if (!entry || !scope.fairText || process.env.CMB_ATTACHMENT_D41_DISABLED === "1") return
  const disabled = process.env.CMB_ATTACHMENT_V2_DISABLED?.split(",").map((name) => name.trim())
  if (disabled?.includes("all") || disabled?.includes(entry)) return
  if (scope.kind === "thread")
    return entry === "ordinary" || entry === "project" || entry === "feature" ? entry : undefined
  if (scope.kind !== "bot") return
  if (entry === "bot-new" && !scope.workId) return entry
  return entry === (scope.groupId ? "bot-group" : "bot-private") ? entry : undefined
}

/** Separate from D4.1 so a large draft or PDF preview cannot displace its text candidates.
 * No file handle, pathname lookup, database payload, or private copy is required. */
export class DraftExcerptCache {
  private readonly records = new Map<
    string,
    Grant & {
      excerpt: DraftExcerpt
      expires: number
      bytes: number
    }
  >()
  private bytes = 0

  constructor(
    private readonly maxDraft = 8 * 1024 * 1024,
    private readonly maxTotal = 32 * 1024 * 1024,
    private readonly ttl = 60 * 60 * 1000
  ) {}

  remember(grant: Grant, file: Proof, excerpt: DraftExcerpt) {
    const key = keyOf(file)
    if (!key || this.records.has(key)) return
    this.expire()
    // Include position metadata, scope strings and a fixed per-entry allowance.
    const { search, workbook, ...samples } = excerpt
    let bytes =
      1024 +
      2 *
        (JSON.stringify(samples).length +
          grant.draft.length +
          grant.authority.length +
          key.length +
          grant.ticket.token.length +
          grant.ticket.attachmentId.length)
    if (this.records.size >= 512 || this.bytes + bytes > this.maxTotal) return
    let used = 0
    for (const entry of this.records.values()) if (entry.draft === grant.draft) used += entry.bytes
    const available = Math.min(this.maxTotal - this.bytes, this.maxDraft - used)
    if (bytes > available) return
    // A full index must never prevent the same file's boundary samples from fitting.
    const retained: DraftExcerpt = samples
    if (workbook) {
      const size = workbookBytes(workbook)
      if (bytes + size <= available) {
        retained.workbook = workbook
        bytes += size
      }
    }
    if (search && boundedSearchIndex(search) && bytes + searchBytes(search) <= available) {
      retained.search = search
      bytes += searchBytes(search)
    }
    this.records.set(key, { ...grant, excerpt: retained, bytes, expires: Date.now() + this.ttl })
    this.bytes += bytes
  }

  private drop(key: string) {
    const item = this.records.get(key)
    if (item && this.records.delete(key)) this.bytes -= item.bytes
  }

  read(file: Proof, caller?: Pick<Grant, "owner" | "authority" | "entry"> | number) {
    const key = keyOf(file)
    const item = this.records.get(key)
    if (!item) return null
    if (typeof caller === "number") {
      if (item.owner !== caller) return null
    } else if (
      caller &&
      (item.owner !== caller.owner ||
        item.authority !== caller.authority ||
        item.entry !== caller.entry)
    )
      return null
    if (item.expires > Date.now()) {
      try {
        item.assertCurrent()
        return item.excerpt
      } catch {
        // Revocation is terminal, including a later re-creation of the same workspace.
      }
    }
    this.drop(key)
    return null
  }

  releaseText(owner: number, draftTextToken: string) {
    const key = keyOf({ draftTextToken })
    if (this.records.get(key)?.owner === owner) this.drop(key)
  }

  releaseDocument(owner: number, ticket: FileJobTicket) {
    for (const [key, item] of this.records) {
      if (
        item.owner === owner &&
        item.ticket.token === ticket?.token &&
        item.ticket.attachmentId === ticket.attachmentId &&
        item.ticket.attempt === ticket.attempt
      )
        this.drop(key)
    }
  }

  expire(now = Date.now(), owner?: number) {
    for (const [key, item] of this.records)
      if (item.expires <= now || item.owner === owner) this.drop(key)
  }
}

export const draftExcerpts = new DraftExcerptCache()

/** Internal delivery only, after checking the draft seal or authenticated Bot input. */
export function getDraftExcerpt(file: Proof, owner?: number) {
  return draftExcerpts.read(file, owner)
}
