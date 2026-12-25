interface Lookup {
  refs: Set<string>
  offset: number
  resumeAt: number
  timer?: ReturnType<typeof setTimeout>
  reading?: boolean
}

/** Best-effort discovery for new speakers. Only the gateway supports paging.
 * Coalesce a burst into one short pass; resume a large group on later activity
 * without keeping a second roster or scheduling periodic refreshes. */
export class GroupMemberWarmup {
  private readonly lookups = new Map<string, Lookup>()

  constructor(private readonly read: (
    id: string, version: number, refs: Set<string>, offset: number
  ) => Promise<number | undefined>) {}

  schedule(id: string, version: number, refs: readonly string[]): void {
    if (!refs.length) return
    const key = JSON.stringify([id, version])
    let lookup = this.lookups.get(key)
    if (!lookup) {
      if (this.lookups.size >= 32) {
        const idle = [...this.lookups].find(([, state]) => !state.timer && !state.reading)
        if (!idle) return
        this.lookups.delete(idle[0])
      }
      lookup = { refs: new Set(), offset: 0, resumeAt: 0 }
      this.lookups.set(key, lookup)
    }
    if (Date.now() < lookup.resumeAt) return
    for (const ref of refs) {
      if (lookup.refs.size >= 100) break
      lookup.refs.add(ref)
    }
    if (lookup.timer || lookup.reading) return
    const current = lookup
    current.timer = setTimeout(() => {
      current.timer = undefined
      void this.discover(key, id, version, current)
    }, 1500)
    current.timer.unref?.()
  }

  private async discover(key: string, id: string, version: number, lookup: Lookup): Promise<void> {
    lookup.reading = true
    try {
      for (let page = 0; page < 5 && this.lookups.get(key) === lookup; page++) {
        const next = await this.read(id, version, lookup.refs, lookup.offset)
        if (next === undefined) return
        lookup.offset = next
        if (!next || !lookup.refs.size) break
      }
      // Repeated unknown senders must not keep a large group scanning.
      if (lookup.refs.size) lookup.resumeAt = Date.now() + 60_000
    } catch {
      // Directory support is optional and an IM disconnect invalidates in-flight reads.
      lookup.resumeAt = Date.now() + 60_000
    } finally {
      lookup.refs.clear()
      lookup.reading = false
    }
  }

  clear(): void {
    for (const lookup of this.lookups.values()) clearTimeout(lookup.timer)
    this.lookups.clear()
  }
}
