type Listener = (id: string, deleted: boolean) => void
const listeners = new Set<Listener>()

export function observeSidebarChanges(listener: Listener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function invalidateSidebarRow(id: string, deleted = false) {
  for (const listener of listeners) listener(id, deleted)
}
