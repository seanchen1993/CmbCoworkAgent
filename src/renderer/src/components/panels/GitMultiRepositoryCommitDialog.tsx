import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from "react"
import { ChevronDown, ChevronRight, GitBranch, Loader2 } from "lucide-react"
import { useWorkspaceTaskCard } from "@/components/git/use-workspace-task-card"
import { getGitPanelChangePresentation } from "@/lib/git-panel-change-presentation"
import {
  getGitPanelFileOperationPaths,
  type GitPanelFileSummary
} from "../../../../shared/git-panel-change-metadata"
import type { GitPanelRepository } from "../../../../shared/git-panel-repository"
import type { GitCommitHistoryRecord } from "../../../../shared/git-commit-history"
import { cn } from "@/lib/utils"
import { GitPanelColumns, GitPanelEmptyPreview } from "./GitPanelColumns"
import { GitPanelChangeBadge, GitPanelFilePreviewButton } from "./GitPanelChangeBadge"
import { GitCommitDialog, type CommitType, type GitCommitDraft } from "./GitCommitDialog"
import { DiffDisplay } from "@/components/chat/DiffDisplay"
import { isBinaryFile } from "@/lib/file-types"
import {
  GitCommitButton,
  GitRefreshButton,
  GitPreviewTitle,
  panelFrame,
  toolbarRow,
  repositoryHeading,
  fileRow,
  previewHeading
} from "./GitPanelChrome"
import { GIT_BRANCH_REFRESH_EVENT } from "../../../../shared/git-branches"

type Preview = Awaited<ReturnType<typeof window.api.workspace.getManualCommitFiles>>
type GroupState = "loading" | "ready" | "failed" | "submitting" | "submitted"

interface CommitGroup {
  repo: GitPanelRepository
  scope: string
  state: GroupState
  preview?: Preview
  selected: Set<string>
  error?: string
  sha?: string
  warning?: string
  refreshing?: boolean
}

const FILE_PAGE_SIZE = 50
const PREVIEW_CONCURRENCY = 3
const EMPTY_FILES: GitPanelFileSummary[] = []

function groupScope(repo: GitPanelRepository, bindingRevision: number): string {
  return JSON.stringify([
    repo.path,
    repo.source,
    repo.branch,
    repo.source === "authorized" ? bindingRevision : null
  ])
}

function blankGroup(repo: GitPanelRepository, bindingRevision: number): CommitGroup {
  return { repo, scope: groupScope(repo, bindingRevision), state: "loading", selected: new Set() }
}

function requestTarget(repo: GitPanelRepository) {
  return { worktreePath: repo.path, panelRepository: repo.source === "authorized" }
}

function RepositoryFileDiff({
  threadId,
  group,
  file
}: {
  threadId: string
  group: CommitGroup
  file: string
}): React.JSX.Element {
  const [result, setResult] = useState<{ diff?: string; error?: string }>()
  const binary = isBinaryFile(file.split(/[\\/]/).pop() || file)
  const { repo, preview } = group
  const request = useRef<() => void>(undefined)
  const worktreePath = repo.path
  const panelRepository = repo.source === "authorized"
  const panelRevision = preview?.panelRevision
  const panelBindingVersion = preview?.panelBindingVersion
  useEffect(() => {
    if (binary || !panelRevision) return
    let current = true
    let reading = false
    let queued = false
    // File notifications during a read queue one follow-up without discarding
    // a completed diff for the same file and checkout.
    const refresh = async () => {
      queued = true
      if (reading) return
      reading = true
      while (current && queued) {
        queued = false
        try {
          const response = await window.api.workspace.getGitPanelFileDiff(threadId, file, {
            worktreePath,
            panelRepository,
            panelRevision,
            panelBindingVersion
          })
          if (!current) return
          if (!response.success || response.taskId !== threadId || !response.file) {
            throw new Error(response.error || "读取文件差异失败")
          }
          setResult({ diff: response.file.diff })
        } catch (error) {
          if (current)
            setResult({ error: error instanceof Error ? error.message : "读取文件差异失败" })
        }
      }
      reading = false
    }
    request.current = () => {
      void refresh()
    }
    return () => {
      current = false
      request.current = undefined
    }
  }, [binary, file, panelBindingVersion, panelRepository, panelRevision, threadId, worktreePath])
  useEffect(() => {
    request.current?.()
  }, [preview])
  if (binary) return <p>二进制文件无法展示文本差异</p>
  if (result?.error) return <p role="alert">{result.error}</p>
  if (!result) return <p role="status">正在读取文件差异</p>
  return result.diff ? <DiffDisplay diff={result.diff} filePath={file} /> : <p>无文本差异</p>
}

