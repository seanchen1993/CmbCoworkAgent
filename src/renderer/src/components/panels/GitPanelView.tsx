import { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react"
import {
  ChevronRight,
  ChevronDown,
  AlertCircle,
  Undo2,
  GitBranch,
  GitCommit,
  ShieldCheck,
  TriangleAlert,
  Folder,
  FolderOpen,
  CheckCircle2,
  RefreshCw,
  ArrowDown,
  Loader2,
  Upload,
  GitCompareArrows,
  EyeOff
} from "lucide-react"
import { cn } from "@/lib/utils"
import { DiffDisplay } from "@/components/chat/DiffDisplay"
import { getGitPanelChangePresentation } from "@/lib/git-panel-change-presentation"
import { GitPanelChangeBadge } from "./GitPanelChangeBadge"
import {
  getGitPanelFileOperationPaths,
  type GitPanelFileDiffSummary,
  type GitPanelFileStatus
} from "../../../../shared/git-panel-change-metadata"
import { isBinaryFile } from "@/lib/file-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { OpenInIdeButton } from "@/components/ui/open-in-ide-button"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { toast } from "sonner"
import { GitCommitDialog } from "./GitCommitDialog"
import { GitMultiRepositoryCommitDialog, type MultiRepositoryCommitDraft } from "./GitMultiRepositoryCommitDialog"
import type { CommitType } from "./GitCommitDialog"
import { GitPanelRepositoryPicker } from "./GitPanelRepositoryPicker"
import type {
  GitPanelDiffRepository as GitRepositoryInfo, GitPanelOperationOptions, GitPanelRepository, GitPanelSnapshot
} from "../../../../shared/git-panel-repository"
import { runInteractiveGitPush } from "@/lib/git-push-interaction"
import { GitPushDialog } from "./GitPushDialog"
import { GitRejectDialog, type GitRejectFile } from "./GitRejectDialog"
import {
  buildGitPanelFileTree,
  flattenGitPanelFileTree,
  type GitPanelFileTreeRow,
  type GitPanelTreeFile
} from "./git-panel-file-tree"
import { insertLog } from "../../../js/mmjUtils"
import type { ThreadGitContext } from "@/lib/thread-context"
import type { GitCommitHistoryRecord } from "../../../../shared/git-commit-history"
import type { TaskCardItem } from "../../../../shared/task-card-types"
import { useWorkspaceTaskCard } from "@/components/git/use-workspace-task-card"
import { useAppStore } from "@/lib/store"
import { GIT_BRANCH_REFRESH_EVENT, type GitBranchSwitched } from "../../../../shared/git-branches"
import { WORKSPACE_WATCH_DEBOUNCE_MS } from "../../../../shared/workspace-files-changed"
import { isSameGitWorkspacePath } from "../../../../shared/workspace-path"
import {
  getPendingGitCheckoutRoots,
  pendingGitCheckouts,
  subscribeGitCheckouts,
  worktreeRootKey
} from "@/lib/pending-git-checkouts"

const PANEL_REFRESH_DEBOUNCE_MS = 120

const COMMIT_TYPE_VALUES = new Set<string>([
  "fix",
  "feat",
  "refactor",
  "docs",
  "style",
  "test",
  "chore"
])

function isDiffUnsupportedFile(filePath: string): boolean {
  const fileName = filePath.split(/[\\/]/).pop() || filePath
  return isBinaryFile(fileName)
}

function panelWriteSnapshot(state?: GitPanelSnapshot | null): GitPanelSnapshot {
  return { panelBindingVersion: state?.panelBindingVersion, panelRevision: state?.panelRevision }
}

type GitPanelMetaState = GitPanelSnapshot & {
  panelCardNumber?: string
  repositoryRoots?: string[]
  success: boolean
  isWorktree: boolean
  isGitRepo?: boolean
  taskId: string
  changedFilesTotal?: number
  hasPendingDiff: boolean
  hasPushableCommit: boolean
  pendingCommits?: Array<{ hash: string; message: string; date: string }>
  trackedFiles?: string[]
  worktreeBranch?: string | null
  error?: string
}

type CheckoutRoot = string | null

function createOperationScope() {
  return {
    checkoutRevision: 0,
    checkoutRevisions: new Map<CheckoutRoot, number>(),
    diffPendingRoots: new Set<CheckoutRoot>()
  }
}

function hasCheckoutRefresh(
  roots: ReadonlySet<CheckoutRoot>,
  repository?: GitRepositoryInfo | null
): boolean {
  return repository
    ? roots.has(null) || roots.has(worktreeRootKey(repository.gitRoot))
    : roots.size > 0
}

type GitPanelDiffState = GitPanelSnapshot & {
  commitPreviewTarget?: { branch: string }
  success: boolean
  isWorktree: boolean
  isGitRepo?: boolean
  taskId: string
  repositories?: GitRepositoryInfo[]
  files: GitPanelFileDiffSummary[]
  changedFilesTotal?: number
  omittedFileCount?: number
  skippedDirs?: string[]
  totals: { additions: number; deletions: number; fileCount: number }
  hasPendingDiff: boolean
  suggestedCommitMessage?: string
  error?: string
}

type GitPanelDiffFile = GitPanelDiffState["files"][number]
type GitPanelTreeDiffFile = GitPanelDiffFile & GitPanelTreeFile
type RejectSnapshot = GitPanelSnapshot & { repositories?: GitRepositoryInfo[] }
type ReviewedRejectFile = GitPanelDiffFile & GitPanelSnapshot & { repository: GitRepositoryInfo | null }

function reviewedRejectSnapshot(state: RejectSnapshot | null, repo: GitRepositoryInfo | null) {
  const selected = state?.panelRevision ? state : state?.repositories?.find(item => item.path === repo?.path)
  return panelWriteSnapshot(selected)
}

function rejectListRevision(state: RejectSnapshot | null, repo: GitRepositoryInfo | null) {
  const snapshot = reviewedRejectSnapshot(state, repo)
  if (snapshot.panelRevision) return JSON.stringify(snapshot)
  return JSON.stringify(state?.repositories?.map(item => [item.path, item.panelRevision]))
}

const GIT_REJECT_DIALOG_FILE_LIMIT = 10_000
const ALL_REPOSITORIES_VALUE = "__all__"
const WORKSPACE_REPOSITORY_KEY = "__workspace__"

function normalizePanelPath(filePath: string): string {
  return String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
}

function getRepositoryPrefix(repo: GitRepositoryInfo): string {
  return normalizePanelPath(repo.displayPath)
}

function isFileInRepository(filePath: string, repo: GitRepositoryInfo): boolean {
  const normalizedFile = normalizePanelPath(filePath)
  const prefix = getRepositoryPrefix(repo)
  return normalizedFile === prefix || normalizedFile.startsWith(`${prefix}/`)
}

function getFileRepository(
  filePath: string,
  repositories: GitRepositoryInfo[]
): GitRepositoryInfo | null {
  const sorted = [...repositories].sort(
    (a, b) => getRepositoryPrefix(b).length - getRepositoryPrefix(a).length
  )
  return sorted.find((repo) => isFileInRepository(filePath, repo)) ?? null
}

function stripRepositoryPrefix(filePath: string, repo: GitRepositoryInfo): string {
  const normalizedFile = normalizePanelPath(filePath)
  const prefix = getRepositoryPrefix(repo)
  if (normalizedFile === prefix) return ""
  if (normalizedFile.startsWith(`${prefix}/`)) {
    return normalizedFile.slice(prefix.length + 1)
  }
  return normalizedFile
}

function getRepositoryFileDisplayPath(filePath: string, repo?: GitRepositoryInfo | null): string {
  return repo ? stripRepositoryPrefix(filePath, repo) : filePath
}

function canShowGitignoreAction(filePath: string, status?: GitPanelFileStatus): boolean {
  if (status !== "added" && status !== "untracked") return false
  const fileName = normalizePanelPath(filePath).split("/").pop()
  return fileName !== ".gitignore"
}

function GitPanelFileButton({
  file,
  repository,
  name,
  expanded,
  onToggle
}: {
  file: GitPanelDiffFile
  repository?: GitRepositoryInfo | null
  name: string
  expanded: boolean
  onToggle: (path: string) => void
}): React.JSX.Element {
  const change = getGitPanelChangePresentation(file)
  const path = getRepositoryFileDisplayPath(file.path, repository)
  const previousPath = change.pathChange && file.previousPath
    ? getRepositoryFileDisplayPath(file.previousPath, repository)
    : undefined
  const description = [change.label, change.detail, previousPath && `${previousPath} → ${path}`]
    .filter(Boolean).join(" · ")
  return (
    <button
      type="button"
      aria-pressed={expanded}
      aria-label={`查看 ${path} 的 diff`}
      aria-description={description}
      title={previousPath ? description : `${path} · ${description}`}
      onClick={() => onToggle(file.path)}
      className={cn(
        "flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-1 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        change.shortLabel && "@container/file",
        expanded && "bg-blue-500/10"
      )}
    >
      <span className="min-w-0 flex-1 truncate font-mono font-semibold">{name}</span>
      <GitPanelChangeBadge change={change} compact />
    </button>
  )
}

function makeDirectoryCollapseKey(repositoryKey: string, directoryId: string): string {
  return `${repositoryKey}::${directoryId}`
}

function getCollapsedDirectoryIds(
  repositoryKey: string,
  collapsedDirectoryPaths: ReadonlySet<string>
): Set<string> {
  const prefix = `${repositoryKey}::`
  return new Set(
    [...collapsedDirectoryPaths]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
  )
}

function TreeSelectionCheckbox({
  checked,
  indeterminate,
  ariaLabel,
  onChange
}: {
  checked: boolean
  indeterminate?: boolean
  ariaLabel: string
  onChange: () => void
}): React.JSX.Element {
  const ref = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = Boolean(indeterminate)
    }
  }, [indeterminate])

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      aria-label={ariaLabel}
      aria-checked={indeterminate ? "mixed" : checked}
      onChange={onChange}
      onClick={(event) => event.stopPropagation()}
      className="size-3.5 shrink-0 accent-blue-600"
    />
  )
}

/**
 * 根据 thread context 中已经恢复出的 Git 信息，构造 GitPanel 的首屏 meta 状态。
 *
 * 这里生成的是“轻量初始状态”：只用于让 header 立即显示仓库/worktree/分支信息。
 * changed files、pending commits、pushability、diff 等实时数据仍由后台的
 * `getGitPanelMeta` / `getGitPanelDiffs` 请求覆盖。
 */
function createInitialMetaState(
  threadId: string,
  gitContext?: ThreadGitContext | null
): GitPanelMetaState | null {
  if (
    !gitContext ||
    (gitContext.isGitRepo === undefined &&
      gitContext.isWorktree === undefined &&
      !gitContext.branch)
  ) {
    return null
  }

  return {
    success: gitContext.isGitRepo !== false,
    isGitRepo: gitContext.isGitRepo,
    isWorktree: Boolean(gitContext.isWorktree),
    taskId: threadId,
    hasPendingDiff: false,
    hasPushableCommit: false,
    pendingCommits: [],
    trackedFiles: [],
    worktreeBranch: gitContext.branch ?? null
  }
}

function formatGitPanelErrorMessage(message: string): string {
  const normalized = message.toLowerCase()
  if (normalized.includes("cannot pull with rebase") && normalized.includes("unstaged changes")) {
    const repositoryMatch = message.match(/(?:^|\n)([^:\n]+):\s*error:\s*cannot pull with rebase/i)
    const repositoryName = repositoryMatch?.[1]?.trim()
    const target =
      repositoryName && repositoryName !== "error" ? `「${repositoryName}」` : "当前仓库"
    return `${target}存在未提交的本地改动，无法拉取远端代码。请先提交改动，或手动暂存（stash）后再 Pull。`
  }
  return message
}

interface GitPanelViewProps {
  threadId: string
  workspacePath: string | null
  initialGitContext?: ThreadGitContext | null
  onOpenFileFolder?: (filePath: string, repositoryPath?: string) => void
}

export function GitPanelView(props: GitPanelViewProps): React.JSX.Element {
  return <TaskGitPanel key={JSON.stringify([props.threadId, props.workspacePath])} {...props} />
}

