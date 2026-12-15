import { useDeferredValue, useState } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { WorkflowAgentStreamPanel } from "../../src/renderer/src/components/chat/WorkflowAgentStreamPanel"
import { WorkflowRunsDialog } from "../../src/renderer/src/components/chat/WorkflowRunsDialog"
import { WorkflowCompactCard, WorkflowLaunchLink, WorkflowHistoryButton, WorkflowRunPanel } from "../../src/renderer/src/components/chat/WorkflowRunPanel"
import { TurnFileCard } from "../../src/renderer/src/components/chat/TurnFileCard"
import { ScrollArea } from "../../src/renderer/src/components/ui/scroll-area"
import { ResourcePanelOverlay } from "../../src/renderer/src/components/panels/ResourcePanelOverlay"
import { markWorkspaceFilesStale } from "../../src/renderer/src/lib/workspace-file-load"
import { getWorkflowBrowserPanelFlex } from "../../src/renderer/src/components/panels/useRightPanelLayout"
import { GitChangeNotice, useGitChangeNoticeListener } from "../../src/renderer/src/components/git/GitChangeNotice"
import { setCompactToolDisplay, useCompactToolDisplay } from "../../src/renderer/src/lib/compact-tool-preference"
import { useAppStore } from "../../src/renderer/src/lib/store"
import { openResourcePanelOverlay } from "../../src/renderer/src/lib/resource-panel-overlay-events"
import { createOpenResourcePreviewDetail, emitOpenResourcePreview, SIDE_TAB_PREVIEW_EVENT } from "../../src/renderer/src/lib/resource-preview-events"
import type { ResourceMessage } from "../../src/renderer/src/lib/latest-completed-resource"
import type { Thread } from "../../src/renderer/src/types"
import type { BrowserPanelRequest } from "../../src/shared/browser-types"
import type { WorkspaceFilesChangedPayload } from "../../src/shared/workspace-files-changed"
import { createWorkflowInspectorBrowserMock } from "./workflow-inspector-browser-mock"
import type {
  WorkspaceFilePreviewReadRequest,
  WorkspaceFilePreviewReadResult,
  WorkspaceFilePreviewSource
} from "../../src/shared/workspace-file-preview"
import {
  applyWorkflowProgressEvent,
  rememberCompletedWorkflowCard,
  workflowRunViewFromPersisted,
  type CompletedWorkflowCard,
  type PersistedWorkflowRunDTO,
  type WorkflowRunSummaryDTO,
  type WorkflowRunView
} from "../../src/renderer/src/lib/workflow-run-view"

type Mode =
  | "healthy"
  | "large-result"
  | "run-error"
  | "error"
  | "missing"
  | "worktree-error"
  | "malformed-worktree"
  | "action-error"
  | "action-read-error"
  | "phases"
  | "historical-phase"
