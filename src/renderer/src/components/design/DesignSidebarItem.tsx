import { Download, Ellipsis, ListChecks, Loader2, Pin, PinOff, Trash2 } from "lucide-react"
import type { HTMLAttributes, ReactNode } from "react"
import { Button } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { formatCompactTime } from "@/lib/format-compact-time"
import { cn } from "@/lib/utils"
import { getDesignSessionClient } from "./session-client"
import type { DesignGroupSummary, SessionMeta } from "./types"
import {
  openDesignSession,
  reportDesignError,
  useDesignWorkspaceController
} from "./use-design-workspace-controller"

export type DesignAction =
  | { kind: "name"; title: string; value: string; submit: (value: string) => Promise<unknown> }
  | { kind: "defaults"; group: DesignGroupSummary }
  | { kind: "delete"; ids: string[] }
  | { kind: "dissolve" | "cascade"; group: DesignGroupSummary }

export interface DesignDirectory {
  sessions: SessionMeta[]
  groups: DesignGroupSummary[]
  act: (action: DesignAction) => void
  selection: Set<string> | null
  select: (ids: Set<string> | null) => void
  searching: boolean
  exportSession?: (id: string) => Promise<void>
  exportingSessionId?: string | null
}

export type RowMenuItem = typeof DropdownMenuItem | typeof ContextMenuItem

export const toolbarIconClass =
  "size-7 shrink-0 rounded-sm p-0 text-sidebar-foreground/80 hover:bg-sidebar-hover hover:text-foreground active:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring"
export const rowIconClass =
  "size-6 shrink-0 rounded-sm p-0 text-sidebar-foreground/80 hover:bg-background-interactive hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"

export function RowDeleteAction({
  Item,
  children,
  onSelect
}: {
  Item: RowMenuItem
  children: ReactNode
  onSelect: () => void
}) {
  return (
    <Item
      variant="destructive"
      className="data-[variant=destructive]:text-popover-foreground data-[variant=destructive]:focus:text-popover-foreground"
      onSelect={onSelect}
    >
      <Trash2 className="size-4" />
      {children}
    </Item>
  )
}

