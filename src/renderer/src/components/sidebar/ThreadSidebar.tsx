import { useSidebarPosition } from "./use-sidebar-position"
import { collapseSection, useCollapsedSections } from "./sidebar-sections"
import { SectionHeading } from "./SectionHeading"
import { useWorkspacePins } from "./use-workspace-pins"
import { useWorkspaceOrder } from "./use-workspace-order"
import { useWorkspaceMoves, type WorkspaceControls } from "./use-workspace-moves"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog"
import { ArrowUp, ArrowDown, Ellipsis, ArrowDownWideNarrow } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { useChatSidebar } from "@/lib/use-chat-sidebar"
import { matchesPin, sidebarGuard, sidebarIdentity } from "@/lib/chat-sidebar-directory"
import { admitSidebarThread } from "@/lib/store"
import { isSidebarChat } from "../../../../shared/chat-sidebar"
import type { SidebarGuard, SidebarPreferences, SidebarChange } from "../../../../shared/chat-sidebar"
import { chatGenerationMode, readChatProject, type ChatProject } from "../../../../shared/chat-project"
import { normalizeWorkspacePathKey } from "../../../../shared/workspace-path"
import { WorkspaceProjectButton } from "./WorkspaceProjectButton"
import { ChatProjectDialog, type ChatProjectTarget } from "./ChatProjectDialog"
import { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, memo, lazy, Suspense, Fragment } from "react"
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
  BarChart3,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  GripVertical,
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
  Layers,
  Settings,
  Bot as BotIcon
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { ManagedRunIcon } from "@/components/ui/managed-run-icon"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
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
  isLocalWorkConversation
} from "@/lib/thread-classification"
import { isRemoteInboxThread, REMOTE_INBOX_WORKSPACE_NAME } from "@/lib/remote-thread-display"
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
import { enterBotsHubPatch, useBotViewStore } from "../bots/view-store"
import { useBoardAttention } from "../task-board/use-task-board"
import { contiguousCount, pinnedWorkspaceLabel, selectBoundedSidebarWindow } from "./thread-sidebar-window"
import { revealSidebarThread } from "./sidebar-thread-anchor"
import { useThreadSearch } from "../../lib/thread-search-navigation"
import { readStoredStringSet, sortPinnedFirst } from "@/lib/sidebar-pinning"
import { botDefaultWorkspaceOwner, botWorkspaceDisplay, botWorkOwnerLabel } from "@/lib/bot-workspace-display"
import { useBotWorkspaceProfiles } from "../bots/use-bot-workspace-profiles"

