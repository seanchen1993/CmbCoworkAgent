import { useEffect, useMemo, useState } from "react"
import { ArrowUpRight, ChevronRight, Clock3, Paperclip } from "lucide-react"
import type { BotClient, BotSchedule, BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkItem } from "../../../../shared/bots/work"
import { nextWorkFollowup, recentWorkEvents } from "@/lib/bot/recent-activity"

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
  context
}: {
  client: Pick<BotClient, "im" | "board">
  work: BotWorkItem
  goal: string
  context: ActivityContext
}) {
  const [all, setAll] = useState(false)
  const { tasks, schedules, onSource } = context
  const events = useMemo(() => recentWorkEvents(work, tasks, goal), [work, tasks, goal])
  const [wakeups, setWakeups] = useState<BotSchedule[]>([])
  const next = nextWorkFollowup(work, [...schedules, ...wakeups])
  const [files, setFiles] = useState<{ message: string; names: string[] }>()
  const { botId, id, resultPublicationId: result, audienceKey } = work
  useEffect(() => {
    // The ordinary schedules snapshot deliberately excludes board wakeups.
    if (!client.board?.listWakeups || work.state === "completed") return
    let active = true
    void client.board
      .listWakeups(id)
      .then((rows) => {
        if (active) setWakeups(rows)
      })
      .catch(() => {
        if (active) setWakeups([])
      })
    return () => {
      active = false
    }
  }, [client, id, work.state, work.followupEpoch, work.activity?.version])
  useEffect(() => {
    if (!result || !client.im?.shareDetails) return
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
  }, [client, botId, id, audienceKey, result])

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
              {messageId && onSource ? (
                <button
                  type="button"
                  onClick={() => onSource(messageId)}
                  title="回到原消息"
                  aria-label={label + "，回到原消息"}
                >
                  {label} <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              ) : (
                <span>{label}</span>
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
                  <span>{name}</span>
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
