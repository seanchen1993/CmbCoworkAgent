import { useMemo, useState, type ReactNode } from "react"
import {
  Brain,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  FileText,
  Plus,
  Plug,
  Search,
  Sparkles
} from "lucide-react"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { templateSelectionLimits, type TemplateChoice } from "../../../../shared/bots/templates"

const sections = {
  memories: { title: "记忆", icon: Brain, empty: "这只 Bot 还没有可分享的「Bot 共享」记忆。" },
  skills: { title: "技能", icon: Sparkles, empty: "这只 Bot 暂无可分享的技能。" },
  routines: { title: "例行任务", icon: CalendarClock, empty: "这只 Bot 还没有例行任务。" },
  connections: {
    title: "MCP",
    icon: Plug,
    empty: "当前没有已启用的 MCP。需要时可先在 App 中添加并启用连接。"
  },
  assets: { title: "资料", icon: FileText, empty: "还没有随附资料，可从本机添加文件。" }
} as const
type Section = keyof typeof sections
const sectionKeys = ["skills", "routines", "assets", "memories"] as const
type ContentSection = (typeof sectionKeys)[number]
const pageSize = 12

export function TemplateChoiceList<T extends TemplateChoice>({
  section,
  items,
  count,
  onChange,
  onAdd,
  renderAction,
  renderDetail
}: {
  section: Section
  items: T[]
  count: number
  onChange: (items: T[]) => void
  onAdd?: () => void
  renderAction?: (item: T) => ReactNode
  renderDetail?: (item: T) => ReactNode
}) {
  const [query, setQuery] = useState("")
  const [onlySelected, setOnlySelected] = useState(false)
  const [page, setPage] = useState(0)
  const { title, icon: Icon, empty } = sections[section]
  const limit = templateSelectionLimits[section]
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase()
    return items.filter(
      (item) =>
        (!onlySelected || (item.selected && !item.reason)) &&
        (item.name.toLowerCase().includes(term) || !!item.content?.toLowerCase().includes(term))
    )
  }, [items, onlySelected, query])
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const currentPage = Math.min(page, pages - 1)
  const visible = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize)
  return (
    <div className="overflow-hidden rounded-xl border bg-[var(--bot-elevated)]">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 focus-within:ring-1 focus-within:ring-ring">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            type="search"
            value={query}
            aria-label={"搜索" + title}
            placeholder={section === "memories" ? "搜索记忆名称或内容" : "搜索" + title + "名称"}
            className="w-full min-w-0 bg-transparent text-sm outline-none"
            onKeyDown={(event) => {
              if (event.key === "Enter") event.preventDefault()
            }}
            onChange={(event) => {
              setQuery(event.target.value)
              setPage(0)
            }}
          />
        </label>
        <button
          type="button"
          aria-pressed={onlySelected}
          className="shrink-0 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:bg-accent aria-pressed:border-foreground aria-pressed:text-foreground"
          onClick={() => {
            setOnlySelected(!onlySelected)
            setPage(0)
          }}
        >
          仅看已选
        </button>
      </div>
      <div
        key={currentPage + "/" + query + "/" + onlySelected}
        className="max-h-56 overflow-y-auto overscroll-contain px-2"
      >
        {visible.map((item) => {
          const checked = item.selected && !item.reason
          return (
            <div key={item.id} className="rounded-md px-2 hover:bg-accent">
              <div className="flex items-center gap-2">
                <label className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 has-[:disabled]:cursor-default">
                  {section !== "connections" && (
                    <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                    {item.name}
                    {item.content && (
                      <span className="mt-1 block whitespace-pre-wrap text-xs text-muted-foreground">
                        {item.content}
                      </span>
                    )}
                    {item.reason && (
                      <small className="block text-muted-foreground">{item.reason}</small>
                    )}
                  </span>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!!item.reason || (!checked && count >= limit)}
                    className={
                      section === "connections"
                        ? "order-first size-4 shrink-0 accent-foreground"
                        : "size-4 shrink-0 accent-foreground"
                    }
                    onChange={(event) =>
                      onChange(
                        items.map((v) =>
                          v.id === item.id ? { ...v, selected: event.target.checked } : v
                        )
                      )
                    }
                  />
                </label>
                {renderAction?.(item)}
              </div>
              {renderDetail?.(item)}
            </div>
          )
        })}
        {!visible.length && (
          <p role="status" className="py-8 text-center text-sm text-muted-foreground">
            {!items.length ? empty : query.trim() ? "没有找到匹配的" + title : "还没有选中" + title}
          </p>
        )}
      </div>
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-1 border-t px-3 py-1.5 text-xs text-muted-foreground">
        <span>
          {query.trim() ? "找到 " : "共 "}
          {filtered.length} 项{count >= limit && " · 最多可选 " + limit + " 项"}
        </span>
        {pages > 1 && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="上一页"
              disabled={currentPage === 0}
              className="rounded p-1 hover:bg-accent disabled:opacity-30"
              onClick={() => setPage(currentPage - 1)}
            >
              <ChevronLeft className="size-4" />
            </button>
            <span>
              {currentPage + 1} / {pages}
            </span>
            <button
              type="button"
              aria-label="下一页"
              disabled={currentPage === pages - 1}
              className="rounded p-1 hover:bg-accent disabled:opacity-30"
              onClick={() => setPage(currentPage + 1)}
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        )}
        {section === "assets" && (
          <button
            type="button"
            onClick={onAdd}
            className="inline-flex items-center gap-1 rounded px-1.5 py-1 font-medium text-foreground hover:bg-accent"
          >
            <Plus className="size-3.5" />
            添加文件
          </button>
        )}
      </div>
    </div>
  )
}

export function BotTemplateContents({
  choices,
  onChange,
  onAdd
}: {
  choices: Record<ContentSection, TemplateChoice[]>
  onChange: Record<ContentSection, (items: TemplateChoice[]) => void>
  onAdd: () => void
}) {
  const counts = Object.fromEntries(
    sectionKeys.map((k) => [k, choices[k].filter((item) => item.selected && !item.reason).length])
  )
  return (
    <Tabs defaultValue="skills">
      <TabsList
        aria-label="分享内容"
        className="grid h-auto w-full grid-cols-4 rounded-xl bg-[var(--bot-panel)]"
      >
        {sectionKeys.map((key) => (
          <TabsTrigger key={key} value={key} className="min-w-0 gap-1.5 px-1 py-1.5">
            {sections[key].title}
            <span
              title={"已选 " + counts[key] + " 项"}
              aria-label={"已选 " + counts[key] + " 项"}
              className="rounded bg-foreground/5 px-1.5 text-xs tabular-nums"
            >
              {counts[key]}
            </span>
          </TabsTrigger>
        ))}
      </TabsList>
      {sectionKeys.map((key) => (
        <TabsContent key={key} value={key} className="mt-3">
          {key === "memories" && (
            <p className="mb-2 text-xs text-muted-foreground">
              勾选想教给同事的经验。这里只显示「Bot 共享」记忆。
            </p>
          )}
          <TemplateChoiceList
            section={key}
            items={choices[key]}
            count={counts[key]}
            onChange={onChange[key]}
            onAdd={onAdd}
          />
        </TabsContent>
      ))}
    </Tabs>
  )
}
