import { useLayoutEffect, useRef } from "react"
import { BotMessageSquare, FileDiff, FilePlus, Folder, GitPullRequest, Globe, Workflow, X } from "lucide-react"
import { PreviewFileIcon, TurnPreviewTabOverview } from "../panels/TurnPreviewTabOverview"
import { usePanelTabReorder } from "../panels/use-panel-tab-reorder"
import { WorkflowInspectorActions } from "./WorkflowInspectorActions"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu"
import { invalidateOpenResourcePreviewIntent } from "@/lib/resource-preview-events"
import { useAppStore, workflowInspectorTabId, type WorkflowInspectorTab } from "@/lib/store"
import { cn } from "@/lib/utils"

function tabLabel(tab: WorkflowInspectorTab, reviewVersions: ReadonlyMap<string, readonly string[]>): string {
  if (tab.focus.kind === "new-tab") {
    if (tab.focus.file) return tab.focus.file.path.split("/").at(-1) || "文件"
    return tab.focus.resource ? { browser: "浏览器", git: "审查", files: "文件" }[tab.focus.resource] : "新标签页"
  }
  if (tab.focus.kind === "phase") return tab.focus.runName || "工作流"
  if (tab.focus.kind === "file") return tab.focus.name
  if (tab.focus.kind === "turn-review") {
    const { filePath, turnFile } = tab.focus.request
    const versions = reviewVersions.get(filePath)
    const version = versions && versions.length > 1 ? ` ${versions.indexOf(tab.id) + 1}` : ""
    const title = turnFile.edit
      ? filePath.split(window.electron.process.platform === "win32" ? /[/\\]/ : "/").at(-1) ?? filePath
      : filePath
    return `${title} · 差异${version}`
  }
  return `${tab.focus.label} #${tab.focus.agentIndex}`
}

const tabIcons = { workflow: Workflow, agent: BotMessageSquare, new: FilePlus, browser: Globe, git: GitPullRequest, files: Folder }

function tabIcon(focus: Exclude<WorkflowInspectorTab["focus"], { kind: "file" | "turn-review" }>): keyof typeof tabIcons {
  if (focus.kind === "new-tab") return focus.resource ?? "new"
  return focus.kind === "phase" ? "workflow" : "agent"
}

export function updateWorkflowTabsFromUI(update: () => void, { tabList, keepTabFocus, findReturnTarget }: {
  tabList?: HTMLElement | null
  keepTabFocus?: boolean
  findReturnTarget?: () => HTMLButtonElement | undefined
}): void {
  const { workflowAgentFocusView: focus, mainView, currentThreadId } = useAppStore.getState()
  if (keepTabFocus) tabList?.focus({ preventScroll: true })
  update()
  // A later close can unmount the tab list before this frame runs.
  const closedInspector = useAppStore.getState().workflowAgentFocusView === null
  requestAnimationFrame(() => {
    if (!tabList?.isConnected) {
      const state = useAppStore.getState()
      if (!closedInspector || !focus || state.workflowAgentFocusView || state.mainView !== mainView ||
          state.currentThreadId !== currentThreadId || (!findReturnTarget && state.workflowInspectorTabs?.threadId !== focus.threadId) ||
          document.activeElement !== document.body) return
      if (findReturnTarget) {
        const button = findReturnTarget()
        if (button?.isConnected) button.focus({ preventScroll: true })
        return
      }
      const agent = focus.kind === "file" ? focus.agent : focus.kind === undefined ? focus : undefined
      const phase = focus.kind === "phase" ? focus : agent?.returnTo?.phase
      const file = focus.kind === "new-tab" ? focus.file : focus.kind === "file" ? focus : undefined
      const source = focus.kind === "turn-review" ? focus.request.turnFile.trigger : file?.sourceRequest?.turnFileSource.trigger
      const button = [source, agent?.trigger, phase?.trigger, phase?.cardTitle].map(ref => ref?.deref()).find(el => el?.isConnected)
      button?.focus({ preventScroll: true })
      if (document.activeElement === document.body) {
        const control = document.querySelector<HTMLElement>("[data-turn-file-focus-fallback]") ??
          document.querySelector<HTMLElement>('[role="tablist"][aria-label="工作模式"] [aria-selected="true"]')
        control?.focus({ preventScroll: true })
      }
      return
    }
    const { activeElement, body } = tabList.ownerDocument
    if (activeElement === body || activeElement === tabList) {
      tabList.querySelector<HTMLElement>('[aria-selected="true"]')?.focus({ preventScroll: true })
    }
  })
}

