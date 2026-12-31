import type {
  RunAnalysisCodeStats,
  RunAnalysisData,
  RunAnalysisFeature,
  RunAnalysisMetrics
} from "./project-run-analysis"
import { RUN_ANALYSIS_MEMBERSHIP_LABELS } from "./project-run-analysis"

export const NUMERIC_FILTERS = {
  idleDays: { label: "距最近执行", unit: "天", factor: 1 },
  spanDays: { label: "执行跨度", unit: "天", factor: 1 },
  activeDays: { label: "活跃运行天数", unit: "天", factor: 1 },
  effectiveDays: { label: "有效运行天数", unit: "天", factor: 1 },
  adoptionRate: { label: "提交采纳率", unit: "%", factor: 100 },
  pushAdoptionRate: { label: "入库采纳率", unit: "%", factor: 100 },
  codeLines: { label: "有效生成行数", unit: "行", factor: 1 },
  vibeShare: { label: "Vibe采纳占比", unit: "%", factor: 100 },
  noSkill: { label: "未使用 Skill 主对话", unit: "轮", factor: 1 },
  tools: { label: "工具调用", unit: "次", factor: 1 },
  models: { label: "模型调用", unit: "次", factor: 1 }
} as const
export type NumericFilterKey = keyof typeof NUMERIC_FILTERS
export const COMPARISON_LABELS = {
  gte: "≥",
  gt: ">",
  lte: "≤",
  lt: "<",
  eq: "=",
  between: "区间",
  missing: "未记录",
  present: "有记录"
} as const
export type NumericOperator = keyof typeof COMPARISON_LABELS
export interface NumericCondition {
  operator: NumericOperator
  value: number | null
  upper?: number | null
}
export interface RunAnalysisFilters {
  keyword: string
  stage: string
  status: string
  plugin: string
  numeric: Partial<Record<NumericFilterKey, NumericCondition>>
}
export const DEFAULT_RUN_ANALYSIS_FILTERS: RunAnalysisFilters = {
  keyword: "",
  stage: "",
  status: "",
  plugin: "",
  numeric: {}
}
export function numericConditionActive(c: NumericCondition): boolean {
  return (
    c.operator === "missing" ||
    c.operator === "present" ||
    c.value != null ||
    (c.operator === "between" && c.upper != null)
  )
}
export function runAnalysisFilterErrors(f: RunAnalysisFilters): string[] {
  return Object.entries(f.numeric).flatMap(([key, c]) => {
    if (!c || !numericConditionActive(c)) return []
    const meta = NUMERIC_FILTERS[key as NumericFilterKey]
    if (!meta || !(c.operator in COMPARISON_LABELS)) return ["筛选条件无效"]
    if (c.operator === "missing" || c.operator === "present") return []
    const valid = (n: unknown) =>
      typeof n === "number" && Number.isFinite(n) && n >= 0 && (meta.factor !== 100 || n <= 1)
    if (!valid(c.value) || (c.operator === "between" && !valid(c.upper)))
      return [`${meta.label}：请填写有效${c.operator === "between" ? "上下限" : "数值"}`]
    if (c.operator === "between" && c.value! > c.upper!) return [`${meta.label}：下限不能大于上限`]
    return []
  })
}
export function matchesNumeric(value: number | null, c: NumericCondition): boolean {
  const known = value !== null && Number.isFinite(value)
  if (c.operator === "missing") return !known
  if (c.operator === "present") return known
  if (!known || c.value === null || !Number.isFinite(c.value)) return false
  switch (c.operator) {
    case "gt":
      return value! > c.value
    case "gte":
      return value! >= c.value
    case "lt":
      return value! < c.value
    case "lte":
      return value! <= c.value
    case "eq":
      return (
        Math.abs(value! - c.value) <=
        Number.EPSILON * Math.max(1, Math.abs(value!), Math.abs(c.value))
      )
    case "between":
      return c.upper != null && value! >= c.value && value! <= c.upper
  }
}
export function numericFilterLabel(key: NumericFilterKey, c: NumericCondition): string {
  const { label, unit, factor } = NUMERIC_FILTERS[key]
  const format = (n: number | null | undefined) =>
    n == null ? "…" : String(Number((n * factor).toFixed(4)))
  if (c.operator === "missing" || c.operator === "present")
    return `${label}：${COMPARISON_LABELS[c.operator]}`
  return c.operator === "between"
    ? `${label} ${format(c.value)}–${format(c.upper)} ${unit}（含边界）`
    : `${label} ${COMPARISON_LABELS[c.operator]} ${format(c.value)} ${unit}`
}
export const RUN_ANALYSIS_PRESETS = [
  {
    key: "idle",
    label: "长期未执行",
    description: "距最近执行 ≥ 14 天",
    sort: "idle",
    desc: true
  },
  {
    key: "span",
    label: "执行跨度长",
    description: "首次至最后执行 ≥ 30 天",
    sort: "span",
    desc: true
  },
  {
    key: "adoption",
    label: "提交采纳率低",
    description: "提交采纳率 ≤ 30% · 有效生成 ≥ 100 行",
    sort: "adoption",
    desc: false
  },
  {
    key: "vibe",
    label: "VibeCoding 占比高",
    description: "VibeCoding 采纳行数占比 ≥ 70%",
    sort: "vibe",
    desc: true
  },
  {
    key: "noSkill",
    label: "未使用 Skill 对话多",
    description: "未使用 Skill 的主对话 ≥ 12 轮",
    sort: "noSkill",
    desc: true
  },
  {
    key: "calls",
    label: "工具调用多",
    description: "工具调用 ≥ 1,000 次",
    sort: "tools",
    desc: true
  }
] as const
export function runAnalysisPreset(
  key: string,
  current: RunAnalysisFilters = DEFAULT_RUN_ANALYSIS_FILTERS
): RunAnalysisFilters {
  // Quick filters replace numeric criteria only, preserving the user's selected context.
  const base: RunAnalysisFilters = {
    ...DEFAULT_RUN_ANALYSIS_FILTERS,
    keyword: current.keyword,
    plugin: current.plugin,
    stage: current.stage,
    status: current.status
  }
  const condition = (value: number, operator: NumericOperator = "gte"): NumericCondition => ({
    operator,
    value
  })
  if (key === "idle") base.numeric = { idleDays: condition(14) }
  if (key === "span") base.numeric = { spanDays: condition(30) }
  if (key === "adoption")
    base.numeric = { adoptionRate: condition(0.3, "lte"), codeLines: condition(100) }
  if (key === "vibe") base.numeric = { vibeShare: condition(0.7) }
  if (key === "noSkill") base.numeric = { noSkill: condition(12) }
  if (key === "calls") base.numeric = { tools: condition(1000) }
  return base
}
export function runAnalysisPresetCounts(
  data: RunAnalysisData,
  filters: RunAnalysisFilters
): Record<(typeof RUN_ANALYSIS_PRESETS)[number]["key"], number> {
  // Six linear passes over the already loaded aggregates, without sorting or ES requests.
  return Object.fromEntries(
    RUN_ANALYSIS_PRESETS.map(({ key }) => {
      const criteria = runAnalysisPreset(key, filters)
      const count = data.rows.reduce(
        (n, row) =>
          n +
          (row.featureSlug !== null && attentionReasons(row, criteria, data.dataAsOf) !== null
            ? 1
            : 0),
        0
      )
      return [key, count]
    })
  ) as Record<(typeof RUN_ANALYSIS_PRESETS)[number]["key"], number>
}
export function runAnalysisFilterChips(
  filters: RunAnalysisFilters
): { key: RunAnalysisFilterKey; label: string }[] {
  const chips: { key: RunAnalysisFilterKey; label: string }[] = []
  const add = (key: RunAnalysisFilterKey, label: string) => chips.push({ key, label })
  if (filters.keyword.trim()) add("keyword", `搜索：${filters.keyword.trim()}`)
  if (filters.stage)
    add("stage", `阶段：${filters.stage === "__missing__" ? "未记录" : filters.stage}`)
  if (filters.status)
    add("status", `状态：${filters.status === "__missing__" ? "未记录" : filters.status}`)
  if (filters.plugin) {
    const [name, version] = JSON.parse(filters.plugin) as [string | null, string | null]
    add("plugin", `插件：${name ?? "未知插件"}${version ? ` @${version}` : ""}`)
  }
  for (const [key, c] of Object.entries(filters.numeric)) {
    if (c && numericConditionActive(c))
      add(key as NumericFilterKey, numericFilterLabel(key as NumericFilterKey, c))
  }
  return chips
}
export type RunAnalysisFilterKey = Exclude<keyof RunAnalysisFilters, "numeric"> | NumericFilterKey
export function clearRunAnalysisFilter(
  filters: RunAnalysisFilters,
  key: RunAnalysisFilterKey
): RunAnalysisFilters {
  if (key in NUMERIC_FILTERS) {
    const numeric = { ...filters.numeric }
    delete numeric[key as NumericFilterKey]
    return { ...filters, numeric }
  }
  return { ...filters, [key]: "" }
}
export function numericFilterValue(
  row: RunAnalysisFeature,
  key: NumericFilterKey,
  asOf: string
): number | null {
  switch (key) {
    case "idleDays":
      return idleDays(row, asOf)
    case "spanDays":
      return row.executionSpanMs === null ? null : row.executionSpanMs / 86400000
    case "activeDays":
    case "effectiveDays":
      return row[key] ?? null
    case "adoptionRate":
      return row.codeStats?.inclusiveAdoptionRate ?? null
    case "pushAdoptionRate":
      return row.codeStats?.inclusivePushedAdoptionRate ?? null
    case "codeLines":
      return row.codeStats?.inclusiveEffectiveGeneratedLines ?? null
    case "vibeShare":
      return row.vibeAdoptedShare
    case "noSkill":
      return row.conversationCount > 0 ? row.noSkillConversationCount : null
    case "tools":
      return row.toolCalls
    case "models":
      return row.modelCalls
  }
}
export function idleDays(row: RunAnalysisFeature, asOf: string): number | null {
  if (!row.lastExecutedAt) return null
  const ms = Date.parse(asOf) - Date.parse(row.lastExecutedAt)
  return Number.isFinite(ms) ? Math.max(0, ms / 86400000) : null
}
export function attentionReasons(
  row: RunAnalysisFeature,
  f: RunAnalysisFilters,
  asOf: string,
  mode: RunAnalysisExportRequest["mode"] = "feature"
): string[] | null {
  const q = f.keyword.trim().toLocaleLowerCase()
  if (
    q &&
    ![
      row.projectId,
      row.projectName,
      row.projectCode,
      row.systemName,
      row.featureSlug,
      row.featureTitle
    ].some((v) => v?.toLocaleLowerCase().includes(q))
  )
    return null
  if (f.plugin && JSON.stringify([row.adapterName, row.adapterVersion]) !== f.plugin) return null
  if (f.stage && (row.currentStage ?? "__missing__") !== f.stage) return null
  if (f.status && (row.currentStatus ?? "__missing__") !== f.status) return null
  const reasons: string[] = []
  for (const [key, condition] of Object.entries(f.numeric)) {
    if (!condition || !numericConditionActive(condition)) continue
    const projectDays = mode === "project" && (key === "activeDays" || key === "effectiveDays")
    const value = projectDays
      ? (row.projectRunDays?.[key] ?? null)
      : numericFilterValue(row, key as NumericFilterKey, asOf)
    if (!matchesNumeric(value, condition)) return null
    reasons.push(
      (projectDays ? "项目" : "") + numericFilterLabel(key as NumericFilterKey, condition)
    )
  }
  return reasons
}

