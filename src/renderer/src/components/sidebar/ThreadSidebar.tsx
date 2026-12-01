import { chatGenerationMode, readChatProject, type ChatProject } from "../../../../shared/chat-project"
import { normalizeWorkspacePathKey } from "../../../../shared/workspace-path"
import { WorkspaceProjectButton } from "./WorkspaceProjectButton"
import { ChatProjectDialog, type ChatProjectTarget } from "./ChatProjectDialog"
import { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, memo, lazy, Suspense } from "react"
import { useShallow } from "zustand/react/shallow"
import {
  Plus,
  Trash2,
  Pencil,
  Pin,
  PinOff,
  Loader2,
  AlertCircle,
  LayoutDashboard,
  Workflow,
  BarChart3,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Tag,
  Maximize2,
  Minimize2,
  FolderPlus,
  Download,
  GitFork,
  MessageSquare,
  HeartPulse,
  Clock,
  ShoppingBag,
  Settings,
  Bot as BotIcon
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { ManagedRunIcon } from "@/components/ui/managed-run-icon"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { UpdateActionButton } from "@/components/update/UpdateActionButton"
import { CmbDevClawLogo } from "@/components/branding/CmbDevClawLogo"
import botWorkspaceMarkUrl from "@/assets/bot-workspace-mark.svg"
import { ThreadDeleteDialog } from "./ThreadDeleteDialog"
import { ThreadForkCheckpointDialog } from "./ThreadForkCheckpointDialog"
import { ThreadGroupDeleteDialog } from "./ThreadGroupDeleteDialog"
import { applyThreadProjectChange, useAppStore } from "@/lib/store"
import {
  useThreadContext,
  type ThreadStateSummary
} from "@/lib/thread-context"
import { cn } from "@/lib/utils"
import { getDisplayThreadTitle } from "../../../../shared/thread-search-scope"
import { isBtwThreadId } from "../../../../shared/btw-chat"
import { useFeatureGate } from "@/lib/feature-gates"
import {
  cleanupDeletedThreadIfResident,
  deleteThreadGroupSequentially,
  type ThreadGroupDeletionProgress,
  runBestEffortCommittedDeletionCleanups
} from "@/lib/thread-group-deletion"
import {
  haveSameThreadGroupSelection,
  listCompleteThreadGroupSelection,
  type ThreadGroupSelectionEntry
} from "@/lib/thread-group-selection"
import {
  isHarnessFeatureThread,
  isHarnessProjectModeThread,
  isRegularChatThread,
  isLocalWorkConversation
} from "@/lib/thread-classification"
import { isRemoteInboxThread, REMOTE_INBOX_WORKSPACE_NAME } from "@/lib/remote-thread-display"
import { FEATURE_GATES } from "../../../../shared/feature-gates"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from "@/components/ui/context-menu"
import { WorkspaceRenameDialog, type WorkspaceRenameTarget } from "./WorkspaceRenameDialog"
import type { Thread } from "@/types"
import type { BotThreadOwner } from "../../../../shared/bots/conversation"
import { useThreadBotOwners } from "../bots/use-thread-bot-owners"
import { useLocalBotsUnread } from "../bots/use-bots"
import { restoreBoardReturn, useBotViewStore } from "../bots/view-store"
import { useBoardSidebar } from "../task-board/use-task-board"
import { selectBoundedSidebarWindow } from "./thread-sidebar-window"
import { revealSidebarThread } from "./sidebar-thread-anchor"
import { useThreadSearch } from "../../lib/thread-search-navigation"
import { readStoredStringSet, sortPinnedFirst, toggleStoredStringSet } from "@/lib/sidebar-pinning"
import { botDefaultWorkspaceOwner, botWorkspaceDisplay, botWorkOwnerLabel } from "@/lib/bot-workspace-display"
import { useBotWorkspaceProfiles } from "../bots/use-bot-workspace-profiles"

const NO_WORKSPACE_PROJECT_KEY = "__no_workspace__"
const COLLAPSED_PROJECTS_STORAGE_KEY = "threads:collapsedProjects"
const PINNED_PROJECTS_STORAGE_KEY = "threads:pinnedProjects"
const PROJECT_NAME_OVERRIDES_STORAGE_KEY = "threads:projectNameOverrides"
/** 工作区展开时默认可见的 thread 条数;点"展开显示"每次追加的条数。 */
const DEFAULT_VISIBLE_THREADS = 5
const VISIBLE_THREADS_STEP = 10
const DEFAULT_VISIBLE_PROJECTS = 60
const VISIBLE_PROJECTS_STEP = 60
const BotWorkspaceAvatar = lazy(() =>
  import("../bots/BotAvatar").then(({ BotAvatar }) => ({ default: BotAvatar }))
)

const BotWorkspaceEntry = memo(function BotWorkspaceEntry({
  setMainView
}: {
  setMainView(view: "bots"): void
}) {
  const hasUnread = useLocalBotsUnread()
  const botClient = window.api?.bots
  const { value: boardSidebar } = useBoardSidebar(botClient)
  const needsAttention = (boardSidebar?.attentionCount ?? 0) > 0
  const description = [needsAttention ? "有待我介入的任务" : "", hasUnread ? "有未读消息" : ""].filter(Boolean).join("，")
  return (
    <Button
      variant="ghost"
      size="sm"
      className="w-full justify-start gap-2.5 rounded-lg text-sm font-medium text-foreground/80 transition-colors hover:text-foreground"
      aria-label="Bots 工作区"
      aria-description={description || undefined}
      onClick={() => {
        if (botClient) useBotViewStore.getState().update(botClient.hostId, restoreBoardReturn(null))
        setMainView("bots")
      }}
    >
      <Suspense
        fallback={
          <img
            src={botWorkspaceMarkUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="size-5 shrink-0"
          />
        }
      >
        <BotWorkspaceAvatar
          color="#ff263c"
          size={20}
          className="size-5 shrink-0 overflow-visible"
        />
      </Suspense>
      <span>Bots</span>
      {(hasUnread || needsAttention) && <span aria-hidden="true" className={cn("ml-auto size-2 shrink-0 rounded-full",
        needsAttention ? "bg-status-warning" : "bg-status-info")} />}
    </Button>
  )
})

type SidebarTab = "chat" | "project"

interface ThreadProject {
  key: string
  name: string
  defaultName: string
  path: string | null
  threads: Thread[]
  isManagedInbox: boolean
  botWorkspace?: ReturnType<typeof botWorkspaceDisplay>
  isPinned: boolean
  hasCustomName: boolean
  sortIndex: number
}

interface ThreadProjectDeleteTarget {
  key: string
  name: string
  selector: { type: "workspace"; workspacePath: string | null }
  selection: ThreadGroupSelectionEntry[]
}

function getThreadWorkspacePath(thread: Thread, statePath?: string | null): string | null {
  if (statePath) return statePath
  const metadataPath = thread.metadata?.workspacePath
  return typeof metadataPath === "string" && metadataPath.trim() ? metadataPath : null
}

function getWorkspaceName(path: string | null): string {
  if (!path) return "未关联工作区"
  const segments = path.split(/[\\/]/).filter(Boolean)
  return segments.at(-1) || path
}

function readStoredStringRecord(key: string): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || "{}")
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string" && entry[1].trim().length > 0
      )
    )
  } catch {
    return {}
  }
}

function formatCompactTime(date: Date | string): string {
  const d = typeof date === "string" ? new Date(date) : date
  const now = new Date()
  const diff = now.getTime() - d.getTime()

  const minutes = Math.floor(diff / 60000)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)

  if (minutes < 1) return "刚刚"
  if (minutes < 60) return `${minutes}分钟`
  if (hours < 24) return `${hours}小时`
  if (days < 7) return `${days}天`

  const month = d.getMonth() + 1
  const day = d.getDate()
  if (d.getFullYear() === now.getFullYear()) return `${month}/${day}`
  return `${String(d.getFullYear()).slice(2)}/${month}/${day}`
}

function getRemoteThreadKind(thread: Thread): "inbox" | "feature" | null {
  const metadata = thread.metadata
  if (!metadata?.imDeliveryContext || typeof metadata.imDeliveryContext !== "object") return null
  if (metadata.targetKind === "inbox") return "inbox"
  if (metadata.targetKind === "feature" || metadata.harnessFeature) return "feature"
  return null
}

function getProjectDisplayName(
  path: string | null,
  projectNameOverrides: Record<string, string>,
  fixedName?: string
): { defaultName: string; name: string; hasCustomName: boolean } {
  if (fixedName) {
    return { defaultName: fixedName, name: fixedName, hasCustomName: false }
  }
  const defaultName = getWorkspaceName(path)
  const customName = path ? projectNameOverrides[path]?.trim() : ""

  if (!customName) {
    return {
      defaultName,
      name: defaultName,
      hasCustomName: false
    }
  }

  return {
    defaultName,
    name: customName,
    hasCustomName: customName !== defaultName
  }
}

// Thread status indicator that shows loading, interrupted, or default state
function ThreadStatusIcon({
  isLoading,
  pendingApproval,
  scheduledTaskLoading
}: {
  isLoading: boolean
  pendingApproval: boolean
  scheduledTaskLoading: boolean
}): React.JSX.Element | null {
  if (isLoading || scheduledTaskLoading) {
    return <Loader2 className="size-4 shrink-0 text-status-info animate-spin" />
  }

  if (pendingApproval) {
    return <AlertCircle className="size-4 shrink-0 text-status-warning" />
  }

  return null
}