function TaskGitPanel(props: GitPanelViewProps): React.JSX.Element {
  const { threadId } = props
  const [catalog, setCatalog] = useState<GitPanelRepository[]>([])
  const [catalogError, setCatalogError] = useState("")
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [allRepositoriesOpen, setAllRepositoriesOpen] = useState(false)
  const [bindingRevision, setBindingRevision] = useState(0)
  const [multiCommit, setMultiCommit] = useState<MultiRepositoryCommitDraft | null>(null)
  const [commitRevision, setCommitRevision] = useState(0)
  const request = useRef(0)

  const reloadCatalog = useCallback(() => {
    if (!threadId || !window.api.workspace.listGitPanelRepositories) return
    const id = ++request.current
    window.api.workspace.listGitPanelRepositories(threadId).then((repositories) => {
      if (request.current !== id) return
      setCatalog(repositories)
      setCatalogError("")
      setSelectedPath((path) => repositories.some((repository) => repository.path === path) ? path : null)
    }).catch((cause: unknown) => {
      if (request.current !== id) return
      setCatalog((repositories) => repositories.filter((repository) => repository.source === "workspace"))
      setCatalogError(cause instanceof Error ? cause.message : "无法读取授权仓库")
    })
  }, [threadId])

  useEffect(() => {
    reloadCatalog()
    const unsubscribe = window.api.taskCommitBinding?.onChanged?.((changedThread) => {
      if (changedThread !== threadId) return
      setCatalog((repositories) => repositories.filter((repository) => repository.source === "workspace"))
      setBindingRevision((revision) => revision + 1)
      reloadCatalog()
    })
    window.addEventListener(GIT_BRANCH_REFRESH_EVENT, reloadCatalog)
    return () => {
      request.current++
      unsubscribe?.()
      window.removeEventListener(GIT_BRANCH_REFRESH_EVENT, reloadCatalog)
      void window.api.workspace.cancelGitPanelReads("panel").catch(() => {})
    }
  }, [reloadCatalog, threadId])

  const selected = catalog.find((repository) => repository.path === selectedPath) ??
    (catalog.length && catalog.every((repository) => repository.source === "authorized") ? catalog[0] : null)
  const select = (repository: GitPanelRepository | null) => {
    setAllRepositoriesOpen(false)
    setSelectedPath(repository?.path ?? null)
  }
  const authorized = selected?.source === "authorized" ? selected : undefined
  return (
    <div className="flex h-full min-h-0 flex-col">
      {catalogError && (
        <div role="alert" className="flex items-center gap-2 p-2 text-xs text-destructive">
          {catalogError}
          <button type="button" onClick={reloadCatalog} className="underline">重试</button>
        </div>
      )}
      {allRepositoriesOpen ? (
        <GitMultiRepositoryCommitDialog
          threadId={threadId} workspacePath={props.workspacePath} catalog={catalog}
          bindingRevision={bindingRevision}
          initialDraft={{ cardNumber: "", commitType: "", commitMessage: "", history: [] }}
          onCommitted={reloadCatalog} onRefreshCatalog={reloadCatalog}
          panelPicker={<GitPanelRepositoryPicker repositories={catalog} selected={null} allSelected
            onSelect={select} onSelectAll={() => {}} onOpen={reloadCatalog} />}
          onClose={() => setAllRepositoriesOpen(false)}
        />
      ) : <GitPanelWorkspaceView
        key={authorized ? JSON.stringify([authorized.path, authorized.branch, bindingRevision]) : "workspace"}
        {...props}
        workspacePath={authorized?.path ?? props.workspacePath}
        authorizedRepository={authorized}
        catalog={catalog}
        onOpenMultiCommit={setMultiCommit}
        commitRevision={commitRevision}
        onSelectAll={() => setAllRepositoriesOpen(true)}
        onReloadCatalog={reloadCatalog}
        onSelectRepository={select}
        initialRepositoryPath={authorized ? undefined : selected?.path}
      />}
      {multiCommit && <GitMultiRepositoryCommitDialog
        threadId={threadId} workspacePath={props.workspacePath} catalog={catalog}
        bindingRevision={bindingRevision} initialDraft={multiCommit}
        onClose={() => setMultiCommit(null)} onCommitted={() => {
          setCommitRevision(revision => revision + 1)
          reloadCatalog()
        }}
      />}
    </div>
  )
}

