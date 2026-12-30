import { useEffect, useMemo, useState } from "react"
import { ChevronRight, Globe, Plug, Search, Terminal, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"
import { onMcpInstallationChanged } from "@/lib/market-change-events"
import {
  BOT_CONNECTOR_SELECTION_LIMIT,
  type CreateBotInput
} from "../../../../shared/bots/contracts"
import { TemplatePagination } from "./BotTemplateContents"

type Selection = Pick<CreateBotInput, "allowedConnectorIds" | "groupConnectorIds">
type Connector = Awaited<ReturnType<typeof window.api.mcp.listForBots>>[number]
const pageSize = 12

export function BotConnectorSelect({
  value,
  disabled,
  onChange
}: {
  value: Selection
  disabled: boolean
  onChange(value: Selection): void
}) {
  const [open, setOpen] = useState(false)
  const ids = value.allowedConnectorIds
  const groups = value.groupConnectorIds?.length ?? 0
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label="设置连接应用"
          className="bot-connector-trigger flex w-full items-center gap-2 rounded-xl border bg-background px-3 py-3 text-sm hover:bg-accent disabled:opacity-60"
        >
          <Plug className="size-4 text-muted-foreground" aria-hidden />
          <span className="font-medium">连接应用</span>
          <span className="ml-auto text-xs text-muted-foreground">
            {ids == null ? "全部已启用" : ids.length ? `已选 ${ids.length}` : "不使用"}
            {groups > 0 && ` · 招乎群 ${groups}`}
          </span>
          <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
        </button>
      </DialogTrigger>
      {open && (
        <ConnectorPicker
          value={value}
          onCancel={() => setOpen(false)}
          onApply={(next) => {
            onChange(next)
            setOpen(false)
          }}
        />
      )}
    </Dialog>
  )
}

