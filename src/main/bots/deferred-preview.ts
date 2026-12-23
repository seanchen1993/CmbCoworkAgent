import type { PreviewPixels } from "../../shared/attachment-preview"
import type { DraftExcerpt, FileJobTicket } from "../../shared/file-jobs"
import { selectPreviewFigures, validatePreviewQuery } from "../attachment-preview"
import { withHistoryPreview, type DeferredPreview } from "../deferred-preview"
import { draftExcerpts } from "../draft-excerpts"
import { registerBotDraft } from "./draft-session"

type Grant = Parameters<typeof draftExcerpts.remember>[0]
type Load = () => Promise<Uint8Array>
type Draft = Grant & {
  load: Load
  inputId: string
  name: string
  expires: number
  accepted?: boolean
  detach?: () => void
  lifecycle: {
    assertOwner(): void
    sessionLive?(): boolean
    release?(): Promise<void>
  }
  open?: AbortController
}

/** Serialize the descriptor read as well as the parse. Only the private Bot
 * input persists between pages. A pixel selector never authorizes a file. */
export function readBotPreview(
  name: string, position: number, load: Load, check: () => void, pixels?: PreviewPixels,
  capture?: (value: DraftExcerpt) => void, signal?: AbortSignal
) {
  if (pixels) validatePreviewQuery(pixels)
  const current = () => { signal?.throwIfAborted(); check() }
  return withHistoryPreview(async () => {
    current()
    const bytes = await load().catch(() => { throw new Error("附件已变化，请检查原件或重新添加。") })
    return { name, bytes, check: current }
  }, position, async (preview: DeferredPreview, figureId) => {
    const cancel = () => preview.dispose()
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      const snapshot = await preview.read(capture)
      const entries = snapshot.deferredFigures ?? []
      const figures = entries.map((item, i) => ({ ...item, id: "bot-" + figureId(i) }))
      const selected = pixels && selectPreviewFigures(figures, pixels)
      if (selected && pixels) {
        const page = await preview.pixels({
          kind: pixels.kind, ids: selected.map(item => entries[item.figureIndex!].id)
        })
        return { snapshot, figures: page.map((item, i) => ({ ...item, id: selected[i].id })) }
      }
      return { snapshot, figures }
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  })
}

/** The ticket owns a lookup, never a second retained copy of the source. */
export class BotDraftPreviews {
  private readonly drafts = new Map<string, Draft>()

  remember(grant: Grant, name: string, inputId: string, load: Load, lifecycle: Draft["lifecycle"]) {
    this.expire()
    if (this.drafts.size >= 512) throw new Error("附件预览数量已达上限，请移除部分草稿附件。")
    const draft: Draft = { ...grant, name, inputId, load, lifecycle, expires: Date.now() + 3600_000 }
    draft.detach = registerBotDraft(inputId, requireAccepted => {
      // New-chat review precedes the atomic handoff to the recipient's queue.
      if (!draft.accepted && (requireAccepted || draft.entry !== "bot-new")) throw new Error()
      if (draft.expires <= Date.now()) throw new Error()
      // Do not call assertPreviewInput: its database lookup itself needs this grant.
      lifecycle.assertOwner()
    })
    this.drafts.set(grant.ticket.token, draft)
  }

  accept(tickets: FileJobTicket[]) {
    for (const ticket of tickets) {
      const draft = this.drafts.get(ticket.token)
      if (draft) draft.accepted = true
    }
  }

  find(owner: number, ticket: FileJobTicket) {
    const draft = this.drafts.get(ticket?.token)
    if (draft?.owner === owner && draft.ticket.attachmentId === ticket.attachmentId &&
        draft.ticket.attempt === ticket.attempt) return draft
    return undefined
  }

  private check(draft: Draft) {
    try {
      if (!draft.accepted || this.drafts.get(draft.ticket.token) !== draft || draft.expires <= Date.now())
        throw new Error()
      draft.assertCurrent()
    } catch {
      this.release(draft.owner, draft.ticket)
      throw new Error("文档预览已失效，请重新添加。")
    }
  }

  canPreview(owner: number, ticket: FileJobTicket) {
    const draft = this.find(owner, ticket)
    if (!draft?.accepted) return false
    this.check(draft)
    return true
  }

  async read(draft: Draft) {
    if (!draft.accepted) return null
    this.check(draft)
    draft.open ??= new AbortController()
    let excerpt: DraftExcerpt | undefined
    const { snapshot, figures } = await readBotPreview(draft.name, 0, draft.load,
      () => this.check(draft), undefined, value => { excerpt = value }, draft.open.signal)
    if (excerpt && !snapshot.unavailable)
      draftExcerpts.remember({ ...draft, assertCurrent: () => this.check(draft) },
        { botInputId: draft.inputId }, excerpt)
    return { ...snapshot, deferredFigures: figures }
  }

  async figures(draft: Draft, query: PreviewPixels) {
    this.check(draft)
    if (!draft.open || (query?.kind !== "thumbnail" && query?.kind !== "full"))
      throw new Error("请重新打开附件预览。")
    const { figures } = await readBotPreview(draft.name, 0, draft.load,
      () => this.check(draft), query, undefined, draft.open.signal)
    return figures
  }

  close(owner: number, ticket: FileJobTicket) {
    const draft = this.find(owner, ticket)
    if (!draft) return
    draft.open?.abort()
    draft.open = undefined
  }

  release(owner: number, ticket: FileJobTicket) {
    const draft = this.find(owner, ticket)
    if (!draft) return
    draft.detach?.()
    this.close(owner, ticket)
    this.drafts.delete(ticket.token)
    draftExcerpts.releaseDocument(owner, ticket)
    // Unaccepted rows are owned by the file-job rollback journal.
    if (draft.accepted) void draft.lifecycle.release?.().catch(() =>
      console.warn("[Bots] 未发送附件将在下次启动时清理"))
  }

  expire(now = Date.now(), owner?: number) {
    for (const draft of this.drafts.values())
      if (draft.expires <= now || draft.owner === owner || draft.lifecycle.sessionLive?.() === false)
        this.release(draft.owner, draft.ticket)
  }
}
