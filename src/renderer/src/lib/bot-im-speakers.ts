import type { BotImSpeaker } from "../../../shared/bots/im-mentions"

interface MemberRoleChange {
  bindingId: string
  bindingVersion: number
  memberRef: string
  roles: string[]
}

const roleListeners = new Set<(change: MemberRoleChange) => void>()

export function notifyImMemberRoles(bindingId: string, bindingVersion: number, memberRef: string, roles: string[]) {
  for (const notify of roleListeners) notify({ bindingId, bindingVersion, memberRef, roles })
}

export function onImMemberRoles(listener: (change: MemberRoleChange) => void) {
  roleListeners.add(listener)
  return () => { roleListeners.delete(listener) }
}

type Subscriber = () => void

/** One binding and grant per instance. Virtuoso mounts rows in groups; query those IDs
 * together and retain only subscribed rows. No polling or requests on streamed tokens. */
export function imSpeakerDirectory(lookup: (ids: string[]) => Promise<Record<string, BotImSpeaker>>) {
  const speakers = new Map<string, BotImSpeaker>()
  const observers = new Map<string, Set<Subscriber>>()
  const pending = new Set<string>()
  let loading = false
  let revision = 0

  function update(id: string, speaker?: BotImSpeaker) {
    const listeners = observers.get(id)
    if (!listeners) return
    if (speaker) speakers.set(id, speaker)
    else speakers.delete(id)
    for (const listener of listeners) listener()
  }
  async function flush() {
    while (pending.size) {
      const batch: string[] = []
      for (const id of pending) {
        pending.delete(id)
        if (observers.has(id)) batch.push(id)
        if (batch.length === 100) break
      }
      if (!batch.length) break
      const current = revision
      try {
        const result = await lookup(batch)
        if (current === revision)
          for (const id of batch) update(id, Object.hasOwn(result, id) ? result[id] : undefined)
      } catch {
        // An account switch or revocation can invalidate an otherwise mounted view.
        // Clear its labels. A failed directory read must never hide chat content.
        if (current === revision) {
          pending.clear()
          for (const id of speakers.keys()) update(id)
        }
      }
    }
    loading = false
  }
  function queue(id: string) {
    pending.add(id)
    if (loading) return
    loading = true
    queueMicrotask(() => { void flush() })
  }

  function refresh() {
    revision++
    for (const id of observers.keys()) queue(id)
  }

  return {
    read(id?: string) { return id ? speakers.get(id) : undefined },
    subscribe(id: string, listener: Subscriber) {
      const current = observers.get(id)
      if (current) current.add(listener)
      else {
        observers.set(id, new Set([listener]))
        queue(id)
      }
      return () => {
        const group = observers.get(id)
        group?.delete(listener)
        if (!group?.size) {
          observers.delete(id)
          speakers.delete(id)
          pending.delete(id)
        }
      }
    },
    refresh,
    setRoles(memberRef: string, roles: string[]) {
      // Ignore replies issued before the edit was acknowledged.
      if (loading) refresh()
      for (const [id, speaker] of speakers)
        if (speaker.memberRef === memberRef) update(id, { ...speaker, businessRoles: roles })
    }
  }
}