export const RUN_ANALYSIS_SORT_LABELS = {
  idle: "距最近执行",
  span: "执行跨度",
  activeDays: "活跃运行天数",
  effectiveDays: "有效运行天数",
  duration: "累计耗时",
  adoption: "提交采纳率",
  pushAdoption: "入库采纳率",
  vibe: "Vibe占比",
  noSkill: "未用Skill主对话",
  tools: "工具调用",
  models: "模型调用"
} as const
export type RunAnalysisSort = keyof typeof RUN_ANALYSIS_SORT_LABELS
export interface RunAnalysisExportRequest {
  filters: RunAnalysisFilters
  sort: RunAnalysisSort
  desc: boolean
  mode: "feature" | "project"
}

export interface RunAnalysisExportResult {
  success: boolean
  canceled?: boolean
  cancelled?: boolean
  filePath?: string
  error?: string
  matchedCount?: number
  pluginCount?: number
}

export function runAnalysisSortValue(
  row: RunAnalysisFeature,
  key: RunAnalysisSort,
  asOf: string
): number | null {
  if (key === "activeDays" || key === "effectiveDays") return row[key] ?? null
  return key === "idle"
    ? idleDays(row, asOf)
    : key === "span"
      ? row.executionSpanMs
      : key === "duration"
        ? row.totalDurationMs
        : key === "adoption"
          ? (row.codeStats?.inclusiveAdoptionRate ?? null)
          : key === "pushAdoption"
            ? (row.codeStats?.inclusivePushedAdoptionRate ?? null)
            : key === "vibe"
              ? row.vibeAdoptedShare
              : key === "noSkill"
                ? row.conversationCount > 0
                  ? row.noSkillConversationCount
                  : null
                : key === "tools"
                  ? row.toolCalls
                  : row.modelCalls
}
export function compareRunAnalysis(
  a: RunAnalysisFeature,
  b: RunAnalysisFeature,
  sort: RunAnalysisSort,
  desc: boolean,
  asOf: string
): number {
  const av = runAnalysisSortValue(a, sort, asOf),
    bv = runAnalysisSortValue(b, sort, asOf)
  if (av === null && bv !== null) return 1
  if (bv === null && av !== null) return -1
  return (
    (av !== null && bv !== null ? (av - bv) * (desc ? -1 : 1) : 0) ||
    a.projectId.localeCompare(b.projectId) ||
    (a.featureSlug ?? "").localeCompare(b.featureSlug ?? "")
  )
}
export interface RunAnalysisMatch {
  row: RunAnalysisFeature
  reasons: string[]
}
export function filterRunAnalysis(
  data: RunAnalysisData,
  filters: RunAnalysisFilters,
  sort: RunAnalysisSort,
  desc: boolean,
  mode: RunAnalysisExportRequest["mode"] = "feature"
): RunAnalysisMatch[] {
  if (runAnalysisFilterErrors(filters).length) return []
  return data.rows
    .flatMap((row) => {
      const reasons = attentionReasons(row, filters, data.dataAsOf, mode)
      return reasons === null ? [] : [{ row, reasons }]
    })
    .sort((a, b) => compareRunAnalysis(a.row, b.row, sort, desc, data.dataAsOf))
}
export const sumRunAnalysisCode = (rows: RunAnalysisFeature[]): RunAnalysisCodeStats | null => {
  const stats = rows.flatMap((r) => (r.codeStats ? [r.codeStats] : []))
  if (!stats.length) return null
  const sum = (key: keyof RunAnalysisCodeStats): number =>
    stats.reduce((n, s) => n + (typeof s[key] === "number" ? (s[key] as number) : 0), 0)
  const generatedLines = sum("generatedLines"),
    deletedLines = sum("deletedLines"),
    effectiveGeneratedLines = sum("effectiveGeneratedLines"),
    measuredGeneratedLines = sum("measuredGeneratedLines"),
    adoptedLines = sum("adoptedLines"),
    pushedAdoptedLines = sum("pushedAdoptedLines"),
    pushedEffectiveGeneratedLines = sum("pushedEffectiveGeneratedLines")
  const unmeasuredGeneratedLines = Math.max(0, generatedLines - measuredGeneratedLines),
    inclusiveEffectiveGeneratedLines = effectiveGeneratedLines + unmeasuredGeneratedLines
  const measuredAdoptionRate =
    effectiveGeneratedLines > 0 ? adoptedLines / effectiveGeneratedLines : null
  return {
    generatedLines,
    deletedLines,
    effectiveGeneratedLines,
    measuredGeneratedLines,
    adoptedLines,
    unmeasuredGeneratedLines,
    inclusiveEffectiveGeneratedLines,
    pushedAdoptedLines,
    pushedEffectiveGeneratedLines,
    pushedMeasuredGeneratedLines: sum("pushedMeasuredGeneratedLines"),
    pushedCommitCount: 0,
    measuredAdoptionRate,
    adoptionRate: measuredAdoptionRate,
    inclusiveAdoptionRate:
      inclusiveEffectiveGeneratedLines > 0 ? adoptedLines / inclusiveEffectiveGeneratedLines : null,
    pushedAdoptionRate:
      pushedEffectiveGeneratedLines > 0 ? pushedAdoptedLines / pushedEffectiveGeneratedLines : null,
    inclusivePushedAdoptionRate:
      inclusiveEffectiveGeneratedLines > 0
        ? pushedAdoptedLines / inclusiveEffectiveGeneratedLines
        : null
  }
}
// A project's features and a feature's start stages use the same time and coverage rules.
// Distinct subagent counts are assigned separately from the thread inventory.
export function sumRunAnalysisMetrics(
  rows: RunAnalysisMetrics[]
): Omit<RunAnalysisMetrics, "subagentCount"> {
  const sum = (key: keyof RunAnalysisMetrics): number =>
    rows.reduce((n, r) => n + (typeof r[key] === "number" ? (r[key] as number) : 0), 0)
  const sumNullable = (key: keyof RunAnalysisMetrics): number | null =>
    rows.some((r) => typeof r[key] === "number") ? sum(key) : null
  const observedTurnSum = (
    key: "completedNodeConversationCount" | "unattributedSkillConversationCount"
  ) =>
    rows.some((r) => r.conversationCount > 0) &&
    !rows.some((r) => r.conversationCount > 0 && r[key] != null)
      ? null
      : sum(key)
  const first =
    rows.flatMap((r) => (r.firstExecutedAt ? [r.firstExecutedAt] : [])).sort()[0] ?? null
  const last =
    rows
      .flatMap((r) => (r.lastExecutedAt ? [r.lastExecutedAt] : []))
      .sort()
      .at(-1) ?? null
  const end =
    rows
      .flatMap((r) => (r.lastEndedAt ? [r.lastEndedAt] : []))
      .sort()
      .at(-1) ?? null
  return {
    firstExecutedAt: first,
    lastExecutedAt: last,
    lastEndedAt: end,
    executionSpanMs:
      first && end && Date.parse(end) >= Date.parse(first)
        ? Date.parse(end) - Date.parse(first)
        : null,
    traceCount: sum("traceCount"),
    conversationCount: sum("conversationCount"),
    noSkillConversationCount: sum("noSkillConversationCount"),
    completedNodeConversationCount: observedTurnSum("completedNodeConversationCount"),
    unattributedSkillConversationCount: observedTurnSum("unattributedSkillConversationCount"),
    totalDurationMs: sumNullable("totalDurationMs"),
    toolCalls: sumNullable("toolCalls"),
    modelCalls: sumNullable("modelCalls"),
    toolReportedTraceCount: sum("toolReportedTraceCount"),
    modelReportedTraceCount: sum("modelReportedTraceCount"),
    subagentKinds: rows.reduce<Record<string, number>>((kinds, r) => {
      for (const [kind, turns] of Object.entries(r.subagentKinds))
        kinds[kind] = (kinds[kind] ?? 0) + turns
      return kinds
    }, {}),
    subagentTurns: sum("subagentTurns"),
    subagentIdentifiedTraceCount: sum("subagentIdentifiedTraceCount"),
    subagentClassifiedTraceCount: sum("subagentClassifiedTraceCount"),
    executedInRange: rows.some((row) => row.executedInRange)
  }
}

