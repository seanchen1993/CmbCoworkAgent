import { v4 as uuid } from "uuid"
import { withDesignSessionOrder } from "../../../../shared/design-session-order"
import { normalizeDesignModelId } from "../../../../shared/design-model-selection"
import { getLastModelId } from "./use-design-draft"
import { getDesignSessionClient } from "./session-client"
import { SINGLE_DESIGN_TAB_ID, SINGLE_DESIGN_TAB_LABEL } from "./types"
import type {
  ChatTab,
  CommentItem,
  DesignSourceInfo,
  DesignArtifactMetadata,
  DrawStroke,
  DrawElementHint,
  DrawNote,
  DrawToolMode,
  RightPanelTab,
  FloatingPanelPosition,
  Message,
  TabState,
  SessionMeta
} from "./types"

export function makeTabState(): TabState {
  return {
    messages: [],
    html: "",
    sourceInfo: null,
    generationState: "idle",
    questions: [],
    answers: {},
    originalPrompt: "",
    rightTab: "design",
    variations: [],
    activeVariationId: null,
    tweaksOn: false,
    activeMode: null,
    zoom: 100,
    inputValue: "",
    comments: [],
    annotationHistory: [],
    draftComment: null,
    activeCommentId: null,
    drawStrokes: [],
    drawElementHints: [],
    drawNotes: [],
    draftDrawNote: null,
    drawToolMode: "draw",
    iframeScrollX: 0,
    iframeScrollY: 0,
    iframeContentWidth: 0,
    iframeContentHeight: 0,
    editModeAvailable: false,
    selectedElement: null,
    attachedImage: null,
    selectedModelId: getLastModelId(), // default to last-used model
    reloadKey: 0,
    selectedSkill: null,
    selectedDesignSystemId: null,
    codeContext: null,
    designLink: null,
    attachedFiles: null,
    retryPrompt: null,
    retryIsIteration: false,
    retryCleanMsg: null,
    retrySkill: null,
    artifactPath: null,
    artifactMetadata: null,
    variationPanelPosition: null,
    apiHistory: [],
    pendingApproval: null,
    pendingUserInput: null,
    pendingUserInputs: [],
    readOnlyTurns: []
  }
}

// ─────────────────────────────────────────────────────────
// Session persistence — localStorage
// ─────────────────────────────────────────────────────────
const DESIGN_STORAGE_KEY = "design_session_v2"

type PersistedTabState = {
  messages: Message[]
  html: string
  sourceInfo?: DesignSourceInfo | null
  variations: Array<{ id: string; label: string; html: string }>
  activeVariationId: string | null
  selectedModelId: string | null
  tweaksOn: boolean
  zoom: number
  comments: CommentItem[]
  drawStrokes?: DrawStroke[]
  annotationHistory?: TabState["annotationHistory"]
  drawElementHints?: DrawElementHint[]
  drawNotes?: DrawNote[]
  drawToolMode?: DrawToolMode
  codeContext: Array<{ filename: string; content: string }> | null
  designLink: string | null
  selectedDesignSystemId?: string | null
  rightTab: RightPanelTab
  apiHistory?: Array<{ role: "user" | "assistant"; content: string }>
  artifactPath?: string | null
  artifactMetadata?: DesignArtifactMetadata | null
  variationPanelPosition?: FloatingPanelPosition | null
  readOnlyTurns?: TabState["readOnlyTurns"]
}

interface PersistedSession {
  chatTabs: ChatTab[]
  activeTabId: string
  tabStates: Record<string, PersistedTabState>
}

function sanitizePersistedMessages(messages: Message[]): Message[] {
  return messages
    .filter((message) => {
      return !(
        message.role === "assistant" &&
        message.isStreaming &&
        !message.content.trim() &&
        !message.reasoning?.trim() &&
        !message.executionEvents?.length
      )
    })
    .map((message) => {
      if (message.role !== "assistant") return message
      return {
        ...message,
        isStreaming: false,
        modelRetry: null
      }
    })
}

function deserializeTs(p: PersistedTabState): TabState {
  return {
    ...makeTabState(),
    ...p,
    selectedModelId: normalizeDesignModelId(p.selectedModelId),
    messages: sanitizePersistedMessages(p.messages ?? []),
    sourceInfo: p.sourceInfo ?? null,
    drawStrokes: p.drawStrokes ?? [],
    drawElementHints: p.drawElementHints ?? [],
    drawNotes: p.drawNotes ?? [],
    drawToolMode: p.drawToolMode ?? "draw",
    selectedDesignSystemId: p.selectedDesignSystemId ?? null,
    apiHistory: p.apiHistory ?? [],
    artifactPath: p.artifactPath ?? null,
    artifactMetadata: p.artifactMetadata ?? null,
    pendingUserInput: null,
    pendingUserInputs: [],
    readOnlyTurns: p.readOnlyTurns ?? [],
    variationPanelPosition: p.variationPanelPosition ?? null,
    generationState: "idle", // always reset — never restore mid-stream
    activeMode: null,
    inputValue: "",
    reloadKey: 1 // non-zero so iframe loads on restore
  }
}

