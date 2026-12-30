import type { ReactNode } from "react"
import { ArrowUpRight, ChevronRight } from "lucide-react"
import { MarkdownPreview } from "@/components/ui/MarkdownPreview/MarkdownPreview"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import type { BotClient } from "../../../../shared/bots/contracts"
import type {
  BoardBotProfile,
  BotBoardEvent,
  BotBoardTimeline,
  BotBoardWorkItem,
  BotWorkFeatureSnapshot
} from "../../../../shared/bots/work"
import { BotAvatar } from "../bots/BotAvatar"
import { BOARD_LABELS, formatBoardTime } from "./board-format"
import { FeatureStatusLine } from "./TaskFeatureSection"
import { ProgressEvent, TaskDeliveryFiles } from "./TaskProgressComments"

function ContextRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group/context border-t border-border">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-3 text-sm text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 group-open/context:rotate-90" aria-hidden="true" />
        {label}
      </summary>
      <div className="space-y-4 pb-5 pt-1 text-sm">{children}</div>
    </details>
  )
}

// A reply to a review question may contain another file without replacing the submission.
function reviewContent(work: BotBoardWorkItem, timeline?: BotBoardTimeline) {
  const items = timeline?.items ?? []
  const comments = items.filter((item) => item.kind === "comment")
  const review = work.boardStatus === "in_review"
  const result = work.resultConclusion?.detail || work.resultConclusion?.summary
  const submission = result || work.reviewInfo?.summary
  const transition = items.findLast(
    (item) => item.kind === "status" && item.toStatus === work.boardStatus
  )
  // Re-submission during review updates sinceAt without adding another status event.
  const since = work.reviewInfo?.sinceAt ?? transition?.createdAt
  const question =
    review && since != null
      ? comments.find(
          (item) =>
            item.actor === "user" && item.createdAt >= since && item.id > (transition?.id ?? 0)
        )
      : undefined
  const submitted = comments.filter(
    (item) => item.actor === "bot" && (!question || item.id < question.id)
  )
  const delivery =
    submitted.findLast((item) => item.body === submission) ??
    (!result && review && transition ? submitted.at(-1) : undefined)
  const body =
    work.boardStatus === "cancelled"
      ? transition?.body
      : result || delivery?.body || submission || (!review && work.latestComment?.summary)
  const replies: BotBoardEvent[] = []
  const earlier: BotBoardEvent[] = []
  for (const comment of comments) {
    if (comment === delivery) continue
    if (
      (question && comment.id >= question.id) ||
      (!transition && review && since != null && comment.createdAt > since)
    )
      replies.push(comment)
    else earlier.push(comment)
  }
  // Only use unassigned files when the full discussion has been loaded.
  const attachments =
    delivery?.attachments ??
    (timeline && !timeline.beforeId
      ? work.attachments?.filter(
          ({ source }) =>
            !comments.some((comment) =>
              comment.attachments?.some(
                (file) =>
                  file.source.callId === source.callId &&
                  file.source.assistantMessageId === source.assistantMessageId
              )
            )
        )
      : undefined)
  return { body, attachments, replies, earlier }
}

