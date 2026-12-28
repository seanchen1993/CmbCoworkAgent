import { useEffect, useRef } from "react"
import { create } from "zustand"
import { useAppStore } from "@/lib/store"
import type { DesignGroupMeta, SessionMeta } from "./types"
import { createDesignDraft, type DesignDraftState } from "./use-design-draft"
import { getDesignSessionClient } from "./session-client"

export type DesignEntryIntent = "draw" | "ai" | "import" | "restore"
export interface DesignTransientNavigation {
  search: string
  hash: string
}
export type DesignTarget =
  | { kind: "draft"; draft: DesignDraftState }
  | {
      kind: "session"
      id: string
      groupId: string | null
      entryIntent: DesignEntryIntent
      preserved?: DesignDraftState
      transientNavigation?: DesignTransientNavigation
    }
  | { kind: "group"; id: string }

function readPreference(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function writePreference(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    /* In-memory settings still work when storage is unavailable. */
  }
}
const drafts = new Map<string | null, DesignDraftState>()
const conversations = new Map<string, boolean>()
let guard: (() => Promise<boolean>) | undefined
let intent = 0
let coldStart = true
let creation: Promise<void> | undefined
let waitForCreation = true
const navigationHistory: DesignTarget[] = []
let navigationHistoryIndex = -1
let replayingHistory = false

export function sanitizeDesignNavigationTarget(
  target: DesignTarget,
  sessions: ReadonlyArray<SessionMeta>,
  groups: ReadonlyArray<{ id: string }>
): DesignTarget | null {
  if (target.kind === "draft") return target
  if (target.kind === "group")
    return groups.some((group) => group.id === target.id) ? target : null
  const meta = sessions.find((item) => item.id === target.id)
  if (!meta) return null
  const groupId = meta.groupId ?? null
  return target.groupId === groupId ? target : { ...target, groupId }
}

function sanitizeNavigationTarget(target: DesignTarget): DesignTarget | null {
  const client = getDesignSessionClient()
  return sanitizeDesignNavigationTarget(target, client.list(), client.listGroups())
}

function pruneNavigationHistory() {
  const previousIndex = navigationHistoryIndex
  const retained: DesignTarget[] = []
  let retainedIndex = -1
  navigationHistory.forEach((target, index) => {
    const live = sanitizeNavigationTarget(target)
    if (!live) return
    if (index === previousIndex) retainedIndex = retained.length
    retained.push(live)
  })
  navigationHistory.splice(0, navigationHistory.length, ...retained)
  navigationHistoryIndex = retainedIndex >= 0
    ? retainedIndex
    : Math.min(previousIndex, navigationHistory.length - 1)
  syncHistoryState()
}

function syncHistoryState() {
  controller.setState({
    canGoBack: navigationHistoryIndex > 0,
    canGoForward: navigationHistoryIndex >= 0 && navigationHistoryIndex < navigationHistory.length - 1
  })
}

function retainedDraft(group?: DesignGroupMeta) {
  const key = group?.id ?? null
  const draft = drafts.get(key) ?? createDesignDraft(group)
  drafts.set(key, draft)
  return draft
}

interface Workspace {
  target: DesignTarget
  epoch: number
  searchFocus: number
  searchQuery: string
  expandedGroups: Set<string>
  sessionListCollapsed: boolean
  confirmImportCancellation: ((leave: boolean) => void) | null
  conversationOpen: boolean
  creating: boolean
  error: string
  canGoBack: boolean
  canGoForward: boolean
  toggleSessionListCollapsed: () => void
  focusDesignSearch: () => void
  onConversationOpenChange: (open: boolean) => void
  goBack: () => Promise<boolean>
  goForward: () => Promise<boolean>
  goHome: () => Promise<boolean>
}

