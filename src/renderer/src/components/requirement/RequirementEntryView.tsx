import { DraftWorkspacePicker } from "./DraftWorkspacePicker"
import type { RequirementConversationIntent } from "@/lib/requirement-product-store"
import type { RequirementDomainSelection } from "@/api/leanstar-requirements"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { NewRequirementDialog } from "./NewRequirementDialog"
import type { UploadSource } from "./NewRequirementDialog"
import {
  RequirementQuickStartDialog,
  RequirementQuickStartLinks,
  type RequirementQuickStartSelection
} from "./RequirementQuickStartDialog"
import {
  RequirementQuickStartPreparationDialog,
  type QuickStartPreparedInput
} from "./RequirementQuickStartPreparationDialog"
import { RequirementConversationView } from "./RequirementConversationView"
import { ChatContainer } from "@/components/chat/ChatContainer"
import { useProductModeController } from "./useProductModeController"
import { NewRequirementChatWelcome } from "./NewRequirementChatWelcome"
import { RequirementHistoryView } from "./RequirementHistoryView"
import {
  REQUIREMENT_SPACE_STATUS_GROUPS,
  REQUIREMENT_SPACE_STATUS_LABELS
} from "./requirement-space-status-labels"
import {
  remoteFeatureRelationId,
  type RemoteFeature,
  type RemoteResetTarget
} from "./remote-feature"
import { RequirementListLoading } from "./RequirementListLoading"
import { RequirementSpaceDetailView } from "./RequirementSpaceDetailView"
import { SystemSelectionDialog } from "./SystemSelectionDialog"
import { RequirementWorkDirDialog } from "./RequirementWorkDirPicker"
import {
  fromPersistedRequirement,
  getAssignedRequirementSystem,
  getRequirementThreadIds,
  getRequirementConversationThreadIds,
  sortRequirementsByUpdatedAt,
  DEFAULT_REQUIREMENT_TIME_SORT,
  type RequirementTimeSort,
  type RequirementRecord
} from "./requirement-data"
import { ensureRequirementSessionCapabilities } from "./requirement-session-capabilities"
import { createRequirementWithSkills, ensureProductDraftSkill } from "./requirement-creation"
import { useThreadContext, useThreadStateSelector, type ThreadState } from "@/lib/thread-context"
import {
  getRequirementSystemName,
  getSelectedRequirementSystem,
  useRequirementStore
} from "./requirement-store"
import { useAppStore } from "@/lib/store"
import {
  getRequirementSettings,
  getRequirementRelations,
  storeRequirementTopics,
  updateRequirementSettings,
  setRequirementNavigation,
  removeRequirementRelations,
  linkRemoteFeatureToRequirement,
  useRequirementProductStore
} from "@/lib/requirement-product-store"
import {
  buildRequirementDesignPrompt,
  buildSpaceRequirementDesignPrompt,
  findRequirementDesignEntry,
  storeActiveRequirementDesignEntry,
  listAllRequirementDesignEntries,
  removeRequirementDesignAssociations,
  openRequirementDesign,
  storeUploadedRequirementHtml
} from "@/lib/requirement-design-entry"
import {
  createPromptDesignSession,
  getDesignSessionClient
} from "@/components/design/session-client"
import { canUseCanvasAttachments } from "@/components/design/can-use-canvas-attachments"
import type { DesignRequirementWorkspace } from "../../../../shared/managed-design-session"
import {
  leanstarRequirementsApi,
  type ProductRequirement,
  type KanbanTroopNode,
  type RichComponent
} from "@/api/leanstar-requirements"
import { leafTroops } from "@/lib/requirement-organization-tree"
import {
  buildRequirementDevelopmentPrompt,
  findRequirementDevelopmentThreads,
  findRequirementDevelopmentAssociation,
  removeRequirementDevelopmentAssociation,
  isMissingRequirementThreadError,
  writeRequirementDevelopmentIntent
} from "@/lib/requirement-development"
import {
  REQUIREMENT_SPACE_LIST_EVENT,
  REQUIREMENT_SPACE_LIST_QUERY_KEY
} from "./requirement-navigation"
import {
  readStoredRequirementPersona,
  shouldAutoOpenRequirementQuickStart
} from "./requirement-persona"

type EntryScreen = "init" | "history" | "system" | "conversation" | "space-detail"

const REMOTE_LIST_SELECTION_KEY = "requirement:remote-list-selection"
const REQUIREMENT_LIST_SELECTION_KEY = "requirement:list-selection"

function readRequirementListSelection(): {
  localId: string | null
  spaceId: string | null
  localPage: number
  localSort: RequirementTimeSort
  spacePage: number
} {
  try {
    const value = JSON.parse(
      window.sessionStorage.getItem(REQUIREMENT_LIST_SELECTION_KEY) || "null"
    )
    return {
      localId: typeof value?.localId === "string" ? value.localId : null,
      spaceId: typeof value?.spaceId === "string" ? value.spaceId : null,
      localPage: Number.isInteger(value?.localPage) && value.localPage > 0 ? value.localPage : 1,
      localSort: {
        field: value?.localSort?.field === "createdAt" ? "createdAt" : "updatedAt",
        direction: value?.localSort?.direction === "asc" ? "asc" : "desc"
      },
      spacePage: Number.isInteger(value?.spacePage) && value.spacePage >= 0 ? value.spacePage : 0
    }
  } catch {
    return { localId: null, spaceId: null, localPage: 1, localSort: DEFAULT_REQUIREMENT_TIME_SORT, spacePage: 0 }
  }
}

function readRemoteListSelection(): { featureId: string | null; page: number; pageSize: number } {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(REMOTE_LIST_SELECTION_KEY) || "null")
    return {
      featureId: typeof value?.featureId === "string" ? value.featureId : null,
      page: Number.isInteger(value?.page) && value.page >= 0 ? value.page : 0,
      pageSize: [15, 30, 50, 100, 200].includes(value?.pageSize) ? value.pageSize : 15
    }
  } catch {
    return { featureId: null, page: 0, pageSize: 15 }
  }
}

type CurrentRequirementUser = { id: string; name: string }

function appendRichComponentDescriptions(
  markdown: string,
  components: RichComponent[],
  descriptions: Map<string, string>
): string {
  let content = markdown
  for (const component of components) {
    const description = descriptions.get(component.id)?.trim()
    if (!description) continue
    const escapedId = component.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    content = content.replace(
      new RegExp(`(!\\[[^\\]]*\\]\\((?:pic)?${escapedId}\\))`, "g"),
      `$1\n\n> **${component.resourceName || "附件"}描述：** ${description.replace(/\n/g, " ")}`
    )
  }
  return content
}

function fromRequirementSpaceItem(
  item: ProductRequirement,
  implementGroupDevopsOrgId: string,
  organizationName: string
): RequirementRecord {
  const owner = item.ownerName
    ? { id: item.ownerSapId || item.ownerName, name: item.ownerName }
    : typeof item.owner === "string"
      ? { id: item.owner, name: item.owner }
      : item.owner
  const functions = item.functionRequirements ?? item.functionList ?? []
  const sourceTime = item.createTime || ""
  // Leanstar returns local wall-clock time without an offset. Keep that wall-clock value instead
  // of letting Date reinterpret it using an environment-dependent timezone.
  const normalizedTime = sourceTime.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/)
  const parsedTime = sourceTime ? new Date(sourceTime) : null
  const hasValidTime = parsedTime !== null && Number.isFinite(parsedTime.getTime())
  const displayTime = normalizedTime
    ? `${normalizedTime[1]}/${normalizedTime[2]}/${normalizedTime[3]} ${normalizedTime[4]}:${normalizedTime[5]}:${normalizedTime[6]}`
    : hasValidTime
      ? parsedTime.toLocaleString("zh-CN", { hour12: false })
      : sourceTime
  return {
    id: `space:${implementGroupDevopsOrgId}:${item.code}`,
    threadIds: [],
    developmentThreadIds: [],
    systemId: `space:${implementGroupDevopsOrgId}`,
    title: item.title,
    requirementPath: "",
    workspaceMissing: false,
    coreFilesMissing: false,
    coreFilesMissingReason: null,
    updatedAt: displayTime,
    updatedAtTimestamp: hasValidTime ? parsedTime.getTime() : 0,
    system: organizationName || "需求空间3.0",
    status: REQUIREMENT_SPACE_STATUS_LABELS[item.status || ""] || item.status || "",
    fileName: "",
    link: "",
    sourceType: "link",
    sourceName: item.code,
    initialDescription: `需求编号 ${item.code}${item.priority ? ` · 优先级 ${item.priority}` : ""}`,
    backgroundUrls: [],
    needDesign: "",
    prdManifest: {
      prd: {
        name: item.title,
        status: "published",
        description: "",
        file: "",
        needDesign: "",
        htmlFile: "",
        htmlId: ""
      },
      functions: []
    },
    prd: "是",
    origin: "space",
    owner:
      owner?.name || owner?.id
        ? { id: owner.id || owner.name || item.code, name: owner.name || owner.id || "需求负责人" }
        : undefined,
    readOnly: true,
    epicCode: item.epicCode,
    digitalProductName: item.digitalProduct?.name,
    requirementType: item.type,
    priority: item.priority,
    functionCount: functions.length,
    functionTitles: functions.map((item) => item.title)
  }
}

