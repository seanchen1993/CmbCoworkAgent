import { MAX_ATTACHMENT_TOTAL_BYTES } from "../../../shared/file-attachment"

/** Temporary payloads used only while undo can recover an edit. */
export class BotUndoFiles<T> {
  private entries = new Map<string, { value: T; bytes: number; timer: ReturnType<typeof setTimeout>; finish?: (restored: boolean) => void }>()
  private bytes = 0

  remember(id: string, value: T, bytes: number, finish?: (restored: boolean) => void) {
    this.remove(id, false)
    if (bytes > MAX_ATTACHMENT_TOTAL_BYTES) return finish?.(false)
    const timer = setTimeout(() => this.remove(id, false), 120000)
    this.entries.set(id, { value, bytes, timer, finish })
    this.bytes += bytes
    while (this.entries.size > 32 || this.bytes > MAX_ATTACHMENT_TOTAL_BYTES)
      this.remove(this.entries.keys().next().value!, false)
  }

  take(id: string) {
    return this.remove(id, true)
  }

  private remove(id: string, restored: boolean) {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    this.bytes -= entry.bytes
    clearTimeout(entry.timer)
    entry.finish?.(restored)
    return entry.value
  }

  clear() {
    for (const id of this.entries.keys()) this.remove(id, false)
  }
}
