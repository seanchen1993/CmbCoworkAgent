import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Info,
  Loader2,
  Search
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectValue } from "@/components/ui/select"
import {
  EfficiencySelectContent as SelectContent,
  EfficiencySelectItem as SelectItem,
  EfficiencySelectTrigger as SelectTrigger
} from "../EfficiencyFilterSelect"
import {
  EFFICIENCY_FILTER_CONTROL,
  EFFICIENCY_FILTER_MENU,
  EFFICIENCY_FILTER_OPTION,
  EFFICIENCY_FILTER_TRIGGER
} from "../efficiency-filter-styles"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { ProjectMetricOverview } from "./ProjectMetricOverview"
import {
  isFutureProjectRange,
  PROJECT_CALENDAR_NOTE
} from "../../../../../shared/project-metric-calendar"
import {
  PROJECT_METRIC_BY_KEY,
  PROJECT_METRIC_INDICATORS
} from "../../../../../shared/project-metric-indicators"
import { ProjectMetricTrend } from "./ProjectMetricTrend"
import { projectMetricExportSheet } from "./project-metric-export"
import {
  PROJECT_METRIC_TOOLTIP_CLASS,
  ProjectMetricIssueBreakdown,
  ProjectMetricProjectIssueBreakdown
} from "./ProjectMetricIssueBreakdown"
import {
  PROJECT_METRIC_PERCENTILES,
  PROJECT_METRIC_DEVELOPMENT_LABELS,
  projectMetricDevelopmentLabels,
  type ProjectMetricDevelopmentFilter,
  type ProjectMetricFilters,
  type ProjectMetricListOptions,
  type ProjectMetricPercentile,
  type ProjectMetricProjectsData,
  type ProjectMetricProjectItem,
  type ProjectMetricSummaryData,
  type ProjectMetricSummaryGroup,
  type ProjectMetricTrendFilters,
  type ProjectMetricValueKey
} from "../../../../../shared/project-metrics"

const PHASE_OPTIONS = [
  "ST中",
  "ST完成",
  "UAT业务审核",
  "UAT完成",
  "上线中",
  "上线完成",
  "开发中",
  "结项中",
  "结项完成",
  "计划中"
]

const ALL_VALUE = "__all__"

