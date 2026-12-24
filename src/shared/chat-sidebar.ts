import { isLocalWorkConversation, isRegularChatThread } from "./thread-search-scope"
import type { ThreadIncarnationSnapshot } from "./thread-incarnation"

export const MAX_CHAT_PINS = 20
export const RECENT_CHAT_LIMIT = 5
// Even if every pin was opened last, retain five ordinary conversations.
export const CHAT_HISTORY_LIMIT = MAX_CHAT_PINS + RECENT_CHAT_LIMIT
export type SidebarSort = "created" | "updated"
export interface SidebarCursor {
  time: number
  id: string
}
export interface SidebarQuery {
  mode?: "product"
  sort: SidebarSort
  before?: SidebarCursor
  ids?: string[]
}
export interface SidebarIdentity {
  id: string
  incarnation: ThreadIncarnationSnapshot
}

export function sidebarIdentity(thread: {
  thread_id: string
  created_at: Date
  metadata?: Record<string, unknown>
}): SidebarIdentity {
  const token = thread.metadata?.cmb_thread_incarnation
  return {
    id: thread.thread_id,
    incarnation: {
      token: typeof token === "string" ? token : null,
      legacyCreatedAt: +new Date(thread.created_at)
    }
  }
}

export interface SidebarGuard extends SidebarIdentity {
  session: string
  workspace: string | null
  readOnly: boolean
  inbox?: boolean
  workBinding?: string
}
export interface SidebarPreferences {
  session: string
  temporary: boolean
  unavailable?: boolean
  lastChat?: SidebarIdentity
  recent?: SidebarIdentity[]
  revision: number
  sort: SidebarSort
  pins: SidebarIdentity[]
}
export type SidebarChange =
  | { action: "sort"; sort: SidebarSort }
  | { action: "pin" | "unpin" | "up" | "down"; target: SidebarIdentity }
export type SidebarWrite = SidebarChange & { session: string; revision: number }

export function sidebarWorkBinding(metadata?: Record<string, unknown>) {
  if (!metadata?.botId && !metadata?.botWorkId) return undefined
  return JSON.stringify([
    metadata.botId,
    metadata.botHostId,
    metadata.botWorkId,
    metadata.botAudienceKey,
    metadata.botLocalConversation,
    metadata.botMockBindingId,
    metadata.botMockTransport
  ])
}

export function isSidebarChat(id: string, metadata: Record<string, unknown>) {
  const row = { thread_id: id, metadata }
  return isRegularChatThread(row) && (!metadata.botId || isLocalWorkConversation(row))
}

export function isProductSidebarChat(id: string, metadata: Record<string, unknown>) {
  return typeof metadata.requirementId === "string" && Boolean(metadata.requirementId.trim()) &&
    metadata.productDraftInit !== true && isSidebarChat(id, { ...metadata, requirementId: undefined })
}

const encoder = new TextEncoder()

/** SQLite BINARY on UTF-8 databases. JS relational comparison uses UTF-16. */
export function compareThreadIdsDesc(a: string, b: string): number {
  if (a === b) return 0
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return right[i] - left[i]
  }
  return right.length - left.length
}

export function compareCursors(a: SidebarCursor, b: SidebarCursor) {
  return b.time - a.time || compareThreadIdsDesc(a.id, b.id)
}

export function changePinOrder(
  pins: SidebarIdentity[],
  change: Exclude<SidebarChange, { action: "sort" }>
) {
  const next = pins.slice()
  const index = pins.findIndex((pin) => pin.id === change.target.id)
  if (change.action === "pin") {
    if (index >= 0) return pins
    if (pins.length >= MAX_CHAT_PINS) throw new Error("最多置顶 20 条会话，请先取消一条置顶")
    next.unshift(change.target)
  } else if (index < 0) {
    return pins
  } else if (change.action === "unpin") {
    next.splice(index, 1)
  } else {
    const to = index + (change.action === "up" ? -1 : 1)
    if (to < 0 || to >= pins.length) return pins
    next.splice(to, 0, ...next.splice(index, 1))
  }
  return next
}

export const SIDEBAR_EXACT_FIELDS = [
  "cmb_thread_incarnation",
  "productDraftInit",
  "requirementId",
  "workspacePath",
  "botId",
  "botHostId",
  "botWorkId",
  "botAudienceKey",
  "botLocalConversation",
  "botMockBindingId",
  "botMockTransport",
  "botGroupId",
  "remoteReadOnly",
  "targetKind",
  "agentMode",
  "scheduledTaskId",
  "chatProject"
] as const
