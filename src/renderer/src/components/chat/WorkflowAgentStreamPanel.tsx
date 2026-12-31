import type { AgentToolBatch } from "../../../../shared/tool-phase"
import { SubagentSessionExportButton } from "./SubagentSessionExportButton"
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { ArrowLeft, Sparkles } from "lucide-react"
import { toast } from "sonner"
import { MessageBubble } from "./MessageBubble"
import { WorkflowOverviewCacheProvider, WorkflowPhasePanel } from "./WorkflowRunPanel"
import { closeWorkflowTabsFromUI, updateWorkflowTabsFromUI, WorkflowInspectorTabs } from "./WorkflowInspectorTabs"
import { WorkflowInspectorNewTab } from "./WorkflowInspectorActions"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import { useThreadContext, useThreadStateSelector, useThreadStreamLoading, type ThreadState } from "@/lib/thread-context"
import { useAppStore, workflowInspectorTabId, type WorkflowAgentFocusView, type WorkflowInspectorFileFocus } from "@/lib/store"
import { ElectronIPCTransport } from "@/lib/electron-transport"
import { buildMessageBubbleTimingMeta } from "@/lib/message-bubble-timing"
import {
  messageRendersNothing,
  messageVisibleReasoningLength
} from "@/lib/message-display-visibility"
import {
  buildStreamPanelMessageWindow,
  extendWindowForToolResults,
  shiftStreamPanelMessageWindowEnd
} from "@/lib/stream-panel-message-window"
import { createWorkflowAgentMessageProjector } from "@/lib/workflow-agent-message-projection"
import { workflowResultIsString } from "@/lib/workflow-run-view"
import { useAgentStreamPresentation } from "./useAgentStreamPresentation"
import { isCompactToolDisplayEnabled, useCompactToolDisplay } from "@/lib/compact-tool-preference"
import { openBtw, useBtwChat, useDesktopBtwViewport } from "@/lib/btw-chat"
import { prepareBtwComposerFocus } from "@/lib/btw-composer-focus"
import { copyFilePreviewContent } from "@/lib/copy-file-preview-content"
import { renderCompactPreviewFileIcon } from "../panels/TurnPreviewTabOverview"
import { getFileType } from "@/lib/file-types"
import { createCompletedResourceProjector, type ResourceMessage } from "@/lib/latest-completed-resource"
import { createOpenResourcePreviewDetail } from "@/lib/resource-preview-events"
import { compactWorkspaceRequestPath } from "@/lib/resource-preview-paths"
import { hasOpenModalDialog } from "@/lib/modal-dialog"
import type { Message } from "@/types"
import { cn } from "@/lib/utils"
import { isSameGitWorkspacePath } from "../../../../shared/workspace-path"

const TurnFilePreview = lazy(() => import("../panels/TurnFilePreview").then(module => ({ default: module.TurnFilePreview })))
const WorkspaceFiles = lazy(() => import("../panels/RightPanel").then(({ FilesContent }) => ({ default: FilesContent })))
const BtwPane = lazy(() => import("../panels/BtwPane").then(({ BtwPane }) => ({ default: BtwPane })))

function isInspectorEscape(event: KeyboardEvent<HTMLDivElement>): event is KeyboardEvent<HTMLDivElement> & { target: HTMLElement } {
  const { target } = event
  return event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing &&
    target instanceof HTMLElement && event.currentTarget.contains(target) &&
    !target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') &&
    !hasOpenModalDialog()
}

/**
 * Tool-stream of one dynamic-workflow subagent (display-only), loaded on demand for the
 * focused agent. Its transcript stays mounted while reading a file it opened and is
 * released on agent, thread, or view changes. A running agent streams live (per-agent interest → `agent:workflow-agent-stream`
 * → `workflowAgentFocusSnapshot`); a FINISHED agent's complete flow is read lazily from
 * its persisted sidecar via `workflows.getAgentToolStream`. Renders identically to the
 * coordinator/solo tool streams (MessageBubble + rainbow-spinner). A cached/instant agent
 * (no captured flow) shows a neutral note.
 */

// Short retries when a finished agent's sidecar read returns null, to cover the window
// before its fire-and-forget write has flushed (see the fallback effect below).
const WORKFLOW_AGENT_TOOLSTREAM_RETRY_MS = 300
const WORKFLOW_AGENT_TOOLSTREAM_MAX_RETRIES = 5
const selectWorkflowRun = (state: ThreadState) => state.workflowRun
const selectWorkspacePath = (state: ThreadState) => state.workspacePath
const selectCurrentModel = (state: ThreadState) => state.currentModel
function messageContentLength(content: Message["content"] | undefined): number {
  if (typeof content === "string") return content.length
  if (!Array.isArray(content)) return 0
  return content.reduce((total, block) => {
    if (typeof block.text === "string") return total + block.text.length
    if (typeof block.content === "string") return total + block.content.length
    return total
  }, 0)
}

