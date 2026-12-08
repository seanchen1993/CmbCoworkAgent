import {
  FEATURE_DELIVERY_PHASES,
  FEATURE_DELIVERY_STATES,
  type FeatureDeliveryFilters,
  type FeatureDeliveryOrgOptions,
  type FeatureDeliveryPage,
  type FeatureDeliveryPhase,
  type FeatureDeliveryRow,
  type FeatureDeliverySummary
} from "../../shared/feature-delivery"
import {
  formatProjectDate,
  projectDateMillis,
  projectRangeBounds,
  projectWorkingDays
} from "../../shared/project-metric-calendar"
import { PROJECT_METRIC_TEAM } from "../../shared/project-metrics"
import type { DashboardExcelCell, DashboardExcelSheet } from "./dashboard-excel-workbook"
import { facts, type ProjectMetricDependencies } from "./dashboard-project-metrics"
import { readCachedProjectMetricFacts } from "./project-metric-fact-cache"
import { projectMetricGroupFilter, validateProjectMetricGroups } from "./project-metric-group-scope"

const FEATURE_SORT = ["featureCode", "featureDevGroupCode"]
const FEATURE_FIELDS = [
  ...FEATURE_SORT,
  "featureName",
  "type",
  "approvedDate",
  "syncedAt",
  "prjCode",
  "featureExecuteRoom",
  "featureDevGroupName"
]
const PROJECT_FIELDS = [
  "prjCode",
  "prjName",
  "pm",
  "createDate",
  "firstStStartDate",
  "firstUatStartDate",
  "firstOnlineDate"
]
const phases = Object.keys(FEATURE_DELIVERY_PHASES) as FeatureDeliveryPhase[]
type Fact = Record<string, unknown>
interface Dependencies extends Pick<
  ProjectMetricDependencies,
  "query" | "factIndex" | "allowedRoomNames"
