import { expandedParts, inlineDisplay, inlineRanges, reconcileInline, replaceInline, type InlineDraft, type InlinePart } from "./inline-composer"

function plain(value: string): InlineDraft {
  return { version: 2, parts: [{ type: "text", text: value }], start: value.length, end: value.length }
}

export class InlineComposerSession {
  private draft?: InlineDraft
  restoredSelection?: InlineDraft
  onSelectionChange?: () => void
  private past: InlineDraft[] = []
  private future: InlineDraft[] = []
  private cut?: { token: string; parts: InlinePart[]; expires: number }


  current(value: string) {
    if (this.draft && inlineDisplay(this.draft.parts) === value) return this.draft
    return plain(value)
  }

  private remember(stack: InlineDraft[], draft: InlineDraft) {
    stack.push(draft)
    if (stack.length > 32) stack.shift()
  }

  save(next: InlineDraft) {
    this.draft = next
    this.restoredSelection = undefined

    return next
  }

  restore(next: InlineDraft) {
    this.save(next)
    this.restoredSelection = next
  }

  removeAttachment(value: string, id: string, start: number, end: number) {
    const prior = { ...this.current(value), start, end }
    this.remember(this.past, prior)
    this.future = []
    return this.save({ ...prior, parts: prior.parts.filter(p => p.type !== "attachment" || p.attachmentId !== id) })
  }

  edit(value: string, start: number, end: number, insert: InlinePart[], cut = false) {
    const prior = { ...this.current(value), start, end }
    this.remember(this.past, prior)
    this.future = []
    return this.save(replaceInline(prior.parts, start, end, insert, cut))
  }

  /** Slash commands and prompt history replace the text, leaving cards in the draft. */
  replaceText(previous: string, value: string) {
    const draft = this.current(previous)
    if (!draft.parts.some(part => part.type === "attachment")) return undefined
    if (previous === value) return draft
    return this.edit(previous, 0, previous.length, value ? [{ type: "text", text: value }] : [])
  }

  change(previous: string, value: string, caret: number) {
    const prior = this.current(previous)
    this.remember(this.past, prior)
    this.future = []
    return this.save(reconcileInline(prior, value, caret))
  }

  undo(value: string, redo: boolean) {
    const current = this.current(value)
    const from = redo ? this.future : this.past
    const next = from.pop()
    if (!next) return
    this.remember(redo ? this.past : this.future, current)
    return this.save(next)
  }

  clear() {
    this.past = []
    this.future = []
    this.cut = undefined
    this.save(plain(""))
  }

  rememberSelection(value: string, start: number, end: number) {
    const current = this.current(value)
    if (current.parts.some(part => part.type !== "text") && (start !== current.start || end !== current.end)) {
      this.save({ ...current, start, end })
      this.onSelectionChange?.()
    }
  }

  historyIds() {
    return new Set([...this.past, ...this.future].flatMap(draft =>
      draft.parts.flatMap(part => part.type === "attachment" ? [part.attachmentId] : [])))
  }

  semanticParts(value: string, threadDraft?: InlineDraft) {
    // A delayed receipt may outlive the editor instance that submitted this text.
    const draft = threadDraft && inlineDisplay(threadDraft.parts) === value
      ? threadDraft : this.current(value)
    return draft.parts.some(part => part.type !== "text") ? expandedParts(draft.parts) : undefined
  }

  parts(value: string) { return expandedParts(this.current(value).parts) }

  cutToken(value: string, start: number, end: number) {
    const ranges = inlineRanges(this.current(value).parts).filter(row => row.start < end && row.end > start)
    if (!ranges.some(row => row.part.type !== "text")) return
    const parts = ranges.map(row => row.part.type === "text"
      ? { type: "text" as const, text: row.label.slice(Math.max(0, start - row.start), end - row.start) }
      : row.part)
    this.cut = { token: crypto.randomUUID(), parts, expires: Date.now() + 120_000 }
    return this.cut.token
  }

  takeCut(token: string, available: (id: string) => boolean) {
    const cut = this.cut
    if (!cut || cut.token !== token || Date.now() >= cut.expires) return
    this.cut = undefined
    if (cut.parts.some(part => part.type === "attachment" && !available(part.attachmentId))) return
    return cut.parts
  }

  copied(value: string, start: number, end: number) {
    return inlineRanges(this.current(value).parts).filter(row => row.end > start && row.start < end)
      .map(row => row.part.type === "paste" ? row.part.text : row.label.slice(Math.max(0, start - row.start), end - row.start)).join("")
  }
}
