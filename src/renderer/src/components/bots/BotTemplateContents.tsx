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
import {
  templateSelectionLimits,
  type TemplateChoice,
  type TemplateConnectionChoice,
  type TemplateMcpSetup
} from "../../../../shared/bots/templates"

export const templateConnectionsLabel = "连接应用(MCP)"

export const mcpSetupText: Record<TemplateMcpSetup, string> = {
  "local-command": "需填写本机的启动命令和参数",
  "service-url": "需填写自己的服务地址",
  credentials: "如需登录，使用自己的凭据"
}

const sections = {
  memories: { title: "记忆", icon: Brain, empty: "这只 Bot 还没有可分享的「Bot 共享」记忆。" },
  skills: { title: "技能", icon: Sparkles, empty: "这只 Bot 暂无可分享的技能。" },
  routines: { title: "例行任务", icon: CalendarClock, empty: "这只 Bot 还没有例行任务。" },
  connections: {
    title: "连接应用",
    icon: Plug,
    empty: "暂无可分享的连接应用。可前往 Bot 侧栏的「连接应用」添加或启用连接。"
  },
  assets: { title: "资料", icon: FileText, empty: "还没有随附资料，可从本机添加文件。" }
} as const
type Section = keyof typeof sections
const sectionKeys = ["skills", "routines", "assets", "memories"] as const
type ContentSection = (typeof sectionKeys)[number]
const pageSize = 12

export function TemplatePagination({
  label,
  page,
  pages,
  onPage
}: {
  label: string
  page: number
  pages: number
  onPage: (page: number) => void
}) {
  return (
    <nav aria-label={label} className="flex items-center gap-2">
      <button
        type="button"
        aria-label="上一页"
        disabled={page === 0}
        className="rounded p-1 hover:bg-accent disabled:opacity-30"
        onClick={() => onPage(page - 1)}
      >
        <ChevronLeft className="size-4" />
      </button>
      <span>
        {page + 1} / {pages}
      </span>
      <button
        type="button"
        aria-label="下一页"
        disabled={page === pages - 1}
        className="rounded p-1 hover:bg-accent disabled:opacity-30"
        onClick={() => onPage(page + 1)}
      >
        <ChevronRight className="size-4" />
      </button>
    </nav>
  )
}

function TemplateChoiceList<T extends TemplateChoice>({
  section,
  items,
  count,
  onChange,
  onAdd,
  describe,
  children
}: {
  section: Section
  items: T[]
  count: number
  onChange: (items: T[]) => void
  onAdd?: () => void
  describe?: (item: T) => string | undefined
  children?: ReactNode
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
    <div className="flex h-[clamp(15rem,45dvh,19.25rem)] flex-col overflow-hidden rounded-xl border bg-[var(--bot-elevated)]">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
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
      {children && (
        <div className="shrink-0 space-y-1 px-3 pt-2 text-xs leading-relaxed text-muted-foreground">
          {children}
        </div>
      )}
      <div
        key={currentPage + "/" + query + "/" + onlySelected}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2"
      >
        {visible.map((item) => {
          const checked = item.selected && !item.reason
          const description = describe?.(item) ?? item.content
          return (
            <div key={item.id} className="rounded-md px-2 hover:bg-accent">
              <div className="flex items-center gap-2">
                <label className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 has-[:disabled]:cursor-default">
                  <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                    {item.name}
                    {description && (
                      <span className="mt-1 block whitespace-pre-wrap text-xs text-muted-foreground">
                        {description}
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
                    className="size-4 shrink-0 accent-foreground"
                    onChange={(event) =>
                      onChange(
                        items.map((v) =>
                          v.id === item.id ? { ...v, selected: event.target.checked } : v
                        )
                      )
                    }
                  />
                </label>
              </div>
            </div>
          )
        })}
        {!visible.length && (
          <p role="status" className="py-8 text-center text-sm text-muted-foreground">
            {!items.length ? empty : query.trim() ? "没有找到匹配的" + title : "还没有选中" + title}
          </p>
        )}
      </div>
      <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-1 border-t px-3 py-1.5 text-xs text-muted-foreground">
        <span>
          {query.trim() ? "找到 " : "共 "}
          {filtered.length} 项{count >= limit && " · 最多可选 " + limit + " 项"}
        </span>
        {pages > 1 && (
          <TemplatePagination
            label={title + "分页"}
            page={currentPage}
            pages={pages}
            onPage={setPage}
          />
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
  onAdd,
  connectionChoices,
  onConnectionsChange,
  memoryDisabled
}: {
  connectionChoices: TemplateConnectionChoice[]
  onConnectionsChange: (items: TemplateConnectionChoice[]) => void
  memoryDisabled: boolean
  choices: Record<ContentSection, TemplateChoice[]>
  onChange: Record<ContentSection, (items: TemplateChoice[]) => void>
  onAdd: () => void
}) {
  const allSections = [...sectionKeys, "connections"] as const
  const counts = Object.fromEntries(
    allSections.map((key) => [
      key,
      (key === "connections" ? connectionChoices : choices[key]).filter(
        (item) => item.selected && !item.reason
      ).length
    ])
  )
  return (
    <Tabs defaultValue="skills">
      <TabsList aria-label="分享内容" className="bot-share-tabs">
        {allSections.map((key) => (
          <TabsTrigger key={key} value={key} className="bot-share-tab">
            {key === "connections" ? templateConnectionsLabel : sections[key].title}
            <span
              aria-label={"已选 " + counts[key] + " 项"}
              className={counts[key] ? "bot-share-count" : "sr-only"}
            >
              {counts[key]}
            </span>
          </TabsTrigger>
        ))}
      </TabsList>
      {sectionKeys.map((key) => (
        <TabsContent key={key} value={key} className="mt-3">
          <TemplateChoiceList
            section={key}
            items={choices[key]}
            count={counts[key]}
            onChange={onChange[key]}
            onAdd={onAdd}
          >
            {key === "memories" && (
              <>
                <p>勾选想教给同事的经验。这里只显示「Bot 共享」记忆。</p>
                {memoryDisabled && counts.memories > 0 && (
                  <p>长期记忆已关闭，安装后开启才会使用这些记忆。</p>
                )}
              </>
            )}
          </TemplateChoiceList>
        </TabsContent>
      ))}
      <TabsContent value="connections" className="mt-3">
        <TemplateChoiceList
          section="connections"
          items={connectionChoices}
          describe={(item) => item.setupHint && mcpSetupText[item.setupHint]}
          count={counts.connections}
          onChange={onConnectionsChange}
        >
          <p>勾选要分享的应用。个人地址、登录信息和本机命令由同事在自己的电脑上配置。</p>
        </TemplateChoiceList>
      </TabsContent>
    </Tabs>
  )
}
