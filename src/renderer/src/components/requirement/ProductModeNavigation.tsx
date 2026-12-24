import { ArrowUpRight, BookOpen, Cloud, FileText, Folder, ChevronDown, ChevronRight, Maximize2, Minimize2, Palette, Plus } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { Thread } from "@/types"
import { useRequirementSidebar } from "./use-requirement-sidebar"
import { getDisplayThreadTitle } from "../../../../shared/thread-search-scope"
import { useThreadContext, useThreadStateSummaries, useAllStreamLoadingStates } from "@/lib/thread-context"
import { ThreadListItem } from "@/components/sidebar/ThreadSidebar"
import { ChatProjectDialog, type ChatProjectTarget } from "@/components/sidebar/ChatProjectDialog"
import { readChatProject } from "../../../../shared/chat-project"
import { ThreadDeleteDialog } from "@/components/sidebar/ThreadDeleteDialog"
import { selectBoundedSidebarWindow } from "@/components/sidebar/thread-sidebar-window"
import { useThreadRowActions } from "@/components/sidebar/use-thread-row-actions"
import { cn } from "@/lib/utils"
import { TooltipProvider } from "@/components/ui/tooltip"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { Button } from "@/components/ui/button"
import { admitSidebarThread, useAppStore } from "@/lib/store"
import { toast } from "sonner"
import { setRequirementNavigation } from "@/lib/requirement-product-store"
import { ModeSelect } from "@/components/sidebar/ModeSelect"
import { fromPersistedRequirement, getRequirementConversationThreadIds, type RequirementRecord } from "./requirement-data"

const REQUIREMENT_GUIDE_URL = import.meta.env.VITE_REQUIREMENT_GUIDE_URL?.trim()

export type ProductModeTab = "create" | "local" | "space" | "design"

const items = [
  { id: "create", label: "创建草稿需求", icon: Plus },
  { id: "local", label: "本地 PRD 需求", icon: FileText },
  { id: "space", label: "需求空间 3.0", icon: Cloud },
  { id: "design", label: "设计模式", icon: Palette }
] as const

const THREAD_PAGE_SIZE = 20
const REQUIREMENT_GROUP_IDS = ["draft", "prd"] as const

