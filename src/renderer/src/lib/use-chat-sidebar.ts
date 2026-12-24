import { useEffect, useMemo, useSyncExternalStore } from "react"
import { recentChats, useChatVisits } from "./chat-visits"
import { SidebarDirectory } from "./chat-sidebar-directory"
import { observeSidebarChanges } from "./chat-sidebar-events"
import { useAppStore } from "./store"

let shared: SidebarDirectory | undefined
const connections = new Map<SidebarDirectory, { subscribers: number; unsubscribe?: () => void }>()

function connect(directory: SidebarDirectory, onPinInvalidated?: (callback: () => void) => () => void) {
  const connection: { subscribers: number; unsubscribe?: () => void } =
    connections.get(directory) ?? { subscribers: 0 }
  connections.set(directory, connection)
  if (!connection.subscribers++) {
    const off = observeSidebarChanges(directory.invalidate)
    const changed = window.api.threads.onThreadsChanged(directory.reload)
    const pins = onPinInvalidated?.(directory.reload)
    const project = window.api.threads.onChatProjectChanged((change) => {
      if (change.kind === "thread") directory.invalidate(change.id)
    })
    const account = useAppStore.subscribe((state, prev) => {
      if (state.accountRevision !== prev.accountRevision) {
        directory.reset()
        directory.reload()
      }
    })
    window.addEventListener("focus", directory.reload)
    connection.unsubscribe = () => {
      off()
      changed()
      pins?.()
      project()
      account()
      window.removeEventListener("focus", directory.reload)
    }
    directory.reload()
  }
  return () => {
    if (!--connection.subscribers) {
      connection.unsubscribe?.()
      connections.delete(directory)
      directory.reset()
    }
  }
}

export function useSidebarDirectory(directory: SidebarDirectory, enabled: boolean, currentId: string | null, onPinInvalidated?: (callback: () => void) => () => void) {
  const view = useSyncExternalStore(directory.subscribe, directory.snapshot)
  const account = useAppStore(state => state.accountRevision)
  useEffect(() => {
    if (enabled) return connect(directory, onPinInvalidated)
    return undefined
  }, [directory, enabled, onPinInvalidated])
  useEffect(() => {
    if (enabled && currentId) directory.invalidate(currentId)
  }, [directory, enabled, currentId, account, view.preferences?.sort])
  return { directory, view }
}

export function useChatSidebar(enabled: boolean, currentId: string | null) {
  const directory = shared ??= new SidebarDirectory(window.api.threads)
  const { view } = useSidebarDirectory(directory, enabled, currentId, window.api.threads.onSidebarInvalidated)
  const local = useChatVisits((state) =>
    enabled && state.session === view.preferences?.session ? state.visits : undefined
  )
  const recent = useMemo(
    () =>
      enabled && view.preferences
        ? recentChats(local ?? [], view.recent, view.preferences.pins)
        : [],
    [enabled, local, view.recent, view.preferences]
  )
  return { directory, view, recent }
}
