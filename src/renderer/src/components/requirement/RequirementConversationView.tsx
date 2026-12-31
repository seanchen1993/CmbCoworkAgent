import type { RequirementConversationIntent } from "@/lib/requirement-product-store"
import type {
  RefreshRequirementDesignSourceRequest,
  RequirementDesignPageRecord,
  RequirementDesignSourceStatusResult
} from "../../../../shared/requirement-design-source"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Bot, Check, Code2, Eye, EyeOff, FileText, FolderOpen, Palette, PanelRightOpen, Pencil, Upload, X } from "lucide-react"
import { getDisplayThreadTitle } from "../../../../shared/thread-search-scope"
import { toast } from "sonner"
import { ChatContainer } from "@/components/chat/ChatContainer"
import { FilesContent } from "@/components/panels/RightPanel"
import { closeDraftResourcePanel } from "./useProductModeController"
import { reportRequirementNameUpdate } from "./requirement-name-telemetry"
import { NewRequirementChatWelcome } from "./NewRequirementChatWelcome"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { invalidateSidebarRow } from "@/lib/chat-sidebar-events"
import { useAppStore } from "@/lib/store"
import {
  projectChatSkillCatalog,
  readSkillCatalogCache,
  revalidateSkillCatalog
} from "@/lib/app-catalog-cache"
import { readRequirementWorkspaceTextFile } from "@/lib/requirement-workspace-text"
import {
  useThreadActions,
  useThreadContext,
  useThreadStateSelector,
  useThreadStreamLoading,
  type ThreadState
} from "@/lib/thread-context"
import { cn } from "@/lib/utils"
import { loadWorkspaceFilesDeduped, markWorkspaceFilesStale, normalizeWorkspaceFileKey } from "@/lib/workspace-file-load"
import { formatSkillUseBlock } from "@/features/slash-commands/skill-marker"
import { selectSkillForSlashName } from "@/features/slash-commands/skill-merge"
import type { SkillMetadata } from "@/types"
import {
  beginOpenResourcePreviewIntent,
  emitOpenResourcePreview
} from "@/lib/resource-preview-events"
import {
  fromPersistedRequirement,
  getAssignedRequirementSystem,
  deleteOwnedRequirementDesignSessions,
  getRequirementSourceDocumentFiles,
  normalizeRequirementSpaceManifest,
  getRequirementPrototypeFunctionKey,
  isRequirementSpacePublished,
  normalizeRequirementHtmlFilePath,
  type NeedDesignChoice,
  isRequirementGenerated,
  isRequirementPublished,
  type RequirementPrdManifest,
  type RequirementRecord
} from "./requirement-data"
import {
  buildGroupedRequirementDesignPrompt,
  buildRequirementDesignPrompt,
  buildFullPrdDesignPrompt,
  getRequirementDesignFilePaths,
  listAllRequirementDesignEntries,
  listRequirementDesignEntries,
  isRequirementPrototypeComplete,
  openRequirementDesign,
  openRequirementDesignBatch,
  preserveRequirementDesignWorkspace,
  removeRequirementDesignAssociations,
  type RequirementDesignEntry
} from "@/lib/requirement-design-entry"
import {
  REQUIREMENT_WORKBENCH_SKILL_ID
} from "./requirement-session-capabilities"
import { DraftRequirementMoreActions, type DraftRequirementAction } from "./DraftRequirementMoreActions"
import { REQUIREMENT_GROUP_ENABLED, RequirementGroupReview, type RequirementGroupReviewHandle } from "./RequirementGroupReview"
import { RequirementDetailsPanel } from "./RequirementDetailsPanel"
import { getSelectedRequirementSystem } from "./requirement-store"
import {
  buildRequirementDevelopmentPrompt,
  findRequirementDevelopmentThreads,
  findRequirementDevelopmentAssociation,
  isMissingRequirementThreadError,
  getRequirementDevelopmentMetadata,
  resolveRequirementDevelopmentThreadId,
  normalizeRequirementPrdFilePath,
  resolveRequirementDevelopmentFiles,
  resolveRequirementPrdFilePath,
  writeRequirementDevelopmentIntent
} from "@/lib/requirement-development"

const REQUIREMENT_SPACE_PUBLISH_MESSAGE = "发布到需求空间"
const LEGACY_REQUIREMENT_WORKBENCH_SKILL_INSTRUCTION =
  "请使用 `requirement-workbench` 技能处理上述需求。"
type DraftPrefill = { threadId: string; prompt: string }
type PreviewTab = "source" | "prd"
type PrototypeRoute = "design" | "skip" | null
const EMPTY_QUEUED_MESSAGES: ThreadState["queuedMessages"] = []
const EMPTY_WORKSPACE_FILES: ThreadState["workspaceFiles"] = []
const selectWorkspacePath = (state: ThreadState): ThreadState["workspacePath"] =>
  state.workspacePath
const selectWorkspaceFiles = (state: ThreadState): ThreadState["workspaceFiles"] =>
  state.workspaceFiles
const selectScheduledTaskLoading = (state: ThreadState): boolean => state.scheduledTaskLoading
const selectQueueAutoDrainSuppressed = (state: ThreadState): boolean =>
  state.queueAutoDrainSuppressed
const selectHistoryLoading = (state: ThreadState): boolean => state.historyLoading
const selectQueuedMessages = (state: ThreadState): ThreadState["queuedMessages"] =>
  state.queuedMessages
const selectMessageCount = (state: ThreadState): number => state.messages.length

async function resolveRequirementWorkbenchSlashSkill(skillName = REQUIREMENT_WORKBENCH_SKILL_ID): Promise<SkillMetadata> {
  const select = (catalog: NonNullable<ReturnType<typeof readSkillCatalogCache>>) =>
    selectSkillForSlashName(
      projectChatSkillCatalog(catalog).skills,
      skillName
    )
  const cached = readSkillCatalogCache()
  const cachedSkill = cached ? select(cached) : null
  if (cachedSkill) return cachedSkill

  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const skill = select(
        await revalidateSkillCatalog(useAppStore.getState().pluginVersion)
      )
      if (skill) return skill
      lastError = new Error("需求工作台 Skill 未出现在 Slash 列表中")
    } catch (error) {
      lastError = error
      if (!(error instanceof Error) || !error.message.includes("superseded")) break
    }
  }
  throw lastError instanceof Error ? lastError : new Error("需求工作台 Skill 加载失败")
}

function formatRequirementWorkbenchSlashSkill(skill: SkillMetadata): string {
  return formatSkillUseBlock({
    name: skill.name,
    path: skill.path,
    description: skill.description,
    metadata: skill.metadata,
    allowedTools: skill.allowedTools
  })
}

function isRequirementPrdGenerationCompleted(
  manifest: RequirementPrdManifest | null | undefined
): boolean {
  const status = manifest?.prd.status.trim().toLowerCase()
  return (
    status === "generated" || status === "published" || Boolean(manifest?.prd.prDetailUrl?.trim())
  )
}

function buildRequirementInitializationMessage(
  requirement: RequirementRecord,
  decideWithoutQuestions: boolean
): string {
  const source =
    requirement.sourceType === "text"
      ? `文本需求`
      : requirement.sourceType === "link"
        ? `链接需求`
        : `文件需求`

  const sourceDetail =
    requirement.sourceType === "text"
      ? `需求信息：${requirement.initialDescription.trim() || "未提供"}`
      : requirement.sourceType === "link"
        ? `需求链接：${requirement.link}`
        : `需求文件：${requirement.sourceName || "未命名文件"}`

  const decisionInstruction = decideWithoutQuestions
    ? "\n决策方式：请由 AI 帮我做决定"
    : ""
  const skillInstructions = requirement.skillInstructions?.trim()
    ? `\n额外技能使用说明：\n${requirement.skillInstructions.trim()}`
    : ""
  return `需求名称：${requirement.title}\n需求来源：${source}${decisionInstruction}\n${sourceDetail}${skillInstructions}`
}

