import { create } from "zustand"
import { persist } from "zustand/middleware"
import type { BotDefinition, BotGroup } from "../../../../shared/bots/contracts"
import type { BotBoardScope, BotBoardWorkItem } from "../../../../shared/bots/work"
import type { BoardPreferences } from "../task-board/board-actions"
import type { BotChatRecipient } from "@/lib/bot-chat-recipients"
import { BotDraftFileTransfer, newChatFileLabels, newChatFileText } from "@/lib/bot-new-chat-files"

/** A fresh process restores the local question and labels, never live File references. */
export function createBotNewChatDraft(hostId?: string) {
  const files = hostId ? newChatFileLabels(hostId) : []
  return {
    recipients: [] as BotChatRecipient[],
    text: hostId && files.length ? newChatFileText(hostId) : "",
    files,
    busy: false,
    transfer: { current: new BotDraftFileTransfer() },
    attempt: { current: 0 },
    creating: { current: false },
    group: { current: null as BotGroup | null },
    createdRecipients: { current: new Map<string, BotDefinition>() },
    pendingRecipients: { current: new Map<string, Promise<BotDefinition>>() },
    privateRecipient: { current: null as BotDefinition | null }
  }
}
type BotNewChatDraft = ReturnType<typeof createBotNewChatDraft>

export interface BotSidebarSection {
  id: string
  name: string
  botIds: string[]
  groupIds?: string[]
  collapsed: boolean
}

export type HarnessBoardReturn = {
  kind: "harness"
  projectId: string
  tab: "features" | "tasks" | "chat"
  preferences: BoardPreferences
}

export type BotReturnTarget = HarnessBoardReturn | {
  kind: "bots-board"
  scope: BotBoardScope
  projectId: string | null
  tab: "tasks" | "overview" | "chat"
  preferences: BoardPreferences
}
export type BotConversationDestination = { kind: "work"; workId: string; botId: string; projectId?: string } |
  { kind: "project"; projectId: string }

export type BotSurfacePreference = "remember" | "board" | "bots"
export type AttentionViewMode = "inbox" | "board"

export interface BotViewState {
  surface: "board" | "bots"
  defaultSurfacePreference?: BotSurfacePreference
  lastTopLevelSurface?: "board" | "bots"
  attentionViewMode?: AttentionViewMode
  showClosedBoardColumns?: boolean
  boardEnabled?: boolean
  boardScope: BotBoardScope
  boardProjectId: string | null
  boardProjectTab: "tasks" | "overview" | "chat"
  expandedBoardProjects: string[]
  selectedBoardWorkId: string | null
  boardSearch: string
  hideChatOrigin: boolean
  activeProjectChatId: Record<string, string>
  returnTarget: BotReturnTarget | null
  destination: BotConversationDestination | null
  activeWorkIdByBot: Record<string, string | null>
  activeImWorkIdByConversation?: Record<string, string | null>
  selectedId: string | null
  groupId: string | null
  imConversationId?: string | null
  detailOpen: boolean
  detailTab: "details" | "memory" | "files" | "computer"
  groupDetailTab: "details" | "files" | "members" | "computer"
  showArchived: boolean
  showExecutionDetails: boolean
  accentMode: "neutral" | "bot"
  sidebarWidth: number
  detailWidth: number
  pinnedProjectIds?: string[]
  pinnedBotIds: string[]
  /** Optional mixed Bot/group order; older preferences retain their existing layout. */
  pinnedConversationIds?: string[]
  hiddenBotIds: string[]
  pinnedGroupIds: string[]
  hiddenGroupIds: string[]
  pinnedImConversationIds?: string[]
  hiddenImConversationIds?: string[]
  /** Permanently removed list entries for revoked groups; source records and tasks stay intact. */
  deletedImConversationIds?: string[]
  imHistoryCollapsed?: boolean
  projectListMode?: "collapsed" | "compact" | "all"
  sections: BotSidebarSection[]
}

