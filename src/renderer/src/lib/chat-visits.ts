import { create } from "zustand"
import {
  CHAT_HISTORY_LIMIT,
  RECENT_CHAT_LIMIT,
  type SidebarIdentity
} from "../../../shared/chat-sidebar"
import { matchesThreadIncarnationSnapshot } from "../../../shared/thread-incarnation"

// Shared across sidebar mounts. Anonymous visits never leave this renderer.
export const useChatVisits = create<{ session?: string; visits: SidebarIdentity[] }>(() => ({
  visits: []
}))

export function recordChatVisit(session: string, target: SidebarIdentity) {
  useChatVisits.setState((state) => {
    const previous = state.session === session ? state.visits : []
    return {
      session,
      visits: [target, ...previous.filter((row) => row.id !== target.id)].slice(
        0,
        CHAT_HISTORY_LIMIT
      )
    }
  })
}

export function forgetChatVisit(id: string) {
  useChatVisits.setState((state) =>
    state.visits.some((row) => row.id === id)
      ? { visits: state.visits.filter((row) => row.id !== id) }
      : state
  )
}

export function recentChats(
  visits: SidebarIdentity[],
  saved: SidebarIdentity[],
  pins: SidebarIdentity[]
) {
  const seen = new Set<string>()
  const recent: SidebarIdentity[] = []
  for (const row of [...visits, ...saved]) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    if (
      pins.some(
        (pin) =>
          pin.id === row.id && matchesThreadIncarnationSnapshot(row.incarnation, pin.incarnation)
      )
    )
      continue
    recent.push(row)
    if (recent.length === RECENT_CHAT_LIMIT) break
  }
  return recent
}
