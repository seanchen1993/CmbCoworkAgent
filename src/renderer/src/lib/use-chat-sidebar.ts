import { useEffect, useMemo, useSyncExternalStore } from "react"
import { recentChats, useChatVisits } from "./chat-visits"
import { SidebarDirectory } from "./chat-sidebar-directory"
import { observeSidebarChanges } from "./chat-sidebar-events"
import { useAppStore } from "./store"

let shared: SidebarDirectory | undefined
let subscribers = 0
let unsubscribe: (() => void) | undefined

function connect(directory: SidebarDirectory) {
  if (!subscribers++) {
    const off = observeSidebarChanges(directory.invalidate)
    const changed = window.api.threads.onThreadsChanged(directory.reload)
    const pins = window.api.threads.onSidebarInvalidated(directory.reload)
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
    unsubscribe = () => {
      off()
      changed()
      pins()
      project()
      account()
      window.removeEventListener("focus", directory.reload)
    }
    directory.reload()
  }
  return () => {
    if (!--subscribers) {
      unsubscribe?.()
      directory.reset()
    }
  }
}

function getDirectory() {
  return (shared ??= new SidebarDirectory(window.api.threads))
}

export function useChatSidebar(enabled: boolean, currentId: string | null) {
  const directory = getDirectory()
  const view = useSyncExternalStore(directory.subscribe, directory.snapshot)
  const account = useAppStore((state) => state.accountRevision)
  useEffect(() => {
    if (enabled) return connect(directory)
    return undefined
  }, [directory, enabled])
  useEffect(() => {
    if (enabled && currentId) directory.invalidate(currentId)
  }, [directory, enabled, currentId, account, view.preferences?.sort])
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