> {
  featureIndex: string
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function terms(field: string, values: string[] | null): Fact[] {
  if (values === null) return []
  return values.length ? [{ terms: { [field]: values } }] : [{ match_none: {} }]
}

function featureScope(filters: FeatureDeliveryFilters, deps: Dependencies) {
  if (
    filters.upperOrgLv1 !== undefined &&
    (!Array.isArray(filters.upperOrgLv1) ||
      filters.upperOrgLv1.some((room) => typeof room !== "string"))
  )
    throw new Error("室筛选无效")
  validateProjectMetricGroups(filters.selectedGroups)
  const requested = [...new Set((filters.upperOrgLv1 ?? []).map(text).filter(Boolean))]
  const selectedRooms = requested.filter(
    (room) => !deps.allowedRoomNames || deps.allowedRoomNames.includes(room)
  )
  const groups = projectMetricGroupFilter(
    filters.selectedGroups,
    "featureExecuteRoom",
    "featureDevGroupName"
  )
  return {
    selectedRooms,
    clauses: [
      { term: { featureExecuteTeam: PROJECT_METRIC_TEAM } },
      { range: { approvedDate: projectRangeBounds(filters.range) } },
      ...terms("featureExecuteRoom", requested.length ? selectedRooms : deps.allowedRoomNames),
      ...(groups ? [groups] : [])
    ]
  }
}

function featureFacts(filters: FeatureDeliveryFilters, deps: Dependencies, clauses: Fact[]) {
  const key = JSON.stringify([
    "feature-delivery",
    deps.featureIndex,
    clauses,
    filters.factRefreshKey
  ])
  return readCachedProjectMetricFacts(deps.query, key, () =>
    facts(deps, clauses, FEATURE_FIELDS, deps.featureIndex, FEATURE_SORT)
  )
}

export async function featureDeliveryOrgOptions(
  filters: FeatureDeliveryFilters,
  deps: Dependencies
): Promise<FeatureDeliveryOrgOptions> {
  const all = { ...filters, upperOrgLv1: [], selectedGroups: [] }
  const rows = await featureFacts(all, deps, featureScope(all, deps).clauses)
  const rooms = new Set<string>()
  const groups = new Map<string, FeatureDeliveryOrgOptions["groups"][number]>()
  for (const row of rows) {
    const roomName = text(row.featureExecuteRoom)
    const groupName = typeof row.featureDevGroupName === "string" ? row.featureDevGroupName : ""
    if (!roomName) continue
    rooms.add(roomName)
    if (groupName.trim()) groups.set(JSON.stringify([roomName, groupName]), { roomName, groupName })
  }
  return {
    rooms: [...rooms].sort((a, b) => a.localeCompare(b, "zh-CN")),
    groups: [...groups.values()]
  }
}

function normalizedDate(value: unknown, dateOnly = false): string {
  const time = projectDateMillis(text(value))
  if (time === null) return ""
  const date = formatProjectDate(time)
  return dateOnly ? date.slice(0, 10) : date
}

function days(
  start: string,
  end: string,
  phase: FeatureDeliveryPhase,
  issues: string[]
): number | null {
  if (!start || !end) {
    issues.push(`${FEATURE_DELIVERY_PHASES[phase]}缺少起止时间`)
    return null
  }
  if (start.length === 10 || end.length === 10) {
    start = start.slice(0, 10)
    end = end.slice(0, 10)
  }
  if (end < start) {
    issues.push(`${FEATURE_DELIVERY_PHASES[phase]}结束早于开始`)
    return null
  }
  const value = projectWorkingDays(start, end)
  if (value === null) issues.push(`${FEATURE_DELIVERY_PHASES[phase]}超出工作日日历范围`)
  return value
}

function deliveryRow(feature: Fact, project: Fact | undefined, asOf: string): FeatureDeliveryRow {
  const issues: string[] = []
  const approvedDate = normalizedDate(feature.approvedDate)
  const createDate = normalizedDate(project?.createDate, true)
  const onlineDate = normalizedDate(project?.firstOnlineDate, true)
  const testDate =
    [normalizedDate(project?.firstStStartDate), normalizedDate(project?.firstUatStartDate)]
      .filter(Boolean)
      .sort()[0] ?? ""
  const state = !project ? "待立项" : onlineDate ? "已交付" : testDate ? "测试中" : "开发中"

  return {
    featureCode: text(feature.featureCode),
    featureName: text(feature.featureName),
    type: text(feature.type) || "未分类",
    roomName: text(feature.featureExecuteRoom),
    groupName: text(feature.featureDevGroupName),
    groupCode: text(feature.featureDevGroupCode),
    prjCode: text(feature.prjCode),
    prjName: text(project?.prjName),
    pm: text(project?.pm),
    state,
    approvedDate,
    syncedAt: normalizedDate(feature.syncedAt),
    createDate,
    testDate,
    onlineDate,
    pendingDays: days(approvedDate, project ? createDate : asOf, "pendingDays", issues),
    developmentDays: project
      ? days(createDate, state === "开发中" ? asOf : testDate, "developmentDays", issues)
      : null,
    testingDays:
      state === "测试中" || state === "已交付"
        ? days(testDate, onlineDate || asOf, "testingDays", issues)
        : null,
    issues
  }
}

export function summarizeFeatureDelivery(rows: FeatureDeliveryRow[]): FeatureDeliverySummary {
  const counts = { 待立项: 0, 开发中: 0, 测试中: 0, 已交付: 0 }
  const samples: Record<FeatureDeliveryPhase, number[]> = {
    pendingDays: [],
    developmentDays: [],
    testingDays: []
  }
  for (const row of rows) {
    counts[row.state]++
    if (row.state !== "已交付") continue
    for (const phase of phases) {
      const value = row[phase]
      if (value !== null) samples[phase].push(value)
    }
  }
  const durations = {} as FeatureDeliverySummary["durations"]
  for (const phase of phases) {
    const values = samples[phase].sort((a, b) => a - b)
    durations[phase] = {
      mean: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
      p90: values[Math.ceil(values.length * 0.9) - 1] ?? null
    }
  }
  return { counts, durations, total: rows.length }
}

async function readReport(filters: FeatureDeliveryFilters, deps: Dependencies) {
  const { clauses, selectedRooms } = featureScope(filters, deps)
  const features = await featureFacts(filters, deps, clauses)
  const codes = [...new Set(features.map((row) => text(row.prjCode)).filter(Boolean))].sort()
  const projects = new Map<string, Fact>()
  const batchSize = 500
  for (let offset = 0; offset < codes.length; offset += batchSize) {
    const projectFilters = [
      { terms: { prjCode: codes.slice(offset, offset + batchSize) } },
      ...terms("roomName", deps.allowedRoomNames)
    ]
    const key = JSON.stringify([
      "feature-delivery-project",
      deps.factIndex,
      projectFilters,
      filters.factRefreshKey
    ])
    const batch = await readCachedProjectMetricFacts(deps.query, key, () =>
      facts(deps, projectFilters, PROJECT_FIELDS)
    )
    for (const project of batch) {
      const code = text(project.prjCode)
      if (!code || projects.has(code)) throw new Error("项目事实编号缺失或重复")
      projects.set(code, project)
    }
  }
  const asOf = formatProjectDate(Date.now())
  return {
    selectedRooms,
    rows: features.map((feature) =>
      deliveryRow(feature, projects.get(text(feature.prjCode)), asOf)
    ),
    asOf
  }
}

export async function fetchFeatureDelivery(
  filters: FeatureDeliveryFilters,
  deps: Dependencies,
  page: number,
  pageSize: number
): Promise<FeatureDeliveryPage> {
  if (!Number.isSafeInteger(page) || page < 1 || ![20, 50, 100].includes(pageSize))
    throw new Error("特性明细分页参数无效")
  const { rows } = await readReport(filters, deps)
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / pageSize)))
  const offset = (currentPage - 1) * pageSize
  return {
    summary: summarizeFeatureDelivery(rows),
    rows: rows.slice(offset, offset + pageSize),
    page: currentPage,
    pageSize
  }
}

