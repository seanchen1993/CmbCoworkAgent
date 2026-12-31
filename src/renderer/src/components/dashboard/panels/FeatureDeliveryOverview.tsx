import { Download, Loader2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { MetricHint } from "./MetricHint"
import {
  FEATURE_DELIVERY_COUNT_RULE,
  FEATURE_DELIVERY_PHASES,
  FEATURE_DELIVERY_SAME_DAY_TEST_NOTE,
  FEATURE_DELIVERY_STATES,
  type FeatureDeliveryPhase,
  type FeatureDeliveryState,
  type FeatureDeliverySummary
} from "../../../../../shared/feature-delivery"

const PHASE_HINTS = {
  pendingDays: {
    range: "实施组收到特性 → 项目立项",
    completed: "仅统计已完成立项的特性，按「实施组收到特性 → 项目立项」计算工作日。",
    all: "除已完成该阶段外，额外纳入当前「待立项」特性，按「实施组收到特性 → 本次统计时间」计算。"
  },
  developmentDays: {
    range: "项目立项 → 首次发起测试",
    completed: "仅统计已发起测试的特性，按「项目立项 → 首次发起测试」计算工作日。",
    all: "除已完成该阶段外，额外纳入当前「开发中」特性，按「项目立项 → 本次统计时间」计算。"
  },
  testingDays: {
    range: "首次发起测试 → 同一测试结束",
    completed: "仅统计测试已结束的特性，按「首次发起测试 → 同一测试结束」计算工作日。",
    all: "除已完成该阶段外，额外纳入当前「测试中」特性，按「首次发起测试 → 本次统计时间」计算。"
  },
  releaseDays: {
    range: "测试结束 → 首次上线",
    completed: "仅统计已交付的特性，按「测试结束 → 首次上线」计算工作日。",
    all: "除已完成该阶段外，额外纳入当前「待上线」特性，按「测试结束 → 本次统计时间」计算。"
  }
} satisfies Record<FeatureDeliveryPhase, { range: string; completed: string; all: string }>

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
          <p>耗时按工作日计算，仅统计有效记录（缺日期、时间倒序等异常记录不计入）。</p>
          <dl className="space-y-1.5">
            <div>
              <dt className="font-semibold text-foreground">仅统计已完成该阶段特性</dt>
              <dd>仅纳入已离开该阶段的特性，按该阶段实际起止时间计算耗时。</dd>
            </div>
            <div>
              <dt className="font-semibold text-foreground">全部特性</dt>
              <dd>
                除已完成该阶段的特性外，还纳入当前仍在该阶段（进行中）的特性，进行中样本按阶段起点算到本次统计时间。
              </dd>
            </div>
          </dl>
          {asOf ? (
            <p>页面统计截至 {asOf}（北京时间）。Excel 采用「全部特性」口径，按导出时间计算。</p>
          ) : null}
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
  onSelectState: (state?: FeatureDeliveryState) => void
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
          <div
            className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5"
            role="group"
            aria-label="按进展筛选"
          >
            {FEATURE_DELIVERY_STATES.map((state) => {
              const selected = detailState === state
              return (
                <button
                  key={state}
                  type="button"
                  aria-label={`筛选${state}特性，共 ${summary.counts[state]} 条`}
                  aria-pressed={selected}
                  title={selected ? "点击取消筛选" : `点击筛选${state}特性`}
                  className={cn(
                    "group flex cursor-pointer flex-col rounded-md border border-border bg-muted/30 px-3 py-2.5 text-left transition-colors hover:border-primary/40 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected && "border-primary/50 bg-primary/5 hover:bg-primary/10"
                  )}
                  onClick={() => onSelectState(selected ? undefined : state)}
                >
                  <span className="flex w-full items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">{state}</span>
                    {selected ? (
                      <X
                        className="size-3.5 shrink-0 text-primary/70 transition-colors group-hover:text-primary"
                        aria-hidden="true"
                      />
                    ) : null}
                  </span>
                  <span
                    className={cn(
                      "mt-1 text-xl font-semibold tabular-nums text-foreground transition-colors group-hover:text-primary",
                      selected && "text-primary"
                    )}
                  >
                    {summary.counts[state].toLocaleString()}
                  </span>
                </button>
              )
            })}
          </div>
          <section className="mt-4 border-t border-border pt-3">
            <div className="flex flex-wrap items-baseline gap-x-1 gap-y-1">
              <h3 className="text-xs font-semibold text-foreground">耗时统计：</h3>
              <span className="text-xs text-muted-foreground">
                <span className="font-medium text-foreground">仅统计已完成该阶段特性</span>
                <span className="mx-1 text-muted-foreground/60">/</span>
                <span>全部特性</span>
              </span>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-3 xl:grid-cols-4">
              {phases.map((phase) => {
                const completed = summary.completedDurations[phase]
                const all = summary.durations[phase]
                const hasSamples = all.sampleCount > 0
                return (
                  <div
                    key={phase}
                    className="flex min-w-0 flex-col rounded-md border border-border p-3"
                  >
                    <div className="flex items-center gap-1.5">
                      <h4 className="text-xs font-medium text-foreground">
                        {FEATURE_DELIVERY_PHASES[phase]}
                      </h4>
                      <MetricHint label={FEATURE_DELIVERY_PHASES[phase]}>
                        <div className="space-y-2">
                          <p className="font-medium text-foreground">{PHASE_HINTS[phase].range}</p>
                          <dl className="space-y-1.5 border-t border-border pt-2">
                            <div>
                              <dt className="font-semibold text-foreground">
                                仅统计已完成该阶段特性
                              </dt>
                              <dd className="text-muted-foreground">
                                {PHASE_HINTS[phase].completed}
                              </dd>
                            </div>
                            <div>
                              <dt className="font-semibold text-foreground">全部特性</dt>
                              <dd className="text-muted-foreground">{PHASE_HINTS[phase].all}</dd>
                            </div>
                          </dl>
                          <p className="border-t border-border pt-2 text-muted-foreground">
                            耗时按工作日计算，仅统计有效记录。
                            {phase === "testingDays" && FEATURE_DELIVERY_SAME_DAY_TEST_NOTE}
                          </p>
                        </div>
                      </MetricHint>
                    </div>
                    <div className="mt-auto pt-2.5">
                      <dl className="grid grid-cols-2 gap-2 border-t border-border pt-2">
                        <div>
                          <dt className="text-xs text-muted-foreground">平均</dt>
                          <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-1 tabular-nums">
                            <span className="text-base font-semibold text-foreground">
                              {formatDays(completed.mean)}
                            </span>
                            {hasSamples ? (
                              <span className="text-xs font-normal text-muted-foreground">
                                <span className="text-muted-foreground/60">/</span>{" "}
                                {formatDays(all.mean)}
                              </span>
                            ) : null}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">P90</dt>
                          <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-1 tabular-nums">
                            <span className="text-base font-semibold text-foreground">
                              {formatDays(completed.p90)}
                            </span>
                            {hasSamples ? (
                              <span className="text-xs font-normal text-muted-foreground">
                                <span className="text-muted-foreground/60">/</span>{" "}
                                {formatDays(all.p90)}
                              </span>
                            ) : null}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  </div>
                )
              })}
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
