import {
  FEATURE_DELIVERY_COUNT_RULE,
  FEATURE_DELIVERY_DATE_FIELDS,
  FEATURE_DELIVERY_DATE_LABELS,
  FEATURE_DELIVERY_PHASES,
  FEATURE_DELIVERY_SAME_DAY_TEST_NOTE,
  FEATURE_DELIVERY_STATES,
  UNCLASSIFIED_FEATURE_TYPE,
  featureDeliveryPhaseDates,
  isFeatureDeliveryPhaseComplete,
  type FeatureDeliveryDurationStats,
  type FeatureDeliveryFilters,
  type FeatureDeliveryOrgOptions,
  type FeatureDeliveryPage,
  type FeatureDeliveryPhase,
  type FeatureDeliveryRow,
  type FeatureDeliveryState,
  type FeatureDeliverySummary
} from "../../shared/feature-delivery"
import {
  formatProjectDate,
  projectDateMillis,
  projectRangeBounds,
  projectWorkingDays
} from "../../shared/project-metric-calendar"
import { matchesProjectMetricGroups, PROJECT_METRIC_TEAM } from "../../shared/project-metrics"
import type { DashboardExcelCell, DashboardExcelSheet } from "./dashboard-excel-workbook"
import {
  facts,
  FEATURE_IMPL_SORT_FIELDS,
  type ProjectMetricDependencies
} from "./dashboard-project-metrics"
import { readCachedProjectMetricFacts } from "./project-metric-fact-cache"
import { projectMetricGroupFilter, validateProjectMetricGroups } from "./project-metric-group-scope"

const FEATURE_FIELDS = [
  ...FEATURE_IMPL_SORT_FIELDS,
  "featureName",
  "type",
  "receiveFeatureTime",
  "syncedAt",
  "featureExecuteRoom",
  "featureDevGroupName"
]
const PROJECT_FIELDS = [
  "prjCode",
  "prjName",
  "pm",
  "createDate",
  "firstStStartDate",
  "firstStEndDate",
  "firstUatStartDate",
  "firstUatEndDate",
  "firstOnlineDate"
]
const phases = Object.keys(FEATURE_DELIVERY_PHASES) as FeatureDeliveryPhase[]
type Fact = Record<string, unknown>
interface Dependencies extends Pick<
  ProjectMetricDependencies,
  "query" | "factIndex" | "allowedRoomNames"