function RequirementConversationSession({
  requirement,
  userName,
  selectedThreadId: activeThreadId,
  onSelectRequirement,
  onRequirementUpdated,
  onChangeRequirementSystem,
  onBack,
  draftPrefill,
  onConsumeDraftPrefill,
  autoGeneratePrd,
  decideWithoutQuestions,
}: {
  requirement: RequirementRecord
  userName?: string
  selectedThreadId: string | null
  onSelectRequirement: (requirement: RequirementRecord, threadId?: string, intent?: RequirementConversationIntent) => Promise<void>
  onRequirementUpdated: (requirement: RequirementRecord) => void
  onChangeRequirementSystem: (requirement: RequirementRecord) => void
  onBack: () => void
  draftPrefill?: DraftPrefill | null
  onConsumeDraftPrefill?: () => void
  autoGeneratePrd: boolean
  decideWithoutQuestions: boolean
}): React.JSX.Element {
  const setShowHarnessBoardView = useAppStore((state) => state.setShowHarnessBoardView)
  const patchThreadMetadata = useAppStore((state) => state.patchThreadMetadata)
  const threadId =
    activeThreadId && requirement.threadIds.includes(activeThreadId)
      ? activeThreadId
      : (requirement.threadIds[0] ?? null)
  const isUnrestrictedDraftChat = useAppStore((state) =>
    state.threads.some((thread) => thread.thread_id === threadId && thread.metadata?.requirementSkillPolicy === "all")
  )
  const hasDevelopmentSession = useAppStore((state) =>
    resolveRequirementDevelopmentThreadId(
      requirement,
      findRequirementDevelopmentThreads(requirement.id, state.threads)
    ) !== null
  )
  const assignedSystem = getAssignedRequirementSystem(requirement)
  const threadHeaderTitle = useAppStore(state => {
    const thread = state.threads.find(item => item.thread_id === threadId)
    return thread ? getDisplayThreadTitle(thread) : requirement.title
  })
  const currentThreadIdRef = useRef<string | null>(threadId)
  useEffect(() => {
    currentThreadIdRef.current = threadId
    return () => { currentThreadIdRef.current = null }
  }, [threadId])
  const [titleEdit, setTitleEdit] = useState<{ threadId: string; value: string } | null>(null)
  const [titleSaving, setTitleSaving] = useState(false)
  const titleSavingRef = useRef(false)
  useEffect(() => { setTitleEdit(null) }, [threadId])
  const saveHeaderTitle = async (): Promise<void> => {
    const title = titleEdit?.value.trim()
    if (!title || !threadId || titleEdit?.threadId !== threadId || titleSavingRef.current) return
    titleSavingRef.current = true
    setTitleSaving(true)
    try {
      const result = await window.api.requirements.rename({ reqId: requirement.id, title, threadId })
      if (!result.success || !result.requirement || result.threadUpdatedAt === undefined) throw new Error(result.error || "修改需求名称失败")
      const store = useAppStore.getState()
      const resident = store.threads.find(item => item.thread_id === threadId)
      if (resident?.metadata?.requirementId === requirement.id) {
        store.addThreadSummary({ ...resident, title, updated_at: new Date(Math.max(+new Date(resident.updated_at), result.threadUpdatedAt)), metadata: { ...resident.metadata, requirementTitle: title } })
      }
      invalidateSidebarRow(threadId)
      // Draft conversation title changes are observed by ProductModeView.
      if (requirement.creationEntry !== "draft" && title !== requirement.title) {
        reportRequirementNameUpdate(requirement.id, title, "local")
      }
      onRequirementUpdated(fromPersistedRequirement(result.requirement, requirement.system))
      setTitleEdit(current => current?.threadId === threadId ? null : current)
    } catch (error) {
      if (currentThreadIdRef.current === threadId) toast.error(error instanceof Error ? error.message : "修改需求名称失败")
    } finally {
      titleSavingRef.current = false
      setTitleSaving(false)
    }
  }
  const [previewTab, setPreviewTab] = useState<PreviewTab>("source")
  const threadActions = useThreadActions(threadId)
  const { getThreadState, getStreamData } = useThreadContext()
  const threadWorkspacePath = useThreadStateSelector(threadId, selectWorkspacePath)
  const workspaceFiles =
    useThreadStateSelector(threadId, selectWorkspaceFiles) ?? EMPTY_WORKSPACE_FILES
  const scheduledTaskLoading =
    useThreadStateSelector(threadId, selectScheduledTaskLoading) ?? false
  const queueAutoDrainSuppressed =
    useThreadStateSelector(threadId, selectQueueAutoDrainSuppressed) ?? false
  const draftInput = useThreadStateSelector(threadId, state => state.draftInput)
  const historyLoading = useThreadStateSelector(threadId, selectHistoryLoading) ?? false
  const queuedMessages =
    useThreadStateSelector(threadId, selectQueuedMessages) ?? EMPTY_QUEUED_MESSAGES
  const messageCount = useThreadStateSelector(threadId, selectMessageCount) ?? 0
  const setWorkspaceFiles = threadActions?.setWorkspaceFiles
  // ChatContainer treats this stream state as the source of truth for an active turn.
  const streamLoading = useThreadStreamLoading(threadId ?? "")
  const conversationLoading = streamLoading || scheduledTaskLoading
  const autoQueuedPrdGenerationThreadIdsRef = useRef(new Set<string>())
  const conversationLoadingObservedRef = useRef(false)
  const completionCheckThreadRef = useRef<string | null>(threadId)
  const restoredManifestThreadRef = useRef<string | null>(null)
  const manifestRequestRef = useRef(0)
  // The selected conversation renders its own validated manifest snapshot, so
  // "刷新状态" (which syncs the requirement record) must also re-read that file to
  // flip the PRD tabs without switching the conversation away and back.
  const reloadRequirementManifestRef = useRef<(() => Promise<RequirementPrdManifest | null>) | null>(null)
  const publishRequestQueuedRef = useRef(false)
  const prdGenerationPendingRef = useRef(false)
  const statusRefreshingRef = useRef(false)
  const workspaceScanControllerRef = useRef<AbortController | null>(null)
  // A requirement can own multiple conversations. Do not render a requirement-level PRD
  // cache before the selected conversation's manifest has been read and validated.
  const [prototypeRoute, setPrototypeRoute] = useState<PrototypeRoute>(null)
  const prdPreviewReloadToken = 0
  const [sourcePreview, setSourcePreview] = useState("")
  const [sourcePreviewLoading, setSourcePreviewLoading] = useState(false)
  const [sourcePreviewError, setSourcePreviewError] = useState<string | null>(null)
  const [requirementSpaceManifest, setRequirementSpaceManifest] =
    useState<RequirementPrdManifest | null>(null)
  const [manifestThreadId, setManifestThreadId] = useState<string | null>(null)
  const [manifestLoading, setManifestLoading] = useState(false)
  const [manifestError, setManifestError] = useState<string | null>(null)
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(false)
  const showPrdPanel = requirement.creationEntry !== "draft"
  const localPrd = showPrdPanel && requirement.origin !== "space" && !requirement.readOnly
  const groupReviewRef = useRef<RequirementGroupReviewHandle>(null)
  const [draftArtifactsOpen, setDraftArtifactsOpen] = useState(false)
  const hasArtifacts = workspaceFiles.some(file => !file.is_dir)
  const showDraftArtifacts = !showPrdPanel && draftArtifactsOpen
  const showRightPanel = showPrdPanel ? !rightPanelCollapsed : showDraftArtifacts
  const closeDraftArtifacts = useCallback(() => setDraftArtifactsOpen(false), [])
  const draftResourceVisible = useAppStore(state => !showPrdPanel && state.currentThreadId === threadId &&
    (state.rightModule === "browser" || state.rightModule === "preview"))
  useLayoutEffect(() => { if (draftResourceVisible) closeDraftArtifacts() }, [draftResourceVisible, closeDraftArtifacts])
  const [functionWorkspaceOpen, setFunctionWorkspaceOpen] = useState(false)
  const [statusRefreshing, setStatusRefreshing] = useState(false)
  const [designStatus, setDesignStatus] = useState<RequirementDesignSourceStatusResult | null>(null)
  const [manifestHash, setManifestHash] = useState<string>()
  const designStatusRequest = useRef(0)
  const refreshingDesign = useRef(false)
  const [designRefreshing, setDesignRefreshing] = useState(false)
  const hasDesignSource = Boolean(requirement.designSource)
  const loadDesignSourceStatus = useCallback(async () => {
    if (!hasDesignSource) return
    const request = ++designStatusRequest.current
    try {
      const result = await window.api.requirements.getDesignSourceStatus({ reqId: requirement.id })
      if (request === designStatusRequest.current) setDesignStatus(result)
    } catch (error) {
      if (request === designStatusRequest.current) {
        setDesignStatus({ success: false, code: "UNAVAILABLE", error: String(error) })
      }
    }
  }, [hasDesignSource, requirement.id])
  const generationId = requirement.designSource?.pendingGeneration?.generationId ??
    requirement.designSource?.lastAppliedGenerationId
  useEffect(() => {
    void loadDesignSourceStatus()
    const refresh = () => void loadDesignSourceStatus()
    window.addEventListener("focus", refresh)
    return () => {
      designStatusRequest.current++
      window.removeEventListener("focus", refresh)
    }
  }, [generationId, loadDesignSourceStatus])

  const refreshDesignSource = async (replacements?: RefreshRequirementDesignSourceRequest["replacements"]) => {
    if (refreshingDesign.current) return
    refreshingDesign.current = true
    setDesignRefreshing(true)
    try {
      const result = await window.api.requirements.refreshDesignSource({
        reqId: requirement.id, commandId: crypto.randomUUID(), expectedGenerationId: generationId, replacements
      })
      if (result.code === "NO_CHANGES") {
        toast.info("当前没有可生成的变更，已保留上次同步的需求")
        return
      }
      if (result.code === "BUSY") {
        toast.info(result.error || "当前生成仍在进行，请稍后重试")
        return
      }
      if (result.code === "STALE_SNAPSHOT") {
        toast.error(result.error || "设计页面已变更，请重新检查来源")
        return
      }
      if (!result.success || !result.requirement || !result.generationId) {
        throw new Error(result.error || "重新生成需求失败")
      }
      const updated = fromPersistedRequirement(result.requirement, requirement.system)
      onRequirementUpdated(updated)
      await onSelectRequirement(updated, undefined, {
        bindDesignGenerationId: result.generationId,
        draftPrompt: result.draft
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      refreshingDesign.current = false
      setDesignRefreshing(false)
      void loadDesignSourceStatus()
    }
  }

  const bindDesignPage = async (functionInfo: RequirementPrdManifest["functions"][number], designPageKey: string) => {
    if (!manifestHash) throw new Error("请先重新读取需求文档")
    const result = await window.api.requirements.updateFunctionHtml({
      reqId: requirement.id, workspacePath: requirement.requirementPath,
      requirementFilePath: functionInfo.file, designPageKey, expectedManifestHash: manifestHash
    })
    if (result.code === "STALE_MANIFEST") {
      await reloadRequirementManifestRef.current?.()
      await loadDesignSourceStatus()
      throw new Error("需求文档已更新，请确认后重新关联")
    }
    if (!result.success || !result.requirement || !result.manifest) throw new Error(result.error || "关联设计页面失败")
    setManifestHash(result.manifestHash)
    setRequirementSpaceManifest(normalizeRequirementSpaceManifest(result.manifest))
    onRequirementUpdated(fromPersistedRequirement(result.requirement, requirement.system))
    await loadDesignSourceStatus()
  }
  const continueRequirementDevelopment = useCallback(
    (developmentThreadId: string): void => {
      writeRequirementDevelopmentIntent({
        action: "open-session",
        threadId: developmentThreadId,
        requirementTitle: requirement.title
      })
      setShowHarnessBoardView(true)
    },
    [requirement.title, setShowHarnessBoardView]
  )
  const startRequirementDevelopment = useCallback((): void => {
    const existingThreadId = resolveRequirementDevelopmentThreadId(
      requirement, findRequirementDevelopmentThreads(requirement.id, useAppStore.getState().threads)
    )
    if (existingThreadId) {
      continueRequirementDevelopment(existingThreadId)
      return
    }
    const workspacePath = threadWorkspacePath ?? requirement.requirementPath
    const isDraft = requirement.creationEntry === "draft"
    const files = isDraft
      ? { requirementFilePath: "", prototypeFilePaths: [] }
      : resolveRequirementDevelopmentFiles(requirement, requirementSpaceManifest, workspacePath)
    const prompt = isDraft
      ? `请基于需求文件夹「${workspacePath}」中的需求和相关文件开始开发。`
      : buildRequirementDevelopmentPrompt({ title: requirement.title, ...files })
    const developmentManifest = requirementSpaceManifest ?? requirement.prdManifest
    writeRequirementDevelopmentIntent({
      action: "create-development",
      resolveDesignPrototypes: !isDraft && Boolean(requirement.designSource),
      requirementId: requirement.id,
      requirementTitle: requirement.title,
      prompt,
      functionCount: developmentManifest.functions.length,
      hasPrototype: files.prototypeFilePaths.length > 0,
      ...files
    })
    setShowHarnessBoardView(true)
  }, [continueRequirementDevelopment, requirement, requirementSpaceManifest, setShowHarnessBoardView, threadWorkspacePath])
  const resetRequirementDevelopment = useCallback(async (): Promise<void> => {
    const threadIds = new Set(requirement.developmentThreadIds)
    useAppStore.getState().threads.forEach((thread) => {
      if (getRequirementDevelopmentMetadata(thread)?.requirementId === requirement.id) {
        threadIds.add(thread.thread_id)
      }
    })
    const result = await window.api.requirements.resetDevelopment(requirement.id)
    if (!result.success || !result.requirement) {
      throw new Error(result.error || "重置需求开发失败")
    }
    onRequirementUpdated(fromPersistedRequirement(result.requirement, requirement.system))
    for (const id of result.threadIds ?? []) threadIds.add(id)
    const storedThreadId = findRequirementDevelopmentAssociation(requirement.id)?.threadId
    if (storedThreadId) threadIds.add(storedThreadId)
    await Promise.all([...threadIds].map(async (id) => {
      try {
        await patchThreadMetadata(id, { remove: ["requirementDevelopment"] })
      } catch (error) {
        if (!isMissingRequirementThreadError(error)) throw error
      }
    }))
  }, [
    onRequirementUpdated,
    requirement.developmentThreadIds,
    requirement.id,
    requirement.system,
    patchThreadMetadata
  ])
  const handleFunctionWorkspaceChange = useCallback((open: boolean) => {
    setFunctionWorkspaceOpen(open)
    if (open) setRightPanelCollapsed(false)
  }, [])
  const sourceDocumentFiles = useMemo(
    () => getRequirementSourceDocumentFiles(workspaceFiles),
    [workspaceFiles]
  )
  const manifestBelongsToCurrentThread = manifestThreadId === threadId
  const prdGenerationCompleted =
    manifestBelongsToCurrentThread && isRequirementPrdGenerationCompleted(requirementSpaceManifest)
  const requirementSpacePublished =
    manifestBelongsToCurrentThread && isRequirementSpacePublished(requirementSpaceManifest)
  const hasDraftMarkdown = workspaceFiles.some((file) => !file.is_dir && /\.md$/i.test(file.path))
  const hasManifest = workspaceFiles.some((file) => !file.is_dir && /(?:^|\/)prd-manifest\.json$/i.test(file.path))
  const productStatus = prdGenerationCompleted ? "已规范" : conversationLoading ? "整理中" : hasDraftMarkdown && !hasManifest ? "草稿" : "草稿中"
  const queuePrdGeneration = async (): Promise<void> => {
    if (!threadId || !threadActions || prdGenerationPendingRef.current || conversationLoading) return
    const isQueued = () => getThreadState(threadId).queuedMessages.some(
      message => message.skillName === "requirement-to-prd"
    )
    if (isQueued()) {
      threadActions.setQueueAutoDrainSuppressed(false)
      return
    }
    prdGenerationPendingRef.current = true
    try {
      const skill = await resolveRequirementWorkbenchSlashSkill("requirement-to-prd")
      if (currentThreadIdRef.current !== threadId || isQueued() ||
        getStreamData(threadId).isLoading || getThreadState(threadId).scheduledTaskLoading) return
      const now = new Date()
      threadActions.addQueuedMessage({
        id: crypto.randomUUID(),
        text: "请基于当前工作区中的需求草稿生成规范 PRD。",
        skillBlock: formatRequirementWorkbenchSlashSkill(skill),
        skillName: skill.name,
        skillDescription: skill.description,
        created_at: now,
        updated_at: now
      })
      threadActions.setQueueAutoDrainSuppressed(false)
    } finally {
      prdGenerationPendingRef.current = false
    }
  }
  const prototypeFunctions = useMemo(
    () => requirementSpaceManifest?.functions ?? [],
    [requirementSpaceManifest?.functions]
  )
  const prototypeStatuses = useMemo(
    () =>
      prototypeFunctions.map((functionInfo) => {
        const prototypePath = normalizeRequirementHtmlFilePath(functionInfo.htmlFile)
        const generated = prototypePath !== ""
        const choiceMade = generated || functionInfo.needDesign !== ""
        const skipped = prototypeRoute === "skip" || functionInfo.needDesign === "0"
        return {
          functionInfo,
          prototypePath,
          generated,
          skipped,
          complete: generated || skipped,
          choiceMade
        }
      }),
    [prototypeFunctions, prototypeRoute]
  )
  const completedPrototypeCount = prototypeStatuses.filter((item) => item.complete).length
  const generatedPrototypeCount = prototypeStatuses.filter((item) => item.generated).length
  const skippedPrototypeCount = prototypeStatuses.filter((item) => item.skipped).length
  const allPrototypeFunctionsCompleted =
    prototypeStatuses.length > 0 && completedPrototypeCount === prototypeStatuses.length
  const fullPrdDesignEntry = useMemo((): RequirementDesignEntry | null => {
    const prd = requirementSpaceManifest?.prd
    if (!prd?.htmlId) return null
    const workspacePath = requirement.requirementPath
    const relativePrdFile = normalizeRequirementPrdFilePath(prd.file).replace(/^\/+/, "")
    const separator = workspacePath.includes("\\") ? "\\" : "/"
    const requirementFilePath = `${workspacePath.replace(/[\\/]+$/, "")}${separator}${relativePrdFile.replace(/\//g, separator)}`
    return {
      scope: "full-prd",
      requirementId: requirement.id,
      requirementName: requirement.title,
      functionName: `${requirement.title} · 完整 PRD 原型`,
      workspacePath,
      previewThreadId: threadId ?? undefined,
      requirementOverviewFilePath: requirementFilePath,
      requirementFilePath,
      prompt: buildFullPrdDesignPrompt(relativePrdFile),
      htmlId: prd.htmlId,
      htmlFile: prd.htmlFile || undefined
    }
  }, [requirement, requirementSpaceManifest?.prd, threadId, threadWorkspacePath])
  const prototypeCompleted = isRequirementPrototypeComplete({
    skipped: prototypeRoute === "skip",
    allFunctionsComplete: allPrototypeFunctionsCompleted,
    fullPrdHtmlFile: fullPrdDesignEntry?.htmlFile,
    published: requirementSpacePublished
  })
  const persistPrototypeState = useCallback(
    async (
      route: PrototypeRoute,
      changedChoice?: { functionKey: string; needDesign: NeedDesignChoice }
    ): Promise<void> => {
      const result = await window.api.requirements.saveDesignState({
        reqId: requirement.id,
        needDesign: route === null ? "" : route === "design" ? "1" : "0",
        functions: prototypeFunctions.flatMap((functionInfo) => {
          if (
            changedChoice &&
            changedChoice.functionKey !== getRequirementPrototypeFunctionKey(functionInfo)
          ) {
            return []
          }
          return {
            fr: functionInfo.fr,
            file: functionInfo.file,
            htmlFile: functionInfo.htmlFile,
            needDesign:
              route === "skip"
                ? "0"
                : changedChoice?.functionKey === getRequirementPrototypeFunctionKey(functionInfo)
                  ? changedChoice.needDesign
                  : functionInfo.needDesign
          }
        })
      })
      if (!result.success || !result.requirement) {
        throw new Error(result.error || "保存原型流程状态失败")
      }
      if (result.manifestStatus === "missing") {
        toast.warning("未找到 prd/prd-manifest.json，原型选择仅保存到需求索引")
      } else if (result.manifestStatus === "invalid") {
        toast.warning("prd-manifest.json 格式异常，已保留原文件且仅更新需求索引")
      }
      if (result.manifest) {
        setRequirementSpaceManifest(normalizeRequirementSpaceManifest(result.manifest))
      }
      onRequirementUpdated(fromPersistedRequirement(result.requirement, requirement.system))
    },
    [onRequirementUpdated, prototypeFunctions, requirement.id, requirement.system]
  )
  const updatePrototypeFunctionDesign = useCallback(
    (functionInfo: { fr: string; file: string }, needDesign: NeedDesignChoice): void => {
      const functionKey = getRequirementPrototypeFunctionKey(functionInfo)
      void persistPrototypeState("design", {
        functionKey,
        needDesign
      }).catch((error) => {
        console.error("[RequirementConversation] Failed to update prototype choice:", error)
        toast.error("保存原型设计选择失败")
      })
    },
    [persistPrototypeState]
  )
  const buildPrototypeDesignEntry = useCallback(
    (functionInfo: {
      fr: string
      name: string
      file: string
      htmlId?: string
      htmlFile?: string
      prototypeDesignPageKey?: string
    }): RequirementDesignEntry => {
      const page = requirement.designSource?.pages.find(item => item.pageKey === functionInfo.prototypeDesignPageKey)
      const workspacePath = requirement.requirementPath
      const workspaceRoot = workspacePath.replace(/[\\/]+$/, "")
      const relativeFile = normalizeRequirementPrdFilePath(functionInfo.file).replace(/^\/+/, "")
      const relativeOverviewFile = normalizeRequirementPrdFilePath(
        requirementSpaceManifest?.prd.file ?? ""
      ).replace(/^\/+/, "")
      const separator = workspacePath.includes("\\") ? "\\" : "/"
      const requirementFilePath = `${workspaceRoot}${separator}${relativeFile.replace(/\//g, separator)}`
      const designSystem = getSelectedRequirementSystem(requirement.systemId)
      const entry: RequirementDesignEntry = {
        requirementId: requirement.id,
        requirementName: requirement.title,
        functionName: `${functionInfo.fr} ${functionInfo.name}`.trim(),
        workspacePath,
        previewThreadId: threadId ?? undefined,
        requirementOverviewFilePath: relativeOverviewFile
          ? `${workspaceRoot}${separator}${relativeOverviewFile.replace(/\//g, separator)}`
          : undefined,
        requirementFilePath,
        designSystemId: designSystem?.id,
        prompt: buildRequirementDesignPrompt(
          `${functionInfo.fr} ${functionInfo.name}`,
          relativeFile
        ),
        htmlId: functionInfo.htmlId?.trim() || "",
        htmlFile: functionInfo.htmlFile?.trim() || undefined
      }
      return page ? preserveRequirementDesignWorkspace(entry, page) : entry
    },
    [
      requirement.designSource,
      requirement.id,
      requirement.requirementPath,
      requirement.systemId,
      requirement.title,
      requirementSpaceManifest?.prd.file,
      threadId,
      threadWorkspacePath
    ]
  )
  const requestPrototypeDesign = useCallback(
    (functionInfo: {
      fr: string
      name: string
      file: string
      htmlId?: string
      htmlFile?: string
      prototypeDesignPageKey?: string
    }): void => {
      const designEntry = buildPrototypeDesignEntry(functionInfo)
      if (designEntry.preserveDesignWorkspace) {
        openRequirementDesign(designEntry)
        return
      }
      const existingEntry = listRequirementDesignEntries(requirement.id).find((entry) =>
        getRequirementDesignFilePaths(entry).includes(designEntry.requirementFilePath)
      )
      openRequirementDesign(existingEntry ? {
        ...existingEntry, workspacePath: designEntry.workspacePath, previewThreadId: designEntry.previewThreadId
      } : designEntry)
    },
    [buildPrototypeDesignEntry, requirement.id]
  )
  const startDraftRequirementDesign = (): void => {
    const workspacePath = threadWorkspacePath ?? requirement.requirementPath
    const existing = listAllRequirementDesignEntries(requirement.id).find(
      entry => entry.noSyncToRequirement && !entry.requirementFilePath &&
        entry.workspacePath === workspacePath && entry.previewThreadId === (threadId ?? undefined)
    )
    openRequirementDesign({
      scope: "full-prd",
      noSyncToRequirement: true,
      requirementId: requirement.id,
      requirementName: threadHeaderTitle,
      functionName: `${threadHeaderTitle} · 原型设计`,
      workspacePath,
      previewThreadId: threadId ?? undefined,
      requirementFilePath: "",
      designSystemId: getSelectedRequirementSystem(requirement.systemId)?.id,
      prompt: `请基于需求文件夹「${workspacePath}」中的需求和相关文件开始原型设计。`,
      htmlId: existing?.htmlId || "",
      htmlFile: existing?.htmlFile
    })
  }
  const draftWorkspacePath = threadWorkspacePath ?? requirement.requirementPath
  const hasDraftDesignSession = listAllRequirementDesignEntries(requirement.id).some(
    entry => entry.noSyncToRequirement && !entry.requirementFilePath &&
      entry.workspacePath === draftWorkspacePath && entry.previewThreadId === (threadId ?? undefined)
  )
  const startBatchPrototypeDesign = useCallback(
    async (
      functionInfos: RequirementPrdManifest["functions"],
      mode: "functions" | "grouped" | "full-prd",
      groupedFunctionGroups: string[][] = []
    ): Promise<void> => {
      const existingEntries = new Map(
        listRequirementDesignEntries(requirement.id).flatMap((entry) =>
          getRequirementDesignFilePaths(entry).map((filePath) => [filePath, entry] as const)
        )
      )
      let fullPrdEntry: RequirementDesignEntry | undefined
      let plannedFunctionEntries: RequirementDesignEntry[] = []
      const groupedKeys = new Set(groupedFunctionGroups.flat())
      const buildGroupedEntry = (groupKeys: string[]): RequirementDesignEntry => {
        const keys = new Set(groupKeys)
        const groupedFunctions = functionInfos.filter((functionInfo) =>
          keys.has(getRequirementPrototypeFunctionKey(functionInfo))
        )
        const entries = groupedFunctions.map((functionInfo) =>
          buildPrototypeDesignEntry({ ...functionInfo, prototypeDesignPageKey: undefined }))
        const firstEntry = entries[0]
        if (!firstEntry || entries.length < 2) {
          throw new Error("请至少选择两个需要合并设计的功能")
        }
        const filePaths = entries.map((entry) => entry.requirementFilePath)
        const existingGroup = entries
          .map((entry) => existingEntries.get(entry.requirementFilePath))
          .find(
            (entry) =>
              !entry?.preserveDesignWorkspace && entry?.requirementFiles &&
              entry.requirementFiles.length === filePaths.length &&
              filePaths.every((filePath) =>
                entry.requirementFiles?.some((file) => file.filePath === filePath)
              )
          )
        const functionNames = groupedFunctions.map(
          (functionInfo) => functionInfo.name || functionInfo.fr
        )
        return {
          ...firstEntry,
          functionName: functionNames.join(" + "),
          requirementFiles: entries.map((entry, index) => ({
            name: functionNames[index],
            filePath: entry.requirementFilePath
          })),
          prompt: buildGroupedRequirementDesignPrompt(functionNames),
          htmlId: existingGroup?.htmlId || "",
          htmlFile: existingGroup?.htmlFile
        }
      }
      const groupedEntries = groupedFunctionGroups.map(buildGroupedEntry)
      if (mode === "full-prd") {
        const workspacePath = requirement.requirementPath
        const workspaceRoot = workspacePath.replace(/[\\/]+$/, "")
        if (!requirementSpaceManifest?.prd.file?.trim()) throw new Error("未找到完整 PRD 文档")
        const relativePrdFile = normalizeRequirementPrdFilePath(
          requirementSpaceManifest.prd.file
        ).replace(/^\/+/, "")
        const separator = workspacePath.includes("\\") ? "\\" : "/"
        const requirementFilePath = `${workspaceRoot}${separator}${relativePrdFile.replace(/\//g, separator)}`
        const existingEntry = existingEntries.get(requirementFilePath)
        const designSystem = getSelectedRequirementSystem(requirement.systemId)
        fullPrdEntry = {
          scope: "full-prd",
          requirementId: requirement.id,
          requirementName: requirement.title,
          functionName: `${requirement.title} · 完整 PRD 原型`,
          workspacePath,
          previewThreadId: threadId ?? undefined,
          requirementOverviewFilePath: requirementFilePath,
          requirementFilePath,
          designSystemId: designSystem?.id,
          prompt: buildFullPrdDesignPrompt(relativePrdFile),
          htmlId: requirementSpaceManifest.prd.htmlId || existingEntry?.htmlId || "",
          htmlFile: requirementSpaceManifest.prd.htmlFile || existingEntry?.htmlFile
        }
        if (existingEntry?.scope === "full-prd" && existingEntry.htmlId) {
          openRequirementDesign(fullPrdEntry)
          return
        }
      } else if (functionInfos.length > 0) {
        plannedFunctionEntries = [
          ...(mode === "grouped" ? groupedEntries : []),
          ...functionInfos
            .filter(
              (functionInfo) => !groupedKeys.has(getRequirementPrototypeFunctionKey(functionInfo))
            )
            .map((functionInfo) => {
              const designEntry = buildPrototypeDesignEntry(functionInfo)
              const existing = existingEntries.get(designEntry.requirementFilePath)
              return existing && !designEntry.preserveDesignWorkspace
                ? { ...existing, workspacePath: designEntry.workspacePath, previewThreadId: designEntry.previewThreadId }
                : designEntry
            })
        ].filter(
          (entry, index, entries) =>
            !entry.htmlId ||
            entries.findIndex((candidate) => candidate.htmlId === entry.htmlId) === index
        )
        if (plannedFunctionEntries.every((entry) => entry.htmlId)) {
          openRequirementDesignBatch(plannedFunctionEntries)
          return
        }
      }
      const selectedKeys = new Set(functionInfos.map(getRequirementPrototypeFunctionKey))
      const result = await window.api.requirements.saveDesignState({
        reqId: requirement.id,
        needDesign: "1",
        functions: prototypeFunctions.map((functionInfo) => ({
          fr: functionInfo.fr,
          file: functionInfo.file,
          htmlFile: functionInfo.htmlFile,
          needDesign:
            mode === "full-prd"
              ? functionInfo.needDesign
              : selectedKeys.has(getRequirementPrototypeFunctionKey(functionInfo))
                ? "1"
                : "0"
        }))
      })
      if (!result.success || !result.requirement) {
        throw new Error(result.error || "保存批量原型设计选择失败")
      }
      if (result.manifest) {
        setRequirementSpaceManifest(normalizeRequirementSpaceManifest(result.manifest))
      }
      onRequirementUpdated(fromPersistedRequirement(result.requirement, requirement.system))
      if (mode === "full-prd") {
        if (!fullPrdEntry) throw new Error("完整 PRD 设计入口无效")
        openRequirementDesign(fullPrdEntry)
        return
      }
      if (functionInfos.length > 0) {
        openRequirementDesignBatch(plannedFunctionEntries)
      }
    },
    [
      buildPrototypeDesignEntry,
      onRequirementUpdated,
      prototypeFunctions,
      requirement.id,
      requirement.system,
      requirement.systemId,
      requirement.title,
      requirement.requirementPath,
      requirementSpaceManifest?.prd.file,
      requirementSpaceManifest?.prd.htmlFile,
      requirementSpaceManifest?.prd.htmlId,
      threadId,
      threadWorkspacePath
    ]
  )
  const clearPrototypeDesign = useCallback(async (): Promise<void> => {
    const mappedEntries = listAllRequirementDesignEntries(requirement.id)
    const sessionIds = new Set([
      requirementSpaceManifest?.prd.htmlId ?? "",
      ...mappedEntries.map((entry) => entry.htmlId),
      ...prototypeFunctions.map((functionInfo) => functionInfo.htmlId)
    ])
    sessionIds.delete("")
    await deleteOwnedRequirementDesignSessions(requirement, sessionIds, id => window.api.design.sessions.delete(id))
    const result = await window.api.requirements.clearDesign({ reqId: requirement.id })
    if (!result.success || !result.requirement || !result.manifest) {
      throw new Error(result.error || "重置设计失败")
    }
    setManifestHash(result.manifestHash)
    setRequirementSpaceManifest(normalizeRequirementSpaceManifest(result.manifest))
    onRequirementUpdated(fromPersistedRequirement(result.requirement, requirement.system))
    await removeRequirementDesignAssociations(sessionIds, undefined, requirement.designSource ? requirement.id : undefined)
    setPrototypeRoute(null)
    setPreviewTab("prd")
  }, [
    onRequirementUpdated,
    prototypeFunctions,
    requirement,
    requirementSpaceManifest?.prd.htmlId
  ])
  const clearPrototypeFunction = useCallback(
    async (functionInfo: RequirementPrdManifest["functions"][number]): Promise<void> => {
      const designEntry = buildPrototypeDesignEntry(functionInfo)
      const mappedEntries = listAllRequirementDesignEntries(requirement.id).filter((entry) =>
        getRequirementDesignFilePaths(entry).includes(designEntry.requirementFilePath)
      )
      const sessionIds = new Set([
        functionInfo.htmlId,
        ...mappedEntries.map((entry) => entry.htmlId)
      ])
      sessionIds.delete("")
      await deleteOwnedRequirementDesignSessions(requirement, sessionIds, id => window.api.design.sessions.delete(id))
      const groupedFilePaths = new Set(requirement.designSource ? [] : mappedEntries.flatMap(getRequirementDesignFilePaths))
      const functionsToClear =
        groupedFilePaths.size > 1
          ? prototypeFunctions.filter((candidate) =>
              groupedFilePaths.has(buildPrototypeDesignEntry(candidate).requirementFilePath)
            )
          : [functionInfo]
      const result = await window.api.requirements.clearDesign({
        reqId: requirement.id,
        functions: functionsToClear.map((candidate) => ({ fr: candidate.fr, file: candidate.file }))
      })
      if (!result || !result.success || !result.requirement || !result.manifest) {
        throw new Error(result?.error || "重置功能设计失败")
      }
      setManifestHash(result.manifestHash)
      setRequirementSpaceManifest(normalizeRequirementSpaceManifest(result.manifest))
      onRequirementUpdated(fromPersistedRequirement(result.requirement, requirement.system))
      await removeRequirementDesignAssociations(sessionIds, undefined, requirement.designSource ? requirement.id : undefined)
    },
    [
      buildPrototypeDesignEntry,
      onRequirementUpdated,
      prototypeFunctions,
      requirement
    ]
  )
  const revealRequirementFile = useCallback(
    (filePath: string): void => {
      const workspacePath = threadWorkspacePath ?? requirement.requirementPath
      const normalizedWorkspace = workspacePath.replace(/[\\/]+$/, "")
      const normalizedFile = normalizeRequirementPrdFilePath(filePath).replace(/^\/+/, "")
      const absolutePath = `${normalizedWorkspace}/${normalizedFile}`
      void window.electron.ipcRenderer
        .invoke("show-item-in-folder", absolutePath)
        .then((result) => {
          if (result && typeof result === "object" && "success" in result && !result.success) {
            toast.error("无法在文件夹中显示该文件")
          }
        })
        .catch(() => toast.error("无法在文件夹中显示该文件"))
    },
    [requirement.requirementPath, threadWorkspacePath]
  )
  const openWorkspaceFilePreview = useCallback(
    (filePath: string): void => {
      if (!threadId) return
      emitOpenResourcePreview({
        threadId,
        filePath,
        workspacePathKind: "relative",
        intentId: beginOpenResourcePreviewIntent(threadId)
      })
    },
    [threadId]
  )
  const hasThreadState = threadActions !== null

  useEffect(() => {
    conversationLoadingObservedRef.current = false
    manifestRequestRef.current += 1
    setManifestLoading(false)
    setManifestError(null)
    setManifestHash(undefined)
    setRequirementSpaceManifest(null)
    setManifestThreadId(null)
    setPrototypeRoute(null)
    setPreviewTab("source")
    restoredManifestThreadRef.current = null
    publishRequestQueuedRef.current = false
  }, [requirement.id, threadId])

  useEffect(() => {
    if (!manifestBelongsToCurrentThread || !requirementSpaceManifest) return
    if (restoredManifestThreadRef.current === manifestThreadId) return
    restoredManifestThreadRef.current = manifestThreadId
    const route: PrototypeRoute =
      requirementSpaceManifest.prd.needDesign === "1"
        ? "design"
        : requirementSpaceManifest.prd.needDesign === "0"
          ? "skip"
          : null
    setPrototypeRoute(route)
    const restoredTab: PreviewTab = prdGenerationCompleted ? "prd" : "source"
    setPreviewTab(restoredTab)
  }, [
    manifestBelongsToCurrentThread,
    manifestThreadId,
    prdGenerationCompleted,
    requirementSpaceManifest,
  ])

  useEffect(() => {
    if (!queueAutoDrainSuppressed || !publishRequestQueuedRef.current) return
    publishRequestQueuedRef.current = false
  }, [queueAutoDrainSuppressed])

  const workspacePath = threadWorkspacePath ?? requirement.requirementPath
  const refreshWorkspaceFiles = useCallback(async (invalidate = true): Promise<boolean> => {
    const signal = workspaceScanControllerRef.current?.signal
    if (!threadId || !workspacePath || !signal || signal.aborted) return false
    if (invalidate) markWorkspaceFilesStale(threadId, workspacePath)
    const result = await loadWorkspaceFilesDeduped(threadId, workspacePath, { signal })
    if (signal.aborted || !result.success || !result.workspacePath ||
      normalizeWorkspaceFileKey(result.workspacePath) !== normalizeWorkspaceFileKey(workspacePath)) return false
    setWorkspaceFiles?.(result.files)
    return true
  }, [setWorkspaceFiles, threadId, workspacePath])

  // Refresh both inputs of the active conversation's status, not the first linked thread.
  const handleRefreshStatus = useCallback(async (): Promise<void> => {
    if (!threadId || statusRefreshingRef.current || manifestLoading) return
    statusRefreshingRef.current = true
    setStatusRefreshing(true)
    try {
      const [manifest, workspace] = await Promise.all([
        reloadRequirementManifestRef.current?.(),
        refreshWorkspaceFiles()
      ])
      if (currentThreadIdRef.current !== threadId) return
      if (!manifest || !workspace) throw new Error("刷新需求状态失败")
      toast.success("需求状态已刷新")
    } catch (error) {
      if (currentThreadIdRef.current === threadId) {
        toast.error(error instanceof Error ? error.message : "刷新需求状态失败")
      }
    } finally {
      statusRefreshingRef.current = false
      setStatusRefreshing(false)
    }
  }, [threadId, manifestLoading, refreshWorkspaceFiles])

  const loadSourcePreview = useCallback(async (): Promise<void> => {
    setSourcePreviewLoading(true)
    setSourcePreviewError(null)
    try {
      const result = await window.api.requirements.getSourcePreview(requirement.id)
      if (!result.success) {
        throw new Error(result.error || "读取原始需求预览失败")
      }
      setSourcePreview(result.content ?? "")
    } catch (error) {
      setSourcePreview("")
      setSourcePreviewError(error instanceof Error ? error.message : "读取原始需求预览失败")
    } finally {
      setSourcePreviewLoading(false)
    }
  }, [requirement.id])

  useEffect(() => {
    if (showPrdPanel) void loadSourcePreview()
  }, [loadSourcePreview, showPrdPanel])

  const loadRequirementSpaceManifest =
    useCallback(async (): Promise<RequirementPrdManifest | null> => {
      const requestId = ++manifestRequestRef.current
      const requestThreadId = threadId
      const requestToken = `${Date.now()}-${globalThis.crypto.randomUUID()}`
      const isCurrentRequest = (): boolean =>
        requestId === manifestRequestRef.current && requestThreadId === currentThreadIdRef.current
      setManifestLoading(true)
      setManifestError(null)
      try {
        if (!threadId) throw new Error("该需求尚未关联沟通会话")

        const beginResult = await window.api.requirements.beginManifestSync({
          reqId: requirement.id,
          threadId,
          requestId: requestToken
        })
        if (!beginResult.success) throw new Error(beginResult.error || "开始读取需求空间数据失败")

        const result = await readRequirementWorkspaceTextFile(threadId, "/prd/prd-manifest.json", {
          lanePrefix: "requirement-manifest"
        })
        if (!result.success && !result.notFound) {
          throw new Error(result.error || "读取 prd-manifest.json 失败")
        }

        let rawManifest: unknown = {}
        let manifestCanSync = false
        let nextManifestHash: string | undefined
        if (result.content !== undefined) {
          try {
            rawManifest = JSON.parse(result.content)
            manifestCanSync = true
          } catch {
            throw new Error("prd-manifest.json 格式无效")
          }
        }
        // Do not let a read from a previous session overwrite the active UI state.
        if (!isCurrentRequest()) return null
        if (manifestCanSync) {
          const syncResult = await window.api.requirements.syncManifest({
            reqId: requirement.id,
            threadId: requestThreadId,
            requestId: requestToken,
            manifest: rawManifest
          })
          if (!isCurrentRequest()) return null
          if (!syncResult.success)
            throw new Error(syncResult.error || "同步 prd-manifest.json 失败")
          if (syncResult.requirement) {
            onRequirementUpdated(
              fromPersistedRequirement(syncResult.requirement, requirement.system)
            )
          }
          if (syncResult.manifest) rawManifest = syncResult.manifest
          nextManifestHash = syncResult.manifestHash
        }
        const syncedManifest = normalizeRequirementSpaceManifest(rawManifest)
        setManifestHash(nextManifestHash)
        setRequirementSpaceManifest(syncedManifest)
        setManifestThreadId(requestThreadId)
        if (syncedManifest.prd.prDetailUrl?.trim()) {
          publishRequestQueuedRef.current = false
        }
        return syncedManifest
      } catch (error) {
        if (!isCurrentRequest()) return null
        setManifestHash(undefined)
        setRequirementSpaceManifest(null)
        setManifestThreadId(null)
        setManifestError(error instanceof Error ? error.message : "读取需求空间数据失败")
        return null
      } finally {
        if (isCurrentRequest()) setManifestLoading(false)
      }
    }, [onRequirementUpdated, requirement.id, requirement.system, threadId])

  reloadRequirementManifestRef.current = loadRequirementSpaceManifest

  useEffect(() => {
    if (!threadId) return
    void loadRequirementSpaceManifest()
    return () => { manifestRequestRef.current++ }
  }, [loadRequirementSpaceManifest, threadId])

  const queuePublishToRequirementSpace = useCallback(
    (): void => {
      if (
        !threadActions ||
        requirementSpaceManifest?.prd.prDetailUrl?.trim() ||
        publishRequestQueuedRef.current
      ) {
        return
      }

      publishRequestQueuedRef.current = true
      threadActions.addQueuedMessage({
        id: crypto.randomUUID(),
        text: REQUIREMENT_SPACE_PUBLISH_MESSAGE,
        created_at: new Date(),
        updated_at: new Date()
      })
      threadActions.setQueueAutoDrainSuppressed(false)
      toast.success("已向对话发送发布到需求空间请求")
    },
    [requirementSpaceManifest, threadActions]
  )

  const handlePublishToRequirementSpace = useCallback(async (): Promise<void> => {
    if (!threadActions || requirementSpaceManifest?.prd.prDetailUrl?.trim()) {
      return
    }

    if (
      queuedMessages.some((message) => message.text.startsWith(REQUIREMENT_SPACE_PUBLISH_MESSAGE))
    ) {
      publishRequestQueuedRef.current = true
      threadActions.setQueueAutoDrainSuppressed(false)
      toast.info("发布请求已在对话队列中，正在继续发送")
      return
    }

    if (publishRequestQueuedRef.current) {
      toast.info("发布请求已发送，请在对话中查看进度")
      return
    }

    queuePublishToRequirementSpace()
  }, [queuePublishToRequirementSpace, queuedMessages, requirementSpaceManifest, threadActions])

  useEffect(() => {
    if (!threadId || !workspacePath) return
    const controller = new AbortController()
    workspaceScanControllerRef.current = controller
    void refreshWorkspaceFiles(false).catch(error => {
      if (!controller.signal.aborted) console.warn("[RequirementConversationView] Failed to load workspace files:", error)
    })
    return () => { controller.abort() }
  }, [refreshWorkspaceFiles, threadId, workspacePath])

  useEffect(() => {
    if (!draftPrefill || draftPrefill.threadId !== threadId || !threadActions || historyLoading) return
    if (!draftInput) threadActions.setDraftInput(draftPrefill.prompt)
    onConsumeDraftPrefill?.()
  }, [draftInput, draftPrefill, historyLoading, onConsumeDraftPrefill, threadActions, threadId])

  useEffect(() => {
    if (!threadActions) return
    const legacyDrafts = queuedMessages.filter(
      (message) =>
        message.contextLabel === "requirement-workbench" &&
        message.skillName === REQUIREMENT_WORKBENCH_SKILL_ID &&
        message.skillBlock?.trim() === LEGACY_REQUIREMENT_WORKBENCH_SKILL_INSTRUCTION
    )
    if (legacyDrafts.length === 0) return

    void resolveRequirementWorkbenchSlashSkill()
      .then((skill) => {
        const skillBlock = formatRequirementWorkbenchSlashSkill(skill)
        for (const draft of legacyDrafts) {
          threadActions.updateQueuedMessage(draft.id, {
            skillBlock,
            skillName: skill.name,
            skillDescription: skill.description
          })
        }
      })
      .catch((error) => {
        console.error("[RequirementConversationView] Failed to repair legacy draft:", error)
        toast.error("需求工作台初始化失败，请重试")
      })
  }, [queuedMessages, threadActions])

  useEffect(() => {
    if (
      !autoGeneratePrd ||
      !threadId ||
      autoQueuedPrdGenerationThreadIdsRef.current.has(threadId) ||
      isRequirementGenerated(requirement) ||
      isRequirementPublished(requirement) ||
      !threadActions ||
      messageCount > 0 ||
      queuedMessages.length > 0
    ) {
      return
    }

    autoQueuedPrdGenerationThreadIdsRef.current.add(threadId)
    void resolveRequirementWorkbenchSlashSkill()
      .then((skill) => {
        const now = new Date()
        threadActions.addQueuedMessage({
          id: crypto.randomUUID(),
          text: buildRequirementInitializationMessage(requirement, decideWithoutQuestions),
          contextLabel: "requirement-workbench",
          skillBlock: formatRequirementWorkbenchSlashSkill(skill),
          skillName: skill.name,
          skillDescription: skill.description,
          created_at: now,
          updated_at: now
        })
      })
      .catch((error) => {
        autoQueuedPrdGenerationThreadIdsRef.current.delete(threadId)
        console.error("[RequirementConversationView] Failed to initialize builtin skill:", error)
        toast.error("需求工作台初始化失败，请重试")
      })
  }, [
    autoGeneratePrd,
    decideWithoutQuestions,
    requirement,
    threadId,
    messageCount,
    queuedMessages.length,
    threadActions
  ])

  useEffect(() => {
    if (completionCheckThreadRef.current !== threadId) {
      completionCheckThreadRef.current = threadId
      conversationLoadingObservedRef.current = false
    }
    if (conversationLoading) {
      conversationLoadingObservedRef.current = true
      return
    }
    if (
      !conversationLoadingObservedRef.current ||
      !threadId ||
      !hasThreadState ||
      requirement.workspaceMissing ||
      requirement.coreFilesMissing
    ) {
      return
    }

    let cancelled = false

    const checkPrdCompletion = async (): Promise<void> => {
      const manifest = await reloadRequirementManifestRef.current?.()
      if (cancelled || currentThreadIdRef.current !== threadId) return
      // Only consume the loading -> idle transition after the manifest for the
      // active conversation has been handled. This effect can be cleaned up by
      // ordinary thread-state updates while the manifest read is in flight; if
      // we clear the marker before awaiting, that cancelled read is never
      // retried and the UI can remain stale even though the manifest has
      // already advanced to generated.
      conversationLoadingObservedRef.current = false
      if (manifest && isRequirementPrdGenerationCompleted(manifest)) {
        setPreviewTab("prd")
      }
      // Draft artifacts may exist even when the manifest is missing or invalid.
      if (!manifest?.prd.prDetailUrl?.trim()) publishRequestQueuedRef.current = false
      await refreshWorkspaceFiles()
    }

    void checkPrdCompletion().catch((error) => {
      console.warn("[RequirementConversationView] Failed to check PRD completion:", error)
    })

    return () => {
      cancelled = true
    }
  }, [
    conversationLoading,
    hasThreadState,
    requirement.coreFilesMissing,
    requirement.workspaceMissing,
    refreshWorkspaceFiles,
    threadId
  ])

  const generatePrd = () => void queuePrdGeneration().catch(error => toast.error(error instanceof Error ? error.message : "生成规范 PRD 失败"))
  const handleGeneratePrdClick = () => {
    if (!REQUIREMENT_GROUP_ENABLED || groupReviewRef.current?.canProceed()) generatePrd()
  }
  const handleLocalPrdPublishClick = () => {
    if (!localPrd || !REQUIREMENT_GROUP_ENABLED || groupReviewRef.current?.canProceed()) void handlePublishToRequirementSpace()
  }
  const draftActions: DraftRequirementAction[] = []
  if (!showPrdPanel) {
    if (hasArtifacts) draftActions.push({
      id: "artifacts", label: draftArtifactsOpen ? "隐藏产物" : "查看产物", icon: draftArtifactsOpen ? EyeOff : Eye, expanded: draftArtifactsOpen,
      onSelect: () => {
        if (!draftArtifactsOpen && threadId) closeDraftResourcePanel(threadId)
        setDraftArtifactsOpen(!draftArtifactsOpen)
      }
    })
    if (!conversationLoading && productStatus === "草稿") draftActions.push({
      id: "generate", label: "生成规范 PRD", icon: FileText,
      onSelect: handleGeneratePrdClick
    })
    if (!conversationLoading && prdGenerationCompleted) {
      draftActions.push(requirementSpacePublished ? {
        id: "detail", label: "查看需求详情", icon: Eye, disabled: !requirementSpaceManifest?.prd.prDetailUrl?.trim(),
        onSelect: () => {
          const url = requirementSpaceManifest?.prd.prDetailUrl?.trim()
          if (url) void window.electron.openExternal(url)
        }
      } : { id: "publish", label: "发布到需求空间 3.0", icon: Upload, onSelect: handlePublishToRequirementSpace },
      { id: "develop", label: hasDevelopmentSession ? "继续开发" : "去开发", icon: Code2, onSelect: startRequirementDevelopment },
      { id: "design", label: hasDraftDesignSession ? "继续设计" : "去设计", icon: Palette, onSelect: startDraftRequirementDesign })
    }
  }
  const headerRef = useRef<HTMLDivElement>(null)
  const [compactHeader, setCompactHeader] = useState(false)
  const requiredHeaderWidth = 280 + draftActions.reduce((width, action) => width + action.label.length * 14 + 40, 0)
  useLayoutEffect(() => {
    if (showPrdPanel || !headerRef.current) return
    const header = headerRef.current
    let compact = header.clientWidth < requiredHeaderWidth
    setCompactHeader(compact)
    const observer = new ResizeObserver(() => {
      const next = header.clientWidth < requiredHeaderWidth
      if (next !== compact) {
        compact = next
        setCompactHeader(next)
      }
    })
    observer.observe(header)
    return () => observer.disconnect()
  }, [showPrdPanel, requiredHeaderWidth])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-grid-subtle">
      <div className="min-h-0 min-w-0 flex-1 overflow-x-auto overflow-y-hidden bg-grid-subtle">
        <div
          className="grid h-full min-h-0"
          style={{
            gridTemplateColumns: `minmax(380px, 1fr)${functionWorkspaceOpen || !showRightPanel ? "" : showPrdPanel ? " minmax(560px, 1.3fr)" : " 320px"}`,
            minWidth: (functionWorkspaceOpen ? 660 : !showRightPanel ? 380 : showPrdPanel ? 1000 : 700)
          }}
        >
          <main
            className={cn(
              "min-h-0 min-w-0 flex-col border-x border-border/60 bg-grid-subtle",
              functionWorkspaceOpen ? "hidden" : "flex"
            )}
          >
            <div ref={headerRef} className="flex h-[37px] shrink-0 items-center justify-between gap-3 border-b border-border/80 bg-background-elevated px-4">
              <div className={cn("flex min-w-0 items-center gap-2.5 text-sm font-semibold text-foreground", !showPrdPanel && "flex-1")}>
                <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                  <Bot className="size-3.5" />
                </span>
                {requirement.origin !== "space" && (<>
                  <Button type="button" variant="link" size="sm" disabled={requirement.readOnly}
                    className={cn("h-6 shrink-0 px-0 text-xs font-medium", assignedSystem ? "max-w-[140px]" : "max-w-[180px] text-destructive hover:text-destructive")}
                    title={assignedSystem ?? "暂未绑定系统，点我去绑定"} aria-label={assignedSystem ? `更换系统：${assignedSystem}` : "暂未绑定系统，点我去绑定"}
                    onClick={() => onChangeRequirementSystem(requirement)}>
                    <span className="truncate">{assignedSystem ?? "暂未绑定系统，点我去绑定"}</span>
                  </Button>
                  <span className="shrink-0 text-muted-foreground" aria-hidden>/</span>
                </>)}
                {titleEdit?.threadId === threadId && threadId ? <>
                  <Input autoFocus aria-label="需求名称" value={titleEdit.value} disabled={titleSaving}
                    className="h-7 min-w-0 flex-1 text-sm" onChange={event => setTitleEdit({ threadId, value: event.target.value })}
                    onKeyDown={event => {
                      if (event.nativeEvent.isComposing) return
                      if (event.key === "Enter") { event.preventDefault(); void saveHeaderTitle() }
                      if (event.key === "Escape" && !titleSaving) setTitleEdit(null)
                    }} />
                  <Button type="button" size="icon-sm" variant="ghost" className="size-6" aria-label="保存需求名称" disabled={titleSaving || !titleEdit.value.trim()} onClick={() => void saveHeaderTitle()}><Check className="size-3.5" /></Button>
                  <Button type="button" size="icon-sm" variant="ghost" className="size-6" aria-label="取消编辑" disabled={titleSaving} onClick={() => setTitleEdit(null)}><X className="size-3.5" /></Button>
                </> : <>
                  <span className="truncate">{showPrdPanel ? requirement.title : threadHeaderTitle}</span>
                  {threadId && <IconPopoverButton icon={<Pencil className="size-3.5" />} aria-label="编辑需求名称" popoverContent="编辑需求名称"
                    className="size-6 shrink-0 rounded-sm p-0" disabled={titleSaving} onClick={() => setTitleEdit({ threadId, value: showPrdPanel ? requirement.title : threadHeaderTitle })} />}
                </>}
              </div>
              {showPrdPanel && rightPanelCollapsed && <Button type="button" size="icon-sm" variant="ghost" title="展开右侧面板" aria-label="展开右侧面板" onClick={() => setRightPanelCollapsed(false)}>
                <PanelRightOpen className="size-3.5" />
              </Button>}
              {!showPrdPanel && <div className="ml-auto flex shrink-0 items-center gap-4">
                {!compactHeader && draftActions.map(({ id, label, icon: Icon, onSelect, disabled, expanded }) =>
                  <Button key={id} type="button" size="sm" variant={id === "artifacts" ? "outline" : "link"}
                    className={id === "artifacts" ? "h-7 gap-1 px-2 text-muted-foreground hover:text-foreground" : "h-7 gap-1 px-0"}
                    aria-expanded={expanded} disabled={disabled} onClick={onSelect}><Icon className="size-3.5" />{label}</Button>
                )}
                <RequirementGroupReview ref={groupReviewRef} requirement={requirement} publish={false}
                  disabled={conversationLoading || productStatus !== "草稿"} onContinue={generatePrd}
                  renderAction={groupAction => <DraftRequirementMoreActions requirement={requirement} manifest={requirementSpaceManifest}
                    groupAction={groupAction} refreshing={statusRefreshing || manifestLoading} canRefresh={Boolean(threadId)}
                    actions={compactHeader ? draftActions : undefined}
                    onRefresh={handleRefreshStatus} onResetDevelopment={resetRequirementDevelopment} onResetDesign={clearPrototypeDesign} />} />
              </div>}
              {localPrd && <RequirementGroupReview ref={groupReviewRef} requirement={requirement} publish
                disabled={!prdGenerationCompleted || requirementSpacePublished} onContinue={handlePublishToRequirementSpace} />}
            </div>
            {threadId ? (
              <div className="relative flex min-h-0 flex-1 flex-col">
                {messageCount === 0 && !historyLoading && !conversationLoading && <NewRequirementChatWelcome userName={userName} />}
                <ChatContainer key={threadId} threadId={threadId}
                  surface={isUnrestrictedDraftChat ? "default" : "requirement-session"}
                />
              </div>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                <span>该需求尚未关联沟通会话</span>
                <Button type="button" variant="outline" size="sm" onClick={onBack}>
                  返回需求历史
                </Button>
              </div>
            )}
          </main>

          {showDraftArtifacts && <aside className="flex min-h-0 min-w-0 flex-col border-l border-border/60 bg-white dark:bg-background">
            <div className="flex h-[37px] shrink-0 items-center justify-between border-b border-border/80 bg-white px-3 dark:bg-background">
              <div className="flex min-w-0 items-center gap-1">
                <span className="text-sm font-medium">产物文件</span>
                <Button type="button" size="icon" variant="ghost" className="size-7" title="打开当前文件夹" aria-label="打开当前文件夹"
                  disabled={!workspacePath} onClick={() => {
                    if (!workspacePath) return
                    void window.electron.ipcRenderer.invoke("open-folder", workspacePath)
                      .then((value: unknown) => {
                        const result = value as { success?: boolean; error?: string }
                        if (!result?.success) toast.error(result?.error || "打开当前文件夹失败")
                      })
                      .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "打开当前文件夹失败"))
                  }}><FolderOpen className="size-4" /></Button>
              </div>
              <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="关闭产物面板" onClick={closeDraftArtifacts}><X className="size-4" /></Button>
            </div>
            <div className="min-h-0 flex-1"><FilesContent threadId={threadId} visible onFileSelect={openWorkspaceFilePreview} defaultExpandAll /></div>
          </aside>}

          {showPrdPanel && <RequirementDetailsPanel
            requirement={requirement}
            manifest={requirementSpaceManifest}
            prototypeStatuses={prototypeStatuses}
            previewTab={previewTab}
            collapsed={rightPanelCollapsed}
            threadId={threadId}
            workspacePath={threadWorkspacePath ?? requirement.requirementPath}
            sourcePreview={sourcePreview}
            sourcePreviewLoading={sourcePreviewLoading}
            sourcePreviewError={sourcePreviewError}
            sourceDocumentFiles={sourceDocumentFiles}
            designStatus={designStatus}
            designRefreshing={designRefreshing}
            manifestHash={manifestHash}
            onLoadDesignStatus={loadDesignSourceStatus}
            onRefreshDesignSource={refreshDesignSource}
            onBindDesignPage={bindDesignPage}
            onOpenDesignSource={(page: RequirementDesignPageRecord) => openRequirementDesign(
              preserveRequirementDesignWorkspace({
                requirementId: requirement.id, requirementName: requirement.title,
                workspacePath: requirement.requirementPath, previewThreadId: threadId ?? undefined,
                scope: "full-prd",
                requirementFilePath: resolveRequirementPrdFilePath(requirement.requirementPath,
                  requirementSpaceManifest?.prd.file || "prd.md"),
                prompt: "", htmlId: page.sessionId, sourcePageOnly: true
              }, page)
            )}
            manifestLoading={manifestLoading}
            manifestError={manifestError}
            statusRefreshing={statusRefreshing}
            conversationLoading={conversationLoading}
            prdGenerationCompleted={prdGenerationCompleted}
            prototypeCompleted={prototypeCompleted}
            fullPrdDesignEntry={fullPrdDesignEntry}
            requirementSpacePublished={requirementSpacePublished}
            allPrototypeFunctionsCompleted={allPrototypeFunctionsCompleted}
            completedPrototypeCount={completedPrototypeCount}
            generatedPrototypeCount={generatedPrototypeCount}
            skippedPrototypeCount={skippedPrototypeCount}
            prdPreviewReloadToken={prdPreviewReloadToken}
            onPreviewTabChange={setPreviewTab}
            onFunctionWorkspaceChange={handleFunctionWorkspaceChange}
            onRefreshStatus={handleRefreshStatus}
            onCollapse={() => setRightPanelCollapsed(true)}
            onReloadSource={loadSourcePreview}
            onReloadManifest={loadRequirementSpaceManifest}
            onOpenWorkspaceFilePreview={openWorkspaceFilePreview}
            onRevealRequirementFile={revealRequirementFile}
            onRequestPrototypeDesign={requestPrototypeDesign}
            onStartBatchPrototypeDesign={startBatchPrototypeDesign}
            onClearPrototypeDesign={clearPrototypeDesign}
            onClearPrototypeFunction={clearPrototypeFunction}
            onUpdatePrototypeFunctionDesign={updatePrototypeFunctionDesign}
            onPublishToRequirementSpace={handleLocalPrdPublishClick}
            onStartDevelopment={startRequirementDevelopment}
            onContinueDevelopment={continueRequirementDevelopment}
            onResetDevelopment={resetRequirementDevelopment}
          />}
        </div>
      </div>
    </div>
  )
}