const EMPTY_SIDEBAR: Thread[] = []
const NO_WORKSPACE_PROJECT_KEY = "__no_workspace__"
const COLLAPSED_PROJECTS_STORAGE_KEY = "threads:collapsedProjects"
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
  const needsAttention = useBoardAttention(botClient)
  const description = [needsAttention ? "有待我介入的任务" : "", hasUnread ? "有未读消息" : ""].filter(Boolean).join("，")
  return (
    <Button
      variant="ghost"
      size="sm"
      className="w-full justify-start gap-2.5 rounded-lg text-sm font-medium text-foreground/80 transition-colors hover:text-foreground"
      aria-label="Bots 工作区"
      aria-description={description || undefined}
      onClick={() => {
        if (botClient) {
          const store = useBotViewStore.getState()
          store.update(botClient.hostId, enterBotsHubPatch(store.hosts[botClient.hostId]))
        }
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
  ordinary: Thread[]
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
  session?: string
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

interface RowControls {
  locateWorkspace?: () => void
  preferences: SidebarPreferences
  disabled: boolean
  index: number
  origin: string
  change: (change: SidebarChange) => void
}

function ThreadListItemImpl({
  controls,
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
  controls?: RowControls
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
  // Radix moves focus into a portal. Keep its trigger measurable after the row loses hover.
  const [moreOpen, setMoreOpen] = useState(false)
  const pinned = controls && controls.index >= 0
  const shortcut = controls?.locateWorkspace
  const locating = useRef(false)
  // The portalled menu restores its trigger on close. Wait for that boundary
  // before revealing the canonical row so it owns both focus and scroll.
  const afterShortcutMenu = (event: Event) => {
    if (!locating.current) return
    locating.current = false
    event.preventDefault()
    shortcut?.()
  }
  const pinLabel = pinned ? "取消置顶会话" : "置顶会话"
  const changePin = (action: "pin" | "unpin" | "up" | "down") =>
    controls?.change({ action, target: sidebarIdentity(thread) })
  const togglePin = () => changePin(pinned ? "unpin" : "pin")
  const displayTime = controls?.preferences.sort === "created" && !pinned
    ? thread.created_at : thread.updated_at
  const detail = controls
    ? [getDisplayThreadTitle(thread), thread.metadata?.targetKind === "inbox"
        ? "应用托管目录" : thread.metadata?.workspacePath || "无工作区",
        "创建 " + new Date(thread.created_at).toLocaleString(),
        "更新 " + new Date(thread.updated_at).toLocaleString()].join("\n")
    : hoverTitle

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

  function actions(dropdown: boolean) {
    const Item = dropdown ? DropdownMenuItem : ContextMenuItem
    const Separator = dropdown ? DropdownMenuSeparator : ContextMenuSeparator
    if (shortcut) return (
      <>
        <Item onSelect={() => { locating.current = true }}>
          <FolderOpen className="mr-2 size-4" />定位到工作区
        </Item>
        <Item disabled={controls.disabled} onSelect={togglePin}>
          <Pin className="mr-2 size-4" />{pinLabel}
        </Item>
      </>
    )
    return (
      <>
        {controls && <>
          <Item disabled={controls.disabled || isEditing} onClick={togglePin}>
            {pinned ? <PinOff className="mr-2 size-4" /> : <Pin className="mr-2 size-4" />}
            {pinLabel}
          </Item>
          {pinned && <>
            <Item disabled={controls.disabled || !controls.index || isEditing} onClick={() => changePin("up")}>
              <ArrowUp className="mr-2 size-4" />上移
            </Item>
            <Item disabled={controls.disabled || controls.index === controls.preferences.pins.length - 1 || isEditing}
              onClick={() => changePin("down")}>
              <ArrowDown className="mr-2 size-4" />下移
            </Item>
          </>}
          <Separator />
        </>}
        {editProject && <Item onClick={editProject}>设置会话项目</Item>}
        {!readOnly && <Item onClick={onStartEditing}>
          <Pencil className="size-4 mr-2" />
          重命名
        </Item>}
        <Item onClick={onExport} disabled={isRunning || isExporting}>
          {isExporting ? (
            <Loader2 className="size-4 mr-2 animate-spin" />
          ) : (
            <Download className="size-4 mr-2" />
          )}
          {isRunning ? "运行中，无法导出" : isExporting ? "正在导出" : "导出会话"}
        </Item>
        {!readOnly && onFork ? (
          <Item onClick={onFork} disabled={forkDisabled}>
            {isForking ? (
              <Loader2 className="size-4 mr-2 animate-spin" />
            ) : (
              <GitFork className="size-4 mr-2" />
            )}
            {isForking ? "正在 fork" : forkDisabled ? "当前状态无法 fork" : "Fork 当前会话"}
          </Item>
        ) : null}
        {!readOnly && onForkFromCheckpoint ? (
          <Item onClick={onForkFromCheckpoint} disabled={forkDisabled}>
            {isForking ? (
              <Loader2 className="size-4 mr-2 animate-spin" />
            ) : (
              <GitFork className="size-4 mr-2" />
            )}
            从 checkpoint fork
          </Item>
        ) : null}
        {!readOnly && <>
          <Separator />
          <Item variant="destructive" onClick={onDelete} disabled={isRunning || managedWork}>
            <Trash2 className="size-4 mr-2" />
            {isRunning ? "运行中，无法删除" : "删除"}
          </Item>
        </>}
      </>
    )
  }

  const trigger = (
      <ContextMenuTrigger asChild>
        <div
          data-sidebar-thread-id={shortcut ? undefined : thread.thread_id}
          data-sidebar-recent-id={shortcut ? thread.thread_id : undefined}
          tabIndex={controls ? 0 : undefined}
          title={controls ? undefined : detail}
          aria-label={detail}
          onKeyDown={event => {
            if (controls && event.target === event.currentTarget && !isEditing &&
                (event.key === "Enter" || event.key === " ")) {
              event.preventDefault()
              onSelect()
            }
          }}
          aria-current={isSelected ? "true" : undefined}
          className={cn(
            "group relative flex cursor-pointer items-center gap-2 overflow-hidden rounded-md px-3 transition-colors",
            controls ? "py-1.5" : "py-2",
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
                title={detail ?? (managedWork && botOwnerLabel ? `${displayTitle}\n${botOwnerLabel}` : thread.title ?? thread.thread_id)}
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
            {pinned && !isEditing && (
              <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{controls.origin}</div>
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
          <span className={cn("relative ml-auto flex h-6 shrink-0 items-center justify-end overflow-hidden",
            shortcut && "max-w-[40%]")}>
            <span className={cn("truncate text-[11px] text-muted-foreground", moreOpen && "hidden",
              (controls || !readOnly) && "group-hover:hidden",
              (controls || !readOnly) && (managedWork ? "group-has-[:focus-visible]:hidden" : "group-focus-within:hidden"))}>
              {shortcut ? controls.origin : formatCompactTime(displayTime)}
            </span>
            {controls ? (
              <span
                className={cn(
                  "flex items-center",
                  !moreOpen && [
                    // Remain focusable so Radix can restore focus on Escape after the portal closes.
                    "pointer-events-none absolute right-0 opacity-0",
                    "group-hover:pointer-events-auto group-hover:static group-hover:opacity-100",
                    "group-focus-within:pointer-events-auto group-focus-within:static group-focus-within:opacity-100"
                  ]
                )}
                onClick={e => e.stopPropagation()}
              >
                <IconPopoverButton icon={pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                  className="size-6 p-0" aria-label={pinLabel} popoverContent={pinLabel}
                  disabled={controls.disabled || isEditing} onClick={togglePin} />
                <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" className="size-6 p-0" aria-label="更多会话操作">
                      <Ellipsis className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" onClick={e => e.stopPropagation()}
                    onCloseAutoFocus={shortcut ? afterShortcutMenu : undefined}>
                    {actions(true)}
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            ) : !readOnly && <span className={cn(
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
  )

  return (
    <ContextMenu>
      {controls && !isEditing ? (
        <Tooltip>
          <TooltipTrigger asChild>{trigger}</TooltipTrigger>
          {!moreOpen && (
            <TooltipContent side="right" data-sidebar-detail
              className="pointer-events-none max-w-80 whitespace-pre-line break-all [body:has(>[data-workspace-preview])_&]:hidden">
              {detail}
            </TooltipContent>
          )}
        </Tooltip>
      ) : trigger}
      <ContextMenuContent onCloseAutoFocus={shortcut ? afterShortcutMenu : undefined}>
        {actions(false)}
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
    Boolean(prev.onProjectEdit) !== Boolean(next.onProjectEdit) ||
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
    prev.controls?.preferences !== next.controls?.preferences ||
    prev.controls?.index !== next.controls?.index ||
    prev.controls?.disabled !== next.controls?.disabled ||
    prev.controls?.origin !== next.controls?.origin ||
    Boolean(prev.controls?.locateWorkspace) !== Boolean(next.controls?.locateWorkspace) ||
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
  controls?: WorkspaceControls
  source?: Thread
  session?: string
  workspaceProject: ChatProject | null
  guideEligible: boolean
  onProjectEdit: (target: ChatProjectTarget & { guard?: SidebarGuard }) => void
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
    project: Pick<ThreadProject, "key" | "path" | "isManagedInbox">,
    guard?: SidebarGuard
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

function createSidebarSnapshot(getThreadStateSummaries: () => Record<string, ThreadStateSummary>) {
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
}

function useSidebarThreadSummaries(): SidebarThreadSummaries {
  const { getThreadStateSummaries, subscribeToThreadStateSummaries } = useThreadContext()
  const getSnapshot = useMemo(() => createSidebarSnapshot(getThreadStateSummaries), [getThreadStateSummaries])
  return useSyncExternalStore(subscribeToThreadStateSummaries, getSnapshot, getSnapshot)
}

// The directory and activity stores update independently. Keep the menu and tooltip
// trees for unaffected workspaces out of those renders.
const ThreadProjectHeader = memo(function ThreadProjectHeader({
  controls,
  source,
  session,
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
  const [actions, setActions] = useState<ReturnType<WorkspaceControls["actions"]>>()
  const dragClass = controls && [
    "select-none [[data-workspace-sortable=true]_&]:touch-none",
    "[[data-workspace-sortable=true]_&]:cursor-grab!",
    "[[data-workspace-sortable=true]_&]:active:cursor-grabbing!"
  ]
  const guard = source && session !== undefined ? sidebarGuard(source, session) : undefined
  const icon = isPinned ? (
    <Pin className="size-4 shrink-0 text-primary" aria-hidden="true" />
  ) : botWorkspaceName !== undefined ? (
    <BotIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  ) : (
    <FolderOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  )
  const editDefault =
    path && !isManagedInbox && !botWorkspaceName
      ? () => onProjectEdit({ kind: "workspace", id: path, name, project: workspaceProject, guard })
      : undefined
  const openRenameDialog = (): void => {
    if (canRenameProject) renameProject({ path, name, defaultName, hasCustomName })
  }

  return (
    <ContextMenu onOpenChange={open => setActions(open ? controls?.actions(projectKey) : undefined)}>
      <Popover open={isHovered}>
        <PopoverTrigger asChild>
          <ContextMenuTrigger asChild>
            <div
              data-group-heading={projectKey}
              data-workspace-header
              onContextMenuCapture={controls ? event => {
                // Radix returns focus to the element active when the menu opened.
                event.currentTarget.querySelector<HTMLButtonElement>("[data-workspace-handle]")
                  ?.focus({ preventScroll: true })
              } : undefined}
              className={cn(
                "group flex w-full items-center gap-1.5 rounded-sm px-2 py-1.5 text-left transition-colors",
                hasSelectedThread
                  ? "bg-sidebar-accent/70 text-sidebar-accent-foreground"
                  : "hover:bg-sidebar-hover"
              )}
            >
              {controls && (
                <button
                  type="button"
                  data-workspace-handle
                  data-workspace-label={name}
                  aria-label={`调整工作区 ${name} 的顺序`}
                  aria-haspopup="menu"
                  className={cn(
                    "relative grid size-5 shrink-0 place-items-center rounded-sm hover:bg-background-interactive focus-visible:ring-2 focus-visible:ring-ring",
                    dragClass
                  )}
                  onPointerDown={controls.onPointerDown}
                  onClickCapture={controls.onClickCapture}
                  onClick={event => {
                    // Use the same Radix menu for click, keyboard activation and right click.
                    const button = event.currentTarget
                    const rect = button.getBoundingClientRect()
                    button.focus({ preventScroll: true })
                    button.dispatchEvent(new MouseEvent("contextmenu", {
                      bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom
                    }))
                  }}
                >
                  <span className="group-hover:hidden group-focus-within:hidden">{icon}</span>
                  <GripVertical aria-hidden="true" className={cn(
                    "hidden size-4 group-hover:block group-focus-within:block",
                    isPinned ? "text-primary" : "text-muted-foreground"
                  )} />
                  {isPinned && <Pin className="absolute -right-1 -top-1 hidden size-2.5 fill-primary text-primary group-hover:block group-focus-within:block" />}
                </button>
              )}
              <button
                type="button"
                className={cn("flex min-w-0 flex-1 items-center gap-1.5 text-left", dragClass)}
                aria-expanded={!isCollapsed}
                data-workspace-label={controls && name}
                onPointerDown={controls?.onPointerDown}
                onClickCapture={controls?.onClickCapture}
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
                {!controls && icon}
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
              <span data-workspace-ignore-drop className={cn(
                "relative flex h-6 shrink-0 items-center justify-end overflow-hidden transition-[width] duration-150",
                controls ? "w-0" : "w-4",
                controls
                  ? "group-hover:w-6 group-focus-within:w-6 @min-[300px]:group-hover:w-28 @min-[300px]:group-focus-within:w-28"
                  : "group-hover:w-28 group-focus-within:w-28"
              )}>
                {!controls && <span className="absolute right-1 text-[10px] tabular-nums text-muted-foreground transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">
                  {threadCount}
                </span>}
                <span className={cn(
                  "pointer-events-none absolute right-0 flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
                  controls && "@max-[300px]:[&>button:not([data-workspace-create])]:hidden"
                )}>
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
                    data-workspace-create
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
                    onClick={() => void createProjectThread(project, guard)}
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
                <span
                  data-workspace-ignore-drop
                  className={controls
                    ? "flex max-w-20 @max-[260px]:max-w-9 [&>button]:min-w-0 [&>button]:max-w-full"
                    : "contents"}
                >
                  <WorkspaceProjectButton
                    project={workspaceProject}
                    guideEligible={guideEligible}
                    onEdit={editDefault}
                  />
                </span>
              )}
            </div>
          </ContextMenuTrigger>
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="start"
          className="w-72 p-2 text-xs [body:has(>[data-workspace-preview])_&]:hidden"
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
          {controls && (
            <p className="mt-2 text-muted-foreground">
              拖动名称调整顺序，置顶和普通工作区分别排序
            </p>
          )}
          {botWorkspaceName !== undefined && (
            <p className="mt-2 text-muted-foreground">
              Bot 自动管理的默认目录，用于保存任务文件。
            </p>
          )}
        </PopoverContent>
      </Popover>
      <ContextMenuContent>
        {controls && actions && (
          <>
            {actions.outside ? (
              <ContextMenuItem disabled>请先展开更多工作区再排序</ContextMenuItem>
            ) : (
              <>
                <ContextMenuItem disabled={!actions.up} onSelect={actions.up}>
                  <ArrowUp className="size-4 mr-2" />上移工作区
                </ContextMenuItem>
                <ContextMenuItem disabled={!actions.down} onSelect={actions.down}>
                  <ArrowDown className="size-4 mr-2" />下移工作区
                </ContextMenuItem>
              </>
            )}
            <ContextMenuSeparator />
          </>
        )}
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
          onClick={() => void createProjectThread(project, guard)}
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
  hidden = false,
  activeChatSidebar = false,
  sidebarMode
}: { hidden?: boolean; activeChatSidebar?: boolean; sidebarMode?: SidebarTab }): React.JSX.Element {
  const {
    threads: publicThreads,
    currentThreadId,
    createThread,
    forkThread,
    selectThread,
    deleteThread,
    finalizeThreadDeletions,
    updateThread,
    threadDirectoryHasMore: publicMore,
    threadDirectoryLoadingMore: publicLoading,
    loadMoreThreads: loadPublic,
    showCustomizeView,
    accountRevision,
    mainView,
    setMainView,
    showKanbanView,
    setShowKanbanView,
    showHarnessBoardView,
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
      showCustomizeView: state.showCustomizeView,
      accountRevision: state.accountRevision,
      mainView: state.mainView,
      setMainView: state.setMainView,
      showKanbanView: state.showKanbanView,
      setShowKanbanView: state.setShowKanbanView,
      showHarnessBoardView: state.showHarnessBoardView,
      showDashboardView: state.showDashboardView,
      setShowDashboardView: state.setShowDashboardView,
      dashboardAllowed: state.dashboardAllowed
    }))
  )

  const activeSidebarTab: SidebarTab =
    sidebarMode ?? (showHarnessBoardView || mainView === "harness" ? "project" : "chat")
  const sidebarModeEnabled = Boolean(window.api.threads.sidebarEnabled)
  const enabled = sidebarModeEnabled && activeSidebarTab === "chat" && !hidden
  const { directory, view, recent } = useChatSidebar(enabled, currentThreadId)
  const prefs = enabled && view.ready ? view.preferences : undefined
  const threads = sidebarModeEnabled ? (prefs ? view.rows : EMPTY_SIDEBAR) : publicThreads
  const threadDirectoryHasMore = sidebarModeEnabled ? Boolean(prefs && view.hasMore) : publicMore
  const threadDirectoryLoadingMore = sidebarModeEnabled ? view.loading : publicLoading
  const loadMoreThreads = sidebarModeEnabled ? directory.loadMore : loadPublic
  const sections = useCollapsedSections()
  const pinsCollapsed = sections.has("pins")
  const workspacesCollapsed = Boolean(prefs && sections.has("workspaces"))
  const recentCollapsed = sections.has("recent")
  const openedShortcut = useRef<string | null>(null)
  const [pinLimit, setPinLimit] = useState(5)
  const [locate, setLocate] = useState<string | null>(null)
  const [revealed, setRevealed] = useState<string | null>(null)
  const revealId = locate ?? revealed
  const threadScrollAreaRef = useRef<HTMLDivElement>(null)
  const searchAnchor = useThreadSearch((state) => state.ordinarySidebarAnchor)
  const { position, pauseCapture } = useSidebarPosition(
    threadScrollAreaRef, Boolean(prefs), threads, prefs?.pins, Boolean(locate || searchAnchor)
  )
  const focusAfterMove = useRef<string | null>(null)
  const editingGuard = useRef<SidebarGuard | undefined>(undefined)
  const pinnedRows = useMemo(() => {
    if (!prefs?.pins.length) return []
    const byId = new Map(threads.map(row => [row.thread_id, row]))
    return prefs.pins.flatMap(pin => {
      const row = byId.get(pin.id)
      return row && matchesPin(row, pin) ? [row] : []
    })
  }, [threads, prefs])
  const pinnedIds = useMemo(() => new Set(pinnedRows.map(row => row.thread_id)), [pinnedRows])
  const pinWindow = selectBoundedSidebarWindow(
    pinnedRows, pinLimit, pinnedRows.findIndex(row => row.thread_id === currentThreadId)
  )

  const { cleanupThread, getAllStreamLoadingStates } = useThreadContext()
  const threadStateSummaries = useSidebarThreadSummaries()
  // Every displayed loading edge also updates its directory row in the same publication.
  const allStreamLoadingStates = getAllStreamLoadingStates()

  const sidebarReady = Boolean(prefs)
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null)
  useLayoutEffect(() => {
    if (!editingThreadId || !sidebarModeEnabled) return
    if (!enabled || !sidebarReady) {
      setEditingThreadId(null)
      return
    }
    directory.pauseEditing(true)
    return () => directory.pauseEditing(false)
  }, [directory, enabled, editingThreadId, sidebarModeEnabled, sidebarReady])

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
  const workspacePins = useWorkspacePins()
  const { keys: pinnedProjectKeys, toggle: toggleProjectPin } = workspacePins
  const [projectNameOverrides, setProjectNameOverrides] = useState<Record<string, string>>(() =>
    readStoredStringRecord(PROJECT_NAME_OVERRIDES_STORAGE_KEY)
  )
  const [hoveredProjectKey, setHoveredProjectKey] = useState<string | null>(null)
  const [selectingProjectFolder, setSelectingProjectFolder] = useState(false)
  const [threadToDelete, setThreadToDelete] = useState<(Thread & { guard?: SidebarGuard }) | null>(null)
  const [exportingThreadId, setExportingThreadId] = useState<string | null>(null)
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null)
  const [forkDialogThread, setForkDialogThread] = useState<(Thread & { guard?: SidebarGuard }) | null>(null)
  const [projectToDelete, setProjectToDelete] = useState<ThreadProjectDeleteTarget | null>(null)
  const [confirmingProjectDeletion, setConfirmingProjectDeletion] = useState(false)
  const [deletionProgress, setDeletionProgress] = useState<ThreadGroupDeletionProgress | null>(null)
  const [projectToRename, setProjectToRename] = useState<WorkspaceRenameTarget | null>(null)
  const [projectTarget, setProjectTarget] = useState<(ChatProjectTarget & { guard?: SidebarGuard }) | null>(null)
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
  // Live state paths only drive the legacy grouping. Stream ticks do not change directory paths.
  const legacySummaries = prefs ? undefined : threadStateSummaries
  const threadProjects = useMemo<ThreadProject[]>(() => {
    const projectMap = new Map<string, ThreadProject>()
    let sortIndex = 0

    for (const thread of threads) {
      if (
        isBtwThreadId(thread.thread_id) || isHarnessProjectModeThread(thread) ||
        typeof thread.metadata?.requirementId === "string" ||
        (thread.metadata?.botId && !isLocalWorkConversation(thread))
      )
        continue
      const path = getThreadWorkspacePath(
        thread,
        legacySummaries?.[thread.thread_id]?.workspacePath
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
          ordinary: [],
          isManagedInbox,
          botWorkspace,
          isPinned: pinnedProjectKeys.has(key),
          hasCustomName,
          sortIndex: sortIndex++
        })
      }
    }

    const projects = Array.from(projectMap.values())
    for (const project of projects) {
      project.ordinary = project.threads.filter(row => !pinnedIds.has(row.thread_id))
    }
    if (prefs) projects.sort((a, b) => {
      if (!a.path || !b.path) return Number(!a.path) - Number(!b.path)
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    })
    return sortPinnedFirst(projects, project => project.isPinned)
  }, [prefs, pinnedIds, pinnedProjectKeys, projectNameOverrides, legacySummaries, threads, botProfilesById, botProfiles])

  const currentThread = useMemo(() => {
    if (!currentThreadId) return null
    return threads.find((thread) => thread.thread_id === currentThreadId) ?? null
  }, [currentThreadId, threads])

  const needsCurrentThread = enabled && Boolean(currentThreadId) && !currentThread &&
    !publicThreads.some(row => row.thread_id === currentThreadId &&
      !isSidebarChat(row.thread_id, row.metadata ?? {}))

  const currentThreadWorkspacePath = useMemo(() => {
    if (!currentThread || isHarnessFeatureThread(currentThread)) return null

    return getThreadWorkspacePath(
      currentThread,
      prefs ? undefined : threadStateSummaries[currentThread.thread_id]?.workspacePath
    )
  }, [currentThread, threadStateSummaries, prefs])

  const currentProjectKey = currentThread
    ? currentThreadWorkspacePath || NO_WORKSPACE_PROJECT_KEY
    : null
  const workspaceKeys = useMemo(() => threadProjects.map(group => group.key), [threadProjects])
  const blocked = Boolean(
    showCustomizeView || editingThreadId || projectTarget || projectToDelete || threadToDelete ||
    forkDialogThread || projectToRename || selectingProjectFolder || locate || searchAnchor ||
    view.saving || view.preferenceError
  )
  const order = useWorkspaceOrder({
    keys: workspaceKeys,
    enabled: Boolean(prefs && !workspacePins.error),
    pinned: pinnedProjectKeys,
    pinsRaw: workspacePins.raw,
    context: JSON.stringify([
      mainView, activeChatSidebar, showKanbanView, showDashboardView, accountRevision,
      prefs?.session, currentThreadId, blocked
    ])
  })
  // The full list remains authoritative for pinned chats, badges, creation and location.
  const orderedProjects = useMemo(() => {
    if (workspaceKeys === order.keys) return threadProjects
    const byKey = new Map(threadProjects.map(project => [project.key, project]))
    return order.keys.map(key => byKey.get(key)!)
  }, [order.keys, threadProjects, workspaceKeys])
  const selectedProjectIndex = useMemo(
    () =>
      currentProjectKey
        ? orderedProjects.findIndex((project) => project.key === currentProjectKey)
        : -1,
    [currentProjectKey, orderedProjects]
  )
  const locatedGroup = useMemo(() => revealId ? threadProjects.find(group =>
    group.ordinary.some(row => row.thread_id === revealId))?.key : undefined, [revealId, threadProjects])
  const visibleProjectWindow = useMemo(() =>
    selectBoundedSidebarWindow(orderedProjects, visibleProjectCount, selectedProjectIndex,
      [position.group, position.focusGroup, locatedGroup].map(key =>
        key ? orderedProjects.findIndex(group => group.key === key) : -1)),
    [selectedProjectIndex, orderedProjects, visibleProjectCount, position, locatedGroup]
  )
  const prefix = contiguousCount(orderedProjects, visibleProjectWindow.items)
  // A focused chat can be the only reason the last contiguous group is mounted.
  // Keep that prefix as focus leaves the chat for a header or its portalled menu.
  const keepHeaderPrefix = prefs && prefix > visibleProjectCount
    ? (event: React.SyntheticEvent) => {
        if (event.target instanceof Element && event.target.closest("[data-workspace-header]")) {
          setVisibleProjectCount(count => Math.max(count, prefix))
        }
      }
    : undefined
  const [resetRequest, setResetRequest] = useState<symbol>()
  const moves = useWorkspaceMoves({
    scrollRef: threadScrollAreaRef,
    order,
    groups: orderedProjects,
    prefix,
    enabled: Boolean(prefs && !blocked && !workspacesCollapsed),
    pauseCapture,
    extend: setVisibleProjectCount
  })
  const toolbarSnapshot = useRef<symbol | undefined>(undefined)
  const workspaceError = workspacePins.error || order.error
  const extraIndices = useCallback((group: ThreadProject) =>
    [position.id, position.focusId, revealId, editingThreadId].map(id =>
      id ? group.ordinary.findIndex(row => row.thread_id === id) : -1),
    [position, revealId, editingThreadId])

  const chatGuideActive = activeChatSidebar && mainView === "thread" && activeSidebarTab === "chat"
  const firstConfigurableKey = visibleProjectWindow.items.find(
    (group) => group.path && !group.isManagedInbox && !group.botWorkspace
  )?.key
  // Snapshot the first row on entry. An empty visit should not prompt immediately after adding a folder.
  const [entryGuideKey, setEntryGuideKey] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    if (!chatGuideActive) setEntryGuideKey(undefined)
    else if (workspaceProjectsReady && (!sidebarModeEnabled || prefs) && !order.pending) {
      setEntryGuideKey((key) => key === undefined ? firstConfigurableKey ?? null : key)
    }
  }, [chatGuideActive, workspaceProjectsReady, firstConfigurableKey, sidebarModeEnabled, prefs, order.pending])
  const recentRows = useMemo(() => {
    if (recentCollapsed || !recent.length || !prefs) return []
    const wanted = new Map(recent.map(item => [item.id, item]))
    const found = new Map<string, { thread: Thread; project: ThreadProject; origin: string }>()
    for (const project of threadProjects) {
      for (const thread of project.ordinary) {
        const identity = wanted.get(thread.thread_id)
        if (identity && matchesPin(thread, identity)) {
          found.set(identity.id, { thread, project, origin: pinnedWorkspaceLabel(project, threadProjects) })
        }
      }
      if (found.size === wanted.size) break
    }
    return recent.flatMap(({ id }) => found.get(id) ?? [])
  }, [recentCollapsed, recent, prefs, threadProjects])
  const visibleRows = useMemo(() => {
    const ordinary = workspacesCollapsed ? [] : visibleProjectWindow.items.flatMap(project => {
      if (collapsedProjectKeys.has(project.key)) return []
      const selected = project.ordinary.findIndex(row => row.thread_id === currentThreadId)
      return selectBoundedSidebarWindow(project.ordinary,
        visibleThreadCounts[project.key] ?? DEFAULT_VISIBLE_THREADS, selected, extraIndices(project)).items
    })
    const rows = [...pinnedRows, ...ordinary]
    for (const { thread } of recentRows) if (!rows.includes(thread)) rows.push(thread)
    return rows
  }, [visibleProjectWindow, collapsedProjectKeys, currentThreadId, visibleThreadCounts, pinnedRows,
    extraIndices, workspacesCollapsed, recentRows])
  const visibleBotThreadIds = useMemo(() => visibleRows.filter(isLocalWorkConversation)
    .map(row => row.thread_id), [visibleRows])
  useEffect(() => {
    if (enabled) directory.setVisible([
      ...visibleRows.map(row => row.thread_id), ...(currentThreadId ? [currentThreadId] : []),
      ...recent.map(row => row.id)
    ])
  }, [directory, enabled, visibleRows, currentThreadId, recent])
  const botThreadOwners = useThreadBotOwners(visibleBotThreadIds)

  // Track running rows above the two sections so a move cannot drop a completion.
  const runningRows = useRef(new Map<string, Thread>())
  useEffect(() => {
    if (!prefs) return
    const tracked = runningRows.current
    for (const row of visibleRows) {
      const id = row.thread_id
      const summary = threadStateSummaries[id]
      if (allStreamLoadingStates[id] || summary?.hasRunningCoordinatorWorker ||
          summary?.scheduledTaskLoading || summary?.workflowRunning) tracked.set(id, row)
    }
    for (const [id, row] of tracked) {
      const summary = threadStateSummaries[id]
      if (allStreamLoadingStates[id] || summary?.hasRunningCoordinatorWorker ||
          summary?.scheduledTaskLoading || summary?.workflowRunning) continue
      tracked.delete(id)
      if (threads.some(item => matchesPin(item, sidebarIdentity(row)))) handleRunFinished(id)
    }
  }, [prefs, visibleRows, threads, threadStateSummaries, allStreamLoadingStates, handleRunFinished])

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
    if (pinnedIds.has(searchAnchor.threadId) && pinsCollapsed) {
      collapseSection("pins", false)
      return undefined
    }
    if (!pinnedIds.has(searchAnchor.threadId) && workspacesCollapsed && currentThread) {
      collapseSection("workspaces", false)
      return undefined
    }
    if (!pinnedIds.has(searchAnchor.threadId) && currentProjectKey && collapsedProjectKeys.has(currentProjectKey)) {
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
    expandProject, searchAnchor, visibleProjectWindow, pinnedIds, pinsCollapsed, workspacesCollapsed, currentThread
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
      try {
        await updateThread(editingThreadId, { title: editingTitle.trim() }, editingGuard.current)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "重命名失败")
      }
    }
    setEditingThreadId(null)
    setEditingTitle("")
  }

  const cancelEditing = (): void => {
    setEditingThreadId(null)
    setEditingTitle("")
  }

  const handleNewThread = async (): Promise<void> => {
    if (needsCurrentThread) {
      const account = useAppStore.getState().accountRevision
      toast.error("无法确认当前工作区，正在刷新列表", {
        action: {
          label: "新建无工作区任务",
          onClick: () => {
            if (account !== useAppStore.getState().accountRevision) return
            void createThread({ workspacePath: null }).catch(() => toast.error("新增任务失败"))
          }
        }
      })
      directory.reload()
      return
    }
    const metadata: Record<string, unknown> = {
      title: `Thread ${new Date().toLocaleDateString()}`
    }

    // When the user creates a new task from an existing thread, keep it in the
    // same workspace instead of falling back to the last globally selected one.
    const managed = prefs && (currentThread?.metadata?.remoteReadOnly ||
      currentThread?.metadata?.targetKind === "inbox")
    if (managed) {
      metadata.workspacePath = null
    } else if (currentThreadWorkspacePath) {
      metadata.workspacePath = currentThreadWorkspacePath
    }

    try {
      await createThread(metadata, prefs && !managed && currentThread && currentThreadWorkspacePath
        ? { sidebarGuard: sidebarGuard(currentThread, prefs.session) } : undefined)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "新增任务失败，请检查工作区目录")
    }
  }

  const handleNewProjectThread = useCallback(
    async (project: Pick<ThreadProject, "key" | "path" | "isManagedInbox">, newWorkspaceProject?: ChatProject, guard?: SidebarGuard): Promise<void> => {
      if (project.isManagedInbox) return
      expandProject(project.key)
      await createThread({
        title: `Thread ${new Date().toLocaleDateString()}`,
        workspacePath: project.path ?? null
      }, { newWorkspaceProject, sidebarGuard: guard })
    },
    [createThread, expandProject]
  )

  const createProjectThreadWithToast = useCallback(
    async (project: Pick<ThreadProject, "key" | "path" | "isManagedInbox">, guard?: SidebarGuard): Promise<void> => {
      try {
        await handleNewProjectThread(project, undefined, guard)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "新增任务失败，请检查工作区目录")
      }
    },
    [handleNewProjectThread]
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
        deleteThread: id => deleteThread(id, { sidebarGuard: threadToDelete.guard }),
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

  const handleExportThread = useCallback(async (thread: Thread, guard?: SidebarGuard): Promise<void> => {
    if (exportingThreadIdRef.current) return
    exportingThreadIdRef.current = thread.thread_id
    setExportingThreadId(thread.thread_id)
    try {
      const result = await window.api.threads.exportSession(thread.thread_id, guard)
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
    async (thread: Thread, guard?: SidebarGuard): Promise<void> => {
      if (forkingThreadIdRef.current) return
      forkingThreadIdRef.current = thread.thread_id
      setForkingThreadId(thread.thread_id)
      try {
        const forked = await forkThread({ sourceThreadId: thread.thread_id, sidebarGuard: guard })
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

  const openForkCheckpointDialog = useCallback((thread: Thread, guard?: SidebarGuard): void => {
    setForkDialogThread({ ...thread, guard })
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
      const session = directory.snapshot().preferences?.session
      const selection = await listCompleteThreadGroupSelection(selector)
      if (session !== directory.snapshot().preferences?.session) return
      if (selection.length === 0) {
        toast.info("该工作区已没有可删除的会话")
        return
      }
      setProjectToDelete({ key: project.key, name: project.name, selector, selection, session })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法读取完整工作区会话列表")
    } finally {
      projectDeletionSelectionInFlightRef.current = false
    }
  }, [directory])

  const confirmDeleteProject = useCallback(async () => {
    if (!projectToDelete || projectDeletionInFlightRef.current) return

    projectDeletionInFlightRef.current = true
    setConfirmingProjectDeletion(true)
    setDeletionProgress(null)
    try {
      let latestSelection: ThreadGroupSelectionEntry[]
      try {
        latestSelection = await listCompleteThreadGroupSelection(projectToDelete.selector)
        if (projectToDelete.session !== directory.snapshot().preferences?.session) return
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
            sidebarSession: projectToDelete.session,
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
    directory,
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

  const selectRequest = useRef(0)
  useEffect(() => {
    const cancelSelection = () => { selectRequest.current++ }
    const off = useAppStore.subscribe((state, previous) => {
      if (state.currentThreadId !== previous.currentThreadId || state.mainView !== previous.mainView ||
          state.showCustomizeView !== previous.showCustomizeView || state.accountRevision !== previous.accountRevision) {
        cancelSelection()
      }
      if (state.accountRevision !== previous.accountRevision) {
        setThreadToDelete(null)
        setForkDialogThread(null)
        setProjectToDelete(null)
        setProjectTarget(null)
        setEditingThreadId(null)
        setLocate(null)
        setRevealed(null)
        openedShortcut.current = null
        setPinLimit(5)
      }
    })
    return () => {
      cancelSelection()
      off()
    }
  }, [enabled])

  async function openRow(row: Thread, shortcut: boolean) {
    const id = row.thread_id
    const request = ++selectRequest.current
    try {
      if (prefs) {
        const fresh = await directory.confirm(row, prefs.session)
        const state = useAppStore.getState()
        if (request !== selectRequest.current) return
        if (!fresh || !admitSidebarThread(fresh)) {
          directory.reload()
          void state.loadThreads().catch(() => toast.error("会话列表刷新失败"))
          throw new Error("会话已变化，请刷新后重试")
        }
      }
      openedShortcut.current = shortcut && currentThreadIdRef.current !== id ? id : null
      await selectThread(id)
      markRead(id)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "打开会话失败")
    }
  }

  async function changeSidebar(change: SidebarChange) {
    if (!prefs) return
    try {
      const current = useAppStore.getState().currentThreadId
      const next = await directory.change(change, prefs, current)
      if (!next) return
      if (change.action === "sort") {
        setLocate(current)
      } else {
        const id = change.target.id
        if (change.action !== "unpin") {
          collapseSection("pins", false)
          const index = next.pins.findIndex(item => item.id === id)
          setPinLimit(limit => Math.max(limit, index + 1))
        }
        if (id === current || change.action === "up" || change.action === "down") {
          focusAfterMove.current = id
          setLocate(id)
        } else {
          toast.success(change.action === "pin" ? "已置顶会话" : "已取消置顶", {
            action: { label: "定位", onClick: () => setLocate(id) }
          })
        }
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存列表设置失败")
    }
  }

  const lastSelected = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!prefs || !currentThread || lastSelected.current === currentThreadId || !activeChatSidebar) return
    lastSelected.current = currentThreadId
    const shortcut = openedShortcut.current === currentThreadId
    openedShortcut.current = null
    // A passive restore or shortcut must respect the user's section choices.
    if (shortcut || (pinnedIds.has(currentThread.thread_id) ? pinsCollapsed : workspacesCollapsed)) return
    setLocate(currentThreadId)
  }, [activeChatSidebar, currentThreadId, currentThread, prefs, pinnedIds, pinsCollapsed, workspacesCollapsed])

  useLayoutEffect(() => {
    if (!locate || !prefs) return
    if (pinnedIds.has(locate)) {
      collapseSection("pins", false)
      setPinLimit(limit => Math.max(limit, pinnedRows.findIndex(row => row.thread_id === locate) + 1))
    } else {
      const index = threadProjects.findIndex(group => group.ordinary.some(row => row.thread_id === locate))
      if (index < 0) {
        setLocate(null)
        return
      }
      const group = threadProjects[index]
      if (order.pending && !orderedProjects.includes(group)) return
      collapseSection("workspaces", false)
      expandProject(group.key)
    }
    const frame = requestAnimationFrame(() => {
      const viewport = threadScrollAreaRef.current?.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]")
      if (viewport) {
        revealSidebarThread(viewport, locate)
        setRevealed(locate)
        if (focusAfterMove.current === locate) {
          viewport.querySelector<HTMLElement>(`[data-sidebar-thread-id="${CSS.escape(locate)}"]`)?.focus({ preventScroll: true })
          focusAfterMove.current = null
        }
      }
      setLocate(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [locate, prefs, pinnedIds, pinnedRows, threadProjects, expandProject, currentThreadId, orderedProjects, order.pending])

  const pinnedInSelection = projectToDelete?.selection.filter(entry =>
    prefs?.pins.some(pin => pin.id === entry.threadId &&
      pin.incarnation.token === entry.incarnation.token &&
      pin.incarnation.legacyCreatedAt === entry.incarnation.legacyCreatedAt)).length ?? 0

  function renderRow(thread: Thread, project: ThreadProject, recentOrigin?: string) {
    const shortcut = recentOrigin !== undefined
    const guard = prefs ? sidebarGuard(thread, prefs.session) : undefined
    const controls = prefs ? {
      preferences: prefs,
      disabled: view.saving || view.preferenceError || Boolean(editingThreadId),
      index: prefs.pins.findIndex(pin => matchesPin(thread, pin)),
      locateWorkspace: shortcut ? () => {
        focusAfterMove.current = thread.thread_id
        setLocate(thread.thread_id)
      } : undefined,
      origin: recentOrigin ?? (pinnedIds.has(thread.thread_id) && thread.metadata?.targetKind !== "inbox"
        ? pinnedWorkspaceLabel(project, threadProjects) : project.name),
      change: changeSidebar
    } : undefined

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
        controls={controls}
        readOnly={guard?.readOnly}
        onProjectEdit={shortcut ? undefined : target => setProjectTarget({ ...target, guard })}
        botOwner={botThreadOwners.get(thread.thread_id)?.threadCreatedAt === new Date(thread.created_at).getTime()
          ? botThreadOwners.get(thread.thread_id) : undefined}
        key={guard ? JSON.stringify(guard) : thread.thread_id}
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
        isSelected={currentThreadId === thread.thread_id && (!shortcut || workspacesCollapsed ||
          collapsedProjectKeys.has(project.key) || !visibleProjectWindow.items.includes(project))}
        isEditing={!shortcut && editingThreadId === thread.thread_id}
        isUnread={unreadIds.has(thread.thread_id)}
        editingTitle={editingTitle}
        onSelect={() => void openRow(thread, shortcut)}
        onRunFinished={() => { if (!prefs) handleRunFinished(thread.thread_id) }}
        onDelete={() => setThreadToDelete({ ...thread, guard })}
        onExport={() => handleExportThread(thread, guard)}
        onFork={() => handleForkThread(thread, guard)}
        onForkFromCheckpoint={() => void openForkCheckpointDialog(thread, guard)}
        onStartEditing={() => {
          editingGuard.current = guard
          startEditing(thread.thread_id, thread.title || "")
        }}
        onSaveTitle={saveTitle}
        onCancelEditing={cancelEditing}
        onEditingTitleChange={setEditingTitle}
      />
    )
  }

  return (
    <aside className="flex h-full w-full flex-col border-r border-border bg-sidebar overflow-hidden">
      {/* New Thread Button - with dynamic safe area padding when zoomed out */}
      <div
        className="p-1 pb-0.5 space-y-1.5"
        style={{ paddingTop: "max(4px, var(--sidebar-safe-padding, 0px))" }}
      >
        {activeSidebarTab === "chat" ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start gap-2 text-sm font-semibold"
              disabled={needsCurrentThread && !view.ready && !view.error}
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
        <TooltipProvider delayDuration={600}>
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
                mainView === "design-market" && "bg-muted"
              )}
              aria-current={mainView === "design-market" ? "page" : undefined}
              onClick={() => setMainView("design-market")}
            >
              <div className="flex size-5 items-center justify-center rounded-full bg-muted-foreground/15">
                <Layers className="size-3" />
              </div>
              <span className={mainView === "design-market" ? "text-foreground" : "text-muted-foreground"}>
                设计市场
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
          {enabled && view.warning && <button className="mx-3 py-2 text-xs text-muted-foreground" onClick={directory.reload}>部分会话无法读取，点击重试</button>}
          {enabled && view.error && (
            <button className="mx-3 py-2 text-xs text-destructive" title={view.error}
              onClick={directory.reload}>会话列表更新失败，点击重试</button>
          )}
          {prefs && (
            <section aria-label="已置顶">
              <SectionHeading section="pins"
                pending={pinnedRows.some(row => unreadIds.has(row.thread_id) ||
                  threadStateSummaries[row.thread_id]?.hasPendingApproval ||
                  threadStateSummaries[row.thread_id]?.hasPendingUserInput)} />
              {!pinsCollapsed && <div className="px-2">
                {!prefs.pins.length && !view.preferenceError && (
                  <p className="px-2 pb-1 text-xs text-muted-foreground">暂无置顶会话</p>
                )}
                {pinWindow.items.map(row => {
                  const project = threadProjects.find(group => group.threads.includes(row))
                  return project && renderRow(row, project)
                })}
                {prefs.pins.length > pinnedRows.length && (
                  <span className="px-3 text-xs text-muted-foreground">
                    {view.error || view.warning ? "部分置顶会话暂不可用" : "正在读取置顶会话…"}
                  </span>
                )}
                {pinWindow.hiddenCount > 0 &&
                  <Button variant="ghost" className="h-7 w-full text-xs"
                    onClick={() => setPinLimit(limit => limit + 5)}>还有 {pinWindow.hiddenCount} 条</Button>}
              </div>}
            </section>
          )}
          <SectionHeading section="workspaces" legacyCount={!prefs ? threadProjects.length : undefined}
            pending={workspacesCollapsed && threadProjects.some(group => group.ordinary.some(row =>
              unreadIds.has(row.thread_id) || threadStateSummaries[row.thread_id]?.hasPendingApproval ||
              threadStateSummaries[row.thread_id]?.hasPendingUserInput))}>
            {prefs && (
              <DropdownMenu onOpenChange={open => {
                if (open) toolbarSnapshot.current = moves.snapshot
              }}>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" className="h-6 gap-1 px-1 text-xs" aria-label="会话排序"
                    disabled={view.saving || view.preferenceError || Boolean(editingThreadId)}>
                    <ArrowDownWideNarrow className="size-3.5" />
                    <span className="sr-only">{prefs.sort === "created" ? "创建时间" : "最近更新"}</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => void changeSidebar({ action: "sort", sort: "created" })}>
                    创建时间 · 新建在前{prefs.sort === "created" ? " ✓" : ""}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void changeSidebar({ action: "sort", sort: "updated" })}>
                    最近更新 · 含改名和状态变动{prefs.sort === "updated" ? " ✓" : ""}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={!order.canReset || blocked}
                    onSelect={() => {
                      if (toolbarSnapshot.current === moves.snapshot) setResetRequest(moves.snapshot)
                      else toast.error("工作区已变化，请重新打开菜单")
                    }}
                  >
                    恢复默认工作区排序
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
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
          </SectionHeading>
          {prefs && workspaceError && (
            <p role="alert" className="px-4 pb-1 text-xs text-destructive">
              {workspaceError}
              <button className="ml-1 underline" onClick={workspacePins.error ? workspacePins.retry : order.retry}>
                重试
              </button>
            </p>
          )}
          <span role="status" className="sr-only" ref={moves.liveRegion} />
          {(order.pending || order.saving) && (
            <p className="px-4 text-xs text-muted-foreground">
              {order.saving ? "正在保存工作区顺序…" : "正在恢复工作区顺序…"}
            </p>
          )}
          {enabled && view.filling && <p className="px-4 text-xs text-muted-foreground">正在补齐会话…</p>}
          {/* Thread List */}
          {!workspacesCollapsed && <div className="min-w-0">
            <div
              className="@container px-2 space-y-1 overflow-hidden"
              onPointerDownCapture={keepHeaderPrefix}
              onFocusCapture={keepHeaderPrefix}
            >
              {visibleProjectWindow.items.map((project, projectIndex) => {
                const isCollapsed = collapsedProjectKeys.has(project.key)
                const hasSelectedThread = project.key === currentProjectKey && !pinnedIds.has(currentThreadId ?? "")
                const requestedVisibleThreads =
                  visibleThreadCounts[project.key] ?? DEFAULT_VISIBLE_THREADS
                const selectedThreadIndex =
                  hasSelectedThread && currentThreadId
                    ? project.ordinary.findIndex((thread) => thread.thread_id === currentThreadId)
                    : -1
                const visibleThreads = selectBoundedSidebarWindow(
                  project.ordinary,
                  requestedVisibleThreads,
                  hasSelectedThread ? selectedThreadIndex : -1, extraIndices(project)
                )
                const source = project.threads.find(row => !row.metadata?.remoteReadOnly) ?? project.threads[0]
                const projectStatus = projectStatusByKey.get(project.key)
                const unreadCount = projectStatus?.unreadCount ?? 0
                const hasContextReminderThread = projectStatus?.hasContextReminderThread ?? false
                const hasRunningThread = projectStatus?.hasRunningThread ?? false

                return (
                  <div
                    key={project.key}
                    data-sidebar-group={project.key}
                    data-workspace-group={prefs ? project.key : undefined}
                    data-workspace-partition={project.isPinned ? "pinned" : "regular"}
                    data-workspace-sortable={prefs && moves.sortable(projectIndex)}
                    className="space-y-1"
                  >
                    {prefs && projectIndex === prefix && (
                      <div data-workspace-ignore-drop className="px-3 text-xs text-muted-foreground">
                        ··· 窗口外工作区 ···
                      </div>
                    )}
                    <ThreadProjectHeader
                      controls={prefs ? moves.controls : undefined}
                      source={source}
                      session={prefs?.session}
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
                      createProjectThread={createProjectThreadWithToast}
                      openProjectDeleteDialog={openProjectDeleteDialog}
                    />

                    {!isCollapsed && (
                      <div className="ml-4 border-l border-border/70 pl-2">
                        {!project.ordinary.length && (
                          <button data-workspace-ignore-drop type="button" className="px-2 py-1 text-xs text-muted-foreground"
                            onClick={() => setLocate(project.threads[0].thread_id)}>已加载的会话均已置顶 ↗</button>
                        )}
                        {visibleThreads.items.map((thread, index) => (
                          <Fragment key={thread.thread_id}>
                            {prefs && index === requestedVisibleThreads &&
                              project.ordinary[index] !== thread && (
                              <div data-workspace-ignore-drop className="px-3 text-xs text-muted-foreground">··· 窗口外会话 ···</div>
                            )}
                            {renderRow(thread, project)}
                          </Fragment>
                        ))}
                        {visibleThreads.hiddenCount > 0 && (
                          <button
                            data-workspace-ignore-drop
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
                  title={prefs ? view.loadMoreError : undefined}
                  onClick={() => void loadMoreThreads()}
                >
                  {threadDirectoryLoadingMore ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <ChevronDown className="size-3" />
                  )}
                  {threadDirectoryLoadingMore
                    ? "正在加载更早任务"
                    : prefs && view.loadMoreError
                      ? "加载更早任务失败，点击重试"
                      : prefs && !threadProjects.length
                        ? "本页无普通会话，继续查找"
                        : "加载更早任务"}
                </button>
              )}

              {enabled && !prefs && !view.error && <div className="px-3 py-4 text-sm text-muted-foreground">正在读取会话…</div>}
              {(!sidebarModeEnabled || prefs) && threadProjects.length === 0 && !threadDirectoryHasMore && (
                <div className="px-3 py-8 text-center text-sm text-muted-foreground">暂无任务</div>
              )}
            </div>
          </div>}
          {prefs && (
            <section aria-label="最近访问" data-workspace-ignore-drop>
              <SectionHeading section="recent" />
              {!recentCollapsed && <div className="px-2 pb-2">
                {recentRows.map(({ thread, project, origin }) => renderRow(thread, project, origin))}
                {!recentRows.length && (
                  <p className="px-2 text-xs text-muted-foreground">
                    {view.error || view.warning ? "最近访问暂不可用" : "暂无最近访问的会话"}
                  </p>
                )}
              </div>}
            </section>
          )}
          {prefs?.temporary && <p className="px-4 py-1 text-[11px] text-muted-foreground">
            未识别账号，置顶会话、会话排序和最近访问仅在本窗口生效。
            {!workspaceError && "工作区顺序保存在本机。"}
          </p>}
        </ScrollArea>
        </TooltipProvider>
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
      <Dialog open={resetRequest === moves.snapshot} onOpenChange={open => {
        if (!open) setResetRequest(undefined)
      }}>
        <DialogContent className="max-w-sm">
          <DialogTitle>恢复默认工作区排序？</DialogTitle>
          <DialogDescription>
            将清除本机置顶和普通工作区的自定义顺序，恢复按路径排序。保留工作区置顶、名称、折叠状态和会话设置。
          </DialogDescription>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setResetRequest(undefined)}>取消</Button>
            <Button onClick={() => {
              if (resetRequest === moves.snapshot && order.reset()) toast.success("已恢复默认工作区排序")
              setResetRequest(undefined)
            }}>恢复默认排序</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {forkDialogThread ? (
        <ThreadForkCheckpointDialog
          key={forkDialogThread.thread_id}
          thread={forkDialogThread}
          sidebarGuard={forkDialogThread.guard}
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
            ? `确定要删除「${projectToDelete.name}」工作区下的全部 ${projectToDelete.selection.length} 个会话吗？${pinnedInSelection ? "其中包含 " + pinnedInSelection + " 个置顶会话。" : ""}删除后不可恢复。`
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
              await window.api.threads.setChatProject(projectTarget.id, project, projectTarget.guard)
            } else if (projectTarget.kind === "new-workspace") {
              await handleNewProjectThread(
                { key: projectTarget.id, path: projectTarget.id, isManagedInbox: false },
                project ?? undefined
              )
            } else {
              await window.api.threads.setWorkspaceProject(projectTarget.id, project, projectTarget.guard)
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
