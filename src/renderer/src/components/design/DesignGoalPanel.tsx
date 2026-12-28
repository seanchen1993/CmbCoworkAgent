import { useMemo } from "react"
import type { DesignGoalProjection } from "../../../../shared/design-goal"
import { groupDesignGoalCheckpoints } from "../../lib/design-goal-transcript"
import { DesignGoalCheckpoint } from "./DesignGoalCheckpoint"

export function DesignGoalPanel({
  projection,
  canvasOnly = false,
  busy = false,
  onControl,
  onRevealChat
}: {
  projection: DesignGoalProjection | null
  canvasOnly?: boolean
  busy?: boolean
  onControl: (command: "pause" | "resume" | "clear") => void
  onRevealChat?: () => void
}) {
  const state = projection?.state
  const checkpoints = useMemo(() => groupDesignGoalCheckpoints(projection), [projection])
  if (!state) return null
  if (canvasOnly) {
    const handleClick = () => {
      if (state.status === "complete") {
        onRevealChat?.()
        return
      }
      onControl(state.status === "active" ? "pause" : "resume")
    }
    return (
      <button type="button" className="design-chrome-control" onClick={handleClick} disabled={busy} data-testid="design-goal-chip">
        Goal · {state.status === "active" ? "进行中" : state.status === "paused" ? "已暂停" : "已完成"}
      </button>
    )
  }
  return (
    <section className="mx-4 mt-3 rounded-xl border bg-background-secondary p-3 text-xs" data-testid="design-goal-panel">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 font-semibold">
            <span>Design Goal</span>
            <span className="rounded-full border px-2 py-0.5 text-[11px]">{state.status}</span>
          </div>
          <p className="mt-1 line-clamp-2 text-muted-foreground">{state.objective}</p>
        </div>
        <div className="flex shrink-0 gap-1">
          {state.status === "active" && <button className="design-chrome-control" disabled={busy} onClick={() => onControl("pause")}>暂停</button>}
          {state.status === "paused" && <button className="design-chrome-control" disabled={busy} onClick={() => onControl("resume")}>恢复</button>}
          <button className="design-chrome-control" disabled={busy} onClick={() => onControl("clear")}>清除</button>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-2 text-muted-foreground">
        <span>阶段 {state.currentStage ?? "brief"}</span>
        <span>轮次 {state.turnsUsed}/{state.maxTurns}</span>
        {state.lastReason && <span className="max-w-[60%] truncate">{state.lastReason}</span>}
      </div>
      {state.completionCondition && state.completionCondition !== state.objective && (
        <p className="mt-2"><span className="font-medium">完成条件：</span>{state.completionCondition}</p>
      )}
      {state.ledger.progress.length > 0 && (
        <div className="mt-2"><div className="font-medium">进展</div><ul className="list-disc pl-4 text-muted-foreground">
          {state.ledger.progress.slice(0, 4).map((item) => <li key={item}>{item}</li>)}
        </ul></div>
      )}
      {state.ledger.evidence.length > 0 && (
        <div className="mt-2"><div className="font-medium">证据</div><ul className="list-disc pl-4 text-muted-foreground">
          {state.ledger.evidence.slice(0, 4).map((item) => <li key={item}>{item}</li>)}
        </ul></div>
      )}
      {state.ledger.blockers.length > 0 && (
        <div className="mt-2 text-status-warning"><div className="font-medium">阻塞</div><ul className="list-disc pl-4">
          {state.ledger.blockers.slice(0, 4).map((item) => <li key={item}>{item}</li>)}
        </ul></div>
      )}
      {state.pausedReason && <p className="mt-2 text-status-warning">暂停原因：{state.pausedReason}</p>}
      {state.status === "complete" && (
        <div className="mt-2 rounded-lg border border-status-success/40 bg-status-success/5 p-2" data-testid="design-goal-completion-summary">
          <p className="font-medium text-status-success">目标已完成，已保留最终检查点。</p>
          <p className="mt-1">目标：{state.objective}</p>
          {state.completionCondition && <p className="mt-1">完成条件：{state.completionCondition}</p>}
          <p className="mt-1 text-muted-foreground">
            最终版本 artifact {state.baseline.artifactRevision} · tweak {state.baseline.tweakRevision} · canvas {state.baseline.canvasRevision}
          </p>
          {state.ledger.evidence.length > 0 && <p className="mt-1 text-muted-foreground">执行检查：{state.ledger.evidence.slice(0, 3).join("；")}</p>}
        </div>
      )}
      {checkpoints.length > 0 && <div className="mt-3 space-y-2">{checkpoints.slice(-2).map((checkpoint) => <DesignGoalCheckpoint key={checkpoint.id} checkpoint={checkpoint} />)}</div>}
    </section>
  )
}
