import { useEffect, useMemo, useState } from "react"
import { ChevronRight, Clock3, Paperclip } from "lucide-react"
import type { BotClient, BotSchedule, BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkItem } from "../../../../shared/bots/work"
import { botFileLabel } from "../../../../shared/bots/file-delivery"
import { nextWorkFollowup, recentWorkEvents } from "@/lib/bot/recent-activity"
import type { ReferenceWork } from "./BotWorkReference"

const timestamp = (time: number) =>
  new Date(time).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  })

function eventTime(time: number) {
  const date = new Date(time)
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : timestamp(time)
}

function EventText({ text }: { text: string }) {
  if (text.length <= 72 && text.split("\n", 4).length < 4) return <p>{text}</p>
  return (
    <details className="bot-event-text">
      <summary>
        <span>{text}</span>
        <ChevronRight size={13} aria-hidden="true" />
      </summary>
    </details>
  )
}

export interface ActivityContext {
  tasks: readonly BotTask[]
  schedules: readonly BotSchedule[]
  startOpen: boolean
  onSource?: (messageId: string) => void
}

export function BotWorkTimeline({
  client,
  work,
  goal,
  context,
  runtime,
  currentActivity,
  onReference
}: {
  client: Pick<BotClient, "im">
  work: BotWorkItem
  goal: string
  context: ActivityContext
  runtime?: string
  currentActivity?: React.ReactNode
  onReference?: ReferenceWork
}) {
  const [all, setAll] = useState(false)
  const { tasks, schedules, onSource } = context
  const events = useMemo(() => recentWorkEvents(work, tasks, goal), [work, tasks, goal])
  const next = nextWorkFollowup(work, schedules)
  const [files, setFiles] = useState<{ message: string; names: string[] }>()
  const { botId, id, audienceKey } = work
  // A sibling can locate the combined reply but does not own its sharing or file permissions.
  const result = work.resultPublicationId ?? (work.timelinePublication?.combinedCount ? undefined : work.timelinePublication?.messageId)
  useEffect(() => {
    if (work.spaceId || !result || !client.im?.shareDetails) return
    let active = true
    // Reuse the read-only list of confirmed delivery labels. No file bytes or outbound sends.
    void client.im
      .shareDetails(botId, id, result)
      .then((packet) => {
        if (active && audienceKey === (packet.groupScopeId ? "im:" + packet.groupScopeId : "desktop"))
          setFiles({ message: result, names: packet.files })
      })
      .catch(() => {
        /* Historical or unavailable packets still have a link to the original message. */
      })
    return () => {
      active = false
    }
  }, [client, botId, id, audienceKey, result, work.spaceId])

  function eventTitle(label: string, messageId?: string) {
    const locate = messageId && onSource ? () => onSource(messageId) : undefined
    if (!onReference && !locate) return <span>{label}</span>
    const action = locate ? (onReference ? "回到原消息并引用任务" : "回到原消息") : "引用任务"
    return (
      <button type="button" title={action} aria-label={label + "，" + action}
        onClick={onReference ? () => onReference(work, locate ? messageId : undefined) : locate}>
        {label}
      </button>
    )
  }

  return (
    <div className="bot-work-timeline">
      {next && (
        <p className="bot-followup">
          <Clock3 size={14} aria-hidden="true" />
          {next.mode === "remind_only" ? "下次提醒" : "下次核查"} · {timestamp(next.time)}
        </p>
      )}
      <ol aria-label="任务动态">
        {(all ? events : events.slice(0, 4)).map(({ id, label, time, text, tone, messageId }) => (
          <li key={id} data-tone={tone}>
            <div className="bot-event-line">
              {eventTitle(id === "state" && runtime ? runtime : label, messageId)}
              {id === "state" && tone === "active" && (
                <span className="bot-event-live">{currentActivity}</span>
              )}
              <time dateTime={new Date(time).toISOString()} title={timestamp(time)}>
                {eventTime(time)}
              </time>
            </div>
            {text && <EventText text={text} />}
            {id === "result" &&
              files &&
              files.message === result &&
              files.names.map((name, index) => (
                <button
                  type="button"
                  className="bot-event-file"
                  key={index}
                  title={onSource ? "在原消息查看 " + name : name}
                  disabled={!onSource}
                  onClick={() => onSource?.(files.message)}
                >
                  <Paperclip size={13} aria-hidden="true" />
                  <span>{botFileLabel(name)}</span>
                </button>
              ))}
          </li>
        ))}
      </ol>
      {events.length > 4 && (
        <button type="button" className="bot-activity-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "收起较早进展" : "查看较早进展"} <ChevronRight size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