export function closeWorkflowTabsFromUI(ids: readonly string[], workspacePath: string | null, tabList: HTMLElement | null, keepTabFocus = false): void {
  const focus = useAppStore.getState().workflowAgentFocusView
  if (focus && ids.includes(workflowInspectorTabId(focus))) invalidateOpenResourcePreviewIntent(focus.threadId)
  updateWorkflowTabsFromUI(() => useAppStore.getState().closeWorkflowInspectorTabs(ids, workspacePath), { tabList, keepTabFocus })
}

export function WorkflowInspectorTabs({ activeId, workspacePath, fullView, onToggleFullView, onShowAuxiliary }: {
  activeId: string
  workspacePath: string | null
  fullView: boolean
  onToggleFullView: () => void
  onShowAuxiliary?: () => void
}): React.JSX.Element | null {
  const tabs = useAppStore((state) => state.workflowInspectorTabs)
  const select = useAppStore((state) => state.selectWorkflowInspectorTab)
  const reorder = useAppStore((state) => state.reorderWorkflowInspectorTabs)
  const reopen = useAppStore((state) => state.reopenWorkflowInspectorTab)
  const openNew = useAppStore((state) => state.openWorkflowInspectorNewTab)
  const collapse = useAppStore((state) => state.collapseWorkflowInspector)
  const strip = useRef<HTMLDivElement>(null)
  const { startTabDrag, consumeTabDragClick } = usePanelTabReorder(strip, "data-workflow-inspector-tab-id", (from, to) => {
    if (tabs) reorder(tabs.threadId, from, to)
  })

  useLayoutEffect(() => {
    const tabList = strip.current
    if (!tabList) return
    const selectedTab = tabList.querySelector<HTMLElement>('[aria-selected="true"]')
    if (tabList.ownerDocument.activeElement === tabList) selectedTab?.focus({ preventScroll: true })
    selectedTab?.closest("[data-workflow-inspector-tab-id]")?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [activeId, tabs?.open.length])

  if (!tabs) return null
  const current = tabs.open.findIndex((tab) => tab.id === activeId)
  if (current < 0) return null

  const navigateFromUI = (activate: () => void): void => {
    invalidateOpenResourcePreviewIntent(tabs.threadId)
    activate()
  }
  const selectFromUI = (id: string): void => navigateFromUI(() => select(id))

  const reviewVersions = new Map<string, string[]>()
  for (const tab of [...tabs.open, ...tabs.closed].sort((a, b) => a.openedAt - b.openedAt)) {
    if (tab.focus.kind !== "turn-review") continue
    const path = tab.focus.request.filePath
    const versions = reviewVersions.get(path) ?? []
    versions.push(tab.id)
    reviewVersions.set(path, versions)
  }

  function overviewTab(tab: WorkflowInspectorTab, time: number) {
    const label = tabLabel(tab, reviewVersions)
    if (tab.focus.kind === "file") return { label, path: tab.focus.path, time }
    if (tab.focus.kind === "turn-review") return { label, path: tab.focus.request.filePath, time, diff: true }
    if (tab.focus.kind === "new-tab" && tab.focus.file) return { label, path: tab.focus.file.path, time }
    const icon = tabIcon(tab.focus)
    return { label, path: "", time, icon: icon === "new" ? undefined : icon }
  }

  function closeFromStrip(ids: readonly string[], keepTabFocus = false): void {
    closeWorkflowTabsFromUI(ids, workspacePath, strip.current, keepTabFocus)
  }

  return (
    <div className="flex h-12 min-w-0 shrink-0 items-center gap-1 border-b border-border/50 bg-background px-2"
      data-workflow-inspector-tabs>
      <TurnPreviewTabOverview
        workflowInspector
        openTabs={tabs.open.map((tab) => overviewTab(tab, tab.openedAt))}
        closedTabs={tabs.closed.map((tab) => overviewTab(tab, tab.closedAt))}
        active={current}
        onSelect={(index) => selectFromUI(tabs.open[index].id)}
        onReopen={(index) => navigateFromUI(() => reopen(tabs.closed[index].id))}
        onCloseTab={(index) => closeFromStrip([tabs.open[index].id])}
      />
      <div ref={strip} role="tablist" aria-label="工作流标签页" tabIndex={-1}
        className="ml-1 flex h-full w-max min-w-0 shrink items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onKeyDown={(event) => {
          if ((event.target as HTMLElement).getAttribute("role") !== "tab") return
          const last = tabs.open.length - 1
          let index: number
          switch (event.key) {
            case "ArrowLeft": index = current > 0 ? current - 1 : last; break
            case "ArrowRight": index = current < last ? current + 1 : 0; break
            case "Home": index = 0; break
            case "End": index = last; break
            default: return
          }
          event.preventDefault()
          strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus()
          selectFromUI(tabs.open[index].id)
        }}>
        {tabs.open.map((tab) => {
          const label = tabLabel(tab, reviewVersions)
          const selected = tab.id === activeId
          const { focus } = tab
          const filePath = focus.kind === "turn-review" ? focus.request.filePath : focus.kind === "file" ? focus.path : focus.kind === "new-tab" ? focus.file?.path : undefined
          const Icon = focus.kind === "turn-review" ? (filePath ? null : FileDiff) : focus.kind === "file" || filePath ? null : tabIcons[tabIcon(focus)]
          const title = focus.kind === "turn-review" ? focus.request.filePath : filePath ?? label
          return (
            <ContextMenu key={tab.id} modal={false}>
              <ContextMenuTrigger asChild>
                <div data-workflow-inspector-tab-id={tab.id}
                  className={cn("group/tab relative flex w-[9.75rem] min-w-[3.75rem] shrink select-none items-center rounded-lg pr-0.5 data-[dragging]:opacity-60 data-[drop-target]:inset-ring-1 data-[drop-target]:inset-ring-ring",
                    selected ? "bg-background-interactive text-foreground" : "text-muted-foreground hover:bg-muted")}
                  onMouseDown={(event) => { if (event.button === 1) event.preventDefault() }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return
                    event.preventDefault()
                    closeFromStrip([tab.id])
                  }}>
                  <button type="button" role="tab" aria-selected={selected} title={title} tabIndex={selected ? 0 : -1}
                    onPointerDown={(event) => startTabDrag(tab.id, event)}
                    onClick={(event) => { if (!consumeTabDragClick(tab.id, event.detail)) selectFromUI(tab.id) }}
                    className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md px-1.5 text-left text-sm font-medium focus-visible:outline-ring">
                    {filePath && <PreviewFileIcon path={filePath} compact />}
                    {Icon && <Icon aria-hidden className="size-4 shrink-0" />}
                    <span className={cn(
                      "min-w-0 flex-1 overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,black_calc(100%-0.5rem),transparent)]",
                      "group-hover/tab:mr-5 group-focus-within/tab:mr-5", selected && "mr-5"
                    )}>{label}</span>
                  </button>
                  <button type="button" title={`关闭 ${label}`} aria-label={`关闭 ${label}`} tabIndex={selected ? 0 : -1}
                    onClick={(event) => closeFromStrip([tab.id], event.detail === 0)} className={cn("absolute right-1 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-ring",
                      !selected && "pointer-events-none opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100")}>
                    <X aria-hidden className="size-3" />
                  </button>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="z-[70]" data-workflow-inspector-popup>
                <ContextMenuItem onSelect={() => closeFromStrip([tab.id])}>关闭标签页</ContextMenuItem>
                <ContextMenuItem disabled={tabs.open.length < 2}
                  onSelect={() => closeFromStrip(tabs.open.filter((other) => other.id !== tab.id).map((other) => other.id))}>
                  关闭其他标签页
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => closeFromStrip(tabs.open.map((other) => other.id))}>关闭所有标签页</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          )
        })}
      </div>
      <WorkflowInspectorActions onNewTab={() => navigateFromUI(openNew)} fullView={fullView} onToggleFullView={onToggleFullView} onShowAuxiliary={onShowAuxiliary}
        onCollapse={() => updateWorkflowTabsFromUI(() => collapse(workspacePath), { tabList: strip.current })} />
    </div>
  )
}
