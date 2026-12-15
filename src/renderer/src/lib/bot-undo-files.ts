import { MAX_ATTACHMENT_TOTAL_BYTES } from "../../../shared/file-attachment"

/** Temporary payloads used only while undo can recover an edit. */
export class BotUndoFiles<T> {
  private entries = new Map<string, { value: T; bytes: number; timer: ReturnType<typeof setTimeout> }>()
  private bytes = 0

  remember(id: string, value: T, bytes: number) {
    this.take(id)
    if (bytes > MAX_ATTACHMENT_TOTAL_BYTES) return
    const timer = setTimeout(() => this.take(id), 120000)
    this.entries.set(id, { value, bytes, timer })
    this.bytes += bytes
    while (this.entries.size > 32 || this.bytes > MAX_ATTACHMENT_TOTAL_BYTES)
      this.take(this.entries.keys().next().value!)
  }

  take(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    this.bytes -= entry.bytes
    clearTimeout(entry.timer)
    return entry.value
  }

  clear() {
    for (const id of this.entries.keys()) this.take(id)
  }
}