const root = createRoot(document.getElementById("root")!)
let mode: Mode = "healthy"
let renderId = 0
let workflowRunReads = 0
let lookupPageReads = 0
let deferWorkflowRunRead = false
let resolveWorkflowRunRead: (() => void) | undefined
type WorkflowHistoryPage = { runs: WorkflowRunSummaryDTO[]; nextCursor: string | null }
let historyListRequests: Array<{
  cursor: string | null
  resolve: (page: WorkflowHistoryPage) => void
  reject: (error: Error) => void
}> | undefined
const agentReads: Array<{ threadId: string; runId: string; agentIndex: number }> = []
const activeAgentStreams = new Set<number>()
const previewReads: WorkspaceFilePreviewSource[] = []
let workspaceFixtureStream: { messages: ResourceMessage[]; isLoading: boolean } = { messages: [], isLoading: false }
let workspaceEditCount = 0
function updateWorkspaceFixtureStream(stream: typeof workspaceFixtureStream) {
  workspaceFixtureStream = stream
  Object.assign(window, { workspaceFixtureStream })
  window.dispatchEvent(new Event("workflow-phase-fixture-stream"))
}
const fixtureWorkspace = "/workflow-fixture"
const workflowBrowser = createWorkflowInspectorBrowserMock()
const workspaceFileListeners = new Set<(event: WorkspaceFilesChangedPayload) => void>()
const fixtureFiles = new Map([
  ["docs/note.md", ["# Workflow note", ...Array.from({ length: 40 }, (_, index) => `Note line ${index + 2}`)].join("\n")],
  ["docs/guide.md", "# Workflow guide\nA second file in the workspace."],
  ["docs/source.ts", "const fromFileTree = true\nexport { fromFileTree }"],
  ["docs/unsafe.html", "<script>window.workflowFileScriptExecuted = true</script>"],
  ["src/review.ts", ["export const reviewSource = true", ...Array.from({ length: 69 }, (_, index) => `// Source line ${index + 2}`)].join("\n")],
  ["older-note.md", "# Older note\nFrom an earlier transcript page."]
])
const workspaceFiles = [
  { path: "/docs", is_dir: true },
  ...Array.from(fixtureFiles.keys(), path => ({ path: `/${path}` }))
]
let pagedAgentMessages: unknown[] = []
let agentSidecarRunStartedAtMs: number | undefined
const turnFileSummary = { turnId: "file-turn", files: 1, added: 24, removed: 7, unknown: 0, reverted: false }
const reviewedTurns = [
  { ...turnFileSummary, turnId: "review-first-turn", files: 2 },
  { ...turnFileSummary, turnId: "review-second-turn" }
]
const reviewFile = { id: 1, path: "src/review.ts", currentPath: `${fixtureWorkspace}/src/review.ts`, added: 24, removed: 7, reviewable: true, note: "" }
let workflowPhaseRun: WorkflowRunView | undefined
let auxiliaryCreations = 0
let pauseAuxiliaryCreation = false
let resolveAuxiliaryCreation: (() => void) | undefined
const run: PersistedWorkflowRunDTO = {
  runId: "wf_browserhistory",
  workflowName: "已完成的 worktree 工作流",
  status: "completed",
  phases: [],
  currentPhase: null,
  agents: [],
  logs: ["工作流执行日志仍可查看"],
  result: "已保存的工作流结果",
  notificationDelivered: true,
  script: "return 'workflow result'",
  startedAt: "2026-10-21T00:00:00.000Z",
  stats: { agentsTotal: 0, agentsCached: 0, agentsFailed: 0, outputTokens: 42, durationMs: 1000 },
  worktrees: [
    {
      id: "history-worktree",
      branch: "cmbcowork/wf/history",
      directory: "C:/worktrees/history",
      workspaceDirectory: "C:/worktrees/history",
      status: "ready",
      dirty: false,
      updatedAt: "2026-10-21T00:00:00.000Z"
    }
  ]
}

const historicalPhase = "最后归档阶段"
const historicalRun: PersistedWorkflowRunDTO = {
  ...run,
  runId: "wf_historical_phase",
  workflowName: "已保存的多阶段工作流",
  phases: [...Array.from({ length: 24 }, (_, index) => `前置阶段 ${index + 1}`), historicalPhase],
  currentPhase: historicalPhase,
  agents: Array.from({ length: 9 }, (_, index) => ({
    index: index + 1, phase: historicalPhase, label: `归档代理 ${index + 1}`,
    status: "completed", outputTokens: 0, startedAt: run.startedAt
  }))
}

function response(): PersistedWorkflowRunDTO | null {
  if (mode === "historical-phase") return historicalRun
  if (mode === "large-result") {
    return { ...run, notificationDelivered: false, result: { summary: `结构化工作流结果${"记录".repeat(2_000)}`, tail: "预览上限之外" } }
  }
  if (mode === "run-error") return { ...run, status: "error", error: "工作流执行失败：交付阶段发生错误" }
  if (mode === "error") throw new Error("simulated IPC read failure")
  if (mode === "missing") return null
  if (mode === "phases") {
    return {
      ...run,
      startedAt: "2026-10-20T00:00:00.000Z",
      phases: ["第一阶段", "无代理阶段", "最后阶段"],
      agents: ["最后阶段", "第一阶段"].map((phase, index) => ({
        index,
        phase,
        label: `子代理 ${index}`,
        status: "completed",
        outputTokens: 0,
        startedAt: run.startedAt,
        endedAt: "2026-10-21T00:00:02.000Z"
      }))
    }
  }
  if (mode === "worktree-error" || mode === "malformed-worktree") {
    return {
      ...run,
      worktreeReadError:
        "Worktree 状态核对失败，交付物暂为只读。运行结果和日志仍可查看，请刷新后重试。",
      worktrees: mode === "malformed-worktree" ? [{} as never] : run.worktrees
    }
  }
  return run
}

