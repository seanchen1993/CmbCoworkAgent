import { ArrowUpRight } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import { botProjectBrowserScope, botWorkBrowserScope, type BotWorkSummary, type BotWorkInteraction } from "../../../../shared/bots/work"
import { BotBrowserHelpCard } from "./BotBrowserHelpCard"
import { botWorkStatus } from "@/lib/bot-work-status"

/** Direct requests take priority. A failed execution may still be handled privately by the parent. */
export function BotWorkAttention({
  client,
  works,
  interactions = [],
  onWork
}: {
  client: BotClient
  works: BotWorkSummary[]
  interactions?: readonly BotWorkInteraction[]
  onWork(id: string): void
}) {
  const covered = new Set(interactions.map(item => `${item.workId}:${item.kind}`))
  const waiting = works.filter(
    (work) =>
      work.state !== "completed" &&
      (work.execution?.waitingFor.some(wait => {
        if (wait.kind === "user_input") return !covered.has(`${work.id}:question`)
        if (wait.kind === "approval") return !covered.has(`${work.id}:approval`)
        if (wait.kind === "interaction") return !covered.has(`${work.id}:question`) && !covered.has(`${work.id}:approval`)
        return true
      }) ||
        (work.execution?.phase === "failed" && work.resultReviewState !== "waiting" && work.resultReviewState !== "checking") ||
        work.execution?.phase === "interrupted" || work.execution?.phase === "outcome_unknown")
  )
  if (!waiting.length) return null
  const first =
    waiting.find((work) => work.execution?.waitingFor.some((item) => item.kind === "browser")) ??
    waiting[0]
  const browser = first.execution?.waitingFor.find((item) => item.kind === "browser")
  return (
    <div className="bot-task-attention" aria-live="polite">
      <button onClick={() => onWork(first.id)} className="bot-task-attention-title">
        <span>{first.title}</span>
        <small>{botWorkStatus(first)}</small>
        <ArrowUpRight size={13} />
      </button>
      {browser?.kind === "browser" && (
        <BotBrowserHelpCard
          key={first.id + browser.instruction}
          client={client}
          scopeId={first.spaceId ? botProjectBrowserScope(first.parentThreadId, first.botId, first.id)
            : botWorkBrowserScope(first.id, first.botId)}
          instruction={browser.instruction}
        />
      )}
      {waiting
        .filter((work) => work.id !== first.id)
        .map((work) => (
          <button
            key={work.id}
            className="bot-task-attention-title"
            onClick={() => onWork(work.id)}
          >
            <span>{work.title}</span>
            <small>{botWorkStatus(work)}</small>
            <ArrowUpRight size={13} />
          </button>
        ))}
    </div>
  )
}