export function InboxTaskPreview({
  client,
  work,
  bot,
  projectName,
  feature,
  timeline,
  historyError,
  onRetry,
  onMore,
  loadingMore,
  onOpenDetails,
  decisions,
  footer
}: {
  client: BotClient
  work: BotBoardWorkItem
  bot?: BoardBotProfile
  projectName?: string
  feature: BotWorkFeatureSnapshot | null
  timeline?: BotBoardTimeline
  historyError?: string
  onRetry(): void
  onMore?: () => void
  loadingMore: boolean
  onOpenDetails(): void
  decisions: ReactNode
  footer: ReactNode
}) {
  const { body, attachments, replies, earlier } = reviewContent(work, timeline)
  const stamp = formatBoardTime(
    work.blockedInfo?.sinceAt ?? work.reviewInfo?.sinceAt ?? work.updatedAt
  )
  const status = work.boardStatus
  const blocked = status === "blocked" && work.blockedInfo
  const heading =
    status === "in_review" ? "待确认成果" : blocked ? "阻塞原因" : BOARD_LABELS[status]
  const renderComment = (event: BotBoardEvent) => (
    <ProgressEvent key={event.id} event={event} client={client} botId={work.botId} bot={bot} />
  )
  return (
    <article className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-[clamp(1rem,4%,2.5rem)] pb-6 pt-6">
          <header className="mb-6 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <h2 className="min-w-0 break-words text-xl font-semibold leading-snug">
                {work.title}
              </h2>
              <button
                type="button"
                onClick={onOpenDetails}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                任务详情 <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {bot && <BotAvatar color={bot.color} shape={bot.shape} size={20} animated={false} />}
              <span className="max-w-full truncate font-medium text-foreground">
                {bot?.name || "Bot"}
              </span>
              {projectName && (
                <>
                  <span>·</span>
                  <span className="max-w-full truncate">{projectName}</span>
                </>
              )}
              <span>·</span>
              <span>{work.taskKey}</span>
              <span>·</span>
              <time title={stamp}>{stamp.slice(5, 16)}</time>
            </div>
            {feature && <FeatureStatusLine snapshot={feature} boardStatus={status} />}
          </header>
          <div className="space-y-4 border-t border-border py-6">
            {decisions || (
              <>
                <h3 className="text-sm font-semibold">{heading}</h3>
                {blocked ? (
                  <div className="space-y-2 whitespace-pre-wrap break-words text-sm">
                    <p>{blocked.reason}</p>
                    {blocked.actionHint && (
                      <p className="text-muted-foreground">{blocked.actionHint}</p>
                    )}
                  </div>
                ) : (
                  !feature && (
                    <>
                      {work.resultConclusion?.unavailableDependency && (
                        <p className="text-xs text-status-warning">成果所需的服务当前不可用。</p>
                      )}
                      {body && (
                        <MarkdownPreview
                          content={splitBotInlineReasoning(body).body}
                          botDelivery
                          showHeader={false}
                          showModeToggle={false}
                          className="min-w-0 [overflow-wrap:anywhere] [&_.markdown-preview]:p-0 [&_.streaming-markdown>:first-child]:mt-0 [&_.streaming-markdown>:last-child]:mb-0"
                        />
                      )}
                      {status !== "cancelled" && !!attachments?.length && (
                        <TaskDeliveryFiles
                          client={client}
                          botId={work.botId}
                          attachments={attachments}
                        />
                      )}
                      {!body && !attachments?.length && status === "in_review" && !historyError && (
                        <p className="text-sm text-muted-foreground">
                          {timeline ? "暂无成果正文，可查看任务详情。" : "正在读取成果…"}
                        </p>
                      )}
                    </>
                  )
                )}
              </>
            )}
            {historyError && (
              <p role="alert" className="text-sm text-destructive">
                {historyError}{" "}
                <button type="button" className="underline" onClick={onRetry}>
                  重试
                </button>
              </p>
            )}
          </div>
          {!!replies.length && (
            <div className="space-y-4 border-t border-border py-5">
              {replies.map(renderComment)}
            </div>
          )}
          {!feature && work.goal && (
            <ContextRow label="任务要求">
              <p className="whitespace-pre-wrap break-words">{work.goal}</p>
            </ContextRow>
          )}
          {(earlier.length > 0 || onMore) && (
            <ContextRow label={onMore ? "相关讨论" : `相关讨论（${earlier.length}）`}>
              {onMore && (
                <button
                  type="button"
                  disabled={loadingMore}
                  className="text-xs text-muted-foreground hover:text-foreground"
                  onClick={onMore}
                >
                  {loadingMore ? "正在加载…" : "查看更早的讨论"}
                </button>
              )}
              {earlier.map(renderComment)}
            </ContextRow>
          )}
        </div>
      </div>
      {footer && (
        <div className="shrink-0 border-t border-border">
          <div className="mx-auto max-w-3xl space-y-2 px-[clamp(1rem,4%,2.5rem)] py-4">
            {footer}
          </div>
        </div>
      )}
    </article>
  )
}
