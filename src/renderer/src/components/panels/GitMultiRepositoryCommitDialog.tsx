import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react"
import { useWorkspaceTaskCard } from "@/components/git/use-workspace-task-card"
import { getGitPanelChangePresentation } from "@/lib/git-panel-change-presentation"
import {
  getGitPanelFileOperationPaths,
  type GitPanelFileSummary
} from "../../../../shared/git-panel-change-metadata"
import type { GitPanelRepository } from "../../../../shared/git-panel-repository"
import type { GitCommitHistoryRecord } from "../../../../shared/git-commit-history"
import { GitPanelChangeBadge } from "./GitPanelChangeBadge"
import { GitCommitDialog, type CommitType, type GitCommitDraft } from "./GitCommitDialog"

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
  reload
}: {
  group: CommitGroup
  running: boolean
  updateSelection: (selected: Set<string>) => void
  reload: () => void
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
  return (
    <section
      role="group"
      aria-label={`仓库 ${repo.path}`}
      className="rounded-md border border-border/70 p-2 text-xs"
    >
      <div className="flex items-start gap-2">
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
          className="flex min-w-0 flex-1 items-start gap-1 text-left"
        >
          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0" />
          )}
          <span className="break-all font-mono">{repo.path}</span>
        </button>
        <span className="shrink-0 text-muted-foreground">
          {repo.source === "authorized" ? "任务授权" : "工作区"}
        </span>
      </div>
      <div className="ml-5 mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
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
          className="ml-5 mt-2 rounded border border-input bg-background px-2 py-1"
          onChange={(event) => {
            setFilter(event.target.value)
            setLimit(FILE_PAGE_SIZE)
          }}
        />
      )}
      {expanded &&
        state === "ready" &&
        visibleFiles.slice(0, limit).map((file) => (
          <label key={file.path} className="ml-5 mt-1 flex items-center gap-2 py-0.5">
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
            <span
              className="min-w-0 flex-1 truncate font-mono"
              title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
            >
              {file.previousPath && <>{file.previousPath} → </>}
              {file.path}
            </span>
            <GitPanelChangeBadge change={getGitPanelChangePresentation(file)} />
          </label>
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
  onCommitted
}: {
  threadId: string
  workspacePath: string | null
  catalog: GitPanelRepository[]
  bindingRevision: number
  initialDraft: MultiRepositoryCommitDraft
  onClose: () => void
  onCommitted: () => void
}): React.JSX.Element {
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
    bindingRevision,
    catalog.map((repo) => groupScope(repo, bindingRevision)).sort()
  ])
  const liveCatalog = useRef({ catalog, key: catalogKey })
  const loadedCatalog = useRef<string | undefined>(undefined)
  const loadIds = useRef(new Map<string, number>())
  const userPickedCard = useRef(Boolean(initialDraft.cardNumber))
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
      patchGroup(repo.path, { state: "loading", error: undefined })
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
        // On an explicit retry retain only the files the user had already reviewed with the same scope.
        const selected = new Set<string>()
        if (
          previous?.preview &&
          previous.selected.size &&
          previous.preview.branch === preview.branch &&
          previous.preview.panelBindingVersion === preview.panelBindingVersion
        ) {
          const oldFiles = new Map(previous.preview.files.map((file) => [file.path, file]))
          for (const file of preview.files) {
            const old = oldFiles.get(file.path)
            if (
              previous.selected.has(file.path) &&
              old &&
              old.status === file.status &&
              old.previousPath === file.previousPath &&
              old.xy === file.xy &&
              old.companionXY === file.companionXY
            )
              selected.add(file.path)
          }
        }
        patchGroup(repo.path, { state: "ready", preview, selected })
        if (preview.panelCardNumber && !userPickedCard.current) {
          setDraft((old) =>
            old.cardNumber ? old : { ...old, cardNumber: preview.panelCardNumber! }
          )
        }
      } catch (cause) {
        if (current())
          patchGroup(repo.path, {
            state: "failed",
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
    const repos = liveCatalog.current.catalog
    const previous = new Map(latestGroups.current.map((group) => [group.repo.path, group]))
    const next = repos.map((repo) => {
      const receipt = successful.current.get(repo.path)
      if (receipt) return receipt
      const group = previous.get(repo.path)
      if (group?.scope === groupScope(repo, bindingRevision) && group.state !== "loading")
        return group
      return blankGroup(repo, bindingRevision)
    })
    // Keep the receipt visible if an authorization disappears after the commit.
    for (const receipt of successful.current.values()) {
      if (!next.some((group) => group.repo.path === receipt.repo.path)) next.push(receipt)
    }
    setGroups(next)
    const pending = next.filter((group) => group.state === "loading")
    let index = 0
    const worker = async () => {
      while (mounted.current && liveCatalog.current.key === catalogKey && index < pending.length) {
        await load(pending[index++].repo, catalogKey)
      }
    }
    for (let i = 0; i < Math.min(PREVIEW_CONCURRENCY, pending.length); i++) void worker()
  }, [bindingRevision, catalogKey, load, running])

  const visibleScopes = new Set(catalog.map((repo) => groupScope(repo, bindingRevision)))
  const visibleGroups = groups.filter(
    (group) => group.state === "submitted" || visibleScopes.has(group.scope)
  )
  const ready = visibleGroups.filter((group) => group.state === "ready")
  const count = ready.reduce((sum, group) => sum + group.selected.size, 0)
  const total = ready.reduce((sum, group) => sum + (group.preview?.files.length ?? 0), 0)
  const loading =
    groups.some((group) => group.state === "loading") || loadedCatalog.current !== catalogKey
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

  return (
    <GitCommitDialog
      open
      running={running}
      branch=""
      additions={0}
      deletions={0}
      fileCount={count}
      {...draft}
      commitHistory={initialDraft.history}
      submitDisabled={loading}
      formLocked={successful.current.size > 0}
      complete={complete}
      onOpenChange={(open) => {
        if (!open && !submitting.current) onClose()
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
      repositoryGroups={
        <div className="mx-4 space-y-2">
          <label className="flex items-center gap-2 text-xs font-medium">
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
          <div className="max-h-[34vh] space-y-2 overflow-y-auto">
            {visibleGroups.length === 0 && (
              <p className="p-2 text-xs text-muted-foreground">当前没有可用仓库</p>
            )}
            {visibleGroups.map((group) => (
              <RepositoryGroup
                key={group.repo.path}
                group={group}
                running={running || complete || (loading && group.state !== "ready")}
                updateSelection={(selected) => patchGroup(group.repo.path, { selected })}
                reload={() => {
                  if (!submitting.current) void load(group.repo, catalogKey, group)
                }}
              />
            ))}
          </div>
        </div>
      }
    />
  )
}