function CheckAll({
  label,
  count,
  total,
  disabled,
  toggle
}: {
  label: string
  count: number
  total: number
  disabled: boolean
  toggle: (checked: boolean) => void
}): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (input.current) input.current.indeterminate = count > 0 && count < total
  }, [count, total])
  return (
    <input
      ref={input}
      type="checkbox"
      aria-label={label}
      className="size-3.5 shrink-0 accent-blue-600"
      checked={total > 0 && count === total}
      disabled={disabled || total === 0}
      onChange={(event) => toggle(event.target.checked)}
    />
  )
}

function selectedPaths(files: GitPanelFileSummary[], checked: boolean): Set<string> {
  return new Set(checked ? files.map((file) => file.path) : [])
}

function RepositoryGroup({
  group,
  running,
  updateSelection,
  reload,
  onViewFile,
  viewedPath
}: {
  group: CommitGroup
  running: boolean
  updateSelection: (selected: Set<string>) => void
  reload: () => void
  onViewFile?: (file: string) => void
  viewedPath?: string
}): React.JSX.Element {
  const { repo, preview, state, selected } = group
  const files = preview?.files ?? EMPTY_FILES
  const [expanded, setExpanded] = useState(true)
  const [limit, setLimit] = useState(FILE_PAGE_SIZE)
  const [filter, setFilter] = useState("")
  const visibleFiles = useMemo(() => {
    const term = filter.trim().toLowerCase()
    return term ? files.filter((file) => file.path.toLowerCase().includes(term)) : files
  }, [files, filter])
  const branch = preview?.branch ?? repo.branch
  const Row = onViewFile ? "div" : "label"
  return (
    <section
      role="group"
      aria-label={`仓库 ${repo.path}`}
      className={
        onViewFile
          ? "@container/repo bg-background-elevated text-xs"
          : "rounded-md border border-border/70 p-2 text-xs"
      }
    >
      <div className={onViewFile ? repositoryHeading : "flex items-start gap-2"}>
        <CheckAll
          label="选择此仓库的全部文件"
          count={selected.size}
          total={files.length}
          disabled={running || state !== "ready"}
          toggle={(checked) => updateSelection(selectedPaths(files, checked))}
        />
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          title={onViewFile ? repo.path : undefined}
          className="flex min-w-0 flex-1 items-start gap-1 text-left"
        >
          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0" />
          )}
          {onViewFile && (
            <GitBranch className="hidden size-3.5 shrink-0 text-blue-700 @min-[16rem]/repo:block dark:text-blue-300" />
          )}
          <span
            dir={onViewFile ? "rtl" : undefined}
            title={onViewFile ? undefined : repo.path}
            className={cn("font-mono", onViewFile ? "min-w-0 truncate font-semibold" : "break-all")}
          >
            <bdi dir="auto">{repo.path}</bdi>
          </span>
        </button>
        {!onViewFile && (
          <span className="shrink-0 text-muted-foreground">
            {repo.source === "authorized" ? "任务授权" : "工作区"}
          </span>
        )}
      </div>
      <div
        className={cn(
          "flex flex-wrap items-center gap-2 text-muted-foreground",
          onViewFile ? "border-b border-border/60 px-3 py-1 text-[11px]" : "ml-5 mt-1"
        )}
      >
        {onViewFile && (
          <span className="shrink-0 rounded border border-blue-500/25 bg-background/80 px-1.5 py-0.5 text-[10px] text-blue-700 dark:text-blue-300">
            {repo.source === "authorized" ? "任务授权" : "工作区"}
          </span>
        )}
        {branch && <span className="break-all">分支 {branch}</span>}
        {state === "ready" && (
          <span>{files.length ? `已选 ${selected.size}/${files.length}` : "无变更"}</span>
        )}
        {(state === "loading" || state === "submitting") && (
          <span role="status" className="inline-flex items-center gap-1">
            <Loader2 className="size-3 animate-spin" />
            {state === "loading" ? "读取中" : "提交中"}
          </span>
        )}
        {state === "submitted" && (
          <span
            role="status"
            title={group.sha}
            className="font-mono text-emerald-700 dark:text-emerald-300"
          >
            已提交 {group.sha?.slice(0, 12)}
          </span>
        )}
        {group.warning && <span role="status">{group.warning}</span>}
        {state === "failed" && (
          <button type="button" disabled={running} className="underline" onClick={reload}>
            重新加载此仓库
          </button>
        )}
      </div>
      {group.error && (
        <p role="alert" className="ml-5 mt-1 break-words text-destructive">
          {group.error}
        </p>
      )}
      {expanded && state === "ready" && files.length > FILE_PAGE_SIZE && (
        <input
          aria-label="筛选此仓库文件"
          placeholder="筛选文件路径"
          value={filter}
          className="ml-5 mt-2 max-w-[calc(100%-1.25rem)] rounded border border-input bg-background px-2 py-1"
          onChange={(event) => {
            setFilter(event.target.value)
            setLimit(FILE_PAGE_SIZE)
          }}
        />
      )}
      {expanded &&
        state === "ready" &&
        visibleFiles.slice(0, limit).map((file) => (
          <Row
            key={file.path}
            className={cn(
              onViewFile ? fileRow : "ml-5 mt-1 flex min-w-0 items-center gap-2 py-0.5",
              onViewFile && "pl-2",
              onViewFile && viewedPath === file.path && "bg-blue-500/5"
            )}
          >
            <input
              type="checkbox"
              className="size-3.5 shrink-0 accent-blue-600"
              aria-label={`选择文件 ${file.path}`}
              disabled={running}
              checked={selected.has(file.path)}
              onChange={(event) => {
                const next = new Set(selected)
                if (event.target.checked) next.add(file.path)
                else next.delete(file.path)
                updateSelection(next)
              }}
            />
            {onViewFile ? (
              <GitPanelFilePreviewButton
                change={getGitPanelChangePresentation(file)}
                path={file.path}
                previousPath={file.previousPath}
                name={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
                expanded={viewedPath === file.path}
                onClick={() => onViewFile(file.path)}
              />
            ) : (
              <>
                <span
                  className="min-w-0 flex-1 truncate text-left font-mono"
                  title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
                >
                  {file.previousPath && <>{file.previousPath} → </>}
                  {file.path}
                </span>
                <GitPanelChangeBadge change={getGitPanelChangePresentation(file)} />
              </>
            )}
          </Row>
        ))}
      {expanded && state === "ready" && visibleFiles.length > limit && (
        <button
          type="button"
          className="ml-5 mt-1 text-xs underline"
          onClick={() => setLimit(limit + FILE_PAGE_SIZE)}
        >
          显示更多文件（已显示 {limit}/{visibleFiles.length}）
        </button>
      )}
    </section>
  )
}