export function RowMenu({
  title,
  className,
  children,
  quickAction,
  actions,
  selecting,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  title: string
  quickAction: ReactNode
  actions: (Item: RowMenuItem) => ReactNode
  selecting: boolean
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={selecting}>
        <div
          {...props}
          className={cn("group flex min-w-0 items-center transition-colors", className)}
        >
          {children}
          {!selecting && (
            <div className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex group-has-[[data-state=open]]:flex">
              {quickAction}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" className={rowIconClass} aria-label={title + " 更多操作"}>
                    <Ellipsis className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-[75vh] overflow-auto">
                  {actions(DropdownMenuItem)}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="max-h-[75vh] overflow-auto">
        {actions(ContextMenuItem)}
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function ReorderItems({
  Item,
  item,
  siblings,
  searching,
  group
}: {
  Item: RowMenuItem
  item: { id: string; pinned?: boolean }
  siblings: { id: string; pinned?: boolean }[]
  searching: boolean
  group?: boolean
}) {
  const section = siblings.filter((other) => !!other.pinned === !!item.pinned)
  const index = section.findIndex((other) => other.id === item.id)
  const move = (beforeId: string | null) => {
    const client = getDesignSessionClient()
    const request = { id: item.id, beforeId }
    void (group ? client.reorderGroup(request) : client.reorderSession(request)).catch(
      reportDesignError
    )
  }
  return (
    <>
      <Item disabled={searching || index <= 0} onSelect={() => move(section[index - 1].id)}>
        上移
      </Item>
      <Item
        disabled={searching || index >= section.length - 1}
        onSelect={() => move(section[index + 2]?.id ?? null)}
      >
        下移
      </Item>
    </>
  )
}

export function DesignSidebarItem({
  item,
  directory,
  binding,
  overview
}: {
  item: SessionMeta
  directory: DesignDirectory
  binding?: string
  overview?: boolean
}) {
  const { selection, select } = directory
  const client = getDesignSessionClient()
  const target = useDesignWorkspaceController((state) => state.target)
  const { id, generationState, pinned } = item
  const title = item.title || "无标题设计"
  const toggle = () => {
    const next = new Set(selection)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    select(next)
  }
  const active = target.kind === "session" && target.id === id
  const pending = client.isPending(id)
  const snapshot = client.get(id)
  const isRunning =
    pending ||
    generationState === "generating" ||
    generationState === "asking" ||
    generationState === "waiting_approval" ||
    Boolean(snapshot?.activeRunId) ||
    Boolean(snapshot?.state.pendingApproval) ||
    Boolean(snapshot?.state.pendingUserInput) ||
    Boolean(snapshot?.state.pendingUserInputs?.length) ||
    Boolean(snapshot?.state.messages.some((message) => message.isStreaming)) ||
    snapshot?.goal?.state?.status === "active"
  const isExporting = directory.exportingSessionId === id
  const exportDisabled =
    isRunning ||
    isExporting ||
    Boolean(directory.exportingSessionId) ||
    !directory.exportSession
  const exportLabel = isRunning ? "运行中，无法导出" : isExporting ? "正在导出" : "导出会话"
  const exportIcon = isExporting ? (
    <Loader2 className="size-3.5 animate-spin" />
  ) : (
    <Download className="size-3.5" />
  )
  const status = pending
    ? "处理中"
    : generationState === "waiting_approval"
      ? "待审批"
      : generationState === "generating" || generationState === "asking"
        ? "运行中"
        : null
  const togglePin = () =>
    void client.setSessionPinned({ id, pinned: !pinned }).catch(reportDesignError)
  const pinLabel = pinned ? "取消置顶" : "置顶"
  return (
    <RowMenu
      data-design-session-id={overview ? undefined : id}
      aria-busy={pending}
      title={title}
      selecting={!!selection}
      className={cn(
        item.groupId && !overview
          ? "h-8 gap-1 rounded-sm px-2 text-xs"
          : "h-9 gap-2 rounded-md px-3 text-sm",
        active || selection?.has(id)
          ? "bg-sidebar-accent text-sidebar-accent-foreground"
          : "hover:bg-sidebar-hover data-[state=open]:bg-sidebar-hover"
      )}
      quickAction={
        <>
          <IconPopoverButton
            icon={exportIcon}
            className={rowIconClass}
            aria-label={exportLabel}
            popoverContent={exportLabel}
            disabled={exportDisabled}
            onClick={() => void directory.exportSession?.(id)}
          />
          <IconPopoverButton
            icon={pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
            className={rowIconClass}
            aria-label={pinLabel}
            popoverContent={pinLabel}
            onClick={togglePin}
          />
        </>
      }
      actions={(Item) => (
        <SessionRowActions
          Item={Item}
          item={item}
          directory={directory}
          togglePin={togglePin}
          exportDisabled={exportDisabled}
          exportLabel={exportLabel}
          exportIcon={exportIcon}
        />
      )}
    >
      {selection && (
        <input
          aria-label={"选择 " + title}
          type="checkbox"
          className="shrink-0 accent-primary"
          checked={selection.has(id)}
          onChange={toggle}
        />
      )}
      <button
        data-design-row
        type="button"
        title={title}
        aria-current={active || undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => (selection ? toggle() : void openDesignSession(id))}
      >
        {pinned && <Pin className="size-3 shrink-0 text-primary" />}
        <span className="min-w-0 truncate">{title}</span>
        {binding && (
          <span
            title={binding}
            className="max-w-[30%] truncate text-[10px] text-sidebar-foreground/80"
          >
            需求 · {binding}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {item.unread && <span aria-label="未读" className="size-2 rounded-full bg-status-info" />}
          <span
            className={cn(
              "whitespace-nowrap text-[10px] tabular-nums",
              status ? "font-medium text-sidebar-foreground" : "text-sidebar-foreground/80",
              !selection &&
                "group-hover:hidden group-focus-within:hidden group-has-[[data-state=open]]:hidden"
            )}
          >
            {status ?? formatCompactTime(item.updatedAt)}
          </span>
        </span>
      </button>
    </RowMenu>
  )
}

// Build destination and sibling lists only for the open menu.
function SessionRowActions({
  Item,
  item,
  directory,
  togglePin,
  exportDisabled,
  exportLabel,
  exportIcon
}: {
  Item: RowMenuItem
  item: SessionMeta
  directory: DesignDirectory
  togglePin: () => void
  exportDisabled: boolean
  exportLabel: string
  exportIcon: ReactNode
}) {
  const { groups, sessions, act, searching } = directory
  const client = getDesignSessionClient()
  const { id, pinned } = item
  const title = item.title || "无标题设计"
  const move = (groupId: string | null) =>
    void client
      .setSessionGroup({
        id,
        groupId,
        expectedGroupId: item.groupId ?? null
      })
      .catch(reportDesignError)
  return (
    <>
      <Item
        onSelect={() =>
          act({
            kind: "name",
            title: "重命名设计",
            value: title,
            submit: (value) => client.rename(id, value, item.title)
          })
        }
      >
        重命名
      </Item>
      <Item disabled={exportDisabled} onSelect={() => void directory.exportSession?.(id)}>
        {exportIcon}
        {exportLabel}
      </Item>
      <Item onSelect={togglePin}>{pinned ? "取消置顶" : "置顶"}</Item>
      <ReorderItems
        Item={Item}
        item={item}
        searching={searching}
        siblings={sessions.filter((s) => (s.groupId ?? null) === (item.groupId ?? null))}
      />
      {groups
        .filter((g) => g.id !== item.groupId)
        .map((g) => (
          <Item key={g.id} onSelect={() => move(g.id)}>
            移入分组 · {g.title}
          </Item>
        ))}
      {item.groupId ? (
        <Item onSelect={() => move(null)}>移出分组</Item>
      ) : (
        <Item
          onSelect={() => {
            const requestId = crypto.randomUUID()
            act({
              kind: "name",
              title: "设为分组",
              value: title,
              submit: (value) => client.promoteSessionToGroup({ id, requestId, title: value })
            })
          }}
        >
          设为分组
        </Item>
      )}
      <RowDeleteAction Item={Item} onSelect={() => act({ kind: "delete", ids: [id] })}>
        删除
      </RowDeleteAction>
    </>
  )
}

export function BatchControls({
  directory,
  ids,
  sidebar = false
}: {
  directory: DesignDirectory
  ids: string[]
  sidebar?: boolean
}) {
  const { selection, select, act } = directory
  const toggle = () => select(selection ? null : new Set())
  const selected = selection ? ids.filter((id) => selection.has(id)) : []
  return (
    <div className="flex h-8 min-w-0 flex-nowrap items-center gap-0.5 overflow-hidden text-xs">
      {sidebar ? (
        <IconPopoverButton
          icon={selection ? "取消" : <ListChecks className="size-4" />}
          aria-label={selection ? "取消" : "批量选择"}
          aria-pressed={!!selection}
          popoverContent={selection ? "取消批量选择" : "批量选择"}
          className={cn(toolbarIconClass, selection && "h-8 w-auto max-w-full px-1 text-xs font-medium")}
          onClick={toggle}
        />
      ) : (
        <Button variant="ghost" size="sm" className="max-w-full min-w-0 px-1" onClick={toggle}>
          {selection ? "取消选择" : "批量选择"}
        </Button>
      )}
      {selection && (
        <>
          <Button
            variant="ghost"
            size="sm"
            className="max-w-full min-w-0 px-1 hover:bg-sidebar-hover"
            onClick={() => select(new Set(ids))}
          >
            全选
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!selected.length}
            className="max-w-full min-w-0 shrink gap-0.5 px-1 hover:bg-destructive/10 disabled:text-sidebar-foreground/80 disabled:opacity-100"
            onClick={() => act({ kind: "delete", ids: selected })}
          >
            <Trash2 className="size-3.5" />
            <span className="truncate">删除 ({selected.length})</span>
          </Button>
        </>
      )}
    </div>
  )
}