function ThreadListItemImpl({
  thread,
  isLoading,
  hasPendingApproval,
  hasPendingUserInput,
  hasContextReminder,
  scheduledTaskLoading,
  isSelected,
  isEditing,
  isUnread,
  readOnly = false,
  isManagedRunning = false,
  editingTitle,
  onSelect,
  onDelete,
  onExport,
  onFork,
  onForkFromCheckpoint,
  onRunFinished,
  onProjectEdit,
  onStartEditing,
  onSaveTitle,
  onCancelEditing,
  onEditingTitleChange,
  isExporting,
  isForking = false,
  hoverTitle,
  botOwnerLabel,
  botOwner
}: {
  thread: Thread
  isLoading: boolean
  hasPendingApproval: boolean
  hasPendingUserInput: boolean
  hasContextReminder: boolean
  scheduledTaskLoading: boolean
  isExporting: boolean
  isForking?: boolean
  isSelected: boolean
  isEditing: boolean
  isUnread: boolean
  readOnly?: boolean
  isManagedRunning?: boolean
  editingTitle: string
  onSelect: () => void
  onDelete: () => void
  onExport: () => void
  onFork?: () => void
  onForkFromCheckpoint?: () => void
  onRunFinished: () => void
  onProjectEdit?: (target: ChatProjectTarget) => void
  onStartEditing: () => void
  onSaveTitle: () => void
  onCancelEditing: () => void
  onEditingTitleChange: (value: string) => void
  hoverTitle?: string
  botOwnerLabel?: string
  botOwner?: BotThreadOwner
}): React.JSX.Element {
  const isRunning = isLoading || scheduledTaskLoading
  // Unopened threads have no live interaction subscription. Use the existing
  // owner batch's exact Bot state, without adding per-row listeners or timers.
  const botWorking = Boolean(botOwner && !botOwner.userControlled && !botOwner.bot.archived &&
    botOwner.working && !hasPendingApproval && !hasPendingUserInput)
  const forkDisabled = isRunning || hasPendingApproval || hasPendingUserInput || isForking
  const wasRunningRef = useRef(false)
  const onRunFinishedRef = useRef(onRunFinished)

  useEffect(() => {
    onRunFinishedRef.current = onRunFinished
  }, [onRunFinished])

  useEffect(() => {
    if (wasRunningRef.current && !isRunning) {
      onRunFinishedRef.current()
    }
    wasRunningRef.current = isRunning
  }, [isRunning])

  const project = readChatProject(thread.metadata?.chatProject)
  const editProject =
    !readOnly && onProjectEdit && chatGenerationMode(thread.thread_id, thread.metadata ?? {}) === "chat"
      ? () => onProjectEdit({ kind: "thread", id: thread.thread_id, name: getDisplayThreadTitle(thread), project })
      : undefined
  const displayTitle = getDisplayThreadTitle(thread)
  const managedWork = isLocalWorkConversation(thread)
  const showTaskAvatar = !isEditing && (managedWork || Boolean(botOwner))
  const ownerHint = botOwner?.userControlled ? `你已接管 · ${botOwner.bot.name}`
    : botOwner ? `由 ${botOwner.bot.name} 管理` : botOwnerLabel || "独立任务"
  const avatarStatus = hasPendingApproval ? "等待审批" : !hasPendingUserInput && (botWorking || isRunning) ? "正在工作" : null
  const avatarLabel = ownerHint + (botOwner?.bot.archived ? "（已归档）" : "") + (avatarStatus ? `，${avatarStatus}` : "")
  const remoteThreadKind = getRemoteThreadKind(thread)
  const remoteThreadHistorical = remoteThreadKind && thread.metadata?.remoteState === "historical"
  const pendingUserInputBadge = hasPendingUserInput ? (
    <span className="ml-1 shrink-0 rounded-sm border border-status-warning/45 bg-status-warning/10 px-1.5 py-0.5 text-[10px] leading-none text-status-warning">
      等待用户回复
    </span>
  ) : null

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          data-sidebar-thread-id={thread.thread_id}
          aria-current={isSelected ? "true" : undefined}
          className={cn(
            "group relative flex cursor-pointer items-center gap-2 overflow-hidden rounded-md px-3 py-2 transition-colors",
            isSelected
              ? "bg-sidebar-accent text-sidebar-accent-foreground"
              : "hover:bg-sidebar-hover"
          )}
          onClick={() => {
            if (!isEditing) {
              onSelect()
            }
          }}
        >
          {showTaskAvatar ? (
            <span className="relative grid size-5 shrink-0 place-items-center" role="img"
              aria-label={avatarLabel} title={avatarLabel}>
              {botOwner ? (
                <Suspense fallback={<BotIcon className="size-4 text-muted-foreground" />}>
                  <BotWorkspaceAvatar color={botOwner.bot.color} shape={botOwner.bot.shape} size={20}
                    busy={botWorking} animated={botWorking} />
                </Suspense>
              ) : <BotIcon className="size-4 text-muted-foreground" />}
              {avatarStatus && <span aria-hidden="true" className={cn(
                "absolute bottom-0 right-0 size-2 rounded-full ring-1 ring-sidebar",
                hasPendingApproval ? "bg-status-warning" : "bg-status-info"
              )} />}
            </span>
          ) : (
            <ThreadStatusIcon
              isLoading={isLoading}
              pendingApproval={hasPendingApproval}
              scheduledTaskLoading={scheduledTaskLoading}
            />
          )}
          <div className="flex-1 min-w-0 overflow-hidden">
            {isEditing ? (
              <input
                type="text"
                value={editingTitle}
                onChange={(e) => onEditingTitleChange(e.target.value)}
                onBlur={onSaveTitle}
                onKeyDown={(e) => {
                  if (e.key === "Enter") onSaveTitle()
                  if (e.key === "Escape") onCancelEditing()
                }}
                className="w-full bg-background border border-border rounded px-1 py-0.5 text-sm outline-none focus:ring-1 focus:ring-ring"
                autoFocus
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <div
                className="flex min-w-0 items-center text-sm"
                title={hoverTitle ?? (managedWork && botOwnerLabel ? `${displayTitle}\n${botOwnerLabel}` : thread.title ?? thread.thread_id)}
              >
                {remoteThreadKind ? (
                  <>
                    <span className="mr-1 inline-flex shrink-0 items-center gap-0.5 rounded bg-blue-500/15 px-1 py-px text-[10px] font-medium text-blue-700 dark:text-blue-300">
                      <MessageSquare className="size-2.5" />
                      {remoteThreadHistorical
                        ? "远程历史"
                        : remoteThreadKind === "inbox"
                          ? "默认聊天"
                          : "远程会话"}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{displayTitle}</span>
                    {pendingUserInputBadge}
                  </>
                ) : thread.title?.startsWith("[定时]") ? (
                  <>
                    <span className="shrink-0 text-[10px] px-1 py-px rounded bg-primary/15 text-primary font-medium">
                      定时
                    </span>
                    <span className="min-w-0 flex-1 truncate">{displayTitle}</span>
                    {pendingUserInputBadge}
                  </>
                ) : thread.title?.startsWith("[Heartbeat]") ? (
                  <>
                    <HeartPulse className="mr-1 size-3 shrink-0 text-red-400" />
                    <span className="min-w-0 flex-1 truncate">{displayTitle}</span>
                    {pendingUserInputBadge}
                  </>
                ) : managedWork ? (
                  <>
                    <button type="button" aria-description={botOwnerLabel}
                      className="min-w-0 flex-1 truncate rounded-sm text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                      {displayTitle}
                    </button>
                    {pendingUserInputBadge}
                  </>
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate">{displayTitle}</span>
                    {pendingUserInputBadge}
                  </>
                )}
                {project && editProject && (
                  <button
                    type="button"
                    title="更改会话项目"
                    className="ml-1 max-w-24 truncate text-[10px] text-primary"
                    onClick={(event) => {
                      event.stopPropagation()
                      editProject()
                    }}
                  >
                    {project.code}
                  </button>
                )}
              </div>
            )}
          </div>
          {isManagedRunning && (
            <span
              className="inline-flex shrink-0 text-violet-500 dark:text-violet-400"
              title="托管运行中"
              aria-label="托管运行中"
            >
              <ManagedRunIcon />
            </span>
          )}
          {hasContextReminder && !isRunning ? (
            <span className="size-2 rounded-full bg-status-warning-foreground shrink-0" />
          ) : (
            isUnread &&
            !isRunning && <span className="size-2 rounded-full bg-status-info shrink-0" />
          )}
          <span className="relative ml-auto flex h-6 shrink-0 items-center justify-end overflow-hidden">
            <span className={cn("text-[10px] text-muted-foreground",
              !readOnly && "group-hover:hidden",
              !readOnly && (managedWork ? "group-has-[:focus-visible]:hidden" : "group-focus-within:hidden"))}>
              {formatCompactTime(thread.updated_at)}
            </span>
            {!readOnly && <span className={cn(
              "pointer-events-none absolute right-0 flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:static group-hover:opacity-100",
              managedWork ? "group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:static group-has-[:focus-visible]:opacity-100"
                : "group-focus-within:pointer-events-auto group-focus-within:static group-focus-within:opacity-100"
            )}>
              {editProject && (
                <IconPopoverButton
                  icon={<Tag className="size-3" />}
                  popoverContent="设置会话项目"
                  stopPropagation
                  className="size-6 p-0"
                  onClick={editProject}
                />
              )}
              <IconPopoverButton
                icon={<Pencil className="size-3" />}
                popoverContent="重命名会话"
                stopPropagation
                className="size-6 rounded-sm p-0 hover:bg-accent/20"
                onClick={onStartEditing}
              />
              <IconPopoverButton
                icon={<Trash2 className="size-3" />}
                popoverContent={managedWork ? "请在所属 Bot 或群中管理任务" : isRunning ? "任务运行中，无法删除" : "删除会话"}
                disabled={isRunning || managedWork}
                stopPropagation
                className={cn(
                  "size-6 rounded-sm p-0 hover:bg-accent/20",
                  (isRunning || managedWork) && "cursor-not-allowed !opacity-30"
                )}
                onClick={onDelete}
              />
            </span>}
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        {editProject && <ContextMenuItem onClick={editProject}>设置会话项目</ContextMenuItem>}
        {!readOnly && <ContextMenuItem onClick={onStartEditing}>
          <Pencil className="size-4 mr-2" />
          重命名
        </ContextMenuItem>}
        <ContextMenuItem onClick={onExport} disabled={isRunning || isExporting}>
          {isExporting ? (
            <Loader2 className="size-4 mr-2 animate-spin" />
          ) : (
            <Download className="size-4 mr-2" />
          )}
          {isRunning ? "运行中，无法导出" : isExporting ? "正在导出" : "导出会话"}
        </ContextMenuItem>
        {!readOnly && onFork ? (
          <ContextMenuItem onClick={onFork} disabled={forkDisabled}>
            {isForking ? (
              <Loader2 className="size-4 mr-2 animate-spin" />
            ) : (
              <GitFork className="size-4 mr-2" />
            )}
            {isForking ? "正在 fork" : forkDisabled ? "当前状态无法 fork" : "Fork 当前会话"}
          </ContextMenuItem>
        ) : null}
        {!readOnly && onForkFromCheckpoint ? (
          <ContextMenuItem onClick={onForkFromCheckpoint} disabled={forkDisabled}>
            {isForking ? (
              <Loader2 className="size-4 mr-2 animate-spin" />
            ) : (
              <GitFork className="size-4 mr-2" />
            )}
            从 checkpoint fork
          </ContextMenuItem>
        ) : null}
        {!readOnly && <>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onClick={onDelete} disabled={isRunning || managedWork}>
            <Trash2 className="size-4 mr-2" />
            {isRunning ? "运行中，无法删除" : "删除"}
          </ContextMenuItem>
        </>}
      </ContextMenuContent>
    </ContextMenu>
  )
}

