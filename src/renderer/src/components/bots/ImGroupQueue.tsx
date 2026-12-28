import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { ChevronDown, Clock3 } from "lucide-react"
import type { BotTask } from "../../../../shared/bots/contracts"
import type { BotImConversation } from "../../../../shared/bots/im-channel"
import { useThreadContext, useThreadStateSelector } from "@/lib/thread-context"
import { useImSpeaker, type SpeakerScope } from "./use-im-speakers"

const PAGE_SIZE = 20

/** The gateway inbox already shows its own queued rows. Only bridge the native
 * transcript's gap between admission and the first user message for a turn. */
export function useImGroupQueue(group: BotImConversation, active: BotTask[], threadId?: string) {
  // Host snapshots are ordered by creation time, then by task ID.
  const incoming = threadId && group.state === "active" && group.bindingVersion
    ? active.filter(task => {
        const source = task.mockSource
        return task.state === "queued" && !task.injectedInto && task.threadId === threadId &&
          task.origin.kind === "mock" && source?.transport === "im" && !!source.eventId &&
          (source.personal
            ? task.origin.appGroupBindingId === group.id && task.origin.appGroupGrantVersion === group.bindingVersion
            : source.bindingId === group.id && source.grantVersion === group.bindingVersion)
      })
    : []
  // A native message can arrive before its running snapshot. Like BotConversationTools,
  // only reindex the loaded window on structural changes, never on each streamed token.
  const context = useThreadContext()
  const selected = incoming.length ? threadId : undefined
  const windowKey = useThreadStateSelector(selected ?? null, ({ messages }) =>
    `${messages.length}:${messages[0]?.id}:${messages.at(-1)?.id}`
  )
  const displayed = useMemo(() => {
    const ids = new Set<string>()
    if (selected) {
      for (const message of context.getThreadState(selected).messages)
        if (message.role === "user") ids.add(message.id)
    }
    return ids
  }, [context, selected, windowKey])
  const tasks = incoming.filter(task => !displayed.has(task.requestId))
  const [limit, setLimit] = useState(1)
  useEffect(() => {
    if (!tasks.length) setLimit(1)
  }, [tasks.length])

  // Rendering the last row below the scroll fold is not a read. Bind each observation
  // to its own snapshot, so a newly appended row cannot inherit a previous read.
  const lastRow = useRef<HTMLSpanElement>(null)
  const tail = tasks.length <= limit && group.activity.unread ? tasks.at(-1)?.requestId : undefined
  const receipt = useMemo(() => tail && { tail, version: group.activity.version },
    [tail, group.id, group.bindingVersion, group.activity.version, limit, tasks.length])
  const [visible, setVisible] = useState<typeof receipt>()
  useLayoutEffect(() => {
    const row = lastRow.current
    if (!row || !receipt) return
    let disposed = false
    const observer = new IntersectionObserver(entries => {
      const latest = entries.at(-1)
      if (!disposed) setVisible(latest && latest.intersectionRatio >= 0.99 ? receipt : undefined)
    }, { threshold: 0.99 })
    observer.observe(row)
    return () => { disposed = true; observer.disconnect() }
  }, [receipt])
  const presented = !tasks.length || (!!receipt && visible === receipt)
  return { tasks, presented, lastRow, limit, setLimit }
}

function QueuePreview({ task, speakers, rowRef }: {
  task: BotTask
  speakers: SpeakerScope
  rowRef?: RefObject<HTMLSpanElement | null>
}) {
  const speaker = useImSpeaker(speakers, task.requestId)
  const author = task.mockSource?.personal ? "我 · 招乎私聊" : speaker?.name ?? "群成员"
  const roles = speaker?.messageRoles ?? speaker?.businessRoles
  // Keep just the first paragraph of a snapshot. Replies may have appended quote metadata.
  const text = task.message.trim().split(/\n\s*\n/, 1)[0].replace(/\s+/g, " ") || "群消息"
  const at = new Date(task.createdAt)
  return <span ref={rowRef} className="bot-im-queue-preview">
    <span className="truncate" title={[author, ...(roles ?? [])].join(" · ")}>{author}</span>
    {roles?.length ? <span className="bot-im-speaker-role">{roles[0]}</span> : null}
    <span className="truncate" title={text}>{text}</span>
    <time dateTime={at.toISOString()}>{at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
  </span>
}

export function ImGroupQueue({ queue, speakers }: {
  queue: ReturnType<typeof useImGroupQueue>
  speakers: SpeakerScope
}) {
  const { tasks, lastRow, limit, setLimit } = queue
  const expanded = limit > 1
  return <section className="bot-queue bot-im-queue" aria-label="排队中的群消息">
    <div className="bot-im-queue-heading">
      <span role="status"><Clock3 size={14} />{tasks.length} 条群消息排队中</span>
      {!expanded && <QueuePreview speakers={speakers} task={tasks[0]} rowRef={lastRow} />}
      {(tasks.length > 1 || expanded) && (
        <button type="button" aria-expanded={expanded} onClick={() => setLimit(expanded ? 1 : PAGE_SIZE)}>
          {expanded ? "收起" : "展开"}<ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
        </button>
      )}
    </div>
    {expanded && <div className="bot-im-queue-list" tabIndex={0}>
      {tasks.slice(0, limit).map((task, index) => <QueuePreview
        key={task.id} speakers={speakers} task={task} rowRef={index === tasks.length - 1 ? lastRow : undefined}
      />)}
      {tasks.length > limit && <button type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>显示更多</button>}
    </div>}
  </section>
}