export interface RunAnalysisProjectMatch extends RunAnalysisMatch {
  features: RunAnalysisMatch[]
  totalFeatures: number
}
export function groupRunAnalysis(
  data: RunAnalysisData,
  matches: RunAnalysisMatch[],
  sort: RunAnalysisSort,
  desc: boolean
): RunAnalysisProjectMatch[] {
  const matching = new Map<string, RunAnalysisMatch[]>(),
    all = new Map<string, RunAnalysisFeature[]>()
  for (const match of matches) {
    const items = matching.get(match.row.projectId) ?? []
    items.push(match)
    matching.set(match.row.projectId, items)
  }
  for (const row of data.rows) {
    const items = all.get(row.projectId) ?? []
    items.push(row)
    all.set(row.projectId, items)
  }
  return [...matching]
    .map(([projectId, features]) => {
      const rows = all.get(projectId)!,
        head = rows[0]
      const harness = rows.reduce((total, row) => total + row.harnessAdoptedLines, 0)
      const vibe = rows.reduce((total, row) => total + row.vibeAdoptedLines, 0)
      const row: RunAnalysisFeature = {
        ...head,
        featureSlug: null,
        featureTitle: "项目范围汇总",
        currentStage: null,
        currentStatus: null,
        featureStatus: null,
        ...sumRunAnalysisMetrics(rows),
        ...head.projectRunDays,
        subagentCount: head.projectSubagentCount,
        codeStats: sumRunAnalysisCode(rows),
        harnessAdoptedLines: harness,
        vibeAdoptedLines: vibe,
        vibeAdoptedShare: harness + vibe > 0 ? vibe / (harness + vibe) : null
      }
      return {
        row,
        features,
        totalFeatures: rows.filter((r) => r.featureSlug !== null).length,
        reasons: [...new Set(features.flatMap((f) => f.reasons))]
      }
    })
    .sort((a, b) => compareRunAnalysis(a.row, b.row, sort, desc, data.dataAsOf))
}
export function runAnalysisSummary(data: RunAnalysisData, matches: RunAnalysisMatch[]): string {
  const projects = new Set(matches.map((m) => m.row.projectId)).size
  const codes = [
    ...new Set(matches.flatMap(({ row }) => (row.projectCode ? [row.projectCode] : [])))
  ]
  const reasons = new Map<string, number>()
  for (const m of matches) for (const r of m.reasons) reasons.set(r, (reasons.get(r) ?? 0) + 1)
  return `项目分析：当前筛选匹配${projects}个项目、${matches.filter((m) => m.row.featureSlug !== null).length}个特性。${codes.length ? `项目编号：${codes.join("、")}。` : ""}名单范围：${RUN_ANALYSIS_MEMBERSHIP_LABELS[data.membership]}；${data.range.from} 至 ${data.range.to}。指标为累计口径，数据截至${data.dataAsOf}。${[...reasons].map(([r, n]) => `${r}：${n}个特性`).join("；")}`
}
const exportTimeFormatter = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23"
})
export function formatRunAnalysisExportTime(value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? exportTimeFormatter.format(date) : null
}

