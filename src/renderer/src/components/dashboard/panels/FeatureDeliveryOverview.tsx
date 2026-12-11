import { Download, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { MetricHint } from "./MetricHint"
import {
  FEATURE_DELIVERY_COUNT_RULE,
  FEATURE_DELIVERY_PHASES,
  FEATURE_DELIVERY_STATES,
  type FeatureDeliveryPhase,
  type FeatureDeliveryState,
  type FeatureDeliverySummary
} from "../../../../../shared/feature-delivery"

const PHASE_RANGES = {
  pendingDays: "特性审批通过 → 项目立项",
  developmentDays: "项目立项 → 首次发起测试",
  testingDays: "首次发起测试 → 同一测试结束",
  releaseDays: "测试结束 → 首次上线"
} satisfies Record<FeatureDeliveryPhase, string>

const STATE_RULES = {
  待立项: "未关联项目，或未查到关联项目。",
  开发中: "已立项，还未发起测试。",
  测试中: "已发起测试，还未记录测试结束时间。",
  待上线: "已记录测试结束时间，还未首次上线。",
  已交付: "有首次上线日期时，优先归入已交付。"
} satisfies Record<FeatureDeliveryState, string>

const phases = Object.keys(FEATURE_DELIVERY_PHASES) as FeatureDeliveryPhase[]

function formatDays(value: number | null): string {
  return value === null ? "—" : value.toFixed(2)
}

function FeatureDeliveryRules({ asOf }: { asOf?: string }) {
  return (
    <MetricHint label="交付概况">
      <div className="space-y-3">
        <p className="text-muted-foreground">{FEATURE_DELIVERY_COUNT_RULE}</p>
        <dl className="space-y-1.5">
          {FEATURE_DELIVERY_STATES.map((state) => (
            <div key={state} className="grid grid-cols-[4rem_1fr] gap-2">
              <dt className="font-semibold">{state}</dt>
              <dd className="text-muted-foreground">{STATE_RULES[state]}</dd>
            </div>
          ))}
        </dl>
        <div className="space-y-2 border-t border-border pt-3 text-muted-foreground">
          <p>有首次 ST 发起时间时，使用 ST 的发起和结束时间。否则使用 UAT 的发起和结束时间。</p>
          <p>耗时按工作日计算。进行中的阶段算到本次统计时间，各阶段只汇总有效耗时。</p>
          {asOf ? <p>页面统计截至 {asOf}（北京时间），Excel 按导出时的统计时间计算。</p> : null}
          <p>P90 表示约 90% 的有效记录耗时不超过这个值。</p>
        </div>
      </div>
    </MetricHint>
  )
}

export function FeatureDeliveryOverview({
  summary,
  asOf,
  detailState,
  onSelectState,
  error,
  onRetry,
  exporting,
  onExport
}: {
  summary?: FeatureDeliverySummary
  asOf?: string
  detailState?: FeatureDeliveryState
  onSelectState: (state: FeatureDeliveryState) => void
  error?: string
  onRetry: () => void
  exporting: boolean
  onExport: () => void
}) {
  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2 className="text-sm font-semibold text-foreground">交付概况</h2>
          <FeatureDeliveryRules asOf={asOf} />
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs"
          disabled={exporting || !summary}
          onClick={onExport}
        >
          {exporting ? (
            <Loader2 className="mr-1.5 size-3.5 animate-spin" />
          ) : (
            <Download className="mr-1.5 size-3.5" />
          )}
          导出特性交付明细
        </Button>
      </div>
      {summary ? (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {FEATURE_DELIVERY_STATES.map((state) => (
              <div
                className={cn(
                  "rounded-md border border-border bg-muted/30 px-3 py-2.5",
                  detailState === state && "border-primary/40 bg-primary/5"
                )}
                key={state}
              >
                <dt className="text-xs text-muted-foreground">{state}</dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums">
                  <button
                    type="button"
                    aria-label={`筛选${state}特性，共 ${summary.counts[state]} 条`}
                    aria-pressed={detailState === state}
                    className={cn(
                      "cursor-pointer rounded-sm underline decoration-current decoration-1 underline-offset-4 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring",
                      detailState === state && "text-primary"
                    )}
                    onClick={() => onSelectState(state)}
                  >
                    {summary.counts[state].toLocaleString()}
                  </button>
                </dd>
              </div>
            ))}
          </dl>
          <section className="mt-4 border-t border-border pt-3">
            <h3 className="text-xs font-semibold text-foreground">各阶段耗时（工作日）</h3>
            <div className="mt-2 grid grid-cols-2 gap-3 xl:grid-cols-4">
              {phases.map((phase) => (
                <div
                  key={phase}
                  className="flex min-w-0 flex-col rounded-md border border-border p-3"
                >
                  <div className="flex items-center gap-1.5">
                    <h4 className="text-xs font-medium text-foreground">
                      {FEATURE_DELIVERY_PHASES[phase]}
                    </h4>
                    <MetricHint label={FEATURE_DELIVERY_PHASES[phase]}>
                      {PHASE_RANGES[phase]}
                    </MetricHint>
                  </div>
                  <div className="mt-auto pt-2.5">
                    <dl className="grid grid-cols-2 gap-2 border-t border-border pt-2">
                      <div>
                        <dt className="text-xs text-muted-foreground">平均耗时</dt>
                        <dd className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                          {formatDays(summary.durations[phase].mean)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-xs text-muted-foreground">P90</dt>
                        <dd className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                          {formatDays(summary.durations[phase].p90)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </>
      ) : error ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-2 text-sm text-destructive"
          role="alert"
        >
          {error}
          <Button size="sm" variant="ghost" onClick={onRetry}>
            重试
          </Button>
        </div>
      ) : (
        <div
          className="flex min-h-24 items-center justify-center text-sm text-muted-foreground"
          role="status"
        >
          <Loader2 className="mr-2 size-4 animate-spin" /> 加载特性交付数据
        </div>
      )}
    </section>
  )
}