/** Enter the conversation itself, even if a task was last open in that conversation. */
export function botMainConversationSelection(
  current: BotViewState | undefined,
  botId: string,
  imConversationId?: string,
  navigateToWorkspace = true
): Partial<BotViewState> {
  return {
    ...(navigateToWorkspace ? { surface: "bots", destination: null, returnTarget: null } : {}),
    selectedId: botId,
    groupId: null,
    imConversationId: imConversationId ?? null,
    ...(imConversationId
      ? {
          activeImWorkIdByConversation: {
            ...current?.activeImWorkIdByConversation,
            [imConversationId]: null
          }
        }
      : {
          detailTab: "details",
          activeWorkIdByBot: { ...current?.activeWorkIdByBot, [botId]: null }
        })
  }
}

export const DEFAULT_BOT_VIEW: BotViewState = {
  surface: "board",
  defaultSurfacePreference: "remember",
  lastTopLevelSurface: "board",
  attentionViewMode: "inbox",
  showClosedBoardColumns: false,
  boardEnabled: true,
  boardScope: "all",
  boardProjectId: null,
  boardProjectTab: "tasks",
  expandedBoardProjects: [],
  selectedBoardWorkId: null,
  boardSearch: "",
  hideChatOrigin: false,
  activeProjectChatId: {},
  returnTarget: null,
  destination: null,
  activeWorkIdByBot: {},
  activeImWorkIdByConversation: {},
  selectedId: null,
  groupId: null,
  imConversationId: null,
  detailOpen: true,
  detailTab: "details",
  groupDetailTab: "details",
  showArchived: false,
  showExecutionDetails: false,
  accentMode: "neutral",
  sidebarWidth: 264,
  detailWidth: 320,
  pinnedBotIds: [],
  hiddenBotIds: [],
  pinnedGroupIds: [],
  hiddenGroupIds: [],
  pinnedImConversationIds: [],
  hiddenImConversationIds: [],
  imHistoryCollapsed: true,
  sections: []
}
export function boardWorkConversation(work: BotBoardWorkItem, target: "execution" | "parent" | undefined,
  view: BotViewState, returnTarget: BotReturnTarget): Partial<BotViewState> {
  if (target !== "parent") return {
    surface: "bots", returnTarget, destination: { kind: "work", workId: work.id, botId: work.botId, projectId: work.projectId ?? undefined }
  }
  if (work.projectId) return {
    surface: "bots", returnTarget, destination: { kind: "project", projectId: work.projectId }
  }
  const imConversationId = work.source?.transport === "im" && !work.source.personal
    ? work.source.bindingId : undefined
  return {
    ...botMainConversationSelection(view, work.botId, imConversationId, false),
    surface: "bots", returnTarget, destination: null
  }
}

export function boardPreferences(view: BotViewState): BoardPreferences {
  return {
    search: view.boardSearch,
    hideChatOrigin: view.hideChatOrigin,
    selectedWorkId: view.selectedBoardWorkId,
    showClosedColumns: Boolean(view.showClosedBoardColumns)
  }
}

export function boardPreferencesPatch(patch: Partial<BoardPreferences>): Partial<BotViewState> {
  return {
    ...(patch.search === undefined ? {} : { boardSearch: patch.search }),
    ...(patch.hideChatOrigin === undefined ? {} : { hideChatOrigin: patch.hideChatOrigin }),
    ...(patch.selectedWorkId === undefined ? {} : { selectedBoardWorkId: patch.selectedWorkId }),
    ...(patch.showClosedColumns === undefined ? {} : { showClosedBoardColumns: patch.showClosedColumns })
  }
}

export function boardReturnTarget(view: BotViewState): BotReturnTarget {
  return {
    kind: "bots-board", scope: view.boardScope, projectId: view.boardProjectId,
    tab: view.boardProjectTab, preferences: boardPreferences(view)
  }
}

export function restoreBoardReturn(target: BotReturnTarget | null): Partial<BotViewState> {
  return {
    surface: "board", destination: null, returnTarget: null,
    ...(target?.kind === "bots-board" ? {
      boardScope: target.scope,
      boardProjectId: target.projectId,
      boardProjectTab: target.tab,
      ...boardPreferencesPatch(target.preferences)
    } : {})
  }
}

export function projectConversationSelection(view: BotViewState, projectId: string, threadId: string) {
  return { activeProjectChatId: { ...view.activeProjectChatId, [projectId]: threadId } }
}

export function botHubSurface(view: BotViewState): BotViewState["surface"] {
  return view.boardEnabled === false ? "bots" : view.surface
}