export function runAnalysisExportRows(
  data: RunAnalysisData,
  matches: RunAnalysisMatch[]
): Record<string, unknown>[] {
  return matches.map(({ row: r, reasons }) => ({
    项目名称: r.projectName,
    项目编号: r.projectCode ?? null,
    是否精益项目: r.projectFromLean === true ? "是" : r.projectFromLean === false ? "否" : "未记录",
    系统名称: r.systemName,
    插件名称: r.adapterName,
    插件版本: r.adapterVersion,
    创建人: r.creator,
    所属室: r.room,
    项目状态:
      (
        { active: "进行中", paused: "已暂停", archived: "已归档", completed: "已完成" } as Record<
          string,
          string
        >
      )[r.lifecycleStatus ?? ""] ?? "未记录",
    特性名称: r.featureTitle,
    当前阶段: r.currentStage,
    当前状态: r.currentStatus,
    首次执行时间: formatRunAnalysisExportTime(r.firstExecutedAt),
    最近执行时间: formatRunAnalysisExportTime(r.lastExecutedAt),
    最晚结束时间: formatRunAnalysisExportTime(r.lastEndedAt),
    "执行跨度（天）": r.executionSpanMs === null ? null : r.executionSpanMs / 86400000,
    活跃运行天数: r.activeDays,
    有效运行天数: r.effectiveDays,
    "累计执行耗时（小时）": r.totalDurationMs === null ? null : r.totalDurationMs / 3600000,
    "距最近执行（天）": idleDays(r, data.dataAsOf),
    "主Agent对话（轮）": r.conversationCount,
    "未使用Skill主对话（轮）": r.noSkillConversationCount,
    未使用Skill主对话占比:
      r.conversationCount > 0 ? r.noSkillConversationCount / r.conversationCount : null,
    "节点完成后主对话（次）": r.completedNodeConversationCount,
    "无 Skill 归因主对话（次）": r.unattributedSkillConversationCount,
    "工具调用（次）": r.toolCalls,
    "模型调用（次）": r.modelCalls,
    "有效生成代码（行）": r.codeStats?.inclusiveEffectiveGeneratedLines ?? null,
    "提交采纳代码（行）": r.codeStats?.adoptedLines ?? null,
    提交采纳率: r.codeStats?.inclusiveAdoptionRate ?? null,
    "入库采纳代码（行）": r.codeStats?.pushedAdoptedLines ?? null,
    入库采纳率: r.codeStats?.inclusivePushedAdoptionRate ?? null,
    "Harness采纳代码（行）": r.harnessAdoptedLines,
    "VibeCoding采纳代码（行）": r.vibeAdoptedLines,
    VibeCoding采纳占比: r.vibeAdoptedShare,
    匹配条件: reasons.join("；")
  }))
}