export function defaultSession() {
  return {
    chatTabs: [{ id: SINGLE_DESIGN_TAB_ID, label: SINGLE_DESIGN_TAB_LABEL }] as ChatTab[],
    activeTabId: SINGLE_DESIGN_TAB_ID,
    tabStates: { [SINGLE_DESIGN_TAB_ID]: makeTabState() } as Record<string, TabState>
  }
}

function normalizeSingleTabSession(
  session: ReturnType<typeof defaultSession>
): ReturnType<typeof defaultSession> {
  const preferredId =
    (session.activeTabId && session.tabStates[session.activeTabId] && session.activeTabId) ||
    session.chatTabs[0]?.id ||
    Object.keys(session.tabStates)[0] ||
    SINGLE_DESIGN_TAB_ID
  const preferredState = session.tabStates[preferredId] ?? makeTabState()
  return {
    chatTabs: [{ id: SINGLE_DESIGN_TAB_ID, label: SINGLE_DESIGN_TAB_LABEL }],
    activeTabId: SINGLE_DESIGN_TAB_ID,
    tabStates: { [SINGLE_DESIGN_TAB_ID]: preferredState }
  }
}

// ── Per-session storage ───────────────────────────────────
const SESSION_INDEX_KEY = "design_index_v1"
const SESSION_LAST_KEY = "design_last_session"
const sessionDataKey = (id: string) => `design_session_v2_${id}`

function parsePersistedSession(raw: string): ReturnType<typeof defaultSession> {
  const data: PersistedSession = JSON.parse(raw)
  if (!Array.isArray(data.chatTabs) || !data.chatTabs.length || !data.activeTabId)
    return defaultSession()
  const restoredStates: Record<string, TabState> = {}
  for (const [id, st] of Object.entries(data.tabStates ?? {})) {
    restoredStates[id] = deserializeTs(st)
  }
  data.chatTabs.forEach((t) => {
    if (!restoredStates[t.id]) restoredStates[t.id] = makeTabState()
  })
  return normalizeSingleTabSession({
    chatTabs: data.chatTabs,
    activeTabId: data.activeTabId,
    tabStates: restoredStates
  })
}

export function loadSessionById(id: string): ReturnType<typeof defaultSession> {
  try {
    const managed = getDesignSessionClient().get(id)
    if (managed)
      return {
        ...defaultSession(),
        tabStates: { [SINGLE_DESIGN_TAB_ID]: structuredClone(managed.state) }
      }
    const raw = localStorage.getItem(sessionDataKey(id))
    if (!raw) return defaultSession()
    return parsePersistedSession(raw)
  } catch {
    return defaultSession()
  }
}

function loadIndex(): SessionMeta[] {
  try {
    const raw = localStorage.getItem(SESSION_INDEX_KEY)
    if (raw) return (JSON.parse(raw) as SessionMeta[]).map((meta) => withDesignSessionOrder(meta))

    // ── One-time migration from old single-session format ──
    const oldRaw = localStorage.getItem(DESIGN_STORAGE_KEY)
    if (!oldRaw) return []
    const data: PersistedSession = JSON.parse(oldRaw)
    if (!data.chatTabs?.length) return []
    const firstTabId = data.chatTabs[0]?.id ?? ""
    const firstState = (data.tabStates ?? {})[firstTabId] as PersistedTabState | undefined
    const firstMsg = firstState?.messages?.find((m) => m.role === "user")
    const title = ((firstMsg?.content as string) ?? "").slice(0, 24) || "无标题设计"
    const id = `ds_${uuid().slice(0, 8)}`
    localStorage.setItem(sessionDataKey(id), oldRaw)
    localStorage.setItem(SESSION_LAST_KEY, id)
    const meta: SessionMeta = { id, title, createdAt: Date.now(), updatedAt: Date.now() }
    localStorage.setItem(SESSION_INDEX_KEY, JSON.stringify([meta]))
    return [meta]
  } catch {
    return []
  }
}

let initialization: Promise<void> | undefined
export function initializeDesignSessions() {
  if (initialization) return initialization
  const client = getDesignSessionClient()
  client.connect()
  const seeds = loadIndex()
    .filter((meta) => !localStorage.getItem(`design_migrated_v1_${meta.id}`))
    .map((meta) => ({
      id: meta.id,
      meta,
      state: loadSessionById(meta.id).tabStates[SINGLE_DESIGN_TAB_ID],
      workspacePath: null
    }))
  initialization = client
    .initialize(seeds)
    .then(() => {
      for (const seed of seeds) {
        try {
          localStorage.setItem(`design_migrated_v1_${seed.id}`, "1")
        } catch {
          /* SQLite is authoritative. */
        }
      }
    })
    .catch((error) => {
      initialization = undefined
      throw error
    })
  return initialization
}