function statusBadge(status: string | undefined): { label: string; className: string } {
  switch (status) {
    case "running":
      return {
        label: "运行中",
        className: "border-blue-300/60 bg-blue-500/10 text-blue-700 dark:text-blue-300"
      }
    case "completed":
      return {
        label: "已完成",
        className: "border-emerald-300/60 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      }
    case "error":
      return {
        label: "失败",
        className: "border-red-300/60 bg-red-500/10 text-red-700 dark:text-red-300"
      }
    case "cached":
      return {
        label: "缓存",
        className: "border-violet-300/60 bg-violet-500/10 text-violet-700 dark:text-violet-300"
      }
    default:
      return {
        label: "历史快照",
        className: "border-border bg-background-interactive/70 text-muted-foreground"
      }
  }
}

export function WorkflowAgentStreamPanel(): React.JSX.Element | null {
  const focus = useAppStore((state) => state.workflowAgentFocusView)
  const compact = useCompactToolDisplay()
  useLayoutEffect(() => {
    if (!compact || !focus) return
    // Tab order can change without changing which workflow the user last viewed.
    const tabs = useAppStore.getState().workflowInspectorTabs
    if (tabs?.threadId !== focus.threadId) return
    const focusedId = focus.kind === undefined || focus.kind === "phase" ? workflowInspectorTabId(focus) : undefined
    const openIds = new Set(tabs.open.map(({ id }) => id))
    const ids = tabs.recentContent.ids.filter(id => id !== focusedId && openIds.has(id))
    if (focusedId !== undefined) ids.push(focusedId)
    tabs.recentContent.ids = ids
  }, [compact, focus])
  useEffect(() => {
    if (!focus) return
    const state = useAppStore.getState()
    if (state.workflowAgentFocusView !== focus) return
    const tabs = state.workflowInspectorTabs
    if (compact && focus.kind === undefined && !tabs?.open.some((tab) => tab.focus === focus)) {
      state.openWorkflowAgentFocusView(focus)
    } else if (!compact && focus.kind !== undefined) {
      const openTabs = new Map(tabs?.threadId === focus.threadId ? tabs.open.map(tab => [tab.id, tab.focus]) : undefined)
      const source = focus.kind === "file" ? openTabs.get(workflowInspectorTabId(focus.agent)) : undefined
      const lastVisitedId = tabs?.threadId === focus.threadId
        ? tabs.recentContent.ids.findLast(id => openTabs.has(id)) : undefined
      const lastContent = focus.kind === "phase" ? focus :
        source ?? (lastVisitedId === undefined ? undefined : openTabs.get(lastVisitedId))
      if (lastContent && lastContent.kind === undefined) {
        state.openWorkflowAgentFocusView(lastContent)
      } else {
        state.closeWorkflowAgentFocusView()
        if (lastContent?.kind === "phase") {
          lastContent.openDetails?.()
        }
      }
    } else if (!compact && focus.kind === undefined && tabs) {
      useAppStore.setState({ workflowInspectorTabs: null })
    }
  }, [compact, focus])
  if (compact && focus) return <WorkflowInspector key={focus.threadId} focus={focus} />
  if (focus?.kind !== undefined) return null
  return <WorkflowAgentToolStreamPanel workflowAgentFocusView={focus} />
}

function WorkflowInspector({ focus }: {
  focus: NonNullable<ReturnType<typeof useAppStore.getState>["workflowAgentFocusView"]>
}): React.JSX.Element {
  const [fullView, setFullView] = useState(false)
  const inspector = useRef<HTMLDivElement>(null)
  const activeId = workflowInspectorTabId(focus)
  const workspacePath = useThreadStateSelector(focus.threadId, selectWorkspacePath)
  const currentModel = useThreadStateSelector(focus.threadId, selectCurrentModel)
  const desktopBtw = useDesktopBtwViewport()
  const canShowAuxiliary = useAppStore(state => state.mainView === "thread" &&
    state.currentThreadId === focus.threadId && !state.showCustomizeView)
  const sideId = useBtwChat(state => state.selected[focus.threadId])
  const hasSideChat = useBtwChat(state => state.tabs.some(tab => tab.parentId === focus.threadId))
  const auxiliaryAvailable = desktopBtw && canShowAuxiliary && Boolean(workspacePath)
  const [auxiliaryFocus, setAuxiliaryFocus] = useState<typeof focus | null>(null)
  const [openingAuxiliary, setOpeningAuxiliary] = useState(false)
  const previousContent = useRef(activeId)
  const launcher = focus.kind === "new-tab" && !focus.resource
  useLayoutEffect(() => {
    if (!launcher) previousContent.current = activeId
  }, [launcher, activeId])
  if (auxiliaryFocus && (auxiliaryFocus !== focus || !auxiliaryAvailable || !sideId)) setAuxiliaryFocus(null)
  const file = focus.kind === "file" && workspacePath === focus.workspacePath ? focus : undefined
  const review = focus.kind === "turn-review" ? focus : undefined
  const launcherFiles = focus.kind === "new-tab" && focus.resource === "files"
  const originId = file && workflowInspectorTabId(file.agent)
  const originOpen = useAppStore((state) => Boolean(originId &&
    state.workflowInspectorTabs?.open.some((tab) => tab.id === originId)))
  const [lastAgent, setLastAgent] = useState<WorkflowAgentFocusView | null>(null)
  // Keep only the transcript the user just left for one of its files. Keeping
  // its DOM preserves the scroll viewport, paging and expanded tool groups.
  const agent = focus.kind === undefined ? focus :
    originOpen && lastAgent && workflowInspectorTabId(lastAgent) === originId ? lastAgent : null
  if (agent !== lastAgent) setLastAgent(agent)
  useLayoutEffect(() => {
    useAppStore.getState().discardWorkflowInspectorFiles(workspacePath)
  }, [workspacePath])

  function returnToConversation(findReturnTarget: () => HTMLButtonElement | undefined): void {
    const close = (): void => {
      const state = useAppStore.getState()
      const tabs = state.workflowInspectorTabs
      if (tabs?.threadId === focus.threadId && (tabs.open.length > 1 || tabs.closed.length > 0)) {
        state.collapseWorkflowInspector(workspacePath)
      } else {
        state.closeWorkflowAgentFocusView()
      }
    }
    if (fullView) {
      updateWorkflowTabsFromUI(close, { findReturnTarget })
    } else {
      close()
      const button = findReturnTarget()
      if (button?.isConnected) button.focus({ preventScroll: true })
    }
  }

  function escapePreview(target?: HTMLElement): void {
    if (fullView) {
      setFullView(false)
      return
    }
    if (file) {
      target?.closest<HTMLElement>('[data-workflow-inspector-tabs] [role="tablist"]')?.focus({ preventScroll: true })
      returnToWorkflowFileAgent(file)
    } else if (review) {
      closeWorkflowTabsFromUI([activeId], workspacePath,
        inspector.current?.querySelector<HTMLElement>('[data-workflow-inspector-tabs] [role="tablist"]') ?? null, true)
    } else if (launcherFiles) {
      inspector.current?.querySelector<HTMLElement>('[data-workflow-inspector-tabs] [role="tab"][aria-selected="true"]')
        ?.focus({ preventScroll: true })
      useAppStore.getState().setWorkflowInspectorResource(focus.threadId)
    }
  }

  function openAuxiliary(): void {
    if (!auxiliaryAvailable || openingAuxiliary) return
    const parentId = focus.threadId
    const completeFocus = prepareBtwComposerFocus(parentId, true)
    setOpeningAuxiliary(true)
    void openBtw(parentId, currentModel ?? "", undefined, {
      canActivate: isCompactToolDisplayEnabled,
      onActivate: () => {
        const app = useAppStore.getState()
        if (launcher && previousContent.current !== activeId) {
          app.selectWorkflowInspectorTab(previousContent.current)
          if (useAppStore.getState().workflowAgentFocusView !== focus) app.closeWorkflowInspectorTab(activeId, workspacePath)
        }
        setAuxiliaryFocus(useAppStore.getState().workflowAgentFocusView)
      }
    }).then(completeFocus).catch(error => {
      completeFocus(undefined)
      toast.error(error instanceof Error ? error.message : "无法创建辅助对话。")
    }).finally(() => setOpeningAuxiliary(false))
  }

  function returnToWorkflow(): void {
    setAuxiliaryFocus(null)
    requestAnimationFrame(() => inspector.current?.querySelector<HTMLElement>(
      '[data-workflow-inspector-tabs] [role="tab"][aria-selected="true"]'
    )?.focus({ preventScroll: true }))
  }

  function showExistingAuxiliary(): void {
    const completeFocus = prepareBtwComposerFocus(focus.threadId, true)
    setAuxiliaryFocus(focus)
    completeFocus(sideId)
  }

  if (auxiliaryAvailable && sideId && auxiliaryFocus === focus) {
    return <Suspense fallback={<span role="status" className="p-3 text-sm">正在打开辅助对话…</span>}>
      <BtwPane parentId={focus.threadId} full={false} restoreThreadPreview onReturnToWorkflow={returnToWorkflow} />
    </Suspense>
  }

  let detail: React.ReactNode = null
  if (focus.kind === "phase") {
    detail = <WorkflowPhasePanel focus={focus} onReturnToConversation={returnToConversation} />
  } else if (focus.kind === "new-tab" && !launcherFiles) {
    detail = <WorkflowInspectorNewTab tabId={focus.tabId} threadId={focus.threadId} browserThreadId={focus.browserThreadId} workspacePath={workspacePath}
      resource={focus.resource} url={focus.url} fullscreen={fullView} onFullscreenChange={setFullView}
      onOpenAuxiliary={auxiliaryAvailable ? openAuxiliary : undefined} openingAuxiliary={openingAuxiliary} />
  } else if (file) {
    detail = <WorkflowFilePreview
      threadId={file.threadId}
      workspacePath={file.workspacePath}
      file={file}
      navigation={file.navigation}
      onOpenFile={path => useAppStore.getState().openWorkflowInspectorFile(file.agent, file.workspacePath, path, file)}
      onEscape={() => escapePreview()}
      onReturnToAgent={() => returnToWorkflowFileAgent(file)}
    />
  } else if (review) {
    detail = (
      <Suspense fallback={<span role="status" className="p-3 text-sm text-muted-foreground">正在打开差异…</span>}>
        <TurnFilePreview compact
          key={workspacePath}
          owner={review.previewOwner}
          request={review.request}
          workspacePath={workspacePath}
          onClose={() => escapePreview()}
          onOpenSideFile={(next) => {
            const state = useAppStore.getState()
            const request = createOpenResourcePreviewDetail(next)
            if (request.turnFile) state.openWorkflowInspectorReview(request)
            else state.openWorkflowInspectorSource(request, workspacePath)
          }}
          renderNavigation={(activePath, onSelect, tree) => (
            <Suspense fallback={<span role="status" className="p-3 text-sm text-muted-foreground">正在打开文件目录…</span>}>
              <WorkspaceFiles threadId={review.threadId} visible preview={{ activePath, onSelect, tree, renderFileIcon: renderCompactPreviewFileIcon }} />
            </Suspense>
          )}
        />
      </Suspense>
    )
  } else if (focus.kind === "new-tab" && launcherFiles) {
    detail = <WorkflowFilePreview
      key={workspacePath}
      threadId={focus.threadId}
      workspacePath={workspacePath}
      navigation={focus.navigation?.workspacePath === workspacePath ? focus.navigation : undefined}
      file={focus.file?.workspacePath === workspacePath ? focus.file : undefined}
      onOpenFile={path => useAppStore.getState().setWorkflowInspectorResource(focus.threadId, "files", path, workspacePath)}
      onEscape={() => escapePreview()}
    />
  }

  return (
    <div ref={inspector} className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
      data-workflow-inspector-fullview={fullView || undefined}
      onKeyDownCapture={fullView && (focus.kind === "phase" || focus.kind === undefined) ? (event) => {
        // The phase and agent panels use Escape to navigate back. Leave full view first.
        if (!isInspectorEscape(event)) return
        event.preventDefault()
        event.stopPropagation()
        setFullView(false)
      } : undefined}
      onKeyDown={(event) => {
        if ((!fullView && !file && !launcherFiles && !review) || !isInspectorEscape(event)) return
        event.preventDefault()
        event.stopPropagation()
        escapePreview(event.target)
      }}>
      <WorkflowInspectorTabs activeId={activeId} workspacePath={workspacePath} fullView={fullView}
        onShowAuxiliary={auxiliaryAvailable && hasSideChat ? showExistingAuxiliary : undefined}
        onToggleFullView={() => setFullView(value => !value)} />
      <WorkflowOverviewCacheProvider threadId={focus.threadId}>
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {agent && (
            <div key={workflowInspectorTabId(agent)} inert={Boolean(file)} className={cn("h-full", file && "invisible")}>
              <WorkflowAgentToolStreamPanel workflowAgentFocusView={agent} workspacePath={workspacePath}
                suspended={Boolean(file)} onReturnToConversation={returnToConversation} />
            </div>
          )}
          {focus.kind !== undefined && (
            <div key={file?.slotId ?? activeId} className="absolute inset-0 overflow-hidden">
              {detail}
            </div>
          )}
        </div>
      </WorkflowOverviewCacheProvider>
    </div>
  )
}

function returnToWorkflowFileAgent(focus: WorkflowInspectorFileFocus): void {
  const state = useAppStore.getState()
  const id = workflowInspectorTabId(focus.agent)
  if (state.workflowInspectorTabs?.open.some((tab) => tab.id === id)) state.selectWorkflowInspectorTab(id)
  else state.openWorkflowAgentFocusView(focus.agent)
}

function WorkflowFilePreview({ threadId, workspacePath, file, navigation, onOpenFile, onEscape, onReturnToAgent }: {
  threadId: string
  workspacePath: string | null
  navigation?: WorkflowInspectorFileFocus["navigation"]
  file?: Pick<WorkflowInspectorFileFocus, "path" | "reading" | "sourceRequest">
  onOpenFile: (path: string) => void
  onEscape: () => void
  onReturnToAgent?: () => void
}): React.JSX.Element {
  const path = file?.path ?? ""
  const name = path.split("/").at(-1) || "文件预览"
  const [reloadToken, setReloadToken] = useState(0)
  const { getStreamData, getThreadState } = useThreadContext()
  const isLoading = useThreadStreamLoading(threadId)
  const completedRun = useRef<{ threadId: string; loading: boolean; resourceKey: string | undefined } | null>(null)
  const platform = window.electron.process.platform
  const [projectCompletedResources] = useState(() => createCompletedResourceProjector(platform))
  useEffect(() => {
    if (!path || !workspacePath) {
      completedRun.current = null
      return
    }
    const previous = completedRun.current?.threadId === threadId ? completedRun.current : null
    if (previous && (isLoading || !previous.loading)) {
      previous.loading = isLoading
      return
    }
    // Record the initial result and only inspect subsequent run completions.
    const { latestResourceEvent, latestCompletedLlmBatch } = projectCompletedResources(
      getThreadState(threadId).messages ?? [], (getStreamData(threadId).messages as ResourceMessage[] | undefined) ?? []
    )
    completedRun.current = { threadId, loading: isLoading, resourceKey: latestResourceEvent?.key }
    if (!previous || !latestResourceEvent || latestResourceEvent.key === previous.resourceKey) return

    const changedFiles = latestCompletedLlmBatch?.files ?? [latestResourceEvent.path]
    if (changedFiles.some(changedPath => isSameGitWorkspacePath(changedPath, path) ||
        isSameGitWorkspacePath(compactWorkspaceRequestPath(changedPath, workspacePath, platform)?.fullPath, path))) {
      setReloadToken(value => value + 1)
    }
  }, [getStreamData, getThreadState, isLoading, path, platform, projectCompletedResources, threadId, workspacePath])

  // Changing the file in place preserves the tree and gives the viewer a new request.
  const sourceRequest = file?.sourceRequest
  const [selection, setSelection] = useState({ path, sourceRequest, intentId: 0 })
  if (selection.path !== path || selection.sourceRequest !== sourceRequest) {
    setSelection({ path, sourceRequest, intentId: selection.intentId + 1 })
  }
  const region = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const focused = document.activeElement
    if (!region.current?.contains(focused) && !focused?.closest("[data-workflow-inspector-tabs]")) {
      region.current?.focus({ preventScroll: true })
    }
  }, [])

  const reload = () => setReloadToken(value => value + 1)
  const { type } = getFileType(name)
  async function copyContent() {
    try {
      await copyFilePreviewContent(threadId, { threadId, filePath: path, workspacePathKind: "absolute" })
      toast.success("文件内容已复制")
    } catch (error) {
      console.error("[WorkflowFilePreview] Failed to copy file content:", error)
      toast.error("复制失败，请重试")
    }
  }
  const fileMenuActions = [
    { label: "复制文件内容", disabled: type !== "code" && type !== "text", onSelect: () => void copyContent() },
    { label: "刷新预览", onSelect: reload }
  ]
  if (onReturnToAgent) fileMenuActions.push({ label: "返回子代理工具流", onSelect: onReturnToAgent })

  return (
    <div ref={region} role="region" aria-label={name} tabIndex={-1}
      className="flex h-full min-h-0 flex-col bg-background outline-none">
      <Suspense fallback={<span role="status" className="p-3 text-sm text-muted-foreground">正在打开文件…</span>}>
        <TurnFilePreview compact
          request={{ threadId, filePath: path, workspacePathKind: "absolute", ...sourceRequest, intentId: selection.intentId }}
          workspacePath={workspacePath}
          sideFileReading={file?.reading}
          sideFileNavigation={navigation}
          reloadToken={reloadToken}
          onReload={reload}
          onClose={onEscape}
          onOpenSideFile={({ filePath }) => onOpenFile(filePath)}
          renderNavigation={(activePath, onSelect, tree) => (
            <Suspense fallback={<span role="status" className="p-3 text-sm text-muted-foreground">正在打开文件目录…</span>}>
              <WorkspaceFiles threadId={threadId} visible preview={{ activePath, onSelect, tree, renderFileIcon: renderCompactPreviewFileIcon }} />
            </Suspense>
          )}
          fileMenuActions={fileMenuActions}
        />
      </Suspense>
    </div>
  )
}

