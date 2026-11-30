import { Activity, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react"
import { ChevronRight, Code2, FileDiff, Maximize2, Minimize2, PanelLeftClose, PanelLeftOpen, Plus, X } from "lucide-react"
import { PreviewFileIcon, TurnPreviewTabOverview } from "./TurnPreviewTabOverview"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu"
import { TurnFileOpenButton } from "@/components/ui/turn-file-open-button"
import { cn } from "@/lib/utils"
import type { OpenResourcePreviewDetail } from "@/lib/resource-preview-events"
import { resolveResourcePreviewPaths } from "@/lib/resource-preview-paths"
import { createTurnPatchReader, TurnPatchView } from "../chat/TurnFileCard"
import type { FileViewerReadingPosition } from "@/components/tabs/FileViewer"
import { LazyFileViewer as FileViewer } from "@/components/tabs/lazy-file-viewer"

type Patch = NonNullable<OpenResourcePreviewDetail["turnFile"]>
type PreviewTab = {
  key: string
  slot?: string
  openedAt: number
  path: string
  absolutePath?: string
  patch?: Patch
  showMarkdownSource?: boolean
  reading: FileViewerReadingPosition
  tree: { query: string }
}

function tabId(tab: PreviewTab): string {
  return tab.slot ?? tab.key
}

function fileName(path: string): string {
  const parts = path.split(window.electron.process.platform === "win32" ? /[/\\]/ : "/")
  return parts.filter(Boolean).at(-1) || path
}

function fileTab(path: string, workspace: string | null): PreviewTab {
  const platform = window.electron.process.platform
  const resolved = resolveResourcePreviewPaths(path, workspace, platform, "absolute")
  const key = platform === "win32" ? resolved.fullPath.toLowerCase() : resolved.fullPath
  return {
    key: JSON.stringify(["file", key]),
    openedAt: Date.now(),
    path: resolved.inWorkspace ? resolved.workspaceFilePath.slice(1) : path,
    absolutePath: path,
    tree: { query: "" },
    reading: { scroll: { top: 0, left: 0 } }
  }
}

function patchTab(path: string, patch: Patch): PreviewTab {
  return {
    key: JSON.stringify([patch.turn, patch.id]),
    openedAt: Date.now(),
    path,
    absolutePath: patch.currentPath,
    patch,
    tree: { query: "" },
    reading: { scroll: { top: 0, left: 0 } }
  }
}

function requestedTab(request: OpenResourcePreviewDetail, workspace: string | null): PreviewTab {
  return request.turnFile ? patchTab(request.filePath, request.turnFile) : fileTab(request.filePath, workspace)
}

function blankFileTab(): PreviewTab {
  return { key: crypto.randomUUID(), path: "", openedAt: Date.now(),
    reading: { scroll: { top: 0, left: 0 } }, tree: { query: "" } }
}

type ClosedTab = { tab: PreviewTab; closedAt: number }
type TabState = { tabs: PreviewTab[]; closed: ClosedTab[]; active: number; intent: number }
function openTab(state: TabState, tab: PreviewTab, replaceActive = false): TabState {
  let existing = replaceActive ? state.active : state.tabs.findIndex(item => item.key === tab.key)
  if (existing < 0 && tab.path && !state.tabs[state.active]?.path) existing = state.active
  if (existing < 0) return { ...state, tabs: [...state.tabs, tab], active: state.tabs.length }
  const previous = state.tabs[existing]
  const next = { ...tab, tree: previous.tree }
  next.slot = previous.slot ?? (replaceActive && tab.key !== previous.key ? crypto.randomUUID() : undefined)
  if (previous.key === tab.key) {
    next.openedAt = previous.openedAt
    next.reading = previous.reading
    next.showMarkdownSource = previous.showMarkdownSource
    if (next.patch && !next.patch.choices && previous.patch?.choices)
      next.patch = { ...next.patch, choices: previous.patch.choices }
  }
  return { ...state, tabs: state.tabs.map((item, i) => i === existing ? next : item), active: existing }
}

// Closing the drawer retains only tab descriptors. The thread owns their lifetime.
export const turnFilePreviewSessions = new WeakMap<object, {
  workspacePath: string | null; request: OpenResourcePreviewDetail; state: TabState; dormant?: true
}>()

interface PreviewProps {
  request: OpenResourcePreviewDetail
  owner?: object | null
  workspacePath: string | null
  renderNavigation: (current: string | null, select: (path: string) => void, tree: { query: string }) => ReactNode
  onClose: () => void
  onHide?: () => void
  onFullscreenChange?: (value: boolean) => void
  onReload?: () => void
  reloadToken?: number
}

const iconButton = "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-background-interactive hover:text-foreground focus-visible:outline-ring"
const previewTabSelector = "[data-preview-tab-id]"

function revealPreviewTab(tab: HTMLDivElement | null) {
  const strip = tab?.parentElement
  if (!tab || !strip || strip.scrollWidth <= strip.clientWidth) return
  const left = tab.offsetLeft
  if (left < strip.scrollLeft) strip.scrollLeft = left
  else if (left + tab.offsetWidth > strip.scrollLeft + strip.clientWidth) {
    strip.scrollLeft = left + tab.offsetWidth - strip.clientWidth
  }
}

function findPreviewDropTarget(strip: HTMLElement, x: number, y: number): HTMLElement | null {
  const hit = strip.ownerDocument.elementFromPoint(x, y)
  if (!hit || !strip.contains(hit)) return null
  const tab = hit.closest<HTMLElement>(previewTabSelector)
  if (tab && strip.contains(tab)) return tab

  const viewport = strip.getBoundingClientRect()
  let nearest: HTMLElement | null = null
  let distance = Infinity
  for (const candidate of strip.querySelectorAll<HTMLElement>(previewTabSelector)) {
    const bounds = candidate.getBoundingClientRect()
    const left = Math.max(viewport.left, bounds.left)
    const right = Math.min(viewport.right, bounds.right)
    if (left >= right) continue
    const offset = Math.abs(x - (left + right) / 2)
    if (offset < distance) {
      nearest = candidate
      distance = offset
    }
  }
  return nearest
}

const treeWidthKey = "turn-file-preview.tree-width"
const minTreeWidth = 160

function PreviewNavigation({ wide, children }: { wide: boolean; children: ReactNode }) {
  const nav = useRef<HTMLElement>(null)
  const [preferred, setPreferred] = useState(() => {
    try {
      const value = Number(localStorage.getItem(treeWidthKey))
      if (Number.isFinite(value) && value >= minTreeWidth) return value
    } catch { /* The layout also works without storage. */ }
    return 224
  })
  const [available, setAvailable] = useState(410)
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  const drag = useRef<{ id: number; x: number; width: number } | null>(null)
  const cancelDrag = () => {
    drag.current = null
    setDragWidth(null)
  }
  useLayoutEffect(() => {
    const parent = nav.current?.parentElement
    if (!wide || !parent) { cancelDrag(); return }
    const measure = () => setAvailable(parent.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [wide])
  const max = Math.max(minTreeWidth, Math.floor(Math.min(available * 0.6, available - 164)))
  const clamp = (width: number) => Math.max(minTreeWidth, Math.min(max, Math.round(width)))
  const width = clamp(dragWidth ?? preferred)
  const releaseDrag = (handle: HTMLDivElement) => {
    if (!drag.current) return
    const id = drag.current.id
    cancelDrag()
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id)
  }
  const save = (next: number) => {
    setPreferred(next)
    try { localStorage.setItem(treeWidthKey, String(next)) } catch { /* Optional preference. */ }
  }
  return <>
    <nav ref={nav} aria-label="工作区文件" style={wide ? { width } : undefined}
      className={cn("min-h-0 shrink-0 overflow-hidden bg-background", !wide && "absolute inset-y-0 left-0 z-10 w-[80%] max-w-60 border-r border-border/70 shadow-lg")}>
      {children}
    </nav>
    {wide && <div role="separator" aria-label="调整文件目录宽度" aria-orientation="vertical" tabIndex={0}
      aria-valuemin={minTreeWidth} aria-valuemax={max} aria-valuenow={width}
      className="relative z-1 w-1 shrink-0 touch-none cursor-col-resize select-none border-l border-border/70 before:absolute before:inset-y-0 before:-inset-x-1 hover:bg-border focus-visible:bg-ring active:bg-border-emphasis"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, x: event.clientX, width }
      }}
      onPointerMove={event => {
        const start = drag.current
        if (start?.id === event.pointerId && event.currentTarget.hasPointerCapture(event.pointerId))
          setDragWidth(clamp(start.width + event.clientX - start.x))
      }}
      onPointerUp={event => {
        const start = drag.current
        if (!start || start.id !== event.pointerId) return
        const next = clamp(start.width + event.clientX - start.x)
        cancelDrag()
        if (next !== clamp(start.width)) save(next)
      }}
      onBlur={event => releaseDrag(event.currentTarget)}
      onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) cancelDrag() }}
      onKeyDown={event => {
        if (event.key === "Escape" && drag.current) {
          event.preventDefault()
          releaseDrag(event.currentTarget)
          return
        }
        const next = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: minTreeWidth, End: max }[event.key]
        if (next === undefined) return
        event.preventDefault()
        if (clamp(next) !== width) save(clamp(next))
      }} />}
  </>
}