const selectHasUserMessage = (state: ThreadState): boolean => state.messages.some((message) => message.role === "user")

export function RequirementEntryView({
  onListVisibilityChange,
  onRequirementsChange,
  sidebarUpdate,
  onSidebarUpdateConsumed,
  onActiveThreadChange,
  initialRequirements = null,
  loadLocalRequirements,
  initialSourceFilter = "local",
  openCreateOnMount = false
}: {
  onListVisibilityChange?: (visible: boolean) => void
  onRequirementsChange?: (requirements: RequirementRecord[]) => void
  sidebarUpdate?: { requirement: RequirementRecord; deletedThreadId?: string } | null
  onSidebarUpdateConsumed?: () => void
  onActiveThreadChange?: (threadId: string | null) => void
  initialRequirements?: RequirementRecord[] | null
  loadLocalRequirements?: (load: () => Promise<RequirementRecord[]>) => Promise<RequirementRecord[]>
  initialSourceFilter?: "local" | "space"
  openCreateOnMount?: boolean
}): React.JSX.Element {
  const navigation = useRequirementProductStore((state) => state.navigation)
  const [screen, setScreen] = useState<EntryScreen>(openCreateOnMount && !navigation ? "init" : "history")
  const [initThreadId, setInitThreadId] = useState<string | null>(null)
  const [initError, setInitError] = useState(false)
  const [initAttempt, setInitAttempt] = useState(0)
  const initThreadRef = useRef<{ id?: string; cancelled: boolean; attached: boolean; preparing: boolean } | null>(null)
  const [draftWorkDir, setDraftWorkDir] = useState<string | null>(null)
  const [draftWorkspacePreparing, setDraftWorkspacePreparing] = useState(false)
  useEffect(() => {
    if (screen !== "init") return
    let cancelled = false
    void window.api.requirements.getWorkDir().then(path => {
      if (!cancelled && path) setDraftWorkDir(current => current ?? path)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [screen])
  const initHasUserMessage = useThreadStateSelector(screen === "init" ? initThreadId : null, selectHasUserMessage)
  useEffect(() => {
    if (screen === "init" && initThreadRef.current?.attached && initHasUserMessage) setScreen("conversation")
  }, [screen, initHasUserMessage])
  const [selectedRequirement, setSelectedRequirement] = useState<RequirementRecord | null>(null)
  const [selectedRequirementThreadId, setSelectedRequirementThreadId] = useState<string | null>(
    null
  )
  useEffect(() => {
    onActiveThreadChange?.(screen === "conversation" ? selectedRequirementThreadId : null)
  }, [onActiveThreadChange, screen, selectedRequirementThreadId])
  const openRequirementRequestRef = useRef(0)
  const [draftPrefill, setDraftPrefill] = useState<{ threadId: string; prompt: string } | null>(null)
  const consumeDraftPrefill = useCallback(() => setDraftPrefill(null), [])
  const ensuringThread = useRef(new Map<string, Promise<{ requirement: RequirementRecord; threadId: string }>>())
  const [autoGeneratePrd, setAutoGeneratePrd] = useState(false)
  const [decideWithoutQuestions, setDecideWithoutQuestions] = useState(false)
  const [requirements, setRequirements] = useState<RequirementRecord[]>(() => initialRequirements ?? [])
  const [requirementsLoaded, setRequirementsLoaded] = useState(initialRequirements !== null)
  const personaAutoChecked = useRef(false)
  useEffect(() => {
    if (requirementsLoaded) onRequirementsChange?.(requirements.filter((item) => item.origin !== "space"))
  }, [onRequirementsChange, requirements, requirementsLoaded])
  const [requirementSpaceLoading, setRequirementSpaceLoading] = useState(false)
  const [requirementSpaceTotal, setRequirementSpaceTotal] = useState(0)
  const [requirementSpaceError, setRequirementSpaceError] = useState<string | null>(null)
  const [requirementSpaceKeywords, setRequirementSpaceKeywords] = useState("")
  const [requirementSpaceStatus, setRequirementSpaceStatus] = useState("")
  const [mineOnly, setMineOnly] = useState(false)
  const [requirementListSelection, setRequirementListSelection] = useState(
    readRequirementListSelection
  )
  const [requirementSpacePage, setRequirementSpacePage] = useState(
    requirementListSelection.spacePage
  )
  const [remoteListSelection, setRemoteListSelection] = useState(readRemoteListSelection)
  const remotePage = remoteListSelection.page
  const activeRemoteFeatureId = remoteListSelection.featureId
  const [requirementSpacePageSize, setRequirementSpacePageSize] = useState(
    remoteListSelection.pageSize
  )
  const sourceFilter = useRequirementStore((state) => state.listSourceFilter)
  const setSourceFilter = useRequirementStore((state) => state.setListSourceFilter)
  useEffect(() => {
    setSourceFilter(initialSourceFilter)
  }, [initialSourceFilter, setSourceFilter])
  const [currentUser, setCurrentUser] = useState<CurrentRequirementUser | null>(null)
  const [currentUserOriginOrgId, setCurrentUserOriginOrgId] = useState("")
  const [userInfoLoaded, setUserInfoLoaded] = useState(false)
  const [currentUserOrgName, setCurrentUserOrgName] = useState("")
  const requirementSpaceLoadedRef = useRef(false)
  const spaceTreeAttemptRef = useRef(false)
  const [{ roots: spaceOrganizationTree, leaves: spaceNamespaces }, setSpaceOrganization] =
    useState<{ roots: KanbanTroopNode[]; leaves: KanbanTroopNode[] }>({ roots: [], leaves: [] })
  const [selectedSpaceOrgId, setSelectedSpaceOrgId] = useState("")
  const [spaceTreeLoading, setSpaceTreeLoading] = useState(false)

  useEffect(() => {
    window.sessionStorage.setItem(
      REMOTE_LIST_SELECTION_KEY,
      JSON.stringify({ ...remoteListSelection, pageSize: requirementSpacePageSize })
    )
  }, [remoteListSelection, requirementSpacePageSize])

  useEffect(() => {
    window.sessionStorage.setItem(
      REQUIREMENT_LIST_SELECTION_KEY,
      JSON.stringify({ ...requirementListSelection, spacePage: requirementSpacePage })
    )
  }, [requirementListSelection, requirementSpacePage])

  useEffect(() => {
    const openSpaceList = (event: Event): void => {
      const title = (event as CustomEvent<{ title?: string }>).detail?.title?.trim() || ""
      window.sessionStorage.setItem(REQUIREMENT_SPACE_LIST_QUERY_KEY, title)
      requirementSpaceLoadedRef.current = false
      setRequirementSpacePage(0)
      setRequirementSpaceKeywords(title)
      setSourceFilter("space")
      setScreen("history")
    }
    window.addEventListener(REQUIREMENT_SPACE_LIST_EVENT, openSpaceList)
    return () => window.removeEventListener(REQUIREMENT_SPACE_LIST_EVENT, openSpaceList)
  }, [])
  const [systemDialogOpen, setSystemDialogOpen] = useState(false)
  const [systemChangeTarget, setSystemChangeTarget] = useState<RequirementRecord | null>(null)
  const systemChangeSavingRef = useRef(false)
  const [draftSystemId, setDraftSystemId] = useState<string | null>(null)
  const [draftDomainSelection, setDraftDomainSelection] = useState<
    RequirementDomainSelection | undefined
  >()
  const [requirementDialogOpen, setRequirementDialogOpen] = useState(false)
  const [quickStartDialogOpen, setQuickStartDialogOpen] = useState(false)
  const [pendingDevelopmentRequirement, setPendingDevelopmentRequirement] =
    useState<RequirementRecord | null>(null)
  const [newRequirementSource, setNewRequirementSource] = useState<UploadSource>("file")
  const [quickStartPreparation, setQuickStartPreparation] = useState<"design" | "development" | null>(null)
  const setSelectedSystemId = useRequirementStore((state) => state.setSelectedSystemId)
  const setSystemList = useRequirementStore((state) => state.setSystemList)
  const draftSystem = useRequirementStore(() => getSelectedRequirementSystem(draftSystemId))
  const createThread = useAppStore((state) => state.createThread)
  const threadContext = useThreadContext()
  const deleteThread = useAppStore((state) => state.deleteThread)
  const selectThread = useAppStore((state) => state.selectThread)
  const setShowHarnessBoardView = useAppStore((state) => state.setShowHarnessBoardView)

  useEffect(() => {
    if (screen !== "init" || navigation) return
    const draft: NonNullable<typeof initThreadRef.current> = { cancelled: false, attached: false, preparing: false }
    initThreadRef.current = draft
    setInitThreadId(null)
    setInitError(false)
    let selected = false
    void createThread(
      { title: "新需求草稿", productDraftInit: true, workspacePath: null },
      { preserveView: true, selectIf: () => (selected = !draft.cancelled && !useRequirementProductStore.getState().navigation) }
    )
      .then(async (thread) => {
        if (!selected || draft.cancelled) {
          await deleteThread(thread.thread_id)
          return
        }
        draft.id = thread.thread_id
        setInitThreadId(thread.thread_id)
      })
      .catch((error) => {
        if (!draft.cancelled) {
          if (draft.id) {
            void deleteThread(draft.id).catch(console.warn)
            draft.id = undefined
          }
          setInitError(true)
          toast.error(error instanceof Error ? error.message : "初始化需求会话失败")
        }
      })
    return () => {
      draft.cancelled = true
      if (initThreadRef.current === draft) initThreadRef.current = null
      if (draft.id && !draft.attached && !draft.preparing) void deleteThread(draft.id).catch(console.warn)
    }
  }, [createThread, deleteThread, screen, navigation, initAttempt])

  useEffect(() => {
    const draft = initThreadRef.current
    if (screen !== "init" || navigation || !initThreadId || draft?.id !== initThreadId) return
    let cancelled = false
    // Show the composer first; the market request must not block typing.
    void ensureProductDraftSkill().then(skill => {
      if (cancelled || draft.cancelled) return
      if (!threadContext.getThreadState(initThreadId).draftSkill) threadContext.getThreadActions(initThreadId).setDraftSkill(skill)
    }).catch(() => {
      // Skill installation is optional for a draft conversation.
    })
    return () => { cancelled = true }
  }, [screen, navigation, initThreadId, threadContext])

  useEffect(() => {
    onListVisibilityChange?.(screen === "history" || screen === "init" || screen === "conversation")
  }, [onListVisibilityChange, screen])

  const loadRequirements = useCallback(async (): Promise<RequirementRecord[]> => {
    // 需求列表与系统列表并行加载，互不影响
    // 系统列表加载后缓存到 store，SystemSelectionDialog 打开时若已有数据则跳过请求
    const accountRevision = useAppStore.getState().accountRevision
    const systemsPromise = window.api.design
      .listSystems()
      .then((systems) => {
        if (useAppStore.getState().accountRevision === accountRevision) setSystemList(systems)
      })
      .catch((error: unknown) => {
        console.error("加载系统列表失败", error)
      })

    const knownTopicIds = new Set(Object.entries(getRequirementRelations().requirements)
      .filter(([, relation]) => relation.topic !== undefined).map(([id]) => id))
    const [persistedRequirements] = await Promise.all([
      window.api.requirements.list([...knownTopicIds]),
      systemsPromise
    ])
    // 历史版本只在需求目录索引中记录专题：缺少本地映射时迁移一次。
    if (Array.isArray(persistedRequirements)) {
      const domainHistory = getRequirementSettings().domainHistory ?? []
      await storeRequirementTopics(persistedRequirements.filter((item) => item?.domainIndexManaged && !knownTopicIds.has(item.reqId)).map((item) => ({
        reqId: item.reqId,
        epicRequirementCode: item.epicRequirementCode,
        epicRequirementTitle: item.epicRequirementTitle || domainHistory.find((entry) => entry.epicRequirementCode === item.epicRequirementCode &&
          (entry.domain.id === item.systemId || entry.domain.type === "IT_GROUP" || entry.domain.type === "TROOP"))?.epicRequirementTitle
      })), true)
    }
    // 逐项容错：某条数据异常时跳过，避免整列加载失败
    const relations = getRequirementRelations().requirements
    const validRequirements = Array.isArray(persistedRequirements)
      ? persistedRequirements.flatMap((item) => {
          try {
            const topic = relations[item.reqId]?.topic
            const systemName = topic?.epicRequirementTitle || topic?.epicRequirementCode || getRequirementSystemName(item.systemId)
            return [fromPersistedRequirement(item, systemName)]
          } catch (error) {
            console.error("解析需求项失败，已跳过", item?.reqId, error)
            return []
          }
        })
      : []
    return sortRequirementsByUpdatedAt(validRequirements)
  }, [setSystemList])

  useEffect(() => {
    void window.api.models
      .getUserInfo()
      .then((userInfo) => {
        if (!userInfo) return
        setCurrentUser({
          id: userInfo.sapId?.trim() || userInfo.ystId?.trim() || "current-user",
          name: userInfo.userName?.trim() || userInfo.sapId?.trim() || "当前用户"
        })
        setCurrentUserOriginOrgId(userInfo.originOrgId?.trim() || "")
        setCurrentUserOrgName(userInfo.orgName?.trim() || "")
      })
      .catch((error: unknown) => console.warn("加载用户信息失败", error))
      .finally(() => setUserInfoLoaded(true))
  }, [])


  useEffect(() => {
    if (sourceFilter !== "space") requirementSpaceLoadedRef.current = false
  }, [sourceFilter])

  useEffect(() => {
    if (
      screen !== "history" ||
      !requirementsLoaded ||
      !userInfoLoaded ||
      sourceFilter !== "space" ||
      selectedSpaceOrgId ||
      spaceTreeAttemptRef.current
    )
      return
    spaceTreeAttemptRef.current = true
    let cancelled = false
    setSpaceTreeLoading(true)
    void leanstarRequirementsApi
      .getKanbanTroops(currentUser?.id === "current-user" ? "" : currentUser?.id)
      .then((tree) => {
        if (cancelled) return
        const roots = tree.kanbanUserOrgList ?? []
        const accessible = leafTroops(roots)
        setSpaceOrganization({ roots, leaves: accessible })
        setSelectedSpaceOrgId((current) =>
          accessible.some((node) => node.deptCode === current)
            ? current
            : ((
                accessible.find((node) => node.deptCode === currentUserOriginOrgId) ?? accessible[0]
              )?.deptCode ?? "")
        )
      })
      .catch((error: unknown) => {
        if (cancelled) return
        toast.error(error instanceof Error ? error.message : "加载空间列表失败")
      })
      .finally(() => {
        if (!cancelled) setSpaceTreeLoading(false)
      })
    return () => {
      cancelled = true
      setSpaceTreeLoading(false)
      spaceTreeAttemptRef.current = false
    }
  }, [
    screen,
    requirementsLoaded,
    userInfoLoaded,
    currentUserOriginOrgId,
    currentUser,
    sourceFilter,
    selectedSpaceOrgId
  ])

  useEffect(() => {
    if (
      screen !== "history" ||
      !requirementsLoaded ||
      sourceFilter !== "space" ||
      requirementSpaceLoadedRef.current
    )
      return
    requirementSpaceLoadedRef.current = true
    const selectedNamespace = spaceNamespaces.find((node) => node.deptCode === selectedSpaceOrgId)
    const implementGroupDevopsOrgId = selectedNamespace?.deptCode ?? ""
    const spaceOrgName = selectedNamespace?.name || currentUserOrgName
    if (!implementGroupDevopsOrgId) {
      requirementSpaceLoadedRef.current = false
      return
    }
    const currentUserId = currentUser?.id === "current-user" ? "" : (currentUser?.id?.trim() ?? "")
    if (mineOnly && !currentUserId) {
      setRequirementSpaceError("无法获取当前用户 ID，请重新登录后重试")
      setRequirementSpaceTotal(0)
      setRequirements((current) => current.filter((item) => item.origin !== "space"))
      return
    }
    let cancelled = false
    setRequirementSpaceLoading(true)
    setRequirementSpaceError(null)
    void leanstarRequirementsApi
      .listDeliveryRequirements(
        implementGroupDevopsOrgId,
        requirementSpacePage + 1,
        requirementSpacePageSize,
        mineOnly ? currentUserId : requirementSpaceKeywords,
        REQUIREMENT_SPACE_STATUS_GROUPS.find(
          (group) => group.value === requirementSpaceStatus
        )?.statuses.slice() ?? []
      )
      .then((page) => {
        if (cancelled) return []
        setRequirementSpaceTotal(page.total ?? page.content?.length ?? 0)
        return (page.content ?? []).map((item) =>
          fromRequirementSpaceItem(item, implementGroupDevopsOrgId, spaceOrgName)
        )
      })
      .then((spaceRequirements) => {
        if (cancelled) return
        setRequirements((current) => [
          ...current.filter((item) => item.origin !== "space"),
          ...spaceRequirements
        ])
        const navigation = useRequirementProductStore.getState().navigation
        const returnRequirementId =
          navigation?.target === "requirement" ? navigation.requirementId : null
        if (!returnRequirementId?.startsWith("space:")) return
        const returnRequirement = spaceRequirements.find((item) => item.id === returnRequirementId)
        setRequirementNavigation(null)
        if (!returnRequirement) {
          toast.error("未找到关联的需求")
          return
        }
        setSelectedRequirement(returnRequirement)
        setRequirementListSelection((current) => ({ ...current, spaceId: returnRequirement.id }))
        setSelectedRequirementThreadId(null)
        setScreen("space-detail")
      })
      .catch((error: unknown) => {
        if (cancelled) return
        requirementSpaceLoadedRef.current = false
        if (error instanceof Error && "code" in error && error.code === "LRDGH13") {
          setRequirementSpaceError(error.message)
          setRequirements((current) => current.filter((item) => item.origin !== "space"))
          setRequirementSpaceTotal(0)
          return
        }
        console.warn("加载需求空间3.0列表失败", error)
      })
      .finally(() => {
        if (!cancelled) setRequirementSpaceLoading(false)
      })
    return () => {
      cancelled = true
      setRequirementSpaceLoading(false)
    }
  }, [
    currentUserOrgName,
    currentUser,
    mineOnly,
    selectedSpaceOrgId,
    spaceNamespaces,
    requirementSpacePage,
    requirementSpacePageSize,
    requirementSpaceKeywords,
    requirementSpaceStatus,
    requirementsLoaded,
    screen,
    sourceFilter
  ])

  const startNewRequirement = useCallback((source: UploadSource = "file"): void => {
    if (openCreateOnMount) {
      if (screen !== "init") {
        ++openRequirementRequestRef.current
        setInitThreadId(null)
        setDraftWorkspacePreparing(false)
        setScreen("init")
      }
      return
    }
    setNewRequirementSource(source)
    const { selectedSystemId, systemList } = useRequirementStore.getState()
    const selectedSystem = systemList.find((system) => system.id === selectedSystemId)
    const settings = getRequirementSettings()
    const lastSelection = settings.lastSelectedDomainSelection
    const domainSelection = selectedSystemId === settings.selectedSystemId
      ? lastSelection
      : undefined
    const needsSystemSelection = !selectedSystem
    setDraftSystemId(selectedSystem?.id ?? null)
    setDraftDomainSelection(domainSelection)
    setSystemDialogOpen(needsSystemSelection)
    setRequirementDialogOpen(!needsSystemSelection)
  }, [openCreateOnMount, screen])

  useEffect(() => {
    if (!requirementsLoaded || screen !== "history" || initialSourceFilter !== "local" || openCreateOnMount) return
    if (!useProductModeController.getState().openPrdCreate) return
    useProductModeController.setState({ openPrdCreate: false })
    startNewRequirement()
  }, [requirementsLoaded, screen, initialSourceFilter, openCreateOnMount, startNewRequirement])

  const createRemoteRequirement = async (feature: RemoteFeature): Promise<void> => {
    const url = feature.reqDocUrl?.match(/https?:\/\/[^\s)\]]+/)?.[0]
    if (!url) throw new Error("该特性没有有效的需求文档地址")
    const relations = useRequirementProductStore.getState().relations.requirements
    const existing = requirements.find(
      (item) => item.origin === "local" && relations[item.id]?.remoteFeatureId === feature.featureId
    )
    if (existing) {
      await linkRemoteFeatureToRequirement(existing.id, feature.featureId)
      await openRequirement(existing)
      setAutoGeneratePrd(true)
      return
    }
    const system =
      useRequirementStore
        .getState()
        .systemList.find((item) => item.name.toLocaleLowerCase() === "市场w+") ??
      useRequirementStore.getState().addCustomSystem("市场W+")
    let workDir = await window.api.requirements.getWorkDir()
    if (!workDir) {
      const selected = await window.api.requirements.selectWorkDir()
      if (!selected.success || !selected.workDir) return
      workDir = selected.workDir
    }
    const { requirement: persistedRequirement } = await createRequirementWithSkills({
      systemId: system.id,
      title: feature.featureNm,
      workDir,
      source: { type: "link", fileName: "", url }
    })
    const requirement = fromPersistedRequirement(persistedRequirement, system.name)
    await linkRemoteFeatureToRequirement(requirement.id, feature.featureId)
    replaceRequirement(requirement)
    await openRequirement(requirement)
    setAutoGeneratePrd(true)
  }

  const selectQuickStartSource = (target: RequirementQuickStartSelection): void => {
    if (target === "prd" || target === "space") {
      useProductModeController.getState().selectProductModeTab(target === "prd" ? "local" : "space", target === "prd")
      return
    }
    setQuickStartPreparation(target)
  }

  const completeQuickStart = async (
    prepared: QuickStartPreparedInput,
    target: "design" | "development" = quickStartPreparation ?? "development",
    onDesignCreated?: (snapshot: Awaited<ReturnType<typeof createPromptDesignSession>>, prompt: string) => Promise<void>,
    linkedRequirementId?: string,
    requirementWorkspace: DesignRequirementWorkspace = { source: "last-work-dir" }
  ): Promise<void> => {
    if (target === "design") {
      const prompt = prepared.url
        ? [
            "请先使用内置浏览器打开以下在线需求文档：",
            prepared.url,
            "",
            "完整读取并逐字输出全部需求内容，不得总结、改写、压缩或遗漏。"
          ].join("\n")
        : buildRequirementDesignPrompt(prepared.title, prepared.sourceName)
      const attachment = prepared.url ? undefined : {
        filename: prepared.sourceName,
        filePath: prepared.sourceName,
        content: prepared.content,
        mimeType: "text/markdown",
        size: new TextEncoder().encode(prepared.content).byteLength,
        truncated: false
      }
      const prefersCanvas = readStoredRequirementPersona() === "design"
      const useCanvas = prefersCanvas && canUseCanvasAttachments(attachment ? [attachment] : [])
      if (prefersCanvas && !useCanvas)
        toast.info("需求附件超出画布限制，已切换到 HTML 模式")
      const design = await createPromptDesignSession({
        title: prepared.title,
        prompt,
        outputMode: useCanvas ? "vector" : "html",
        canvasPlanningProfile: useCanvas ? "requirement-prototype" : undefined,
        requirementWorkspace,
        ...(attachment ? { attachment } : {})
      })
      await onDesignCreated?.(design, prompt)
      localStorage.setItem("design_last_session", design.id)
      setRequirementNavigation({ target: "design", entries: [], sessionId: design.id })
      setQuickStartPreparation(null)
      return
    }
    const prompt = prepared.url
      ? [
          "请先使用内置浏览器打开并完整读取以下在线 PRD：",
          prepared.url,
          "",
          "必须读取全部需求内容，不得总结、改写、压缩或遗漏。然后"
        ].join("\n")
      : `PRD需求文档的地址：${prepared.sourcePath || prepared.sourceName}`
    writeRequirementDevelopmentIntent({
      action: "create-development",
      linkedToRequirement: Boolean(linkedRequirementId),
      requirementId: linkedRequirementId ?? prepared.id,
      requirementTitle: prepared.title,
      prompt,
      requirementFilePath: prepared.url || prepared.sourcePath || prepared.sourceName,
      prototypeFilePaths: [],
      functionCount: 0,
      hasPrototype: false
    })
    setQuickStartPreparation(null)
    setShowHarnessBoardView(true)
  }

  const startRemoteFeatureAction = async (
    feature: RemoteFeature,
    target: "design" | "development"
  ): Promise<void> => {
    const relationId = remoteFeatureRelationId(feature)
    const linkedRequirementIds = Object.entries(useRequirementProductStore.getState().relations.requirements)
      .filter(([, relation]) => relation.remoteFeatureId === feature.featureId)
      .map(([id]) => id)
    const requirementWorkspace: DesignRequirementWorkspace = { source: "remote", linkedRequirementIds }
    if (target === "design") {
      const existing = findRequirementDesignEntry(relationId)
      if (existing?.htmlId) {
        try {
          await getDesignSessionClient().open(existing.htmlId, true, { preserveWorkspace: true })
          setRequirementNavigation({ target: "design", entries: [], sessionId: existing.htmlId, requirementWorkspace })
          return
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("设计会话不存在")) throw error
          await removeRequirementDesignAssociations([existing.htmlId])
        }
      }
    } else {
      const threads = useAppStore.getState().threads
      const association = findRequirementDevelopmentAssociation(relationId)
      const existingThread =
        findRequirementDevelopmentThreads(relationId, threads)[0] ??
        threads.find((thread) => thread.thread_id === association?.threadId)
      if (existingThread) {
        writeRequirementDevelopmentIntent({
          action: "open-session",
          threadId: existingThread.thread_id,
          requirementTitle: feature.featureNm
        })
        setShowHarnessBoardView(true)
        return
      }
    }
    const url = feature.reqDocUrl?.match(/https?:\/\/[^\s)\]]+/)?.[0]
    if (!url) throw new Error("该特性没有有效的需求文档地址")
    await completeQuickStart(
      {
        id: `quick-${crypto.randomUUID()}`,
        title: feature.featureNm,
        sourceName: "在线需求文档",
        content: "",
        url
      },
      target,
      target === "design"
        ? (design, prompt) => {
            return storeActiveRequirementDesignEntry(
              {
                source: "remote",
                scope: "full-prd",
                requirementId: relationId,
                requirementName: feature.featureNm,
                functionName: feature.featureNm,
                requirementFilePath: url,
                prompt,
                htmlId: design.id,
                designWorkspacePath: design.workspacePath ?? undefined
              },
              design.id
            )
          }
        : undefined,
      target === "development" ? relationId : undefined,
      requirementWorkspace
    )
  }

  const replaceRequirement = useCallback((requirement: RequirementRecord): void => {
    // These records are JSON data returned by explicit disk/status syncs, not stream tokens.
    let serialized: string | undefined
    const unchanged = (current: RequirementRecord): boolean =>
      current === requirement || JSON.stringify(current) === (serialized ??= JSON.stringify(requirement))
    setRequirements((current) => {
      const existingIndex = current.findIndex((item) => item.id === requirement.id)
      if (existingIndex >= 0) {
        if (unchanged(current[existingIndex])) return current
        const next = [...current]
        next[existingIndex] = requirement
        return sortRequirementsByUpdatedAt(next)
      }
      return sortRequirementsByUpdatedAt([...current, requirement])
    })
    setSelectedRequirement((current) => current?.id === requirement.id && !unchanged(current) ? requirement : current)
  }, [])

  useEffect(() => {
    if (!sidebarUpdate) return
    replaceRequirement(sidebarUpdate.requirement)
    const deletedId = sidebarUpdate.deletedThreadId
    const activeId = screen === "conversation" ? selectedRequirementThreadId : screen === "init" ? initThreadId : null
    onSidebarUpdateConsumed?.()
    if (deletedId && deletedId === activeId) {
      onActiveThreadChange?.(null)
      useProductModeController.getState().selectProductModeTab("create")
    }
  }, [sidebarUpdate, replaceRequirement, selectedRequirementThreadId, initThreadId, screen, onSidebarUpdateConsumed, onActiveThreadChange])

  const startSpaceRequirementDevelopment = useCallback(
    async (requirement: RequirementRecord, selectedWorkDir?: string): Promise<boolean> => {
      try {
        const workDir = selectedWorkDir || (await window.api.requirements.getWorkDir())
        if (!workDir) {
          setPendingDevelopmentRequirement(requirement)
          return false
        }
        const document = await leanstarRequirementsApi.getRequirementDocumentContent(
          requirement.sourceName
        )
        const rawContent = document?.documentTextContent?.trim() || ""
        const components = document?.richComponents ?? []
        let requirementContent = rawContent
        if (components.length) {
          try {
            const descriptions =
              await leanstarRequirementsApi.getMultimodalComponentDescriptions(components)
            requirementContent = appendRichComponentDescriptions(
              rawContent,
              components,
              descriptions
            )
          } catch {
            // 描述查询失败不阻断携带主 PRD 文件。
          }
        }
        if (!requirementContent) throw new Error("需求文档内容为空，无法开始开发")
        const saved = await window.api.requirements.saveFiles({
          workspacePath: workDir,
          requirementId: requirement.id,
          prd: {
            filename: `需求空间3.0-${requirement.sourceName}.md`,
            content: requirementContent
          }
        })
        if (!saved.success || !saved.prdPath) {
          throw new Error(saved.error || "保存需求文件失败")
        }
        const requirementFilePath = saved.prdPath
        const prototypeFilePaths = listAllRequirementDesignEntries(requirement.id)
          .map((entry) => entry.htmlFile?.trim() || "")
          .filter(Boolean)
        const uniquePrototypeFilePaths = [...new Set(prototypeFilePaths)]
        writeRequirementDevelopmentIntent({
          action: "create-development",
          requirementId: requirement.id,
          requirementTitle: requirement.title,
          prompt: buildRequirementDevelopmentPrompt({
            title: requirement.title,
            requirementFilePath,
            prototypeFilePaths: uniquePrototypeFilePaths
          }),
          requirementFilePath,
          prototypeFilePaths: uniquePrototypeFilePaths,
          functionCount: requirement.functionCount ?? 0,
          hasPrototype: uniquePrototypeFilePaths.length > 0
        })
        setShowHarnessBoardView(true)
        setPendingDevelopmentRequirement(null)
        return true
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "读取需求文件失败")
        return false
      }
    },
    [setShowHarnessBoardView]
  )

  const continueSpaceRequirementDevelopment = useCallback(
    (requirement: RequirementRecord, threadId: string): void => {
      writeRequirementDevelopmentIntent({
        action: "open-session",
        threadId,
        requirementTitle: requirement.title
      })
      setShowHarnessBoardView(true)
    },
    [setShowHarnessBoardView]
  )

  const resetSpaceRequirementDevelopment = useCallback(
    async (requirement: RequirementRecord): Promise<void> => {
      const threads = findRequirementDevelopmentThreads(
        requirement.id,
        useAppStore.getState().threads
      )
      const patchThreadMetadata = useAppStore.getState().patchThreadMetadata
      await Promise.all(
        threads.map((thread) =>
          patchThreadMetadata(thread.thread_id, { remove: ["requirementDevelopment"] })
        )
      )
    },
    []
  )

  const ensureRequirementThread = useCallback(async (
    requirement: RequirementRecord,
    bindDesignGenerationId?: string
  ): Promise<{ requirement: RequirementRecord; threadId: string }> => {
    const pending = requirement.designSource?.pendingGeneration
    const threadIds = getRequirementConversationThreadIds(requirement)
    if (bindDesignGenerationId && pending?.generationId !== bindDesignGenerationId) {
      throw new Error("需求生成轮次已更新，请重新打开需求")
    }
    if (pending?.threadId && threadIds.includes(pending.threadId)) {
      return { requirement, threadId: pending.threadId }
    }
    if (!pending && threadIds[0]) return { requirement, threadId: threadIds[0] }

    const key = `${requirement.id}:${pending?.generationId ?? ""}`
    const existing = ensuringThread.current.get(key)
    if (existing) return existing
    const operation = (async () => {
      await ensureRequirementSessionCapabilities()
      const thread = await createThread(
        {
          title: requirement.title,
          requirementId: requirement.id,
          ...(requirement.creationEntry === "draft" ? { requirementSkillPolicy: "all" } : {}),
          allowedSkillNames: requirement.allowedSkillNames,
          requirementTitle: requirement.title,
          requirementSystem: requirement.system,
          requirementSourceType: requirement.sourceType,
          requirementSourceName: requirement.sourceName,
          ...(requirement.requirementPath ? { workspacePath: requirement.requirementPath } : {})
        },
        { preserveView: true, selectIf: () => false }
      )
      const result = await window.api.requirements.attachThread({
        reqId: requirement.id,
        threadId: thread.thread_id,
        ...(pending && { bindDesignGenerationId: pending.generationId })
      })
      if (!result.success || !result.requirement) {
        await useAppStore.getState().deleteThread(thread.thread_id).catch(console.warn)
        throw new Error(result.error || "保存需求会话失败")
      }
      const systemName = requirement.system
      return { requirement: fromPersistedRequirement(result.requirement, systemName), threadId: thread.thread_id }
    })()
    ensuringThread.current.set(key, operation)
    try {
      return await operation
    } finally {
      ensuringThread.current.delete(key)
    }
  }, [createThread])

  const openRequirement = useCallback(async (
    requirement: RequirementRecord,
    threadId?: string,
    intent?: RequirementConversationIntent
  ): Promise<void> => {
    const requestId = ++openRequirementRequestRef.current
    if (requirement.readOnly) {
      if (!requirement.sourceName.trim()) {
        toast.error("该需求缺少需求编号，无法读取需求文档")
        return
      }
      setSelectedRequirement(requirement)
      setSelectedRequirementThreadId(null)
      setDraftPrefill(null)
      setScreen("space-detail")
      return
    }
    try {
      const useSelectedThread = threadId && !intent?.bindDesignGenerationId &&
        getRequirementConversationThreadIds(requirement).includes(threadId)
      const ensured = useSelectedThread
        ? { requirement, threadId }
        : await ensureRequirementThread(requirement, intent?.bindDesignGenerationId)
      if (requestId !== openRequirementRequestRef.current) return
      const nextRequirement = ensured.requirement
      const nextThreadId = ensured.threadId
      await selectThread(nextThreadId, { preserveView: true })
      if (requestId !== openRequirementRequestRef.current) return
      replaceRequirement(nextRequirement)
      setSelectedRequirement(nextRequirement)
      setSelectedRequirementThreadId(nextThreadId)
      setDraftPrefill(intent?.draftPrompt ? { threadId: nextThreadId, prompt: intent.draftPrompt } : null)
      setAutoGeneratePrd(false)
      setScreen("conversation")
    } catch (error) {
      if (requestId === openRequirementRequestRef.current) {
        toast.error(error instanceof Error ? error.message : "打开需求会话失败")
      }
    }
  }, [ensureRequirementThread, replaceRequirement, selectThread])

  useEffect(() => {
    if (requirementsLoaded) return
    let cancelled = false
    void (loadLocalRequirements ? loadLocalRequirements(loadRequirements) : loadRequirements())
      .then((nextRequirements) => {
        if (cancelled) return
        setRequirements(nextRequirements)
      })
      .catch((error: unknown) => {
        if (!cancelled) toast.error(error instanceof Error ? error.message : "加载需求历史失败")
      })
      .finally(() => {
        if (!cancelled) setRequirementsLoaded(true)
      })
    return () => { cancelled = true }
  }, [loadRequirements, loadLocalRequirements, requirementsLoaded])

  useEffect(() => {
    if (!requirementsLoaded || personaAutoChecked.current) return
    personaAutoChecked.current = true
    if (!useRequirementProductStore.getState().navigation &&
        shouldAutoOpenRequirementQuickStart(requirements.filter(item => item.origin !== "space").length, readStoredRequirementPersona())) {
      setQuickStartDialogOpen(true)
    }
  }, [requirementsLoaded, requirements])

  useEffect(() => () => { ++openRequirementRequestRef.current }, [])

  useEffect(() => {
    if (!requirementsLoaded || !navigation) return
    if (navigation.target === "remote") {
      ++openRequirementRequestRef.current
      setSourceFilter("local")
      setScreen("history")
      setRequirementNavigation(null)
      return
    }
    if (navigation.target !== "requirement") return
    const id = navigation.requirementId
    const returningToSpace = id.startsWith("space:")
    setRequirementListSelection((current) => returningToSpace
      ? { ...current, spaceId: id }
      : { ...current, localId: id })
    setSourceFilter(returningToSpace ? "space" : "local")
    const requirement = sidebarUpdate?.requirement.id === id
      ? sidebarUpdate.requirement
      : requirements.find((item) => item.id === id)
    if (!requirement && returningToSpace) {
      ++openRequirementRequestRef.current
      if (screen !== "history" || sourceFilter !== "space") requirementSpaceLoadedRef.current = false
      setScreen("history")
      return // The space list request resolves this navigation.
    }
    setRequirementNavigation(null)
    if (requirement) {
      if (screen === "init") setScreen("history")
      void openRequirement(requirement, navigation.threadId, navigation)
    } else {
      toast.error("未找到关联的需求会话")
      setScreen("history")
    }
  }, [navigation, requirementsLoaded, requirements, screen, sourceFilter, openRequirement, setSourceFilter, sidebarUpdate])

  const designSpaceRequirement = useCallback(
    async (requirement: RequirementRecord, suppliedContent?: string): Promise<void> => {
      try {
        const content =
          suppliedContent?.trim() ||
          (
            await leanstarRequirementsApi.getRequirementDocumentContent(
              requirement.sourceName.trim()
            )
          )?.documentTextContent?.trim() ||
          ""
        if (!content) throw new Error("需求文档内容为空，无法开始设计")
        const existing = findRequirementDesignEntry(requirement.id)
        const createdWorkspace = await window.api.requirements.createDesignWorkspace({
          requirementId: requirement.id,
          title: existing?.workspacePath ? (existing.requirementName ?? requirement.title) : requirement.title,
          workspacePath: existing?.workspacePath
        })
        if (!createdWorkspace.success) {
          throw new Error(createdWorkspace.error || "创建设计工作区失败")
        }
        openRequirementDesign({
          source: "space",
          scope: "full-prd",
          requirementId: requirement.id,
          requirementName: requirement.title,
          functionName: requirement.title,
          workspacePath: createdWorkspace.workspacePath || undefined,
          requirementFilePath: `space://${requirement.sourceName.trim()}`,
          requirementContent: content,
          prompt: buildSpaceRequirementDesignPrompt(requirement.title),
          htmlId: existing?.htmlId ?? "",
          htmlFile: existing?.htmlFile
        })
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "打开需求设计失败")
      }
    },
    []
  )

  const resetSpaceRequirementDesign = useCallback(
    async (requirement: RequirementRecord): Promise<void> => {
      const entries = listAllRequirementDesignEntries(requirement.id)
      for (const entry of entries) {
        if (entry.origin === "uploaded") continue
        try {
          await window.api.design.sessions.delete(entry.htmlId)
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("设计会话不存在")) throw error
        }
      }
      const sessionIds = entries.map((entry) => entry.htmlId)
      await removeRequirementDesignAssociations(sessionIds)
    },
    []
  )

  const deleteRequirement = async (requirement: RequirementRecord): Promise<void> => {
    const deletedRequirementIndex = requirements.findIndex((item) => item.id === requirement.id)
    const remainingRequirements = requirements.filter((item) => item.id !== requirement.id)
    const adjacentRequirement =
      deletedRequirementIndex >= 0
        ? (remainingRequirements[deletedRequirementIndex] ??
          remainingRequirements[deletedRequirementIndex - 1] ??
          null)
        : null
    const shouldOpenAdjacentRequirement =
      screen === "conversation" && selectedRequirement?.id === requirement.id

    const result = await window.api.requirements.delete(requirement.id)
    if (!result.success) {
      throw new Error(result.error || "删除需求失败")
    }
    await removeRequirementRelations(requirement.id)

    setRequirements(remainingRequirements)
    for (const threadId of getRequirementThreadIds(requirement)) {
      try {
        await deleteThread(threadId)
      } catch (error) {
        if (!isMissingRequirementThreadError(error))
          toast.error(`需求已删除，会话清理失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (shouldOpenAdjacentRequirement) {
      if (adjacentRequirement) {
        await openRequirement(adjacentRequirement)
      } else {
        setSelectedRequirement(null)
        setSelectedRequirementThreadId(null)
        setScreen("history")
      }
    } else if (selectedRequirement?.id === requirement.id) {
      setSelectedRequirement(null)
      setSelectedRequirementThreadId(null)
    }
    toast.success("需求、关联会话和归档文件已删除")
  }

  const resetRemoteFeature = async (
    feature: RemoteFeature,
    target: RemoteResetTarget
  ): Promise<void> => {
    if (target === "requirement") {
      const relations = useRequirementProductStore.getState().relations.requirements
      const existing = requirements.find(
        (item) =>
          item.origin === "local" &&
          relations[item.id]?.remoteFeatureId === feature.featureId &&
          getRequirementConversationThreadIds(item).length > 0
      )
      if (!existing) throw new Error("未找到关联的需求会话")
      await deleteRequirement(existing)
      return
    }

    const relationId = remoteFeatureRelationId(feature)
    if (target === "design") {
      const entries = listAllRequirementDesignEntries(relationId)
      if (!entries.length) throw new Error("未找到关联的设计会话")
      for (const entry of entries) {
        try {
          await window.api.design.sessions.delete(entry.htmlId)
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("设计会话不存在")) throw error
        }
      }
      await removeRequirementDesignAssociations(entries.map((entry) => entry.htmlId))
      return
    }

    const threads = useAppStore.getState().threads
    const association = findRequirementDevelopmentAssociation(relationId)
    const linkedThreads = findRequirementDevelopmentThreads(relationId, threads)
    const linkedIds = new Set([
      ...linkedThreads.map((thread) => thread.thread_id),
      ...(association?.threadId ? [association.threadId] : [])
    ])
    if (!linkedIds.size) throw new Error("未找到关联的开发会话")
    await Promise.all(
      threads
        .filter((thread) => linkedIds.has(thread.thread_id))
        .map((thread) =>
          useAppStore
            .getState()
            .patchThreadMetadata(thread.thread_id, { remove: ["requirementDevelopment"] })
        )
    )
    removeRequirementDevelopmentAssociation(relationId)
  }

  const changeRequirementSystem = async (
    requirement: RequirementRecord,
    systemId: string,
    domainSelection?: RequirementDomainSelection
  ): Promise<void> => {
    if (systemChangeSavingRef.current) return
    if (systemId === requirement.systemId && !domainSelection) {
      setSystemChangeTarget(null)
      return
    }
    systemChangeSavingRef.current = true
    try {
      const system = getSelectedRequirementSystem(systemId)
      if (!system) throw new Error("选择的系统不存在")
      const systemName = domainSelection?.epicRequirementTitle || domainSelection?.epicRequirementCode || getRequirementSystemName(systemId)
      const result = await window.api.requirements.updateSystem({
        reqId: requirement.id,
        systemId,
        domainSelection
      })
      if (!result.success || !result.requirement) {
        throw new Error(result.error || "更换需求系统失败")
      }
      await storeRequirementTopics([{ reqId: requirement.id, ...domainSelection }])
      await Promise.allSettled(
        getRequirementThreadIds(requirement).map((threadId) =>
          useAppStore.getState().patchThreadMetadata(threadId, {
            set: { requirementSystem: systemName }
          })
        )
      )
      const updated = fromPersistedRequirement(result.requirement, systemName)
      replaceRequirement(updated)
      setSystemChangeTarget(null)
      toast.success(`已将需求更换到「${systemName}」`)
    } finally {
      systemChangeSavingRef.current = false
    }
  }

  if (!requirementsLoaded && screen !== "init") {
    return <RequirementListLoading />
  }

  return (
    <>
      {screen === "init" && (
        <div className="relative flex min-h-0 flex-1 flex-col">
          {!initThreadId && <NewRequirementChatWelcome />}
          {initError && <button type="button" className="mx-auto mt-4 text-sm underline" onClick={() => setInitAttempt(value => value + 1)}>初始化失败，点击重试</button>}
          {initThreadId && <ChatContainer threadId={initThreadId} draftCreation={{
            header: <NewRequirementChatWelcome centeredComposer />,
            footer: <RequirementQuickStartLinks onSelect={selectQuickStartSource} />,
            workspacePicker: <DraftWorkspacePicker threadId={initThreadId} parent={draftWorkDir} preparing={draftWorkspacePreparing} onParentSelected={(workDir) => setDraftWorkDir(workDir)} />,
            submissionBlocked: draftWorkspacePreparing || !requirementsLoaded,
            resolveSubmitWorkspace: async () => {
              const draft = initThreadRef.current
              if (!draft || draft.id !== initThreadId || draft.cancelled) throw new Error("草稿会话已关闭")
              const existingPath = threadContext.getThreadState(initThreadId).workspacePath
              if (draft.attached && existingPath) return existingPath
              if (draft.preparing) throw new Error("正在创建需求工作区")
              if (!draftWorkDir) throw new Error("请先选择需求工作区")
              const workDir = draftWorkDir
              let createdId: string | null = null
              draft.preparing = true
              setDraftWorkspacePreparing(true)
              try {
                const system = useRequirementStore.getState().addCustomSystem("未分类需求")
                const { requirement: persisted } = await createRequirementWithSkills({
                  creationEntry: "draft",
                  systemId: system.id,
                  title: "新需求草稿",
                  workDir,
                  source: { type: "text", fileName: "", initialDescription: "" }
                }, { draftSkillPrepared: true })
                const created = fromPersistedRequirement(persisted, system.name)
                createdId = created.id
                if (draft.cancelled) throw new Error("草稿会话已关闭")
                const boundPath = await window.api.workspace.set(initThreadId, created.requirementPath)
                if (boundPath !== created.requirementPath) throw new Error("绑定需求工作区失败")
                if (draft.cancelled) throw new Error("草稿会话已关闭")
                const attached = await window.api.requirements.attachThread({ reqId: created.id, threadId: initThreadId })
                if (!attached.success || !attached.requirement) throw new Error(attached.error || "绑定需求会话失败")
                if (draft.cancelled) throw new Error("草稿会话已关闭")
                const requirement = fromPersistedRequirement(attached.requirement, system.name)
                const updatedThread = await window.api.threads.get(initThreadId).catch(console.warn)
                if (draft.cancelled) throw new Error("草稿会话已关闭")
                draft.attached = true
                if (updatedThread) useAppStore.getState().addThreadSummary(updatedThread)
                threadContext.getThreadActions(initThreadId).setWorkspacePath(boundPath)
                replaceRequirement(requirement)
                setSelectedRequirement(requirement)
                setSelectedRequirementThreadId(initThreadId)
                setAutoGeneratePrd(false)
                return boundPath
              } catch (error) {
                if (createdId && !draft.attached) {
                  await window.api.workspace.set(initThreadId, null).catch(() => undefined)
                  await window.api.requirements.delete(createdId)
                }
                throw error
              } finally {
                draft.preparing = false
                if (draft.cancelled && !draft.attached) await deleteThread(initThreadId).catch(console.warn)
                if (initThreadRef.current === draft) setDraftWorkspacePreparing(false)
              }
            }
          }} />}
        </div>
      )}
      {screen === "history" && (
        <RequirementHistoryView
          requirements={requirements}
          currentUser={currentUser}
          mineOnly={mineOnly}
          onMineOnlyChange={(nextMineOnly) => {
            if (nextMineOnly === mineOnly) return
            if (sourceFilter === "space") {
              requirementSpaceLoadedRef.current = false
              setRequirementSpacePage(0)
              setRequirementSpaceTotal(0)
              setRequirementSpaceError(null)
              setRequirements((current) => current.filter((item) => item.origin !== "space"))
            }
            setMineOnly(nextMineOnly)
          }}
          sourceFilter={sourceFilter}
          requirementSpaceLoading={requirementSpaceLoading || spaceTreeLoading}
          requirementSpaceError={requirementSpaceError}
          onSearchQueryChange={(keywords) => {
            if (keywords === requirementSpaceKeywords) return
            requirementSpaceLoadedRef.current = false
            setRequirementSpacePage(0)
            setRequirementSpaceKeywords(keywords)
          }}
          selectedSpaceStatus={requirementSpaceStatus}
          onSpaceStatusChange={(status) => {
            if (status === requirementSpaceStatus) return
            requirementSpaceLoadedRef.current = false
            setRequirementSpacePage(0)
            setRequirementSpaceStatus(status)
          }}
          spaceOrgLocked={
            spaceNamespaces.length === 1 && spaceNamespaces[0].deptCode === currentUserOriginOrgId
          }
          spaceNamespaces={spaceNamespaces}
          spaceOrganizationTree={spaceOrganizationTree}
          selectedSpaceOrgId={selectedSpaceOrgId}
          onSelectSpaceOrgId={(id) => {
            requirementSpaceLoadedRef.current = false
            setRequirementSpacePage(0)
            setRequirementSpaceTotal(0)
            setRequirementSpaceError(null)
            setRequirements((current) => current.filter((item) => item.origin !== "space"))
            setSelectedSpaceOrgId(id)
          }}
          requirementSpaceTotal={requirementSpaceTotal}
          requirementSpacePage={requirementSpacePage}
          activeRequirementId={selectedRequirement?.id ?? null}
          activeLocalRequirementId={requirementListSelection.localId}
          activeSpaceRequirementId={requirementListSelection.spaceId}
          initialLocalPage={requirementListSelection.localPage}
          localSort={requirementListSelection.localSort}
          onLocalSortChange={(localSort) => setRequirementListSelection((current) => ({ ...current, localSort, localPage: 1 }))}
          onActivateRequirement={(requirement, page) =>
            setRequirementListSelection((current) =>
              requirement.origin === "space"
                ? { ...current, spaceId: requirement.id, spacePage: requirementSpacePage }
                : { ...current, localId: requirement.id, localPage: page }
            )
          }
          pageSize={requirementSpacePageSize}
          onPageSizeChange={(size) => {
            if (size === requirementSpacePageSize) return
            requirementSpaceLoadedRef.current = false
            setRequirementSpacePage(0)
            setRemoteListSelection((current) => ({ ...current, page: 0 }))
            setRequirementSpacePageSize(size)
          }}
          onRequirementSpacePageChange={(page) => {
            requirementSpaceLoadedRef.current = false
            setRequirementSpacePage(page)
          }}
          onNew={() => startNewRequirement()}
          onOpenRequirement={openRequirement}
          onDeleteRequirement={deleteRequirement}
          onChangeRequirementSystem={setSystemChangeTarget}
          onCreateRemote={createRemoteRequirement}
          onRemoteAction={startRemoteFeatureAction}
          onResetRemote={resetRemoteFeature}
          activeRemoteFeatureId={activeRemoteFeatureId}
          onActivateRemoteFeature={(featureId) =>
            setRemoteListSelection((current) => ({ ...current, featureId }))
          }
          remotePage={remotePage}
          onRemotePageChange={(page) => setRemoteListSelection((current) => ({ ...current, page }))}
        />
      )}

      {screen === "conversation" && selectedRequirement && (
        <RequirementConversationView
          requirement={selectedRequirement}
          selectedThreadId={selectedRequirementThreadId}
          onSelectRequirement={openRequirement}
          onRequirementUpdated={replaceRequirement}
          onChangeRequirementSystem={setSystemChangeTarget}
          onBack={() => setScreen("history")}
          draftPrefill={draftPrefill}
          onConsumeDraftPrefill={consumeDraftPrefill}
          autoGeneratePrd={autoGeneratePrd}
          decideWithoutQuestions={decideWithoutQuestions}
        />
      )}

      {screen === "space-detail" && selectedRequirement && (
        <RequirementSpaceDetailView
          requirement={selectedRequirement}
          onDesignRequirement={designSpaceRequirement}
          onResetDesign={() => resetSpaceRequirementDesign(selectedRequirement)}
          onUploadHtml={async () => {
            const imported = await window.api.requirements.importHtml({
              requirementId: selectedRequirement.id,
              title: selectedRequirement.title
            })
            if (!imported.success) throw new Error(imported.error || "上传 HTML 失败")
            if (imported.canceled || !imported.htmlFile) return false
            await storeUploadedRequirementHtml({
              origin: "uploaded",
              source: "space",
              scope: "full-prd",
              requirementId: selectedRequirement.id,
              requirementName: selectedRequirement.title,
              functionName: selectedRequirement.title,
              requirementFilePath: `space://${selectedRequirement.sourceName.trim()}`,
              prompt: "",
              htmlId: `uploaded-html:${selectedRequirement.id}:${Date.now()}`,
              htmlFile: imported.htmlFile
            })
            return true
          }}
          onStartDevelopment={async () => {
            await startSpaceRequirementDevelopment(selectedRequirement)
          }}
          onContinueDevelopment={(threadId) =>
            continueSpaceRequirementDevelopment(selectedRequirement, threadId)
          }
          onResetDevelopment={() => resetSpaceRequirementDevelopment(selectedRequirement)}
          onBack={() => setScreen("history")}
        />
      )}

      <RequirementWorkDirDialog
        open={Boolean(pendingDevelopmentRequirement)}
        onOpenChange={(open) => {
          if (!open) setPendingDevelopmentRequirement(null)
        }}
        onConfirm={async (workDir) => {
          if (!pendingDevelopmentRequirement) return
          await startSpaceRequirementDevelopment(pendingDevelopmentRequirement, workDir)
        }}
      />

      <RequirementQuickStartDialog
        open={quickStartDialogOpen}
        onOpenChange={setQuickStartDialogOpen}
      />

      {quickStartPreparation ? (
        <RequirementQuickStartPreparationDialog
          target={quickStartPreparation}
          onBack={() => setQuickStartPreparation(null)}
          onPrepared={completeQuickStart}
        />
      ) : null}

      {systemDialogOpen && (
        <SystemSelectionDialog
          initialSystemId={draftSystemId}
          onCancel={() => setSystemDialogOpen(false)}
          onConfirm={(systemId, domainSelection) => {
            setDraftDomainSelection(domainSelection)
            setSelectedSystemId(systemId)
            updateRequirementSettings((current) => ({
              ...current,
              lastSelectedDomainSelection: domainSelection
            }))
            setDraftSystemId(systemId)
            setSystemDialogOpen(false)
            setRequirementDialogOpen(true)
          }}
          title={requirementDialogOpen ? "切换系统" : "新增需求 · 选择系统"}
          description={
            requirementDialogOpen
              ? "切换后，本次需求将关联新的系统；已填写的内容会保留。"
              : "选择系统和专题、发布单元，或手动输入系统名称。"
          }
          confirmLabel={requirementDialogOpen ? "确认切换" : "确认并创建需求"}
        />
      )}

      {systemChangeTarget ? (
        <SystemSelectionDialog
          initialSystemId={getAssignedRequirementSystem(systemChangeTarget) ? systemChangeTarget.systemId : null}
          onCancel={() => setSystemChangeTarget(null)}
          onConfirm={(systemId, domainSelection) => {
            void changeRequirementSystem(systemChangeTarget, systemId, domainSelection).catch(
              (error) => toast.error(error instanceof Error ? error.message : "更换需求系统失败")
            )
          }}
          title={getAssignedRequirementSystem(systemChangeTarget) ? "更换系统" : "选择系统"}
          description={`为「${systemChangeTarget.title}」选择或输入新的系统。需求内容和关联会话会保留。`}
          confirmLabel={getAssignedRequirementSystem(systemChangeTarget) ? "确认更换" : "确认选择"}
        />
      ) : null}

      {requirementDialogOpen && draftSystem && (
        <NewRequirementDialog
          open
          system={draftSystem}
          domainSelection={draftDomainSelection}
          initialSource={newRequirementSource}
          onChangeSystem={() => setSystemDialogOpen(true)}
          onOpenChange={setRequirementDialogOpen}
          onStartConversation={async (requirement, options) => {
            const ensured = await ensureRequirementThread(requirement)
            const nextRequirement = ensured.requirement
            const nextThreadId = ensured.threadId
            if (nextThreadId) await selectThread(nextThreadId, { preserveView: true })
            replaceRequirement(nextRequirement)
            setRequirementDialogOpen(false)
            setSelectedRequirement(nextRequirement)
            setSelectedRequirementThreadId(nextThreadId)
            setAutoGeneratePrd(options?.autoGeneratePrd ?? true)
            setDecideWithoutQuestions(options?.decideWithoutQuestions ?? false)
            setScreen("conversation")
          }}
        />
      )}

    </>
  )
}
