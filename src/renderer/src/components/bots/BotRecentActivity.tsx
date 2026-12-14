import { useEffect, useState } from "react"
import { ChevronRight, History, MessageCircle } from "lucide-react"
import type { BotClient, BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkSummary } from "../../../../shared/bots/work"
import { botRecentActivity, recentConversationTurns } from "@/lib/bot/recent-activity"
import { botSidebarTime } from "@/lib/bot-sidebar-view"
import { BotWorkStatusIcon } from "./BotWorkPanel"
import { ReferenceWorkButton, type ReferenceWork } from "./BotWorkReference"

export function BotRecentActivity({ client, botId, threadId, audience, tasks, works, states, onReference, onOpen }: {
  client: BotClient
  botId: string
  threadId: string
  audience: string
  tasks: readonly BotTask[]
  works: readonly BotWorkSummary[]
  states: Record<BotTask["state"], string>
  onReference?: ReferenceWork
  onOpen(work: BotWorkSummary, trigger: HTMLButtonElement): void
}) {
  const [open, setOpen] = useState(true)
  const turns = recentConversationTurns(tasks, botId, threadId, audience)
  const loaded = new Set(works.map(work => work.id))
  // The directory may be filtered or paged. Fetch only missing, visible work
  // summaries, in one batch, without opening the conversations.
  const missing = JSON.stringify(turns.filter(t => t.workId && !loaded.has(t.workId))
    .map(t => [t.workId, t.task.updatedAt]))
  const [extra, setExtra] = useState<BotWorkSummary[]>([])
  useEffect(() => {
    setExtra([])
    if (!open || missing === "[]" || !client.works?.summaries) return
    let current = true
    const ids = (JSON.parse(missing) as [string, number][]).map(([id]) => id)
    void client.works.summaries(botId, ids, true).then(rows => {
      if (current) setExtra(rows)
    }).catch(error => console.warn("[Bots] Recent work summaries unavailable", error))
    return () => { current = false }
  }, [client, botId, open, missing])
  if (!turns.length && !works.some(work => work.activity || work.resultConclusion || work.resultNeedsUser)) return null
  const entries = open ? botRecentActivity(turns, [...works, ...extra], botId, threadId, audience, states) : []
  return (
    <details className="bot-detail-card bot-detail-activity" open={open}
      onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="bot-detail-row">
        <History size={16} aria-hidden="true" />
        <span className="bot-detail-row-copy"><span>最近活动{turns.some(({ task }) => task.error) &&
          <small className="bot-detail-activity-error"> · 有异常</small>}</span></span>
        <ChevronRight size={14} aria-hidden="true" />
      </summary>
      {entries.map(({ id, title, detail, tone, work, time }) => {
        const content = <>
          {work ? <BotWorkStatusIcon work={work} /> : <MessageCircle size={14} aria-hidden="true" />}
          <span className="bot-recent-title">{title}</span>
          <time dateTime={new Date(time).toISOString()}>{botSidebarTime(time)}</time>
          <span className="bot-recent-detail">{detail}</span>
        </>
        return work ? (
          <div className="bot-recent-entry" key={id} data-tone={tone}>
            <button type="button" className="bot-recent-row" title={title + "\n" + detail}
              aria-label={`查看任务：${title}`} onClick={event => onOpen(work, event.currentTarget)}>
              {content}
            </button>
            <ReferenceWorkButton work={work} onReference={onReference} />
          </div>
        ) : (
          <details className="bot-recent-entry" key={id} data-tone={tone}>
            <summary className="bot-recent-row">{content}</summary>
          </details>
        )
      })}
      {open && !entries.length && <p className="bot-detail-empty">暂无可查看的活动</p>}
    </details>
  )
}
