import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react"
import {
  FolderOpen,
  FileDiff,
  Globe,
  Maximize,
  MessageSquareText,
  Minimize,
  PanelRightClose,
  Plus,
  Search
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { continueWorkspaceFilesDeduped, getCachedWorkspaceFileScan, isWorkspaceFileScanSnapshot, loadWorkspaceFilesDeduped } from "@/lib/workspace-file-load"
import { searchWorkspacePreviewPaths } from "@/lib/workspace-file-tree-projection"
import { PreviewFileIcon } from "../panels/TurnPreviewTabOverview"
import { useAppStore } from "@/lib/store"
import { useThreadContext, useThreadStateSelector, type ThreadState } from "@/lib/thread-context"

const BrowserPanel = lazy(() => import("../browser/BrowserPanel").then(({ BrowserPanel }) => ({ default: BrowserPanel })))
const RightPanel = lazy(() => import("../panels/RightPanel").then(({ RightPanel }) => ({ default: RightPanel })))
const selectWorkspacePath = (state: ThreadState) => state.workspacePath

interface ActionsProps {
  onNewTab: () => void
  onShowAuxiliary?: () => void
  fullView: boolean
  onToggleFullView: () => void
  onCollapse: () => void
}

export function WorkflowInspectorActions({
  onNewTab,
  onShowAuxiliary,
  fullView,
  onToggleFullView,
  onCollapse
}: ActionsProps) {
  const FullViewIcon = fullView ? Minimize : Maximize
  return (
    <div className="flex min-w-max flex-1 items-center gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="mr-1.5 size-7"
        title="新增标签"
        aria-label="新增标签"
        onClick={onNewTab}
      >
        <Plus aria-hidden className="size-4" />
      </Button>
      {onShowAuxiliary && (
        <Button type="button" variant="ghost" size="icon-sm" className="size-7"
          title="打开辅助对话" aria-label="打开辅助对话" onClick={onShowAuxiliary}>
          <MessageSquareText aria-hidden className="size-4" />
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="ml-auto size-7"
        title={fullView ? "退出全视图" : "全视图"}
        aria-label="全视图"
        aria-pressed={fullView}
        onClick={onToggleFullView}
      >
        <FullViewIcon aria-hidden className="size-4" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-7"
        title="收起侧边面板"
        aria-label="收起侧边面板"
        onClick={onCollapse}
      >
        <PanelRightClose aria-hidden className="size-4" />
      </Button>
    </div>
  )
}

const destinations = [
  { mode: "files", label: "文件", description: "查看工作区文件", icon: FolderOpen },
  { mode: "browser", label: "浏览器", description: "浏览网页和预览应用", icon: Globe },
  { mode: "git", label: "审查", description: "查看 Git 变更与差异", icon: FileDiff }
] as const

function WorkflowInspectorGit({ threadId }: { threadId: string }): React.JSX.Element {
  useLayoutEffect(() => {
    useAppStore.setState({ mountedWorkflowGitReviewThreadId: threadId })
    return () => {
      if (useAppStore.getState().mountedWorkflowGitReviewThreadId === threadId) {
        useAppStore.setState({ mountedWorkflowGitReviewThreadId: null })
      }
    }
  }, [threadId])
  return <RightPanel threadId={threadId} moduleMode="git" listenForResourcePreview={false} observeCompletedResources={false} />
}

export function WorkflowInspectorNewTab({ threadId, tabId, browserThreadId, workspacePath, resource, url, fullscreen, onFullscreenChange, onOpenAuxiliary, openingAuxiliary }: {
  threadId: string
  tabId: string
  browserThreadId?: string
  workspacePath: string | null
  resource?: "browser" | "git" | "files"
  url?: string
  fullscreen?: boolean
  onFullscreenChange?: (fullscreen: boolean) => void
  onOpenAuxiliary?: () => void
  openingAuxiliary?: boolean
}) {
  const selectResource = useAppStore((state) => state.setWorkflowInspectorResource)
  const browserOwner = browserThreadId ?? threadId
  const browserWorkspacePath = useThreadStateSelector(resource === "browser" ? browserOwner : null, selectWorkspacePath)
  const handleInitialUrl = useCallback((target: string) => {
    useAppStore.getState().clearWorkflowInspectorBrowserUrl(threadId, target)
  }, [threadId])

  if (resource === "browser") return (
    <Suspense fallback={<span role="status" className="p-3 text-sm">正在打开浏览器…</span>}>
      <BrowserPanel compact threadId={browserOwner} workspacePath={browserWorkspacePath} initialUrl={url}
        onInitialUrlHandled={handleInitialUrl} fullscreen={fullscreen} onFullscreenChange={onFullscreenChange} />
    </Suspense>
  )
  if (resource === "git") return (
    <Suspense fallback={<span role="status" className="p-3 text-sm">正在打开 Git 面板…</span>}>
      <WorkflowInspectorGit threadId={threadId} />
    </Suspense>
  )

  const options = onOpenAuxiliary ? [...destinations, {
    mode: "btw", label: "辅助对话", description: "在侧边面板中继续对话", icon: MessageSquareText
  } as const] : destinations
  return (
    <div className="@container/launcher min-h-0 flex-1 overflow-auto bg-background px-7 py-6">
      <WorkflowLocationSearch key={tabId} tabId={tabId} threadId={threadId} workspacePath={workspacePath} />
      <h2 className="mx-auto mb-4 mt-6 max-w-3xl pl-2 text-lg font-semibold">打开</h2>
      <div className="mx-auto grid max-w-3xl grid-cols-1 gap-x-8 gap-y-1 @min-[36rem]/launcher:grid-cols-2">
        {options.map(({ mode, label, description, icon: Icon }) => (
          <button
            key={mode}
            type="button"
            onClick={() => {
              if (mode === "btw") { onOpenAuxiliary?.(); return }
              if (mode === "git") useAppStore.getState().setGitChangeNoticePending(threadId, false)
              selectResource(threadId, mode, undefined, workspacePath)
            }}
            disabled={mode === "btw" && openingAuxiliary}
            className="flex min-w-0 items-center gap-3 rounded-xl px-2 py-2.5 text-left hover:bg-background-interactive focus-visible:outline-ring"
          >
            <span className="grid size-12 shrink-0 place-items-center rounded-xl bg-muted">
              <Icon aria-hidden className="size-6 text-muted-foreground" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold">{label}</span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground" title={description}>{description}</span>
            </span>
            <span aria-hidden className="shrink-0 rounded-full bg-muted px-3 py-1 text-xs">打开</span>
          </button>
        ))}
      </div>
    </div>
  )
}

function WorkflowLocationSearch({ threadId, tabId, workspacePath }: { threadId: string; tabId: string; workspacePath: string | null }) {
  const selectResource = useAppStore(state => state.setWorkflowInspectorResource)
  const [input, setInput] = useState("")
  const [showSuggestions, setShowSuggestions] = useState(false)
  const listId = useId()
  const locationInput = useRef<HTMLInputElement>(null)
  const location = input.trim()
  const browserUrl = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(location)
    ? `http://${location}`
    : /^https?:\/\//i.test(location) ? location : undefined
  // Unqualified inputs containing a slash already open workspace paths, including unindexed files.
  const domain = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?$/i.test(location)
  const address = browserUrl || (domain ? `https://${location}` : undefined)
  const parsed = address && !/\s/.test(location) ? URL.parse(address) : null
  const websiteHref = parsed && !parsed.username && !parsed.password ? parsed.href : undefined
  const windows = window.electron?.process?.platform === "win32"
  const pathInput = windows ? location.replace(/\\/g, "/") : location
  const directPath = pathInput.includes("/")
  const explicitPath = pathInput.startsWith("/") || /^(?:~|\.{1,2})(?:\/|$)/.test(pathInput) || (windows && /^[A-Za-z]:/.test(pathInput))
  const fileQuery = !browserUrl && workspacePath && !explicitPath ? location : ""
  const query = showSuggestions ? fileQuery : ""
  const [results, setResults] = useState<{ workspacePath: string; query: string; paths: string[]; partial: boolean; canContinue: boolean; failed: boolean }>()
  const [lookupRevision, setLookupRevision] = useState(0)
  const [highlight, setHighlight] = useState<string | null>(null)
  const { getThreadState } = useThreadContext()
  const hasHighlight = highlight !== null
  const enterAfterLookup = useRef<{ workspacePath: string | null; query: string } | null>(null)
  useEffect(() => {
    if (!query || !workspacePath) {
      setResults(undefined)
      return
    }
    // Keep the visible list stable while the user navigates its rows.
    if (hasHighlight) return
    const controller = new AbortController()
    const { signal } = controller
    const root = workspacePath
    const hasPendingSubmit = () => enterAfterLookup.current?.workspacePath === root && enterAfterLookup.current.query === query
    function finish(paths: string[], partial = false, canContinue = false, failed = false) {
      if (signal.aborted) return
      const focus = useAppStore.getState().workflowAgentFocusView
      if (focus?.kind !== "new-tab" || focus.tabId !== tabId || focus.resource || getThreadState(threadId).workspacePath !== root) return
      setResults({ workspacePath: root, query, paths, partial, canContinue, failed })
      if (hasPendingSubmit()) {
        enterAfterLookup.current = null
        if (!partial && paths.length) selectResource(threadId, "files", paths[0], root)
        else if (!partial && websiteHref) selectResource(threadId, "browser", websiteHref)
      }
    }
    async function search() {
      let page = getCachedWorkspaceFileScan(root)
      if (!page) {
        const state = getThreadState(threadId)
        if (state.workspacePath === root && state.workspaceFiles?.length && isWorkspaceFileScanSnapshot(root, state.workspaceFiles)) {
          const paths = await searchWorkspacePreviewPaths(state.workspaceFiles, query, signal)
          if (signal.aborted) return
          if (paths[0] === query || (paths.length && !hasPendingSubmit())) {
            const partial = paths[0] !== query
            finish(paths, partial, partial)
            return
          }
        }
        page = await loadWorkspaceFilesDeduped(threadId, root, { signal })
      }
      if (!page.success) return finish([], true, true, true)
      let paths = await searchWorkspacePreviewPaths(page.files, query, signal)
      if (!signal.aborted && hasPendingSubmit() && paths[0] !== query && page.continuationAvailable) {
        // Other file panels can join this segment. Discard this tab's result
        // on cancellation, leaving the shared workspace cursor available.
        const next = await continueWorkspaceFilesDeduped(threadId, root).catch(() => null)
        if (signal.aborted) return
        if (!next?.success) {
          // The failed cursor was discarded. A new submit can start a fresh scan.
          finish(paths, true, true, true)
          return
        }
        page = next
        paths = await searchWorkspacePreviewPaths(page.files, query, signal)
      }
      const partial = paths[0] !== query && Boolean(page.truncated || page.continuationAvailable)
      finish(paths, partial, partial && Boolean(page.continuationAvailable))
    }
    const timer = window.setTimeout(() => { void search().catch(() => finish([], true, true, true)) }, 120)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [getThreadState, hasHighlight, lookupRevision, query, selectResource, tabId, threadId, websiteHref, workspacePath])
  const ready = results && results.workspacePath === workspacePath && results.query === query
  const matches = ready ? results.paths : []
  const fileLookupEmpty = ready && !results.partial && !matches.length
  const website = browserUrl || !workspacePath || fileLookupEmpty ? websiteHref : undefined
  const suggestions = Boolean(showSuggestions && (website || matches.length))
  const selected = highlight === null ? (matches.length && !directPath && !results?.partial ? 0 : -1) : matches.indexOf(highlight)
  const activeId = website ? `${listId}-url` : `${listId}-${selected}`

  function openLocation(event: FormEvent) {
    event.preventDefault()
    if (!location || !showSuggestions) return
    if (website) selectResource(threadId, "browser", website)
    else if (browserUrl) return
    else if (highlight === null && directPath) selectResource(threadId, "files", location, workspacePath)
    else if (query && (!ready || (results.partial && highlight === null))) {
      if (ready && !results.canContinue) return
      if (enterAfterLookup.current?.workspacePath === workspacePath && enterAfterLookup.current.query === query) return
      enterAfterLookup.current = { workspacePath, query }
      if (ready) {
        setResults(undefined)
        setLookupRevision(value => value + 1)
      }
    }
    else if (matches[selected]) selectResource(threadId, "files", matches[selected], workspacePath)
  }
  return (
    <form
      className="relative mx-auto flex max-w-3xl items-center gap-3 rounded-full border border-border bg-muted px-4 focus-within:border-ring"
      onSubmit={openLocation}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          enterAfterLookup.current = null
          setHighlight(null)
          setShowSuggestions(false)
        }
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === "Enter" && event.repeat) { event.preventDefault(); return }
        if (event.key === "Escape" && showSuggestions && location) {
          event.preventDefault()
          event.stopPropagation()
          enterAfterLookup.current = null
          setHighlight(null)
          locationInput.current?.focus()
          setShowSuggestions(false)
        } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && (website || matches.length || (!showSuggestions && location))) {
          event.preventDefault()
          if (matches.length) {
            const next = Math.max(0, Math.min(matches.length - 1, selected + (event.key === "ArrowDown" ? 1 : -1)))
            enterAfterLookup.current = null
            setHighlight(matches[next])
            locationInput.current?.focus()
            document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" })
          }
          setShowSuggestions(true)
        }
      }}
    >
      <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <input
        ref={locationInput}
        role="combobox"
        aria-autocomplete="list"
        aria-busy={Boolean(query && !ready)}
        aria-expanded={Boolean(suggestions)}
        aria-controls={suggestions ? listId : undefined}
        aria-activedescendant={suggestions && (website || selected >= 0) ? activeId : undefined}
        aria-label="输入文件路径或网址"
        placeholder="输入文件路径或网址"
        value={input}
        onChange={(event) => {
          enterAfterLookup.current = null
          setInput(event.target.value)
          setHighlight(null)
          setShowSuggestions(true)
        }}
        onFocus={() => setShowSuggestions(true)}
        className="h-12 w-full min-w-0 bg-transparent text-sm outline-none"
      />
      {query && !website && (!ready || !matches.length) && (
        <p role="status" className="absolute inset-x-0 top-full z-10 mt-1 rounded-xl border border-border bg-popover px-4 py-2 text-sm text-muted-foreground shadow-md">
          {!ready ? "正在搜索文件…" : results.failed ? "无法搜索文件，按 Enter 重试。" : results.canContinue ? "尚未找到匹配文件，按 Enter 继续查找。" : results.partial ? "已读取的文件中没有匹配结果" : "没有匹配结果"}
        </p>
      )}
      {suggestions && (
        <div id={listId} role="listbox" aria-label="打开位置"
          className="absolute inset-x-0 top-full z-10 mt-1 max-h-72 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-md">
          {website ? <button type="submit" role="option" aria-selected="true" id={`${listId}-url`} tabIndex={-1}
            onMouseDown={event => event.preventDefault()}
            className="flex w-full items-center gap-2 rounded-lg bg-muted px-3 py-2 text-left text-sm">
            <Globe aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="shrink-0">打开网站</span>
            <span className="truncate text-muted-foreground">— {website}</span>
          </button> : matches.map((path, index) => (
            <button key={path} type="button" role="option" id={`${listId}-${index}`} aria-selected={index === selected} tabIndex={-1}
              onMouseDown={event => event.preventDefault()} onClick={() => selectResource(threadId, "files", path, workspacePath)}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted aria-selected:bg-muted">
              <PreviewFileIcon path={path} />
              <span className="truncate">{path.slice(path.lastIndexOf("/") + 1)}</span>
              <span className="truncate text-muted-foreground">— {path}</span>
            </button>
          ))}
        </div>
      )}
    </form>
  )
}