function WorkflowAgentToolStreamPanel({
  workflowAgentFocusView,
  workspacePath,
  suspended = false,
  onReturnToConversation
}: {
  workflowAgentFocusView: WorkflowAgentFocusView | null
  workspacePath?: string | null
  suspended?: boolean
  onReturnToConversation?: (findReturnTarget: () => HTMLButtonElement | undefined) => void
}): React.JSX.Element {
  // The CURRENTLY-focused agent's raw snapshot (a single agent), loaded on demand by the
  // effects below — live frames while it runs, or its persisted sidecar when finished —
  // and released on switch/close. THREE states: `undefined` = loading / not yet loaded,
  // `null` = loaded but empty (no flow), an array = the flow. Converted lazily further down.
  const incomingSnapshot = useAppStore((state) => suspended ? undefined : state.workflowAgentFocusSnapshot)
  const closeWorkflowAgentFocusView = useAppStore((state) => state.closeWorkflowAgentFocusView)
  const backToWorkflowInspectorPhase = useAppStore((state) => state.backToWorkflowInspectorPhase)
  const transport = useMemo(() => new ElectronIPCTransport(), [])
  const liveRun = useThreadStateSelector(suspended ? null : workflowAgentFocusView?.threadId ?? null, selectWorkflowRun)
  const compact = useCompactToolDisplay()
  const scrollRef = useRef<HTMLDivElement>(null)
  const isAtBottomRef = useRef(true)
  const pendingWindowAnchorRef = useRef<{ messageId: string; viewportTop: number } | null>(null)
  const cancelInitialScroll = useRef<(() => void) | null>(null)
  const [messageWindowSelection, setMessageWindowSelection] = useState<{
    focusKey: string
    end: number | null
  }>({ focusKey: "", end: null })

  // Live status comes from the workflow run view (kept in ThreadState by the
  // workflow_progress events), falling back to the click-time status. CRITICAL:
  // The selected workflowRun always holds the CURRENT run, so after a run
  // replacement/reload its same-index agent is a DIFFERENT agent — only trust it when
  // its runId matches the focused view's runId, else the panel would show another run's
  // status for the agent the user actually selected.
  const focusRunStartedAtMs = workflowAgentFocusView?.runStartedAtMs
  const expectedStart = compact || workflowAgentFocusView?.pinnedAttempt ? focusRunStartedAtMs : undefined
  const differentAttempt = expectedStart !== undefined && liveRun != null &&
    liveRun.runId === workflowAgentFocusView?.runId && liveRun.startedAtMs !== expectedStart
  const isFocusedRunLive =
    !!liveRun && !!workflowAgentFocusView && liveRun.runId === workflowAgentFocusView.runId && !differentAttempt
  const liveAgent = useMemo(() => {
    if (!isFocusedRunLive || !liveRun || !workflowAgentFocusView) return undefined
    return liveRun.agents.find((agent) => agent.agentIndex === workflowAgentFocusView.agentIndex)
  }, [isFocusedRunLive, liveRun, workflowAgentFocusView])
  const agentView = liveAgent ?? (compact && !differentAttempt ? workflowAgentFocusView?.finished?.current : undefined)
  const visibleStatus = agentView?.status ?? workflowAgentFocusView?.status
  // The running UI (waiting note + rainbow-spinner) is gated on the focused run being
  // the current, still-running run — never on the frozen click-time status alone, so a
  // cleared/replaced/reloaded run can't strand a perpetual spinner (display-only).
  const visibleRunning = visibleStatus === "running" && isFocusedRunLive && liveRun?.status === "running"
  const [lastVisibleStatus, setLastVisibleStatus] = useState({ status: visibleStatus, isRunning: visibleRunning })
  if (!suspended && (lastVisibleStatus.status !== visibleStatus || lastVisibleStatus.isRunning !== visibleRunning)) {
    setLastVisibleStatus({ status: visibleStatus, isRunning: visibleRunning })
  }
  const status = suspended ? lastVisibleStatus.status : visibleStatus
  const isRunning = suspended ? lastVisibleStatus.isRunning : visibleRunning
  const failureReason = compact && status === "error" ? agentView?.error ?? workflowAgentFocusView?.error : undefined
  const isCached = status === "cached"

  // Load only the visible agent's tool stream. A file tab suspends the stream while
  // preserving the originating transcript. A running→finished transition uses two effects:
  //  (1) Live: subscribe ONLY while the agent is the current, running one; on teardown we
  //      KEEP the last live frame (cumulative = the complete flow).
  //  (2) Fallback: when NOT running and no live frame arrived (finished/historical agent,
  //      OR you clicked right at completion), read the persisted sidecar once.
  // Destructured to primitives so the effect deps don't depend on the view object identity.
  const focusThreadId = workflowAgentFocusView?.threadId
  const focusRunId = workflowAgentFocusView?.runId
  const focusAgentIndex = workflowAgentFocusView?.agentIndex
  const isStillFocused = useCallback((): boolean => {
    const focus = useAppStore.getState().workflowAgentFocusView
    return Boolean(focus && focus.kind === undefined && focus.threadId === focusThreadId &&
      focus.runId === focusRunId && focus.agentIndex === focusAgentIndex &&
      focus.runStartedAtMs === focusRunStartedAtMs && isCompactToolDisplayEnabled() === compact)
  }, [compact, focusThreadId, focusRunId, focusAgentIndex, focusRunStartedAtMs])
  const messageWindowFocusKey = `${focusThreadId ?? ""}\u0000${focusRunId ?? ""}\u0000${focusAgentIndex ?? -1}`
  const [savedSnapshot, setSavedSnapshot] = useState<unknown>(undefined)
  const settledSidecarKey = useRef<string | null>(null)
  const [verifiedRead, setVerifiedRead] = useState(false)
  const superseded = differentAttempt || incomingSnapshot === "superseded" || savedSnapshot === "superseded"
  const focusSnapshot = superseded ? null : incomingSnapshot === undefined ? savedSnapshot : incomingSnapshot
  if (incomingSnapshot !== undefined && savedSnapshot !== undefined) setSavedSnapshot(undefined)
  // Capture only when this keyed compact transcript is about to be suspended.
  // Live frames continue through the store without duplicating React state.
  useLayoutEffect(() => {
    if (!compact || !workflowAgentFocusView) return
    const agentId = workflowInspectorTabId(workflowAgentFocusView)
    return useAppStore.subscribe((state, previous) => {
      const file = state.workflowAgentFocusView
      const agent = previous.workflowAgentFocusView
      const snapshot = previous.workflowAgentFocusSnapshot
      if (file?.kind === "file" && agent && agent.kind === undefined &&
          agent.threadId === workflowAgentFocusView.threadId && workflowInspectorTabId(agent) === agentId &&
          workflowInspectorTabId(file.agent) === agentId && snapshot !== undefined) {
        setSavedSnapshot(() => snapshot)
      }
    })
  }, [compact, workflowAgentFocusView])
  const agentBackRef = useRef<HTMLButtonElement>(null)
  const fileTrigger = useRef<WeakRef<HTMLButtonElement> | null>(null)
  const previouslySuspended = useRef(false)
  const rosterReturn = compact ? workflowAgentFocusView?.returnTo : undefined
  const cardTrigger = compact ? workflowAgentFocusView?.trigger?.deref() : undefined
  useLayoutEffect(() => {
    const returningFromFile = previouslySuspended.current && !suspended
    previouslySuspended.current = suspended
    if (suspended) {
      cancelInitialScroll.current?.()
      return
    }
    if (returningFromFile && expectedStart !== undefined && !isFocusedRunLive) {
      // The current run may have changed while its file retained this transcript.
      settledSidecarKey.current = null
      setVerifiedRead(false)
    }
    if (document.activeElement?.closest("[data-workflow-inspector-tabs]")) return
    const trigger = returningFromFile ? fileTrigger.current?.deref() : undefined
    trigger?.focus({ preventScroll: true })
    if (trigger !== document.activeElement && (returningFromFile || rosterReturn || cardTrigger)) {
      agentBackRef.current?.focus({ preventScroll: true })
    }
  }, [cardTrigger, rosterReturn, suspended, expectedStart, isFocusedRunLive])
  const goBack = (): void => {
    if (rosterReturn) {
      backToWorkflowInspectorPhase()
    } else if (onReturnToConversation) {
      onReturnToConversation(() => cardTrigger)
    } else {
      closeWorkflowAgentFocusView()
    }
  }
  const openAgentFile = useCallback((path: string, trigger: HTMLButtonElement | null) => {
    if (workflowAgentFocusView && workspacePath) {
      fileTrigger.current = trigger ? new WeakRef(trigger) : null
      useAppStore.getState().openWorkflowInspectorFile(workflowAgentFocusView, workspacePath, path)
    }
  }, [workflowAgentFocusView, workspacePath])
  const currentStart = isFocusedRunLive ? liveRun?.startedAtMs : focusRunStartedAtMs
  // A→B→A, resume and suspension must not resurrect an earlier subscription.
  const phaseScope = useMemo(() => ({
    key: messageWindowFocusKey, startedAt: currentStart, active: isRunning && !suspended
  }), [messageWindowFocusKey, currentStart, isRunning, suspended])
  const [livePhases, setLivePhases] = useState<{ scope: typeof phaseScope; batch: AgentToolBatch }>()
  const liveBatch = livePhases?.scope === phaseScope ? livePhases.batch : undefined
  const messageWindowEnd =
    messageWindowSelection.focusKey === messageWindowFocusKey ? messageWindowSelection.end : null
  useEffect(() => {
    if (focusThreadId == null || focusRunId == null || focusAgentIndex == null) return
    if (!phaseScope.active) return
    void window.api.workflows.setAgentStreamInterest(
      focusThreadId,
      focusRunId,
      focusAgentIndex,
      true
    )
    const unsubscribe = window.api.workflows.onWorkflowAgentStream(focusThreadId, (payload) => {
      const data = payload as {
        runId?: string; agentIndex?: number; startedAt?: string
        snapshotMessages?: unknown; phases?: AgentToolBatch | null
      }
      if (data.runId !== focusRunId || data.agentIndex !== focusAgentIndex) return
      if (expectedStart !== undefined && (!data.startedAt || Date.parse(data.startedAt) !== expectedStart)) return
      // A live frame can land AFTER a focus switch but BEFORE this listener unsubscribes; the
      // snapshot is GLOBAL, so re-check THIS agent is still the focus before writing — otherwise a
      // stale frame from the previous agent overwrites the new panel. (Effect 2 only fills an
      // `undefined` snapshot, so a finished / no-sidecar agent would then keep showing the wrong flow.)
      if (!isStillFocused()) return
      if ("phases" in data) {
        if (!data.startedAt || Date.parse(data.startedAt) !== phaseScope.startedAt) return
        setLivePhases(data.phases ? { scope: phaseScope, batch: data.phases } : undefined)
        return
      }
      useAppStore.getState().setWorkflowAgentFocusSnapshot(data.snapshotMessages)
    })
    return () => {
      void window.api.workflows.setAgentStreamInterest(
        focusThreadId,
        focusRunId,
        focusAgentIndex,
        false
      )
      unsubscribe()
      // Keep the last live frame; effect (2) decides whether a sidecar reload is needed.
    }
  }, [focusThreadId, focusRunId, focusAgentIndex, expectedStart, phaseScope, isStillFocused])

  useEffect(() => {
    if (focusThreadId == null || focusRunId == null || focusAgentIndex == null) return
    if (suspended) return
    if (differentAttempt) {
      if (isStillFocused()) useAppStore.getState().setWorkflowAgentFocusSnapshot("superseded")
      return
    }
    if (isRunning) {
      settledSidecarKey.current = null
      return
    }
    if (compact && settledSidecarKey.current === messageWindowFocusKey &&
        (savedSnapshot != null || useAppStore.getState().workflowAgentFocusSnapshot != null)) return
    // The agent is finished → load its AUTHORITATIVE sidecar (the complete flow). This runs
    // on focus-switch and on the running→finished transition, replacing any (possibly
    // incomplete) last live frame. Resume an incomplete read when returning from a file.
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    // `cancelled` only catches frames that resolve AFTER React runs this effect's PASSIVE cleanup.
    // A focus switch A→B updates the store synchronously but DEFERS the cleanup to the passive phase,
    // so a sidecar promise (or a fired retry) resolving in that gap still sees cancelled=false. Re-check
    // the LIVE focus identity (same guard as the live callback) before writing the GLOBAL snapshot —
    // else A's complete flow lands on B's panel and, since B's empty load won't overwrite a non-undefined
    // snapshot, sticks until the user reopens.
    const finishWithoutSidecar = (): void => {
      const state = useAppStore.getState()
      if (state.workflowAgentFocusSnapshot === undefined && savedSnapshot == null) {
        state.setWorkflowAgentFocusSnapshot(null)
      }
    }
    const load = (): void => {
      void window.api.workflows
        .getAgentToolStream(focusThreadId, focusRunId, focusAgentIndex, expectedStart)
        .then((loaded) => {
          if (cancelled || !isStillFocused()) return
          if (expectedStart !== undefined) setVerifiedRead(loaded !== "superseded")
          if (loaded != null) {
            // Authoritative complete flow — overwrite whatever (live frame / loading) we had.
            settledSidecarKey.current = messageWindowFocusKey
            useAppStore.getState().setWorkflowAgentFocusSnapshot(loaded)
            return
          }
          // null: the sidecar is written fire-and-forget; retry with backoff before
          // concluding there is no flow (and never clobber a live frame with an empty).
          // The backoff window (~7s) covers even a slow disk, so the user rarely needs to
          // reopen; a write slower than that is disk-failure territory.
          if (attempts < WORKFLOW_AGENT_TOOLSTREAM_MAX_RETRIES) {
            const delay = Math.min(WORKFLOW_AGENT_TOOLSTREAM_RETRY_MS * 2 ** attempts, 2400)
            attempts += 1
            retryTimer = setTimeout(load, delay)
            return
          }
          finishWithoutSidecar()
        })
        .catch(() => {
          if (cancelled || !isStillFocused()) return
          finishWithoutSidecar()
        })
    }
    load()
    return () => {
      cancelled = true
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  }, [compact, focusThreadId, focusRunId, focusAgentIndex, expectedStart, differentAttempt, isRunning, isStillFocused, messageWindowFocusKey, savedSnapshot, suspended])

  // Release the focused snapshot on unmount (thread/view switch). Switching agents within
  // the panel already clears it via openWorkflowAgentFocusView; this covers the unmount.
  useEffect(() => {
    return () => {
      useAppStore.getState().setWorkflowAgentFocusSnapshot(undefined)
    }
  }, [])

  const convertedMessages = useMemo(
    () =>
      workflowAgentFocusView && focusSnapshot
        ? transport.convertWorkflowAgentValuesSnapshot(focusSnapshot, messageWindowFocusKey)
        : [],
    [transport, focusSnapshot, workflowAgentFocusView, messageWindowFocusKey]
  )
  const [projectMessages] = useState(createWorkflowAgentMessageProjector)
  const detachedWindowEnd = compact && isRunning ? messageWindowEnd : null
  const fullMessages = useMemo(
    () => projectMessages(convertedMessages, messageWindowFocusKey, detachedWindowEnd),
    [convertedMessages, messageWindowFocusKey, detachedWindowEnd, projectMessages]
  )
  const messageWindow = useMemo(
    () => buildStreamPanelMessageWindow(fullMessages, messageWindowEnd),
    [fullMessages, messageWindowEnd]
  )
  const isTailWindow = messageWindow.end >= fullMessages.length
  const messages = messageWindow.messages
  const toolResultMessages = useMemo(
    () => compact && !isTailWindow ? extendWindowForToolResults(fullMessages, messageWindow).messages : undefined,
    [compact, isTailWindow, fullMessages, messageWindow]
  )
  const { assistantDurationMsById, userSendTimeLabelById } = useMemo(
    () => buildMessageBubbleTimingMeta(messages),
    [messages]
  )
  const showAssistantMetaByIndex = useMemo(() => {
    const result = new Array<boolean>(messages.length)
    let nextVisibleMessage: Message | null = null
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (messageRendersNothing(message)) {
        result[index] = false
        continue
      }
      result[index] =
        message.role !== "assistant" ||
        !nextVisibleMessage ||
        nextVisibleMessage.role !== "assistant"
      nextVisibleMessage = message
    }
    return result
  }, [messages])
  const hasUserAfterHeadByIndex = useMemo(() => {
    const result = new Array<boolean>(messages.length)
    let hasUserAfterHead = messageWindow.end < fullMessages.length
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      result[index] = hasUserAfterHead
      if (!messageRendersNothing(messages[index]) && messages[index].role === "user") {
        hasUserAfterHead = true
      }
    }
    return result
  }, [fullMessages.length, messageWindow.end, messages])
  // Snapshot timestamps are assigned when the transcript is opened. The run's duration
  // can describe a complete single-turn transcript, but not each turn of a longer one.
  const agentDurationMs = agentView?.durationMs ?? workflowAgentFocusView?.durationMs
  const compactDurationMs = useMemo(() => {
    if (!compact || status !== "completed" || !agentDurationMs || messageWindow.start !== 0 ||
        !isTailWindow || fullMessages.filter(message => message.role === "user").length !== 1) return undefined
    return agentDurationMs
  }, [compact, status, agentDurationMs, messageWindow.start, isTailWindow, fullMessages])
  const { compactBubbles, compactProjection, visibleIndexes, visibleMessageLayout, toolCallStates, toolResults } = useAgentStreamPresentation({
    liveBatch, compact, messages, scope: messageWindowFocusKey, threadId: focusThreadId ?? "", workspacePath,
    resultIsString: compact && (agentView ? workflowResultIsString(agentView) : workflowAgentFocusView?.resultIsString),
    isCompleted: status === "completed" || isCached, nextMessageRole: fullMessages[messageWindow.end]?.role,
    isRunning, isTailWindow, durationMs: compactDurationMs, openAgentFile, toolResultMessages
  })

  const getScrollViewport = useCallback((): HTMLDivElement | null => {
    const root = scrollRef.current
    if (!root) return null
    if (root.matches("[data-radix-scroll-area-viewport]")) return root
    return root.querySelector("[data-radix-scroll-area-viewport]") as HTMLDivElement | null
  }, [])

  const shiftMessageWindow = useCallback(
    (direction: "older" | "newer"): void => {
      cancelInitialScroll.current?.()
      const viewport = getScrollViewport()
      if (viewport) {
        const rows = Array.from(
          viewport.querySelectorAll<HTMLElement>("[data-workflow-agent-stream-message-id]")
        )
        const anchor = direction === "older" ? rows[0] : rows.at(-1)
        if (anchor?.dataset.workflowAgentStreamMessageId) {
          pendingWindowAnchorRef.current = {
            messageId: anchor.dataset.workflowAgentStreamMessageId,
            viewportTop: anchor.getBoundingClientRect().top
          }
        }
      }
      isAtBottomRef.current = false
      setMessageWindowSelection({
        focusKey: messageWindowFocusKey,
        end: shiftStreamPanelMessageWindowEnd(messageWindow.end, fullMessages.length, direction)
      })
    },
    [fullMessages.length, getScrollViewport, messageWindow.end, messageWindowFocusKey]
  )

  const showLatestMessageWindow = useCallback((): void => {
    pendingWindowAnchorRef.current = null
    setMessageWindowSelection({ focusKey: messageWindowFocusKey, end: null })
    isAtBottomRef.current = true
    void window.requestAnimationFrame(() => {
      const viewport = getScrollViewport()
      if (viewport) viewport.scrollTop = viewport.scrollHeight
    })
  }, [getScrollViewport, messageWindowFocusKey])

  useLayoutEffect(() => {
    const pendingAnchor = pendingWindowAnchorRef.current
    if (!pendingAnchor) return
    const viewport = getScrollViewport()
    if (!viewport) return
    const rows = Array.from(
      viewport.querySelectorAll<HTMLElement>("[data-workflow-agent-stream-message-id]")
    )
    const ownerIndex = compactProjection?.ownerByMessageId.get(pendingAnchor.messageId)
    const ownerId = ownerIndex === undefined ? undefined : messages[ownerIndex]?.id
    const target = rows.find((row) => row.dataset.workflowAgentStreamMessageId === pendingAnchor.messageId) ??
      (ownerId && rows.find((row) => row.dataset.workflowAgentStreamMessageId === ownerId))
    pendingWindowAnchorRef.current = null
    if (!target) return
    viewport.scrollTop += target.getBoundingClientRect().top - pendingAnchor.viewportTop
  }, [compactProjection, getScrollViewport, messageWindow.end, messageWindow.start, messages])

  const scrollToBottom = useCallback(() => {
    const scroll = (): void => {
      const viewport = getScrollViewport()
      if (!viewport) return
      viewport.scrollTop = viewport.scrollHeight
      isAtBottomRef.current = true
    }
    let innerFrame: number | undefined
    let timeout: number | undefined
    const frame = window.requestAnimationFrame(() => {
      scroll()
      innerFrame = window.requestAnimationFrame(scroll)
      timeout = window.setTimeout(scroll, 80)
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (innerFrame !== undefined) window.cancelAnimationFrame(innerFrame)
      if (timeout !== undefined) window.clearTimeout(timeout)
    }
  }, [getScrollViewport])

  const updateIsAtBottom = useCallback(() => {
    const viewport = getScrollViewport()
    if (!viewport) return
    const bottomDistance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
    isAtBottomRef.current = isTailWindow && bottomDistance < 50
  }, [getScrollViewport, isTailWindow])

  const scrollSignature = useMemo(() => {
    const lastMessage = messages[visibleMessageLayout.lastVisibleMessageIndex]
    return [
      fullMessages.length,
      messageWindow.start,
      messageWindow.end,
      lastMessage?.id ?? "",
      lastMessage?.role ?? "",
      messageContentLength(lastMessage?.content),
      messageVisibleReasoningLength(lastMessage),
      lastMessage?.tool_calls?.length ?? 0,
      toolResults.size,
      isRunning ? "running" : "idle"
    ].join(":")
  }, [
    fullMessages.length,
    isRunning,
    messageWindow.end,
    messageWindow.start,
    messages,
    toolResults.size,
    visibleMessageLayout.lastVisibleMessageIndex
  ])

  useEffect(() => {
    pendingWindowAnchorRef.current = null
    isAtBottomRef.current = true
    const cancel = scrollToBottom()
    cancelInitialScroll.current = cancel
    return () => {
      cancel()
      cancelInitialScroll.current = null
    }
  }, [scrollToBottom, workflowAgentFocusView?.runId, workflowAgentFocusView?.agentIndex])

  useEffect(() => {
    const viewport = getScrollViewport()
    if (!viewport) return
    viewport.addEventListener("scroll", updateIsAtBottom, { passive: true })
    updateIsAtBottom()
    return () => {
      viewport.removeEventListener("scroll", updateIsAtBottom)
    }
  }, [
    getScrollViewport,
    updateIsAtBottom,
    workflowAgentFocusView?.runId,
    workflowAgentFocusView?.agentIndex
  ])

  useEffect(() => {
    const viewport = getScrollViewport()
    if (!viewport || !isAtBottomRef.current) return
    const frame = window.requestAnimationFrame(() => {
      viewport.scrollTop = viewport.scrollHeight
      updateIsAtBottom()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [getScrollViewport, scrollSignature, updateIsAtBottom])

  if (!workflowAgentFocusView) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        未选择子代理
      </div>
    )
  }

  // A frozen click-time "running" status on a run that is no longer the live one would
  // show a "运行中" pill above the neutral ended/reloaded body (isRunning is gated on
  // liveness) — downgrade that stale "running" to a neutral badge so pill and body agree.
  const badge = statusBadge(status === "running" && !isRunning ? undefined : status)
  const agentLabel = workflowAgentFocusView.label
  const backLabel = rosterReturn ? "返回工作流" : "返回"

  return (
    <div className={cn("relative flex h-full min-w-0 flex-col overflow-hidden", compact ? "bg-background" : "bg-grid-subtle")}
      onKeyDown={rosterReturn || cardTrigger ? event => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing &&
            !event.currentTarget.querySelector('[role="dialog"]')) {
          event.preventDefault()
          event.stopPropagation()
          goBack()
        }
      } : undefined}>
      <header className={cn("flex h-10 shrink-0 items-center gap-2 border-b border-border/70 px-2.5",
        compact ? "bg-background" : "justify-between bg-background/85 backdrop-blur")}>
        <div className={cn("flex min-w-0 items-center gap-2", compact && "flex-1")}>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            ref={agentBackRef}
            onClick={goBack}
            className="h-7 w-9 shrink-0 p-0"
            title={backLabel}
            aria-label={backLabel}
          >
            <ArrowLeft aria-hidden className={compact ? "size-4" : "size-6"} strokeWidth={compact ? 1.75 : 1} />
          </Button>
          {compact ? (
            <h2 className="min-w-0 truncate text-sm font-medium text-foreground" title={agentLabel}>{agentLabel}</h2>
          ) : (
            <>
              <Sparkles className="size-3.5 shrink-0 text-violet-500" />
              <div className="min-w-0 truncate text-sm font-semibold text-foreground">
                子代理工具流
                <span className="ml-2 text-xs font-normal text-muted-foreground">{agentLabel}</span>
              </div>
            </>
          )}
        </div>
        {!superseded && (expectedStart === undefined || isFocusedRunLive || verifiedRead) && (
          <SubagentSessionExportButton
            target={{
              kind: "workflow",
              threadId: workflowAgentFocusView.threadId,
              runId: workflowAgentFocusView.runId,
              agentIndex: workflowAgentFocusView.agentIndex,
              runStartedAtMs: expectedStart
            }}
          />
        )}
        <span
          className={cn(
            "shrink-0 rounded-full border px-2 py-0.5 text-[11px] leading-none",
            badge.className
          )}
        >
          {badge.label}
        </span>
      </header>
      <ScrollArea ref={scrollRef} className="min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="mx-auto w-full min-w-0 max-w-3xl overflow-hidden px-4 py-6 pb-32">
          <div className="min-w-0 space-y-4 overflow-hidden">
            {(messageWindow.start > 0 || messageWindow.end < fullMessages.length) && (
              <div className="flex flex-wrap items-center justify-center gap-2 rounded-lg border border-border/60 bg-background/75 px-2 py-1.5 text-[11px] text-muted-foreground">
                <span>
                  当前显示 {messageWindow.start + 1}–{messageWindow.end} / {fullMessages.length}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className="h-7 px-2 text-xs"
                  disabled={messageWindow.start === 0}
                  onClick={() => shiftMessageWindow("older")}
                >
                  前一页
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className="h-7 px-2 text-xs"
                  disabled={messageWindow.end >= fullMessages.length}
                  onClick={() => shiftMessageWindow("newer")}
                >
                  后一页
                </Button>
                {messageWindow.end < fullMessages.length && (
                  <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    className="h-7 px-2 text-xs"
                    onClick={showLatestMessageWindow}
                  >
                    最新
                  </Button>
                )}
              </div>
            )}
            {fullMessages.length === 0 && (
              <div className="rounded-xl border border-dashed border-border/70 bg-muted/20 px-4 py-8 text-center text-sm text-muted-foreground">
                {superseded ? "这是上一轮运行的子代理。请从当前工作流中选择子代理查看本轮记录。" : isRunning
                  ? "正在等待子代理的工具调用……"
                  : isCached
                    ? "该子代理为缓存复用结果，没有实时工具流记录。"
                    : focusSnapshot === undefined
                      ? "正在加载该子代理的工具流……"
                      : "该子代理本次运行没有捕获到工具流（缓存复用、未产生工具调用，或运行记录已被清理）。"}
              </div>
            )}
            {(compactProjection?.visibleMessageIndexes ?? visibleIndexes).map((index) => {
              const message = messages[index]
              const previousMessage = visibleMessageLayout.previousVisibleMessageByIndex[index]
              const isLastMessage = index === visibleMessageLayout.lastVisibleMessageIndex
              return (
                <div key={message.id} data-workflow-agent-stream-message-id={message.id}>
                  <MessageBubble
                    compact={compactBubbles?.get(index)}
                    message={message}
                    previousMessage={previousMessage}
                    isStreaming={
                      isRunning && messageWindow.end >= fullMessages.length && isLastMessage
                    }
                    showAssistantMeta={showAssistantMetaByIndex[index] ?? true}
                    toolCallStates={toolCallStates}
                    toolResults={toolResults}
                    threadId={workflowAgentFocusView.threadId}
                    isLoading={isRunning}
                    hasUserAfterHead={hasUserAfterHeadByIndex[index] ?? false}
                    assistantDurationMs={assistantDurationMsById.get(message.id)}
                    userSendTimeLabel={compact ? null : userSendTimeLabelById.get(message.id) ?? null}
                  />
                </div>
              )
            })}
            {failureReason && <p className="whitespace-pre-wrap break-words text-sm text-status-critical-foreground">失败原因：{failureReason}</p>}
            {isRunning && (
              <div className="flex items-center gap-2 text-sm">
                <div className="rainbow-spinner" />
                <span className="thinking-shimmer-text" data-text="子代理工具调用进行中...">
                  子代理工具调用进行中...
                </span>
              </div>
            )}
          </div>
        </div>
      </ScrollArea>
    </div>
  )
}
