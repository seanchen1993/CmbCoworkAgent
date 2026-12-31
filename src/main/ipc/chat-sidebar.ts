import {
  onCommittedSidebarDeletion,
  onThreadDirectoryIdentityChanged
} from "../db/thread-directory-lifecycle"
import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron"
import { getDb, getThreadCore, getThreadRowLifetime } from "../db"
import {
  applyPinChange,
  readLastChat,
  readRecentChats,
  readPins,
  saveLastChat,
  savePinChange,
  type PinState
} from "../db/sidebar-pins"
import { getUserInfo } from "../storage"
import { resolveSidebarSession } from "../services/sidebar-session"
import { matchesThreadIncarnation } from "../services/thread-incarnation"
import { readSidebarInWorker } from "../thread-metadata-hydration/client"
import {
  isSidebarChat,
  sidebarIdentity,
  sidebarWorkBinding,
  type SidebarGuard,
  type SidebarIdentity,
  type SidebarQuery,
  type SidebarWrite,
  type SidebarPreferences
} from "../../shared/chat-sidebar"
import { matchesThreadIncarnationSnapshot } from "../../shared/thread-incarnation"

function account() {
  try {
    return resolveSidebarSession(getUserInfo())
  } catch {
    return resolveSidebarSession(null)
  }
}

function validId(id: unknown): id is string {
  return (
    typeof id === "string" && id.length > 0 && Array.from(id).length <= 4096 && !id.includes("\0")
  )
}

export function validateSidebarQuery(query: SidebarQuery): SidebarQuery {
  if (!query || !["created", "updated"].includes(query.sort)) throw new Error("无效的排序方式")
  const { sort, ids, before } = query
  if (ids !== undefined) {
    if (
      before !== undefined ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 128 ||
      !ids.every(validId)
    )
      throw new Error("无效的会话批次")
    return { ids: [...new Set(ids)], sort }
  }
  if (before === undefined) return { sort }
  if (!before || !Number.isSafeInteger(before.time) || !validId(before.id))
    throw new Error("无效的会话游标")
  return { sort, before: { id: before.id, time: before.time } }
}

function validIdentity(target: SidebarIdentity) {
  const token = target?.incarnation?.token
  return (
    validId(target?.id) &&
    (token === null || validId(token)) &&
    Number.isSafeInteger(target.incarnation.legacyCreatedAt)
  )
}

function sameChat(current: SidebarIdentity | undefined, target: SidebarIdentity) {
  return (
    current?.id === target.id &&
    matchesThreadIncarnationSnapshot(current.incarnation, target.incarnation)
  )
}

function currentMetadata(target: SidebarIdentity) {
  if (!validIdentity(target)) throw new Error("会话身份无效")
  const row = getThreadCore(target.id)
  if (!row || !matchesThreadIncarnation(row, target.incarnation)) return null
  const metadata = JSON.parse(row.metadata ?? "{}")
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
    throw new Error("无法确认会话归属")
  return isSidebarChat(target.id, metadata) ? metadata : null
}

export function checkSession(session: string) {
  const current = account()
  if (current.session !== session) throw new Error("用户已切换，请刷新会话列表")
  return current
}

export function checkSidebarGuard(id: string, guard: SidebarGuard, allowReadOnly = false) {
  checkSession(guard.session)
  const metadata = guard.id === id && currentMetadata(guard)
  if (
    !metadata ||
    guard.workspace !== (metadata.workspacePath ?? null) ||
    Boolean(guard.inbox) !== (metadata.targetKind === "inbox") ||
    guard.workBinding !== sidebarWorkBinding(metadata) ||
    guard.readOnly !== Boolean(metadata.remoteReadOnly) ||
    (guard.readOnly && !allowReadOnly)
  )
    throw new Error("会话或归属已变化，请刷新后重试")
}