export interface MultiRepositoryCommitDraft extends GitCommitDraft {
  history: GitCommitHistoryRecord[]
}

export function GitMultiRepositoryCommitDialog({
  threadId,
  workspacePath,
  catalog,
  bindingRevision,
  initialDraft,
  onClose,
  onCommitted,
  panelPicker,
  onRefreshCatalog
}: {
  threadId: string
  workspacePath: string | null
  catalog: GitPanelRepository[]
  bindingRevision: number
  initialDraft: MultiRepositoryCommitDraft
  onClose: () => void
  onCommitted: () => void
  panelPicker?: ReactNode
  onRefreshCatalog?: () => void
}): React.JSX.Element {
  const panel = Boolean(panelPicker)
  const [confirming, setConfirming] = useState(false)
  const [generation, setGeneration] = useState(0)
  const [refreshRequested, setRefreshRequested] = useState(false)
  const [viewing, setViewing] = useState<{ repo: string; path: string } | null>(null)
  const [panelHistory, setPanelHistory] = useState<GitCommitHistoryRecord[]>([])
  const [draft, setDraft] = useState<GitCommitDraft>(initialDraft)
  const [groups, setGroups] = useState<CommitGroup[]>(() =>
    catalog.map((repo) => blankGroup(repo, bindingRevision))
  )
  const latestGroups = useRef(groups)
  const [running, setRunning] = useState(false)
  const [confirmedPaths, setConfirmedPaths] = useState<Set<string>>(() => new Set())
  const [notices, setNotices] = useState<Map<string, string>>(() => new Map())
  const submitting = useRef(false)
  const mounted = useRef(false)
  const catalogKey = JSON.stringify([
    generation,
    bindingRevision,
    catalog.map((repo) => groupScope(repo, bindingRevision)).sort()
  ])
  const liveCatalog = useRef({ catalog, key: catalogKey })
  const loadedCatalog = useRef<string | undefined>(undefined)
  const loadedGeneration = useRef(generation)
  const loadIds = useRef(new Map<string, number>())
  const userPickedCard = useRef(Boolean(initialDraft.cardNumber))
  const hasAuthorizedRepository = catalog.some((repo) => repo.source === "authorized")
  useLayoutEffect(() => {
    if (!userPickedCard.current)
      setDraft((old) => (old.cardNumber ? { ...old, cardNumber: "" } : old))
  }, [bindingRevision, hasAuthorizedRepository])
  const { persistNow } = useWorkspaceTaskCard(workspacePath)
  useLayoutEffect(() => {
    liveCatalog.current = { catalog, key: catalogKey }
    latestGroups.current = groups
  }, [catalog, catalogKey, groups])
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const refreshPanel = useCallback(() => setRefreshRequested(true), [])

  useEffect(() => {
    if (!panel || confirming) return
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(refreshPanel, 200)
    }
    const unsubscribe = window.api.workspace.onFilesChanged((event) => {
      if (event.threadIds.includes(threadId)) schedule()
    })
    window.addEventListener(GIT_BRANCH_REFRESH_EVENT, schedule)
    return () => {
      clearTimeout(timer)
      unsubscribe()
      window.removeEventListener(GIT_BRANCH_REFRESH_EVENT, schedule)
    }
  }, [confirming, panel, refreshPanel, threadId])

  useEffect(() => {
    if (!panel || !confirming) return
    let current = true
    void window.api.gitPanel
      .getCommitHistory(threadId)
      .then((result) => {
        if (current) setPanelHistory(result.success ? result.records : [])
      })
      .catch(() => {
        if (current) setPanelHistory([])
      })
    return () => {
      current = false
    }
  }, [confirming, panel, threadId])

  const patchGroup = useCallback((path: string, patch: Partial<CommitGroup>) => {
    setGroups((previous) =>
      previous.map((group) => (group.repo.path === path ? { ...group, ...patch } : group))
    )
  }, [])

  const load = useCallback(
    async (repo: GitPanelRepository, key: string, previous?: CommitGroup) => {
      const id = (loadIds.current.get(repo.path) ?? 0) + 1
      loadIds.current.set(repo.path, id)
      const current = () =>
        mounted.current && liveCatalog.current.key === key && loadIds.current.get(repo.path) === id
      if (!current()) return
      if (!previous?.refreshing) patchGroup(repo.path, { state: "loading", error: undefined })
      try {
        const preview = await window.api.workspace.getManualCommitFiles(
          threadId,
          requestTarget(repo)
        )
        if (!current()) return
        if (
          !preview.success ||
          !preview.panelRevision ||
          (repo.source === "authorized" && !preview.panelBindingVersion)
        ) {
          throw new Error(preview.error || "未能读取可提交的文件，请重试")
        }
        // Keep selections made while a background read was in flight only for unchanged entries.
        setGroups((groups) =>
          groups.map((group) => {
            if (group.repo.path !== repo.path) return group
            const selected = new Set<string>()
            if (
              group.preview &&
              group.selected.size &&
              group.preview.branch === preview.branch &&
              group.preview.panelBindingVersion === preview.panelBindingVersion
            ) {
              const oldFiles = new Map(group.preview.files.map((file) => [file.path, file]))
              for (const file of preview.files) {
                const old = oldFiles.get(file.path)
                if (
                  group.selected.has(file.path) &&
                  old &&
                  old.status === file.status &&
                  old.previousPath === file.previousPath &&
                  old.xy === file.xy &&
                  old.companionXY === file.companionXY
                )
                  selected.add(file.path)
              }
            }
            return {
              ...group,
              state: "ready",
              refreshing: false,
              preview,
              selected,
              error: undefined
            }
          })
        )
        if (repo.source === "authorized" && !userPickedCard.current) {
          const cardNumber = preview.panelCardNumber ?? ""
          setDraft((old) => (old.cardNumber === cardNumber ? old : { ...old, cardNumber }))
        }
      } catch (cause) {
        if (current())
          patchGroup(repo.path, {
            state: "failed",
            refreshing: false,
            error: cause instanceof Error ? cause.message : "读取仓库失败"
          })
      }
    },
    [patchGroup, threadId]
  )

  const successful = useRef(new Map<string, CommitGroup>())
  useEffect(() => {
    if (running || loadedCatalog.current === catalogKey) return
    loadedCatalog.current = catalogKey
    const refreshAll = loadedGeneration.current !== generation
    loadedGeneration.current = generation
    const repos = liveCatalog.current.catalog
    const previous = new Map(latestGroups.current.map((group) => [group.repo.path, group]))
    const next = repos.map((repo) => {
      const receipt = successful.current.get(repo.path)
      if (receipt) return receipt
      const group = previous.get(repo.path)
      if (
        !refreshAll &&
        group?.scope === groupScope(repo, bindingRevision) &&
        group.state !== "loading" &&
        !group.refreshing
      )
        return group
      const blank = blankGroup(repo, bindingRevision)
      if (group?.scope === blank.scope && group.state === "ready") {
        return { ...group, refreshing: true }
      }
      return group?.scope === blank.scope ? { ...group, state: blank.state } : blank
    })
    // Keep the receipt visible if an authorization disappears after the commit.
    for (const receipt of successful.current.values()) {
      if (!next.some((group) => group.repo.path === receipt.repo.path)) next.push(receipt)
    }
    setGroups(next)
    const pending = next.filter((group) => group.state === "loading" || group.refreshing)
    let index = 0
    const worker = async () => {
      while (mounted.current && liveCatalog.current.key === catalogKey && index < pending.length) {
        const group = pending[index++]
        await load(group.repo, catalogKey, group)
      }
    }
    for (let i = 0; i < Math.min(PREVIEW_CONCURRENCY, pending.length); i++) void worker()
  }, [bindingRevision, catalogKey, generation, load, running])

  const visibleScopes = new Set(catalog.map((repo) => groupScope(repo, bindingRevision)))
  const visibleGroups = groups.filter(
    (group) => group.state === "submitted" || visibleScopes.has(group.scope)
  )
  const ready = visibleGroups.filter((group) => group.state === "ready")
  const count = ready.reduce((sum, group) => sum + group.selected.size, 0)
  const total = ready.reduce((sum, group) => sum + (group.preview?.files.length ?? 0), 0)
  const loading =
    groups.some((group) => group.state === "loading" || group.refreshing) ||
    loadedCatalog.current !== catalogKey
  useEffect(() => {
    if (!refreshRequested || loading || running || confirming) return
    setRefreshRequested(false)
    setGeneration((value) => value + 1)
    onRefreshCatalog?.()
  }, [confirming, loading, onRefreshCatalog, refreshRequested, running])
  const complete =
    confirmedPaths.size > 0 && [...confirmedPaths].every((path) => successful.current.has(path))
  const submit = async () => {
    if (
      submitting.current ||
      complete ||
      loading ||
      !count ||
      !draft.cardNumber.trim() ||
      !draft.commitMessage.trim()
    )
      return
    const selected = ready.filter((group) => group.selected.size && group.preview)
    const message = `${draft.cardNumber.trim()} #comment ${draft.commitType ? draft.commitType + ":" : ""}${draft.commitMessage.trim()} #CMBDevClaw`
    submitting.current = true
    setConfirmedPaths(
      (previous) => new Set([...previous, ...selected.map((group) => group.repo.path)])
    )
    setNotices((previous) => {
      const next = new Map(previous)
      for (const group of selected) next.delete(group.repo.path)
      return next
    })
    setRunning(true)
    let anyCommitted = false
    let workspaceCommitted = false
    try {
      for (const [index, group] of selected.entries()) {
        if (!mounted.current) break
        if (liveCatalog.current.key !== catalogKey) {
          setNotices((previous) => {
            const next = new Map(previous)
            for (const pending of selected.slice(index))
              next.set(pending.repo.path, "仓库或授权已变化，尚未提交，请重新确认。")
            return next
          })
          break
        }
        const preview = group.preview!
        const filePaths = [
          ...new Set(
            preview.files
              .filter((file) => group.selected.has(file.path))
              .flatMap(getGitPanelFileOperationPaths)
          )
        ]
        patchGroup(group.repo.path, { state: "submitting" })
        try {
          const result = await window.api.workspace.commitWorktree(threadId, message, filePaths, {
            ...requestTarget(group.repo),
            manualCommitSelection: true,
            panelRevision: preview.panelRevision,
            panelBindingVersion: preview.panelBindingVersion
          })
          if (!mounted.current) break
          if (!result.success) throw new Error(result.error || "提交失败")
          const receipt: CommitGroup = {
            ...blankGroup(group.repo, bindingRevision),
            state: "submitted",
            sha: result.commitSha,
            warning: result.warning
          }
          successful.current.set(group.repo.path, receipt)
          patchGroup(group.repo.path, { ...receipt, preview: undefined, error: undefined })
          anyCommitted = true
          if (group.repo.source === "workspace") workspaceCommitted = true
        } catch (cause) {
          if (mounted.current) {
            const error = cause instanceof Error ? cause.message : "提交失败"
            patchGroup(group.repo.path, { state: "failed", error })
            setNotices((previous) => new Map(previous).set(group.repo.path, error))
          }
        }
      }
    } finally {
      submitting.current = false
      if (mounted.current) {
        setRunning(false)
        if (workspaceCommitted) persistNow(draft.cardNumber.trim())
        if (anyCommitted) onCommitted()
      }
    }
  }

  const inPanel = panel && !confirming
  const repositoryGroups = (
    <div className={inPanel ? undefined : "mx-4 space-y-2"}>
      <label
        className={cn(
          "flex items-center gap-2 text-xs font-medium",
          inPanel && "sticky top-0 z-1 border-b border-border/70 bg-background-elevated px-3 py-2"
        )}
      >
        <CheckAll
          label="选择全部仓库的文件"
          count={count}
          total={total}
          disabled={running || loading || complete}
          toggle={(checked) =>
            setGroups((old) =>
              old.map((group) =>
                group.state === "ready"
                  ? { ...group, selected: selectedPaths(group.preview!.files, checked) }
                  : group
              )
            )
          }
        />
        全部仓库{" "}
        <span className="text-muted-foreground">
          已选 {count}/{total} 个可提交文件
        </span>
      </label>
      {complete && (
        <p role="status" className="text-xs text-emerald-700 dark:text-emerald-300">
          已完成本次提交（{confirmedPaths.size} 个仓库）
        </p>
      )}
      {[...notices].map(([path, message]) => {
        const group = visibleGroups.find((item) => item.repo.path === path)
        if (group?.error === message) return null
        return (
          <p key={path} role="alert" className="break-all text-xs text-destructive">
            {path} — {message}
          </p>
        )
      })}
      <div
        className={inPanel ? "divide-y divide-border/70" : "max-h-[34vh] space-y-2 overflow-y-auto"}
      >
        {visibleGroups.length === 0 && (
          <p className="p-2 text-xs text-muted-foreground">当前没有可用仓库</p>
        )}
        {visibleGroups.map((group) => (
          <RepositoryGroup
            key={group.repo.path}
            group={group}
            onViewFile={
              panel && !confirming
                ? (path) =>
                    setViewing((previous) =>
                      previous?.repo === group.repo.path && previous.path === path
                        ? null
                        : { repo: group.repo.path, path }
                    )
                : undefined
            }
            viewedPath={viewing?.repo === group.repo.path ? viewing.path : undefined}
            running={running || complete || (loading && group.state !== "ready")}
            updateSelection={(selected) => patchGroup(group.repo.path, { selected })}
            reload={() => {
              if (!submitting.current) void load(group.repo, catalogKey, group)
            }}
          />
        ))}
      </div>
    </div>
  )

  if (panel && !confirming) {
    const group = ready.find((item) => item.repo.path === viewing?.repo)
    const preview = group?.preview
    const file = preview?.files.find((item) => item.path === viewing?.path)
    const diffPane =
      group && preview && file ? (
        <>
          <div className={previewHeading}>
            <GitPreviewTitle change={getGitPanelChangePresentation(file)} path={file.path} />
            <p
              className="mt-1 truncate font-mono text-[11px] text-muted-foreground"
              title={group.repo.path}
            >
              {group.repo.path}
            </p>
          </div>
          <div className="right-panel-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2 text-xs">
            <RepositoryFileDiff
              key={JSON.stringify([
                group.scope,
                preview.panelRevision,
                preview.panelBindingVersion,
                file.path
              ])}
              threadId={threadId}
              group={group}
              file={file.path}
            />
          </div>
        </>
      ) : (
        <GitPanelEmptyPreview />
      )
    return (
      <div className={panelFrame}>
        <div className="shrink-0 border-b border-border/70 bg-background-elevated px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            <span className="font-semibold text-foreground">全部仓库</span>
            <span>·</span>
            <span>{visibleGroups.length} 个仓库</span>
            <span>·</span>
            <span className="font-medium text-blue-600 dark:text-blue-400">
              {total} 个可提交文件
            </span>
          </div>
          <div className={toolbarRow}>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {panelPicker}
              <GitCommitButton label="Commit" onClick={() => setConfirming(true)} />
            </div>
            <GitRefreshButton loading={loading} onClick={refreshPanel} />
          </div>
        </div>
        <GitPanelColumns preview={diffPane}>
          <div className="right-panel-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
            {repositoryGroups}
          </div>
        </GitPanelColumns>
      </div>
    )
  }
  return (
    <GitCommitDialog
      open
      running={running}
      branch=""
      additions={0}
      deletions={0}
      fileCount={count}
      {...draft}
      commitHistory={panel ? panelHistory : initialDraft.history}
      submitDisabled={loading}
      formLocked={successful.current.size > 0}
      complete={complete}
      onOpenChange={(open) => {
        if (open || submitting.current) return
        if (!panel) {
          onClose()
          return
        }
        successful.current.clear()
        setConfirmedPaths(new Set())
        setNotices(new Map())
        setConfirming(false)
        userPickedCard.current = false
        setDraft({ cardNumber: "", commitType: "", commitMessage: "" })
        refreshPanel()
      }}
      onCardNumberChange={(cardNumber) => {
        userPickedCard.current = true
        setDraft((previous) => ({ ...previous, cardNumber }))
      }}
      onCommitTypeChange={(commitType) => setDraft((previous) => ({ ...previous, commitType }))}
      onCommitMessageChange={(commitMessage) =>
        setDraft((previous) => ({ ...previous, commitMessage }))
      }
      onHistorySelect={(record) => {
        userPickedCard.current = true
        setDraft({
          cardNumber: record.cardNumber,
          commitType: record.commitType as CommitType,
          commitMessage: record.commitMessage
        })
      }}
      onSubmit={() => {
        void submit()
      }}
      repositoryGroups={repositoryGroups}
    />
  )
}