export function TurnFilePreview({
  request, owner, workspacePath, renderNavigation, onClose, onHide, onFullscreenChange, onReload, reloadToken = 0
}: PreviewProps) {
  const [state, setState] = useState<TabState>(() => {
    const saved = owner && turnFilePreviewSessions.get(owner)
    if (saved && saved.workspacePath === workspacePath) return saved.state
    return { tabs: [requestedTab(request, workspacePath)], active: 0, intent: request.intentId, closed: [] }
  })
  if (state.intent !== request.intentId) {
    setState({ ...openTab(state, requestedTab(request, workspacePath)), intent: request.intentId })
  }
  const selected = state.tabs[state.active]
  const [readPatch] = useState(createTurnPatchReader)
  useLayoutEffect(() => {
    if (owner) turnFilePreviewSessions.set(owner, { workspacePath, request, state })
  }, [owner, workspacePath, request, state])
  const section = useRef<HTMLElement>(null)
  const activeTab = useRef<HTMLDivElement>(null)
  const tabStrip = useRef<HTMLDivElement>(null)
  const dragListeners = useRef<AbortController | null>(null)
  const draggedTab = useRef<string | null>(null)
  useEffect(() => () => dragListeners.current?.abort(), [])
  const focusActive = useRef(false)
  const focusFileSearch = useRef(false)
  useLayoutEffect(() => {
    if (focusActive.current) activeTab.current?.querySelector<HTMLButtonElement>('[role="tab"]')?.focus({ preventScroll: true })
    focusActive.current = false
    if (focusFileSearch.current) {
      const el = section.current?.querySelector<HTMLElement>('nav input[type="search"], nav button')
      const target = el ?? section.current
      target?.focus({ preventScroll: true })
    }
    focusFileSearch.current = false
  }, [state.tabs])
  useLayoutEffect(() => revealPreviewTab(activeTab.current), [state.active, selected.key])
  const [wide, setWide] = useState(false)
  const [treePreference, setTreePreference] = useState<boolean | null>(null)
  const treePreferenceRef = useRef(treePreference)
  treePreferenceRef.current = treePreference
  const treeOpen = treePreference ?? wide
  const [treeVisited, setTreeVisited] = useState(false)
  if (treeOpen && !treeVisited) setTreeVisited(true)
  const [full, setFull] = useState(false)
  const trigger = request.turnFile?.trigger ?? request.turnFileSource?.trigger
  const origin = useRef(trigger)
  origin.current = trigger

  useLayoutEffect(() => {
    const el = section.current
    if (!el) return
    const measure = () => {
      const nextWide = el.clientWidth >= 410
      const focused = document.activeElement
      if (!nextWide && el.contains(focused) && (focused?.matches('[aria-label="调整文件目录宽度"]') ||
          (treePreferenceRef.current === null && focused?.closest("nav")))) {
        el.focus({ preventScroll: true })
      }
      setWide(nextWide)
      revealPreviewTab(activeTab.current)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (trigger && document.activeElement === trigger.deref()) section.current?.focus({ preventScroll: true })
  }, [request.intentId, trigger])

  useLayoutEffect(() => {
    const el = section.current
    const close = el?.closest('[role="dialog"]')?.querySelector<HTMLButtonElement>("[data-overlay-drawer-close]")
    const restore = () => {
      if (!origin.current) return
      const target = origin.current?.deref()
      if (target?.isConnected) target.focus({ preventScroll: true })
      if (target && document.activeElement === target) return
      // The main chat is unmounted in fullscreen. Its title-bar control remains available.
      document.querySelector<HTMLButtonElement>("[data-turn-file-focus-fallback]")?.focus({ preventScroll: true })
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault()
        close?.click()
      }
    }
    close?.addEventListener("click", restore)
    close?.addEventListener("keydown", escape)
    return () => {
      close?.removeEventListener("click", restore)
      close?.removeEventListener("keydown", escape)
      if (el?.contains(document.activeElement)) restore()
    }
  }, [])

  useEffect(() => () => onFullscreenChange?.(false), [onFullscreenChange])
  useLayoutEffect(() => {
    if (!full || onFullscreenChange) return
    const drawer = section.current?.closest("[data-overlay-drawer-panel]")
    drawer?.setAttribute("data-turn-file-maximized", "")
    return () => drawer?.removeAttribute("data-turn-file-maximized")
  }, [full, onFullscreenChange])

  const livePath = selected.absolutePath
  const allowed = livePath && resolveResourcePreviewPaths(
    livePath, workspacePath, window.electron.process.platform, "absolute"
  ).inWorkspace
  const workspaceName = workspacePath && fileName(workspacePath)
  const pathParts = selected.path.split(window.electron.process.platform === "win32" ? /[/\\]/ : "/").filter(Boolean)
  const patch = selected.patch
  const parentCrumbs = [workspaceName, ...pathParts.slice(0, -1)].filter(Boolean).join(" › ")
  const navigationLabel = treeOpen ? "收起文件导航" : "展开文件导航"
  const markdown = !patch && /\.(md|markdown|mdx)$/i.test(selected.path)

  function selectIndex(active: number) {
    if (active !== state.active) setState({ ...state, active })
  }
  function selectTab(tab: PreviewTab) { setState(old => openTab(old, tab)) }
  function newFileTab() {
    focusFileSearch.current = true
    setTreePreference(true)
    selectTab(blankFileTab())
  }
  function selectFromTree(relative: string) {
    if (!workspacePath) return
    const absolute = window.electron.process.platform === "win32"
      ? workspacePath.replace(/[/\\]$/, "") + "\\" + relative.replace(/\//g, "\\")
      : workspacePath.replace(/\/$/, "") + "/" + relative
    const tab = fileTab(absolute, workspacePath)
    if (tab.key === selected.key) onReload?.()
    else setState(old => openTab(old, tab, true))
    if (!wide) setTreePreference(false)
    section.current?.focus({ preventScroll: true })
  }
  function closeTabs(indexes: number[], preferred = state.active, fromOverview = false) {
    const closing = new Set(indexes)
    const tabs = state.tabs.filter((_, i) => !closing.has(i))
    const removed = state.tabs.filter((tab, i) => tab.path && closing.has(i))
    const removedIds = new Set(removed.map(tabId))
    const closedAt = Date.now()
    const closed = [
      ...removed.map(tab => ({ tab, closedAt })),
      ...state.closed.filter(({ tab }) => !removedIds.has(tabId(tab)))
    ].slice(0, 20)
    if (tabs.length === 0) {
      section.current?.focus({ preventScroll: true })
      const next = { ...state, tabs: [blankFileTab()], closed, active: 0 }
      if (owner) turnFilePreviewSessions.set(owner, { workspacePath, request, state: next })
      setState(next)
      if (full) onFullscreenChange?.(false)
      onClose()
      return
    }
    focusActive.current = !fromOverview
    const before = state.tabs.slice(0, preferred).filter((_, i) => !closing.has(i)).length
    const active = Math.min(before, tabs.length - 1)
    setState({ ...state, tabs, closed, active })
  }
  function startTabDrag(id: string, event: ReactPointerEvent<HTMLButtonElement>) {
    const strip = tabStrip.current
    const tab = event.currentTarget.closest<HTMLElement>(previewTabSelector)
    if (!strip || !tab || event.button !== 0 || event.pointerType !== "mouse" || !event.isPrimary) return
    dragListeners.current?.abort()
    draggedTab.current = null
    const controller = new AbortController()
    dragListeners.current = controller
    const { pointerId, clientX, clientY } = event
    const options = { capture: true, signal: controller.signal }
    let scrollTimer: number | undefined
    let scrollDirection = 0
    let mouseX = clientX
    let mouseY = clientY
    let dropTarget: HTMLElement | null = null
    const markDropTarget = (target: HTMLElement | null) => {
      if (dropTarget === target) return
      if (dropTarget) delete dropTarget.dataset.dropTarget
      dropTarget = target
      if (target) target.dataset.dropTarget = ""
    }
    const updateDropTarget = () => {
      const target = findPreviewDropTarget(strip, mouseX, mouseY)
      markDropTarget(target === tab ? null : target)
    }
    const stopDrag = () => controller.abort()
    controller.signal.addEventListener("abort", () => {
      window.clearInterval(scrollTimer)
      delete tab.dataset.dragging
      markDropTarget(null)
      dragListeners.current = null
    }, { once: true })
    const trackDrag = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return
      mouseX = move.clientX
      mouseY = move.clientY
      if (draggedTab.current !== id) {
        if (Math.hypot(mouseX - clientX, mouseY - clientY) < 5) return
        draggedTab.current = id
        tab.dataset.dragging = ""
      }
      updateDropTarget()
      const { left, right, top, bottom, width } = strip.getBoundingClientRect()
      const edge = Math.min(24, width / 2)
      let direction = 0
      if (mouseY >= top && mouseY <= bottom && mouseX >= left && mouseX <= right) {
        if (mouseX < left + edge && strip.scrollLeft > 0) direction = -1
        else if (mouseX > right - edge && strip.scrollLeft < strip.scrollWidth - strip.clientWidth) direction = 1
      }
      if (direction === scrollDirection) return
      scrollDirection = direction
      window.clearInterval(scrollTimer)
      if (direction) {
        scrollTimer = window.setInterval(() => {
          const before = strip.scrollLeft
          strip.scrollLeft += direction * 16
          if (before === strip.scrollLeft) window.clearInterval(scrollTimer)
          else updateDropTarget()
        }, 16)
      }
    }
    window.addEventListener("pointermove", trackDrag, options)
    window.addEventListener("pointerup", up => {
      if (up.pointerId !== pointerId) return
      trackDrag(up)
      const to = dropTarget?.dataset.previewTabId
      stopDrag()
      if (up.button !== 0 || !to || to === id) return
      setState(previous => {
        const fromIndex = previous.tabs.findIndex(tab => tabId(tab) === id)
        const toIndex = previous.tabs.findIndex(tab => tabId(tab) === to)
        if (fromIndex < 0 || toIndex < 0) return previous
        const tabs = [...previous.tabs]
        const [tab] = tabs.splice(fromIndex, 1)
        tabs.splice(toIndex, 0, tab)
        return { ...previous, tabs, active: tabs.indexOf(previous.tabs[previous.active]) }
      })
    }, options)
    window.addEventListener("pointercancel", cancel => { if (cancel.pointerId === pointerId) stopDrag() }, options)
    window.addEventListener("keydown", key => {
      if (key.key !== "Escape" || draggedTab.current !== id) return
      key.preventDefault()
      stopDrag()
    }, options)
    window.addEventListener("blur", stopDrag, { signal: controller.signal })
  }
  function reopen(index: number) {
    setState(old => {
      const tab = old.closed[index].tab
      let existing = old.tabs.findIndex(item => tabId(item) === tabId(tab))
      if (existing < 0 && !old.tabs[old.active].path) existing = old.active
      return { ...old, tabs: existing < 0 ? [...old.tabs, tab] : old.tabs.map((item, i) => i === existing ? tab : item),
        active: existing < 0 ? old.tabs.length : existing, closed: old.closed.filter((_, i) => i !== index) }
    })
  }
  const tabInfo = useMemo(() => {
    const paths = new Map<string, Set<string>>()
    const versions = new Map<string, Set<string>>()
    const openSources = new Set(state.tabs.filter(tab => !tab.patch).map(tab => tab.path))
    for (const tab of [...state.tabs, ...state.closed.map(item => item.tab)]) {
      const name = fileName(tab.path)
      if (!paths.has(name)) paths.set(name, new Set())
      paths.get(name)!.add(tab.path)
      if (tab.patch) {
        if (!versions.has(tab.path)) versions.set(tab.path, new Set())
        versions.get(tab.path)!.add(tab.patch.turn)
      }
    }
    function describe(tab: PreviewTab, time: number) {
      const name = fileName(tab.path)
      const label = tab.patch || (paths.get(name)?.size ?? 0) > 1 ? tab.path : name
      const turns = versions.get(tab.path)
      const version = tab.patch && turns && turns.size > 1 ? " · 差异 " + ([...turns].sort().indexOf(tab.patch.turn) + 1) : ""
      return { label: (label || "新标签页") + version, path: tab.path, time, diff: !!tab.patch,
        title: (tab.path || "新标签页") + version, showDiff: !!tab.patch && openSources.has(tab.path) }
    }
    return { open: state.tabs.map(tab => describe(tab, tab.openedAt)),
      closed: state.closed.map(item => describe(item.tab, item.closedAt)) }
  }, [state.tabs, state.closed])
  function toggleFull() {
    setFull(!full)
    onFullscreenChange?.(!full)
  }
  return (
    <section ref={section} tabIndex={-1} aria-label={patch ? "本轮差异" : "当前文件"}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background outline-none"
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
            !event.currentTarget.contains(event.target as Node)) return
        event.preventDefault()
        if (full) toggleFull()
        else if (!wide && treeOpen) { setTreePreference(false); section.current?.focus({ preventScroll: true }) }
        else (onHide ?? onClose)()
      }}>
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border/70 px-2">
        <TurnPreviewTabOverview openTabs={tabInfo.open} closedTabs={tabInfo.closed} active={state.active}
          onSelect={selectIndex} onReopen={reopen} onCloseTab={i => closeTabs([i], state.active, true)} />
        <div ref={tabStrip} role="tablist" aria-label="文件预览标签"
          onWheel={event => {
            const strip = event.currentTarget
            if (!event.ctrlKey && event.deltaX === 0 && strip.scrollWidth > strip.clientWidth)
              strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1)
          }}
          className="relative flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {state.tabs.map((tab, i) => {
            const id = tabId(tab)
            const active = i === state.active
            const title = tabInfo.open[i].title + (tab.patch ? " · Diff" : "")
            return (
              <ContextMenu key={id} modal={false}>
                <ContextMenuTrigger asChild>
                  <div data-preview-tab-id={id} ref={active ? activeTab : undefined}
                    onMouseDown={event => { if (event.button === 1) event.preventDefault() }}
                    onAuxClick={event => {
                      if (event.button === 1) { event.preventDefault(); closeTabs([i]) }
                    }}
                    className={cn(
                      "group/tab @container/tab relative flex h-7 min-w-[60px] max-w-[156px] flex-[1_1_156px] select-none items-center rounded-lg data-[dragging]:opacity-60 data-[drop-target]:inset-ring-1 data-[drop-target]:inset-ring-ring",
                      active ? "bg-background-interactive text-foreground" : "text-muted-foreground hover:text-foreground"
                    )}>
                    <button type="button" role="tab" aria-selected={active} aria-label={title} title={title}
                      onPointerDown={event => startTabDrag(id, event)}
                      onClick={event => {
                        if (event.detail > 0 && draggedTab.current === id) draggedTab.current = null
                        else selectIndex(i)
                      }}
                      onKeyDown={event => {
                        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
                        event.preventDefault()
                        const next = (i + (event.key === "ArrowRight" ? 1 : -1) + state.tabs.length) % state.tabs.length
                        selectIndex(next)
                        event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
                      }}
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5 overflow-hidden pl-2 pr-1 text-sm font-medium focus-visible:outline-ring">
                      {tabInfo.open[i].showDiff ? <FileDiff aria-hidden className="size-3.5 shrink-0 text-blue-500" /> : <PreviewFileIcon path={tab.path} />}
                      <span dir="rtl" className="truncate text-left"><bdi dir="auto">{tabInfo.open[i].label}</bdi></span>
                      {tab.patch && <span aria-hidden className="hidden shrink-0 rounded-full border border-border px-1 text-[10px] leading-3 text-muted-foreground @min-[112px]/tab:inline">Diff</span>}
                    </button>
                    <button type="button" aria-label={"关闭 " + (tab.path || "新标签页") + (tab.patch ? " Diff" : "")}
                      className={cn(iconButton, "mr-1 size-4", !active && "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100")}
                      onClick={() => closeTabs([i])}><X className="size-3.5" /></button>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="z-[70]">
                  <ContextMenuItem onSelect={() => closeTabs([i])}>关闭标签页</ContextMenuItem>
                  <ContextMenuItem disabled={state.tabs.length < 2}
                    onSelect={() => closeTabs(state.tabs.flatMap((_, index) => index === i ? [] : [index]), i)}>
                    关闭其他标签页
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => closeTabs(state.tabs.map((_, index) => index))}>关闭所有标签页</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            )
          })}
        </div>
        {workspacePath && <button type="button" className={iconButton} title="在新标签页打开文件" aria-label="在新标签页打开文件" onClick={newFileTab}><Plus className="size-4" /></button>}
        <button type="button" className={iconButton} title={full ? "退出完整视图" : "进入完整视图"} aria-label={full ? "退出完整视图" : "进入完整视图"} onClick={toggleFull}>
          {full ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
        </button>
      </div>
      <div className="@container flex min-h-10 shrink-0 items-center gap-1.5 border-b border-border/70 bg-muted/20 pr-1.5">
        {workspacePath && <div className="shrink-0 border-r border-border px-1.5">
          <button type="button" aria-label={navigationLabel} title={navigationLabel} aria-expanded={treeOpen}
            className={iconButton} onClick={() => setTreePreference(!treeOpen)}>
            {treeOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
          </button>
        </div>}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-sm" title={selected.path}>
          {parentCrumbs && <><span dir="rtl" className="max-w-[50%] shrink truncate text-left text-muted-foreground"><bdi dir="auto">{parentCrumbs}</bdi></span><ChevronRight aria-hidden className="size-3 shrink-0 text-muted-foreground" /></>}
          {!!selected.path && <PreviewFileIcon path={selected.path} />}
          {patch?.choices && patch.choices.length > 1 ? (
            <label className="relative flex min-w-0 items-center gap-1 rounded-sm focus-within:outline-ring">
              <span className="truncate">{pathParts.at(-1)}</span><ChevronRight aria-hidden className="size-3 shrink-0 rotate-90 text-muted-foreground" />
              <select aria-label="选择要审查的文件" className="absolute inset-0 w-full cursor-pointer opacity-0" value={patch.id} onChange={e => {
              const file = patch.choices?.find(item => item.id === Number(e.target.value))
              if (file) selectTab(patchTab(file.path, { ...patch, id: file.id, currentPath: file.currentPath }))
              }}>{patch.choices.map(file => <option key={file.id} value={file.id}>{file.path}</option>)}</select>
            </label>
          ) : <span className="min-w-0 truncate">{pathParts.at(-1) || "选择文件"}</span>}
        </div>
        {markdown && livePath && <select aria-label="Markdown 显示方式" className="rounded-md bg-transparent px-1 text-sm text-muted-foreground"
          value={selected.showMarkdownSource ? "source" : "preview"}
          onChange={event => {
            const showMarkdownSource = event.currentTarget.value === "source"
            setState({ ...state, tabs: state.tabs.map((tab, i) => i === state.active ? { ...tab, showMarkdownSource } : tab) })
          }}>
          <option value="preview">预览</option>
          <option value="source">源码</option>
        </select>}
        {patch && livePath && allowed && <button type="button" aria-label="查看源码" title="查看源码" className={cn(iconButton, "@min-[560px]:w-auto @min-[560px]:gap-1.5 @min-[560px]:px-2")}
          onClick={() => {
            selectTab(fileTab(livePath, workspacePath))
            section.current?.focus({ preventScroll: true })
          }}><Code2 className="size-4" /><span className="hidden text-sm @min-[560px]:inline">查看源码</span></button>}
        {allowed && livePath && (
          <TurnFileOpenButton key={selected.key} threadId={request.threadId} path={selected.path} currentPath={livePath} />
        )}
      </div>
      <div className="relative flex min-h-0 flex-1">
        {workspacePath && treeVisited && <Activity mode={treeOpen ? "visible" : "hidden"}>
          <PreviewNavigation wide={wide}>
            {renderNavigation(allowed ? selected.path : null, selectFromTree, selected.tree)}
          </PreviewNavigation>
        </Activity>}
        <div inert={!!workspacePath && !wide && treeOpen} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {patch ? <TurnPatchView key={selected.key} thread={request.threadId} turn={patch.turn} id={patch.id} readPatch={readPatch}
              scrollPosition={selected.reading.scroll} />
            : livePath && (!workspacePath || allowed) ? <Suspense fallback={<span role="status" className="p-3 text-sm text-muted-foreground">正在打开文件…</span>}>
              <FileViewer key={selected.key} threadId={request.threadId} filePath={livePath} workspacePathKind="absolute"
                workspacePath={workspacePath} showSourceLineNumbers previewMode={markdown && !selected.showMarkdownSource ? "preview" : "source"}
                readingPosition={selected.reading} reloadToken={state.intent + reloadToken} />
            </Suspense> : <p role="status" className="p-3 text-sm text-muted-foreground">{selected.path ? "此文件已不在当前工作目录中。" : "从文件目录中选择要打开的文件"}</p>}
        </div>
      </div>
    </section>
  )
}