export const useDesignWorkspaceController = create<Workspace>((set, get) => ({
  target: { kind: "draft", draft: retainedDraft() },
  epoch: 0,
  searchFocus: 0,
  searchQuery: "",
  expandedGroups: new Set(),
  sessionListCollapsed: false,
  confirmImportCancellation: null,
  conversationOpen: true,
  creating: false,
  error: "",
  canGoBack: false,
  canGoForward: false,
  toggleSessionListCollapsed() {
    set((state) => ({ sessionListCollapsed: !state.sessionListCollapsed }))
  },
  focusDesignSearch() {
    useAppStore.getState().setSidebarCollapsed(false)
    set((state) => ({ searchFocus: state.searchFocus + 1 }))
  },
  onConversationOpenChange(open) {
    const { target } = get()
    if (target.kind === "session") conversations.set(target.id, open)
    set({ conversationOpen: open })
  },
  async goBack() {
    pruneNavigationHistory()
    if (navigationHistoryIndex <= 0) return false
    const nextIndex = navigationHistoryIndex - 1
    const target = navigationHistory[nextIndex]
    return guardDesignNavigation(() => {
      const live = sanitizeNavigationTarget(target)
      if (!live) {
        pruneNavigationHistory()
        return
      }
      replayingHistory = true
      navigationHistoryIndex = nextIndex
      show(live)
      replayingHistory = false
      syncHistoryState()
    })
  },
  async goForward() {
    pruneNavigationHistory()
    if (navigationHistoryIndex < 0 || navigationHistoryIndex >= navigationHistory.length - 1)
      return false
    const nextIndex = navigationHistoryIndex + 1
    const target = navigationHistory[nextIndex]
    return guardDesignNavigation(() => {
      const live = sanitizeNavigationTarget(target)
      if (!live) {
        pruneNavigationHistory()
        return
      }
      replayingHistory = true
      navigationHistoryIndex = nextIndex
      show(live)
      replayingHistory = false
      syncHistoryState()
    })
  },
  async goHome() {
    const target = get().target
    if (target.kind === "session" && target.groupId)
      return guardDesignNavigation(() => show({ kind: "group", id: target.groupId! }))
    return guardDesignNavigation(() => show({ kind: "draft", draft: retainedDraft() }))
  }
}))

const controller = useDesignWorkspaceController
export function registerDesignGuard(check: () => Promise<boolean>) {
  guard = check
  return () => {
    if (guard === check) guard = undefined
  }
}

export function confirmLeavingDesignImport() {
  return new Promise<boolean>((resolve) => {
    controller.getState().confirmImportCancellation?.(false)
    controller.setState({
      confirmImportCancellation: (leave) => {
        controller.setState({ confirmImportCancellation: null })
        resolve(leave)
      }
    })
  })
}

export function reportDesignError(error: unknown) {
  controller.setState({ error: error instanceof Error ? error.message : String(error) })
}

/** Only the most recent destination may win after a save or a native picker. */
export async function guardDesignNavigation(action: () => void, current = () => true) {
  const token = ++intent
  try {
    if (creation && waitForCreation) await creation
    if (token !== intent || !current() || (guard && !(await guard()))) return false
    // A capture can finish and begin committing while the editor is flushing.
    if (creation && waitForCreation) await creation
    if (token !== intent || !current()) return false
    controller.setState((state) => ({ epoch: state.epoch + 1, error: "" }))
    action()
    return true
  } catch (error) {
    reportDesignError(error)
    return false
  }
}

export function beginDesignCreation(blockNavigation = true) {
  if (creation) return
  waitForCreation = blockNavigation
  let release!: () => void
  creation = new Promise<void>((resolve) => {
    release = resolve
  })
  controller.setState({ creating: true })
  const pending = creation
  return () => {
    if (creation !== pending) return
    creation = undefined
    controller.setState({ creating: false })
    release()
  }
}

function show(target: DesignTarget) {
  coldStart = false
  const conversationOpen =
    target.kind !== "session" ||
    (conversations.get(target.id) ??
      (target.entryIntent === "ai" || target.entryIntent === "restore"))
  if (target.kind === "session") {
    conversations.set(target.id, conversationOpen)
  }
  writePreference("design_last_session", target.kind === "session" ? target.id : null)
  if (!replayingHistory) {
    navigationHistory.splice(navigationHistoryIndex + 1)
    navigationHistory.push(target)
    navigationHistoryIndex = navigationHistory.length - 1
  }
  controller.setState((state) => ({ target, conversationOpen, epoch: state.epoch + 1 }))
  syncHistoryState()
}

