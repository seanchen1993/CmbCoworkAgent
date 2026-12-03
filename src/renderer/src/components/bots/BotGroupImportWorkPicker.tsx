import { usesBotMainThread } from "../../../../shared/bots/im-channel"
import { useEffect, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, Search } from "lucide-react"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import { GROUP_IMPORT_RECENT_WORK, type BotWorkClient, type BotWorkSummary } from "../../../../shared/bots/work"
import { botErrorMessage } from "@/lib/bot-error-message"
import { resolveBotWorkStatus } from "@/lib/bot/work-status"

const selectedPageSize = 40
const date = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "numeric", day: "numeric" })

type WorkPage = { key: string; items: BotWorkSummary[]; next: string | null; error?: string }

export function BotGroupImportWorkPicker({
  works, bot, selected, onSelect, includePrivateWorkspace, legacyTaskRetry, noRecentRuns
}: {
  works: BotWorkClient
  bot: BotDefinition
  selected: string[]
  onSelect(ids: string[]): void
  includePrivateWorkspace: boolean
  legacyTaskRetry: boolean
  noRecentRuns: boolean
}) {
  const [query, setQuery] = useState("")
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined])
  const [onlySelected, setOnlySelected] = useState(selected.length > 0)
  const [selectedPage, setSelectedPage] = useState(0)
  const [retry, setRetry] = useState(0)
  const [page, setPage] = useState<WorkPage>()
  const firstPriority = useRef<string[]>([])
  const listRef = useRef<HTMLDivElement>(null)
  const term = query.trim()
  const selectedView = onlySelected && selected.length > 0
  const pageIndex = selectedView
    ? Math.min(selectedPage, Math.ceil(selected.length / selectedPageSize) - 1)
    : cursors.length - 1
  const before = cursors[cursors.length - 1]
  const selection = selectedView
    ? JSON.stringify(selected.slice(pageIndex * selectedPageSize, (pageIndex + 1) * selectedPageSize))
    : ""
  const key = JSON.stringify([bot.id, bot.threadId, term, before, selection, retry])
  const current = page?.key === key ? page : undefined
  const loading = !current

  useEffect(() => {
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        let items: BotWorkSummary[]
        let next: string | null = null
        if (selection) {
          const ids: string[] = JSON.parse(selection)
          const found = new Map((await works.summaries(bot.id, ids, true)).map(work => [work.id, work]))
          items = ids.flatMap(id => found.get(id) ?? [])
        } else {
          const result = await works.list(bot.id, before, term || undefined)
          if (!active) return
          if (!before) {
            firstPriority.current = result.priority.map(work => work.id)
            items = [...new Map([...result.priority, ...result.items].map(work => [work.id, work])).values()]
          } else {
            items = result.items.filter(work => !firstPriority.current.includes(work.id))
          }
          next = result.nextCursor
        }
        if (!active) return
        items = items.filter(work => work.parentThreadId === bot.threadId &&
          !work.threadContext?.groupScopeId && (!work.source || work.source.personal) &&
          !work.deletionPending && !work.deletionCommitted && work.conversation?.state !== "detached")
        if (!legacyTaskRetry) {
          items = items.filter(work => work.workspace?.kind !== "project")
          const directories = items.filter(work => work.conversation || work.workspace?.kind === "directory")
          if (directories.length && works.eligibleForGroupImport) {
            const candidates = new Set(directories.map(work => work.id))
            const eligible = new Set(await works.eligibleForGroupImport(bot.id, [...candidates]))
            if (!active) return
            items = items.filter(work => !candidates.has(work.id) || eligible.has(work.id))
          }
        }
        setPage({ key, items, next })
        listRef.current?.scrollTo(0, 0)
      } catch (cause) {
        if (active) setPage({ key, items: [], next: null, error: botErrorMessage(cause) })
      }
    }, term && !selection && !before ? 180 : 0)
    return () => { active = false; window.clearTimeout(timer) }
  }, [works, bot.id, bot.threadId, term, before, selection, key, legacyTaskRetry])

  function toggle(work: BotWorkSummary, checked: boolean) {
    if (!checked && selected.length === 1) setOnlySelected(false)
    onSelect(checked ? [...selected, work.id] : selected.filter(id => id !== work.id))
  }
  const unavailable = selectedView && current && !current.error
    ? selected.slice(pageIndex * selectedPageSize, (pageIndex + 1) * selectedPageSize).filter(id => !current.items.some(work => work.id === id))
    : []
  const hasNext = selectedView ? (pageIndex + 1) * selectedPageSize < selected.length : Boolean(current?.next)
  let presetHint = ""
  if (!usesBotMainThread(bot.threadContext?.mode)) {
    if (!works.recentForGroupImport) presetHint = "当前可手动勾选任务。更新并重启 App 后可自动勾选最近任务。"
    else if (noRecentRuns) presetHint = `近 ${GROUP_IMPORT_RECENT_WORK.days} 天没有运行过的私聊任务，可手动勾选。`
    else presetHint = `近 ${GROUP_IMPORT_RECENT_WORK.days} 天运行过的任务默认选最近 ${GROUP_IMPORT_RECENT_WORK.limit} 项。`
  }

  return (
    <div className="bot-im-copy-works">
      <div className="bot-im-picker-title">
        <strong>独立任务</strong>
        <small>已选 {selected.length} 项</small>
        {selected.length > 0 && <div className="bot-im-picker-actions">
          <button type="button" className="bot-im-picker-selected"
            onClick={() => { setOnlySelected(!selectedView); setSelectedPage(0) }}>{selectedView ? "查看全部任务" : "只看已选"}</button>
          <button type="button" aria-label="清空已选任务" className="bot-im-picker-selected"
            onClick={() => { setOnlySelected(false); onSelect([]) }}>清空</button>
        </div>}
      </div>
      <div className="bot-im-work-picker">
        <p className="bot-im-connect-hint">{legacyTaskRetry ? "重试会沿用这条旧指令生成时选择的文件范围。" : <>
          {presetHint}
          项目目录中的任务请在项目里继续。其他专用目录沿用原文件夹。{!includePrivateWorkspace && selected.length > 0 && "共用私聊工作区的任务只带入已交付附件。"}
        </>}</p>
        {!selectedView && <label className="bot-im-picker-search">
          <Search size={14} aria-hidden="true" />
          <input type="search" aria-label="搜索可带入的任务" placeholder="搜索任务名称" maxLength={160} value={query}
            onChange={event => {
              setQuery(event.target.value)
              setOnlySelected(false)
              setCursors([undefined])
            }} />
        </label>}
        <div className="bot-im-copy-list" ref={listRef} aria-busy={loading}>
          {current?.items.map(work => <label key={work.id}>
            <input type="checkbox" aria-label={work.title} checked={selected.includes(work.id)}
              onChange={event => toggle(work, event.target.checked)} />
            <span>{work.title}</span>
            {work.updatedAt > 0 && <small>{work.state === "completed" ? "已完成" : resolveBotWorkStatus(work).label}
              {" · "}{date.format(work.updatedAt)}</small>}
          </label>)}
          {loading && <p role="status">正在读取任务…</p>}
          {current?.error && <p role="alert">{current.error} <button type="button" onClick={() => setRetry(n => n + 1)}>重试</button></p>}
          {unavailable.length > 0 && <p>{unavailable.length} 项已不可用。 <button type="button"
            onClick={() => {
              const remaining = selected.filter(id => !unavailable.includes(id))
              if (!remaining.length) setOnlySelected(false)
              onSelect(remaining)
            }}>从已选中移除</button></p>}
          {current && !current.error && !current.items.length && !selectedView && <p>
            {current.next ? "本页没有可带入的任务，可查看下一页" : term ? "没有匹配的任务" : "暂无可带入的任务"}
          </p>}
        </div>
        {(pageIndex > 0 || hasNext) && <nav className="bot-im-picker-pages" aria-label="任务分页">
          <button type="button" aria-label="上一页任务" disabled={pageIndex === 0} onClick={() => {
            if (selectedView) setSelectedPage(pageIndex - 1)
            else setCursors(pages => pages.slice(0, -1))
          }}><ChevronLeft size={15} /></button>
          <span>第 {pageIndex + 1} 页</span>
          <button type="button" aria-label="下一页任务" disabled={!hasNext || loading} onClick={() => {
            if (selectedView) setSelectedPage(pageIndex + 1)
            else if (current?.next) setCursors([...cursors, current.next])
          }}><ChevronRight size={15} /></button>
        </nav>}
      </div>
    </div>
  )
}
