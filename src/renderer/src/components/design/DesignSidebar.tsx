import { useEffect, useLayoutEffect, useRef } from "react"
import {
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Maximize2,
  Minimize2,
  Pin,
  PenTool,
  Plus,
  Search
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { cn } from "@/lib/utils"
import { ModeSelect } from "@/components/sidebar/ModeSelect"
import { getDesignSessionClient } from "./session-client"
import {
  BatchControls,
  DesignSidebarItem,
  RowDeleteAction,
  RowMenu,
  ReorderItems,
  rowIconClass,
  toolbarIconClass,
  type RowMenuItem,
  type DesignDirectory
} from "./DesignSidebarItem"
import {
  newDesignDraft,
  openDesignGroup,
  reportDesignError,
  resumeDraft,
  retainedDesignDrafts,
  useDesignWorkspaceController
} from "./use-design-workspace-controller"
import { useDesignRequirementBindings } from "./use-design-requirement-bindings"
import type { DesignGroupSummary, SessionMeta } from "./types"
import { useDesignCanvasCreateAction } from "./DesignCanvasCreateContext"

// Keep the directory position when the top-level mode switches away from Design Mode.
let directoryScrollTop = 0
const DESIGN_GUIDE_URL = import.meta.env.VITE_DESIGN_GUIDE_URL?.trim()

export function DesignSidebar({
  directory,
  query,
  setQuery,
  sidebarWidth,
  sidebarCollapsed
}: {
  directory: DesignDirectory
  query: string
  setQuery: (value: string) => void
  sidebarWidth: number
  sidebarCollapsed: boolean
}) {
  const { target, searchFocus, sessionListCollapsed } = useDesignWorkspaceController()
  const { registration: canvasCreate } = useDesignCanvasCreateAction()
  const { sessions, groups, act, searching } = directory
  const client = getDesignSessionClient()
  const { bindings, bindingLoad } = useDesignRequirementBindings()
  const expanded = useDesignWorkspaceController((state) => state.expandedGroups)
  const scroller = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = directoryScrollTop
  }, [])
  function setExpanded(update: (previous: Set<string>) => Set<string>) {
    useDesignWorkspaceController.setState((state) => ({
      expandedGroups: update(state.expandedGroups)
    }))
  }
  const input = useRef<HTMLInputElement>(null)
  const activeGroup =
    target.kind === "draft"
      ? target.draft.groupId
      : target.kind === "group"
        ? target.id
        : target.groupId
  useLayoutEffect(() => {
    if (!searchFocus || sidebarCollapsed || !input.current) return
    try {
      input.current.focus()
      input.current.select()
      if (document.activeElement === input.current) {
        useDesignWorkspaceController.setState({ searchFocus: 0 })
      }
    } catch {
      // The sidebar may unmount between the global expand and this effect.
    }
  }, [searchFocus, sidebarCollapsed])
  useEffect(() => {
    if (activeGroup && !searching) setExpanded((old) => new Set(old).add(activeGroup))
  }, [activeGroup, target])
  const term = query.trim().toLocaleLowerCase()
  const listCollapsed = sessionListCollapsed && !searching
  const match = (text?: string) => text?.toLocaleLowerCase().includes(term)
  const matches = (item: SessionMeta) =>
    !term ||
    match(item.title) ||
    bindings.get(item.id)?.some((binding) => match(binding.id) || match(binding.title))
  const standalone: SessionMeta[] = []
  const members = new Map<string, SessionMeta[]>()
  for (const item of sessions) {
    if (!item.groupId) {
      if (matches(item)) standalone.push(item)
      continue
    }
    const list = members.get(item.groupId) ?? []
    list.push(item)
    members.set(item.groupId, list)
  }
  const rows = groups
    .map((group) => {
      const context = group.defaultRequirementContext
      const hit = match(group.title) || match(context?.title) || match(context?.requirementId)
      const items = members.get(group.id) ?? []
      return { group, hit, items: hit ? items : items.filter(matches) }
    })
    .filter((row) => row.hit || row.items.length)
  const unpinned = standalone.filter((item) => !item.pinned)
  const renderItem = (item: SessionMeta) => (
    <DesignSidebarItem
      key={item.id}
      item={item}
      directory={directory}
      binding={bindings
        .get(item.id)
        ?.map((binding) => binding.title)
        .join("、")}
    />
  )
  return (
    <aside
      id="design-sidebar"
      aria-label="设计侧栏"
      style={{ width: sidebarWidth }}
      className={`h-full w-full min-h-0 shrink-0 flex-col overflow-hidden border-r border-border bg-sidebar text-sidebar-foreground ${sidebarCollapsed ? "hidden" : "flex"}`}
    >
      <div className="shrink-0 space-y-1.5 p-2 text-xs">
        <ModeSelect />
        <label className="relative block">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={input}
            type="search"
            aria-label="搜索设计"
            placeholder="搜索设计"
            className="h-8 rounded-md bg-background pl-8 text-xs"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div role="group" aria-label="设计操作" className="flex h-[68px] min-w-0 shrink-0 flex-col gap-1">
          {!directory.selection && <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 min-w-0 w-full justify-start gap-2 px-2 text-sm font-semibold hover:bg-sidebar-hover"
              onClick={() => void newDesignDraft()}
            >
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted-foreground/15">
                <Plus className="size-3" />
              </span>
              <span className="truncate">新建设计</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="design-sidebar-new-canvas"
              aria-busy={canvasCreate?.busy || undefined}
              disabled={!canvasCreate || canvasCreate.disabled || canvasCreate.busy}
              className="h-8 min-w-0 w-full justify-start gap-2 px-2 text-sm font-semibold hover:bg-sidebar-hover"
              onClick={() => {
                if (!canvasCreate || canvasCreate.disabled || canvasCreate.busy) return
                void canvasCreate.create(target.kind === "draft" ? "draft" : "standalone")
              }}
            >
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted-foreground/15">
                <PenTool className="size-3" />
              </span>
              <span className="truncate">
                {canvasCreate?.busy ? "正在打开画布…" : "新建空白画布"}
              </span>
            </Button>
          </>}
        </div>
        {retainedDesignDrafts()
          .filter((d) => target.kind !== "draft" || d !== target.draft)
          .map((draft) => (
            <button
              key={draft.draftId}
              className="block max-w-full truncate rounded-sm px-2 py-1 text-primary hover:bg-sidebar-hover"
              onClick={() => void resumeDraft(draft)}
            >
              继续编辑草稿
              {draft.groupId &&
                " · " + (groups.find((g) => g.id === draft.groupId)?.title ?? "原分组已删除")}
            </button>
          ))}
      </div>
      <div
        ref={scroller}
        onScroll={(event) => {
          directoryScrollTop = event.currentTarget.scrollTop
        }}
        className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2"
        onKeyDown={(event) => {
          if (!["ArrowUp", "ArrowDown"].includes(event.key)) return
          const buttons = [
            ...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-design-row]")
          ]
          const index = buttons.indexOf(event.target as HTMLButtonElement)
          if (index < 0) return
          event.preventDefault()
          buttons[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus()
        }}
      >
        <div data-testid="design-session-header" className="mb-1 space-y-1 px-0.5">
          <div className="flex min-w-0 items-center gap-1 px-1.5 py-1 text-xs text-sidebar-foreground/80">
            <span className="min-w-0 flex-1 truncate" title="按分组与未分组展示设计会话">设计会话</span>
            <span className="shrink-0 tabular-nums">{sessions.length}</span>
            <IconPopoverButton
              icon={listCollapsed ? <Maximize2 className="size-3.5" /> : <Minimize2 className="size-3.5" />}
              aria-label={listCollapsed ? "展开设计会话" : "收起设计会话"}
              aria-expanded={!listCollapsed}
              popoverContent={listCollapsed ? "展开设计会话" : "收起设计会话"}
              className="size-6 shrink-0 rounded-sm p-0"
              disabled={searching}
              onClick={() => useDesignWorkspaceController.getState().toggleSessionListCollapsed()}
            />
          </div>
          <div className="flex h-8 min-w-0 items-center gap-1 px-1.5">
            {!directory.selection && (
              <IconPopoverButton
                icon={<FolderPlus className="size-4" />}
                aria-label="新建分组"
                popoverContent="新建分组"
                className={toolbarIconClass}
                onClick={() =>
                  act({
                    kind: "name",
                    title: "新建分组",
                    value: "",
                    submit: async (title) => {
                      const group = await client.createGroup({ title })
                      await openDesignGroup(group.id)
                    }
                  })
                }
              />
            )}
            <div className="min-w-0 flex-1">
              <BatchControls
                sidebar
                directory={directory}
                ids={[...standalone, ...rows.flatMap((row) => row.items)].map((item) => item.id)}
              />
            </div>
          </div>
        </div>
        {!listCollapsed && standalone.filter((item) => item.pinned).map(renderItem)}
        {!listCollapsed && rows.length > 0 && (
          <h3 className="px-2 py-1.5 text-xs font-medium text-sidebar-foreground/80">分组</h3>
        )}
        {!listCollapsed && rows.map(({ group, items }) => {
          const { id, title, pinned, childCount, approvalCount, runningCount, unreadCount } = group
          const open = searching || expanded.has(id)
          const active = target.kind === "group" && target.id === id
          const pending = client.isPending(id)
          const expand = (next: boolean) =>
            !searching &&
            setExpanded((old) => {
              const set = new Set(old)
              if (next) set.add(id)
              else set.delete(id)
              return set
            })
          return (
            <div key={id} data-design-group-id={id}>
              <RowMenu
                title={title}
                aria-busy={pending}
                selecting={!!directory.selection}
                className={cn(
                  "h-9 gap-1 rounded-sm px-2 text-xs font-medium",
                  active
                    ? "bg-sidebar-accent text-sidebar-accent-foreground"
                    : "hover:bg-sidebar-hover data-[state=open]:bg-sidebar-hover"
                )}
                quickAction={
                  <IconPopoverButton
                    icon={<Plus className="size-3.5" />}
                    className={rowIconClass}
                    aria-label="在分组中新建设计"
                    popoverContent="在分组中新建设计"
                    onClick={() => void newDesignDraft(group)}
                  />
                }
                actions={(Item) => (
                  <GroupRowActions Item={Item} group={group} directory={directory} />
                )}
              >
                <button
                  className="flex size-5 shrink-0 items-center justify-center rounded-sm text-sidebar-foreground/80 hover:bg-background-interactive focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={searching}
                  aria-label={(open ? "收起" : "展开") + title}
                  aria-expanded={open}
                  onClick={() => expand(!open)}
                >
                  {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
                <button
                  data-design-row
                  aria-current={active || undefined}
                  className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring"
                  title={title}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowRight" || e.key === "ArrowLeft")
                      expand(e.key === "ArrowRight")
                  }}
                  onClick={() => void openDesignGroup(id)}
                >
                  {open ? (
                    <FolderOpen className="size-4 shrink-0" />
                  ) : (
                    <Folder className="size-4 shrink-0" />
                  )}
                  {pinned && <Pin className="size-3 shrink-0 text-primary" />}
                  <span className="min-w-0 truncate">{title}</span>
                  <span className="shrink-0 rounded-full bg-muted px-1.5 text-[10px] tabular-nums">
                    {childCount}
                  </span>
                  <span
                    className={cn(
                      "ml-auto flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px]",
                      !directory.selection &&
                        "group-hover:hidden group-focus-within:hidden group-has-[[data-state=open]]:hidden"
                    )}
                  >
                    {pending
                      ? "处理中"
                      : approvalCount
                        ? approvalCount + " 待审批"
                        : runningCount
                          ? runningCount + " 运行中"
                          : ""}
                    {!!unreadCount && (
                      <span className="rounded-full bg-primary/15 px-1" title="未读">
                        {unreadCount}
                      </span>
                    )}
                  </span>
                </button>
              </RowMenu>
              {open && (
                <div className="ml-4 space-y-0.5 border-l border-border/70 pl-2">
                  {items.map(renderItem)}
                </div>
              )}
            </div>
          )
        })}
        {!listCollapsed && groups.length > 0 && unpinned.length > 0 && (
          <h3 className="px-2 py-1.5 text-xs font-medium text-sidebar-foreground/80">未分组</h3>
        )}
        {!listCollapsed && unpinned.map(renderItem)}
        {!listCollapsed && !rows.length && !standalone.length && (
          <p className="p-4 text-center text-xs text-muted-foreground">
            {term ? "没有匹配的设计" : "暂无设计"}
          </p>
        )}
        {bindingLoad === "failed" && (
          <p className="p-2 text-xs text-muted-foreground">暂时无法读取需求关联</p>
        )}
      </div>
      {DESIGN_GUIDE_URL && (
        <div className="shrink-0 border-t border-border px-2 py-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-9 w-full justify-start gap-2 rounded-md border border-primary/20 bg-primary/10 text-xs font-semibold text-primary hover:bg-primary/15 hover:text-primary"
            onClick={() => void window.electron.openExternal(DESIGN_GUIDE_URL)}
          >
            <BookOpen className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left">设计模式操作手册</span>
            <ArrowUpRight className="size-3.5 shrink-0" />
          </Button>
        </div>
      )}
    </aside>
  )
}