export function showDesignSession(
  id: string,
  entryIntent: DesignEntryIntent = "restore",
  preserved?: DesignDraftState,
  transientNavigation?: DesignTransientNavigation
) {
  const client = getDesignSessionClient()
  const meta = client.list().find((item) => item.id === id)
  if (!meta) throw new Error("设计已被删除")
  show({ kind: "session", id, entryIntent, groupId: meta.groupId ?? null, preserved, transientNavigation })
}
export function openDesignSession(id: string) {
  return guardDesignNavigation(() => showDesignSession(id))
}

export function navigateDesignRoute(
  id: string,
  transientNavigation: DesignTransientNavigation,
  entryIntent: DesignEntryIntent = "restore"
) {
  return guardDesignNavigation(() => showDesignSession(id, entryIntent, undefined, transientNavigation))
}
export function openDesignGroup(id: string) {
  return guardDesignNavigation(() => {
    if (
      !getDesignSessionClient()
        .listGroups()
        .some((g) => g.id === id)
    )
      throw new Error("分组已删除")
    show({ kind: "group", id })
  })
}
export function resumeDraft(draft: DesignDraftState) {
  return guardDesignNavigation(() => show({ kind: "draft", draft }))
}
export function retainedDesignDrafts() {
  return [...drafts.values()].filter((item) => item.dirty)
}
export function finishDesignDraft(draft: DesignDraftState) {
  if (drafts.get(draft.groupId) === draft) drafts.delete(draft.groupId)
}
export function newDesignDraft(
  group?: DesignGroupMeta,
  systemId?: string | null,
  after?: () => void,
  current?: () => boolean
) {
  return guardDesignNavigation(() => {
    const id = group?.id ?? null
    if (drafts.get(id)?.dirty && !window.confirm("当前草稿有未发送的更改，确认替换草稿？")) return
    const draft = createDesignDraft(group, systemId)
    drafts.set(id, draft)
    show({ kind: "draft", draft })
    after?.()
  }, current)
}

export function reassignDraft(draft: DesignDraftState, id: string | null) {
  return guardDesignNavigation(
    () => {
      if (drafts.get(id)?.dirty && !window.confirm("确认替换目标位置的草稿？")) return
      finishDesignDraft(draft)
      const next = {
        ...draft,
        groupId: id,
        draftId: crypto.randomUUID(),
        candidateId: undefined,
        canvasRequest: undefined
      }
      drafts.set(id, next)
      show({ kind: "draft", draft: next })
    },
    () => {
      const { target } = controller.getState()
      return target.kind === "draft" && target.draft === draft
    }
  )
}

export function reconcileDesignTarget(index: SessionMeta[], explicit: boolean) {
  pruneNavigationHistory()
  const { target } = controller.getState()
  const groups = getDesignSessionClient().listGroups()
  const exists = (id: string | null) => groups.some((item) => item.id === id)
  if (coldStart) {
    coldStart = false
    const lastId = readPreference("design_last_session")
    const last = index.find((item) => item.id === lastId)
    if (
      !explicit &&
      last &&
      ["generating", "asking", "waiting_approval"].includes(last.generationState ?? "")
    ) {
      showDesignSession(last.id)
      return
    }
  }
  if (target.kind === "draft") return
  if (target.kind === "session") {
    const meta = index.find((item) => item.id === target.id)
    if (meta) {
      if (target.groupId !== (meta.groupId ?? null))
        controller.setState({ target: { ...target, groupId: meta.groupId ?? null } })
      return
    }
    conversations.delete(target.id)
    if (target.groupId && exists(target.groupId)) return show({ kind: "group", id: target.groupId })
  } else if (exists(target.id)) return
  show({ kind: "draft", draft: retainedDraft() })
}

/** Mounted in App, also while the standalone market or requirements tab is visible. */
export function useDesignMarketIntent(activate: () => void) {
  const nonce = useAppStore((state) => state.designMarketCreateNonce)
  const handled = useRef<number | undefined>(undefined)
  useEffect(() => {
    const app = useAppStore.getState()
    const pending = app.designMarketPendingCreate
    if (!pending || nonce !== app.designMarketCreateNonce || handled.current === nonce) return
    handled.current = nonce
    const current = () => useAppStore.getState().designMarketCreateNonce === nonce
    void newDesignDraft(undefined, pending.systemLocalId, activate, current).then(() => {
      if (current()) app.consumeDesignMarketPendingCreate(nonce)
    })
  }, [nonce, activate])
}