type ThreadListItemProps = Parameters<typeof ThreadListItemImpl>[0]

// Re-render a row only when its own rendered data changes. Callback props are
// intentionally excluded from the comparison: the parent recreates them on every
// render, but each row's closures always act on its own thread, so their identity
// is irrelevant. Without this, a single thread's state tick (loading / approval /
// unread / …) in allThreadStates re-rendered EVERY row in the list.
function areThreadListItemPropsEqual(
  prev: ThreadListItemProps,
  next: ThreadListItemProps
): boolean {
  if (
    prev.thread !== next.thread ||
    prev.onProjectEdit !== next.onProjectEdit ||
    prev.isLoading !== next.isLoading ||
    prev.hasPendingApproval !== next.hasPendingApproval ||
    prev.hasPendingUserInput !== next.hasPendingUserInput ||
    prev.hasContextReminder !== next.hasContextReminder ||
    prev.scheduledTaskLoading !== next.scheduledTaskLoading ||
    prev.isExporting !== next.isExporting ||
    prev.isForking !== next.isForking ||
    prev.isSelected !== next.isSelected ||
    prev.isEditing !== next.isEditing ||
    prev.isUnread !== next.isUnread ||
    prev.readOnly !== next.readOnly ||
    prev.isManagedRunning !== next.isManagedRunning ||
    Boolean(prev.onForkFromCheckpoint) !== Boolean(next.onForkFromCheckpoint) ||
    prev.hoverTitle !== next.hoverTitle ||
    prev.botOwnerLabel !== next.botOwnerLabel ||
    prev.botOwner !== next.botOwner
  ) {
    return false
  }
  // editingTitle only affects the row currently being edited.
  if (next.isEditing && prev.editingTitle !== next.editingTitle) return false
  return true
}

export const ThreadListItem = memo(ThreadListItemImpl, areThreadListItemPropsEqual)

function SidebarSettingsButton(): React.JSX.Element {
  const { showCustomizeView, pendingEvolution, setShowCustomizeView } = useAppStore(
    useShallow((state) => ({
      showCustomizeView: state.showCustomizeView,
      pendingEvolution: state.pendingEvolution,
      setShowCustomizeView: state.setShowCustomizeView
    }))
  )

  return (
    <div className="relative size-7">
      <IconPopoverButton
        icon={<Settings className="size-4" />}
        popoverContent="自定义设置"
        aria-label="自定义设置"
        aria-current={showCustomizeView ? "page" : undefined}
        className={cn("size-7 p-0", showCustomizeView && "bg-muted text-foreground")}
        onClick={() => setShowCustomizeView(true, pendingEvolution ? "evolution" : undefined)}
      />
      {pendingEvolution && (
        <span className="pointer-events-none absolute right-0 top-0 size-2 rounded-full bg-orange-500" />
      )}
    </div>
  )
}

interface ThreadProjectHeaderProps extends WorkspaceRenameTarget {
  workspaceProject: ChatProject | null
  guideEligible: boolean
  onProjectEdit: (target: ChatProjectTarget) => void
  projectKey: string
  threadCount: number
  isManagedInbox: boolean
  botWorkspaceName?: string
  isPinned: boolean
  isCollapsed: boolean
  isHovered: boolean
  hasSelectedThread: boolean
  hasContextReminderThread: boolean
  hasRunningThread: boolean
  isUnread: boolean
  setHoveredProjectKey: (key: string | null) => void
  toggleProject: (key: string) => void
  toggleProjectPin: (key: string) => void
  renameProject: (project: WorkspaceRenameTarget) => void
  createProjectThread: (
    project: Pick<ThreadProject, "key" | "path" | "isManagedInbox">
  ) => Promise<void>
  openProjectDeleteDialog: (project: Pick<ThreadProject, "key" | "name" | "path">) => Promise<void>
}

const sidebarSummaryFields = [
  "workspacePath",
  "hasRunningCoordinatorWorker",
  "scheduledTaskLoading",
  "workflowRunning",
  "hasPendingApproval",
  "hasPendingUserInput",
  "hasContextReminder"
] as const satisfies readonly (keyof ThreadStateSummary)[]

type SidebarThreadSummaries = Record<string, Pick<ThreadStateSummary, (typeof sidebarSummaryFields)[number]>>

function useSidebarThreadSummaries(): SidebarThreadSummaries {
  const { getThreadStateSummaries, subscribeToThreadStateSummaries } = useThreadContext()
  const getSnapshot = useMemo(() => {
    let source: Record<string, ThreadStateSummary> | undefined
    let snapshot: SidebarThreadSummaries = {}
    let snapshotSize = 0
    return (): SidebarThreadSummaries => {
      const next = getThreadStateSummaries()
      if (source === next) return snapshot
      source = next
      const threadIds = Object.keys(next)
      // Keystrokes can flip hasDraft without changing any displayed row or group.
      if (threadIds.length !== snapshotSize || threadIds.some((threadId) => {
        const previous = snapshot[threadId]
        const summary = next[threadId]
        return previous !== summary && (
          !previous || sidebarSummaryFields.some((field) => previous[field] !== summary[field])
        )
      })) {
        snapshot = next
        snapshotSize = threadIds.length
      }
      return snapshot
    }
  }, [getThreadStateSummaries])
  return useSyncExternalStore(subscribeToThreadStateSummaries, getSnapshot, getSnapshot)
}