export function registerChatSidebar(
  ipc: IpcMain,
  assertSender: (event: IpcMainInvokeEvent) => void
) {
  const readers = new Set<WebContents>()
  function subscribe(sender: WebContents) {
    if (readers.has(sender)) return
    readers.add(sender)
    sender.once("destroyed", () => readers.delete(sender))
  }
  function invalidate(except?: WebContents) {
    for (const sender of readers) {
      if (sender === except) continue
      try {
        if (!sender.isDestroyed()) sender.send("threads:sidebar-invalidated")
      } catch {
        // Committed changes survive renderer shutdown. Focus also revalidates.
        readers.delete(sender)
      }
    }
  }
  onCommittedSidebarDeletion(() => invalidate())

  const temporary = new WeakMap<WebContents, SidebarPreferences>()
  function preferences(event: IpcMainInvokeEvent): SidebarPreferences {
    const { session, scope } = account()
    if (scope) return { ...readPins(getDb(), scope), session, temporary: false }
    const cached = temporary.get(event.sender)
    return cached?.session === session
      ? cached
      : { session, temporary: true, revision: 0, sort: "created", pins: [] }
  }

  function write(event: IpcMainInvokeEvent, request: SidebarWrite) {
    assertSender(event)
    const { scope, session } = checkSession(request.session)
    const validate = () => {
      if (request.action === "sort") {
        if (!["created", "updated"].includes(request.sort)) throw new Error("无效的排序方式")
      } else {
        if (
          !["pin", "up", "down", "unpin"].includes(request.action) ||
          !validIdentity(request.target)
        )
          throw new Error("无效的置顶操作")
        // Unpin may also remove stale references left by a downgrade. It must never
        // remove a replacement pin that happens to have the same thread ID.
        const pin = preferences(event).pins.find((item) => item.id === request.target.id)
        if (
          (pin && !matchesThreadIncarnationSnapshot(pin.incarnation, request.target.incarnation)) ||
          (request.action !== "unpin" && !currentMetadata(request.target))
        )
          throw new Error("会话已变化，请刷新后重试")
      }
    }
    let next: PinState
    if (scope) {
      next = savePinChange(getDb(), scope, request.revision, request, validate)
    } else {
      validate()
      next = applyPinChange(preferences(event), request.revision, request)
    }
    const result = { ...next, session, temporary: !scope }
    if (!scope) temporary.set(event.sender, result)
    else if (result.revision !== request.revision) invalidate(event.sender)
    return result
  }

  ipc.handle(
    "threads:sidebar-preferences",
    (event, includeLastChat?: boolean, includeRecent?: boolean) => {
      assertSender(event)
      subscribe(event.sender)
      try {
        const prefs = preferences(event)
        if (includeRecent === true && !prefs.temporary) {
          const { scope } = checkSession(prefs.session)
          if (scope) prefs.recent = readRecentChats(getDb(), scope).filter(validIdentity)
        }
        if (includeLastChat === true && !prefs.temporary) {
          const { scope } = checkSession(prefs.session)
          if (scope) {
            const lastChat = readLastChat(getDb(), scope)
            if (lastChat && validIdentity(lastChat)) return { ...prefs, lastChat }
          }
        }
        return prefs
      } catch {
        // Keep the ordinary reader available only with a verified session.
        return {
          session: account().session,
          temporary: false,
          unavailable: true,
          revision: -1,
          sort: "created",
          pins: []
        } satisfies SidebarPreferences
      }
    }
  )
  // A sidebar click already confirms one ID in the worker. Retain just that
  // identity, never the metadata or history, and invalidate it on a route change.
  let confirmed:
    | {
        senderId: number
        session: string
        id: string
        lifetime: string
        identity?: SidebarIdentity
      }
    | undefined
  onThreadDirectoryIdentityChanged((id) => {
    if (confirmed?.id === id) confirmed = undefined
  })
  let selection = 0
  ipc.handle(
    "threads:sidebar-remember",
    async (event, target: SidebarIdentity, session: string, automatic?: boolean) => {
      assertSender(event)
      const { scope } = checkSession(session)
      if (!scope) return
      if (!validIdentity(target)) throw new Error("会话身份无效")
      // Even returning to the already saved chat supersedes a pending lookup.
      const request = ++selection
      if (
        sameChat(readLastChat(getDb(), scope), target) &&
        (automatic === true || sameChat(readRecentChats(getDb(), scope)[0], target))
      )
        return
      const lifetime = getThreadRowLifetime(target.id)
      if (lifetime === null) throw new Error("会话已删除")
      if (
        confirmed?.senderId === event.sender.id &&
        confirmed.session === session &&
        confirmed.lifetime === lifetime &&
        sameChat(confirmed.identity, target)
      ) {
        saveLastChat(getDb(), scope, target, automatic !== true)
        return
      }
      // Search and other entry points may not have a preceding sidebar click.
      // Retry once if a concurrent metadata edit made the worker snapshot stale.
      let changed = false
      const unsubscribe = onThreadDirectoryIdentityChanged((id) => {
        if (id === target.id) changed = true
      })
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          changed = false
          const page = await readSidebarInWorker({ sort: "created", ids: [target.id] })
          if (request !== selection) return
          assertSender(event)
          checkSession(session)
          if (getThreadRowLifetime(target.id) !== lifetime) break
          if (changed) continue
          const row = page.threads[0]
          if (!row || !sameChat(sidebarIdentity(row), target)) break
          saveLastChat(getDb(), scope, target, automatic !== true)
          return
        }
        throw new Error("会话已变化，无法保存上次位置")
      } finally {
        unsubscribe()
      }
    }
  )
  ipc.handle("threads:sidebar-change", write)
  ipc.handle("threads:sidebar-page", async (event, query: SidebarQuery, session: string) => {
    assertSender(event)
    checkSession(session)
    const validated = validateSidebarQuery(query)
    const id = validated.ids?.length === 1 ? validated.ids[0] : undefined
    const lifetime = id ? getThreadRowLifetime(id) : null
    const pending =
      id && lifetime != null ? { senderId: event.sender.id, session, id, lifetime } : undefined
    if (pending) confirmed = pending
    const result = await readSidebarInWorker(validated)
    assertSender(event)
    checkSession(session)
    const row = result.threads[0]
    if (pending && confirmed === pending && row?.thread_id === pending.id) {
      confirmed.identity = sidebarIdentity(row)
    }
    return result
  })
}