export function switchBotSurface(surface: "board" | "bots"): Partial<BotViewState> {
  return {
    surface,
    lastTopLevelSurface: surface,
    boardEnabled: true,
    destination: null,
    returnTarget: null
  }
}

export function resolveEntryBotSurface(view: BotViewState | undefined): BotViewState["surface"] {
  const current = view ?? DEFAULT_BOT_VIEW
  const preference = current.defaultSurfacePreference ?? "remember"
  if (preference === "board") return "board"
  if (preference === "bots") return "bots"
  if (current.boardEnabled === false) return "bots"
  return current.lastTopLevelSurface ?? botHubSurface(current)
}

export function enterBotsHubPatch(view: BotViewState | undefined): Partial<BotViewState> {
  return {
    surface: resolveEntryBotSurface(view),
    boardEnabled: true,
    destination: null,
    returnTarget: null
  }
}

type PersistedBotViews = { hosts: Record<string, BotViewState> }

export function migrateBotViews(persisted: unknown): PersistedBotViews {
  const previous = persisted as { hosts?: Record<string, Partial<BotViewState>> } | undefined
  return {
    hosts: Object.fromEntries(
      Object.entries(previous?.hosts ?? {}).map(([id, view]) => {
        const migratedFromDisabled = view?.boardEnabled === false
        const surface: BotViewState["surface"] = migratedFromDisabled
          ? "bots"
          : (view?.surface ?? DEFAULT_BOT_VIEW.surface)
        return [
          id,
          {
            ...DEFAULT_BOT_VIEW,
            ...view,
            surface,
            boardEnabled: true,
            lastTopLevelSurface: view?.lastTopLevelSurface ?? surface,
            defaultSurfacePreference: view?.defaultSurfacePreference ?? "remember",
            attentionViewMode: view?.attentionViewMode === "board" ? "board" : "inbox"
          }
        ]
      })
    )
  }
}

// Leaves room for the native macOS traffic lights, including their hit targets.
export const BOT_COMPACT_SIDEBAR_WIDTH = 80
export const clampBotPanelWidth = (kind: "sidebar" | "detail", width: number): number =>
  Number.isFinite(width)
    ? kind === "sidebar" && width < 180
      ? BOT_COMPACT_SIDEBAR_WIDTH
      : Math.max(kind === "sidebar" ? 218 : 280, Math.min(480, Math.round(width)))
    : kind === "sidebar"
      ? 264
      : 320

interface BotViewStore {
  hosts: Record<string, BotViewState>
  newChatDrafts: Record<string, BotNewChatDraft>
  updateNewChat(hostId: string, draft: BotNewChatDraft | undefined): void
  update(hostId: string, patch: Partial<BotViewState>): void
}

/** Conversation drafts/streams still belong to ThreadContext after the composer hands off. */
export const useBotViewStore = create<BotViewStore>()((set, get, api) =>
  persist<BotViewStore, [], [], Pick<BotViewStore, "hosts">>(
    (persistedSet) => ({
      hosts: {},
      newChatDrafts: {},
      updateNewChat: (hostId, draft) =>
        // Bypass persistence for live File references, even when localStorage is unavailable.
        set((state) => {
          const drafts = { ...state.newChatDrafts }
          if (draft) drafts[hostId] = draft
          else delete drafts[hostId]
          return { newChatDrafts: drafts }
        }),
      update: (hostId, patch) =>
        persistedSet((state) => ({
          hosts: {
            ...Object.fromEntries(
              Object.entries(state.hosts)
                .filter(([id]) => id !== hostId)
                .slice(-7)
            ),
            [hostId]: {
              ...DEFAULT_BOT_VIEW,
              ...state.hosts[hostId],
              // Entry points outside BotsWorkspace (e.g. task/routine links) also leave
              // the retained IM view when explicitly selecting a Bot or native group.
              ...(("selectedId" in patch || "groupId" in patch) && !("imConversationId" in patch)
                ? { imConversationId: null }
                : {}),
              ...patch
            }
          }
        }))
    }),
    {
      name: "cmb-bots-view-v1",
      version: 1,
      migrate: migrateBotViews,
      partialize: (state) => ({ hosts: state.hosts })
    }
  )(set, get, api)
)