Object.defineProperty(window, "api", {
  value: {
    browser: workflowBrowser.api,
    btw: {
      create: async ({ parentId }: { parentId: string }) => {
        const ordinal = ++auxiliaryCreations
        if (pauseAuxiliaryCreation) {
          pauseAuxiliaryCreation = false
          await new Promise<void>((resolve) => { resolveAuxiliaryCreation = resolve })
        }
        const id = `btw-${parentId}-${ordinal}`
        const thread: Thread = { thread_id: id, title: `辅助对话 ${ordinal}`, status: "idle",
          created_at: new Date(), updated_at: new Date(), metadata: { btwParentId: parentId } }
        return { id, ordinal, thread }
      },
      close: async () => undefined
    },
    skills: { onChanged: () => () => undefined },
    hooks: { onChanged: () => () => undefined, workspace: { onChanged: () => () => undefined } },
    workspace: {
      loadFromDisk: async (_threadId: string, workspacePath: string) => ({ success: workspacePath === fixtureWorkspace, workspacePath, files: workspacePath === fixtureWorkspace ? workspaceFiles : [] }),
      recordLlmModifiedFiles: async () => undefined,
      listGitPanelRepositories: async () => [],
      getGitPanelMeta: async (taskId: string) => ({
        taskId, success: true, isGitRepo: false, isWorktree: false, hasPendingDiff: false, hasPushableCommit: false
      }),
      getGitPanelDiffs: async (taskId: string) => ({
        taskId, success: true, isGitRepo: false, isWorktree: false, hasPendingDiff: false, files: [],
        totals: { additions: 0, deletions: 0, fileCount: 0 }
      }),
      cancelGitPanelReads: async () => undefined,
      onFilesChanged: (listener: (event: WorkspaceFilesChangedPayload) => void) => {
        workspaceFileListeners.add(listener)
        return () => { workspaceFileListeners.delete(listener) }
      },
      readFilePreview: async ({ source }: WorkspaceFilePreviewReadRequest): Promise<WorkspaceFilePreviewReadResult> => {
        previewReads.push(source)
        const ownsFile = source.threadId === "history-thread" || source.threadId.startsWith("btw-history-thread-")
        const content = ownsFile && source.workspacePathKind === "absolute" &&
          source.filePath.startsWith(`${fixtureWorkspace}/`)
          ? fixtureFiles.get(source.filePath.slice(fixtureWorkspace.length + 1)) : undefined
        if (content === undefined) return { success: false, error: "File unavailable in workflow history fixture" }
        const size = new TextEncoder().encode(content).length
        return {
          success: true, content, contentBytes: size, size, modified_at: run.startedAt,
          offset: 0, nextOffset: null, hasMore: false, hasPrevious: false, truncated: false,
          lineCount: content.split("\n").length
        }
      },
      cancelFilePreview: async () => ({ success: true })
    },
    turnFiles: {
      files: async (_threadId: string, turnId: string) => turnId === reviewedTurns[0].turnId
        ? [reviewFile, { ...reviewFile, id: 2, path: "test/review.ts", currentPath: null }] : [reviewFile],
      patch: async (threadId: string, turnId: string, id: number) => {
        const before = `--- a/${reviewFile.path}\n+++ b/${reviewFile.path}\n`
        const changed = `-before\n+patch for ${threadId}/${turnId}/${id}\n`
        if (turnId !== reviewedTurns[0].turnId || id !== reviewFile.id) return `${before}@@ -1 +1 @@\n${changed}`
        const newLines = Array.from({ length: 69 }, (_, index) => `+Added line ${index + 2}\n`).join("")
        return `${before}@@ -1 +1,70 @@\n${changed}${newLines}`
      },
      reviewForTool: async (threadId: string, messageId: string, callId: string, exact: boolean) =>
        threadId === "history-thread" && messageId === "edit-message" && callId === "edit-call" && exact ? {
          turn: reviewedTurns[0].turnId,
          file: reviewFile,
          editPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-before", "+exact saved edit"] }]
        } : null
    },
    workflows: {
      listRuns: async (_threadId: string, { cursor }: { cursor: string | null }) => {
        const requests = historyListRequests
        if (requests) return new Promise<WorkflowHistoryPage>((resolve, reject) => requests.push({ cursor, resolve, reject }))
        return { runs: [{ ...run, agentCount: 0 }], nextCursor: null }
      },
      getRun: async () => {
        workflowRunReads += 1
        if (deferWorkflowRunRead) {
          deferWorkflowRunRead = false
          await new Promise<void>((resolve) => { resolveWorkflowRunRead = resolve })
        }
        return response()
      },
      getAgentToolStream: async (threadId: string, runId: string, agentIndex: number, runStartedAtMs?: number) => {
        agentReads.push({ threadId, runId, agentIndex })
        if (agentSidecarRunStartedAtMs !== undefined && runStartedAtMs !== undefined &&
          runStartedAtMs !== agentSidecarRunStartedAtMs) return "superseded"
        return agentIndex === 1 ? pagedAgentMessages : []
      },
      setAgentStreamInterest: async (_threadId: string, _runId: string, agentIndex: number, interested: boolean) => {
        if (interested) activeAgentStreams.add(agentIndex)
        else activeAgentStreams.delete(agentIndex)
      },
      onWorkflowAgentStream: () => () => undefined,
      onWorkflowEvents: () => () => undefined,
      worktreeAction: async () => {
        mode = mode === "action-read-error" ? "error" : "worktree-error"
        throw new Error("unexpected worktree action")
      }
    }
  }
})
Object.defineProperty(window, "electron", {
  value: { process: { platform: "darwin" } }
})