function groupedRows(rows: FeatureDeliveryRow[], key: "roomName" | "groupName" | "type") {
  const grouped = new Map<string, FeatureDeliveryRow[]>()
  for (const row of rows) {
    const label = row[key] || "未填写"
    const group = grouped.get(label) ?? []
    group.push(row)
    grouped.set(label, group)
  }
  return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
}

function durationCell(value: number | null): DashboardExcelCell {
  return value === null ? "" : { value, numberFormat: "0.00" }
}

export async function exportFeatureDelivery(
  filters: FeatureDeliveryFilters,
  deps: Dependencies
): Promise<DashboardExcelSheet[]> {
  const { rows, selectedRooms, asOf } = await readReport(filters, deps)
  const hasRoomFilter = Boolean(filters.upperOrgLv1?.length)
  const rooms = new Map(groupedRows(rows, "roomName"))
  const period = projectRangeBounds(filters.range)
  const sheets: DashboardExcelSheet[] = []
  const usedNames = new Set<string>(["口径说明"])
  const sheetName = (label: string, suffix: string): string => {
    const sanitized = label.replace(/[:\\/[\]?*]/g, "-")
    let name = `${sanitized.slice(0, 31 - suffix.length)}${suffix}`
    for (let index = 2; usedNames.has(name.toLowerCase()); index++) {
      const end = `${suffix}${index}`
      name = `${sanitized.slice(0, 31 - end.length)}${end}`
    }
    usedNames.add(name.toLowerCase())
    return name
  }
  const addScope = (label: string, scopeRows: FeatureDeliveryRow[]) => {
    const latestSync = scopeRows.reduce(
      (latest, row) => (row.syncedAt > latest ? row.syncedAt : latest),
      ""
    )
    const summaryRows = [
      ["统计范围", label],
      [
        "审批通过日期范围",
        `${period.gte.slice(0, 10)} 至 ${formatProjectDate(projectDateMillis(period.lt)! - 1).slice(0, 10)}`
      ],
      ["特性数据最近同步时间", latestSync || "—"],
      ["统计时间（北京时间）", asOf]
    ]
    sheets.push(
      {
        name: sheetName(label, "概况"),
        summaryRows,
        header: [
          "特性类型",
          ...FEATURE_DELIVERY_STATES,
          "合计",
          ...phases.flatMap((phase) => [
            `平均${FEATURE_DELIVERY_PHASES[phase]}`,
            `${FEATURE_DELIVERY_PHASES[phase]} P90`
          ])
        ],
        rows: [...groupedRows(scopeRows, "type"), ["合计", scopeRows] as const].map(
          ([type, records]) => {
            const summary = summarizeFeatureDelivery(records)
            return [
              type,
              ...FEATURE_DELIVERY_STATES.map((state) => summary.counts[state]),
              summary.total,
              ...phases.flatMap((phase) => [
                durationCell(summary.durations[phase].mean),
                durationCell(summary.durations[phase].p90)
              ])
            ]
          }
        )
      },
      {
        name: sheetName(label, "明细"),
        summaryRows,
        header: [
          "特性编号",
          "特性名称",
          "特性类型",
          "室",
          "实施组",
          "实施组编号",
          "项目经理",
          "当前状态",
          ...phases.map((phase) => FEATURE_DELIVERY_PHASES[phase]),
          "项目编号",
          "承载项目",
          "审批通过时间",
          "项目立项时间",
          "首次发起 ST/UAT 时间",
          "首次上线时间",
          "数据说明"
        ],
        autoFilter: true,
        rows: scopeRows.map((row) => [
          row.featureCode,
          row.featureName,
          row.type,
          row.roomName,
          row.groupName,
          row.groupCode,
          row.pm,
          row.state,
          ...phases.map((phase) => durationCell(row[phase])),
          row.prjCode,
          row.prjName,
          row.approvedDate,
          row.createDate,
          row.testDate,
          row.onlineDate,
          row.issues.join("、")
        ])
      }
    )
  }
  if (!hasRoomFilter) addScope("全部", rows)
  for (const room of hasRoomFilter ? selectedRooms : rooms.keys()) {
    const roomRows = rooms.get(room) ?? []
    addScope(room, roomRows)
    if (hasRoomFilter)
      for (const [group, groupRows] of groupedRows(roomRows, "groupName"))
        addScope(`${room}-${group}`, groupRows)
  }
  sheets.push({
    name: "口径说明",
    header: ["项目", "统计口径"],
    rows: [
      ["日期和计数", "按审批通过日期筛选，含起止两天。同一特性在不同实施组分别统计。"],
      [
        "状态",
        "无项目编号或未查到项目为待立项。已有首次上线日期为已交付，已发起 ST 或 UAT 为测试中，其余为开发中。"
      ],
      ["待立项停留天数", "从审批通过到项目立项。仍待立项时算到统计时间。"],
      ["开发天数", "从项目立项到首次发起 ST/UAT，取两者较早的有效时间。仍在开发时算到统计时间。"],
      [
        "测试到上线天数",
        "从首次发起 ST/UAT 到首次上线，包含等待上线的时间。尚未上线时算到统计时间。"
      ],
      [
        "工作日",
        "按北京时间工作日计算。立项和上线按日期参与计算，同日为 0。缺日期、时间倒序或超出日历时留空。"
      ],
      [
        "均值和 P90",
        "三项耗时只用已交付记录各自的有效值，包含 0 天。P90 按从小到大排序后向上取整定位，空样本留空。"
      ]
    ]
  })
  return sheets
}