export function RequirementConversationView({
  requirement,
  userName,
  selectedThreadId,
  onSelectRequirement,
  onRequirementUpdated,
  onChangeRequirementSystem,
  onBack,
  draftPrefill,
  onConsumeDraftPrefill,
  autoGeneratePrd = false,
  decideWithoutQuestions = false,
}: {
  requirement: RequirementRecord
  userName?: string
  selectedThreadId: string | null
  onSelectRequirement: (requirement: RequirementRecord, threadId?: string, intent?: RequirementConversationIntent) => Promise<void>
  onRequirementUpdated: (requirement: RequirementRecord) => void
  onChangeRequirementSystem: (requirement: RequirementRecord) => void
  onBack: () => void
  draftPrefill?: DraftPrefill | null
  onConsumeDraftPrefill?: () => void
  autoGeneratePrd?: boolean
  decideWithoutQuestions?: boolean
}): React.JSX.Element {
  // The session is intentionally keyed by thread so its thread-specific workspace state resets.

  return (
    <RequirementConversationSession
      key={`${requirement.id}:${selectedThreadId ?? requirement.threadIds[0] ?? ""}`}
      requirement={requirement}
      userName={userName}
      selectedThreadId={selectedThreadId}
      onSelectRequirement={onSelectRequirement}
      onRequirementUpdated={onRequirementUpdated}
      onChangeRequirementSystem={onChangeRequirementSystem}
      onBack={onBack}
      draftPrefill={draftPrefill}
      onConsumeDraftPrefill={onConsumeDraftPrefill}
      autoGeneratePrd={autoGeneratePrd}
      decideWithoutQuestions={decideWithoutQuestions}
    />
  )
}
