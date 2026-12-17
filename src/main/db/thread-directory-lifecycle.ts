type Listener = (threadId: string) => void
const listeners = new Set<Listener>()

export function onThreadDirectoryIdentityChanged(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function publishThreadDirectoryIdentityChanged(threadId: string): void {
  for (const listener of listeners) {
    try {
      listener(threadId)
    } catch (error) {
      console.error("[ThreadDirectory] identity observer failed", error)
    }
  }
}

const deletedListeners = new Set<() => void>()

export function onCommittedSidebarDeletion(listener: () => void) {
  deletedListeners.add(listener)
  return () => { deletedListeners.delete(listener) }
}

export function notifySidebarDeletion() {
  for (const listener of deletedListeners) {
    try {
      listener()
    } catch (error) {
      console.error("[ThreadDirectory] deletion observer failed", error)
    }
  }
}
