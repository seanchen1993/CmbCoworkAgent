import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ChevronRight, CircleCheck, History } from "lucide-react"
import type { BotClient, BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkSummary } from "../../../../shared/bots/work"
import { ACTIVITY_STEP, ACTIVITY_VISIBLE, botRecentActivity, recentConversationTurns } from "@/lib/bot/recent-activity"
import { botSidebarTime } from "@/lib/bot-sidebar-view"
import { BotWorkStatusIcon } from "./BotWorkStatus"
import { ReferenceWorkButton, type ReferenceWork } from "./BotWorkReference"
import { useBotWorks } from "./use-bot-works"

export function BotRecentActivity({ client, botId, threadId, audience, groupId, projectMainThreadId, tasks, directory, revision, onReference, onOpen }: {
  client: BotClient
  botId: string
  threadId: string
  audience: string
  tasks: readonly BotTask[]
  groupId?: string
  projectMainThreadId?: string
  directory: ReturnType<typeof useBotWorks>
  revision: number
  onReference?: ReferenceWork
  onOpen(work: BotWorkSummary, trigger: HTMLButtonElement): void
}) {
  const [open, setOpen] = useState(true)
  const [limit, setLimit] = useState(ACTIVITY_VISIBLE)
  const expanded = limit > ACTIVITY_VISIBLE
  const list = useRef<HTMLDivElement>(null)
  const hideThumb = useRef<number | undefined>(undefined)
  const pagePosition = useRef<number | null>(null)
  useEffect(() => () => window.clearTimeout(hideThumb.current), [])
  const showWhileScrolling = (element: HTMLDivElement) => {
    // Revealing the next page also sets scrollTop. Keep that jump quiet.
    const paging = element.scrollTop === pagePosition.current
    pagePosition.current = null
    if (paging || !expanded) return
    window.clearTimeout(hideThumb.current)
    element.dataset.scrolling = "true"
    hideThumb.current = window.setTimeout(() => { delete element.dataset.scrolling }, 800)
  }
  const more = useRef<HTMLButtonElement>(null)
  const reveal = useRef<{ index: number; keyboard: boolean } | null>(null)

  // A complete directory already contains all summaries. Search and large
  // directories need their own cursor so paging never changes the Tasks card.
  const separate = !!directory.query || !!directory.cursor
  const history = useBotWorks(client, open && separate ? botId : undefined, null, revision,
    groupId ?? "desktop", undefined, audience, client.works?.activityPage ? "activity" : "directory", projectMainThreadId)
  const works = useMemo(() => [
    ...directory.priority, ...history.priority, ...history.items, ...directory.items
  ], [directory.priority, directory.items, history.priority, history.items])
  const turns = useMemo(() => recentConversationTurns(tasks, botId, threadId, audience), [tasks, botId, threadId, audience])
  // Only resolve discussions outside the loaded pages up to the next visible row.
  const missing = useMemo(() => {
    const loaded = new Set(works.map(work => work.id))
    return JSON.stringify(turns.slice(0, limit + 1).filter(t => !loaded.has(t.workId)).map(t => [t.workId, t.task.updatedAt]))
  }, [works, turns, limit])
  const [extra, setExtra] = useState<{ key: string; rows: BotWorkSummary[] }>()
  useEffect(() => {
    if (!open || missing === "[]" || !client.works?.summaries) return
    let current = true
    const ids = (JSON.parse(missing) as [string, number][]).map(([id]) => id)
    const load = async () => {
      const rows: BotWorkSummary[] = []
      for (let i = 0; current && i < ids.length; i += 40)
        rows.push(...await client.works!.summaries(botId, ids.slice(i, i + 40), true, ...(projectMainThreadId ? [projectMainThreadId] : [])))
      if (current) setExtra({ key: missing, rows })
    }
    void load().catch(error => console.warn("[Bots] Recent work summaries unavailable", error))
    return () => { current = false }
  }, [client, botId, open, missing, projectMainThreadId])
  const entries = useMemo(() => open ? botRecentActivity(turns,
    extra?.key === missing ? [...works, ...extra.rows] : works,
    botId, threadId, audience, limit + 1) : [], [open, turns, works, extra, missing, botId, threadId, audience, limit])
  const needsPage = open && separate && !!history.cursor &&
    (entries.length <= limit || history.items.length < limit)
  useEffect(() => {
    if (needsPage && !history.loading && !history.error) void history.more()
  }, [needsPage, history.loading, history.error, history.more])
  const visible = entries.slice(0, limit)
  const hasMore = entries.length > limit || (separate && !!history.cursor)
  useLayoutEffect(() => {
    const request = reveal.current
    const first = request && list.current?.children[request.index] as HTMLElement | undefined
    if (!first || !request || !list.current) return
    reveal.current = null
    list.current.scrollTop = first.offsetTop
    pagePosition.current = list.current.scrollTop
    if (request.keyboard) first.querySelector("button")?.focus({ preventScroll: true })
  }, [limit, visible.length])
  if (!entries.length && open && !history.error) return null
  return (
    <details className="bot-detail-card bot-detail-activity" open={open} aria-label="最近活动"
      onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="bot-detail-row">
        <History size={15} aria-hidden="true" />
        <span className="bot-detail-row-copy"><span>最近活动</span></span>
        <ChevronRight size={14} aria-hidden="true" />
      </summary>
      {open && <div className="bot-recent-list" ref={list} onScroll={event => showWhileScrolling(event.currentTarget)}>
        {visible.map(({ id, title, detail, tone, work, time, status }) => (
          <div className="bot-recent-entry" key={id} data-tone={tone}>
            <button type="button" className="bot-recent-row"
              title={title + " · " + status.label + (detail === status.label ? "" : "\n" + detail)}
              aria-description={detail === status.label ? detail : status.label + " · " + detail}
              aria-label={`查看任务：${title}`} onClick={event => onOpen(work, event.currentTarget)}>
              {tone === "idle" && work.resultConclusion?.kind === "reported" && !work.dispatchStopped
                ? <CircleCheck size={15} aria-hidden="true" /> : <BotWorkStatusIcon status={status} />}
              <span className="bot-recent-detail">{detail}</span>
              <span className="bot-recent-title">{title}</span>
              <time dateTime={new Date(time).toISOString()}>{botSidebarTime(time)}</time>
            </button>
            <ReferenceWorkButton work={work} onReference={onReference} projectMainThreadId={projectMainThreadId} />
          </div>
        ))}
      </div>}
      {open && (expanded || hasMore || history.error) && (
        <div className="bot-recent-actions">
          {history.error ? (
            <button type="button" className="bot-activity-more" title={history.error}
              onClick={() => void (history.cursor ? history.more() : history.refresh())}>加载失败，重试</button>
          ) : hasMore && (
            <button type="button" className="bot-activity-more" ref={more} disabled={needsPage}
              onClick={event => {
                reveal.current = { index: visible.length, keyboard: event.detail === 0 }
                setLimit(value => value + ACTIVITY_STEP)
              }}>
              {needsPage ? "加载中…" : "加载更多"} <ChevronRight size={13} aria-hidden="true" />
            </button>
          )}
          {expanded && <button type="button" className="bot-activity-more" aria-expanded="true"
            onClick={() => {
              reveal.current = null
              setLimit(ACTIVITY_VISIBLE)
              if (list.current) list.current.scrollTop = 0
              more.current?.focus({ preventScroll: true })
            }}>
            收起 <ChevronRight size={13} aria-hidden="true" />
          </button>}
        </div>
      )}
    </details>
  )
}