// The directory and activity stores update independently. Keep the menu and tooltip
// trees for unaffected workspaces out of those renders.
const ThreadProjectHeader = memo(function ThreadProjectHeader({
  workspaceProject,
  guideEligible,
  onProjectEdit,
  projectKey,
  name,
  defaultName,
  path,
  hasCustomName,
  threadCount,
  isManagedInbox,
  botWorkspaceName,
  isPinned,
  isCollapsed,
  isHovered,
  hasSelectedThread,
  hasContextReminderThread,
  hasRunningThread,
  isUnread,
  setHoveredProjectKey,
  toggleProject,
  toggleProjectPin,
  renameProject,
  createProjectThread,
  openProjectDeleteDialog
}: ThreadProjectHeaderProps): React.JSX.Element {
  const project = { key: projectKey, name, path, isManagedInbox }
  const canManageProject = Boolean(path)
  const canRenameProject = canManageProject && !isManagedInbox
  const canCreateProjectThread = !isManagedInbox
  const editDefault =
    path && !isManagedInbox && !botWorkspaceName
      ? () => onProjectEdit({ kind: "workspace", id: path, name, project: workspaceProject })
      : undefined
  const openRenameDialog = (): void => {
    if (canRenameProject) renameProject({ path, name, defaultName, hasCustomName })
  }

  return (
    <ContextMenu>
      <Popover open={isHovered}>
        <PopoverTrigger asChild>
          <ContextMenuTrigger asChild>
            <div
              className={cn(
                "group flex w-full items-center gap-1.5 rounded-sm px-2 py-1.5 text-left transition-colors",
                hasSelectedThread
                  ? "bg-sidebar-accent/70 text-sidebar-accent-foreground"
                  : "hover:bg-sidebar-hover"
              )}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                onClick={() => toggleProject(projectKey)}
                onMouseEnter={() => setHoveredProjectKey(projectKey)}
                onMouseLeave={() => setHoveredProjectKey(null)}
                onFocus={() => setHoveredProjectKey(projectKey)}
                onBlur={() => setHoveredProjectKey(null)}
              >
                {isCollapsed ? (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                {isPinned ? (
                  <Pin
                    className="size-4 shrink-0 text-primary"
                    aria-hidden="true"
                  />
                ) : botWorkspaceName !== undefined ? (
                  <BotIcon
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                ) : (
                  <FolderOpen className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate text-xs font-medium duration-150">
                  {name}
                </span>
              </button>
              {hasContextReminderThread ? (
                <span className="size-2 rounded-full bg-status-warning-foreground shrink-0" />
              ) : (
                isUnread && (
                  <span className="size-2 rounded-full bg-status-info shrink-0" />
                )
              )}
              <span className="relative flex h-6 w-4 shrink-0 items-center justify-end overflow-hidden transition-[width] duration-150 group-hover:w-28 group-focus-within:w-28">
                <span className="absolute right-1 text-[10px] tabular-nums text-muted-foreground transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">
                  {threadCount}
                </span>
                <span className="pointer-events-none absolute right-0 flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                  <IconPopoverButton
                    icon={
                      isPinned ? (
                        <PinOff className="size-3" />
                      ) : (
                        <Pin className="size-3" />
                      )
                    }
                    popoverContent={
                      isPinned ? "取消置顶工作区" : "置顶工作区"
                    }
                    disabled={!canManageProject}
                    stopPropagation
                    className={cn(
                      "size-6 shrink-0 rounded-sm p-0 opacity-70 hover:bg-accent/20",
                      isPinned && "text-primary opacity-100",
                      !canManageProject && "cursor-not-allowed !opacity-30"
                    )}
                    onClick={() => toggleProjectPin(projectKey)}
                  />
                  <IconPopoverButton
                    icon={<Pencil className="size-3" />}
                    popoverContent={
                      canRenameProject
                        ? "修改工作区名称"
                        : isManagedInbox
                          ? "招乎默认聊天名称由应用管理"
                          : "未关联工作区无法重命名"
                    }
                    disabled={!canRenameProject}
                    stopPropagation
                    className={cn(
                      "size-6 shrink-0 rounded-sm p-0 opacity-70 hover:bg-accent/20",
                      !canRenameProject && "cursor-not-allowed !opacity-30"
                    )}
                    onClick={() => openRenameDialog()}
                  />
                  <IconPopoverButton
                    icon={<Plus className="size-3" />}
                    popoverContent={
                      canCreateProjectThread
                        ? "新增任务"
                        : "请从招乎默认聊天发送消息"
                    }
                    disabled={!canCreateProjectThread}
                    stopPropagation
                    className={cn(
                      "size-6 shrink-0 rounded-sm p-0 opacity-70 hover:bg-accent/20",
                      !canCreateProjectThread && "cursor-not-allowed !opacity-30"
                    )}
                    onClick={() => void createProjectThread(project)}
                  />
                  <IconPopoverButton
                    icon={<Trash2 className="size-3" />}
                    popoverContent={
                      hasRunningThread
                        ? "删除工作区会话（自动跳过运行中的任务）"
                        : "删除工作区会话"
                    }
                    stopPropagation
                    className="size-6 shrink-0 rounded-sm p-0 opacity-70 hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => void openProjectDeleteDialog(project)}
                  />
                </span>
              </span>
              {editDefault && (
                <WorkspaceProjectButton
                  project={workspaceProject}
                  guideEligible={guideEligible}
                  onEdit={editDefault}
                />
              )}
            </div>
          </ContextMenuTrigger>
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="start"
          className="w-72 p-2 text-xs"
          onOpenAutoFocus={(e) => e.preventDefault()}
          onMouseEnter={() => setHoveredProjectKey(projectKey)}
          onMouseLeave={() => setHoveredProjectKey(null)}
        >
          <div className="mb-1 font-medium text-muted-foreground">
            {isManagedInbox
              ? "工作区说明"
              : (botWorkspaceName ?? "工作区路径")}
          </div>
          <div className="break-all text-foreground">
            {isManagedInbox
              ? "应用托管目录，路径已隐藏"
              : path || "未关联工作区"}
          </div>
          {botWorkspaceName !== undefined && (
            <p className="mt-2 text-muted-foreground">
              Bot 自动管理的默认目录，用于保存任务文件。
            </p>
          )}
        </PopoverContent>
      </Popover>
      <ContextMenuContent>
        {editDefault && <ContextMenuItem onClick={editDefault}>设置工作区默认项目</ContextMenuItem>}
        <ContextMenuItem
          disabled={!canManageProject}
          onClick={() => toggleProjectPin(projectKey)}
        >
          {isPinned ? (
            <PinOff className="size-4 mr-2" />
          ) : (
            <Pin className="size-4 mr-2" />
          )}
          {isPinned ? "取消置顶工作区" : "置顶工作区"}
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!canRenameProject}
          onClick={() => openRenameDialog()}
        >
          <Pencil className="size-4 mr-2" />
          修改工作区名称
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!canCreateProjectThread}
          onClick={() => void createProjectThread(project)}
        >
          <Plus className="size-4 mr-2" />
          新增任务
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          onClick={() => void openProjectDeleteDialog(project)}
        >
          <Trash2 className="size-4 mr-2" />
          {hasRunningThread ? "删除工作区会话（跳过运行中）" : "删除工作区会话"}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
})

// Settings visibility only changes the footer button, not the task list.
export const ThreadSidebar = memo(function ThreadSidebar({
  activeChatSidebar = false
}: { activeChatSidebar?: boolean }): React.JSX.Element {
  const {
    threads,
    currentThreadId,
    createThread,
    forkThread,
    selectThread,
    deleteThread,
    finalizeThreadDeletions,
    updateThread,
    threadDirectoryHasMore,
    threadDirectoryLoadingMore,
    loadMoreThreads,
    mainView,
    previousThreadId,
    setMainView,
    showKanbanView,
    setShowKanbanView,
    showHarnessBoardView,
    setShowHarnessBoardView,
    showDashboardView,
    setShowDashboardView,
    dashboardAllowed
  } = useAppStore(
    useShallow((state) => ({
      threads: state.threads,
      currentThreadId: state.currentThreadId,
      createThread: state.createThread,
      forkThread: state.forkThread,
      listForkableCheckpoints: state.listForkableCheckpoints,
      selectThread: state.selectThread,
      deleteThread: state.deleteThread,
      finalizeThreadDeletions: state.finalizeThreadDeletions,
      updateThread: state.updateThread,
      threadDirectoryHasMore: state.threadDirectoryHasMore,
      threadDirectoryLoadingMore: state.threadDirectoryLoadingMore,
      loadMoreThreads: state.loadMoreThreads,
      mainView: state.mainView,
      previousThreadId: state.previousThreadId,
      setMainView: state.setMainView,
      showKanbanView: state.showKanbanView,
      setShowKanbanView: state.setShowKanbanView,
      showHarnessBoardView: state.showHarnessBoardView,
      setShowHarnessBoardView: state.setShowHarnessBoardView,
      showDashboardView: state.showDashboardView,
      setShowDashboardView: state.setShowDashboardView,
      dashboardAllowed: state.dashboardAllowed
    }))
  )

  const { cleanupThread, getAllStreamLoadingStates } = useThreadContext()
  const threadStateSummaries = useSidebarThreadSummaries()
  // Every displayed loading edge also updates its directory row in the same publication.
  const allStreamLoadingStates = getAllStreamLoadingStates()

  const [editingThreadId, setEditingThreadId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState("")
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() =>
    readStoredStringSet("threads:unreadIds")
  )
  const [collapsedProjectKeys, setCollapsedProjectKeys] = useState<Set<string>>(() =>
    readStoredStringSet(COLLAPSED_PROJECTS_STORAGE_KEY)
  )
  // 每个工作区当前可见的 thread 条数(无记录 = 默认 5)。会话级状态:
  // 折叠工作区时清除,重新展开回到默认 5 条;不落盘。
  const [visibleThreadCounts, setVisibleThreadCounts] = useState<Record<string, number>>({})
  const [visibleProjectCount, setVisibleProjectCount] = useState(DEFAULT_VISIBLE_PROJECTS)
  const [pinnedProjectKeys, setPinnedProjectKeys] = useState<Set<string>>(() =>
    readStoredStringSet(PINNED_PROJECTS_STORAGE_KEY)
  )
  const [projectNameOverrides, setProjectNameOverrides] = useState<Record<string, string>>(() =>
    readStoredStringRecord(PROJECT_NAME_OVERRIDES_STORAGE_KEY)
  )
  const [hoveredProjectKey, setHoveredProjectKey] = useState<string | null>(null)
  const [selectingProjectFolder, setSelectingProjectFolder] = useState(false)
  const [threadToDelete, setThreadToDelete] = useState<Thread | null>(null)
  const [exportingThreadId, setExportingThreadId] = useState<string | null>(null)
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null)
  const [forkDialogThread, setForkDialogThread] = useState<Thread | null>(null)
  const [projectToDelete, setProjectToDelete] = useState<ThreadProjectDeleteTarget | null>(null)
  const [confirmingProjectDeletion, setConfirmingProjectDeletion] = useState(false)
  const [deletionProgress, setDeletionProgress] = useState<ThreadGroupDeletionProgress | null>(null)
  const [projectToRename, setProjectToRename] = useState<WorkspaceRenameTarget | null>(null)
  const [projectTarget, setProjectTarget] = useState<ChatProjectTarget | null>(null)
  const [workspaceProjectsReady, setWorkspaceProjectsReady] = useState(false)
  const [workspaceProjects, setWorkspaceProjects] = useState<Record<string, ChatProject>>({})
  useEffect(() => {
    let current = true
    let loaded = false
    const changed = new Map<string, ChatProject | null>()
    const apply = (
      values: Record<string, ChatProject>,
      path: string,
      project: ChatProject | null
    ) => {
      if (project) values[path] = project
      else delete values[path]
    }
    const unsubscribe = window.api.threads.onChatProjectChanged((change) => {
      if (change.kind === "thread") return applyThreadProjectChange(change)
      const path = normalizeWorkspacePathKey(change.path)
      if (!loaded) changed.set(path, change.project)
      setWorkspaceProjects((previous) => {
        const next = { ...previous }
        apply(next, path, change.project)
        return next
      })
    })
    window.api.threads
      .workspaceProjects()
      .then((value) => {
        if (!current) return
        for (const [path, project] of changed) apply(value, path, project)
        setWorkspaceProjects(value)
        setWorkspaceProjectsReady(true)
      })
      .catch((error) => toast.error(String(error)))
      .finally(() => {
        loaded = true
        changed.clear()
      })
    return () => {
      current = false
      unsubscribe()
    }
  }, [])
  const exportingThreadIdRef = useRef<string | null>(null)
  const forkingThreadIdRef = useRef<string | null>(null)
  const projectDeletionInFlightRef = useRef(false)
  const projectDeletionSelectionInFlightRef = useRef(false)
  const threadStateSummariesRef = useRef(threadStateSummaries)
  threadStateSummariesRef.current = threadStateSummaries
  const activeSidebarTab: SidebarTab =
    showHarnessBoardView || mainView === "harness" ? "project" : "chat"
  const {
    enabled: projectModeEnabled,
    loading: projectModeLoading,
    refresh: refreshProjectModeGate
  } = useFeatureGate(FEATURE_GATES.projectMode)
  const projectModeForceRefreshRef = useRef<Promise<unknown> | null>(null)

  const handleSelectChatTab = useCallback(async (): Promise<void> => {
    if (mainView === "harness" || showHarnessBoardView) {
      const previousThread = previousThreadId
        ? threads.find((thread) => thread.thread_id === previousThreadId)
        : null
      if (previousThread && isRegularChatThread(previousThread)) {
        setShowHarnessBoardView(false)
        return
      }

      const firstThread = threads.find(isRegularChatThread)
      if (firstThread) {
        await selectThread(firstThread.thread_id)
        return
      }

      setShowHarnessBoardView(false)
    }
  }, [
    mainView,
    previousThreadId,
    selectThread,
    setShowHarnessBoardView,
    showHarnessBoardView,
    threads
  ])

  const handleSelectProjectTab = useCallback(async (): Promise<void> => {
    if (projectModeEnabled) {
      setShowHarnessBoardView(true)
      return
    }

    toast.info("敬请期待")
    if (!projectModeForceRefreshRef.current) {
      const refreshPromise = refreshProjectModeGate({ refresh: true }).finally(() => {
        if (projectModeForceRefreshRef.current === refreshPromise) {
          projectModeForceRefreshRef.current = null
        }
      })
      projectModeForceRefreshRef.current = refreshPromise
    }
  }, [projectModeEnabled, refreshProjectModeGate, setShowHarnessBoardView])

  const persistUnread = useCallback((ids: Set<string>) => {
    localStorage.setItem("threads:unreadIds", JSON.stringify([...ids]))
  }, [])

  const persistCollapsedProjects = useCallback((keys: Set<string>) => {
    localStorage.setItem(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify([...keys]))
  }, [])

  const persistProjectNameOverrides = useCallback((names: Record<string, string>) => {
    localStorage.setItem(PROJECT_NAME_OVERRIDES_STORAGE_KEY, JSON.stringify(names))
  }, [])

  const currentThreadIdRef = useRef(currentThreadId)
  currentThreadIdRef.current = currentThreadId
  const mainViewRef = useRef(mainView)
  mainViewRef.current = mainView

  const handleRunFinished = useCallback(
    (threadId: string) => {
      if (threadId === currentThreadIdRef.current && mainViewRef.current === "thread") return
      setUnreadIds((prev) => {
        if (prev.has(threadId)) return prev
        const next = new Set(prev)
        next.add(threadId)
        persistUnread(next)
        return next
      })
    },
    [persistUnread]
  )

  const markRead = useCallback(
    (threadId: string) => {
      setUnreadIds((prev) => {
        if (!prev.has(threadId)) return prev
        const next = new Set(prev)
        next.delete(threadId)
        persistUnread(next)
        return next
      })
    },
    [persistUnread]
  )

  const markReadMany = useCallback(
    (threadIds: Iterable<string>) => {
      const deletedIds = new Set(threadIds)
      if (deletedIds.size === 0) return
      setUnreadIds((prev) => {
        let changed = false
        const next = new Set(prev)
        for (const threadId of deletedIds) {
          if (next.delete(threadId)) changed = true
        }
        if (!changed) return prev
        try {
          persistUnread(next)
        } catch (error) {
          console.warn("[ThreadSidebar] Failed to persist grouped read state:", error)
        }
        return next
      })
    },
    [persistUnread]
  )

  const needsBotProfiles = useMemo(
    () =>
      threads.some(
        (thread) =>
          isLocalWorkConversation(thread) ||
          botDefaultWorkspaceOwner(getThreadWorkspacePath(thread))
      ),
    [threads]
  )
  const botProfiles = useBotWorkspaceProfiles(needsBotProfiles)
  const botProfilesById = useMemo(
    () => new Map(botProfiles.map((bot) => [bot.id, bot])),
    [botProfiles]
  )
  const threadProjects = useMemo<ThreadProject[]>(() => {
    const projectMap = new Map<string, ThreadProject>()
    let sortIndex = 0

    for (const thread of threads) {
      if (
        isBtwThreadId(thread.thread_id) || isHarnessProjectModeThread(thread) ||
        (thread.metadata?.botId && !isLocalWorkConversation(thread))
      )
        continue
      const path = getThreadWorkspacePath(
        thread,
        threadStateSummaries[thread.thread_id]?.workspacePath
      )
      const key = path || NO_WORKSPACE_PROJECT_KEY
      const existing = projectMap.get(key)
      const isManagedInbox = isRemoteInboxThread(thread)
      if (existing) {
        existing.threads.push(thread)
        if (isManagedInbox && !existing.isManagedInbox) {
          existing.isManagedInbox = true
          existing.defaultName = REMOTE_INBOX_WORKSPACE_NAME
          existing.name = REMOTE_INBOX_WORKSPACE_NAME
          existing.hasCustomName = false
          existing.botWorkspace = undefined
        }
      } else {
        const defaultOwner = !isManagedInbox && path ? botDefaultWorkspaceOwner(path) : null
        const botWorkspace =
          path && defaultOwner
            ? botWorkspaceDisplay(path, botProfiles, undefined, botProfilesById.get(defaultOwner))
            : undefined
        const display = getProjectDisplayName(
          path,
          projectNameOverrides,
          isManagedInbox ? REMOTE_INBOX_WORKSPACE_NAME : undefined
        )
        const defaultName = botWorkspace?.name ?? display.defaultName
        const name = botWorkspace && !display.hasCustomName ? defaultName : display.name
        const { hasCustomName } = display
        projectMap.set(key, {
          key,
          name,
          defaultName,
          path,
          threads: [thread],
          isManagedInbox,
          botWorkspace,
          isPinned: pinnedProjectKeys.has(key),
          hasCustomName,
          sortIndex: sortIndex++
        })
      }
    }

    return sortPinnedFirst(projectMap.values(), (project) => project.isPinned)
  }, [pinnedProjectKeys, projectNameOverrides, threadStateSummaries, threads, botProfilesById, botProfiles])

  const currentThread = useMemo(() => {
    if (!currentThreadId) return null
    return threads.find((thread) => thread.thread_id === currentThreadId) ?? null
  }, [currentThreadId, threads])

  const currentThreadWorkspacePath = useMemo(() => {
    if (!currentThread || isHarnessFeatureThread(currentThread)) return null

    return getThreadWorkspacePath(
      currentThread,
      threadStateSummaries[currentThread.thread_id]?.workspacePath
    )
  }, [currentThread, threadStateSummaries])

  const currentProjectKey = currentThread
    ? currentThreadWorkspacePath || NO_WORKSPACE_PROJECT_KEY
    : null
  const selectedProjectIndex = useMemo(
    () =>
      currentProjectKey
        ? threadProjects.findIndex((project) => project.key === currentProjectKey)
        : -1,
    [currentProjectKey, threadProjects]
  )
  const visibleProjectWindow = useMemo(
    () => selectBoundedSidebarWindow(threadProjects, visibleProjectCount, selectedProjectIndex),
    [selectedProjectIndex, threadProjects, visibleProjectCount]
  )
  const chatGuideActive = activeChatSidebar && mainView === "thread" && activeSidebarTab === "chat"
  const firstConfigurableKey = visibleProjectWindow.items.find(
    (group) => group.path && !group.isManagedInbox && !group.botWorkspace
  )?.key
  // Snapshot the first row on entry. An empty visit should not prompt immediately after adding a folder.
  const [entryGuideKey, setEntryGuideKey] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    if (!chatGuideActive) setEntryGuideKey(undefined)
    else if (workspaceProjectsReady) {
      setEntryGuideKey((key) => key === undefined ? firstConfigurableKey ?? null : key)
    }
  }, [chatGuideActive, workspaceProjectsReady, firstConfigurableKey])
  const visibleBotThreadIds = useMemo(() => visibleProjectWindow.items.flatMap(project => {
    if (collapsedProjectKeys.has(project.key)) return []
    const selected = project.key === currentProjectKey && currentThreadId
      ? project.threads.findIndex(thread => thread.thread_id === currentThreadId) : -1
    return selectBoundedSidebarWindow(project.threads,
      visibleThreadCounts[project.key] ?? DEFAULT_VISIBLE_THREADS, selected).items
      .filter(isLocalWorkConversation).map(thread => thread.thread_id)
  }), [visibleProjectWindow, collapsedProjectKeys, currentProjectKey, currentThreadId, visibleThreadCounts])
  const botThreadOwners = useThreadBotOwners(visibleBotThreadIds)

  const projectStatusByKey = useMemo(() => {
    const status = new Map<
      string,
      { unreadCount: number; hasContextReminderThread: boolean; hasRunningThread: boolean }
    >()
    for (const project of threadProjects) {
      let unreadCount = 0
      let hasContextReminderThread = false
      let hasRunningThread = false
      for (const thread of project.threads) {
        const summary = threadStateSummaries[thread.thread_id]
        if (unreadIds.has(thread.thread_id)) unreadCount += 1
        if (summary?.hasContextReminder) hasContextReminderThread = true
        if (
          (allStreamLoadingStates[thread.thread_id] ?? false) ||
          summary?.hasRunningCoordinatorWorker ||
          summary?.scheduledTaskLoading ||
          summary?.workflowRunning
        ) {
          hasRunningThread = true
        }
      }
      status.set(project.key, {
        unreadCount,
        hasContextReminderThread,
        hasRunningThread
      })
    }
    return status
  }, [allStreamLoadingStates, threadProjects, threadStateSummaries, unreadIds])

  const toggleProject = useCallback(
    (projectKey: string) => {
      setCollapsedProjectKeys((prev) => {
        const next = new Set(prev)
        if (next.has(projectKey)) {
          next.delete(projectKey)
        } else {
          next.add(projectKey)
          // 折叠即丢弃展开进度,下次展开回到默认 5 条。
          setVisibleThreadCounts((counts) => {
            if (!(projectKey in counts)) return counts
            const next = { ...counts }
            delete next[projectKey]
            return next
          })
        }
        persistCollapsedProjects(next)
        return next
      })
    },
    [persistCollapsedProjects]
  )

  const expandProject = useCallback(
    (projectKey: string) => {
      setCollapsedProjectKeys((prev) => {
        if (!prev.has(projectKey)) return prev
        const next = new Set(prev)
        next.delete(projectKey)
        persistCollapsedProjects(next)
        return next
      })
    },
    [persistCollapsedProjects]
  )

  const threadScrollAreaRef = useRef<HTMLDivElement>(null)
  const searchAnchor = useThreadSearch((state) => state.ordinarySidebarAnchor)
  useLayoutEffect(() => {
    if (!activeChatSidebar || activeSidebarTab !== "chat" || !searchAnchor) return undefined
    const consume = () => {
      if (useThreadSearch.getState().ordinarySidebarAnchor === searchAnchor) {
        useThreadSearch.setState({ ordinarySidebarAnchor: null })
      }
    }
    if (currentThreadId !== searchAnchor.threadId) {
      consume()
      return undefined
    }
    if (currentProjectKey && collapsedProjectKeys.has(currentProjectKey)) {
      const frame = requestAnimationFrame(() => {
        if (useThreadSearch.getState().ordinarySidebarAnchor === searchAnchor &&
            useAppStore.getState().currentThreadId === searchAnchor.threadId) {
          expandProject(currentProjectKey)
        }
      })
      return () => cancelAnimationFrame(frame)
    }
    const viewport = threadScrollAreaRef.current?.querySelector<HTMLElement>(
      "[data-radix-scroll-area-viewport]"
    )
    if (viewport && revealSidebarThread(viewport, searchAnchor.threadId)) consume()
    return undefined
  }, [
    activeSidebarTab, activeChatSidebar, collapsedProjectKeys, currentProjectKey, currentThreadId,
    expandProject, searchAnchor, visibleProjectWindow
  ])

  const allProjectsCollapsed = useMemo(
    () =>
      threadProjects.length > 0 &&
      threadProjects.every((project) => collapsedProjectKeys.has(project.key)),
    [collapsedProjectKeys, threadProjects]
  )
  const toggleAllProjectsLabel = threadProjects.length === 0
    ? "暂无工作区"
    : allProjectsCollapsed ? "全部展开工作区" : "全部收起工作区"

  const toggleAllProjects = useCallback(() => {
    setCollapsedProjectKeys((prev) => {
      const next = new Set(prev)
      if (allProjectsCollapsed) {
        for (const project of threadProjects) {
          next.delete(project.key)
        }
      } else {
        for (const project of threadProjects) {
          next.add(project.key)
        }
      }
      persistCollapsedProjects(next)
      return next
    })
  }, [allProjectsCollapsed, persistCollapsedProjects, threadProjects])

  const startEditing = (threadId: string, currentTitle: string): void => {
    setEditingThreadId(threadId)
    setEditingTitle(currentTitle || "")
  }

  const toggleProjectPin = useCallback((projectKey: string) => {
    setPinnedProjectKeys((prev) =>
      toggleStoredStringSet(prev, projectKey, PINNED_PROJECTS_STORAGE_KEY)
    )
  }, [])

  const closeProjectRenameDialog = useCallback(() => {
    setProjectToRename(null)
  }, [])

  const saveProjectName = useCallback(
    (path: string, nextName: string | null) => {
      setProjectNameOverrides((prev) => {
        const next = { ...prev }
        if (!nextName) {
          delete next[path]
        } else {
          next[path] = nextName
        }
        persistProjectNameOverrides(next)
        return next
      })
    },
    [persistProjectNameOverrides]
  )

  const saveTitle = async (): Promise<void> => {
    if (editingThreadId && editingTitle.trim() &&
        editingTitle.trim() !== (threads.find(thread => thread.thread_id === editingThreadId)?.title || "")) {
      await updateThread(editingThreadId, { title: editingTitle.trim() })
    }
    setEditingThreadId(null)
    setEditingTitle("")
  }

  const cancelEditing = (): void => {
    setEditingThreadId(null)
    setEditingTitle("")
  }

  const handleNewThread = async (): Promise<void> => {
    const metadata: Record<string, unknown> = {
      title: `Thread ${new Date().toLocaleDateString()}`
    }

    // When the user creates a new task from an existing thread, keep it in the
    // same workspace instead of falling back to the last globally selected one.
    if (currentThreadWorkspacePath) {
      metadata.workspacePath = currentThreadWorkspacePath
    }

    await createThread(metadata)
  }

  const handleNewProjectThread = useCallback(
    async (project: Pick<ThreadProject, "key" | "path" | "isManagedInbox">, newWorkspaceProject?: ChatProject): Promise<void> => {
      if (project.isManagedInbox) return
      expandProject(project.key)
      await createThread({
        title: `Thread ${new Date().toLocaleDateString()}`,
        workspacePath: project.path ?? null
      }, { newWorkspaceProject })
    },
    [createThread, expandProject]
  )

  const handleAddProject = async (): Promise<void> => {
    if (selectingProjectFolder) return
    setSelectingProjectFolder(true)
    try {
      const workspacePath = await window.api.workspace.select()
      if (!workspacePath) return
      const key = normalizeWorkspacePathKey(workspacePath)
      const knownWorkspace = threadProjects.some((group) =>
        group.path && normalizeWorkspacePathKey(group.path) === key
      )
      if (!knownWorkspace && !workspaceProjects[key] && !botDefaultWorkspaceOwner(workspacePath)) {
        setProjectTarget({
          kind: "new-workspace", id: workspacePath, name: getWorkspaceName(workspacePath), project: null
        })
        return
      }
      await handleNewProjectThread({ key: workspacePath, path: workspacePath, isManagedInbox: false })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "新增工作区失败")
    } finally {
      setSelectingProjectFolder(false)
    }
  }

  const confirmDeleteThread = useCallback(async () => {
    if (!threadToDelete) return

    try {
      const result = await deleteThreadGroupSequentially([threadToDelete.thread_id], {
        deleteThread,
        cleanupThread: (threadId) =>
          cleanupDeletedThreadIfResident(threadId, threadStateSummariesRef.current, cleanupThread),
        markRead
      })
      if (result.remainingIds.length > 0) throw result.error ?? new Error("删除会话失败")
      setThreadToDelete(null)
    } catch (error) {
      console.error("[ThreadSidebar] Failed to delete thread:", error)
      toast.error(
        error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+': Error:\s*/u, "")
          : "删除会话失败"
      )
    }
  }, [cleanupThread, deleteThread, markRead, threadToDelete])

  const handleExportThread = useCallback(async (thread: Thread): Promise<void> => {
    if (exportingThreadIdRef.current) return
    exportingThreadIdRef.current = thread.thread_id
    setExportingThreadId(thread.thread_id)
    try {
      const result = await window.api.threads.exportSession(thread.thread_id)
      if (result.canceled) return
      if (result.success) {
        toast.success("会话已导出")
        return
      }
      toast.error(result.error || "导出会话失败")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "导出会话失败")
    } finally {
      if (exportingThreadIdRef.current === thread.thread_id) {
        exportingThreadIdRef.current = null
        setExportingThreadId(null)
      }
    }
  }, [])

  const handleForkThread = useCallback(
    async (thread: Thread): Promise<void> => {
      if (forkingThreadIdRef.current) return
      forkingThreadIdRef.current = thread.thread_id
      setForkingThreadId(thread.thread_id)
      try {
        const forked = await forkThread({ sourceThreadId: thread.thread_id })
        markRead(forked.thread_id)
        toast.success("已从当前 checkpoint 创建新会话")
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Fork 会话失败")
      } finally {
        if (forkingThreadIdRef.current === thread.thread_id) {
          forkingThreadIdRef.current = null
          setForkingThreadId(null)
        }
      }
    },
    [forkThread, markRead]
  )

  const openForkCheckpointDialog = useCallback((thread: Thread): void => {
    setForkDialogThread(thread)
  }, [])

  const handleForkCheckpointBusyChange = useCallback((threadId: string | null): void => {
    forkingThreadIdRef.current = threadId
    setForkingThreadId(threadId)
  }, [])

  const openProjectDeleteDialog = useCallback(async (
    project: Pick<ThreadProject, "key" | "name" | "path">
  ): Promise<void> => {
    if (projectDeletionSelectionInFlightRef.current || projectDeletionInFlightRef.current) return
    projectDeletionSelectionInFlightRef.current = true
    const selector = { type: "workspace", workspacePath: project.path } as const
    try {
      const selection = await listCompleteThreadGroupSelection(selector)
      if (selection.length === 0) {
        toast.info("该工作区已没有可删除的会话")
        return
      }
      setProjectToDelete({ key: project.key, name: project.name, selector, selection })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法读取完整工作区会话列表")
    } finally {
      projectDeletionSelectionInFlightRef.current = false
    }
  }, [])

  const confirmDeleteProject = useCallback(async () => {
    if (!projectToDelete || projectDeletionInFlightRef.current) return

    projectDeletionInFlightRef.current = true
    setConfirmingProjectDeletion(true)
    setDeletionProgress(null)
    try {
      let latestSelection: ThreadGroupSelectionEntry[]
      try {
        latestSelection = await listCompleteThreadGroupSelection(projectToDelete.selector)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "无法复核完整工作区会话列表")
        return
      }
      if (!haveSameThreadGroupSelection(projectToDelete.selection, latestSelection)) {
        if (latestSelection.length === 0) {
          setProjectToDelete(null)
          toast.info("该工作区已没有可删除的会话")
          return
        }
        setProjectToDelete({ ...projectToDelete, selection: latestSelection })
        toast.info("工作区会话列表已变化，请核对数量后重新确认")
        return
      }
      const latestIds = latestSelection.map((entry) => entry.threadId)
      const incarnationById = new Map(
        latestSelection.map((entry) => [entry.threadId, entry.incarnation] as const)
      )
      const result = await deleteThreadGroupSequentially(latestIds, {
        deleteThread: (threadId) =>
          deleteThread(threadId, {
            requireIdle: true,
            deferDirectoryUpdate: true,
            groupGuard: {
              selector: projectToDelete.selector,
              incarnation: incarnationById.get(threadId)!
            }
          }),
        cleanupThread: (threadId) =>
          cleanupDeletedThreadIfResident(threadId, threadStateSummariesRef.current, cleanupThread),
        markRead: () => undefined,
        onProgress: setDeletionProgress
      })
      runBestEffortCommittedDeletionCleanups([
        {
          label: "Failed to finalize grouped thread directory state",
          run: () => finalizeThreadDeletions(result.deletedIds)
        },
        {
          label: "Failed to persist grouped read state",
          run: () => markReadMany(result.deletedIds)
        }
      ])
      if (result.remainingIds.length > 0) {
        const remainingIds = new Set(result.remainingIds)
        setProjectToDelete({
          ...projectToDelete,
          selection: projectToDelete.selection.filter((entry) => remainingIds.has(entry.threadId))
        })
        const reason = result.error instanceof Error ? result.error.message : "删除失败"
        toast.error(
          `已删除 ${result.deletedIds.length}/${latestIds.length} 个会话，已跳过其余会话，可重试：${reason}`
        )
        return
      }

      setCollapsedProjectKeys((prev) => {
        if (!prev.has(projectToDelete.key)) return prev
        const next = new Set(prev)
        next.delete(projectToDelete.key)
        runBestEffortCommittedDeletionCleanups([
          {
            label: "Failed to persist grouped workspace collapse state",
            run: () => persistCollapsedProjects(next)
          }
        ])
        return next
      })
      setProjectToDelete(null)
      setHoveredProjectKey(null)
    } finally {
      projectDeletionInFlightRef.current = false
      setConfirmingProjectDeletion(false)
    }
  }, [
    cleanupThread,
    deleteThread,
    finalizeThreadDeletions,
    markReadMany,
    persistCollapsedProjects,
    projectToDelete
  ])

  const [version, setVersion] = useState("")

  useEffect(() => {
    // Fetch version proactively — the did-finish-load event may have
    // already fired before this component mounts.
    window.electron.ipcRenderer
      .invoke("get-version")
      .then((ver) => {
        setVersion(ver as string)
      })
      .catch(() => {
        // ignore — version display is non-critical
      })
  }, [])

  return (
    <aside className="flex h-full w-full flex-col border-r border-border bg-sidebar overflow-hidden">
      {/* New Thread Button - with dynamic safe area padding when zoomed out */}
      <div
        className="p-1 pb-0.5 space-y-1.5"
        style={{ paddingTop: "max(4px, var(--sidebar-safe-padding, 0px))" }}
      >
        <div
          role="tablist"
          aria-label="侧边栏模式"
          className="mb-2 grid h-8 grid-cols-2 rounded bg-sidebar-accent p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSidebarTab === "chat"}
            className={cn(
              "flex min-w-0  items-center justify-center gap-1.5 rounded px-2 text-sm font-semibold transition-all focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              activeSidebarTab === "chat"
                ? "shadow border border-border/70 bg-background text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
            onClick={() => void handleSelectChatTab()}
          >
            <MessageSquare className="size-3 shrink-0" />
            <span className="min-w-0 truncate">对话模式</span>
          </button>
          <TooltipProvider delayDuration={120}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeSidebarTab === "project"}
                  aria-disabled={!projectModeEnabled}
                  className={cn(
                    "flex min-w-0  items-center justify-center gap-1.5 rounded px-2 text-sm font-semibold transition-all focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    projectModeEnabled
                      ? activeSidebarTab === "project"
                        ? "shadow border border-border/70 bg-background text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                      : "cursor-not-allowed text-muted-foreground/50 opacity-60 hover:text-muted-foreground/60",
                    projectModeLoading && !projectModeEnabled && "opacity-55"
                  )}
                  onClick={() => void handleSelectProjectTab()}
                >
                  <Workflow className="size-3 shrink-0" />
                  <span className="min-w-0 truncate">项目模式</span>
                </button>
              </TooltipTrigger>
              {!projectModeEnabled && (
                <TooltipContent side="bottom" sideOffset={6}>
                  敬请期待
                </TooltipContent>
              )}
            </Tooltip>
          </TooltipProvider>
        </div>

        {activeSidebarTab === "chat" ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start gap-2 text-sm font-semibold"
              onClick={handleNewThread}
            >
              <div className="flex size-5 items-center justify-center rounded-full bg-muted-foreground/15">
                <Plus className="size-3" />
              </div>
              <span className="text-muted-foreground">新任务</span>
            </Button>
          </>
        ) : null}
      </div>

      {activeSidebarTab === "project" ? (
        <div id="harness-sidebar-portal" className="flex min-h-0 flex-1 flex-col" />
      ) : activeSidebarTab === "chat" ? (
        <ScrollArea ref={threadScrollAreaRef} className="flex-1 min-h-0">
          <div className="space-y-0.5 px-1 pb-1">
            <BotWorkspaceEntry setMainView={setMainView} />
            <Button
              variant="ghost"
              size="sm"
              className={cn(
                "w-full justify-start gap-2 text-sm font-semibold",
                mainView === "scheduled" && "bg-muted"
              )}
              aria-current={mainView === "scheduled" ? "page" : undefined}
              onClick={() => setMainView("scheduled")}
            >
              <div className="flex size-5 items-center justify-center rounded-full bg-muted-foreground/15">
                <Clock className="size-3" />
              </div>
              <span
                className={mainView === "scheduled" ? "text-foreground" : "text-muted-foreground"}
              >
                自动化
              </span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={cn(
                "w-full justify-start gap-2 text-sm font-semibold",
                mainView === "market" && "bg-muted"
              )}
              aria-current={mainView === "market" ? "page" : undefined}
              onClick={() => setMainView("market")}
            >
              <div className="flex size-5 items-center justify-center rounded-full bg-muted-foreground/15">
                <ShoppingBag className="size-3" />
              </div>
              <span className={mainView === "market" ? "text-foreground" : "text-muted-foreground"}>
                应用市场
              </span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={cn(
                "w-full justify-start gap-2 text-sm font-semibold",
                showKanbanView && "bg-muted"
              )}
              onClick={() => {
                setShowKanbanView(!showKanbanView)
              }}
            >
              <div className="flex size-5 items-center justify-center rounded-full bg-muted-foreground/15">
                <LayoutDashboard className="size-3" />
              </div>
              <span className="text-muted-foreground">看板视图</span>
            </Button>
            {dashboardAllowed && (
              <Button
                variant="ghost"
                size="sm"
                className={cn(
                  "w-full justify-start gap-2 text-sm font-semibold",
                  showDashboardView && "bg-muted"
                )}
                onClick={() => {
                  setShowDashboardView(!showDashboardView)
                }}
              >
                <div className="flex size-5 items-center justify-center rounded-full bg-muted-foreground/15">
                  <BarChart3 className="size-3" />
                </div>
                <span className="text-muted-foreground">运营面板</span>
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2 px-4 py-1.5 text-xs font-medium text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">工作区 {threadProjects.length}</span>
            <IconPopoverButton
              icon={
                allProjectsCollapsed ? (
                  <Maximize2 className="size-3.5" />
                ) : (
                  <Minimize2 className="size-3.5" />
                )
              }
              aria-label={toggleAllProjectsLabel}
              popoverContent={toggleAllProjectsLabel}
              disabled={threadProjects.length === 0}
              className="size-6 shrink-0 rounded-sm p-0"
              onClick={toggleAllProjects}
            />
            <IconPopoverButton
              icon={
                selectingProjectFolder ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <FolderPlus className="size-3.5" />
                )
              }
              aria-label="新增工作区"
              popoverContent={selectingProjectFolder ? "正在选择工作区" : "新增工作区"}
              disabled={selectingProjectFolder}
              className="size-6 shrink-0 rounded-sm p-0"
              onClick={handleAddProject}
            />
          </div>

          {/* Thread List */}
          <div className="min-w-0">
            <div className="px-2 pb-2 space-y-1 overflow-hidden">
              {visibleProjectWindow.items.map((project) => {
                const isCollapsed = collapsedProjectKeys.has(project.key)
                const hasSelectedThread = project.key === currentProjectKey
                const requestedVisibleThreads =
                  visibleThreadCounts[project.key] ?? DEFAULT_VISIBLE_THREADS
                const selectedThreadIndex =
                  hasSelectedThread && currentThreadId
                    ? project.threads.findIndex((thread) => thread.thread_id === currentThreadId)
                    : -1
                const visibleThreads = selectBoundedSidebarWindow(
                  project.threads,
                  requestedVisibleThreads,
                  hasSelectedThread ? selectedThreadIndex : -1
                )
                const projectStatus = projectStatusByKey.get(project.key)
                const unreadCount = projectStatus?.unreadCount ?? 0
                const hasContextReminderThread = projectStatus?.hasContextReminderThread ?? false
                const hasRunningThread = projectStatus?.hasRunningThread ?? false

                return (
                  <div key={project.key} className="space-y-1">
                    <ThreadProjectHeader
                      workspaceProject={project.path ? workspaceProjects[normalizeWorkspacePathKey(project.path)] ?? null : null}
                      guideEligible={chatGuideActive && project.key === entryGuideKey && !projectTarget && !selectingProjectFolder}
                      onProjectEdit={setProjectTarget}
                      projectKey={project.key}
                      name={project.name}
                      defaultName={project.defaultName}
                      path={project.path}
                      hasCustomName={project.hasCustomName}
                      threadCount={project.threads.length}
                      isManagedInbox={project.isManagedInbox}
                      botWorkspaceName={project.botWorkspace?.name}
                      isPinned={project.isPinned}
                      isCollapsed={isCollapsed}
                      isHovered={hoveredProjectKey === project.key}
                      hasSelectedThread={hasSelectedThread}
                      hasContextReminderThread={hasContextReminderThread}
                      hasRunningThread={hasRunningThread}
                      isUnread={unreadCount > 0}
                      setHoveredProjectKey={setHoveredProjectKey}
                      toggleProject={toggleProject}
                      toggleProjectPin={toggleProjectPin}
                      renameProject={setProjectToRename}
                      createProjectThread={handleNewProjectThread}
                      openProjectDeleteDialog={openProjectDeleteDialog}
                    />

                    {!isCollapsed && (
                      <div className="ml-4 space-y-1 border-l border-border/70 pl-2">
                        {visibleThreads.items.map((thread) => {
                          const threadSummary = threadStateSummaries[thread.thread_id]
                          const hasRunningCoordinatorWorker = Boolean(
                            threadSummary?.hasRunningCoordinatorWorker
                          )
                          const isLoading =
                            (allStreamLoadingStates[thread.thread_id] ?? false) ||
                            hasRunningCoordinatorWorker ||
                            Boolean(threadSummary?.workflowRunning)
                          const scheduledTaskLoading = Boolean(threadSummary?.scheduledTaskLoading)
                          const hasPendingApproval = Boolean(threadSummary?.hasPendingApproval)
                          const hasPendingUserInput = Boolean(threadSummary?.hasPendingUserInput)
                          const hasContextReminder = Boolean(threadSummary?.hasContextReminder)

                          return (
                            <ThreadListItem
                              onProjectEdit={setProjectTarget}
                              botOwner={botThreadOwners.get(thread.thread_id)?.threadCreatedAt === new Date(thread.created_at).getTime()
                                ? botThreadOwners.get(thread.thread_id) : undefined}
                              key={thread.thread_id}
                              thread={thread}
                              botOwnerLabel={botWorkOwnerLabel(
                                thread.metadata,
                                botProfilesById.get(String(thread.metadata?.botId ?? ""))
                              )}
                              isLoading={isLoading}
                              hasPendingApproval={hasPendingApproval}
                              hasPendingUserInput={hasPendingUserInput}
                              hasContextReminder={hasContextReminder}
                              scheduledTaskLoading={scheduledTaskLoading}
                              isExporting={exportingThreadId === thread.thread_id}
                              isForking={forkingThreadId === thread.thread_id}
                              isSelected={currentThreadId === thread.thread_id}
                              isEditing={editingThreadId === thread.thread_id}
                              isUnread={unreadIds.has(thread.thread_id)}
                              editingTitle={editingTitle}
                              onSelect={() => {
                                selectThread(thread.thread_id)
                                markRead(thread.thread_id)
                              }}
                              onRunFinished={() => handleRunFinished(thread.thread_id)}
                              onDelete={() => setThreadToDelete(thread)}
                              onExport={() => handleExportThread(thread)}
                              onFork={() => handleForkThread(thread)}
                              onForkFromCheckpoint={() => void openForkCheckpointDialog(thread)}
                              onStartEditing={() =>
                                startEditing(thread.thread_id, thread.title || "")
                              }
                              onSaveTitle={saveTitle}
                              onCancelEditing={cancelEditing}
                              onEditingTitleChange={setEditingTitle}
                            />
                          )
                        })}
                        {visibleThreads.hiddenCount > 0 && (
                          <button
                            type="button"
                            className="flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-sidebar-hover hover:text-foreground"
                            onClick={() =>
                              setVisibleThreadCounts((counts) => ({
                                ...counts,
                                [project.key]: requestedVisibleThreads + VISIBLE_THREADS_STEP
                              }))
                            }
                          >
                            <ChevronDown className="size-3 shrink-0" />
                            展开显示
                            <span className="text-[10px] text-muted-foreground/60">
                              还有 {visibleThreads.hiddenCount} 条
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}

              {visibleProjectWindow.hiddenCount > 0 && (
                <button
                  type="button"
                  className="flex w-full items-center justify-center gap-1.5 rounded-sm px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/40 hover:text-foreground"
                  onClick={() => setVisibleProjectCount((count) => count + VISIBLE_PROJECTS_STEP)}
                >
                  <ChevronDown className="size-3 shrink-0" />
                  展开更多工作区
                  <span className="text-[10px] text-muted-foreground/60">
                    还有 {visibleProjectWindow.hiddenCount} 个
                  </span>
                </button>
              )}

              {threadDirectoryHasMore && (
                <button
                  type="button"
                  className="flex w-full items-center justify-center gap-1.5 rounded-sm px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/40 hover:text-foreground disabled:cursor-wait disabled:opacity-60"
                  disabled={threadDirectoryLoadingMore}
                  onClick={() => void loadMoreThreads()}
                >
                  {threadDirectoryLoadingMore ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <ChevronDown className="size-3" />
                  )}
                  {threadDirectoryLoadingMore ? "正在加载更早任务" : "加载更早任务"}
                </button>
              )}

              {threadProjects.length === 0 && (
                <div className="px-3 py-8 text-center text-sm text-muted-foreground">暂无任务</div>
              )}
            </div>
          </div>
        </ScrollArea>
      ) : (
        <div className="min-h-0 flex-1" />
      )}

      <div className="grid grid-cols-[28px_minmax(0,1fr)_28px] items-center gap-x-0.5 px-3 py-2.5 select-none">
        <div aria-hidden="true" />
        <div className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5">
          <div className="flex max-w-full min-w-0 items-center gap-1.5">
            <CmbDevClawLogo className="size-5 shrink-0 object-contain" />
            <span
              className="min-w-0 truncate whitespace-nowrap text-[14px] text-foreground/70"
              style={{ fontFamily: "'Inter', ui-sans-serif, sans-serif" }}
            >
              CMBDev<span className="text-red-500/80">Claw</span>
            </span>
          </div>
          <div className="flex max-w-full flex-wrap items-baseline justify-center gap-x-1 gap-y-0.5">
            <span className="shrink-0 text-[9px] text-foreground tabular-nums">
              {version || __APP_VERSION__}
            </span>
            <UpdateActionButton variant="tag" />
          </div>
        </div>
        <SidebarSettingsButton />
      </div>
      {forkDialogThread ? (
        <ThreadForkCheckpointDialog
          key={forkDialogThread.thread_id}
          thread={forkDialogThread}
          displayTitle={getDisplayThreadTitle(forkDialogThread)}
          onClose={() => setForkDialogThread(null)}
          onForked={(forkedThread) => markRead(forkedThread.thread_id)}
          onForkingChange={handleForkCheckpointBusyChange}
        />
      ) : null}
      <ThreadDeleteDialog
        open={!!threadToDelete}
        title="确认删除会话"
        description={`确定要删除「${threadToDelete ? getDisplayThreadTitle(threadToDelete) : ""}」吗？删除后不可恢复。`}
        onCancel={() => setThreadToDelete(null)}
        onConfirm={confirmDeleteThread}
      />
      <ThreadGroupDeleteDialog
        open={!!projectToDelete}
        title="确认删除工作区会话"
        description={
          projectToDelete
            ? `确定要删除「${projectToDelete.name}」工作区下的全部 ${projectToDelete.selection.length} 个会话吗？删除后不可恢复。`
            : ""
        }
        confirming={confirmingProjectDeletion}
        progress={deletionProgress}
        onOpenChange={(open) => {
          if (!open && !projectDeletionInFlightRef.current) setProjectToDelete(null)
        }}
        onConfirm={() => void confirmDeleteProject()}
      />
      {projectTarget && (
        <ChatProjectDialog
          key={projectTarget.id}
          target={projectTarget}
          onClose={() => setProjectTarget(null)}
          onSave={async (project) => {
            if (projectTarget.kind === "thread") {
              await window.api.threads.setChatProject(projectTarget.id, project)
            } else if (projectTarget.kind === "new-workspace") {
              await handleNewProjectThread(
                { key: projectTarget.id, path: projectTarget.id, isManagedInbox: false },
                project ?? undefined
              )
            } else {
              await window.api.threads.setWorkspaceProject(projectTarget.id, project)
            }
          }}
        />
      )}
      <WorkspaceRenameDialog
        open={!!projectToRename}
        workspace={projectToRename}
        onOpenChange={(open) => {
          if (!open) closeProjectRenameDialog()
        }}
        onSubmit={saveProjectName}
      />
    </aside>
  )
})