function renderWorkflowHistoryFixture(next: Mode, panel = false, compact = false, suspended?: boolean): void {
  mode = next
  if (suspended === undefined) renderId += 1
  root.render(
    <main style={{ padding: 24 }} key={renderId}>
      {panel ? (
        <WorkflowRunPanel
          threadId="history-thread"
          run={workflowRunViewFromPersisted(response()!)}
        />
      ) : (
        <WorkflowRunsDialog threadId="history-thread" open compact={compact} suspended={suspended} onOpenChange={() => undefined} />
      )}
    </main>
  )
}

function WorkflowPhaseFixture({ phaseRun, onOpen, resourceTools, completedCard }: {
  phaseRun: WorkflowRunView
  onOpen: (runId?: string) => void
  resourceTools?: boolean
  completedCard?: CompletedWorkflowCard
}): React.JSX.Element {
  const compact = useCompactToolDisplay()
  const threadId = useAppStore((state) => state.currentThreadId)
  const focus = useAppStore((state) => state.workflowAgentFocusView)
  const browserWidth = focus?.kind === "new-tab" ? focus.browserPanelWidth : undefined
  const rightModule = useAppStore((state) => state.rightModule)
  const selectThread = useAppStore((state) => state.selectThread)
  useGitChangeNoticeListener(threadId, rightModule, compact)
  return (
    <>
      <main>
        <textarea aria-label="主会话输入" />
        {resourceTools && threadId && <GitChangeNotice threadId={threadId} />}
        <button type="button" onClick={() => void selectThread(threadId === "history-thread" ? "other-thread" : "history-thread")}>
          切换会话
        </button>
        <button type="button" onClick={() => setCompactToolDisplay(!compact)}>切换展示</button>
        {threadId === "history-thread" && (compact ? (
          <>
            <WorkflowLaunchLink threadId={threadId} launch={phaseRun} live onDetails={onOpen} />
            <WorkflowCompactCard threadId={threadId} runId={phaseRun.runId} name={phaseRun.name}
              live={!completedCard} completedCard={completedCard} callKey={completedCard?.callKey} showHistory onOpen={onOpen} />
          </>
        ) : (
          <WorkflowRunPanel threadId={threadId} run={phaseRun} />
        ))}
      </main>
      {resourceTools && threadId ? (
        <section data-workflow-resource-fixture={focus?.threadId === threadId || undefined}
          data-workflow-inspector-split={focus?.threadId === threadId || undefined} style={{ display: "flex", position: "relative", height: 540, width: 720 }}>
          {focus?.threadId === threadId && <>
            <section style={{ flex: browserWidth === undefined ? 0 : 1 }} />
            <section data-workflow-resource-panel style={{ minWidth: 0, flex: browserWidth === undefined ? 1 : getWorkflowBrowserPanelFlex(browserWidth) }}>
              <WorkflowAgentStreamPanel />
            </section>
          </>}
          <ResourcePanelOverlay isAgentFocusActive={focus?.threadId === threadId} renderedMainView="thread" renderedPanelThreadId={threadId}
            onStandardBrowserCloseRequest={() => useAppStore.getState().setRightModule("work")} />
        </section>
      ) : focus && focus.threadId === threadId && <WorkflowAgentStreamPanel />}
    </>
  )
}