function nullableNumber(value: string): number | null {
  if (!value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function formatMetric(value: number | null, digits = 2): string {
  return value === null || !Number.isFinite(value) ? "—" : value.toFixed(digits)
}

function formatCount(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "—" : Math.round(value).toLocaleString("zh-CN")
}

function formatCompact(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—"
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(Math.round(value))
}

function formatDays(value: number | null): string {
  const metric = formatMetric(value)
  return metric === "—" ? metric : `${metric} 工作日`
}

function formatSourceDateTime(value: string | null): string {
  return value ? value.replace("T", " ").replace(/\.\d+$/, "") : "—"
}

function MetricHint({
  label,
  children
}: {
  label: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={`查看${label}口径`}
          >
            <Info className="size-3.5" />
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-[360px] text-xs leading-relaxed">
          {children}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function summaryGroup(
  data: ProjectMetricSummaryData | null,
  mode: "devclaw" | "non_devclaw"
): ProjectMetricSummaryGroup | null {
  return data?.groups.find((group) => group.developmentMode === mode) ?? null
}

function SummaryValue({
  value,
  sample,
  formatter = formatMetric,
  tone
}: {
  value: number | null
  sample?: React.ReactNode
  formatter?: (value: number | null) => string
  tone: "devclaw" | "non_devclaw"
}): React.JSX.Element {
  return (
    <div>
      <div
        className={cn(
          "text-base font-semibold tabular-nums",
          tone === "devclaw"
            ? "text-sky-700 dark:text-sky-300"
            : "text-amber-800 dark:text-amber-300"
        )}
      >
        {formatter(value)}
      </div>
      {sample}
    </div>
  )
}

function SummaryTokenPerLineValue({
  input,
  output,
  sample,
  tone
}: {
  input: number | null
  output: number | null
  sample?: React.ReactNode
  tone: "devclaw" | "non_devclaw"
}): React.JSX.Element {
  if (input === null && output === null) {
    return <SummaryValue value={null} sample={sample} tone={tone} />
  }
  return (
    <div>
      <div
        className={cn(
          "space-y-0.5 text-sm font-semibold tabular-nums",
          tone === "devclaw"
            ? "text-sky-700 dark:text-sky-300"
            : "text-amber-800 dark:text-amber-300"
        )}
      >
        <div>输入 Token/行 {formatCompact(input)}</div>
        <div>输出 Token/行 {formatCompact(output)}</div>
      </div>
      {sample}
    </div>
  )
}

interface SummaryMetricRow {
  label: string
  hint: React.ReactNode
  key: ProjectMetricValueKey
  pairWith?: ProjectMetricValueKey
  sample: keyof ProjectMetricSummaryGroup["samples"]
  formatter?: (value: number | null) => string
}
interface ProjectMetricSampleSelection {
  key: NonNullable<ProjectMetricListOptions["metricSample"]>
  percentileMetric?: ProjectMetricValueKey
  label: string
  developmentMode: "devclaw" | "non_devclaw"
}

function SummaryMetricValue({
  row,
  group,
  tone,
  percentile,
  onSelectSample,
  sampleDisabled
}: {
  row: SummaryMetricRow
  group: ProjectMetricSummaryGroup | null
  tone: "devclaw" | "non_devclaw"
  percentile: ProjectMetricPercentile | null
  onSelectSample: (sample: ProjectMetricSampleSelection) => void
  sampleDisabled: boolean
}): React.JSX.Element {
  const sampleCount =
    percentile === null ? group?.samples[row.sample] : group?.percentiles?.[row.key]?.sampleCount
  const sample =
    sampleCount !== undefined ? (
      <button
        type="button"
        className="block text-[10px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:no-underline disabled:opacity-50"
        disabled={sampleDisabled}
        aria-label={`查看${row.label}的${tone === "devclaw" ? "CMBDevClaw" : "非CMBDevClaw"}有效样本`}
        onClick={() =>
          onSelectSample({
            key: row.sample,
            label: row.label,
            developmentMode: tone,
            ...(percentile === null ? {} : { percentileMetric: row.key })
          })
        }
      >
        有效样本 {sampleCount}
      </button>
    ) : undefined
  const read = (key: ProjectMetricValueKey): number | null =>
    (percentile === null ? group?.[key] : group?.percentiles?.[key]?.values[percentile]) ?? null
  if (row.pairWith) {
    return (
      <SummaryTokenPerLineValue
        input={read(row.key)}
        output={read(row.pairWith)}
        sample={sample}
        tone={tone}
      />
    )
  }
  return (
    <SummaryValue value={read(row.key)} sample={sample} formatter={row.formatter} tone={tone} />
  )
}

function SummaryMetricCell({
  row,
  group,
  tone,
  percentile,
  issueGroups,
  onSelectSample,
  sampleDisabled
}: {
  row: SummaryMetricRow
  group: ProjectMetricSummaryGroup | null
  tone: "devclaw" | "non_devclaw"
  percentile: ProjectMetricPercentile | null
  issueGroups: ProjectMetricSummaryGroup[]
  onSelectSample: (sample: ProjectMetricSampleSelection) => void
  sampleDisabled: boolean
}): React.JSX.Element {
  const cellClassName =
    tone === "devclaw"
      ? "border-l border-sky-500/10 bg-sky-500/[0.025]"
      : "border-l border-amber-500/10 bg-amber-500/[0.025]"
  const value = (
    <SummaryMetricValue
      row={row}
      group={group}
      tone={tone}
      percentile={percentile}
      onSelectSample={onSelectSample}
      sampleDisabled={sampleDisabled}
    />
  )
  if (row.sample !== "kenanIssue" || percentile !== null) {
    return <td className={`${cellClassName} px-4 py-2.5`}>{value}</td>
  }
  return (
    <td className={cellClassName}>
      <TooltipProvider delayDuration={150}>
        <Tooltip>
          <TooltipTrigger asChild>
            <div
              tabIndex={0}
              className="px-4 py-2.5 focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="查看非功能问题细分类别"
            >
              {value}
            </div>
          </TooltipTrigger>
          <TooltipContent className={PROJECT_METRIC_TOOLTIP_CLASS}>
            <ProjectMetricIssueBreakdown groups={issueGroups} />
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </td>
  )
}

function SummaryComparison({
  data,
  loading,
  error,
  adapterName,
  tokenConsumptionFiltered,
  percentile,
  onPercentileChange,
  onSelectSample
}: {
  data: ProjectMetricSummaryData | null
  loading: boolean
  error: string | null
  adapterName: string
  tokenConsumptionFiltered: boolean
  percentile: ProjectMetricPercentile | null
  onPercentileChange: (percentile: ProjectMetricPercentile | null) => void
  onSelectSample: (sample: ProjectMetricSampleSelection) => void
}): React.JSX.Element {
  const devclaw = summaryGroup(data, "devclaw")
  const nonDevclaw = summaryGroup(data, "non_devclaw")
  const issueGroups = [devclaw, nonDevclaw].filter(
    (group): group is ProjectMetricSummaryGroup => group !== null
  )
  const rows: SummaryMetricRow[] = [
    ...PROJECT_METRIC_INDICATORS.slice(0, 4).map(
      (metric): SummaryMetricRow => ({
        label: metric.label,
        hint:
          metric.unit === "工作日"
            ? metric.formula
            : `${metric.formula} ${metric.online ? "按首次上线日期选样本，不叠加立项或开发完成日期条件。" : "按所选项目日期口径选样本。"}`,
        key: metric.key,
        sample: metric.sample,
        formatter:
          metric.unit === "工作日"
            ? formatDays
            : (value) => (value === null ? "—" : `${formatMetric(value)} ${metric.unit}`)
      })
    ),
    {
      label: "平均缺陷数",
      hint: "无缺陷的项目按 0 计算",
      key: "avgBugCount",
      sample: "bug"
    },
    {
      label: "平均非功能问题数",
      hint: "项目上线流程关联的 label 对应的 UAT 流水线构建的柯南问题",
      key: "avgKenanIssueCount",
      sample: "kenanIssue"
    },
    {
      label: "平均功能点",
      hint: "仅统计已有功能点结算的项目",
      key: "avgFuncPointCount",
      sample: "functionPoint"
    },
    {
      label: "平均缺陷密度",
      hint: "缺陷密度 = 有效项目的缺陷数之和 × 100 ÷ 功能点之和，不计算未结算功能点的项目",
      key: "defectDensityPer100Fp",
      sample: "defectDensity"
    },
    {
      label: "平均发起 ST 耗时",
      hint: "ST 发起日期 - 立项日期",
      key: "avgTestLeadDays",
      sample: "testLead",
      formatter: formatDays
    },
    {
      label: "平均发起 UAT 耗时",
      hint: "UAT 发起日期 - 立项日期",
      key: "avgUatLeadDays",
      sample: "uatLead",
      formatter: formatDays
    },
    {
      label: "平均特性上线耗时",
      hint: "项目首次上线日期 - 特性审批通过日期",
      key: "avgDeliveryDays",
      sample: "delivery",
      formatter: formatDays
    },
    {
      label: "平均输入 Token",
      hint: "CMBDevClaw 项目的累计输入 Token 之和 ÷ CMBDevClaw 项目数",
      key: "avgInputTokens",
      sample: "token",
      formatter: formatCompact
    },
    {
      label: "平均输出 Token",
      hint: "CMBDevClaw 项目的累计输出 Token 之和 ÷ CMBDevClaw 项目数",
      key: "avgOutputTokens",
      sample: "token",
      formatter: formatCompact
    },
    {
      label: "平均代码行数",
      hint: "CMBDevClaw 项目的累计已 Push 采纳行数之和 ÷ CMBDevClaw 项目数。没有采纳行的项目按 0 计入。",
      key: "avgPushedAdoptedLines",
      sample: "codeLines",
      formatter: formatCompact
    },
    {
      label: "平均单行代码消耗 Token",
      hint: "CMBDevClaw 项目的累计输入 Token、累计输出 Token ÷ 同一批项目的累计已 Push 采纳行数。只统计代码行数大于 0 的项目。",
      key: "inputTokensPerAdoptedLine",
      pairWith: "outputTokensPerAdoptedLine",
      sample: "tokensPerLine"
    }
  ]

  const visibleRows =
    percentile === null
      ? rows
      : rows.flatMap((row) => {
          const definition = PROJECT_METRIC_BY_KEY.get(row.key)?.percentile
          if (!definition) return []
          return [{
            ...row,
            label: row.pairWith ? "项目单行代码消耗 Token" : definition.label,
            hint: row.pairWith
              ? "每个项目分别计算输入、输出 Token ÷ 已 Push 采纳行数，只统计采纳行数大于零的项目。"
              : definition.hint ?? "对每个有效项目的指标值取所选分位数。"
          }]
        })

  if (loading && !data) {
    return (
      <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 size-4 animate-spin" />
        正在统计项目指标
      </div>
    )
  }
  if (error && !data) {
    return (
      <div className="flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-3 text-sm text-destructive">
        <AlertCircle className="mt-0.5 size-4 shrink-0" />
        {error}
      </div>
    )
  }

  return (
    <div>
      {adapterName || tokenConsumptionFiltered ? (
        <div className="mb-3 rounded-md bg-status-warning/10 px-3 py-2 text-xs leading-relaxed text-status-warning-foreground">
          CMBDevClaw 侧已按
          {[adapterName ? "插件" : "", tokenConsumptionFiltered ? "Token 消耗" : ""]
            .filter(Boolean)
            .join("和")}
          收窄；非 CMBDevClaw 侧不受筛选影响，两侧样本范围不对称。
        </div>
      ) : null}
      {error ? (
        <div className="mb-3 text-xs text-destructive">刷新失败，当前展示上一次结果：{error}</div>
      ) : null}
      <div className="overflow-hidden rounded-lg border border-border bg-background shadow-sm">
        <table className="w-full min-w-[620px] text-sm">
          <thead className="text-left text-xs">
            <tr>
              <th className="w-[38%] bg-muted/40 px-4 py-3 font-medium text-muted-foreground">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>对比指标</span>
                  <Select
                    value={percentile === null ? "summary" : String(percentile)}
                    onValueChange={(value) =>
                      onPercentileChange(
                        PROJECT_METRIC_PERCENTILES.find((item) => String(item) === value) ?? null
                      )
                    }
                  >
                    <SelectTrigger className="w-28" aria-label="对比指标统计方式">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="summary">汇总值</SelectItem>
                      {PROJECT_METRIC_PERCENTILES.map((item) => (
                        <SelectItem key={item} value={String(item)}>
                          {item} 分位
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <span className="text-[10px] font-normal text-muted-foreground">
                    点击有效样本可查看对应明细
                  </span>
                </div>
              </th>
              <th className="border-l border-sky-500/15 bg-sky-500/10 px-4 py-3">
                <div className="flex items-center gap-2 font-semibold text-sky-800 dark:text-sky-200">
                  <span className="size-2 rounded-full bg-sky-500" />
                  CMBDevClaw
                  <span className="ml-auto font-normal tabular-nums text-sky-700/70 dark:text-sky-300/70">
                    {formatCount(devclaw?.projectCount ?? null)} 项目
                  </span>
                </div>
              </th>
              <th className="border-l border-amber-500/15 bg-amber-500/10 px-4 py-3">
                <div className="flex items-center gap-2 font-semibold text-amber-900 dark:text-amber-200">
                  <span className="size-2 rounded-full bg-amber-500" />非 CMBDevClaw 项目
                  <span className="ml-auto font-normal tabular-nums text-amber-800/70 dark:text-amber-300/70">
                    {formatCount(nonDevclaw?.projectCount ?? null)} 项目
                  </span>
                </div>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {visibleRows.map((row) => (
              <tr key={row.key} className="transition-colors hover:bg-muted/20">
                <td className="bg-muted/[0.16] px-4 py-2.5 font-medium text-muted-foreground">
                  <div className="flex items-center gap-1.5">
                    <span>{row.label}</span>
                    <MetricHint label={row.label}>{row.hint}</MetricHint>
                  </div>
                </td>
                <SummaryMetricCell
                  row={row}
                  group={devclaw}
                  tone="devclaw"
                  percentile={percentile}
                  issueGroups={issueGroups}
                  onSelectSample={onSelectSample}
                  sampleDisabled={loading || Boolean(error)}
                />
                <SummaryMetricCell
                  row={row}
                  group={nonDevclaw}
                  tone="non_devclaw"
                  percentile={percentile}
                  issueGroups={issueGroups}
                  onSelectSample={onSelectSample}
                  sampleDisabled={loading || Boolean(error)}
                />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function PhaseFilter({
  value,
  onChange
}: {
  value: string[]
  onChange: (value: string[]) => void
}): React.JSX.Element {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={cn(EFFICIENCY_FILTER_TRIGGER, "w-40")}
        >
          <span className="truncate">
            {value.length === 0 ? "全部阶段" : `已选 ${value.length} 个阶段`}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className={cn(EFFICIENCY_FILTER_MENU, "w-56 p-1")}>
        <div className="max-h-64 space-y-0.5 overflow-y-auto">
          <label
            data-selected={value.length === 0}
            className={cn(EFFICIENCY_FILTER_OPTION, "flex items-center gap-2")}
          >
            <input type="checkbox" checked={value.length === 0} onChange={() => onChange([])} />
            全部阶段
          </label>
          {PHASE_OPTIONS.map((phase) => {
            const checked = value.includes(phase)
            return (
              <label
                key={phase}
                data-selected={checked}
                className={cn(EFFICIENCY_FILTER_OPTION, "flex items-center gap-2")}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() =>
                    onChange(checked ? value.filter((item) => item !== phase) : [...value, phase])
                  }
                />
                {phase}
              </label>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}

type ProjectMetricSortKey = NonNullable<ProjectMetricListOptions["sortBy"]>

function SortableProjectMetricTh({
  label,
  sortKey,
  activeKey,
  order,
  onSort,
  title
}: {
  label: string
  sortKey: ProjectMetricSortKey
  activeKey: ProjectMetricSortKey
  order: "asc" | "desc"
  onSort: (key: ProjectMetricSortKey) => void
  title?: string
}): React.JSX.Element {
  const active = activeKey === sortKey
  const Icon = active ? (order === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown
  return (
    <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        title={title ?? `按${label}排序`}
        className={cn(
          "ml-auto inline-flex items-center gap-1 whitespace-nowrap transition-colors hover:text-foreground",
          active ? "text-foreground" : "text-muted-foreground"
        )}
      >
        <span>{label}</span>
        <Icon className={cn("size-3 shrink-0", active ? "opacity-100" : "opacity-40")} />
      </button>
    </th>
  )
}

function ProjectDateMetric({
  value,
  label,
  dates
}: {
  value: number | null
  label: string
  dates: Array<{ label: string; value: string | null }>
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
            {formatDays(value)}
          </button>
        </TooltipTrigger>
        <TooltipContent className="min-w-64 text-xs">
          <div className="mb-1.5 font-medium text-foreground">{label}</div>
          <dl className="space-y-1">
            {dates.map((item) => (
              <div key={item.label} className="flex items-center justify-between gap-5">
                <dt className="text-muted-foreground">{item.label}</dt>
                <dd className="font-mono tabular-nums">{formatSourceDateTime(item.value)}</dd>
              </div>
            ))}
          </dl>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function ProjectFeatureCell({
  features
}: {
  features: ProjectMetricProjectItem["features"]
}): React.JSX.Element {
  const [first] = features
  if (!first) return <td className="px-3 py-2 text-xs">—</td>
  const firstLabel = `${first.featureCode} ${first.featureName ?? "名称暂不可用"}`
  return (
    <td className="px-3 py-2 text-xs">
      {features.length === 1 ? (
        <div className="truncate" title={firstLabel}>
          {firstLabel}
        </div>
      ) : (
        <TooltipProvider delayDuration={150}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" className="flex w-full cursor-help items-center gap-1.5 text-left">
                <span className="min-w-0 truncate">{firstLabel}</span>
                <span className="shrink-0 text-muted-foreground">+{features.length - 1}</span>
              </button>
            </TooltipTrigger>
            <TooltipContent align="start" className="max-h-64 max-w-sm overflow-y-auto">
              <ul className="space-y-1">
                {features.map(({ featureCode, featureName }) => (
                  <li key={featureCode} className="break-words">
                    <span className="font-mono">{featureCode}</span>{" "}
                    <span>{featureName ?? "名称暂不可用"}</span>
                  </li>
                ))}
              </ul>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
    </td>
  )
}

function ProjectRow({ item }: { item: ProjectMetricProjectItem }): React.JSX.Element {
  const projectName = item.prjName || "—"
  const projectCode = item.prjCode || "—"
  const developmentLabels = projectMetricDevelopmentLabels(item)
  return (
    <tr className="border-t border-border align-top">
      <td className="min-w-0 overflow-hidden px-3 py-2">
        <div className="truncate whitespace-nowrap font-medium text-foreground" title={projectName}>
          {projectName}
        </div>
        <div
          className="mt-0.5 truncate whitespace-nowrap font-mono text-[10px] text-muted-foreground"
          title={projectCode}
        >
          {projectCode}
        </div>
      </td>
      <td className="px-3 py-2 text-muted-foreground">
        {developmentLabels.map((label) => (
          <div key={label}>{label}</div>
        ))}
      </td>
      <td className="px-3 py-2">
        <div>{item.roomName || "—"}</div>
        <div className="mt-0.5 text-[10px] text-muted-foreground">{item.groupName || "—"}</div>
      </td>
      <ProjectFeatureCell features={item.features} />
      <td className="px-3 py-2 text-right tabular-nums">{formatMetric(item.devWorkHours)} 小时</td>
      <td className="px-3 py-2 text-right">
        <ProjectDateMetric
          value={item.approvalDevelopmentDays}
          label="特性审批完成到开发完成耗时"
          dates={[
            { label: "最早特性审批", value: item.approvedDate },
            {
              label: item.firstStStartDate ? "ST发起" : "UAT发起",
              value: item.firstStStartDate || item.firstUatStartDate
            }
          ]}
        />
      </td>
      <td className="px-3 py-2 text-right">
        <ProjectDateMetric
          value={item.approvalCreationDays}
          label="特性审批完成到立项完成耗时"
          dates={[
            { label: "最早特性审批", value: item.approvedDate },
            { label: "立项", value: item.createDate }
          ]}
        />
      </td>
      <td className="px-3 py-2 text-right tabular-nums">{formatCount(item.bugNum)}</td>
      <td className="px-3 py-2 text-right tabular-nums">
        <TooltipProvider delayDuration={150}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="cursor-help border-b border-dashed border-muted-foreground/40 tabular-nums hover:border-foreground/60 hover:text-foreground"
                aria-label={`查看${item.prjName || item.prjCode}非功能问题细分类别`}
              >
                {formatCount(item.kenanIssueCount)}
              </button>
            </TooltipTrigger>
            <TooltipContent className={PROJECT_METRIC_TOOLTIP_CLASS}>
              <ProjectMetricProjectIssueBreakdown categories={item.kenanIssueCategories} />
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </td>
      <td className="px-3 py-2 text-right tabular-nums">{formatMetric(item.notAdjustFuns)}</td>
      <td className="px-3 py-2 text-right tabular-nums">
        {formatMetric(item.defectDensityPer100Fp)}
      </td>
      <td className="px-3 py-2 text-right tabular-nums">
        <ProjectDateMetric
          value={item.testLeadDays}
          label="发起 ST 耗时"
          dates={[
            { label: "ST 发起时间", value: item.firstStStartDate },
            { label: "立项日期", value: item.createDate }
          ]}
        />
      </td>
      <td className="px-3 py-2 text-right tabular-nums">
        <ProjectDateMetric
          value={item.uatLeadDays}
          label="发起 UAT 耗时"
          dates={[
            { label: "UAT 发起时间", value: item.firstUatStartDate },
            { label: "立项日期", value: item.createDate }
          ]}
        />
      </td>
      <td className="px-3 py-2 text-right tabular-nums">
        <ProjectDateMetric
          value={item.deliveryDays}
          label="特性上线耗时"
          dates={[
            { label: "特性审批通过时间", value: item.approvedDate },
            { label: "项目首次上线日期", value: item.firstOnlineDate }
          ]}
        />
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
        <div>输入 Token {formatCompact(item.totalInputTokens)}</div>
        <div className="mt-0.5 text-[10px] text-muted-foreground">
          输出 Token {formatCompact(item.totalOutputTokens)}
        </div>
      </td>
      <td className="px-3 py-2 text-right tabular-nums">
        {formatCompact(item.pushedAdoptedLines)}
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
        <div>输入 Token/行 {formatCompact(item.inputTokensPerAdoptedLine)}</div>
        <div className="mt-0.5 text-[10px] text-muted-foreground">
          输出 Token/行 {formatCompact(item.outputTokensPerAdoptedLine)}
        </div>
      </td>
    </tr>
  )
}

export function ProjectMetricsSection({
  range,
  upperOrgLv1,
  selectedGroups,
  refreshKey,
  dateBasis
}: {
  range: { from: string; to: string }
  upperOrgLv1: string[]
  selectedGroups: NonNullable<ProjectMetricFilters["selectedGroups"]>
  refreshKey: number
  dateBasis: NonNullable<ProjectMetricFilters["dateBasis"]>
}): React.JSX.Element {
  const emptyRange = isFutureProjectRange(range)
  const [percentile, setPercentile] = useState<ProjectMetricPercentile | null>(null)
  const [indicatorExporting, setIndicatorExporting] = useState(false)
  const [retry, setRetry] = useState(0)
  const [phaseStatuses, setPhaseStatuses] = useState<string[]>([])
  const [functionPointMin, setFunctionPointMin] = useState("")
  const [functionPointMax, setFunctionPointMax] = useState("")
  const [debouncedFunctionPointMin, setDebouncedFunctionPointMin] = useState("")
  const [debouncedFunctionPointMax, setDebouncedFunctionPointMax] = useState("")
  const [tokenConsumptionMin, setTokenConsumptionMin] = useState("")
  const [tokenConsumptionMax, setTokenConsumptionMax] = useState("")
  const [debouncedTokenConsumptionMin, setDebouncedTokenConsumptionMin] = useState("")
  const [debouncedTokenConsumptionMax, setDebouncedTokenConsumptionMax] = useState("")
  const [adapterName, setAdapterName] = useState("")
  const [developmentMode, setDevelopmentMode] = useState<ProjectMetricDevelopmentFilter>("all")
  const [activeSample, setActiveSample] = useState<ProjectMetricSampleSelection | null>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const [keyword, setKeyword] = useState("")
  const [debouncedKeyword, setDebouncedKeyword] = useState("")
  const [departmentKeyword, setDepartmentKeyword] = useState("")
  const [debouncedDepartmentKeyword, setDebouncedDepartmentKeyword] = useState("")
  const [page, setPage] = useState(1)
  const scopeKey = JSON.stringify([dateBasis, upperOrgLv1, selectedGroups])
  const [previousScopeKey, setPreviousScopeKey] = useState(scopeKey)
  if (previousScopeKey !== scopeKey) {
    setPreviousScopeKey(scopeKey)
    setPage(1)
  }
  const [pageSize, setPageSize] = useState<20 | 50 | 100>(20)
  const [sortBy, setSortBy] = useState<ProjectMetricSortKey>("deliveryDays")
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("desc")
  const [summary, setSummary] = useState<ProjectMetricSummaryData | null>(null)
  const [projects, setProjects] = useState<ProjectMetricProjectsData | null>(null)
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [projectsLoading, setProjectsLoading] = useState(false)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [projectsError, setProjectsError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const summaryRequestId = useRef(0)
  const projectsRequestId = useRef(0)

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedKeyword(keyword.trim())
      setDebouncedDepartmentKeyword(departmentKeyword.trim())
    }, 300)
    return () => clearTimeout(timer)
  }, [departmentKeyword, keyword])

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedFunctionPointMin(functionPointMin)
      setDebouncedFunctionPointMax(functionPointMax)
      setDebouncedTokenConsumptionMin(tokenConsumptionMin)
      setDebouncedTokenConsumptionMax(tokenConsumptionMax)
    }, 300)
    return () => clearTimeout(timer)
  }, [functionPointMax, functionPointMin, tokenConsumptionMax, tokenConsumptionMin])

  const trendFilters = useMemo<ProjectMetricTrendFilters>(
    () => ({
      upperOrgLv1,
      selectedGroups,
      dateBasis,
      factRefreshKey: refreshKey,
      phaseStatuses,
      functionPointMin: nullableNumber(debouncedFunctionPointMin),
      functionPointMax: nullableNumber(debouncedFunctionPointMax),
      tokenConsumptionMin: nullableNumber(debouncedTokenConsumptionMin),
      tokenConsumptionMax: nullableNumber(debouncedTokenConsumptionMax),
      adapterName: adapterName || null
    }),
    [
      adapterName,
      debouncedFunctionPointMax,
      debouncedFunctionPointMin,
      debouncedTokenConsumptionMax,
      debouncedTokenConsumptionMin,
      phaseStatuses,
      refreshKey,
      dateBasis,
      upperOrgLv1,
      selectedGroups
    ]
  )
  const filters = useMemo<ProjectMetricFilters>(
    () => ({ ...trendFilters, range }),
    [trendFilters, range]
  )
  const listOptions = useMemo<ProjectMetricListOptions>(
    () => ({
      developmentMode,
      metricSample: activeSample?.key,
      percentileMetric: activeSample?.percentileMetric,
      keyword: debouncedKeyword,
      departmentKeyword: debouncedDepartmentKeyword,
      page,
      pageSize,
      sortBy,
      sortOrder
    }),
    [
      activeSample,
      debouncedDepartmentKeyword,
      debouncedKeyword,
      developmentMode,
      page,
      pageSize,
      sortBy,
      sortOrder
    ]
  )

  useEffect(() => {
    if (emptyRange) return
    const requestId = ++summaryRequestId.current
    async function loadSummary(): Promise<void> {
      setSummaryLoading(true)
      setSummaryError(null)
      try {
        const result = await window.api.dashboard.projectMetricSummary(filters)
        if (requestId !== summaryRequestId.current) return
        if (!result.success) throw new Error(result.error || "获取项目总体指标失败")
        setSummary(result.data ?? null)
      } catch (error) {
        if (requestId !== summaryRequestId.current) return
        setSummaryError(error instanceof Error ? error.message : String(error))
      } finally {
        if (requestId === summaryRequestId.current) setSummaryLoading(false)
      }
    }
    void loadSummary()
    return () => {
      summaryRequestId.current = requestId + 1
    }
  }, [emptyRange, filters, refreshKey, retry])

  useEffect(() => {
    if (emptyRange) return
    const requestId = ++projectsRequestId.current
    async function loadProjects(): Promise<void> {
      setProjectsLoading(true)
      setProjectsError(null)
      try {
        const result = await window.api.dashboard.projectMetricProjects(filters, listOptions)
        if (requestId !== projectsRequestId.current) return
        if (!result.success) throw new Error(result.error || "获取项目明细失败")
        const next = result.data ?? null
        setProjects(next)
        if (next) {
          const maxPage = Math.max(1, Math.ceil(next.total / next.pageSize))
          setPage((current) => (current > maxPage ? maxPage : current))
        }
      } catch (error) {
        if (requestId !== projectsRequestId.current) return
        setProjectsError(error instanceof Error ? error.message : String(error))
      } finally {
        if (requestId === projectsRequestId.current) setProjectsLoading(false)
      }
    }
    void loadProjects()
    return () => {
      projectsRequestId.current = requestId + 1
    }
  }, [emptyRange, filters, listOptions, refreshKey, retry])

  const totalPages = Math.max(1, Math.ceil((projects?.total ?? 0) / pageSize))
  const clearSample = (): void => {
    setActiveSample(null)
    setDevelopmentMode("all")
    setPage(1)
  }
  const changePercentile = (next: ProjectMetricPercentile | null): void => {
    if (activeSample && (percentile === null) !== (next === null)) clearSample()
    setPercentile(next)
  }
  const selectSample = (sample: ProjectMetricSampleSelection): void => {
    setActiveSample(sample)
    setDevelopmentMode(sample.developmentMode)
    setKeyword("")
    setDebouncedKeyword("")
    setDepartmentKeyword("")
    setDebouncedDepartmentKeyword("")
    setPage(1)
    detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })
  }
  const exportProjects = async (): Promise<void> => {
    setExporting(true)
    setExportError(null)
    try {
      const result = await window.api.dashboard.projectMetricProjects(filters, {
        ...listOptions,
        exportAll: true
      })
      if (!result.success || !result.data) {
        throw new Error(result.error || "获取项目明细导出数据失败")
      }
      const saved = await window.api.dashboard.exportExcel(
        [projectMetricExportSheet(result.data.items)],
        { fileName: "研发效能看板-项目明细" }
      )
      if (!saved.success && !saved.canceled) {
        throw new Error(saved.error || "导出项目明细失败")
      }
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    } finally {
      setExporting(false)
    }
  }
  const exportIndicators = async (): Promise<void> => {
    setIndicatorExporting(true)
    setExportError(null)
    try {
      const saved = await window.api.dashboard.projectMetricIndicatorExport(filters)
      if (!saved.success && !saved.canceled) throw new Error(saved.error || "导出指标失败")
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    } finally {
      setIndicatorExporting(false)
    }
  }
  const cycleSort = (key: ProjectMetricSortKey): void => {
    setPage(1)
    if (sortBy !== key) {
      setSortBy(key)
      setSortOrder("desc")
      return
    }
    if (sortOrder === "desc") {
      setSortOrder("asc")
      return
    }
    setSortBy("deliveryDays")
    setSortOrder("desc")
  }

  if (emptyRange) {
    return (
      <section className="rounded-lg border border-border bg-card p-4">
        <h2 className="text-sm font-semibold text-foreground">研发智能化应用广度与先进性</h2>
        <p role="status" className="py-8 text-center text-xs text-muted-foreground">
          当前范围内暂无项目数据
        </p>
      </section>
    )
  }

  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2 className="text-sm font-semibold text-foreground">研发智能化应用广度与先进性</h2>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto shrink-0 px-0 py-0 text-xs"
            onClick={() => {
              void window.electron
                .openExternal("https://doc.cmbchina.com/f/v?id=_4bmc9s")
                .catch(() => {
                  toast.error("无法打开口径说明，请稍后重试")
                })
            }}
          >
            口径说明
          </Button>
        </div>
        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            disabled={indicatorExporting}
            onClick={() => void exportIndicators()}
          >
            {indicatorExporting ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <Download className="mr-1.5 size-3.5" />
            )}
            导出组织效能明细
          </Button>
          {summaryLoading || projectsLoading ? (
            <div className="flex items-center text-xs text-muted-foreground">
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              更新中
            </div>
          ) : null}
        </div>
      </div>

      <ProjectMetricOverview filters={filters} refreshKey={refreshKey} />
      <ProjectMetricTrend filters={trendFilters} refreshKey={refreshKey} />
      {summaryError || projectsError ? (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2 text-xs"
          onClick={() => setRetry((value) => value + 1)}
        >
          重试项目数据
        </Button>
      ) : null}
      {summary?.warnings
        .filter((warning) => warning !== PROJECT_CALENDAR_NOTE)
        .map((warning) => (
          <p key={warning} className="mt-2 text-[10px] text-muted-foreground">
            {warning}
          </p>
        ))}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <PhaseFilter
          value={phaseStatuses}
          onChange={(value) => {
            setPhaseStatuses(value)
            setPage(1)
          }}
        />
        <Select
          value={adapterName || ALL_VALUE}
          disabled={developmentMode === "non_devclaw"}
          onValueChange={(value) => {
            setAdapterName(value === ALL_VALUE ? "" : value)
            setPage(1)
          }}
        >
          <SelectTrigger className="w-40">
            <SelectValue placeholder="全部插件" />
          </SelectTrigger>
          <SelectContent className="w-80">
            <SelectItem value={ALL_VALUE}>
              全部插件
            </SelectItem>
            {(summary?.pluginOptions ?? []).map((plugin) => (
              <SelectItem
                key={plugin}
                value={plugin}
                className="whitespace-normal break-words"
              >
                {plugin}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          type="number"
          min="0"
          value={functionPointMin}
          onChange={(event) => {
            setFunctionPointMin(event.target.value)
            setPage(1)
          }}
          placeholder="功能点下限"
          className={cn(EFFICIENCY_FILTER_CONTROL, "w-28")}
        />
        <span className="text-xs text-muted-foreground">至</span>
        <Input
          type="number"
          min="0"
          value={functionPointMax}
          onChange={(event) => {
            setFunctionPointMax(event.target.value)
            setPage(1)
          }}
          placeholder="功能点上限"
          className={cn(EFFICIENCY_FILTER_CONTROL, "w-28")}
        />
        <Input
          type="number"
          min="0"
          value={tokenConsumptionMin}
          disabled={developmentMode === "non_devclaw"}
          onChange={(event) => {
            setTokenConsumptionMin(event.target.value)
            setPage(1)
          }}
          placeholder="Token 消耗下限"
          className={cn(EFFICIENCY_FILTER_CONTROL, "w-32")}
        />
        <span className="text-xs text-muted-foreground">至</span>
        <Input
          type="number"
          min="0"
          value={tokenConsumptionMax}
          disabled={developmentMode === "non_devclaw"}
          onChange={(event) => {
            setTokenConsumptionMax(event.target.value)
            setPage(1)
          }}
          placeholder="Token 消耗上限"
          className={cn(EFFICIENCY_FILTER_CONTROL, "w-32")}
        />
      </div>

      <div className="mt-5">
        <SummaryComparison
          data={summary}
          loading={summaryLoading}
          error={summaryError}
          adapterName={adapterName}
          tokenConsumptionFiltered={
            nullableNumber(debouncedTokenConsumptionMin) !== null ||
            nullableNumber(debouncedTokenConsumptionMax) !== null
          }
          percentile={percentile}
          onPercentileChange={changePercentile}
          onSelectSample={selectSample}
        />
      </div>

      {projects?.warnings
        .filter((warning) => warning.includes("不可用"))
        .map((warning) => (
          <p key={warning} className="mt-2 text-xs text-destructive">
            {warning}
          </p>
        ))}

      <div ref={detailRef} className="mt-6 scroll-mt-4 border-t border-border pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-xs font-semibold text-foreground">项目明细</h3>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={exporting || projectsLoading}
              onClick={() => void exportProjects()}
            >
              {exporting ? (
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              ) : (
                <Download className="mr-1.5 size-3.5" />
              )}
              导出 Excel
            </Button>
            <Select
              value={developmentMode}
              onValueChange={(value: ProjectMetricDevelopmentFilter) => {
                setActiveSample(null)
                setDevelopmentMode(value)
                if (value === "non_devclaw") {
                  setAdapterName("")
                  setTokenConsumptionMin("")
                  setTokenConsumptionMax("")
                  setDebouncedTokenConsumptionMin("")
                  setDebouncedTokenConsumptionMax("")
                }
                setPage(1)
              }}
            >
              <SelectTrigger className="w-[220px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部开发方式</SelectItem>
                <SelectItem value="devclaw">项目模式和对话模式</SelectItem>
                {Object.entries(PROJECT_METRIC_DEVELOPMENT_LABELS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={keyword}
                onChange={(event) => {
                  setKeyword(event.target.value)
                  setPage(1)
                }}
                placeholder="搜索项目编号 / 名称"
                className={cn(EFFICIENCY_FILTER_CONTROL, "w-52 pl-8")}
              />
            </div>
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={departmentKeyword}
                onChange={(event) => {
                  setDepartmentKeyword(event.target.value)
                  setPage(1)
                }}
                placeholder="搜索室 / 组"
                className={cn(EFFICIENCY_FILTER_CONTROL, "w-52 pl-8")}
              />
            </div>
          </div>
        </div>

        {activeSample ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {activeSample.percentileMetric ? "分位数样本" : "有效样本"}：{activeSample.label} ·{" "}
              {activeSample.developmentMode === "devclaw"
                ? "项目模式和对话模式"
                : PROJECT_METRIC_DEVELOPMENT_LABELS.non_devclaw}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={clearSample}
            >
              清除样本筛选
            </Button>
          </div>
        ) : null}

        {exportError ? (
          <div className="mt-3 flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            {exportError}
          </div>
        ) : null}

        {projectsError ? (
          <div className="mt-3 flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            {projectsError}
          </div>
        ) : null}

        <div className="mt-3 overflow-x-auto rounded-md border border-border">
          <table className="w-full min-w-[2410px] table-fixed text-xs">
            <colgroup>
              <col className="w-[250px]" />
              <col className="w-[190px]" />
              <col className="w-[190px]" />
              <col className="w-[240px]" />
              <col className="w-[120px]" />
              <col className="w-[180px]" />
              <col className="w-[180px]" />
              <col className="w-[90px]" />
              <col className="w-[115px]" />
              <col className="w-[90px]" />
              <col className="w-[105px]" />
              <col className="w-[120px]" />
              <col className="w-[120px]" />
              <col className="w-[125px]" />
              <col className="w-[155px]" />
              <col className="w-[105px]" />
              <col className="w-[205px]" />
            </colgroup>
            <thead className="bg-muted/40 text-left text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">项目编号 / 名称</th>
                <th className="px-3 py-2 font-medium">开发方式</th>
                <th className="px-3 py-2 font-medium">部门</th>
                <th className="px-3 py-2 text-left font-medium">关联特性编号及名称</th>
                <th className="px-3 py-2 text-right font-medium">开发报工工时</th>
                <th className="px-3 py-2 text-right font-medium">特性审批完成到开发完成耗时</th>
                <th className="px-3 py-2 text-right font-medium">特性审批完成到立项完成耗时</th>
                <SortableProjectMetricTh
                  label="缺陷数"
                  sortKey="bugNum"
                  activeKey={sortBy}
                  order={sortOrder}
                  onSort={cycleSort}
                />
                <SortableProjectMetricTh
                  label="非功能问题数"
                  sortKey="kenanIssueCount"
                  activeKey={sortBy}
                  order={sortOrder}
                  onSort={cycleSort}
                />
                <SortableProjectMetricTh
                  label="功能点"
                  sortKey="notAdjustFuns"
                  activeKey={sortBy}
                  order={sortOrder}
                  onSort={cycleSort}
                />
                <th className="px-3 py-2 text-right font-medium">缺陷密度</th>
                <th className="px-3 py-2 text-right font-medium">发起 ST 耗时</th>
                <th className="px-3 py-2 text-right font-medium">发起 UAT 耗时</th>
                <SortableProjectMetricTh
                  label="特性上线耗时"
                  sortKey="deliveryDays"
                  activeKey={sortBy}
                  order={sortOrder}
                  onSort={cycleSort}
                  title="按特性上线耗时排序"
                />
                <th className="px-3 py-2 text-right font-medium">Token</th>
                <SortableProjectMetricTh
                  label="代码行数"
                  sortKey="pushedAdoptedLines"
                  activeKey={sortBy}
                  order={sortOrder}
                  onSort={cycleSort}
                  title="按已 Push 采纳行数排序"
                />
                <SortableProjectMetricTh
                  label="单行代码消耗 Token 数"
                  sortKey="tokensPerAdoptedLine"
                  activeKey={sortBy}
                  order={sortOrder}
                  onSort={cycleSort}
                  title="按输入与输出总 Token/行排序"
                />
              </tr>
            </thead>
            <tbody>
              {projectsLoading && !projects ? (
                <tr>
                  <td colSpan={17} className="h-28 text-center text-muted-foreground">
                    <Loader2 className="mr-2 inline size-4 animate-spin" />
                    正在加载项目明细
                  </td>
                </tr>
              ) : (projects?.items.length ?? 0) === 0 ? (
                <tr>
                  <td colSpan={17} className="h-28 text-center text-muted-foreground">
                    暂无符合条件的项目
                  </td>
                </tr>
              ) : (
                projects?.items.map((item) => <ProjectRow key={item.prjCode} item={item} />)
              )}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
          <div>
            共 {formatCount(projects?.total ?? 0)} 个项目 · 第 {page}/{totalPages} 页
          </div>
          <div className="flex items-center gap-2">
            <Select
              value={String(pageSize)}
              onValueChange={(value) => {
                setPageSize(Number(value) as 20 | 50 | 100)
                setPage(1)
              }}
            >
              <SelectTrigger className="w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="20">20 条/页</SelectItem>
                <SelectItem value="50">50 条/页</SelectItem>
                <SelectItem value="100">100 条/页</SelectItem>
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={page <= 1 || projectsLoading}
              onClick={() => setPage((current) => Math.max(1, current - 1))}
            >
              <ChevronLeft className="mr-1 size-3.5" />
              上一页
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={page >= totalPages || projectsLoading}
              onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
            >
              下一页
              <ChevronRight className="ml-1 size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </section>
  )
}