function ConnectorPicker({
  value,
  onCancel,
  onApply
}: {
  value: Selection
  onCancel(): void
  onApply(value: Selection): void
}) {
  const [all, setAll] = useState(value.allowedConnectorIds == null)
  const [picked, setPicked] = useState(() => new Set(value.allowedConnectorIds))
  const [groups, setGroups] = useState(() => new Set(value.groupConnectorIds))
  const [catalog, setCatalog] = useState<Connector[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [query, setQuery] = useState("")
  const [onlySelected, setOnlySelected] = useState(false)
  const [page, setPage] = useState(0)

  useEffect(() => onMcpInstallationChanged(() => setRevision((n) => n + 1)), [])
  useEffect(() => {
    let current = true
    void window.api.mcp.listForBots().then(
      (rows) => {
        if (current) {
          setCatalog(rows)
          setFailed(false)
        }
      },
      () => {
        if (current) setFailed(true)
      }
    )
    return () => {
      current = false
    }
  }, [revision])

  const options = useMemo(() => {
    const rows = new Map((catalog ?? []).map((item) => [item.id, item]))
    const counts = new Map<string, number>()
    for (const { name } of rows.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
    // Keep orphaned grants identifiable and removable without granting a same-name replacement.
    for (const id of [...picked, ...groups]) {
      if (!rows.has(id)) rows.set(id, { id, name: "已移除的应用", enabled: false })
    }
    return [...rows.values()].map((row) => ({
      ...row,
      suffix: !counts.has(row.name) || counts.get(row.name)! > 1 ? row.id.slice(-8) : ""
    }))
  }, [catalog, picked, groups])

  // A disabled connector with a group grant must remain visible for revocation.
  const selected = all
    ? new Set(options.filter((item) => item.enabled || groups.has(item.id)).map((item) => item.id))
    : new Set([...picked, ...groups])
  const term = query.trim().toLowerCase()
  const matches = options.filter(
    (item) =>
      (!onlySelected || selected.has(item.id)) &&
      (item.name.toLowerCase().includes(term) || item.id.toLowerCase().includes(term))
  )
  const pages = Math.max(1, Math.ceil(matches.length / pageSize))
  const current = Math.min(page, pages - 1)
  const visible = matches.slice(current * pageSize, (current + 1) * pageSize)
  const groupIds = [...groups]
  const explicitCount = all ? groups.size : selected.size
  const atLimit = explicitCount >= BOT_CONNECTOR_SELECTION_LIMIT
  const activeGroups = options.filter((item) => item.enabled && groups.has(item.id)).length
  const clear = () => {
    setAll(false)
    setPicked(new Set())
    setGroups(new Set())
    setOnlySelected(false)
    setPage(0)
  }
  const toggle = (ids: Set<string>, id: string) => {
    const next = new Set(ids)
    if (!next.delete(id)) next.add(id)
    return next
  }

  return (
    <DialogContent
      data-bot-settings
      overlayClassName="bg-transparent"
      className="flex max-h-[calc(100dvh-2rem)] w-[min(460px,calc(100vw-24px))] flex-col gap-0 rounded-2xl p-0 text-sm sm:rounded-2xl"
    >
      <DialogHeader className="shrink-0 px-5 pt-5 text-left">
        <DialogTitle className="text-base">连接应用</DialogTitle>
        <DialogDescription className="text-xs leading-relaxed">
          {all ? "以后启用的应用也将授权给此 Bot。" : "为此 Bot 的会话和任务选择应用。"}
        </DialogDescription>
      </DialogHeader>
      <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-5 py-4">
        <label className="flex cursor-pointer items-center justify-between gap-3">
          <span>使用全部已启用应用</span>
          <Switch
            className="bot-memory-switch"
            aria-label="使用全部已启用应用"
            checked={all}
            onCheckedChange={(checked) => {
              setAll(checked)
              setPage(0)
            }}
          />
        </label>
        <div
          className="flex flex-col overflow-hidden rounded-xl border bg-[var(--bot-elevated)]"
          style={{
            height: `calc(76px + min(36dvh, ${Math.min(288, Math.max(options.length, 2) * 54)}px)${options.length > pageSize ? " + 34px" : ""})`
          }}
        >
          <div className="flex items-center gap-2 border-b px-3 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-1 focus-within:ring-1 focus-within:ring-ring">
              <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <input
                type="search"
                aria-label="搜索应用"
                placeholder="搜索应用"
                value={query}
                className="w-full min-w-0 bg-transparent outline-none [&::-webkit-search-cancel-button]:hidden"
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.preventDefault()
                }}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setPage(0)
                }}
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  className="text-muted-foreground"
                  onClick={() => {
                    setQuery("")
                    setPage(0)
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <button
              type="button"
              aria-pressed={onlySelected}
              className="shrink-0 rounded-lg bg-accent px-2.5 py-1 text-xs tabular-nums hover:text-foreground aria-pressed:bg-foreground aria-pressed:text-background"
              onClick={() => {
                setOnlySelected(!onlySelected)
                setPage(0)
              }}
            >
              已选 {selected.size}
            </button>
          </div>
          {failed ? (
            <div role="alert" className="p-4 text-xs text-muted-foreground">
              应用列表加载失败，已选应用会保留。
              <button
                type="button"
                className="text-foreground underline underline-offset-4"
                onClick={() => {
                  setFailed(false)
                  setRevision((n) => n + 1)
                }}
              >
                重试
              </button>
            </div>
          ) : !catalog ? (
            <p role="status" className="p-4 text-sm">
              正在加载应用…
            </p>
          ) : visible.length === 0 ? (
            <p
              className="grid flex-1 place-items-center px-4 text-center text-xs text-muted-foreground"
              role="status"
            >
              {term
                ? "没有匹配的应用"
                : onlySelected
                  ? "还没有选择应用"
                  : "暂无应用。可在 Bots 侧栏的「连接应用」中添加。"}
            </p>
          ) : (
            <>
              <div className="bot-connector-row bg-[var(--bot-panel)] py-1.5 text-center text-xs text-muted-foreground">
                <span className="text-left">应用</span>
                <span>Bot</span>
                <span>招乎群</span>
              </div>
              <div
                key={JSON.stringify([current, query, onlySelected])}
                className="min-h-0 flex-1 divide-y overflow-y-auto overscroll-contain"
              >
                {visible.map(({ id, name, suffix, kind, enabled }) => {
                  const checked = selected.has(id)
                  const Icon = kind === "stdio" ? Terminal : kind === "remote" ? Globe : Plug
                  return (
                    <div key={id} className="bot-connector-row hover:bg-accent">
                      <label className="flex min-w-0 items-center gap-2 has-[:enabled]:cursor-pointer">
                        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1 py-2">
                          <span className="block truncate" title={name}>
                            {name}
                          </span>
                          {(suffix || !enabled) && (
                            <span
                              className="block truncate text-xs text-muted-foreground"
                              title={id}
                            >
                              {[!enabled && kind && "已停用", suffix].filter(Boolean).join(" · ")}
                            </span>
                          )}
                        </span>
                        <input
                          type="checkbox"
                          aria-label={`允许 Bot 使用 ${name}`}
                          checked={checked}
                          disabled={all || ((!enabled || atLimit) && !checked)}
                          onChange={() => {
                            setPicked(toggle(selected, id))
                            if (groups.has(id)) setGroups(toggle(groups, id))
                          }}
                        />
                      </label>
                      <label className="flex min-h-11 items-center justify-center has-[:enabled]:cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label={`允许招乎群使用 ${name}`}
                          checked={groups.has(id)}
                          disabled={
                            !groups.has(id) &&
                            (!enabled || !checked || groups.size >= BOT_CONNECTOR_SELECTION_LIMIT)
                          }
                          onChange={() => {
                            if (!all && groups.has(id)) setPicked(selected)
                            setGroups(toggle(groups, id))
                          }}
                        />
                      </label>
                    </div>
                  )
                })}
              </div>
            </>
          )}
          {pages > 1 && !failed && (
            <div className="flex shrink-0 justify-center border-t py-1 text-xs text-muted-foreground">
              <TemplatePagination label="应用分页" page={current} pages={pages} onPage={setPage} />
            </div>
          )}
        </div>
        {atLimit && (
          <p className="text-xs text-muted-foreground" role="status">
            最多指定 {BOT_CONNECTOR_SELECTION_LIMIT} 个应用。取消部分勾选后可继续选择。
          </p>
        )}
        <p className="text-xs leading-relaxed text-muted-foreground" aria-live="polite">
          {!groupIds.length
            ? "勾选「招乎群」后，所有接入的群都可使用该应用。"
            : activeGroups < groupIds.length
              ? `招乎群已授权 ${groupIds.length} 个应用，当前可用 ${activeGroups} 个。`
              : `所有已接入的招乎群均可通过 Bot 使用 ${groupIds.length} 个应用。`}
        </p>
      </div>
      <DialogFooter className="shrink-0 flex-row items-center justify-end gap-2 border-t px-5 py-3 sm:space-x-0">
        <button
          type="button"
          className="mr-auto text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
          disabled={!all && !selected.size}
          onClick={clear}
        >
          不使用应用
        </button>
        <Button type="button" className="rounded-full" variant="ghost" onClick={onCancel}>
          取消
        </Button>
        <Button
          type="button"
          className="rounded-full bg-foreground px-5 text-background hover:bg-foreground/90"
          disabled={explicitCount > BOT_CONNECTOR_SELECTION_LIMIT}
          onClick={() =>
            onApply({
              allowedConnectorIds: all ? null : [...selected],
              groupConnectorIds: groupIds
            })
          }
        >
          完成
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}