function WorkflowCardSplitFixture({ phaseRun, sideFull, reviewHistory, mainView }: {
  phaseRun: WorkflowRunView
  sideFull: boolean
  reviewHistory: boolean | "compact"
  mainView: "thread" | "harness"
}): React.JSX.Element {
  const threadId = "history-thread"
  const focusThreadId = useAppStore((state) => state.workflowAgentFocusView?.threadId)
  const split = useDeferredValue(focusThreadId) === threadId
  const [hideMain, setHideMain] = useState(false)

  return (
    <div className="flex h-screen">
      {sideFull && !split && (
        <button type="button" className="absolute bottom-2 right-2 z-10" onClick={() => setHideMain(value => !value)}>
          切换侧聊全屏标签
        </button>
      )}
      <div data-thread-conversation-columns data-side-full={(sideFull && !split) || undefined}>
        <main
          className={`relative flex flex-1 min-w-0 overflow-hidden ${split ? "" : "flex-col"}`}
          data-workflow-inspector-split={split || undefined}
          style={sideFull && !split && hideMain ? { display: "none" } : undefined}
        >
          <section data-thread-conversation-content={split ? "split" : "single"}
            style={split ? { width: "50%" } : undefined}>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <ScrollArea className="min-h-0 flex-1">
                <div className="px-4 pt-4">
                  <div className="mx-auto max-w-3xl space-y-4">
                    <WorkflowCompactCard threadId={threadId} runId={phaseRun.runId}
                      name={phaseRun.name} live onOpen={() => undefined} />
                    {(reviewHistory ? reviewedTurns : [turnFileSummary]).map((summary) => (
                      <TurnFileCard key={summary.turnId} thread={threadId} summary={summary} busy={false} readOnly={false}
                        compact={reviewHistory === "compact"} refresh={() => undefined} />
                    ))}
                  </div>
                </div>
              </ScrollArea>
            </div>
          </section>
          {split && (
            <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <WorkflowAgentStreamPanel />
            </section>
          )}
        </main>
      </div>
      {reviewHistory && <ResourcePanelOverlay isAgentFocusActive={split} renderedMainView={mainView}
        renderedPanelThreadId={threadId} restoreThreadPreview />}
    </div>
  )
}

function renderWorkflowPhaseFixture(
  runningAgents = 0,
  visibleAgents = 100,
  outcome: "running" | "completed" | "structured" | "missing" | "error" = "running",
  splitLayout?: "thread" | "side-full" | "harness",
  resourceTools?: boolean,
  reviewHistory: boolean | "compact" = false
): void {
  const phases = ["准备阶段", "交付阶段", "自检阶段", "走查阶段", "汇总阶段", "归档阶段"]
  let phaseRun = workflowRunViewFromPersisted({
    ...run,
    status: outcome === "error" ? "error" : outcome === "completed" || outcome === "structured" ? "completed" : "running",
    error: outcome === "error" ? "工作流执行失败：交付阶段发生错误" : undefined,
    phases,
    currentPhase: phases[1],
    agents: [
      { phase: phases[5], offset: 100, total: splitLayout ? 0 : 100, running: 0 },
      { phase: phases[1], offset: 0, total: visibleAgents, running: runningAgents }
    ].flatMap(({ phase, offset, total, running }) => Array.from({ length: total }, (_, index) => ({
      index: offset + index + 1,
      phase,
      label: `${phase}代理 ${index + 1}`,
      status: index < running ? "running" as const : "completed" as const,
      ...(outcome === "error" && phase === phases[1] && index === 0
        ? { status: "error" as const, error: "结构化结果未通过校验" } : {}),
      outputTokens: 0,
      startedAt: run.startedAt
    })))
  })
  if (outcome === "running") {
    for (const title of phases.slice(0, 2))
      phaseRun = applyWorkflowProgressEvent(phaseRun, { kind: "phase", runId: phaseRun.runId, title })!
  }
  const openRequests: Array<string | null> = []
  mode = outcome === "missing" ? "missing" : outcome === "structured" ? "large-result" : outcome === "error" ? "run-error" : "healthy"
  workflowPhaseRun = outcome === "missing" ? undefined : phaseRun
  Object.assign(window, { workflowPhaseRun, workflowPhaseOpenRequests: openRequests, workflowPhaseWorkspace: fixtureWorkspace, workflowPhaseWorkspaceFiles: workspaceFiles })
  Object.assign(window, {
    openWorkflowAgentWithoutStart() {
      useAppStore.getState().openWorkflowAgentFocusView({
        threadId: "history-thread", runId: phaseRun.runId, agentIndex: 1, label: "无开始时间的子代理", status: "completed"
      })
    },
    openWorkflowPhaseTab(runId: string, runName: string) {
      useAppStore.getState().openWorkflowPhaseFocusView({
        threadId: "history-thread", runId, runName, phase: null, agents: [], overview: true,
        trigger: new WeakRef(document.querySelector<HTMLButtonElement>("[data-workflow-launch-run-id]")!),
        openDetails: () => openRequests.push(runId)
      })
    }
  })
  agentReads.length = 0
  previewReads.length = 0
  pagedAgentMessages = []
  agentSidecarRunStartedAtMs = undefined
  workflowRunReads = 0
  setCompactToolDisplay(true)
  const store = useAppStore.getState()
  store.closeWorkflowAgentFocusView()
  const mainView = splitLayout === "harness" ? "harness" : "thread"
  if (mainView === "harness") store.setMainView("harness")
  void store.selectThread("history-thread", { preserveView: mainView === "harness" })
  root.render(splitLayout
    ? <WorkflowCardSplitFixture key={reviewHistory === "compact" ? "compact" : undefined}
        phaseRun={phaseRun} sideFull={splitLayout === "side-full"} reviewHistory={reviewHistory}
        mainView={mainView} />
    : <WorkflowPhaseFixture phaseRun={phaseRun} onOpen={(runId) => openRequests.push(runId ?? null)} resourceTools={resourceTools} />)
}

