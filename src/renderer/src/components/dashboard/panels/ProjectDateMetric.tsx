import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { formatProjectWorkingDays } from "../../../../../shared/project-metric-calendar"

export function ProjectDateMetric({
  value,
  label,
  dates,
  issue
}: {
  value: number | null
  label: string
  dates: Array<{ label: string; value: string | null }>
  issue?: string
}): React.JSX.Element {
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={`查看${label}时间明细`}
            className="cursor-help border-b border-dashed border-muted-foreground/40 tabular-nums hover:border-foreground/60 hover:text-foreground"
          >
            {formatProjectWorkingDays(value)}
          </button>
        </TooltipTrigger>
        <TooltipContent className="min-w-64 text-xs">
          <div className="mb-1.5 font-medium text-foreground">{label}</div>
          <dl className="space-y-1">
            {dates.map(({ label: dateLabel, value: date }) => (
              <div key={dateLabel} className="flex items-center justify-between gap-5">
                <dt className="text-muted-foreground">{dateLabel}</dt>
                <dd className="font-mono tabular-nums">
                  {date ? date.replace("T", " ").replace(/\.\d+$/, "") : "—"}
                </dd>
              </div>
            ))}
          </dl>
          {issue ? <p className="mt-2 text-muted-foreground">{issue}</p> : null}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
