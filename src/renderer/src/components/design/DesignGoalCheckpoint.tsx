import type { DesignGoalCheckpoint as Checkpoint } from "../../../../shared/design-goal"

export function DesignGoalCheckpoint({ checkpoint }: { checkpoint: Checkpoint }) {
  return (
    <article className="rounded-lg border bg-background-secondary p-3 text-xs" data-testid="design-goal-checkpoint">
      <div className="flex items-center justify-between gap-2 font-medium">
        <span>检查点 · {checkpoint.stage}</span>
        <span className="text-muted-foreground">第 {checkpoint.turn} 轮</span>
      </div>
      <div className="mt-2 flex flex-wrap gap-2 text-muted-foreground">
        <span>artifact {checkpoint.artifactRevision}</span>
        <span>tweak {checkpoint.tweakRevision}</span>
        <span>canvas {checkpoint.canvasRevision}</span>
        {checkpoint.layoutCheck && checkpoint.layoutCheck !== "unknown" && <span>布局 {checkpoint.layoutCheck}</span>}
        {checkpoint.previewRef && (
          <span className="max-w-[18rem] truncate rounded border px-1.5 py-0.5" title={checkpoint.previewRef}>
            预览 {checkpoint.previewRef}
          </span>
        )}
      </div>
      {checkpoint.verdict && <p className="mt-2 font-medium">评估：{checkpoint.verdict}</p>}
      {checkpoint.reason && <p className="mt-1 text-muted-foreground">{checkpoint.reason}</p>}
      {checkpoint.diffSummary && <p className="mt-2">{checkpoint.diffSummary}</p>}
      {checkpoint.evidence.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-4 text-muted-foreground">
          {checkpoint.evidence.slice(0, 4).map((item) => <li key={item}>{item}</li>)}
        </ul>
      )}
    </article>
  )
}