function GroupRowActions({
  Item,
  group,
  directory
}: {
  Item: RowMenuItem
  group: DesignGroupSummary
  directory: DesignDirectory
}) {
  const { id, title, pinned } = group
  const { act, groups, searching } = directory
  const client = getDesignSessionClient()
  return (
    <>
      <Item onSelect={() => void newDesignDraft(group)}>在分组中新建设计</Item>
      <Item
        onSelect={() =>
          act({
            kind: "name",
            title: "重命名分组",
            value: title,
            submit: (value) => client.renameGroup({ id, title: value, expectedTitle: title })
          })
        }
      >
        重命名
      </Item>
      <Item
        onSelect={() =>
          void client.setGroupPinned({ id, pinned: !pinned }).catch(reportDesignError)
        }
      >
        {pinned ? "取消置顶" : "置顶"}
      </Item>
      <ReorderItems Item={Item} item={group} siblings={groups} searching={searching} group />
      <Item onSelect={() => act({ kind: "defaults", group })}>分组设置</Item>
      <Item
        onSelect={() =>
          void client
            .exportGroupZip({ groupId: id })
            .then((result) => {
              if (!result.success && !result.canceled)
                reportDesignError(result.error || "导出失败")
            })
            .catch(reportDesignError)
        }
      >
        导出组 ZIP
      </Item>
      <Item
        onSelect={() =>
          void client
            .exportGroupFolder({ groupId: id })
            .then((result) => {
              if (!result.success && !result.canceled)
                reportDesignError(result.error || "导出失败")
            })
            .catch(reportDesignError)
        }
      >
        导出离线目录
      </Item>
      <Item onSelect={() => act({ kind: "dissolve", group })}>解散分组</Item>
      <RowDeleteAction Item={Item} onSelect={() => act({ kind: "cascade", group })}>
        删除分组及全部设计
      </RowDeleteAction>
    </>
  )
}