function GitPanelWorkspaceView({
  threadId,
  workspacePath,
  initialGitContext,
  authorizedRepository,
  onOpenFileFolder,
  catalog,
  onReloadCatalog,
  onOpenMultiCommit,
  commitRevision,
  onSelectAll,
  onSelectRepository,
  initialRepositoryPath
}: GitPanelViewProps & {
  catalog: GitPanelRepository[]
  onReloadCatalog: () => void
  onOpenMultiCommit: (draft: MultiRepositoryCommitDraft) => void
  commitRevision: number
  onSelectAll: () => void
  onSelectRepository: (repository: GitPanelRepository | null) => void
  initialRepositoryPath?: string
  authorizedRepository?: GitPanelRepository
}): React.JSX.Element {
  const authorizedPath = authorizedRepository?.path
  const readTarget = useCallback((repo?: GitRepositoryInfo | null) => {
    if (authorizedPath) return { worktreePath: authorizedPath, panelRepository: true as const }
    return repo ? { worktreePath: repo.path } : undefined
  }, [authorizedPath])
  const writeTarget = useCallback((repo?: GitRepositoryInfo | null, state?: GitPanelSnapshot | null): GitPanelOperationOptions | undefined => {
    const target = readTarget(repo)
    if (!authorizedPath) return target
    if (!state?.panelBindingVersion || !state.panelRevision) {
      throw new Error("请刷新 Git 面板，重新确认目标仓库后再操作")
    }
    return { ...target, panelBindingVersion: state.panelBindingVersion, panelRevision: state.panelRevision }
  }, [authorizedPath, readTarget])
  const rejectTarget = useCallback((repo: GitRepositoryInfo | null, snapshot: GitPanelSnapshot) => {
    if (!snapshot.panelRevision) throw new Error("请刷新 Git 面板并重新确认回退文件")
    return {
      ...writeTarget(repo, snapshot),
      panelRevision: snapshot.panelRevision,
      repositoryRelativePaths: true
    }
  }, [writeTarget])
  const commitSnapshot = useRef<GitPanelSnapshot & { branch?: string }>({})
  const commitRepositorySnapshots = useRef(new Map<string, GitRepositoryInfo>())
  const [reviewedCommitFiles, setReviewedCommitFiles] = useState<GitPanelDiffFile[]>([])
  const rejectSnapshot = useRef<RejectSnapshot | null>(null)
  const rejectRepositoryPath = useRef<string | null>(null)
  const showCustomizeView = useAppStore((state) => state.showCustomizeView)
  const metaRequestIdRef = useRef(0)
  const diffRequestIdRef = useRef(0)
  const fileDiffRequestIdRef = useRef(0)
  const activeThreadIdRef = useRef(threadId)
  const pendingBranchRoots = useRef(new Map<string, GitBranchSwitched>())
  const panelRootsRef = useRef<string[] | undefined>(undefined)
  const operationScope = useRef(createOperationScope())
  const [checkoutRefreshRoots, setCheckoutRefreshRoots] = useState<ReadonlySet<CheckoutRoot>>(() => new Set())
  const activePush = useRef<AbortController | null>(null)
  const rejectInFlightRef = useRef(false)
  const suppressFileChangeRefreshUntilRef = useRef(0)
  const rejectDialogRequestIdRef = useRef(0)
  const pushMetaRequestIdRef = useRef(0)
  const commitMetaRequestIdRef = useRef(0)
  const [metaLoading, setMetaLoading] = useState(true)
  const [diffLoading, setDiffLoading] = useState(true)
  const [running, setRunning] = useState<"commit" | "push" | "reject" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitAction, setSubmitAction] = useState<"commit" | "push" | null>(null)
  const [rejectDialogOpen, setRejectDialogOpen] = useState(false)
  const [rejectDialogFiles, setRejectDialogFiles] = useState<GitRejectFile[]>([])
  const [rejectDialogOmittedFileCount, setRejectDialogOmittedFileCount] = useState(0)
  const [rejectDialogLoading, setRejectDialogLoading] = useState(false)
  const [rejectDialogSelectionSeed, setRejectDialogSelectionSeed] = useState(0)
  const { handleCardNumberChange: persistWorkspaceCardChange, persistNow: persistWorkspaceCard } =
    useWorkspaceTaskCard(authorizedPath ? null : workspacePath)
  const [commitCardNumber, setCommitCardNumber] = useState("")
  const [commitType, setCommitType] = useState<CommitType | "">("")
  const [commitMessage, setCommitMessage] = useState("")
  const [commitHistory, setCommitHistory] = useState<GitCommitHistoryRecord[]>([])
  const [expandedFilePath, setExpandedFilePath] = useState<string | null>(null)
  const [selectedFilePaths, setSelectedFilePaths] = useState<Set<string>>(new Set())
  const [collapsedRepositoryPaths, setCollapsedRepositoryPaths] = useState<Set<string>>(new Set())
  const [collapsedDirectoryPaths, setCollapsedDirectoryPaths] = useState<Set<string>>(new Set())
  const initialSelection = useRef(initialRepositoryPath ?? ALL_REPOSITORIES_VALUE)
  const [activeRepositoryPath, setActiveRepositoryPath] = useState(initialSelection.current)
  const [commitRepositoryPath, setCommitRepositoryPath] = useState<string | null>(null)
  // 单文件 diff 缓存：只保留当前展开文件的 diff 内容，展开新文件时清除旧缓存
  const [currentFileDiff, setCurrentFileDiff] = useState<string | null>(null)
  const [diffLoadingPath, setDiffLoadingPath] = useState<string | null>(null)
  const [diffFileError, setDiffFileError] = useState<string | null>(null)
  const diffLoadingPathRef = useRef<string | null>(null)
  const pendingRefreshRef = useRef<{ meta: boolean; diff: boolean } | null>(null)
  const fileRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadedDiffPathRef = useRef<string | null>(null)
  const [diffReloadVersion, setDiffReloadVersion] = useState(0)
  const [revertingFilePath, setRevertingFilePath] = useState<string | null>(null)
  const [ignoringPath, setIgnoringPath] = useState<string | null>(null)
  const [pendingRevertFile, setPendingRevertFile] = useState<ReviewedRejectFile | null>(null)
  const [pulling, setPulling] = useState(false)
  const selectionScopeRef = useRef(ALL_REPOSITORIES_VALUE)
  const initialMetaState = useMemo(
    () => createInitialMetaState(
      threadId,
      initialGitContext?.workspacePath === workspacePath ? initialGitContext : null
    ),
    [threadId, initialGitContext, workspacePath]
  )
  const [metaState, setMetaState] = useState<GitPanelMetaState | null>(initialMetaState)
  const [diffState, setDiffState] = useState<GitPanelDiffState | null>(null)
  const [pushMetaState, setPushMetaState] = useState<GitPanelMetaState | null>(null)
  const [pushMetaLoading, setPushMetaLoading] = useState(false)
  const [commitMetaState, setCommitMetaState] = useState<GitPanelMetaState | null>(null)
  const [commitMetaLoading, setCommitMetaLoading] = useState(false)

  useEffect(() => {
    metaRequestIdRef.current += 1
    diffRequestIdRef.current += 1
    fileDiffRequestIdRef.current += 1
    setMetaState(initialMetaState)
    setDiffState(null)
    setMetaLoading(true)
    setDiffLoading(true)
    setError(null)
    setSubmitAction(null)
    setRejectDialogOpen(false)
    setRejectDialogFiles([])
    setRejectDialogOmittedFileCount(0)
    setRejectDialogLoading(false)
    setRejectDialogSelectionSeed(0)
    rejectDialogRequestIdRef.current += 1
    pushMetaRequestIdRef.current += 1
    commitMetaRequestIdRef.current += 1
    rejectInFlightRef.current = false
    suppressFileChangeRefreshUntilRef.current = 0
    setCommitHistory([])
    setCommitRepositoryPath(null)
    setCommitMetaState(null)
    setCommitMetaLoading(false)
    setExpandedFilePath(null)
    setSelectedFilePaths(new Set())
    setCollapsedRepositoryPaths(new Set())
    setCollapsedDirectoryPaths(new Set())
    setActiveRepositoryPath(initialSelection.current)
    selectionScopeRef.current = ALL_REPOSITORIES_VALUE
    setCurrentFileDiff(null)
    setDiffLoadingPath(null)
    setDiffFileError(null)
    diffLoadingPathRef.current = null
    pendingRefreshRef.current = null
    loadedDiffPathRef.current = null
    setDiffReloadVersion(0)
    setPendingRevertFile(null)
    setPushMetaState(null)
    setPushMetaLoading(false)
  }, [threadId, initialMetaState])

  useLayoutEffect(() => {
    activeThreadIdRef.current = threadId
    return () => {
      // Old IPC responses can arrive before the replacement's passive effects.
      operationScope.current = createOperationScope()
      activeThreadIdRef.current = ""
      pendingRefreshRef.current = null
      if (fileRefreshTimerRef.current) clearTimeout(fileRefreshTimerRef.current)
      fileRefreshTimerRef.current = null
      metaRequestIdRef.current += 1
      diffRequestIdRef.current += 1
      fileDiffRequestIdRef.current += 1
      rejectDialogRequestIdRef.current += 1
      pushMetaRequestIdRef.current += 1
      commitMetaRequestIdRef.current += 1
    }
  }, [threadId])

  const showToast = useCallback((text: string, variant: "success" | "error" = "success"): void => {
    const displayText = variant === "error" ? formatGitPanelErrorMessage(text) : text
    if (variant === "success") {
      toast.success(displayText)
      return
    }
    toast.error(displayText)
  }, [])

  const refresh = useCallback(
    async (options?: { meta?: boolean; diff?: boolean }) => {
      if (!threadId || activeThreadIdRef.current !== threadId) return
      const pendingRefresh = pendingRefreshRef.current
      const shouldRefreshMeta = Boolean((options?.meta ?? false) || pendingRefresh?.meta)
      const shouldRefreshDiff = Boolean((options?.diff ?? true) || pendingRefresh?.diff)
      if (!shouldRefreshMeta && !shouldRefreshDiff) return
      if (fileRefreshTimerRef.current) {
        clearTimeout(fileRefreshTimerRef.current)
        fileRefreshTimerRef.current = null
      }
      // 设置覆盖期间只合并查询需求，返回后补刷新；继续接收共享文件通知。
      if (useAppStore.getState().showCustomizeView || diffLoadingPathRef.current) {
        pendingRefreshRef.current = { meta: shouldRefreshMeta, diff: shouldRefreshDiff }
        return
      }
      pendingRefreshRef.current = null

      const scope = operationScope.current
      let toastShown = false
      setError(null)

      const reportRefreshError = (message: string): void => {
        setError((prev) => prev ?? message)
        if (!toastShown) {
          toastShown = true
          showToast(message, "error")
        }
      }

      const tasks: Promise<void>[] = []

      if (shouldRefreshMeta) {
        const requestId = ++metaRequestIdRef.current
        setMetaState((prev) => (prev ? { ...prev, error: undefined } : prev))
        setMetaLoading(true)
        tasks.push(
          (async () => {
            try {
              const nextMeta = await window.api.workspace.getGitPanelMeta(
                threadId, {
                  ...readTarget(),
                  refreshHead: Boolean(authorizedPath || scope.diffPendingRoots.size),
                  includePushability: authorizedPath ? false : undefined
                }
              )
              if (requestId !== metaRequestIdRef.current) return
              panelRootsRef.current = nextMeta.repositoryRoots
              setMetaState(nextMeta)
            } catch (e) {
              if (requestId !== metaRequestIdRef.current) return
              reportRefreshError(e instanceof Error ? e.message : "加载 Git 仓库信息失败")
            } finally {
              if (requestId === metaRequestIdRef.current) {
                setMetaLoading(false)
              }
            }
          })()
        )
      }

      if (shouldRefreshDiff) {
        const requestId = ++diffRequestIdRef.current
        setDiffState((prev) => (prev ? { ...prev, error: undefined } : prev))
        setDiffLoading(true)
        tasks.push(
          (async () => {
            try {
              const nextDiff = await window.api.workspace.getGitPanelDiffs(threadId, {
                ...readTarget(),
                includePanelRevision: !authorizedPath,
                includeDiffs: false,
                includeChangedFiles: false,
                statusUntrackedMode: "normal"
              })
              if (requestId !== diffRequestIdRef.current || operationScope.current !== scope) return
              if (scope.diffPendingRoots.size && nextDiff.success) {
                scope.diffPendingRoots.clear()
                setCheckoutRefreshRoots(new Set())
              }
              setDiffState(nextDiff)
              fileDiffRequestIdRef.current++
              setCurrentFileDiff(null)
              setDiffLoadingPath(null)
              setDiffFileError(null)
              diffLoadingPathRef.current = null
              loadedDiffPathRef.current = null
              setDiffReloadVersion((version) => version + 1)
            } catch (e) {
              if (requestId !== diffRequestIdRef.current) return
              reportRefreshError(e instanceof Error ? e.message : "加载 Git 文件变更失败")
            } finally {
              if (requestId === diffRequestIdRef.current) {
                setDiffLoading(false)
              }
            }
          })()
        )
      }

      await Promise.allSettled(tasks)
    },
    [threadId, showToast, readTarget, authorizedPath]
  )

  useEffect(() => {
    void refresh({ meta: true, diff: true })
  }, [refresh, commitRevision])

  useEffect(() => {
    if (!showCustomizeView && pendingRefreshRef.current) {
      void refresh({ meta: false, diff: false })
    }
  }, [showCustomizeView, refresh])

  const schedulePanelRefresh = useCallback((meta: boolean, delay: number): void => {
    pendingRefreshRef.current = { meta: meta || Boolean(pendingRefreshRef.current?.meta), diff: true }
    if (fileRefreshTimerRef.current) clearTimeout(fileRefreshTimerRef.current)
    fileRefreshTimerRef.current = null
    if (useAppStore.getState().showCustomizeView) return
    const timer = setTimeout(async () => {
      while (fileRefreshTimerRef.current === timer) {
        const checkout = pendingGitCheckouts(panelRootsRef.current ?? (workspacePath ? [workspacePath] : []))
        if (!checkout) break
        await checkout
      }
      if (fileRefreshTimerRef.current !== timer) return
      fileRefreshTimerRef.current = null
      void refresh({ meta: false, diff: false })
    }, delay)
    fileRefreshTimerRef.current = timer
  }, [refresh, workspacePath])

  const repositoryRoots = metaState?.taskId === threadId ? metaState.repositoryRoots : undefined
  const repositories = useMemo(() => diffState?.repositories ?? [], [diffState?.repositories])
  const pendingCheckoutRoots = useSyncExternalStore(subscribeGitCheckouts, getPendingGitCheckoutRoots)
  const panelCheckoutRoots = useMemo(
    () => (repositoryRoots ?? (repositories.length
      ? repositories.map(({ gitRoot }) => gitRoot)
      : workspacePath ? [workspacePath] : [])).map(worktreeRootKey),
    [repositories, repositoryRoots, workspacePath]
  )
  const hasPendingCheckout = useCallback(
    (roots: ReadonlySet<string>, repository?: GitRepositoryInfo | null): boolean =>
      repository ? roots.has(worktreeRootKey(repository.gitRoot)) : panelCheckoutRoots.some((root) => roots.has(root)),
    [panelCheckoutRoots]
  )
  const allowGitWrite = useCallback((repository?: GitRepositoryInfo | null): boolean => {
    if (!hasPendingCheckout(getPendingGitCheckoutRoots(), repository)) return true
    showToast("目标仓库正在切换分支，请在切换完成后重试。", "error")
    return false
  }, [hasPendingCheckout, showToast])
  const hasMultipleRepositories = repositories.length > 1
  const activeRepository = useMemo(() => {
    if (!hasMultipleRepositories || activeRepositoryPath === ALL_REPOSITORIES_VALUE) return null
    return repositories.find((repo) => repo.path === activeRepositoryPath) ?? null
  }, [activeRepositoryPath, hasMultipleRepositories, repositories])
  const unresolvedRepository = activeRepositoryPath !== ALL_REPOSITORIES_VALUE && !activeRepository
  const commitRepository = useMemo(() => {
    if (!hasMultipleRepositories || !commitRepositoryPath) return null
    return repositories.find((repo) => repo.path === commitRepositoryPath) ?? null
  }, [commitRepositoryPath, hasMultipleRepositories, repositories])
  const checkoutRefreshPending = hasCheckoutRefresh(checkoutRefreshRoots, activeRepository)
  const activeRepositoryLabel = authorizedPath ?? activeRepository?.displayPath ?? "全部仓库"
  const visibleDiffFiles = useMemo(() => {
    const files = diffState?.files ?? []
    if (!activeRepository) return files
    return files.filter((file) => isFileInRepository(file.path, activeRepository))
  }, [activeRepository, diffState?.files])
  const selectedFiles = useMemo(
    () => visibleDiffFiles.filter((file) => selectedFilePaths.has(file.path)),
    [selectedFilePaths, visibleDiffFiles]
  )

  const selectActiveRepository = useCallback((repositoryPath: string): void => {
    setActiveRepositoryPath(repositoryPath)
    pushMetaRequestIdRef.current += 1
    commitMetaRequestIdRef.current += 1
    setPushMetaState(null)
    setPushMetaLoading(false)
    setCommitMetaState(null)
    setCommitMetaLoading(false)
    setSubmitAction(null)
  }, [])

  const toRepositoryRelativePaths = useCallback(
    (filePaths: string[], repo: GitRepositoryInfo | null): string[] => {
      if (!repo) return filePaths
      return filePaths
        .map((filePath) => stripRepositoryPrefix(filePath, repo))
        .filter((filePath) => filePath.length > 0)
    },
    []
  )

  const resolveActionRepository = useCallback(
    (filePaths: string[] = []): GitRepositoryInfo | null => {
      if (!hasMultipleRepositories) return null
      if (activeRepository) return activeRepository
      const matchedRepositories = new Map<string, GitRepositoryInfo>()
      for (const filePath of filePaths) {
        const repo = getFileRepository(filePath, repositories)
        if (repo) matchedRepositories.set(repo.path, repo)
      }
      if (matchedRepositories.size === 1) {
        return Array.from(matchedRepositories.values())[0]
      }
      return null
    },
    [activeRepository, hasMultipleRepositories, repositories]
  )

  const onConfirmedCheckout = useCallback((change: GitBranchSwitched): void => {
    const scope = operationScope.current
    const root = change.gitRoot ? worktreeRootKey(change.gitRoot) : null
    scope.checkoutRevisions.set(root, ++scope.checkoutRevision)
    scope.diffPendingRoots.add(root)
    setCheckoutRefreshRoots(new Set(scope.diffPendingRoots))
    metaRequestIdRef.current++
    diffRequestIdRef.current++

    const affected = (repository?: GitRepositoryInfo | null): boolean =>
      !root || !repository || worktreeRootKey(repository.gitRoot) === root
    const cachedDiffPath = diffLoadingPathRef.current ?? loadedDiffPathRef.current
    if (affected(cachedDiffPath ? getFileRepository(cachedDiffPath, repositories) : activeRepository)) {
      fileDiffRequestIdRef.current++
      diffLoadingPathRef.current = null
      loadedDiffPathRef.current = null
      setCurrentFileDiff(null)
      setDiffLoadingPath(null)
      setDiffFileError(null)
    }
    setSelectedFilePaths((files) => {
      const remaining = [...files].filter((file) => !affected(getFileRepository(file, repositories)))
      return remaining.length === files.size ? files : new Set(remaining)
    })
    if (affected(activeRepository)) {
      rejectDialogRequestIdRef.current++
      pushMetaRequestIdRef.current++
      setRejectDialogOpen(false)
      setRejectDialogLoading(false)
      setPushMetaState(null)
      setPushMetaLoading(false)
    }
    if (affected(commitRepository)) {
      commitMetaRequestIdRef.current++
      setCommitMetaState(null)
      setCommitMetaLoading(false)
    }
    const submitRepository = submitAction === "commit" ? commitRepository : activeRepository
    if (affected(submitRepository)) setSubmitAction(null)
    setPendingRevertFile((file) =>
      file && affected(getFileRepository(file.path, repositories)) ? null : file
    )
    setMetaLoading(true)
    setDiffLoading(true)
    if (change.branch !== undefined) {
      setMetaState((meta) => meta?.repositoryRoots?.length === 1
        ? { ...meta, worktreeBranch: change.branch }
        : meta)
    }
    // A root watcher also reports this checkout. Subdirectory watchers may never see .git.
    schedulePanelRefresh(true, WORKSPACE_WATCH_DEBOUNCE_MS + PANEL_REFRESH_DEBOUNCE_MS)
  }, [activeRepository, commitRepository, repositories, schedulePanelRefresh, submitAction])

  useEffect(() => {
    // A checkout can finish after the panel starts reading HEAD but before it learns its roots.
    const pending = pendingBranchRoots.current
    if (!repositoryRoots || !pending.size) return
    for (const root of repositoryRoots) {
      const change = pending.get(worktreeRootKey(root))
      if (change) onConfirmedCheckout(change)
    }
    pending.clear()
  }, [onConfirmedCheckout, repositoryRoots])

  useEffect(() => {
    const handleBranchSwitched = (event: Event): void => {
      const detail = (event as CustomEvent<GitBranchSwitched>).detail
      if (!detail) return
      if (detail.gitRoot) {
        const changedRoot = worktreeRootKey(detail.gitRoot)
        if (!repositoryRoots) {
          pendingBranchRoots.current.set(changedRoot, detail)
          return
        }
        if (!repositoryRoots.some((root) => worktreeRootKey(root) === changedRoot)) return
      } else if (detail.workspacePath !== workspacePath) {
        return
      }
      onConfirmedCheckout(detail)
    }

    window.addEventListener(GIT_BRANCH_REFRESH_EVENT, handleBranchSwitched)
    return () => {
      window.removeEventListener(GIT_BRANCH_REFRESH_EVENT, handleBranchSwitched)
    }
  }, [onConfirmedCheckout, workspacePath, repositoryRoots])

  const workspaceFilesForRejectDialog = useCallback(
    (files: GitRejectFile[]): GitRejectFile[] => {
      if (!activeRepository) return files
      return files.map((file) => ({
        ...file,
        path: stripRepositoryPrefix(file.path, activeRepository),
        previousPath: file.previousPath
          ? stripRepositoryPrefix(file.previousPath, activeRepository)
          : undefined
      }))
    },
    [activeRepository]
  )

  const openPushDialog = useCallback(() => {
    if (hasCheckoutRefresh(operationScope.current.diffPendingRoots, activeRepository)) return
    if (hasMultipleRepositories && !activeRepository) {
      showToast("请先在“操作仓库”中选择要推送的子仓库", "error")
      return
    }
    setPushMetaLoading(true)
    setSubmitAction("push")
  }, [activeRepository, hasMultipleRepositories, showToast])

  useEffect(() => {
    if (submitAction !== "push" || !threadId) return
    const requestId = ++pushMetaRequestIdRef.current
    setPushMetaLoading(true)
    setPushMetaState(null)
    const targetOptions = authorizedPath
      ? { ...readTarget(), includePushability: true, includeSummary: false, refreshHead: true }
      : readTarget(activeRepository)

    void window.api.workspace
      .getGitPanelMeta(threadId, targetOptions)
      .then((result) => {
        if (requestId !== pushMetaRequestIdRef.current || activeThreadIdRef.current !== threadId)
          return
        setPushMetaState(result)
        if (!result.success && result.error) {
          setError(result.error)
          showToast(result.error, "error")
        }
      })
      .catch((error) => {
        if (requestId !== pushMetaRequestIdRef.current || activeThreadIdRef.current !== threadId)
          return
        const message = error instanceof Error ? error.message : "读取待推送提交失败"
        setPushMetaState(null)
        setError(message)
        showToast(message, "error")
      })
      .finally(() => {
        if (requestId === pushMetaRequestIdRef.current && activeThreadIdRef.current === threadId) {
          setPushMetaLoading(false)
        }
      })

    return () => {
      pushMetaRequestIdRef.current += 1
    }
  }, [activeRepository, authorizedPath, readTarget, showToast, submitAction, threadId])

  useEffect(() => {
    if (!diffState?.success) return
    if (!hasMultipleRepositories) {
      if (activeRepositoryPath !== ALL_REPOSITORIES_VALUE) {
        setActiveRepositoryPath(ALL_REPOSITORIES_VALUE)
      }
      if (commitRepositoryPath !== null) setCommitRepositoryPath(null)
      return
    }
    if (
      activeRepositoryPath !== ALL_REPOSITORIES_VALUE &&
      !repositories.some((repo) => repo.path === activeRepositoryPath)
    ) {
      setActiveRepositoryPath(ALL_REPOSITORIES_VALUE)
    }
    if (
      commitRepositoryPath !== null &&
      !repositories.some((repo) => repo.path === commitRepositoryPath)
    ) {
      setCommitRepositoryPath(null)
    }
  }, [activeRepositoryPath, commitRepositoryPath, diffState?.success, hasMultipleRepositories, repositories])

  useEffect(() => {
    const files = visibleDiffFiles
    if (files.length === 0) {
      setExpandedFilePath(null)
      return
    }
    // 如果当前展开的文件不在新列表中，清除
    if (expandedFilePath && !files.some((f) => f.path === expandedFilePath)) {
      setExpandedFilePath(null)
    }
  }, [visibleDiffFiles, expandedFilePath])

  useEffect(() => {
    const files = visibleDiffFiles
    const scopeChanged = selectionScopeRef.current !== activeRepositoryPath
    selectionScopeRef.current = activeRepositoryPath
    setSelectedFilePaths((prev) => {
      if (files.length === 0) return new Set()
      if (scopeChanged) return new Set()
      const filePaths = files.map((file) => file.path)
      return new Set([...prev].filter((path) => filePaths.includes(path)))
    })
  }, [activeRepositoryPath, visibleDiffFiles])

  const applyCommitHistoryRecord = useCallback((record: GitCommitHistoryRecord): void => {
    setCommitCardNumber(record.cardNumber)
    setCommitType(
      COMMIT_TYPE_VALUES.has(record.commitType) ? (record.commitType as CommitType) : ""
    )
    setCommitMessage(record.commitMessage)
  }, [])

  const handleCommitCardNumberChange = useCallback(
    (nextValue: string, card?: TaskCardItem | null): void => {
      setCommitCardNumber(nextValue)
      persistWorkspaceCardChange(nextValue, card)
    },
    [persistWorkspaceCardChange]
  )

  const resetCommitForm = useCallback(() => {
    setCommitCardNumber("")
    setCommitType("")
    setCommitMessage("")
  }, [])

  const openCommitDialog = useCallback(() => {
    const selectedOperationPaths = selectedFiles.flatMap(getGitPanelFileOperationPaths)
    const inferredRepository = resolveActionRepository(selectedOperationPaths)
    if (hasCheckoutRefresh(operationScope.current.diffPendingRoots, inferredRepository)) return
    commitMetaRequestIdRef.current += 1
    resetCommitForm()
    setReviewedCommitFiles(selectedFiles)
    commitSnapshot.current = { ...panelWriteSnapshot(diffState), branch: diffState?.commitPreviewTarget?.branch }
    commitRepositorySnapshots.current = new Map(diffState?.repositories?.map(repo => [repo.path, repo]))
    if (authorizedPath && metaState?.panelCardNumber) setCommitCardNumber(metaState.panelCardNumber)
    setCommitRepositoryPath(inferredRepository?.path ?? null)
    setCommitMetaState(null)
    setCommitMetaLoading(Boolean(inferredRepository))
    setSubmitAction("commit")
  }, [authorizedPath, diffState, selectedFiles, metaState?.panelCardNumber, resetCommitForm, resolveActionRepository])

  const selectCommitRepository = useCallback((repositoryPath: string): void => {
    commitMetaRequestIdRef.current += 1
    setCommitMetaState(null)
    setCommitMetaLoading(true)
    setCommitRepositoryPath(repositoryPath)
  }, [])

  useEffect(() => {
    if (submitAction !== "commit" || !threadId || !commitRepository) {
      commitMetaRequestIdRef.current += 1
      setCommitMetaLoading(false)
      setCommitMetaState(null)
      return
    }

    const requestId = ++commitMetaRequestIdRef.current
    setCommitMetaLoading(true)
    setCommitMetaState(null)
    void window.api.workspace
      .getGitPanelMeta(threadId, {
        worktreePath: commitRepository.path,
        includeSummary: false,
        includePushability: false
      })
      .then((result) => {
        if (
          requestId !== commitMetaRequestIdRef.current ||
          activeThreadIdRef.current !== threadId
        ) {
          return
        }
        setCommitMetaState(result)
        if (!result.success && result.error) showToast(result.error, "error")
      })
      .catch((metaError) => {
        if (
          requestId !== commitMetaRequestIdRef.current ||
          activeThreadIdRef.current !== threadId
        ) {
          return
        }
        const message = metaError instanceof Error ? metaError.message : "读取目标仓库信息失败"
        setCommitMetaState(null)
        showToast(message, "error")
      })
      .finally(() => {
        if (
          requestId === commitMetaRequestIdRef.current &&
          activeThreadIdRef.current === threadId
        ) {
          setCommitMetaLoading(false)
        }
      })
  }, [commitRepository, showToast, submitAction, threadId])

  useEffect(() => {
    if (submitAction !== "commit" || !threadId) return
    let canceled = false
    const scope = operationScope.current
    const isCurrent = () => !canceled && operationScope.current === scope
    void window.api.gitPanel
      .getCommitHistory(threadId, readTarget())
      .then((result) => {
        if (!isCurrent()) return
        const records = result.success ? result.records : []
        setCommitHistory(records)
      })
      .catch((error) => {
        if (!isCurrent()) return
        console.warn("[GitPanel] failed to load commit history:", error)
        setCommitHistory([])
      })
    return () => {
      canceled = true
    }
  }, [readTarget, submitAction, threadId])

  const loadFileDiff = useCallback(
    async (filePath: string): Promise<void> => {
      const repo = getFileRepository(filePath, repositories)
      if (
        !threadId ||
        !filePath ||
        hasCheckoutRefresh(operationScope.current.diffPendingRoots, repo) ||
        useAppStore.getState().showCustomizeView ||
        diffLoadingPathRef.current === filePath
      ) return
        const requestFileDiffId = ++fileDiffRequestIdRef.current
      const requestThreadId = threadId
      const isLatestFileRequest = (): boolean =>
        requestFileDiffId === fileDiffRequestIdRef.current &&
        requestThreadId === activeThreadIdRef.current

      if (isDiffUnsupportedFile(filePath)) {
        setCurrentFileDiff(null)
        setDiffFileError(null)
        setDiffLoadingPath(null)
        diffLoadingPathRef.current = null
        loadedDiffPathRef.current = filePath
        return
      }

      // 内容和缓存路径一起失效，避免 A → B 加载中 → A 时误命中已清空的 A。
      loadedDiffPathRef.current = null
      setCurrentFileDiff(null)
      setDiffFileError(null)
      diffLoadingPathRef.current = filePath
      setDiffLoadingPath(filePath)

      try {
        const requestFilePath = repo ? stripRepositoryPrefix(filePath, repo) : filePath
        const result = await window.api.workspace.getGitPanelFileDiff(
          threadId,
          requestFilePath,
          readTarget(repo)
        )
        if (!isLatestFileRequest() || result.taskId !== activeThreadIdRef.current) return
        if (!result.success || !result.file) {
          throw new Error(result.error || "加载文件 diff 失败")
        }
        if (isLatestFileRequest()) {
          setCurrentFileDiff(result.file.diff ?? "")
          loadedDiffPathRef.current = filePath
        }
      } catch (e) {
        if (!isLatestFileRequest()) return
        // 失败也算本轮已读取，避免错误/加载状态变化触发连续请求；刷新时清除此记录。
        loadedDiffPathRef.current = filePath
        setDiffFileError(e instanceof Error ? e.message : "加载文件 diff 失败")
      } finally {
        if (isLatestFileRequest()) {
          if (diffLoadingPathRef.current === filePath) {
            diffLoadingPathRef.current = null
            setDiffLoadingPath(null)
            const pendingRefresh = pendingRefreshRef.current
            if (pendingRefresh && !fileRefreshTimerRef.current) {
              pendingRefreshRef.current = null
              void refresh(pendingRefresh)
            }
          }
        }
      }
    },
    [threadId, repositories, refresh, readTarget]
  )

  const toggleFileExpanded = useCallback(
    (filePath: string): void => {
      const isCurrentlyExpanded = expandedFilePath === filePath
      setExpandedFilePath(isCurrentlyExpanded ? null : filePath)
    },
    [expandedFilePath]
  )

  useEffect(() => {
    // 设置期间不发起单文件读取；返回后只补未读取或刷新失效的当前文件。
    if (showCustomizeView || checkoutRefreshPending || !expandedFilePath) return
    if (loadedDiffPathRef.current === expandedFilePath) return
    void loadFileDiff(expandedFilePath)
  }, [showCustomizeView, checkoutRefreshPending, expandedFilePath, loadFileDiff, diffReloadVersion])

  const toggleFileSelected = useCallback((filePath: string): void => {
    setSelectedFilePaths((prev) => {
      const next = new Set(prev)
      if (next.has(filePath)) {
        next.delete(filePath)
      } else {
        next.add(filePath)
      }
      return next
    })
  }, [])

  const setFilePathsSelected = useCallback((filePaths: string[], selected: boolean): void => {
    setSelectedFilePaths((prev) => {
      const next = new Set(prev)
      for (const filePath of filePaths) {
        if (selected) {
          next.add(filePath)
        } else {
          next.delete(filePath)
        }
      }
      return next
    })
  }, [])

  const toggleRepositoryCollapsed = useCallback((repositoryPath: string): void => {
    setCollapsedRepositoryPaths((prev) => {
      const next = new Set(prev)
      if (next.has(repositoryPath)) {
        next.delete(repositoryPath)
      } else {
        next.add(repositoryPath)
      }
      return next
    })
  }, [])

  const toggleDirectoryCollapsed = useCallback(
    (repositoryKey: string, directoryId: string): void => {
      const key = makeDirectoryCollapseKey(repositoryKey, directoryId)
      setCollapsedDirectoryPaths((prev) => {
        const next = new Set(prev)
        if (next.has(key)) {
          next.delete(key)
        } else {
          next.add(key)
        }
        return next
      })
    },
    []
  )

  useEffect(() => {
    if (!threadId) return
    const cleanup = window.api.workspace.onFilesChanged((data) => {
      if (!data.threadIds.includes(threadId)) return
      const changedWorkspacePath = data.literalWorkspacePath ?? data.workspacePath
      if (
        changedWorkspacePath &&
        !isSameGitWorkspacePath(changedWorkspacePath, workspacePath) &&
        !panelRootsRef.current?.some((root) => isSameGitWorkspacePath(changedWorkspacePath, root))
      ) return
      if (rejectInFlightRef.current || Date.now() < suppressFileChangeRefreshUntilRef.current) {
        return
      }
      if (authorizedPath && data.changeType === "meta") onReloadCatalog()
      schedulePanelRefresh(data.changeType === "meta", PANEL_REFRESH_DEBOUNCE_MS)
    })
    return () => {
      if (fileRefreshTimerRef.current) clearTimeout(fileRefreshTimerRef.current)
      fileRefreshTimerRef.current = null
      cleanup()
    }
  }, [authorizedPath, onReloadCatalog, threadId, workspacePath, schedulePanelRefresh])

  const captureOperation = useCallback((repository?: GitRepositoryInfo | null) => {
    const scope = operationScope.current
    const revision = scope.checkoutRevision
    const root = repository ? worktreeRootKey(repository.gitRoot) : null
    const inPanel = () => operationScope.current === scope
    const sameCheckout = () => root
      ? (scope.checkoutRevisions.get(root) ?? 0) <= revision &&
        (scope.checkoutRevisions.get(null) ?? 0) <= revision
      : scope.checkoutRevision === revision
    const origin = repository?.displayPath ?? (metaState?.repositoryRoots?.length === 1
      ? metaState.worktreeBranch : null)
    const earlierResult = (message: string) =>
      `切换分支前的操作${origin ? `（${origin}）` : ""}：${message}`
    const backgroundResult = (message: string) =>
      `后台 Git 操作（${repository?.gitRoot ?? workspacePath ?? threadId}）：${message}`
    return {
      inPanel,
      isCurrent: () => inPanel() && sameCheckout(),
      finishedInCurrentCheckout: (message: string, meta: boolean) => {
        if (!inPanel()) {
          showToast(backgroundResult(message))
          return false
        }
        if (sameCheckout()) return true
        showToast(earlierResult(message))
        if (!fileRefreshTimerRef.current) schedulePanelRefresh(meta, PANEL_REFRESH_DEBOUNCE_MS)
        return false
      },
      reportFailure: (error: unknown, fallback: string) => {
        const message = error instanceof Error ? error.message : fallback
        if (!inPanel()) {
          showToast(backgroundResult(formatGitPanelErrorMessage(message)), "error")
        } else if (sameCheckout()) {
          setError(message)
          showToast(message, "error")
        } else {
          showToast(earlierResult(formatGitPanelErrorMessage(message)), "error")
        }
      }
    }
  }, [metaState?.repositoryRoots, metaState?.worktreeBranch, schedulePanelRefresh, showToast, threadId, workspacePath])

  const runReject = useCallback(
    async (filePaths: string[]) => {
      if (!threadId) return
      if (rejectRepositoryPath.current !== (activeRepository?.path ?? null)) {
        setRejectDialogOpen(false)
        showToast("操作仓库已变化，请重新选择回退文件", "error")
        return
      }
      if (filePaths.length === 0) {
        showToast("请至少选择 1 个文件", "error")
        return
      }
      const reviewed = rejectSnapshot.current
      const reviewedRepos = reviewed?.repositories ?? []
      const selectedRepos = new Set(filePaths.map((file) => getFileRepository(file, reviewedRepos)))
      const actionRepository = activeRepository ??
        (reviewedRepos.length > 1 && selectedRepos.size === 1 ? [...selectedRepos][0] : null)
      if (reviewedRepos.length > 1 && !actionRepository) {
        showToast("请先在“操作仓库”中选择一个子仓库再回退", "error")
        return
      }
      if (hasCheckoutRefresh(operationScope.current.diffPendingRoots, actionRepository) ||
          !allowGitWrite(actionRepository)) return
      const operation = captureOperation(actionRepository)
      // A scoped dialog already uses repository-relative paths, including paths
      // whose first component happens to match the repository's display path.
      const requestFilePaths = activeRepository
        ? filePaths
        : toRepositoryRelativePaths(filePaths, actionRepository)

      setRunning("reject")
      setError(null)
      rejectInFlightRef.current = true
      suppressFileChangeRefreshUntilRef.current = Number.POSITIVE_INFINITY
      try {
        const result = await window.api.workspace.rejectWorktreeChanges(
          threadId,
          requestFilePaths,
          rejectTarget(actionRepository, reviewedRejectSnapshot(reviewed, actionRepository))
        )
        if (!result.success) throw new Error(result.error || "回滚失败")
        if (!operation.finishedInCurrentCheckout("文件已回退", false)) return
        setRejectDialogOpen(false)
        const count = result.revertedFileCount ?? filePaths.length
        showToast(`已回退 ${count} 个文件`, "success")
        await refresh({ meta: false, diff: true })
      } catch (e) {
        operation.reportFailure(e, "操作失败")
      } finally {
        if (operation.inPanel()) {
          rejectInFlightRef.current = false
          suppressFileChangeRefreshUntilRef.current = Date.now() + 1200
          setRunning(null)
        }
      }
    },
    [
      activeRepository,
      captureOperation,
      rejectTarget,
      threadId,
      refresh,
      allowGitWrite,
      showToast,
      toRepositoryRelativePaths
    ]
  )

  const openRejectDialog = useCallback(() => {
    if (!threadId || hasCheckoutRefresh(operationScope.current.diffPendingRoots, activeRepository)) return
    const requestId = ++rejectDialogRequestIdRef.current
    rejectRepositoryPath.current = activeRepository?.path ?? null
    const initialReview = { ...panelWriteSnapshot(diffState), repositories: diffState?.repositories }
    rejectSnapshot.current = initialReview
    const initialFiles = workspaceFilesForRejectDialog(visibleDiffFiles)
    setRejectDialogFiles(initialFiles)
    setRejectDialogOmittedFileCount(activeRepository ? 0 : (diffState?.omittedFileCount ?? 0))
    setRejectDialogLoading(true)
    setRejectDialogSelectionSeed((seed) => seed + 1)
    setRejectDialogOpen(true)

    void window.api.workspace
      .getGitPanelDiffs(threadId, {
        includeDiffs: false,
        includeChangedFiles: false,
        statusUntrackedMode: "all",
        visibleFileLimit: GIT_REJECT_DIALOG_FILE_LIMIT,
        includePanelRevision: !authorizedPath,
        ...readTarget(activeRepository)
      })
      .then((result) => {
        if (
          requestId !== rejectDialogRequestIdRef.current ||
          result.taskId !== activeThreadIdRef.current
        )
          return
        if (!result.success) {
          showToast(result.error || "加载回退文件列表失败", "error")
          setRejectDialogLoading(false)
          return
        }
        if (rejectListRevision(initialReview, activeRepository) !== rejectListRevision(result, activeRepository)) {
          setRejectDialogOpen(false)
          setRejectDialogLoading(false)
          showToast("仓库已变化，请刷新 Git 面板后重新确认回退", "error")
          return
        }
        rejectSnapshot.current = { ...panelWriteSnapshot(result), repositories: result.repositories }
        setRejectDialogOmittedFileCount(result.omittedFileCount ?? 0)
        setRejectDialogFiles(result.files ?? [])
        setRejectDialogSelectionSeed((seed) => seed + 1)
        setRejectDialogLoading(false)
      })
      .catch((error) => {
        if (requestId !== rejectDialogRequestIdRef.current) return
        setRejectDialogLoading(false)
        showToast(error instanceof Error ? error.message : "加载回退文件列表失败", "error")
      })
  }, [
    threadId,
    activeRepository,
    authorizedPath,
    diffState,
    readTarget,
    workspaceFilesForRejectDialog,
    showToast,
    visibleDiffFiles
  ])

  const runSubmit = useCallback(
    async (action: "commit" | "push", mode?: "terminal") => {
      if (!threadId || (action === "push" && activePush.current)) return
      const hasPendingChanges = Boolean(diffState?.hasPendingDiff)

      if (action === "commit" && !hasPendingChanges) {
        showToast("当前没有可提交改动", "error")
        return
      }

      const actionRepository = action === "commit" ? commitRepository : activeRepository
      if (hasMultipleRepositories && !actionRepository) {
        showToast(
          action === "commit"
            ? "请在提交窗口中选择目标仓库"
            : "请先在“操作仓库”中选择要推送的子仓库",
          "error"
        )
        return
      }
      const selectedOperationPaths = reviewedCommitFiles.flatMap(getGitPanelFileOperationPaths)
      const selectedPaths = actionRepository
        ? selectedOperationPaths.filter((filePath) =>
            isFileInRepository(filePath, actionRepository)
          )
        : selectedOperationPaths

      if (action === "commit" && selectedPaths.length === 0) {
        showToast("请至少选择 1 个文件", "error")
        return
      }

      if (action === "commit" && !commitCardNumber.trim()) {
        showToast("请选择任务卡片", "error")
        return
      }

      if (action === "commit" && !commitMessage.trim()) {
        showToast("请输入提交说明", "error")
        return
      }

      if (hasCheckoutRefresh(operationScope.current.diffPendingRoots, actionRepository) ||
          !allowGitWrite(actionRepository)) return
      const operation = captureOperation(actionRepository)
      const requestSelectedPaths = toRepositoryRelativePaths(selectedPaths, actionRepository)

      const finalMessage =
        action === "commit"
          ? `${commitCardNumber.trim()} #comment ${
              commitType ? `${commitType}:${commitMessage.trim()}` : commitMessage.trim()
            } #CMBDevClaw`
          : undefined

      if (action === "commit") {
        suppressFileChangeRefreshUntilRef.current = Number.POSITIVE_INFINITY
      }
      setRunning(action)
      setError(null)
      try {
        if (action === "commit") {
          const snapshot = commitSnapshot.current
          const panelRevision = actionRepository && !authorizedPath
            ? commitRepositorySnapshots.current.get(actionRepository.path)?.panelRevision
            : snapshot.panelRevision
          if (!panelRevision) throw new Error("请刷新 Git 面板并重新确认提交分支")
          const result = await window.api.workspace.commitWorktree(
            threadId,
            finalMessage ?? "",
            requestSelectedPaths,
            { ...writeTarget(actionRepository, snapshot), panelRevision }
          )
          if (!result.success) throw new Error(result.error || "提交失败")
          if (!operation.finishedInCurrentCheckout(result.warning || "提交成功", true)) return
          if (result.warning) toast.warning(result.warning)
          else showToast("提交成功", "success")
          insertLog("commit成功")
          // Remember the card actually committed with for this workspace.
          persistWorkspaceCard(commitCardNumber.trim())
        } else {
          const target = writeTarget(actionRepository, pushMetaState)
          const controller = new AbortController()
          activePush.current = controller
          const result = await runInteractiveGitPush({
            threadId,
            label: target?.worktreePath || workspacePath || "当前仓库",
            target
          }, { controller, firstMode: mode, canPrompt: operation.isCurrent })
          if (!result.success) throw new Error(result.error || "推送失败")
          if (!operation.finishedInCurrentCheckout("推送成功", true)) return
          showToast("推送成功", "success")
          insertLog("push成功")
        }
        resetCommitForm()
        setSubmitAction(null)
        if (action === "push") {
          void refresh({ meta: true, diff: true })
        } else {
          suppressFileChangeRefreshUntilRef.current = Date.now() + 1200
          void refresh({ meta: true, diff: true })
        }
      } catch (e) {
        operation.reportFailure(e, "操作失败")
      } finally {
        if (action === "push") activePush.current = null
        if (operation.inPanel()) {
          if (
            action === "commit" &&
            suppressFileChangeRefreshUntilRef.current === Number.POSITIVE_INFINITY
          ) {
            suppressFileChangeRefreshUntilRef.current = Date.now() + 1200
          }
          setRunning(null)
        }
      }
    },
    [
      captureOperation,
      threadId,
      workspacePath,
      commitCardNumber,
      authorizedPath,
      pushMetaState,
      writeTarget,
      commitType,
      commitMessage,
      diffState?.hasPendingDiff,
      activeRepository,
      commitRepository,
      reviewedCommitFiles,
      hasMultipleRepositories,
      allowGitWrite,
      refresh,
      showToast,
      toRepositoryRelativePaths,
      persistWorkspaceCard,
      resetCommitForm
    ]
  )

  const handleRevertFile = useCallback(
    async (file: ReviewedRejectFile) => {
      if (!threadId) return
      const filePath = file.path
      const actionRepository = file.repository
      if (hasCheckoutRefresh(operationScope.current.diffPendingRoots, actionRepository) ||
          !allowGitWrite(actionRepository)) return
      const operation = captureOperation(actionRepository)
      setPendingRevertFile(null)
      setRevertingFilePath(filePath)
      setError(null)
      try {
        const requestFilePaths = toRepositoryRelativePaths(getGitPanelFileOperationPaths(file), actionRepository)
        const result = await window.api.workspace.rejectWorktreeChanges(
          threadId,
          requestFilePaths,
          rejectTarget(actionRepository, file)
        )
        if (!result.success) throw new Error(result.error || "文件回退失败")
        if (!operation.finishedInCurrentCheckout(`已回退文件：${filePath}`, false)) return
        showToast(`已回退文件：${filePath}`, "success")
        await refresh({ meta: false, diff: true })
      } catch (e) {
        operation.reportFailure(e, "文件回退失败")
      } finally {
        if (operation.inPanel()) setRevertingFilePath(null)
      }
    },
    [allowGitWrite, captureOperation, threadId, refresh, showToast, toRepositoryRelativePaths, rejectTarget]
  )

  const handleAddGitignoreEntry = useCallback(
    async (targetPath: string, kind: "file" | "directory", repo?: GitRepositoryInfo | null) => {
      if (!threadId || !targetPath || ignoringPath ||
          hasCheckoutRefresh(operationScope.current.diffPendingRoots, repo) || !allowGitWrite(repo)) return
      const operation = captureOperation(repo)
      const requestPath = repo ? stripRepositoryPrefix(targetPath, repo) : targetPath
      const pathLabel = kind === "directory" ? `${requestPath.replace(/\/+$/, "")}/` : requestPath
      setIgnoringPath(`${repo?.path ?? WORKSPACE_REPOSITORY_KEY}:${kind}:${requestPath}`)
      setError(null)
      try {
        const result = await window.api.workspace.addGitignoreEntry(
          threadId,
          requestPath,
          kind,
          writeTarget(repo, diffState)
        )
        if (!result.success) throw new Error(result.error || "写入 .gitignore 失败")
        if (!operation.finishedInCurrentCheckout("已应用 .gitignore 规则", true)) return
        showToast(
          result.alreadyExists
            ? `已应用已有 .gitignore 规则：${result.entry ?? pathLabel}；停止跟踪会作为待提交变更保留`
            : `已加入 .gitignore：${result.entry ?? pathLabel}；停止跟踪会作为待提交变更保留`,
          "success"
        )
        fileDiffRequestIdRef.current += 1
        diffLoadingPathRef.current = null
        pendingRefreshRef.current = null
        loadedDiffPathRef.current = null
        setExpandedFilePath(null)
        setCurrentFileDiff(null)
        setDiffLoadingPath(null)
        setDiffFileError(null)
        await refresh({ meta: true, diff: true })
      } catch (e) {
        operation.reportFailure(e, "写入 .gitignore 失败")
      } finally {
        if (operation.inPanel()) setIgnoringPath(null)
      }
    },
    [allowGitWrite, captureOperation, diffState, ignoringPath, refresh, showToast, threadId, writeTarget]
  )

  const confirmPendingRevertFile = useCallback(() => {
    if (!pendingRevertFile || revertingFilePath) return
    void handleRevertFile(pendingRevertFile)
  }, [handleRevertFile, pendingRevertFile, revertingFilePath])

  const runPull = useCallback(async () => {
    if (!threadId || unresolvedRepository || hasCheckoutRefresh(operationScope.current.diffPendingRoots, activeRepository) ||
        !allowGitWrite(activeRepository)) return
    const operation = captureOperation(activeRepository)
    setPulling(true)
    setError(null)
    try {
      const result = await window.api.workspace.pullWorktree(
        threadId,
        writeTarget(activeRepository, metaState)
      )
      if (!result.success) throw new Error(result.error || "拉取失败")
      if (!operation.finishedInCurrentCheckout(result.detail || "拉取成功", true)) return
      showToast(result.detail || "拉取成功", "success")
      await refresh({ meta: true, diff: true })
    } catch (e) {
      operation.reportFailure(e, "拉取失败")
    } finally {
      if (operation.inPanel()) setPulling(false)
    }
  }, [allowGitWrite, captureOperation, threadId, activeRepository, metaState, unresolvedRepository, refresh, showToast, writeTarget])

  const activeRepositoryCheckoutPending = hasPendingCheckout(pendingCheckoutRoots, activeRepository)
  const commitRepositoryCheckoutPending = hasPendingCheckout(pendingCheckoutRoots, commitRepository)
  const refreshingOtherRepo = checkoutRefreshRoots.size > 0 && !checkoutRefreshPending
  const loading = (metaLoading || diffLoading) && (!refreshingOtherRepo || !diffState?.success)
  const combinedError = error || metaState?.error || diffState?.error || null
  const hasPending = Boolean(diffState?.hasPendingDiff ?? metaState?.hasPendingDiff)
  const hasGitRepo = Boolean(
    metaState?.isGitRepo ?? metaState?.isWorktree ?? diffState?.isGitRepo ?? diffState?.isWorktree
  )
  const isWorktreePath = Boolean(metaState?.isWorktree ?? diffState?.isWorktree)
  const isInitialMetaLoading = metaLoading && metaState === null && !error
  const isInitialDiffLoading = diffLoading && diffState === null && !error
  const isDiffReady = !checkoutRefreshPending && Boolean(diffState?.success)
  const shouldExpandEmptyDiffState = Boolean(
    diffState?.success && hasGitRepo && visibleDiffFiles.length === 0
  )
  // Keep the submit entry visible for git repos so users can push right after commit,
  // even if pushability detection lags or temporarily reports false.
  const canShowSubmit = hasGitRepo
  const workspaceName = workspacePath
    ? workspacePath.split(/[\\/]/).filter(Boolean).pop() || workspacePath
    : "未关联路径"
  const branchName = metaState?.worktreeBranch || authorizedRepository?.branch || "-"
  const totalChangedFiles = diffState?.changedFilesTotal ?? metaState?.changedFilesTotal ?? 0
  const omittedFileCount = diffState?.omittedFileCount ?? 0
  const skippedDirs = diffState?.skippedDirs ?? []
  const skippedDirItems = useMemo(
    () =>
      skippedDirs.map((dir) => {
        const repo = hasMultipleRepositories ? getFileRepository(dir, repositories) : null
        const displayPath = repo ? stripRepositoryPrefix(dir, repo) : dir
        const requestPath = repo ? stripRepositoryPrefix(dir, repo) : dir
        const ignoreKey = `${repo?.path ?? WORKSPACE_REPOSITORY_KEY}:directory:${requestPath}`
        return {
          dir,
          repo,
          displayPath: displayPath || dir,
          ignoreKey
        }
      }),
    [hasMultipleRepositories, repositories, skippedDirs]
  )
  const visibleFilesCount = diffState?.totals.fileCount ?? 0
  const selectedTotals = useMemo(
    () =>
      selectedFiles.reduce(
        (acc, file) => {
          acc.additions += file.additions
          acc.deletions += file.deletions
          return acc
        },
        { additions: 0, deletions: 0, fileCount: selectedFiles.length }
      ),
    [selectedFiles]
  )
  const commitSelectedFiles = useMemo(() => {
    if (!hasMultipleRepositories) return reviewedCommitFiles
    if (!commitRepository) return []
    return reviewedCommitFiles.filter((file) => isFileInRepository(file.path, commitRepository))
  }, [commitRepository, hasMultipleRepositories, reviewedCommitFiles])
  const commitSelectedTotals = useMemo(
    () =>
      commitSelectedFiles.reduce(
        (acc, file) => {
          acc.additions += file.additions
          acc.deletions += file.deletions
          return acc
        },
        { additions: 0, deletions: 0, fileCount: commitSelectedFiles.length }
      ),
    [commitSelectedFiles]
  )
  const allVisibleFilesSelected = visibleDiffFiles.length
    ? selectedFiles.length === visibleDiffFiles.length
    : false
  const repositoryGroups = useMemo(() => {
    if (!hasMultipleRepositories) {
      return [{ repo: null as GitRepositoryInfo | null, files: visibleDiffFiles }]
    }
    const groups = repositories
      .map((repo) => ({
        repo,
        files: visibleDiffFiles.filter((file) => isFileInRepository(file.path, repo))
      }))
      .filter((group) => group.files.length > 0)
    if (activeRepository || groups.length > 0) return groups
    return [{ repo: null as GitRepositoryInfo | null, files: visibleDiffFiles }]
  }, [activeRepository, hasMultipleRepositories, repositories, visibleDiffFiles])

  const repositoryTreeGroups = useMemo(
    () =>
      repositoryGroups.map((group) => {
        const repositoryKey = group.repo?.path ?? WORKSPACE_REPOSITORY_KEY
        const files = group.files.map((file) => ({
          ...file,
          displayPath: getRepositoryFileDisplayPath(file.path, group.repo)
        }))
        return {
          ...group,
          repositoryKey,
          tree: buildGitPanelFileTree(files)
        }
      }),
    [repositoryGroups]
  )

  const renderDiffFileCard = (
    file: GitPanelDiffFile,
    repo?: GitRepositoryInfo | null,
    treeRow?: GitPanelFileTreeRow<GitPanelTreeDiffFile>
  ): React.JSX.Element => {
    const isExpanded = expandedFilePath === file.path
    const isSelected = selectedFilePaths.has(file.path)
    const fullDisplayPath = getRepositoryFileDisplayPath(file.path, repo)
    const displayPath = treeRow?.name ?? fullDisplayPath
    const treeIndent = treeRow ? 8 + treeRow.depth * 18 : 8
    const ignoreKey = `${repo?.path ?? WORKSPACE_REPOSITORY_KEY}:file:${repo ? stripRepositoryPrefix(file.path, repo) : file.path}`
    const isIgnoring = ignoringPath === ignoreKey
    const showGitignoreAction = canShowGitignoreAction(fullDisplayPath, file.status)

    return (
      <div
        key={file.path}
        className={cn(
          "flex min-w-0 items-center gap-1.5 border-t border-border/60 bg-background-elevated py-1.5 pr-2 text-xs transition-colors first:border-t-0",
          isExpanded && "bg-blue-500/5"
        )}
        style={{ paddingLeft: treeIndent }}
      >
        <input
          type="checkbox"
          checked={isSelected}
          aria-label={`选择文件 ${fullDisplayPath}`}
          onChange={(e) => {
            e.stopPropagation()
            toggleFileSelected(file.path)
          }}
          onClick={(e) => e.stopPropagation()}
          className="size-3.5 shrink-0 accent-blue-600"
        />
        <GitPanelFileButton
          file={file}
          repository={repo}
          name={displayPath}
          expanded={isExpanded}
          onToggle={toggleFileExpanded}
        />
        {showGitignoreAction && (
          <IconPopoverButton
            icon={
              isIgnoring ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <EyeOff className="size-3" />
              )
            }
            popoverContent="加入 .gitignore"
            aria-label={`将 ${fullDisplayPath} 加入 .gitignore`}
            align="end"
            stopPropagation
            disabled={hasPendingCheckout(pendingCheckoutRoots, repo) || Boolean(ignoringPath && !isIgnoring)}
            className={cn(
              "opacity-60 hover:opacity-100",
              ignoringPath &&
                !isIgnoring &&
                "cursor-not-allowed opacity-40 hover:bg-transparent"
            )}
            onClick={() => {
              void handleAddGitignoreEntry(file.path, "file", repo)
            }}
          />
        )}
      </div>
    )
  }

  const renderDiffPane = (): React.JSX.Element => {
    const selectedFile = expandedFilePath
      ? (visibleDiffFiles.find((file) => file.path === expandedFilePath) ?? null)
      : null

    if (!selectedFile) {
      return (
        <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="flex size-10 items-center justify-center rounded-full border border-border/70 bg-muted/30">
            <GitCompareArrows className="size-4.5 text-muted-foreground" />
          </div>
          <div>
            <div className="text-sm font-medium text-foreground">查看文件变更</div>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              在左侧文件列表中选择一个变更文件，这里将展示它的 diff 内容。
            </p>
          </div>
        </div>
      )
    }

    const file = selectedFile
    const repo = getFileRepository(file.path, repositories)
    const reviewedFile = { ...file, repository: repo, ...reviewedRejectSnapshot(diffState, repo) }
    const diffLoaded = loadedDiffPathRef.current === file.path
    const diff = diffLoaded ? currentFileDiff : null
    const isFileDiffLoading = diffLoadingPath === file.path || (!diffLoaded && !diffFileError)
    const fileDiffErr = diffFileError
    const change = getGitPanelChangePresentation(file)
    const fullDisplayPath = getRepositoryFileDisplayPath(file.path, repo)
    const displayFileName = fullDisplayPath.split(/[\\/]/).pop() || fullDisplayPath
    const isDiffUnsupported = isDiffUnsupportedFile(fullDisplayPath)
    const previousDisplayPath = file.previousPath
      ? getRepositoryFileDisplayPath(file.previousPath, repo)
      : undefined
    const showPathChange = change.pathChange && previousDisplayPath
    const ignoreKey = `${repo?.path ?? WORKSPACE_REPOSITORY_KEY}:file:${repo ? stripRepositoryPrefix(file.path, repo) : file.path}`
    const isIgnoring = ignoringPath === ignoreKey
    const showGitignoreAction = canShowGitignoreAction(fullDisplayPath, file.status)

    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="shrink-0 border-b border-border/70 bg-muted/20 px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <GitPanelChangeBadge change={change} />
              <span
                className="min-w-0 truncate font-mono text-xs font-semibold text-foreground"
                title={fullDisplayPath}
              >
                {displayFileName}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <OpenInIdeButton
                filePath={file.path}
                workspacePath={workspacePath}
                fileMissing={file.status === "deleted"}
                align="end"
                stopPropagation
                onOpenError={(message) => {
                  showToast(message, "error")
                }}
              />
              {file.status !== "deleted" && (
                <IconPopoverButton
                  icon={<FolderOpen className="size-3" />}
                  popoverContent="打开文件夹"
                  aria-label="打开文件夹"
                  align="end"
                  stopPropagation
                  onClick={() => onOpenFileFolder?.(file.path, authorizedPath)}
                />
              )}
              {showGitignoreAction && (
                <IconPopoverButton
                  icon={
                    isIgnoring ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <EyeOff className="size-3" />
                    )
                  }
                  popoverContent="加入 .gitignore"
                  aria-label={`将 ${fullDisplayPath} 加入 .gitignore`}
                  align="end"
                  stopPropagation
                  disabled={hasPendingCheckout(pendingCheckoutRoots, repo) || Boolean(ignoringPath && !isIgnoring)}
                  className={cn(
                    ignoringPath &&
                      !isIgnoring &&
                      "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted-foreground"
                  )}
                  onClick={() => {
                    void handleAddGitignoreEntry(file.path, "file", repo)
                  }}
                />
              )}
              <Popover
                open={pendingRevertFile?.path === file.path}
                onOpenChange={(open) => {
                  if (revertingFilePath) return
                  setPendingRevertFile(open ? reviewedFile : null)
                }}
              >
                <PopoverAnchor asChild>
                  <span className="inline-flex">
                    <IconPopoverButton
                      icon={
                        <Undo2
                          className={cn(
                            "size-3",
                            revertingFilePath === file.path && "animate-spin"
                          )}
                        />
                      }
                      popoverContent="回退文件"
                      aria-label={revertingFilePath === file.path ? "回退中" : "回退文件"}
                      align="end"
                      stopPropagation
                      disabled={hasPendingCheckout(pendingCheckoutRoots, repo) || Boolean(revertingFilePath && revertingFilePath !== file.path)}
                      className={cn(
                        revertingFilePath === file.path && "opacity-80",
                        revertingFilePath &&
                          revertingFilePath !== file.path &&
                          "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted-foreground"
                      )}
                      onClick={() => setPendingRevertFile(reviewedFile)}
                    />
                  </span>
                </PopoverAnchor>
                <PopoverContent
                  align="end"
                  sideOffset={6}
                  className="w-72 p-3"
                  onClick={(event) => event.stopPropagation()}
                  onOpenAutoFocus={(event) => event.preventDefault()}
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <div className="text-xs font-semibold text-foreground">确认回退文件</div>
                      <p className="text-xs leading-5 text-muted-foreground">
                        回退会回退全部变更，不会回退到大模型的上一次修改，请确认是否回退。
                      </p>
                    </div>
                    <div className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-[11px]">
                      <div className="mb-1 text-muted-foreground">目标文件</div>
                      <div className="truncate font-mono text-foreground" title={fullDisplayPath}>
                        {fullDisplayPath}
                      </div>
                      {previousDisplayPath && (
                        <div
                          className="mt-1 truncate font-mono text-muted-foreground"
                          title={previousDisplayPath}
                        >
                          {previousDisplayPath}
                        </div>
                      )}
                    </div>
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={Boolean(revertingFilePath)}
                        onClick={(event) => {
                          event.stopPropagation()
                          setPendingRevertFile(null)
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={hasPendingCheckout(pendingCheckoutRoots, repo) || Boolean(revertingFilePath)}
                        onClick={(event) => {
                          event.stopPropagation()
                          confirmPendingRevertFile()
                        }}
                      >
                        {revertingFilePath === file.path ? (
                          <>
                            <Loader2 className="size-3.5 animate-spin" />
                            回退中...
                          </>
                        ) : (
                          <>
                            <Undo2 className="size-3.5" />
                            确认回退
                          </>
                        )}
                      </Button>
                    </div>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          </div>
          {change.detail && (
            <p className="mt-1 text-[11px] text-muted-foreground">{change.detail}</p>
          )}
          {showPathChange && (
            <div className="mt-2 rounded-md border border-blue-500/20 bg-blue-500/5 px-3 py-2 text-xs">
              <div className="mb-1 flex items-center gap-1.5 font-medium text-blue-700 dark:text-blue-300">
                <GitCompareArrows className="size-3.5" />
                {change.pathChange === "copied" ? "复制信息" : "路径变更"}
              </div>
              <div className="grid gap-1.5 font-mono">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-muted-foreground">{change.pathChange === "copied" ? "来源" : "原路径"}</span>
                  <span
                    className={cn(
                      "truncate text-muted-foreground",
                      change.pathChange === "renamed" && "line-through decoration-muted-foreground/50"
                    )}
                    title={file.previousPath}
                  >
                    {previousDisplayPath}
                  </span>
                </div>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-muted-foreground">{change.pathChange === "copied" ? "副本" : "现路径"}</span>
                  <span className="truncate font-semibold text-foreground" title={file.path}>
                    {fullDisplayPath}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
        <div className="right-panel-scroll flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden">
          {isDiffUnsupported ? (
            <div
              role="status"
              className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-center"
            >
              <div className="flex size-10 items-center justify-center rounded-full border border-border/70 bg-muted/30">
                <TriangleAlert className="size-4.5 text-muted-foreground" />
              </div>
              <div>
                <div className="text-sm font-medium text-foreground">暂不支持 Diff 预览</div>
                <p className="mt-1 max-w-[320px] text-xs leading-5 text-muted-foreground">
                  图片、视频、音频、文档及其他二进制资源无法展示文本 diff。
                </p>
                <p
                  className="mt-2 max-w-[320px] truncate font-mono text-[11px] text-muted-foreground"
                  title={fullDisplayPath}
                >
                  {displayFileName}
                </p>
              </div>
            </div>
          ) : isFileDiffLoading ? (
            <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin text-blue-600 dark:text-blue-400" />
              正在加载该文件 diff...
            </div>
          ) : fileDiffErr ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {fileDiffErr}
            </div>
          ) : diff && diff.trim() !== "" ? (
            <DiffDisplay diff={diff} filePath={fullDisplayPath} />
          ) : (
            <div className="rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
              当前文件暂无可展示 diff（可能已恢复、删除或为二进制文件）。
            </div>
          )}
        </div>
      </div>
    )
  }

  const renderFileTreeRow = (
    row: GitPanelFileTreeRow<GitPanelTreeDiffFile>,
    repo: GitRepositoryInfo | null,
    repositoryKey: string
  ): React.JSX.Element | null => {
    if (row.kind === "file") {
      if (!row.file) return null
      return renderDiffFileCard(row.file, repo, row)
    }

    const directoryCollapseKey = makeDirectoryCollapseKey(repositoryKey, row.id)
    const isCollapsed = collapsedDirectoryPaths.has(directoryCollapseKey)
    const filePaths = row.files.map((file) => file.path)
    const selectedInDirectory = filePaths.filter((filePath) =>
      selectedFilePaths.has(filePath)
    ).length
    const allDirectoryFilesSelected =
      filePaths.length > 0 && selectedInDirectory === filePaths.length
    const someDirectoryFilesSelected = selectedInDirectory > 0 && !allDirectoryFilesSelected
    const treeIndent = 8 + row.depth * 18
    const ignoreKey = `${repo?.path ?? WORKSPACE_REPOSITORY_KEY}:directory:${row.fullPath}`
    const isIgnoring = ignoringPath === ignoreKey
    const showGitignoreAction = row.files.some((file) =>
      canShowGitignoreAction(file.path, file.status)
    )

    return (
      <div
        key={`${repositoryKey}:${row.id}`}
        className="border-t border-border/60 bg-background-elevated first:border-t-0"
      >
        <div
          className="flex items-center justify-between gap-2 py-1.5 pr-2 text-xs"
          style={{ paddingLeft: treeIndent }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <TreeSelectionCheckbox
              checked={allDirectoryFilesSelected}
              indeterminate={someDirectoryFilesSelected}
              ariaLabel={`选择目录 ${row.fullPath}`}
              onChange={() => setFilePathsSelected(filePaths, !allDirectoryFilesSelected)}
            />
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-1 text-left font-medium transition-colors hover:bg-background/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              aria-expanded={!isCollapsed}
              onClick={() => toggleDirectoryCollapsed(repositoryKey, row.id)}
            >
              {isCollapsed ? (
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <Folder className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
              <span className="min-w-0 truncate font-mono text-foreground" title={row.fullPath}>
                {row.name}
              </span>
              <span className="shrink-0 rounded-full border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                {selectedInDirectory}/{row.fileCount}
              </span>
            </button>
            {showGitignoreAction && (
              <IconPopoverButton
                icon={
                  isIgnoring ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <EyeOff className="size-3" />
                  )
                }
                popoverContent="加入 .gitignore"
                aria-label={`将目录 ${row.fullPath} 加入 .gitignore`}
                align="end"
                stopPropagation
                disabled={hasPendingCheckout(pendingCheckoutRoots, repo) || Boolean(ignoringPath && !isIgnoring)}
                className={cn(
                  "opacity-60 hover:opacity-100",
                  ignoringPath &&
                    !isIgnoring &&
                    "cursor-not-allowed opacity-40 hover:bg-transparent"
                )}
                onClick={() => {
                  void handleAddGitignoreEntry(row.fullPath, "directory", repo)
                }}
              />
            )}
          </div>
        </div>
      </div>
    )
  }

  const pickerRepositories = catalog.length ? catalog : repositories.map((repo) => ({
    path: repo.path, branch: null, source: "workspace" as const
  }))
  const workspaceRepositories = pickerRepositories.filter((repository) => repository.source === "workspace")
  const pickedWorkspace = workspaceRepositories.find((repository) =>
    isSameGitWorkspacePath(repository.path, activeRepositoryPath)) ??
    (workspaceRepositories.length === 1 ? workspaceRepositories[0] : null)
  const repositoryPicker = pickerRepositories.length > 0 && (
    <GitPanelRepositoryPicker repositories={pickerRepositories} selected={authorizedRepository ?? pickedWorkspace}
      onSelectAll={catalog.length ? onSelectAll : undefined}
      onOpen={onReloadCatalog} onSelect={(repository) => {
        onSelectRepository(repository)
        if (repository?.source !== "authorized") {
          selectActiveRepository(repository?.path ?? ALL_REPOSITORIES_VALUE)
        }
      }} />
  )

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-background-elevated">
      <div className="sticky top-0 z-10 shrink-0 border-b border-border/70 bg-background-elevated/90 backdrop-blur">
        {!hasGitRepo && repositoryPicker && <div className="px-2.5 pt-2">{repositoryPicker}</div>}
        <div className="bg-background-elevated px-2.5 py-2">
          {isInitialMetaLoading ? (
            <>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin text-blue-600 dark:text-blue-400" />
                <span className="font-medium text-foreground">正在加载 Git 仓库信息</span>
                <span>请稍候，正在读取仓库、分支和推送状态。</span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <div className="h-5 w-32 rounded-full bg-muted/70 animate-pulse" />
                <div className="h-5 w-24 rounded-full bg-muted/70 animate-pulse" />
                <div className="h-5 w-20 rounded-full bg-muted/60 animate-pulse" />
              </div>
              <div className="mt-2 h-4 w-full max-w-[420px] rounded bg-muted/50 animate-pulse" />
            </>
          ) : (
            <>
              <div className="text-[11px] text-muted-foreground truncate flex items-center gap-1 flex-wrap">
                <span className="font-semibold text-foreground" title={workspacePath ?? undefined}>{workspaceName}</span>
                {authorizedPath && <span>本任务授权</span>}
                <span>•</span>
                {isInitialDiffLoading ? (
                  <>
                    <div className="h-4 w-20 rounded bg-muted/60 animate-pulse" />
                    <span>,</span>
                    <div className="h-4 w-16 rounded bg-muted/50 animate-pulse" />
                  </>
                ) : (
                  <>
                    <span className="text-blue-600 dark:text-blue-400 font-medium">
                      {checkoutRefreshPending ? "—" : totalChangedFiles} files
                    </span>
                    {!checkoutRefreshPending && omittedFileCount > 0 && (
                      <>
                        <span>(仅展示 {visibleFilesCount})</span>
                      </>
                    )}
                  </>
                )}
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Badge
                  variant="outline"
                  className="h-5 px-2 text-[10px] normal-case tracking-normal shrink-0 gap-1"
                >
                  <GitBranch className="size-2.5" />
                  <span className="max-w-[200px] truncate" title={branchName}>
                    分支 {activeRepository ? pickedWorkspace?.branch || branchName : branchName}
                  </span>
                </Badge>
                {hasGitRepo && (
                  <Badge
                    variant="outline"
                    className={cn(
                      "h-5 px-2 text-[10px] tracking-normal gap-1",
                      isWorktreePath
                        ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
                        : "border-amber-500/45 text-amber-700 dark:text-amber-300"
                    )}
                  >
                    {isWorktreePath ? (
                      <ShieldCheck className="size-2.5" />
                    ) : (
                      <TriangleAlert className="size-2.5" />
                    )}
                    {hasMultipleRepositories
                      ? "多仓库工作区"
                      : isWorktreePath
                        ? "Worktree"
                        : "主仓库目录"}
                  </Badge>
                )}
              </div>
              {hasGitRepo && (
                <p className="mt-1.5 text-xs text-muted-foreground leading-5">
                  {hasMultipleRepositories
                    ? "提交时可选择具体仓库或全部仓库。在下方选择子仓库可推送或回退，Pull 在“全部仓库”下会逐仓库执行。"
                    : isWorktreePath
                      ? "当前目录是独立 worktree，可直接执行提交与推送。建议保持一个任务一个 worktree。"
                      : "当前目录是 Git 仓库主目录。建议切换到独立 worktree 后再执行任务，更安全。"}
                </p>
              )}
              {hasGitRepo && (
                <div className="mt-2 pt-2 border-t border-border/60 flex flex-wrap items-center gap-2 justify-between">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {repositoryPicker}
                    {canShowSubmit && (
                      <div className="flex items-center gap-1">
                        <button
                          onClick={openCommitDialog}
                          disabled={running !== null || (catalog.length < 2 && (!isDiffReady || !hasPending || (!hasMultipleRepositories && activeRepositoryCheckoutPending)))}
                          title={isInitialDiffLoading ? "准备中..." : "Commit 提交"}
                          aria-label={isInitialDiffLoading ? "准备中" : "Commit 提交"}
                          className="inline-flex h-7 items-center justify-center gap-1 rounded-md border border-border px-2 text-[11px]  cursor-pointer  disabled:opacity-50 disabled:cursor-not-allowed hover:bg-background-interactive hover:text-foreground transition-colors"
                        >
                          {isInitialDiffLoading ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : (
                            <GitCommit className="size-3.5" />
                          )}
                          <span>Commit</span>
                        </button>
                        <button
                          onClick={openPushDialog}
                          disabled={running !== null || !isDiffReady || activeRepositoryCheckoutPending}
                          title={isInitialDiffLoading ? "准备中..." : "Push 推送"}
                          aria-label={isInitialDiffLoading ? "准备中" : "Push 推送"}
                          className=" inline-flex h-7 items-center justify-center gap-1 rounded-md border border-border px-2 text-[11px]  disabled:opacity-50 disabled:cursor-not-allowed hover:bg-background-interactive hover:text-foreground transition-colors cursor-pointer "
                        >
                          {isInitialDiffLoading ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : (
                            <Upload className="size-3.5" />
                          )}
                          <span>Push</span>
                        </button>
                      </div>
                    )}

                    {hasPending && isDiffReady && (
                      <button
                        id={"git-reject-all-button"}
                        onClick={() => {
                          openRejectDialog()
                        }}
                        disabled={running !== null}
                        className="inline-flex items-center gap-1 rounded-md border border-destructive/50 text-destructive px-2 py-1 text-[11px] disabled:opacity-50 disabled:cursor-not-allowed hover:bg-destructive/10 transition-colors"
                      >
                        <Undo2 className="size-3.5" />
                        {running === "reject" ? "全部回退中..." : "全部回退"}
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      id="git-refresh-button"
                      onClick={() => {
                        onReloadCatalog()
                        void refresh({ meta: true, diff: true })
                      }}
                      disabled={loading}
                      title="刷新"
                      aria-label="刷新"
                      className={cn(
                        "group inline-flex items-center gap-1.5 rounded-xl px-3 py-1 text-[11px] font-medium",
                        "border border-border/80 bg-background/60  cursor-pointer ",
                        "active:scale-[0.97] transition-all duration-200",
                        loading &&
                          "border-blue-400/60 text-blue-600 dark:text-blue-400 bg-blue-50/50 dark:bg-blue-950/30",
                        "disabled:cursor-not-allowed"
                      )}
                    >
                      <RefreshCw
                        className={cn(
                          "size-3.5 transition-transform duration-300",
                          loading ? "animate-spin" : "group-hover:rotate-90"
                        )}
                      />
                      {loading ? "刷新中..." : "刷新"}
                    </button>
                    <button
                      id="git-pull-button"
                      onClick={() => {
                        void runPull()
                      }}
                      disabled={pulling || loading || unresolvedRepository || checkoutRefreshPending || activeRepositoryCheckoutPending}
                      title={activeRepositoryCheckoutPending ? "目标仓库正在切换分支" : "Pull 远端代码"}
                      aria-label="Pull 远端代码"
                      className={cn(
                        "group inline-flex items-center gap-1.5 rounded-xl px-3 py-1 text-[11px] font-medium",
                        "border border-border/80 bg-background/60  cursor-pointer ",
                        "active:scale-[0.97] transition-all duration-200",
                        pulling &&
                          "border-blue-400/60 text-blue-600 dark:text-blue-400 bg-blue-50/50 dark:bg-blue-950/30",
                        "disabled:cursor-not-allowed"
                      )}
                    >
                      <ArrowDown
                        className={cn(
                          "size-3.5 transition-transform duration-300",
                          pulling ? "animate-bounce" : "group-hover:translate-y-0.5"
                        )}
                      />
                      {pulling ? "拉取中..." : "Pull"}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <div className="flex min-h-0 flex-1" aria-busy={loading}>
        {/* 左侧：变更文件 tree 列表 */}
        <div
          className={cn(
            "flex min-h-0 flex-col bg-background-elevated",
            shouldExpandEmptyDiffState
              ? "min-w-0 flex-1"
              : "w-[min(340px,42%)] shrink-0 border-r border-border/70"
          )}
        >
          <div className="shrink-0 border-b border-border/70 px-3 py-2">
            {combinedError && (
              <div className="flex min-w-0 items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
                <AlertCircle className="size-3.5 mt-0.5 shrink-0" />
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                  {combinedError}
                </span>
              </div>
            )}
            {isDiffReady && hasGitRepo && visibleDiffFiles.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-muted-foreground">
                  已选择{" "}
                  <span className="font-semibold text-foreground">{selectedTotals.fileCount}</span>{" "}
                  / {visibleDiffFiles.length} 个文件
                </div>
                <button
                  type="button"
                  className="inline-flex items-center rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-background-interactive hover:text-foreground"
                  onClick={() => {
                    setSelectedFilePaths(
                      allVisibleFilesSelected
                        ? new Set()
                        : new Set(visibleDiffFiles.map((file) => file.path))
                    )
                  }}
                >
                  {allVisibleFilesSelected ? "取消全选" : "全选文件"}
                </button>
              </div>
            )}
          </div>
          <div className="right-panel-scroll min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden">
            {hasGitRepo && checkoutRefreshPending && (
              <p role="status" className="px-3 py-4 text-xs text-muted-foreground">
                {loading ? "正在读取当前分支的文件变更…" : "请刷新以读取当前分支的文件变更。"}
              </p>
            )}
            {hasGitRepo && isInitialDiffLoading && !checkoutRefreshPending && (
              <div className="rounded-xl border border-border/70 bg-muted/10 px-4 py-8">
                <div className="mx-auto max-w-[360px] text-center">
                  <div className="mx-auto mb-3 flex size-11 items-center justify-center rounded-full border border-blue-500/25 bg-blue-500/10">
                    <Loader2 className="size-5 animate-spin text-blue-600 dark:text-blue-400" />
                  </div>
                  <div className="text-sm font-medium text-foreground">文件变更加载中</div>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    Git 仓库信息已就绪，正在读取文件变更和 diff，请稍候。
                  </p>
                  <div className="mt-4 space-y-2">
                    <div className="h-10 rounded-lg border border-border/60 bg-background/80 animate-pulse" />
                    <div className="h-10 rounded-lg border border-border/60 bg-background/70 animate-pulse" />
                    <div className="h-24 rounded-lg border border-border/60 bg-background/60 animate-pulse" />
                  </div>
                </div>
              </div>
            )}
            {(metaState || diffState) && !hasGitRepo && (
              <div className="rounded-md border border-border/70 bg-muted/30 p-3 text-xs text-muted-foreground">
                当前任务未关联 Git 仓库。请先在工作区选择器绑定 Git 仓库路径。
              </div>
            )}
            {hasGitRepo && diffState?.success === false && !diffLoading && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
                文件变更加载失败，分支与仓库信息已就绪。可点击右上角“刷新”重试。
              </div>
            )}
            {isDiffReady && hasGitRepo && (
              <>
                {skippedDirs.length > 0 && (
                  <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs leading-5 text-amber-700 dark:text-amber-300">
                    <div className="font-medium">
                      已跳过未加入 .gitignore 的大目录；建议加入 .gitignore 文件长期隐藏
                    </div>
                    <div className="mt-1 space-y-1">
                      {skippedDirItems.map((item) => {
                        const isIgnoring = ignoringPath === item.ignoreKey
                        return (
                          <div
                            key={item.dir}
                            className="flex min-w-0 items-center justify-between gap-2 rounded-sm bg-background/45 px-2 py-1"
                          >
                            <span className="min-w-0 truncate font-mono" title={item.dir}>
                              {item.displayPath}
                            </span>
                            <IconPopoverButton
                              icon={
                                isIgnoring ? (
                                  <Loader2 className="size-3 animate-spin" />
                                ) : (
                                  <EyeOff className="size-3" />
                                )
                              }
                              popoverContent="加入 .gitignore"
                              aria-label={`将目录 ${item.dir} 加入 .gitignore`}
                              align="end"
                              stopPropagation
                              disabled={hasPendingCheckout(pendingCheckoutRoots, item.repo) || Boolean(ignoringPath && !isIgnoring)}
                              className={cn(
                                "shrink-0 text-amber-700 hover:bg-amber-500/15 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200",
                                ignoringPath &&
                                  !isIgnoring &&
                                  "cursor-not-allowed opacity-40 hover:bg-transparent"
                              )}
                              onClick={() => {
                                void handleAddGitignoreEntry(item.dir, "directory", item.repo)
                              }}
                            />
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
                {omittedFileCount > 0 && (
                  <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300">
                    当前变更文件较多，为避免卡顿仅展示前 {visibleFilesCount}{" "}
                    个文件。请先提交或回退部分改动后再查看全部详情。
                  </div>
                )}
                {visibleDiffFiles.length === 0 ? (
                  <div className="rounded-2xl border border-emerald-500/20 bg-[radial-gradient(circle_at_top,_rgba(16,185,129,0.10),_transparent_50%),linear-gradient(180deg,rgba(255,255,255,0.92),rgba(248,250,252,0.92))] px-5 py-8 dark:bg-[radial-gradient(circle_at_top,_rgba(16,185,129,0.12),_transparent_42%),linear-gradient(180deg,rgba(10,16,24,0.96),rgba(10,16,24,0.88))]">
                    <div className="mx-auto max-w-[620px]">
                      <div className="inline-flex items-center rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                        工作区状态正常
                      </div>

                      <div className="mt-4 text-center">
                        <div className="mx-auto mb-3 flex size-11 items-center justify-center rounded-full border border-emerald-500/30 bg-emerald-500/10 shadow-sm">
                          <CheckCircle2 className="size-5 text-emerald-600 dark:text-emerald-400" />
                        </div>
                        <div className="text-base font-semibold text-foreground">
                          没有待审批改动
                        </div>
                        <p className="mt-2 text-sm leading-6 text-muted-foreground">
                          Git 已完成本次扫描，在当前查看范围内没有发现需要展示的净变更。
                        </p>
                      </div>

                      <div className="mt-5 grid gap-2 sm:grid-cols-3">
                        <div className="rounded-xl border border-border/70 bg-background/80 px-3 py-3 text-left">
                          <div className="text-[11px] font-medium text-muted-foreground">
                            可展示净变更
                          </div>
                          <div className="mt-1 text-base font-semibold text-foreground">
                            0 个文件
                          </div>
                        </div>
                        <div className="rounded-xl border border-border/70 bg-background/80 px-3 py-3 text-left">
                          <div className="text-[11px] font-medium text-muted-foreground">
                            当前查看范围
                          </div>
                          <div className="mt-1 truncate font-mono text-sm font-semibold text-foreground">
                            {activeRepositoryLabel}
                          </div>
                        </div>
                        <div className="rounded-xl border border-border/70 bg-background/80 px-3 py-3 text-left">
                          <div className="text-[11px] font-medium text-muted-foreground">
                            下次出现改动时
                          </div>
                          <div className="mt-1 text-sm font-semibold text-foreground">
                            这里会自动恢复 diff 列表
                          </div>
                        </div>
                      </div>

                      <div className="mt-4 grid gap-3 lg:grid-cols-[1.15fr,0.85fr]">
                        <div className="rounded-xl border border-border/70 bg-background/75 p-4">
                          <div className="text-sm font-medium text-foreground">为什么会这样</div>
                          <ul className="mt-3 space-y-2 text-xs leading-5 text-muted-foreground">
                            <li className="flex items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
                              文件被{" "}
                              <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                                .gitignore
                              </code>{" "}
                              或工作区规则忽略，因此不会进入审批列表
                            </li>
                            <li className="flex items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
                              文件改动后又恢复为原内容，最终相对基线的净变更为 0
                            </li>
                            <li className="flex items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
                              当前改动发生在别的子仓库或查看范围之外，可切换“操作仓库”再确认
                            </li>
                          </ul>
                        </div>

                        <div className="rounded-xl border border-border/70 bg-background/75 p-4">
                          <div className="text-sm font-medium text-foreground">
                            接下来可以做什么
                          </div>
                          <ul className="mt-3 space-y-2 text-xs leading-5 text-muted-foreground">
                            <li className="flex items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-emerald-500/70" />
                              继续编辑文件，新的可跟踪净变更会在这里自动出现
                            </li>
                            <li className="flex items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-emerald-500/70" />
                              点击右上角“刷新”立即重新扫描当前工作区状态
                            </li>
                            <li className="flex items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-emerald-500/70" />
                              如果当前工作区是多仓库结构，先切换“操作仓库”再查看更精确的范围
                            </li>
                          </ul>
                          <div className="mt-4 flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                void refresh()
                              }}
                              disabled={loading}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-background/90 px-3 py-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-background-interactive disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
                              重新刷新
                            </button>
                            <div className="inline-flex items-center rounded-lg border border-border/70 bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                              {hasMultipleRepositories
                                ? "可切换子仓库缩小范围"
                                : "当前范围已是完整工作区"}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="space-y-3">
                      {repositoryTreeGroups.map((group) => {
                        const repositoryKey = group.repositoryKey
                        const isCollapsed = collapsedRepositoryPaths.has(repositoryKey)
                        const selectedInGroup = group.files.filter((file) =>
                          selectedFilePaths.has(file.path)
                        )
                        const allGroupFilesSelected =
                          group.files.length > 0 && selectedInGroup.length === group.files.length
                        const someGroupFilesSelected =
                          selectedInGroup.length > 0 && !allGroupFilesSelected
                        const collapsedDirectoryIds = getCollapsedDirectoryIds(
                          repositoryKey,
                          collapsedDirectoryPaths
                        )
                        const treeRows = flattenGitPanelFileTree(group.tree, collapsedDirectoryIds)
                        return (
                          <section
                            key={repositoryKey}
                            className="overflow-hidden bg-background-elevated"
                          >
                            {hasMultipleRepositories && group.repo && (
                              <div className="flex items-center justify-between gap-3 border-b border-border/70 bg-blue-500/5 px-3 py-2">
                                <label className="inline-flex min-w-0 flex-1 items-center gap-2 text-xs font-semibold">
                                  <TreeSelectionCheckbox
                                    checked={allGroupFilesSelected}
                                    indeterminate={someGroupFilesSelected}
                                    ariaLabel={`选择仓库 ${group.repo.displayPath}`}
                                    onChange={() =>
                                      setFilePathsSelected(
                                        group.files.map((file) => file.path),
                                        !allGroupFilesSelected
                                      )
                                    }
                                  />
                                  <button
                                    type="button"
                                    className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
                                    aria-label={isCollapsed ? "展开仓库" : "折叠仓库"}
                                    aria-expanded={!isCollapsed}
                                    onClick={(event) => {
                                      event.preventDefault()
                                      event.stopPropagation()
                                      toggleRepositoryCollapsed(repositoryKey)
                                    }}
                                  >
                                    {isCollapsed ? (
                                      <ChevronRight className="size-3.5" />
                                    ) : (
                                      <ChevronDown className="size-3.5" />
                                    )}
                                  </button>
                                  <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-blue-500/25 bg-blue-500/10">
                                    <GitBranch className="size-3.5 text-blue-700 dark:text-blue-300" />
                                  </span>
                                  <span className="shrink-0 rounded border border-blue-500/25 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium leading-none text-blue-700 dark:text-blue-300">
                                    仓库
                                  </span>
                                  <span
                                    className="truncate font-mono text-foreground"
                                    title={group.repo.path}
                                  >
                                    {group.repo.displayPath}
                                  </span>
                                </label>
                                <div className="flex shrink-0 items-center gap-2 text-[11px] font-medium text-muted-foreground">
                                  <span className="rounded-full border border-border/70 bg-background/80 px-2 py-0.5">
                                    {selectedInGroup.length}/{group.files.length}
                                  </span>
                                </div>
                              </div>
                            )}
                            <div className={cn("divide-y-0", isCollapsed && "hidden")}>
                              {treeRows.map((row) =>
                                renderFileTreeRow(row, group.repo, repositoryKey)
                              )}
                            </div>
                          </section>
                        )
                      })}
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </div>
        {!shouldExpandEmptyDiffState && (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background-elevated">
            {isDiffReady && visibleDiffFiles.length > 0 && renderDiffPane()}
          </div>
        )}
      </div>

      <GitCommitDialog
        open={!hasCheckoutRefresh(checkoutRefreshRoots, commitRepository) && submitAction === "commit"}
        running={running === "commit"}
        submitDisabled={commitRepositoryCheckoutPending}
        branch={
          hasMultipleRepositories
            ? (commitRepository && commitRepositorySnapshots.current.get(commitRepository.path)?.branch) || "-"
            : commitSnapshot.current.branch || "-"
        }
        fileCount={commitSelectedTotals.fileCount}
        additions={commitSelectedTotals.additions}
        deletions={commitSelectedTotals.deletions}
        cardNumber={commitCardNumber}
        commitType={commitType}
        commitMessage={commitMessage}
        commitHistory={commitHistory}
        preferredTaskText={branchName}
        repositories={repositories}
        currentRepositoryLabel={authorizedPath ?? pickedWorkspace?.path ?? workspacePath ?? undefined}
        onSelectAllRepositories={catalog.length > 1 ? () => {
          setSubmitAction(null)
          onOpenMultiCommit({ cardNumber: commitCardNumber, commitType, commitMessage, history: commitHistory })
        } : undefined}
        repositoryPath={commitRepositoryPath}
        repositoryLoading={commitMetaLoading}
        isWorktree={
          hasMultipleRepositories
            ? Boolean(commitMetaState?.isWorktree)
            : Boolean(metaState?.isWorktree)
        }
        onOpenChange={(open) => {
          if (!open) {
            commitMetaRequestIdRef.current += 1
            resetCommitForm()
            setCommitRepositoryPath(null)
            setCommitMetaState(null)
            setCommitMetaLoading(false)
            setSubmitAction(null)
          }
        }}
        onRepositoryPathChange={selectCommitRepository}
        onCardNumberChange={handleCommitCardNumberChange}
        onCommitTypeChange={(value) => setCommitType(value as CommitType)}
        onCommitMessageChange={setCommitMessage}
        onHistorySelect={applyCommitHistoryRecord}
        onSubmit={() => {
          void runSubmit("commit")
        }}
      />
      <GitRejectDialog
        open={!checkoutRefreshPending && rejectDialogOpen}
        running={running === "reject"}
        isSubmitDisabled={(paths) => hasPendingCheckout(pendingCheckoutRoots, resolveActionRepository(paths))}
        loading={rejectDialogLoading}
        selectionSeed={rejectDialogSelectionSeed}
        files={rejectDialogFiles}
        omittedFileCount={rejectDialogOmittedFileCount}
        onOpenChange={(open) => {
          setRejectDialogOpen(open)
          if (!open) {
            rejectDialogRequestIdRef.current += 1
            setRejectDialogLoading(false)
          }
        }}
        onSubmit={(filePaths) => {
          void runReject(filePaths)
        }}
      />
      <GitPushDialog
        open={!checkoutRefreshPending && submitAction === "push"}
        running={running === "push"}
        submitDisabled={activeRepositoryCheckoutPending || Boolean(authorizedPath && !pushMetaState?.panelRevision)}
        loading={pushMetaLoading}
        branch={
          pushMetaState?.worktreeBranch ||
          activeRepository?.displayPath ||
          metaState?.worktreeBranch ||
          "-"
        }
        pendingCommits={
          pushMetaLoading ? undefined : (pushMetaState?.pendingCommits ?? (authorizedPath ? undefined : metaState?.pendingCommits))
        }
        onOpenChange={(open) => {
          if (!open) {
            pushMetaRequestIdRef.current += 1
            setPushMetaLoading(false)
            setPushMetaState(null)
            setSubmitAction(null)
          }
        }}
        onCancelPush={() => activePush.current?.abort()}
        onSubmit={(mode) => {
          void runSubmit("push", mode)
        }}
      />
    </div>
  )
}