export function ProductModeNavigation({
  activeTab,
  onTabChange,
  requirements,
  selectedThreadId,
  onRequirementUpdated
}: {
  activeTab: ProductModeTab
  onTabChange: (tab: ProductModeTab) => void
  requirements: RequirementRecord[]
  selectedThreadId: string | null
  onRequirementUpdated: (requirement: RequirementRecord, deletedThreadId?: string) => void
}): React.JSX.Element {
  const threads = useAppStore((state) => state.threads)
  const summaries = useThreadStateSummaries()
  const loadingStates = useAllStreamLoadingStates()
  const { cleanupThread } = useThreadContext()
  const { directory, view } = useRequirementSidebar(selectedThreadId)
  const threadById = useMemo(() => {
    const rows = new Map(threads.map(thread => [thread.thread_id, thread]))
    for (const row of view.rows) {
      const resident = rows.get(row.thread_id)
      if (!resident || +new Date(resident.updated_at) <= +new Date(row.updated_at)) rows.set(row.thread_id, row)
    }
    return rows
  }, [threads, view.rows])
  const { draftThreads, prdThreads, requirementByThreadId, fallbackThreads } = useMemo(() => {
    const draftThreads: string[] = []
    const prdThreads: string[] = []
    const requirementByThreadId = new Map<string, RequirementRecord>()
    const fallbackThreads = new Map<string, Thread>()
    for (const requirement of requirements) {
      const group = requirement.creationEntry === "draft" ? draftThreads : prdThreads
      for (const id of getRequirementConversationThreadIds(requirement)) {
        group.push(id)
        requirementByThreadId.set(id, requirement)
      }
    }
    return { draftThreads, prdThreads, requirementByThreadId, fallbackThreads }
  }, [requirements])
  const accountRevision = useAppStore(state => state.accountRevision)
  const [projectTarget, setProjectTarget] = useState<ChatProjectTarget | null>(null)
  const [unread, setUnread] = useState<Set<string>>(new Set())
  // Track task completion above the paged rows, including collapsed/off-page conversations.
  const runningIds = useRef(new Set<string>())
  useEffect(() => {
    const previous = runningIds.current
    const running = new Set<string>()
    for (const id of requirementByThreadId.keys()) {
      const summary = summaries[id]
      if (loadingStates[id] || summary?.hasRunningCoordinatorWorker || summary?.workflowRunning || summary?.scheduledTaskLoading) running.add(id)
    }
    runningIds.current = running
    const finished = [...previous].filter(id => !running.has(id) && id !== selectedThreadId && requirementByThreadId.has(id))
    setUnread(current => {
      const removed = [...current].some(id => !requirementByThreadId.has(id))
      if (!removed && finished.every(id => current.has(id))) return current
      return new Set([...current, ...finished].filter(id => requirementByThreadId.has(id)))
    })
  }, [requirementByThreadId, summaries, loadingStates, selectedThreadId])
  const markRead = (id: string): void => setUnread(previous => {
    if (!previous.has(id)) return previous
    const next = new Set(previous)
    next.delete(id)
    return next
  })
  const actionThreads = useMemo(() => Array.from(threadById.values()), [threadById])
  const actions = useThreadRowActions({ threads: actionThreads, threadStateSummaries: summaries, cleanupThread, markRead,
    deleteTarget: async (thread) => {
      const requirement = requirementByThreadId.get(thread.thread_id)
      if (!requirement) throw new Error("未找到关联需求")
      const payload = { reqId: requirement.id, threadId: thread.thread_id }
      const result = await window.api.requirements.detachThread(payload)
      if (!result.success || !result.requirement) throw new Error(result.error || "更新需求会话失败")
      try {
        await useAppStore.getState().deleteThread(thread.thread_id, { requireIdle: true })
      } catch (error) {
        // Keep the requirement index if the authoritative delete refuses a busy thread.
        const restored = await window.api.requirements.attachThread(payload)
        if (!restored.success) throw new Error(restored.error || "恢复需求会话关联失败")
        throw error
      }
      onRequirementUpdated(fromPersistedRequirement(result.requirement, requirement.system), thread.thread_id)
    }
  })
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})
  const showMore = (id: string, hiddenCount: number, pageSize: number) => hiddenCount > 0 && (
    <button type="button" className="w-full px-2 py-1 text-left text-xs text-muted-foreground hover:text-foreground"
      onClick={() => setVisibleCounts(current => ({ ...current, [id]: (current[id] ?? pageSize) + pageSize }))}>
      显示更多（{hiddenCount}）
    </button>
  )
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const toggle = (id: string): void => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const allRequirementsCollapsed = REQUIREMENT_GROUP_IDS.every(id => collapsed.has(id))
  const toggleAllRequirements = (): void => setCollapsed(current => {
    const next = new Set(current)
    const expand = REQUIREMENT_GROUP_IDS.every(id => current.has(id))
    for (const id of REQUIREMENT_GROUP_IDS) {
      if (expand) next.delete(id)
      else next.add(id)
    }
    return next
  })
  const open = (requirementId: string, threadId: string): void => {
    setRequirementNavigation({ target: "requirement", requirementId, threadId })
  }
  const groups = useMemo(() => ([
    { id: "draft", label: "草稿创建", ids: draftThreads },
    { id: "prd", label: "PRD 创建", ids: prdThreads }
  ] as const).map(group => ({
    ...group, window: selectBoundedSidebarWindow(group.ids, visibleCounts[group.id] ?? THREAD_PAGE_SIZE, group.ids.indexOf(selectedThreadId ?? ""))
  })), [draftThreads, prdThreads, visibleCounts, selectedThreadId])
  const visibleIds = useMemo(() => groups.flatMap(group =>
    collapsed.has(group.id) ? [] : group.window.items
  ), [groups, collapsed])
  useEffect(() => { directory.setVisible(visibleIds) }, [directory, visibleIds, accountRevision])

  const renderConversation = (id: string) => {
    const requirement = requirementByThreadId.get(id)!
    const existing = threadById.get(id)
    let fallback = fallbackThreads.get(id)
    if (!existing && !fallback) {
      const timestamp = new Date(requirement.updatedAt || 0)
      fallback = { thread_id: id, title: requirement.title,
        created_at: timestamp, updated_at: timestamp, metadata: { requirementId: requirement.id, workspacePath: requirement.requirementPath }, status: "idle" }
      fallbackThreads.set(id, fallback)
    }
    const thread = existing ?? fallback!
    const summary = summaries[id]
    return <ThreadListItem key={id} thread={thread} compactActions
      isLoading={Boolean(loadingStates[id] || summary?.hasRunningCoordinatorWorker || summary?.workflowRunning)}
      scheduledTaskLoading={Boolean(summary?.scheduledTaskLoading)}
      hasPendingApproval={Boolean(summary?.hasPendingApproval)} hasPendingUserInput={Boolean(summary?.hasPendingUserInput)}
      hasContextReminder={Boolean(summary?.hasContextReminder)} isSelected={selectedThreadId === id}
      isUnread={unread.has(id)} isEditing={actions.editingThreadId === id} editingTitle={actions.editingTitle}
      isExporting={actions.exportingThreadId === id}
      onSelect={() => { markRead(id); open(requirement.id, id) }}
      onRunFinished={() => undefined}
      onProjectEdit={target => {
        if (existing) setProjectTarget(target)
        else void window.api.threads.get(id).then(fresh => {
          if (fresh && admitSidebarThread(fresh)) setProjectTarget({ ...target, name: getDisplayThreadTitle(fresh), project: readChatProject(fresh.metadata?.chatProject) })
          else toast.error("会话不存在，请刷新后重试")
        }).catch(() => toast.error("读取会话失败"))
      }}
      onDelete={() => actions.setThreadToDelete(thread)} onExport={() => void actions.handleExportThread(thread)}
      onStartEditing={() => {
        if (existing && admitSidebarThread(existing)) actions.startEditing(id, thread.title || "")
        else void window.api.threads.get(id).then(fresh => {
          if (fresh && admitSidebarThread(fresh)) actions.startEditing(id, fresh.title || "")
          else toast.error("会话不存在，请刷新后重试")
        }).catch(() => toast.error("读取会话失败"))
      }} onSaveTitle={actions.saveTitle}
      onCancelEditing={actions.cancelEditing} onEditingTitleChange={actions.setEditingTitle} />
  }
  return (
    <nav
      data-testid="product-mode-navigation"
      aria-label="产品模式导航"
      className="flex h-full w-full flex-col overflow-hidden border-r border-border bg-sidebar"
    >
      <ModeSelect />
      <div className="space-y-0.5 p-1 pb-0.5">{items.map(({ id, label, icon: Icon }) => (
        <Button
          key={id}
          type="button"
          variant="ghost"
          size="sm"
          aria-current={!selectedThreadId && activeTab === id ? "page" : undefined}
          onClick={() => onTabChange(id)}
          className={cn(
            "w-full justify-start gap-2 text-sm font-semibold",
            !selectedThreadId && activeTab === id && "bg-muted"
          )}
        >
          <span className="flex size-5 items-center justify-center rounded-full bg-muted-foreground/15"><Icon className="size-3" /></span>
          <span className={!selectedThreadId && activeTab === id ? "text-foreground" : "text-muted-foreground"}>{label}</span>
        </Button>
      ))}</div>
      <TooltipProvider delayDuration={600}>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-4">
        <div className="mb-2 flex items-center gap-1 px-2 text-xs text-muted-foreground">
          <span className="flex-1" title="按会话创建入口分组，不随需求状态变化">需求会话</span><span>{requirementByThreadId.size}</span>
          <IconPopoverButton
            icon={allRequirementsCollapsed ? <Maximize2 className="size-3.5" /> : <Minimize2 className="size-3.5" />}
            aria-label={allRequirementsCollapsed ? "全部展开需求目录" : "全部收起需求目录"}
            popoverContent={allRequirementsCollapsed ? "全部展开需求目录" : "全部收起需求目录"}
            className="size-6 shrink-0 rounded-sm p-0" onClick={toggleAllRequirements} />
        </div>
        {groups.map(({ id, label, ids, window }) => {
          return <div key={id}>
            <button type="button" className="flex h-8 w-full items-center gap-1 rounded px-2 text-left text-xs font-medium hover:bg-sidebar-accent/40" onClick={() => toggle(id)}>
              {collapsed.has(id) ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
              <Folder className="size-3.5" /><span className="flex-1">{label}</span><span className="text-muted-foreground">{ids.length}</span>
            </button>
            {!collapsed.has(id) && <div className="ml-4 border-l border-border/70 pl-2">
              {window.items.map(renderConversation)}
              {showMore(id, window.hiddenCount, THREAD_PAGE_SIZE)}
            </div>}
          </div>
        })}
      </div>
      </TooltipProvider>
      {REQUIREMENT_GUIDE_URL && (
        <div className="shrink-0 border-t border-border px-2 py-2">
          <Button type="button" variant="ghost" size="sm" className="h-9 w-full justify-start gap-2 rounded-md border border-primary/20 bg-primary/10 text-xs font-semibold text-primary hover:bg-primary/15 hover:text-primary"
            onClick={() => void window.electron.openExternal(REQUIREMENT_GUIDE_URL)}>
            <BookOpen className="size-4 shrink-0" />
            <span className="flex-1 text-left">操作指引与案例</span>
            <ArrowUpRight className="size-3.5 shrink-0" />
          </Button>
        </div>
      )}
      {projectTarget && <ChatProjectDialog key={projectTarget.id} target={projectTarget}
        onClose={() => setProjectTarget(null)} onSave={async project => {
          await window.api.threads.setChatProject(projectTarget.id, project)
          const fresh = await window.api.threads.get(projectTarget.id)
          if (fresh) admitSidebarThread(fresh)
        }} />}
      <ThreadDeleteDialog open={!!actions.threadToDelete} title="确认删除会话"
        description={`确定要删除「${actions.threadToDelete ? getDisplayThreadTitle(actions.threadToDelete) : ""}」吗？删除后不可恢复。`}
        confirming={actions.confirmingDelete} onCancel={() => actions.setThreadToDelete(null)} onConfirm={actions.confirmDeleteThread} />
    </nav>
  )
}