Object.assign(window, {
  renderWorkflowHistoryFixture,
  renderSuspendedWorkflowHistoryFixture(suspended: boolean) {
    historyListRequests ??= []
    mode = "healthy"
    root.render(<main>
      <WorkflowRunsDialog threadId="history-thread" open compact suspended={suspended}
        initialRunId={run.runId} onOpenChange={() => undefined} />
      <Toaster />
    </main>)
  },
  workflowHistoryRequestCursors: () => historyListRequests?.map(({ cursor }) => cursor),
  settleWorkflowHistoryRequest(index: number, workflowName?: string) {
    const request = historyListRequests?.[index]
    if (!request) throw new Error(`Missing workflow history request ${index}`)
    if (workflowName === undefined) request.reject(new Error("Outdated history request"))
    else request.resolve({
      runs: [{ ...run, workflowName, agentCount: 0 }],
      nextCursor: request.cursor === null ? "next" : null
    })
  },
  renderWorkflowPhaseFixture,
  renderHistoricalWorkflowPhaseFixture() {
    const phaseRun = workflowRunViewFromPersisted(historicalRun)
    const cards = new Map<string, CompletedWorkflowCard>()
    rememberCompletedWorkflowCard(cards, "historical-call", phaseRun)
    mode = "historical-phase"
    workflowRunReads = 0
    deferWorkflowRunRead = true
    workflowPhaseRun = undefined
    Object.assign(window, { workflowPhaseRun })
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
    setCompactToolDisplay(true)
    const store = useAppStore.getState()
    store.closeWorkflowAgentFocusView()
    void store.selectThread("history-thread")
    root.render(<WorkflowPhaseFixture phaseRun={phaseRun} completedCard={cards.get(phaseRun.runId)} onOpen={() => undefined} />)
  },
  renderWorkflowResourceFixture: () => renderWorkflowPhaseFixture(0, 1, "completed", undefined, true),
  getAuxiliaryCreations: () => auxiliaryCreations,
  pauseAuxiliaryCreation: () => { pauseAuxiliaryCreation = true },
  openAuxiliaryFile: () => emitOpenResourcePreview({
    threadId: "btw-history-thread-1", filePath: `${fixtureWorkspace}/docs/guide.md`, workspacePathKind: "absolute"
  }),
  prepareAuxiliaryFile: (name = "guide.md") => {
    const request = createOpenResourcePreviewDetail({
      threadId: "btw-history-thread-1", filePath: `${fixtureWorkspace}/docs/${name}`, workspacePathKind: "absolute"
    })
    return () => emitOpenResourcePreview(request, SIDE_TAB_PREVIEW_EVENT)
  },
  resumeAuxiliaryCreation: () => {
    resolveAuxiliaryCreation?.()
    resolveAuxiliaryCreation = undefined
  },
  workflowBrowserDiagnostics: workflowBrowser.diagnostics,
  requestWorkflowNativeBrowser: (threadId: string, width?: Pick<BrowserPanelRequest, "panelWidth" | "restoreDefaultPanelWidth">) =>
    workflowBrowser.requestPanel({ threadId, ...width }),
  requestWorkflowNativeBrowserClose: workflowBrowser.requestClose,
  getWorkflowBrowserThread: () => {
    const focus = useAppStore.getState().workflowAgentFocusView
    return focus?.kind === "new-tab" && focus.resource === "browser" ? focus.browserThreadId : undefined
  },
  setWorkflowRightModule: useAppStore.getState().setRightModule,
  getWorkflowRightModule: () => useAppStore.getState().rightModule,
  requestWorkflowResourceBrowser: (ownerThreadId: string, browserUrl: string) =>
    openResourcePanelOverlay("browser", { ownerThreadId, browserUrl }),
  requestWorkflowResourceGit: (ownerThreadId: string) => openResourcePanelOverlay("git", { ownerThreadId }),
  markWorkflowGitChangeNotice: () => useAppStore.setState({
    gitChangeNoticeEnabled: true,
    gitWorkspaceByThread: { "history-thread": true },
    gitChangeNoticePendingByThread: { "history-thread": true }
  }),
  reportWorkflowFilesChanged: (...threadIds: string[]) => {
    for (const listener of workspaceFileListeners) listener({ threadIds, workspacePath: fixtureWorkspace, changeType: "file" })
    return useAppStore.getState().gitChangeNoticePendingByThread
  },
  openWorkflowCoveringPreview: () => openResourcePanelOverlay("preview", {
    ownerThreadId: "history-thread", inlinePreview: { title: "覆盖浏览器的文档", content: "# 文档内容" }
  }),
  renderWorkflowCardSplitFixture: (sideFull: boolean, reviewHistory: boolean | "compact" = false) =>
    renderWorkflowPhaseFixture(0, 100, "completed", sideFull ? "side-full" : "thread", undefined, reviewHistory),
  renderProjectWorkflowReviewFixture: () => renderWorkflowPhaseFixture(0, 100, "completed", "harness", undefined, true),
  leaveProjectWhileReviewArrives: () => {
    useAppStore.setState({ mainView: "thread" })
    emitOpenResourcePreview({
      threadId: "history-thread", filePath: reviewFile.path, workspacePathKind: "relative",
      turnFile: { turn: reviewedTurns[0].turnId, id: reviewFile.id }
    })
  },
  prepareWorkflowEditReview: () => {
    const request = createOpenResourcePreviewDetail({
      threadId: "history-thread",
      filePath: reviewFile.path,
      workspacePathKind: "relative",
      turnFile: { turn: reviewedTurns[0].turnId, id: reviewFile.id, edit: { messageId: "edit-message", callId: "edit-call" } }
    })
    return () => emitOpenResourcePreview(request)
  },
  startWorkspaceFixtureEdit: () => updateWorkspaceFixtureStream({ ...workspaceFixtureStream, isLoading: true }),
  finishWorkspaceFixtureEdit: (path: string, content: string) => {
    fixtureFiles.set(path, content)
    const id = `workspace-edit-${++workspaceEditCount}`
    updateWorkspaceFixtureStream({ isLoading: false, messages: [
      { id, role: "assistant", tool_calls: [{ id, name: "edit_file", args: { path } }] },
      { role: "tool", tool_call_id: id }
    ] })
  },
  getWorkflowRunReads: () => workflowRunReads,
  getLookupPageReads: () => lookupPageReads,
  startPagedWorkflowLookup: (exceedBudget = false) => {
    lookupPageReads = 0
    markWorkspaceFilesStale("history-thread", fixtureWorkspace)
    Object.assign(window.api.workspace, {
      fileScanOpen: async () => ({ success: true, scanId: "filename-search", workspacePath: fixtureWorkspace }),
      fileScanNext: async (_scan: string, _thread: string, cursor?: string) => {
        lookupPageReads++
        if (!cursor) return { success: true, files: [{ path: "/old-guide.md" }], done: false, truncated: true, continuation: "empty" }
        if (exceedBudget) return { success: true, files: [], done: false, truncated: true, continuation: "next" }
        if (cursor === "empty") return { success: true, files: [], done: false, truncated: true, continuation: "nested" }
        return { success: true, files: workspaceFiles, done: true }
      },
      fileScanCancel: async () => ({ success: true })
    })
  },
  getWorkflowPreviewReads: () => previewReads,
  deferNextWorkflowRunRead: () => { deferWorkflowRunRead = true },
  finishWorkflowPhaseFixtureWithDeferredRead() {
    if (!workflowPhaseRun) return
    deferWorkflowRunRead = true
    workflowPhaseRun = { ...workflowPhaseRun, status: "completed" }
    Object.assign(window, { workflowPhaseRun })
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  },
  finishDeferredWorkflowRunRead() {
    resolveWorkflowRunRead?.()
    resolveWorkflowRunRead = undefined
  },
  changeWorkflowPhaseWorkspace(workflowPhaseWorkspace: string) {
    Object.assign(window, { workflowPhaseWorkspace })
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  },
  prepareWorkflowAgentSidecar(reply: string) {
    pagedAgentMessages = [{ id: ["AIMessage"], kwargs: { id: "attempt-reply", content: reply } }]
    agentSidecarRunStartedAtMs = workflowPhaseRun?.startedAtMs
  },
  resumeWorkflowPhaseFixtureWithNewAgent(label: string) {
    if (!workflowPhaseRun) throw new Error("No active workflow fixture")
    workflowPhaseRun = {
      ...workflowPhaseRun,
      resumed: true,
      startedAtMs: workflowPhaseRun.startedAtMs + 10_000,
      agents: workflowPhaseRun.agents.map((agent) => agent.agentIndex === 1 ? { ...agent, label } : agent)
    }
    Object.assign(window, { workflowPhaseRun })
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  },
  showWorkflowAgentPlainReply() {
    useAppStore.getState().setWorkflowAgentFocusSnapshot([
      { id: ["HumanMessage"], kwargs: { id: "plain-question", content: "核对历史标记" } },
      { id: ["AIMessage"], kwargs: { id: "plain-answer", content: "历史标记已核对" } }
    ])
  },
  showWorkflowAgentFileTools() {
    useAppStore.getState().setWorkflowAgentFocusSnapshot([
      { id: ["AIMessage"], kwargs: { id: "read-note", tool_calls: [
        { id: "note", name: "read_file", args: { path: `${fixtureWorkspace}/docs/note.md` } },
        { id: "guide", name: "read_file", args: { path: "docs/guide.md" } },
        { id: "outside", name: "read_file", args: { path: "/other-workspace/outside.md" } },
        { id: "traversal", name: "read_file", args: { path: `${fixtureWorkspace}/../other-workspace/traversal.md` } }
      ] } },
      { id: ["ToolMessage"], kwargs: { tool_call_id: "note", content: "Note" } },
      { id: ["ToolMessage"], kwargs: { tool_call_id: "guide", content: "Guide" } },
      { id: ["ToolMessage"], kwargs: { tool_call_id: "outside", content: "Outside" } },
      { id: ["ToolMessage"], kwargs: { tool_call_id: "traversal", content: "Traversal" } }
    ])
  },
  preparePagedWorkflowAgentFileTools() {
    pagedAgentMessages = Array.from({ length: 280 }, (_, index) => ({
      id: ["AIMessage"], kwargs: { id: `agent-page-${index}`, content: `Agent transcript row ${index}` }
    }))
    pagedAgentMessages.splice(36, 0,
      { id: ["AIMessage"], kwargs: { id: "read-older-note", tool_calls: [
        { id: "older-note", name: "read_file", args: { path: `${fixtureWorkspace}/older-note.md` } }
      ] } },
      { id: ["ToolMessage"], kwargs: { tool_call_id: "older-note", content: "Older note" } }
    )
  },
  completeWorkflowPhaseFixtureAgent(agentIndex: number) {
    if (!workflowPhaseRun) return
    workflowPhaseRun = {
      ...workflowPhaseRun,
      agents: workflowPhaseRun.agents.map((agent) => agent.agentIndex === agentIndex
        ? { ...agent, status: "completed" } : agent)
    }
    Object.assign(window, { workflowPhaseRun })
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  },
  getWorkflowAgentFocus: () => {
    const focus = useAppStore.getState().workflowAgentFocusView
    if (!focus || focus.kind !== undefined) return null
    const { threadId, runId, agentIndex, label, status } = focus
    return { threadId, runId, agentIndex, label, status }
  },
  getWorkflowAgentReads: () => agentReads,
  getActiveWorkflowAgentStreams: () => [...activeAgentStreams],
  renderWorkflowHistoryOwner(compact: boolean) {
    root.render(
      <main data-history-owner={compact ? "compact" : "classic"}>
        <WorkflowHistoryButton threadId="history-thread" onOpen={compact ? () => undefined : undefined} />
      </main>
    )
  },
  setWorkflowHistoryResponse: (next: Mode) => {
    mode = next
  }
})
renderWorkflowHistoryFixture("worktree-error")