> {
  featureIndex: string
  mockFacts?: { features: Fact[]; projects: Fact[] }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function featureType(row: Fact): string {
  return text(row.type) || UNCLASSIFIED_FEATURE_TYPE
}

function selectDetailRows(
  rows: FeatureDeliveryRow[],
  { detailState, detailKeyword, detailSort }: FeatureDeliveryFilters
) {
  const keyword = text(detailKeyword).toLowerCase()
  const matched =
    detailState || keyword
      ? rows.filter((row) => {
          if (detailState && row.state !== detailState) return false
          return (
            !keyword ||
            [row.prjCode, row.prjName, row.featureCode, row.featureName].some((value) =>
              value.toLowerCase().includes(keyword)
            )
          )
        })
      : rows
  if (!detailSort) return matched
  const { phase, order } = detailSort
  return [...matched].sort((a, b) => {
    const left = a[phase]
    const right = b[phase]
    if (left === null || right === null) return Number(left === null) - Number(right === null)
    return order === "asc" ? left - right : right - left
  })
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
  const rooms = requested.length ? selectedRooms : deps.allowedRoomNames
  const period = projectRangeBounds(filters.range)
  return {
    selectedRooms,
    rooms,
    period,
    clauses: [
      { term: { featureExecuteTeam: PROJECT_METRIC_TEAM } },
      { range: { receiveFeatureTime: period } },
      ...terms("featureExecuteRoom", rooms),
      ...(groups ? [groups] : [])
    ]
  }
}

function featureFacts(
  filters: FeatureDeliveryFilters,
  deps: Dependencies,
  { clauses, period, rooms }: ReturnType<typeof featureScope>
) {
  if (deps.mockFacts) {
    return deps.mockFacts.features.filter((row) => {
      const received = text(row.receiveFeatureTime)
      const roomName = text(row.featureExecuteRoom)
      const groupName = text(row.featureDevGroupName)
      return (
        received >= period.gte &&
        received < period.lt &&
        (rooms === null || rooms.includes(roomName)) &&
        matchesProjectMetricGroups({ roomName, groupName }, filters.selectedGroups)
      )
    })
  }
  const key = JSON.stringify([
    "feature-delivery",
    deps.featureIndex,
    clauses,
    filters.factRefreshKey
  ])
  return readCachedProjectMetricFacts(deps.query, key, () =>
    facts(deps, clauses, FEATURE_FIELDS, deps.featureIndex, FEATURE_IMPL_SORT_FIELDS)
  )
}

export async function featureDeliveryOrgOptions(
  filters: FeatureDeliveryFilters,
  deps: Dependencies
): Promise<FeatureDeliveryOrgOptions> {
  const all = { ...filters, upperOrgLv1: [], selectedGroups: [] }
  const rows = await featureFacts(all, deps, featureScope(all, deps))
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

function hasSameDayTest({
  testDate,
  testEndDate
}: Pick<FeatureDeliveryRow, "testDate" | "testEndDate">): boolean {
  return testEndDate !== "" && testDate.slice(0, 10) === testEndDate.slice(0, 10)
}

function deliveryRow(feature: Fact, project: Fact | undefined, asOf: string): FeatureDeliveryRow {
  const issues: string[] = []
  const receiveFeatureTime = normalizedDate(feature.receiveFeatureTime)
  const createDate = normalizedDate(project?.createDate, true)
  const onlineDate = normalizedDate(project?.firstOnlineDate, true)
  const stStartDate = normalizedDate(project?.firstStStartDate)
  const testDate = stStartDate || normalizedDate(project?.firstUatStartDate)
  const testEndDate = testDate
    ? normalizedDate(stStartDate ? project?.firstStEndDate : project?.firstUatEndDate)
    : ""
  let state: FeatureDeliveryState = "待立项"
  if (project) {
    if (onlineDate) state = "已交付"
    else if (testEndDate) state = "待上线"
    else if (testDate) state = "测试中"
    else state = "开发中"
  }
  const dates = {
    state,
    receiveFeatureTime,
    createDate,
    testDate,
    testEndDate,
    onlineDate
  } as const
  const phaseDays = (phase: FeatureDeliveryPhase): number | null => {
    const endpoints = featureDeliveryPhaseDates(dates, phase, asOf)
    return endpoints ? days(endpoints.start.value, endpoints.end.value, phase, issues) : null
  }
  const pendingDays = phaseDays("pendingDays")
  const developmentDays = phaseDays("developmentDays")
  const testingDays = phaseDays("testingDays")
  if (testingDays !== null && hasSameDayTest(dates)) {
    issues.push(`${FEATURE_DELIVERY_PHASES.testingDays}：${FEATURE_DELIVERY_SAME_DAY_TEST_NOTE}`)
  }

  return {
    featureCode: text(feature.featureCode),
    featureName: text(feature.featureName),
    type: featureType(feature),
    roomName: text(feature.featureExecuteRoom),
    groupName: text(feature.featureDevGroupName),
    groupCode: text(feature.featureDevGroupCode),
    prjCode: text(feature.prjCode),
    prjName: text(project?.prjName),
    pm: text(project?.pm),
    ...dates,
    syncedAt: normalizedDate(feature.syncedAt),
    pendingDays,
    developmentDays,
    testingDays,
    releaseDays: phaseDays("releaseDays"),
    issues
  }
}

function summarizeDurations(sortedValues: number[]): FeatureDeliveryDurationStats {
  const sampleCount = sortedValues.length
  return {
    mean: sampleCount ? sortedValues.reduce((sum, value) => sum + value, 0) / sampleCount : null,
    p90: sortedValues[Math.ceil(sampleCount * 0.9) - 1] ?? null,
    sampleCount
  }
}

export function summarizeFeatureDelivery(rows: FeatureDeliveryRow[]): FeatureDeliverySummary {
  const counts = { 待立项: 0, 开发中: 0, 测试中: 0, 待上线: 0, 已交付: 0 }
  const samples: Record<FeatureDeliveryPhase, { value: number; completed: boolean }[]> = {
    pendingDays: [],
    developmentDays: [],
    testingDays: [],
    releaseDays: []
  }
  for (const row of rows) {
    counts[row.state]++
    for (const phase of phases) {
      const value = row[phase]
      if (value === null || (phase === "testingDays" && hasSameDayTest(row))) continue
      samples[phase].push({ value, completed: isFeatureDeliveryPhaseComplete(row.state, phase) })
    }
  }
  const durations = {} as FeatureDeliverySummary["durations"]
  const completedDurations = {} as FeatureDeliverySummary["completedDurations"]
  for (const phase of phases) {
    const all: number[] = []
    const completed: number[] = []
    for (const sample of samples[phase].sort((a, b) => a.value - b.value)) {
      all.push(sample.value)
      if (sample.completed) completed.push(sample.value)
    }
    durations[phase] = summarizeDurations(all)
    completedDurations[phase] = summarizeDurations(completed)
  }
  return { counts, durations, completedDurations, total: rows.length }
}

async function readRelatedProjects(
  codes: string[],
  deps: Dependencies,
  refreshKey: FeatureDeliveryFilters["factRefreshKey"]
): Promise<Fact[]> {
  if (!codes.length) return []
  if (deps.mockFacts) {
    const selected = new Set(codes)
    return deps.mockFacts.projects.filter(
      (row) =>
        selected.has(text(row.prjCode)) &&
        (deps.allowedRoomNames === null || deps.allowedRoomNames.includes(text(row.roomName)))
    )
  }
  const roomFilter = terms("roomName", deps.allowedRoomNames)
  const key = JSON.stringify([
    "feature-delivery-projects",
    deps.factIndex,
    roomFilter,
    codes,
    refreshKey
  ])
  return readCachedProjectMetricFacts(deps.query, key, async () => {
    const rows: Fact[] = []
    const batchSize = 500
    for (let offset = 0; offset < codes.length; offset += batchSize) {
      const batchCodes = codes.slice(offset, offset + batchSize)
      const filters = [{ terms: { prjCode: batchCodes } }, ...roomFilter]
      for (const row of await facts(deps, filters, PROJECT_FIELDS)) rows.push(row)
    }
    return rows
  })
}

async function readReport(filters: FeatureDeliveryFilters, deps: Dependencies) {
  if (
    filters.featureTypes !== undefined &&
    (!Array.isArray(filters.featureTypes) || filters.featureTypes.some((type) => !text(type)))
  )
    throw new Error("特性类型筛选无效")
  if (filters.detailState !== undefined && !FEATURE_DELIVERY_STATES.includes(filters.detailState))
    throw new Error("特性进展筛选无效")
  if (filters.detailKeyword !== undefined && typeof filters.detailKeyword !== "string")
    throw new Error("特性明细搜索无效")
  const sort = filters.detailSort
  if (
    sort !== undefined &&
    (!sort || !phases.includes(sort.phase) || !["asc", "desc"].includes(sort.order))
  )
    throw new Error("特性明细排序无效")
  const scope = featureScope(filters, deps)
  const candidates = await featureFacts(filters, deps, scope)
  const featureTypes = [...new Set(candidates.map(featureType))].sort((a, b) =>
    a.localeCompare(b, "zh-CN")
  )
  const selectedTypes = new Set(filters.featureTypes)
  const features = selectedTypes.size
    ? candidates.filter((row) => selectedTypes.has(featureType(row)))
    : candidates
  const codes = [...new Set(features.map((row) => text(row.prjCode)).filter(Boolean))].sort()
  const projects = new Map<string, Fact>()
  for (const project of await readRelatedProjects(codes, deps, filters.factRefreshKey)) {
    const code = text(project.prjCode)
    if (!code || projects.has(code)) throw new Error("项目事实编号缺失或重复")
    projects.set(code, project)
  }
  const asOf = formatProjectDate(Date.now())
  return {
    selectedRooms: scope.selectedRooms,
    roomScope: scope.rooms,
    featureTypes,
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
  const { rows, featureTypes, asOf } = await readReport(filters, deps)
  const details = selectDetailRows(rows, filters)
  const currentPage = Math.min(page, Math.max(1, Math.ceil(details.length / pageSize)))
  const offset = (currentPage - 1) * pageSize
  return {
    summary: summarizeFeatureDelivery(rows),
    featureTypes,
    rows: details.slice(offset, offset + pageSize),
    detailTotal: details.length,
    asOf,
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
  const { rows, selectedRooms, roomScope, asOf } = await readReport(filters, deps)
  const detailKeyword = text(filters.detailKeyword)
  const hasRoomFilter = Boolean(filters.upperOrgLv1?.length)
  const selectedGroups = (filters.selectedGroups ?? []).filter(
    (group) => roomScope === null || roomScope.includes(group.roomName.trim())
  )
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
  const addScope = (label: string, scopeRows: FeatureDeliveryRow[], room?: string, group?: string) => {
    const latestSync = scopeRows.reduce(
      (latest, row) => (row.syncedAt > latest ? row.syncedAt : latest),
      ""
    )
    const summaryRows = [
      ["统计范围", label],
      [
        "收到特性日期范围",
        `${period.gte.slice(0, 10)} 至 ${formatProjectDate(projectDateMillis(period.lt)! - 1).slice(0, 10)}`
      ],
      ["特性数据最近同步时间", latestSync || "—"],
      ["统计时间（北京时间）", asOf]
    ]
    if (filters.selectedGroups?.length) {
      const labels = new Set(
        selectedGroups
          .filter(
            (item) =>
              (room === undefined || item.roomName.trim() === room) &&
              (group === undefined || item.groupName.trim() === group)
          )
          .map((item) => `${item.roomName.trim()}／${item.groupName.trim()}`)
      )
      summaryRows.push(["实施组筛选", [...labels].join("、") || "无符合条件的实施组"])
    }
    if (filters.featureTypes?.length)
      summaryRows.push(["特性类型", filters.featureTypes.join("、")])
    const detailSummaryRows = [...summaryRows]
    if (filters.detailState) detailSummaryRows.push(["特性进展", filters.detailState])
    if (detailKeyword) detailSummaryRows.push(["搜索关键词", detailKeyword])
    sheets.push(
      {
        name: sheetName(label, "概况"),
        summaryRows: [...summaryRows, ["耗时统计范围", "含进行中"]],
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
        summaryRows: detailSummaryRows,
        header: [
          "特性编号",
          "特性名称",
          "特性类型",
          "实施室",
          "实施组",
          "实施组编号",
          "项目经理",
          "当前状态",
          ...phases.map((phase) => FEATURE_DELIVERY_PHASES[phase]),
          "项目编号",
          "项目名称",
          ...FEATURE_DELIVERY_DATE_FIELDS.map((field) => FEATURE_DELIVERY_DATE_LABELS[field]),
          "数据说明"
        ],
        autoFilter: true,
        rows: selectDetailRows(scopeRows, filters).map((row) => [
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
          ...FEATURE_DELIVERY_DATE_FIELDS.map((field) => row[field]),
          row.issues.join("、")
        ])
      }
    )
  }
  if (!hasRoomFilter) addScope("全部", rows)
  for (const room of hasRoomFilter ? selectedRooms : rooms.keys()) {
    const roomRows = rooms.get(room) ?? []
    addScope(room, roomRows, room)
    if (hasRoomFilter)
      for (const [group, groupRows] of groupedRows(roomRows, "groupName"))
        addScope(`${room}-${group}`, groupRows, room, group)
  }
  sheets.push({
    name: "口径说明",
    header: ["项目", "统计口径"],
    rows: [
      ["日期和计数", `按收到特性的日期筛选，含起止两天。${FEATURE_DELIVERY_COUNT_RULE}`],
      ["筛选范围", "特性类型筛选同时作用于概况和明细。特性进展筛选和关键词搜索用于明细。"],
      ["统计时间", "进行中的耗时以本工作簿标注的统计时间为准，可能与页面统计时间不同。"],
      [
        "测试时间取值",
        "有首次 ST 发起时间时，使用首次 ST 的发起和结束时间。否则使用首次 UAT 的发起和结束时间。"
      ],
      [
        "状态",
        "无项目编号或未查到项目为待立项。有首次上线日期为已交付。尚未上线时，已记录所选测试的结束时间为待上线，已发起所选测试且没有结束时间为测试中，其余为开发中。"
      ],
      [FEATURE_DELIVERY_PHASES.pendingDays, "从实施组收到特性到项目立项。仍待立项时算到统计时间。"],
      [
        FEATURE_DELIVERY_PHASES.developmentDays,
        "从项目立项到所选测试的发起时间。仍在开发时算到统计时间。"
      ],
      [
        FEATURE_DELIVERY_PHASES.testingDays,
        `从所选测试的发起时间到同一测试的结束时间。仍在测试时算到统计时间。${FEATURE_DELIVERY_SAME_DAY_TEST_NOTE}`
      ],
      [
        FEATURE_DELIVERY_PHASES.releaseDays,
        "从所选测试的结束时间到首次上线。仍待上线时算到统计时间。"
      ],
      [
        "工作日",
        "按北京时间工作日计算。立项和上线按日期参与计算，同日为 0。缺日期、时间倒序或超出日历时留空。"
      ],
      [
        "均值和 P90",
        "每项耗时使用该阶段的有效记录，进行中算到统计时间。P90 按从小到大排序后向上取整定位，空样本留空。"
      ]
    ]
  })
  return sheets
}
