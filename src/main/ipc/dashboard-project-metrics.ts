import {
  PROJECT_METRIC_TEAM,
  PROJECT_METRIC_DEVELOPMENT_LABELS,
  matchesProjectMetricGroups,
  projectMetricGroupKey,
  type ProjectMetricGroup,
  type ProjectMetricGroupOptions,
  type ProjectMetricFilters,
  type ProjectMetricListOptions,
  type ProjectMetricDevClawSource,
  type ProjectMetricProjectItem,
  type ProjectMetricProjectsData,
  type ProjectMetricComparisonData,
  type ProjectMetricSummaryData,
  type ProjectMetricTrendData,
  type ProjectMetricTrendFilters,
  type ProjectMetricOverviewData,
  type ProjectMetricMonthlyCode,
  type ProjectMetricIndicatorExportData,
  type ProjectMetricCodeOverview,
  type ProjectMetricPeriodCode
} from "../../shared/project-metrics"
import {
  formatProjectDate,
  projectCompleteMonths,
  projectDateMillis,
  projectMonthlyPeriodLabel,
  projectRangeBounds,
  projectWorkingDays,
  PROJECT_CALENDAR_NOTE
} from "../../shared/project-metric-calendar"
import { fetchTestProjectIds } from "./project-mode-test-projects"
import { assertProjectModeResultComplete } from "./project-mode-query-scope"
import { DASHBOARD_UNCLASSIFIED_ORG, readOrgText } from "./dashboard-org-fields"
import { projectMetricGroupFilter, validateProjectMetricGroups } from "./project-metric-group-scope"
import {
  advancedProjectReason,
  projectCandidateReason,
  projectMetricSampleReasons,
  PROJECT_METRIC_SAMPLE_KEYS
} from "../../shared/project-metric-samples"
import {
  projectInPeriod,
  projectMetricComparison,
  projectMetricGroups
} from "./dashboard-project-metric-calculations"
import {
  PROJECT_METRIC_BY_KEY,
  readProjectMetricPercentileSample
} from "../../shared/project-metric-indicators"
import {
  PROJECT_METRIC_MOCK_ROOMS,
  PROJECT_METRIC_MOCK_PROJECTS,
  PROJECT_METRIC_MOCK_FEATURES,
  PROJECT_METRIC_MOCK_TELEMETRY,
  PROJECT_METRIC_MOCK_CODE,
  projectMetricMockMonthlyRecords
} from "./project-metric-mock-data"
import {
  chunkProjectMetricChatRoots,
  fetchProjectMetricChatBindings,
  projectMetricChatRootFilter,
  projectMetricChatRootKey,
  projectMetricChatRootSources,
  type ProjectMetricChatBinding
} from "./project-metric-chat-bindings"
import {
  SharedDashboardCache,
  peekCachedProjectMetricFacts,
  readCachedProjectMetricFacts
} from "./project-metric-fact-cache"
import {
  DEFAULT_FEATURE_IMPL_INDEX,
  UNCLASSIFIED_FEATURE_TYPE
} from "../../shared/feature-delivery"

type RecordValue = Record<string, unknown>
type Query = (
  index: string,
  body: RecordValue,
  options?: { timeoutMs?: number }
) => Promise<unknown>
export interface ProjectMetricDependencies {
  query: Query
  eventIndex: string
  traceIndex: string
  factIndex: string
  featureIndex?: string
  monthlyIndex?: string
  /** null 表示管理员不限室；空数组表示无可访问室。 */
  allowedRoomNames: string[] | null
  validateFactFields?: () => Promise<void>
  factGroupField?: () => Promise<string>
  codeEvidence?: (
    range: ProjectMetricFilters["range"],
    harnessIds: string[],
    rooms: string[] | null,
    groups?: ProjectMetricGroup[],
    chatBindings?: ProjectMetricChatBinding[]
  ) => Promise<ProjectMetricPeriodCode[]>
  codeStats?: (
    range: ProjectMetricFilters["range"],
    rooms: string[] | null,
    harnessIds: string[],
    groups?: ProjectMetricGroup[],
    chatBindings?: ProjectMetricChatBinding[]
  ) => Promise<ProjectMetricCodeOverview>
}
interface SnapshotProject {
  harnessProjectId: string
  prjCode: string
  adapterName: string
}
interface Snapshot {
  projects: SnapshotProject[]
  byCode: Map<string, SnapshotProject[]>
  pluginOptions: string[]
  chatByCode: Map<string, ProjectMetricChatBinding[]>
  chatBindings: ProjectMetricChatBinding[]
}
interface Hit {
  _source?: RecordValue
  sort?: unknown[]
}
interface Response {
  hits?: { hits?: Hit[]; total?: number | { value: number; relation?: string } }
  aggregations?: RecordValue
}
export const FEATURE_IMPL_SORT_FIELDS = ["featureCode", "featureDevGroupCode", "prjCode"]
const PAGE_SIZE = 500
const TERMS_BATCH_SIZE = 1000
const SNAPSHOT_CACHE_TTL_MS = 5 * 60 * 1000
const snapshotCache = new WeakMap<Query, SharedDashboardCache<SnapshotProject[]>>()
// In-flight deduplication only (ttlMs = 0): concurrent panels share one query while
// sequential requests still observe newly added/removed test project flags.
const testProjectInflight = new WeakMap<Query, SharedDashboardCache<string[]>>()
const telemetryCache = new WeakMap<Query, SharedDashboardCache<Map<string, CumulativeTelemetry>>>()
const FACT_FIELDS = [
  "pm",
  "prjCode",
  "prjName",
  "teamName",
  "phaseStatus",
  "roomName",
  "groupName",
  "bugNum",
  "kenanIssueCount",
  "kenanIssueCategoryCount",
  "notAdjustFuns",
  "createDate",
  "firstStStartDate",
  "firstStEndDate",
  "firstUatStartDate",
  "firstOnlineDate",
  "receiveFeatureTime",
  "featureCodes",
  "devWorkHours",
  "syncBatchNo",
  "syncedAt"
]
function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {}
}
function string(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}
function number(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    (typeof value === "string" && !value.trim()) ||
    typeof value === "boolean"
  )
    return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map(string).filter(Boolean))].sort() : []
}
function chunks<T>(values: T[]): T[][] {
  const result: T[][] = []
  for (let i = 0; i < values.length; i += TERMS_BATCH_SIZE)
    result.push(values.slice(i, i + TERMS_BATCH_SIZE))
  return result
}
function terms(field: string, values: string[]): RecordValue {
  return values.length
    ? {
        bool: {
          should: chunks(values).map((batch) => ({ terms: { [field]: batch } })),
          minimum_should_match: 1
        }
      }
    : { match_none: {} }
}
function failure(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}
async function query(
  deps: Pick<ProjectMetricDependencies, "query">,
  name: string,
  index: string,
  body: RecordValue
): Promise<Response> {
  console.log(
    `[Dashboard][ProjectMetrics][ES] ${name}\nindex: ${index}\ndsl: ${JSON.stringify(body)}`
  )
  const raw = (await deps.query(index, body)) as Response
  assertProjectModeResultComplete(raw)
  return raw
}
/** 项目编号是事实文档的唯一业务主键；完整分页，不受 ES from/size 窗口限制。 */
export async function facts(
  deps: Pick<ProjectMetricDependencies, "query" | "factIndex">,
  filters: RecordValue[],
  fields = FACT_FIELDS,
  index = deps.factIndex,
  key: string | string[] = "prjCode"
): Promise<RecordValue[]> {
  const result: RecordValue[] = []
  let after: unknown[] | undefined
  const cursors = new Set<string>()
  let total: number | undefined
  for (;;) {
    const raw = await query(deps, "事实完整分页", index, {
      size: PAGE_SIZE,
      track_total_hits: true,
      query: { bool: { filter: filters } },
      sort: (Array.isArray(key) ? key : [key]).map((field) => ({ [field]: "asc" })),
      _source: { includes: fields },
      ...(after ? { search_after: after } : {})
    })
    const page = raw.hits?.hits
    if (!Array.isArray(page)) throw new Error("项目事实未完整返回，请重试")
    const count = raw.hits?.total
    const countValue = typeof count === "number" ? count : count?.value
    if (
      countValue === undefined ||
      !Number.isSafeInteger(countValue) ||
      countValue < 0 ||
      (typeof count === "object" && count.relation === "gte")
    )
      throw new Error("项目事实缺少精确总数，请重试")
    if (total !== undefined && total !== countValue)
      throw new Error("项目事实正在同步，分页总数发生变化，请稍后重试")
    total = countValue
    for (const hit of page) result.push(record(hit._source))
    if (total !== undefined && result.length === total) break
    if (page.length < PAGE_SIZE) {
      if (total !== undefined && result.length !== total)
        throw new Error("项目事实分页不完整，请重试")
      break
    }
    const last = page[page.length - 1]
    after = last.sort
    if (!after?.length) throw new Error("项目事实分页缺少游标，请重试")
    const cursor = JSON.stringify(after)
    if (cursors.has(cursor)) throw new Error("项目事实分页游标重复，请重试")
    cursors.add(cursor)
  }
  return result
}

async function readSnapshotProjects(
  deps: ProjectMetricDependencies,
  refreshKey?: number
): Promise<SnapshotProject[]> {
  let shared = snapshotCache.get(deps.query)
  if (!shared) {
    shared = new SharedDashboardCache<SnapshotProject[]>({
      maxEntries: 4,
      maxEntryBytes: 16 * 1024 * 1024,
      maxTotalBytes: 32 * 1024 * 1024,
      ttlMs: SNAPSHOT_CACHE_TTL_MS,
      measureBytes: (rows) => rows.length * 192 + 64
    })
    snapshotCache.set(deps.query, shared)
  }
  const key = JSON.stringify([deps.eventIndex, refreshKey ?? 0])
  return shared.read(key, async () => {
    const snapshotProjects: SnapshotProject[] = []
    let after: RecordValue | undefined
    const cursors = new Set<string>()
    for (;;) {
      const raw = await query(deps, "精益非测试项目快照", deps.eventIndex, {
        size: 0,
        track_total_hits: false,
        query: {
          bool: {
            filter: [
              { term: { eventName: "harness.project.snapshot" } },
              { term: { "properties.projectFromLean": true } },
              { exists: { field: "properties.projectCode" } }
            ]
          }
        },
        aggs: {
          projects: {
            composite: {
              size: PAGE_SIZE,
              sources: [{ projectId: { terms: { field: "properties.projectId" } } }],
              ...(after ? { after } : {})
            },
            aggs: {
              snapshot: {
                top_hits: {
                  size: 1,
                  _source: {
                    includes: [
                      "properties.projectId",
                      "properties.projectCode",
                      "properties.adapterName"
                    ]
                  }
                }
              }
            }
          }
        }
      })
      const aggregation = record(raw.aggregations?.projects)
      if (!Array.isArray(aggregation.buckets)) throw new Error("精益项目快照未完整返回，请重试")
      for (const value of aggregation.buckets) {
        const bucket = record(value)
        const hits = record(record(bucket.snapshot).hits).hits
        if (!Array.isArray(hits) || hits.length !== 1) throw new Error("精益项目快照缺少项目事实")
        const p = record(record(record(hits[0])._source).properties)
        const harnessProjectId = string(p.projectId)
        const prjCode = string(p.projectCode)
        if (harnessProjectId && prjCode)
          snapshotProjects.push({ harnessProjectId, prjCode, adapterName: string(p.adapterName) })
      }
      if (!aggregation.buckets.length || aggregation.buckets.length < PAGE_SIZE || !aggregation.after_key)
        break
      after = record(aggregation.after_key)
      const cursor = JSON.stringify(after)
      if (!string(after.projectId) || cursors.has(cursor)) throw new Error("精益项目快照分页游标无效")
      cursors.add(cursor)
    }
    return snapshotProjects
  })
}

async function readExcludedTestProjectIds(deps: ProjectMetricDependencies): Promise<string[]> {
  let shared = testProjectInflight.get(deps.query)
  if (!shared) {
    shared = new SharedDashboardCache<string[]>({ ttlMs: 0 })
    testProjectInflight.set(deps.query, shared)
  }
  return shared.read(deps.eventIndex, () => fetchTestProjectIds(deps.eventIndex, [], deps.query))
}

/** 不限制周期或当前室，否则跨室关联会误判。分类只返回主进程内部使用。 */
async function snapshot(deps: ProjectMetricDependencies, refreshKey?: number): Promise<Snapshot> {
  // 测试标记不缓存结果，仅并发去重；项目及对话绑定在 5 分钟内复用，手动刷新按 refreshKey 立即更新。
  const [excludedIds, chatBindings, snapshotProjects] = await Promise.all([
    readExcludedTestProjectIds(deps),
    fetchProjectMetricChatBindings(deps.query, deps.eventIndex, refreshKey),
    readSnapshotProjects(deps, refreshKey)
  ])
  const excluded = new Set(excludedIds)
  const projects = snapshotProjects.filter((p) => !excluded.has(p.harnessProjectId))
  const byCode = new Map<string, SnapshotProject[]>()
  for (const p of projects) byCode.set(p.prjCode, [...(byCode.get(p.prjCode) ?? []), p])
  const chatByCode = new Map<string, ProjectMetricChatBinding[]>()
  for (const binding of chatBindings) {
    const list = chatByCode.get(binding.prjCode) ?? []
    list.push(binding)
    chatByCode.set(binding.prjCode, list)
  }
  return {
    projects,
    byCode,
    chatBindings,
    chatByCode,
    pluginOptions: strings(projects.map((p) => p.adapterName))
  }
}

export async function fetchProjectMetricTelemetryScope(
  deps: ProjectMetricDependencies,
  refreshKey?: number
) {
  const state = await snapshot(deps, refreshKey)
  return {
    harnessIds: strings(state.projects.map((p) => p.harnessProjectId)),
    chatBindings: state.chatBindings
  }
}

function bindingCount(state: Snapshot, code: string): number {
  return (state.byCode.get(code)?.length ?? 0) + (state.chatByCode.get(code)?.length ?? 0)
}

function validateFilters(filters: ProjectMetricFilters): void {
  projectRangeBounds(filters.range)
  if (
    filters.dateBasis !== undefined &&
    !["created", "developmentCompleted"].includes(filters.dateBasis)
  )
    throw new Error("项目日期口径无效")
  for (const [min, max] of [
    [filters.functionPointMin, filters.functionPointMax],
    [filters.tokenConsumptionMin, filters.tokenConsumptionMax]
  ]) {
    if (
      [min, max].some(
        (v) => v != null && (typeof v !== "number" || !Number.isFinite(v) || v < 0)
      ) ||
      (min != null && max != null && min > max)
    )
      throw new Error("项目数值筛选区间无效")
  }
  if (
    filters.upperOrgLv1 !== undefined &&
    (!Array.isArray(filters.upperOrgLv1) || filters.upperOrgLv1.some((v) => typeof v !== "string"))
  )
    throw new Error("室筛选无效")
  if (
    filters.featureTypes !== undefined &&
    (!Array.isArray(filters.featureTypes) || filters.featureTypes.some((type) => !string(type)))
  )
    throw new Error("特性类型筛选无效")
  validateProjectMetricGroups(filters.selectedGroups)
}
function roomsFor(filters: ProjectMetricFilters, deps: ProjectMetricDependencies): string[] | null {
  const requested = strings(filters.upperOrgLv1)
  if (deps.allowedRoomNames === null) return requested.length ? requested : null
  const allowed = new Set(deps.allowedRoomNames)
  return requested.length ? requested.filter((room) => allowed.has(room)) : [...allowed]
}
const PROJECT_RETENTION_FILTER = { range: { createDate: { gte: "2026-06-01 00:00:00" } } }

function organizationFilters(rooms: string[] | null): RecordValue[] {
  return [
    { term: { teamName: PROJECT_METRIC_TEAM } },
    PROJECT_RETENTION_FILTER,
    ...(rooms === null ? [] : [terms("roomName", rooms)])
  ]
}
async function projectScopeFilters(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies
): Promise<RecordValue[]> {
  const clauses = organizationFilters(roomsFor(filters, deps))
  if (filters.selectedGroups?.length) {
    const field = (await deps.factGroupField?.()) ?? "groupName"
    const groups = projectMetricGroupFilter(filters.selectedGroups, "roomName", field)
    if (groups) clauses.push(groups)
  }
  return clauses
}

function periodFilter(filters: ProjectMetricFilters, online = false): RecordValue {
  const range = projectRangeBounds(filters.range)
  if (online) return { range: { firstOnlineDate: range } }
  if (filters.dateBasis === "created") return { range: { createDate: range } }
  return {
    bool: {
      should: [
        { range: { firstStStartDate: range } },
        {
          bool: {
            must_not: [{ exists: { field: "firstStStartDate" } }],
            filter: [{ range: { firstUatStartDate: range } }]
          }
        }
      ],
      minimum_should_match: 1
    }
  }
}
async function scopedProjectFacts(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies,
  includeOnline = false
): Promise<RecordValue[]> {
  const scope = await projectScopeFilters(filters, deps)
  const period = periodFilter(filters)
  const onlineClause = {
    bool: { should: [period, periodFilter(filters, true)], minimum_should_match: 1 }
  }
  const cacheKey = (clauses: RecordValue[]) =>
    JSON.stringify([deps.factIndex, deps.allowedRoomNames, clauses, filters.factRefreshKey ?? 0])
  if (!includeOnline) {
    const superset = peekCachedProjectMetricFacts(deps.query, cacheKey([...scope, onlineClause]))
    if (superset) {
      return superset.filter((row) =>
        projectInPeriod(
          filters.dateBasis === "created"
            ? string(row.createDate) || null
            : string(row.firstStStartDate) || string(row.firstUatStartDate) || null,
          filters.range
        )
      )
    }
  }
  const clauses = [...scope, includeOnline ? onlineClause : period]
  const key = cacheKey(clauses)
  return readCachedProjectMetricFacts(deps.query, key, async () => {
    const rows = await facts(deps, clauses)
    const codes = rows.map((row) => string(row.prjCode))
    if (codes.some((code) => !code) || new Set(codes).size !== rows.length)
      throw new Error("项目事实编号缺失或重复")
    return rows
  })
}

function inAdvancedScope(item: ProjectMetricProjectItem, filters: ProjectMetricFilters): boolean {
  return advancedProjectReason(item, filters) === null
}

function parseFact(source: RecordValue, state: Snapshot): ProjectMetricProjectItem {
  const prjCode = string(source.prjCode)
  const harness = state.byCode.get(prjCode)
  const devclawSources: ProjectMetricDevClawSource[] = []
  if (harness?.length) devclawSources.push("devclaw_project")
  if (state.chatByCode.get(prjCode)?.length) devclawSources.push("devclaw_chat")
  const smart = devclawSources.length > 0
  const date = (key: string): string | null => string(source[key]) || null
  const receiveFeatureTime = date("receiveFeatureTime")
  const createDate = date("createDate")
  const st = date("firstStStartDate")
  const uat = date("firstUatStartDate")
  const fp = number(source.notAdjustFuns)
  const bug = number(source.bugNum)
  const featureCodes = strings(source.featureCodes)
  return {
    prjCode,
    pm: string(source.pm) || null,
    prjName: string(source.prjName),
    teamName: string(source.teamName),
    roomName: string(source.roomName),
    groupName:
      typeof source.groupName === "string" && readOrgText(source.groupName) ? source.groupName : "",
    phaseStatus: string(source.phaseStatus),
    developmentMode: smart ? "devclaw" : "non_devclaw",
    devclawSources,
    plugins: strings(harness?.map((p) => p.adapterName)),
    bugNum: bug,
    notAdjustFuns: fp,
    kenanIssueCount: number(source.kenanIssueCount),
    kenanIssueCategories: (Array.isArray(source.kenanIssueCategoryCount)
      ? source.kenanIssueCategoryCount
      : []
    )
      .map((v) => {
        const c = record(v)
        return { category: string(c.category), count: number(c.count) ?? 0 }
      })
      .filter((c) => c.category && c.count > 0),
    syncBatchNo: date("syncBatchNo"),
    syncedAt: date("syncedAt"),
    devWorkHours: number(source.devWorkHours),
    featureCodes,
    features: featureCodes.map((featureCode) => ({ featureCode, featureName: null })),
    createDate,
    receiveFeatureTime,
    firstStStartDate: st,
    firstStEndDate: date("firstStEndDate"),
    firstUatStartDate: uat,
    firstOnlineDate: date("firstOnlineDate"),
    testLeadDays: projectWorkingDays(createDate, st),
    uatLeadDays: projectWorkingDays(createDate, uat),
    deliveryDays: projectWorkingDays(receiveFeatureTime, date("firstOnlineDate")),
    approvalDevelopmentDays: projectWorkingDays(receiveFeatureTime, st || uat),
    approvalCreationDays: projectWorkingDays(receiveFeatureTime, createDate),
    defectDensityPer100Fp: bug !== null && fp !== null && fp > 0 ? (bug * 100) / fp : null,
    pushedAdoptedLines: smart ? 0 : null,
    totalInputTokens: smart ? 0 : null,
    totalOutputTokens: smart ? 0 : null,
    inputTokensPerAdoptedLine: null,
    outputTokensPerAdoptedLine: null,
    tokensPerAdoptedLine: null
  }
}

interface ProjectFeatureMetadata extends RecordValue {
  receiveTimesByProject: Map<string, number>
}

async function readFeatureMetadata(
  codes: string[],
  deps: ProjectMetricDependencies,
  refreshKey?: number
): Promise<Map<string, ProjectFeatureMetadata>> {
  const result = new Map<string, ProjectFeatureMetadata>()
  const index = deps.featureIndex ?? DEFAULT_FEATURE_IMPL_INDEX
  for (const batch of chunks(codes)) {
    const key = JSON.stringify(["project-feature-metadata", index, batch, refreshKey ?? 0])
    const rows = await readCachedProjectMetricFacts(deps.query, key, () =>
      facts(
        deps,
        [{ terms: { featureCode: batch } }],
        [
          "featureCode",
          "featureName",
          "type",
          "prjCode",
          "receiveFeatureTime",
          "syncBatchNo",
          "syncedAt"
        ],
        index,
        FEATURE_IMPL_SORT_FIELDS
      )
    )
    for (const row of rows) {
      const code = string(row.featureCode)
      if (!code) continue
      const previous = result.get(code)
      const latest = !previous || string(row.syncedAt) > string(previous.syncedAt) ? row : previous
      const other = latest === row ? previous : row
      const receiveTimesByProject = previous?.receiveTimesByProject ?? new Map<string, number>()
      const prjCode = string(row.prjCode)
      const receivedAt = projectDateMillis(string(row.receiveFeatureTime))
      const previousReceivedAt = receiveTimesByProject.get(prjCode)
      if (
        prjCode &&
        receivedAt !== null &&
        (previousReceivedAt === undefined || receivedAt < previousReceivedAt)
      ) {
        receiveTimesByProject.set(prjCode, receivedAt)
      }
      result.set(code, {
        ...latest,
        featureName: string(latest.featureName) || string(other?.featureName),
        receiveTimesByProject
      })
    }
  }
  return result
}

function applyProjectFeatureDetails(
  projects: ProjectMetricProjectItem[],
  metadata: Map<string, RecordValue>
): void {
  for (const project of projects) {
    const types = new Set<string>()
    project.features = project.featureCodes.map((featureCode) => {
      const feature = metadata.get(featureCode)
      if (feature) types.add(string(feature.type) || UNCLASSIFIED_FEATURE_TYPE)
      return { featureCode, featureName: string(feature?.featureName) || null }
    })
    project.featureTypes = [...types]
  }
}

async function loadProjectFeatureDetails(
  projects: ProjectMetricProjectItem[],
  deps: ProjectMetricDependencies,
  refreshKey?: number
): Promise<Map<string, ProjectFeatureMetadata>> {
  const codes = strings(projects.flatMap((project) => project.featureCodes))
  const metadata = await readFeatureMetadata(codes, deps, refreshKey)
  applyProjectFeatureDetails(projects, metadata)
  return metadata
}

async function fillProjectFeatureNames(
  selected: ProjectMetricProjectItem[],
  deps: ProjectMetricDependencies,
  warnings: string[],
  refreshKey?: number
): Promise<void> {
  if (selected.some((p) => p.featureCodes.length)) {
    try {
      await loadProjectFeatureDetails(selected, deps, refreshKey)
    } catch (error) {
      warnings.push(`特性名称暂不可用：${failure(error)}`)
    }
  }
}

/** 个人看板只读取项目事实，不额外查询项目累计 Token 或累计代码。 */
export async function fetchPersonalEfficiencyProjectContext(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies,
  detailSapId?: string,
  includeAllProjectNames = false
): Promise<{
  projects: ProjectMetricProjectItem[]
  bindings: SnapshotProject[]
  chatBindings: ProjectMetricChatBinding[]
  warnings: string[]
}> {
  validateFilters(filters)
  await deps.validateFactFields?.()
  const state = await snapshot(deps, filters.factRefreshKey)
  const raw = await scopedProjectFacts(filters, deps)
  const parsed = raw.map((source) => parseFact(source, state))
  const projects = detailSapId
    ? parsed.filter((project) => project.pm?.split("/")[1]?.trim() === detailSapId)
    : parsed
  const warnings: string[] = []
  if (detailSapId || includeAllProjectNames) await fillProjectFeatureNames(projects, deps, warnings)
  return { projects, bindings: state.projects, chatBindings: state.chatBindings, warnings }
}

type CumulativeTelemetry = { input: number; output: number; lines: number }
type CumulativeKind = "code" | "token"

function cumulativeFilters(kind: CumulativeKind): RecordValue[] {
  return kind === "token"
    ? []
    : [
        { term: { eventName: "code_adopt" } },
        { term: { "properties.pushed": true } },
        ...["adoptedLineCount", "generatedLineCount", "effectiveGeneratedLineCount"].map(
          (field) => ({
            exists: { field: `properties.${field}` }
          })
        )
      ]
}

function cumulativeAggs(kind: CumulativeKind) {
  return kind === "code"
    ? { lines: { sum: { field: "properties.adoptedLineCount" } } }
    : {
        input: { sum: { field: "totalInputTokens" } },
        output: { sum: { field: "totalOutputTokens" } }
      }
}

function readCumulative(bucket: RecordValue): CumulativeTelemetry {
  return {
    lines: number(record(bucket.lines).value) ?? 0,
    input: number(record(bucket.input).value) ?? 0,
    output: number(record(bucket.output).value) ?? 0
  }
}

async function cumulative(
  deps: ProjectMetricDependencies,
  ids: string[],
  kind: "code" | "token"
): Promise<Map<string, CumulativeTelemetry>> {
  const result = new Map<string, CumulativeTelemetry>()
  for (const batch of chunks(ids)) {
    const code = kind === "code"
    const raw = await query(
      deps,
      code ? "累计已Push采纳行数" : "累计Token",
      code ? deps.eventIndex : deps.traceIndex,
      {
        size: 0,
        query: {
          bool: {
            filter: [
              { terms: { [code ? "properties.harnessProjectId" : "harnessProjectId"]: batch } },
              ...cumulativeFilters(kind)
            ]
          }
        },
        aggs: {
          projects: {
            terms: {
              field: code ? "properties.harnessProjectId" : "harnessProjectId",
              size: batch.length
            },
            aggs: cumulativeAggs(kind)
          }
        }
      }
    )
    const aggregation = record(raw.aggregations?.projects)
    if (!Array.isArray(aggregation.buckets) || Number(aggregation.sum_other_doc_count ?? 0) > 0)
      throw new Error("项目累计遥测未完整返回")
    for (const value of aggregation.buckets) {
      const b = record(value)
      result.set(string(b.key), readCumulative(b))
    }
  }
  return result
}
async function cumulativeChat(
  deps: ProjectMetricDependencies,
  bindings: ProjectMetricChatBinding[],
  kind: CumulativeKind
): Promise<Map<string, CumulativeTelemetry>> {
  const result = new Map<string, CumulativeTelemetry>()
  const code = kind === "code"
  const prefix = code ? "properties." : ""
  const rootField = prefix + "rootThreadId"
  // Each batch has at most CHAT_ROOT_MAX_SHOULD_CLAUSES owners and PAGE_SIZE distinct (owner, root) keys.
  for (const batch of chunkProjectMetricChatRoots(bindings, undefined, PAGE_SIZE)) {
    const projects = new Map(
      batch.map((binding) => [
        projectMetricChatRootKey(binding.sapId, binding.rootThreadId),
        binding.prjCode
      ])
    )
    const raw = await query(
      deps,
      code ? "对话累计已Push采纳行数" : "对话累计Token",
      code ? deps.eventIndex : deps.traceIndex,
      {
        size: 0,
        track_total_hits: false,
        query: {
          bool: {
            filter: [projectMetricChatRootFilter(batch, rootField), ...cumulativeFilters(kind)],
            must_not: [{ exists: { field: prefix + "harnessProjectId" } }]
          }
        },
        aggs: {
          sessions: {
            composite: { size: batch.length, sources: projectMetricChatRootSources(rootField) },
            aggs: cumulativeAggs(kind)
          }
        }
      }
    )
    const buckets = record(raw.aggregations?.sessions).buckets
    if (!Array.isArray(buckets)) throw new Error("对话项目累计遥测未完整返回")
    for (const value of buckets) {
      const bucket = record(value)
      const key = record(bucket.key)
      const project = projects.get(
        projectMetricChatRootKey(string(key.sapId), string(key.rootThreadId))
      )
      if (!project) throw new Error("对话项目累计遥测缺少有效绑定")
      const totals = result.get(project) ?? { lines: 0, input: 0, output: 0 }
      const entry = readCumulative(bucket)
      totals.lines += entry.lines
      totals.input += entry.input
      totals.output += entry.output
      result.set(project, totals)
    }
  }
  return result
}

function readCachedTelemetry(
  deps: ProjectMetricDependencies,
  key: string,
  load: () => Promise<Map<string, CumulativeTelemetry>>
): Promise<Map<string, CumulativeTelemetry>> {
  let shared = telemetryCache.get(deps.query)
  if (!shared) {
    shared = new SharedDashboardCache<Map<string, CumulativeTelemetry>>({
      maxEntries: 16,
      maxEntryBytes: 8 * 1024 * 1024,
      maxTotalBytes: 24 * 1024 * 1024,
      ttlMs: 30_000,
      measureBytes: (map) => map.size * 96 + 64
    })
    telemetryCache.set(deps.query, shared)
  }
  return shared.read(key, load)
}

interface Context {
  snapshot: Snapshot
  items: ProjectMetricProjectItem[]
  warnings: string[]
}
async function context(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies,
  state?: Snapshot
): Promise<Context> {
  validateFilters(filters)
  await deps.validateFactFields?.()
  const s = state ?? (await snapshot(deps, filters.factRefreshKey))
  const raw = await scopedProjectFacts(filters, deps, true)
  const items = raw.map((source) => parseFact(source, s))
  const ids = strings(
    items.flatMap((p) => s.byCode.get(p.prjCode)?.map((h) => h.harnessProjectId) ?? [])
  )
  const chatBindings = items.flatMap((item) => s.chatByCode.get(item.prjCode) ?? [])
  const refreshKey = filters.factRefreshKey ?? 0
  const telemetry = (kind: CumulativeKind) => {
    const index = kind === "code" ? deps.eventIndex : deps.traceIndex
    return Promise.all([
      ids.length
        ? readCachedTelemetry(
            deps,
            JSON.stringify(["harness", kind, index, ids, refreshKey]),
            () => cumulative(deps, ids, kind)
          )
        : Promise.resolve(new Map<string, CumulativeTelemetry>()),
      chatBindings.length
        ? readCachedTelemetry(
            deps,
            JSON.stringify(["chat", kind, index, chatBindings, refreshKey]),
            () => cumulativeChat(deps, chatBindings, kind)
          )
        : Promise.resolve(new Map<string, CumulativeTelemetry>())
    ])
  }
  const [code, token] = await Promise.allSettled([telemetry("code"), telemetry("token")])
  const warnings = [PROJECT_CALENDAR_NOTE]
  if (code.status === "rejected") warnings.push(`代码数据不可用：${failure(code.reason)}`)
  if (token.status === "rejected") {
    if (filters.tokenConsumptionMin != null || filters.tokenConsumptionMax != null)
      throw token.reason
    warnings.push(`Token 数据不可用：${failure(token.reason)}`)
  }
  for (const item of items) {
    if (item.developmentMode !== "devclaw") continue
    const harness = s.byCode.get(item.prjCode) ?? []
    const total = (
      [byHarness, byChatProject]: [
        Map<string, CumulativeTelemetry>,
        Map<string, CumulativeTelemetry>
      ],
      field: keyof CumulativeTelemetry
    ) =>
      harness.reduce(
        (sum, binding) => sum + (byHarness.get(binding.harnessProjectId)?.[field] ?? 0),
        byChatProject.get(item.prjCode)?.[field] ?? 0
      )
    item.pushedAdoptedLines = code.status === "fulfilled" ? total(code.value, "lines") : null
    item.totalInputTokens = token.status === "fulfilled" ? total(token.value, "input") : null
    item.totalOutputTokens = token.status === "fulfilled" ? total(token.value, "output") : null
    const lines = item.pushedAdoptedLines
    if (
      lines !== null &&
      lines > 0 &&
      item.totalInputTokens !== null &&
      item.totalOutputTokens !== null
    ) {
      item.inputTokensPerAdoptedLine = item.totalInputTokens / lines
      item.outputTokensPerAdoptedLine = item.totalOutputTokens / lines
      item.tokensPerAdoptedLine = (item.totalInputTokens + item.totalOutputTokens) / lines
    }
  }
  return { snapshot: s, items, warnings }
}
function summarize(ctx: Context, filters: ProjectMetricFilters): ProjectMetricSummaryData {
  return {
    groups: projectMetricGroups(ctx.items, filters),
    pluginOptions: ctx.snapshot.pluginOptions,
    truncated: false,
    warnings: ctx.warnings
  }
}
export async function fetchProjectMetricSummary(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies
): Promise<ProjectMetricComparisonData> {
  const ctx = await context(filters, deps)
  try {
    await loadProjectFeatureDetails(ctx.items, deps, filters.factRefreshKey)
  } catch (error) {
    if (filters.featureTypes?.length) throw error
    ctx.warnings.push(`特性类型暂不可用：${failure(error)}`)
  }
  return {
    ...projectMetricComparison(ctx.items, filters),
    pluginOptions: ctx.snapshot.pluginOptions,
    featureTypeOptions: strings(ctx.items.flatMap((project) => project.featureTypes ?? [])),
    truncated: false,
    warnings: ctx.warnings
  }
}
function recentMonths(): Array<{ month: string; range: ProjectMetricFilters["range"] }> {
  const now = formatProjectDate(Date.now()).slice(0, 7)
  return Array.from({ length: 6 }, (_, i) => {
    const date = new Date(Date.UTC(+now.slice(0, 4), +now.slice(5, 7) - 7 + i, 1))
    const month = date.toISOString().slice(0, 7)
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
    return { month, range: { from: `${month}-01`, to: `${month}-${last}` } }
  })
}
export async function fetchProjectMetricTrend(
  filters: ProjectMetricTrendFilters,
  deps: ProjectMetricDependencies
): Promise<ProjectMetricTrendData> {
  const months = recentMonths()
  const ctx = await context(
    { ...filters, range: { from: months[0].range.from, to: months[5].range.to } },
    deps
  )
  if (filters.featureTypes?.length)
    await loadProjectFeatureDetails(ctx.items, deps, filters.factRefreshKey)
  return {
    months: months.map(({ month, range }) => ({
      month,
      groups: projectMetricGroups(ctx.items, { ...filters, range }, false)
    })),
    truncated: false,
    warnings: ctx.warnings
  }
}
export async function fetchProjectMetricProjects(
  filters: ProjectMetricFilters,
  options: ProjectMetricListOptions,
  deps: ProjectMetricDependencies
): Promise<ProjectMetricProjectsData> {
  validateMetricSample(options)
  if (
    options.developmentMode === "non_devclaw" &&
    !options.metricSample &&
    (filters.adapterName ||
      filters.tokenConsumptionMin != null ||
      filters.tokenConsumptionMax != null)
  )
    throw new Error("常规项目不支持插件或Token筛选")
  if (options.pageSize !== undefined && ![20, 50, 100].includes(options.pageSize))
    throw new Error("项目页大小无效")
  if (options.page !== undefined && (!Number.isSafeInteger(options.page) || options.page < 1))
    throw new Error("项目页码无效")
  const sortKeys = [
    "deliveryDays",
    "bugNum",
    "kenanIssueCount",
    "notAdjustFuns",
    "pushedAdoptedLines",
    "tokensPerAdoptedLine"
  ] as const
  if (options.sortBy && !sortKeys.includes(options.sortBy)) throw new Error("项目排序字段无效")
  if (options.sortOrder && !["asc", "desc"].includes(options.sortOrder))
    throw new Error("项目排序方向无效")
  const mode = options.developmentMode
  if (
    mode &&
    mode !== "all" &&
    mode !== "devclaw" &&
    !Object.hasOwn(PROJECT_METRIC_DEVELOPMENT_LABELS, mode)
  )
    throw new Error("项目开发方式无效")
  const ctx = await context(filters, deps)
  if (filters.featureTypes?.length)
    await loadProjectFeatureDetails(ctx.items, deps, filters.factRefreshKey)
  const selected = selectProjectMetricProjects(ctx.items, filters, options)
  if (!filters.featureTypes?.length)
    await fillProjectFeatureNames(selected.items, deps, ctx.warnings, filters.factRefreshKey)
  return { ...selected, truncated: false, warnings: ctx.warnings }
}
function validateMetricSample(options: ProjectMetricListOptions): void {
  if (
    options.metricSample !== undefined &&
    !PROJECT_METRIC_SAMPLE_KEYS.includes(options.metricSample)
  )
    throw new Error("项目指标样本筛选无效")
  if (options.percentileMetric !== undefined) {
    const indicator = PROJECT_METRIC_BY_KEY.get(options.percentileMetric)
    if (!indicator?.percentile || indicator.sample !== options.metricSample)
      throw new Error("项目分位数样本筛选无效")
  }
}
function matchesDevelopmentMode(
  project: ProjectMetricProjectItem,
  mode: ProjectMetricListOptions["developmentMode"]
): boolean {
  if (!mode || mode === "all") return true
  if (mode === "devclaw" || mode === "non_devclaw") return project.developmentMode === mode
  return project.devclawSources.includes(mode)
}

function selectProjectMetricProjects(
  items: ProjectMetricProjectItem[],
  filters: ProjectMetricFilters,
  options: ProjectMetricListOptions
): Pick<ProjectMetricProjectsData, "items" | "total" | "page" | "pageSize"> {
  const keyword = string(options.keyword).toLowerCase()
  const department = string(options.departmentKeyword).toLowerCase()
  const percentileMetric = options.percentileMetric
    ? PROJECT_METRIC_BY_KEY.get(options.percentileMetric)
    : undefined
  const selectedItems = items.filter(
    (p) =>
      (!filters.upperOrgLv1?.length || filters.upperOrgLv1.includes(p.roomName)) &&
      matchesProjectMetricGroups(p, filters.selectedGroups) &&
      (!percentileMetric || readProjectMetricPercentileSample(percentileMetric, p) !== null) &&
      (options.metricSample
        ? projectMetricSampleReasons(p, filters)[options.metricSample] === null
        : projectInPeriod(
            filters.dateBasis === "created"
              ? p.createDate
              : p.firstStStartDate || p.firstUatStartDate,
            filters.range
          ) && inAdvancedScope(p, filters)) &&
      matchesDevelopmentMode(p, options.developmentMode) &&
      (!keyword || `${p.prjCode} ${p.prjName}`.toLowerCase().includes(keyword)) &&
      (!department || `${p.roomName} ${p.groupName}`.toLowerCase().includes(department))
  )
  const key = options.sortBy ?? "deliveryDays"
  selectedItems.sort((a, b) => {
    const x = a[key],
      y = b[key]
    if (x === null && y !== null) return 1
    if (x !== null && y === null) return -1
    const difference = (x ?? 0) - (y ?? 0)
    return difference
      ? difference * (options.sortOrder === "asc" ? 1 : -1)
      : a.prjCode.localeCompare(b.prjCode)
  })
  const pageSize = options.exportAll ? Math.max(1, selectedItems.length) : (options.pageSize ?? 20)
  const page = options.exportAll ? 1 : (options.page ?? 1)
  const selected = selectedItems.slice((page - 1) * pageSize, page * pageSize)
  return { items: selected, total: selectedItems.length, page, pageSize }
}

async function featureCoverage(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies,
  s: Snapshot
) {
  await deps.validateFactFields?.()
  const raw = await scopedProjectFacts(filters, deps, false)
  const candidates = new Set(raw.flatMap((p) => strings(p.featureCodes)))
  const smart = new Set<string>()
  for (const batch of chunks([...candidates])) {
    // 只返回分类结果，不泄露其他室的事实；反查不按组织、周期收窄。
    const associated = await facts(
      deps,
      [PROJECT_RETENTION_FILTER, { terms: { featureCodes: batch } }],
      ["prjCode", "featureCodes"]
    )
    for (const p of associated)
      if (bindingCount(s, string(p.prjCode)))
        for (const code of strings(p.featureCodes)) if (candidates.has(code)) smart.add(code)
  }
  return {
    total: candidates.size,
    intelligent: smart.size,
    rate: candidates.size ? smart.size / candidates.size : null
  }
}
async function monthlyRecords(
  months: string[],
  deps: ProjectMetricDependencies,
  rooms: string[] | null
): Promise<RecordValue[]> {
  const raw = await query(
    deps,
    "组织月度入库数据",
    deps.monthlyIndex ?? "devclaw_gitee_push_info",
    {
      size: 1000,
      track_total_hits: true,
      query: {
        bool: {
          filter: [
            { term: { teamName: PROJECT_METRIC_TEAM } },
            { terms: { timeRange: months } },
            ...(rooms === null
              ? [{ terms: { orgLevel: ["team", "room"] } }]
              : [{ term: { orgLevel: "room" } }, terms("roomName", rooms)])
          ]
        }
      },
      _source: {
        includes: [
          "orgLevel",
          "teamName",
          "roomName",
          "timeRange",
          "totalPushedLines",
          "devagentIdePushedLines",
          "devagentCloudPushedLines",
          "devagentCliPushedLines",
          "updatedAt",
          "updatedBy"
        ]
      }
    }
  )
  const hits = raw.hits?.hits
  const total = raw.hits?.total
  const count = typeof total === "number" ? total : total?.value
  if (
    !hits ||
    count === undefined ||
    (typeof total === "object" && total.relation === "gte") ||
    count !== hits.length
  )
    throw new Error("月度组织数据未完整返回")
  return hits.map((hit) => record(hit._source))
}

/** 补齐仅出现在既有组织选项来源中的室，不把其他团队或未归类桶带入导出。 */
async function traceRooms(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies
): Promise<string[]> {
  const rooms = new Set<string>()
  const cursors = new Set<string>()
  let after: RecordValue | undefined
  for (;;) {
    const raw = await query(deps, "团队室选项", deps.traceIndex, {
      size: 0,
      query: {
        bool: {
          filter: [
            { term: { upperOrgLv2: PROJECT_METRIC_TEAM } },
            { range: { startedAt: { gte: filters.range.from, lte: filters.range.to } } }
          ]
        }
      },
      aggs: {
        rooms: {
          composite: {
            size: PAGE_SIZE,
            sources: [{ room: { terms: { field: "upperOrgLv1" } } }],
            ...(after ? { after } : {})
          }
        }
      }
    })
    const aggregation = record(raw.aggregations?.rooms)
    if (!Array.isArray(aggregation.buckets)) throw new Error("团队室选项未完整返回")
    for (const value of aggregation.buckets) {
      const room = readOrgText(record(record(value).key).room)
      if (room) rooms.add(room)
    }
    if (!aggregation.buckets.length || !aggregation.after_key) break
    after = record(aggregation.after_key)
    const cursor = JSON.stringify(after)
    if (!string(after.room) || cursors.has(cursor)) throw new Error("团队室选项分页游标无效")
    cursors.add(cursor)
  }
  return [...rooms]
}
function monthlyOverview(
  months: string[],
  raw: RecordValue[],
  rooms: string[] | null,
  code: ProjectMetricCodeOverview | null
): ProjectMetricMonthlyCode {
  const scopes = rooms === null ? [null] : rooms
  const selected = months.flatMap((month) =>
    scopes.map((room) => {
      const records = raw.filter(
        (p) =>
          p.timeRange === month &&
          p.orgLevel === (room === null ? "team" : "room") &&
          (room === null || p.roomName === room)
      )
      if (records.length > 1) throw new Error("同组织同月存在重复填报记录")
      return records[0]
    })
  )
  const sum = (field: string): number | null =>
    selected.length && selected.every((p) => p && number(p[field]) !== null)
      ? selected.reduce((sum, p) => sum + number(p[field])!, 0)
      : null
  const total = sum("totalPushedLines")
  const dates = selected
    .map((p) => string(p?.updatedAt))
    .filter(Boolean)
    .sort()
  const sources: ProjectMetricMonthlyCode["sources"] = [
    ["devagent-ide", sum("devagentIdePushedLines")],
    ["devagent-cloud", sum("devagentCloudPushedLines")],
    ["devagent-cli", sum("devagentCliPushedLines")],
    ["devclaw", code?.pushedAdoptedLines ?? null]
  ].map(([source, lines]) => ({
    source: source as ProjectMetricMonthlyCode["sources"][number]["source"],
    pushedLines: lines as number | null,
    rate: total !== null && total > 0 && lines !== null ? Number(lines) / total : null,
    missing: total === null || lines === null
  }))
  const complete = sources.every((source) => !source.missing)
  const cumulativeLines = complete
    ? sources.reduce((sum, source) => sum + source.pushedLines!, 0)
    : null
  return {
    month: projectMonthlyPeriodLabel(months),
    totalPushedLines: total,
    updatedAt: dates[0] || null,
    cumulative: {
      pushedLines: cumulativeLines,
      rate:
        total !== null && total > 0 && cumulativeLines !== null ? cumulativeLines / total : null,
      missing: !complete
    },
    sources
  }
}

async function overview(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies,
  s: Snapshot,
  monthly?: RecordValue[]
): Promise<ProjectMetricOverviewData> {
  const rooms = roomsFor(filters, deps)
  const months = filters.selectedGroups?.length ? [] : projectCompleteMonths(filters.range)
  const [features, code, records] = await Promise.allSettled([
    featureCoverage(filters, deps, s),
    deps.codeStats
      ? deps.codeStats(
          filters.range,
          rooms,
          strings(s.projects.map((p) => p.harnessProjectId)),
          filters.selectedGroups,
          ...(s.chatBindings.length ? ([s.chatBindings] as const) : [])
        )
      : Promise.reject(new Error("代码查询未配置")),
    months.length
      ? monthly
        ? Promise.resolve(monthly)
        : monthlyRecords(months, deps, rooms)
      : Promise.resolve([])
  ])
  const data: ProjectMetricOverviewData = {
    features: features.status === "fulfilled" ? features.value : null,
    code: code.status === "fulfilled" ? code.value : null,
    monthly: null,
    featureError: features.status === "rejected" ? failure(features.reason) : null,
    codeError: code.status === "rejected" ? failure(code.reason) : null,
    monthlyError: records.status === "rejected" ? failure(records.reason) : null
  }
  if (months.length && records.status === "fulfilled") {
    try {
      data.monthly = monthlyOverview(months, records.value, rooms, data.code)
    } catch (error) {
      data.monthlyError = failure(error)
    }
  }
  return data
}

export async function fetchProjectMetricOverview(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies
): Promise<ProjectMetricOverviewData> {
  validateFilters(filters)
  return overview(filters, deps, await snapshot(deps, filters.factRefreshKey))
}
export async function fetchProjectMetricIndicatorExport(
  filters: ProjectMetricFilters,
  deps: ProjectMetricDependencies
): Promise<ProjectMetricIndicatorExportData> {
  validateFilters(filters)
  const effectiveRooms = roomsFor(filters, deps)
  const selectedGroups =
    filters.selectedGroups?.filter(
      (group) => effectiveRooms === null || effectiveRooms.includes(group.roomName)
    ) ?? []
  const groupScoped = Boolean(filters.selectedGroups?.length)
  if (effectiveRooms?.length === 0 || (groupScoped && !selectedGroups.length))
    throw new Error("当前没有可导出的室或组")
  const wholeTeam = effectiveRooms === null && !groupScoped
  const rooms =
    effectiveRooms ?? (groupScoped ? strings(selectedGroups.map((g) => g.roomName)) : null)
  const scopedFilters = { ...filters, upperOrgLv1: rooms ?? [], selectedGroups }
  if (!deps.codeEvidence) throw new Error("周期代码项目依据查询未配置")
  const ctx = await context(scopedFilters, deps)
  if (ctx.warnings.some((w) => w.includes("不可用")))
    throw new Error("项目累计代码或Token查询失败，请重试后导出")
  const months = groupScoped ? [] : projectCompleteMonths(filters.range)
  const [monthly, roomFacts, options, periodCode] = await Promise.all([
    months.length ? monthlyRecords(months, deps, rooms) : Promise.resolve([]),
    wholeTeam
      ? facts(deps, organizationFilters(null), ["prjCode", "roomName"])
      : Promise.resolve([]),
    wholeTeam ? traceRooms(filters, deps) : Promise.resolve([]),
    deps.codeEvidence(
      filters.range,
      strings(ctx.snapshot.projects.map((p) => p.harnessProjectId)),
      rooms,
      selectedGroups,
      ...(ctx.snapshot.chatBindings.length ? ([ctx.snapshot.chatBindings] as const) : [])
    )
  ] as const)
  const projects = new Map(
    ctx.items.map((project) => [
      project.prjCode,
      {
        project,
        factAvailable: true,
        eligibleBindingCount: bindingCount(ctx.snapshot, project.prjCode)
      }
    ])
  )
  const fullRelationFeatures = strings(ctx.items.flatMap((p) => p.featureCodes))
  const addReference = (raw: RecordValue): void => {
    const code = string(raw.prjCode)
    if (!code) throw new Error("项目依据缺少企业项目编号")
    if (projects.has(code)) return
    const project = parseFact(raw, ctx.snapshot)
    project.pushedAdoptedLines = null
    project.totalInputTokens = null
    project.totalOutputTokens = null
    projects.set(code, {
      project,
      factAvailable: true,
      eligibleBindingCount: bindingCount(ctx.snapshot, code)
    })
  }
  const intelligentFeatures = new Set<string>()
  for (const batch of chunks(fullRelationFeatures)) {
    const associated = await facts(
      deps,
      [PROJECT_RETENTION_FILTER, { terms: { featureCodes: batch } }],
      wholeTeam ? FACT_FIELDS : ["prjCode", "featureCodes"]
    )
    for (const raw of associated) {
      if (wholeTeam) addReference(raw)
      if (bindingCount(ctx.snapshot, string(raw.prjCode)))
        for (const feature of strings(raw.featureCodes)) intelligentFeatures.add(feature)
    }
  }
  const byHarness = new Map(ctx.snapshot.projects.map((p) => [p.harnessProjectId, p.prjCode]))
  const groupsWithCode: ProjectMetricGroup[] = []
  const codeByProject = new Map<
    string,
    {
      roomName: string
      groupName?: string
      prjCode: string
      pushedAdoptedLines: number
      pushedEffectiveGeneratedLines: number
    }
  >()
  for (const code of periodCode) {
    const prjCode = code.prjCode ?? byHarness.get(code.harnessProjectId)
    if (!prjCode) throw new Error("周期代码依据存在无有效精益关联的项目")
    if (
      ![code.pushedAdoptedLines, code.pushedEffectiveGeneratedLines].every(
        (value) => Number.isFinite(value) && value >= 0
      )
    )
      throw new Error("周期代码项目依据行数无效")
    const roomName = readOrgText(code.roomName) ?? (wholeTeam ? "" : DASHBOARD_UNCLASSIFIED_ORG)
    const groupName =
      !wholeTeam && typeof code.groupName === "string" && readOrgText(code.groupName)
        ? code.groupName
        : undefined
    if (rooms !== null && !rooms.includes(roomName)) continue
    if (!matchesProjectMetricGroups({ roomName, groupName }, selectedGroups)) continue
    if (groupName) groupsWithCode.push({ roomName, groupName })
    if (code.hasPushedCode === false) continue
    const key = JSON.stringify([roomName, groupName, prjCode])
    const entry = codeByProject.get(key) ?? {
      roomName,
      ...(groupName === undefined ? {} : { groupName }),
      prjCode,
      pushedAdoptedLines: 0,
      pushedEffectiveGeneratedLines: 0
    }
    entry.pushedAdoptedLines += code.pushedAdoptedLines
    entry.pushedEffectiveGeneratedLines += code.pushedEffectiveGeneratedLines
    codeByProject.set(key, entry)
  }
  const missing = strings([...codeByProject.values()].map((c) => c.prjCode)).filter(
    (code) => !projects.has(code)
  )
  const referenceScope = wholeTeam
    ? [PROJECT_RETENTION_FILTER]
    : await projectScopeFilters(scopedFilters, deps)
  for (const batch of chunks(missing)) {
    const related = await facts(deps, [{ terms: { prjCode: batch } }, ...referenceScope])
    for (const raw of related) addReference(raw)
  }
  for (const code of missing)
    if (!projects.has(code))
      projects.set(code, {
        project: {
          ...parseFact({ prjCode: code }, ctx.snapshot),
          pushedAdoptedLines: null,
          totalInputTokens: null,
          totalOutputTokens: null
        },
        factAvailable: false,
        eligibleBindingCount: bindingCount(ctx.snapshot, code)
      })
  const featureProjects = new Map<string, string[]>()
  for (const { project } of projects.values())
    for (const featureCode of project.featureCodes) {
      const codes = featureProjects.get(featureCode) ?? []
      codes.push(project.prjCode)
      featureProjects.set(featureCode, codes)
    }
  const completeRelations = new Set(fullRelationFeatures)
  const projectList = [...projects.values()].sort((a, b) =>
    a.project.prjCode.localeCompare(b.project.prjCode)
  )
  const visibleProjects = wholeTeam
    ? projectList
    : projectList.filter(
        ({ project }) =>
          project.teamName === PROJECT_METRIC_TEAM &&
          rooms?.includes(project.roomName) &&
          matchesProjectMetricGroups(project, selectedGroups)
      )
  const visibleByCode = new Map(visibleProjects.map(({ project }) => [project.prjCode, project]))
  const featureCodes = strings(visibleProjects.flatMap(({ project }) => project.featureCodes))
  const featureRecords = await loadProjectFeatureDetails(
    visibleProjects.map(({ project }) => project),
    deps,
    filters.factRefreshKey
  )
  const evidence: ProjectMetricIndicatorExportData["evidence"] = {
    projects: visibleProjects,
    features: featureCodes.map((featureCode) => {
      const metadata = featureRecords.get(featureCode)
      const associated = featureProjects.get(featureCode) ?? []
      return {
        featureCode,
        featureName: string(metadata?.featureName) || null,
        syncedAt: string(metadata?.syncedAt) || null,
        syncBatchNo: string(metadata?.syncBatchNo) || null,
        classificationComplete: completeRelations.has(featureCode),
        intelligent: intelligentFeatures.has(featureCode),
        projects: associated
          .filter((code) => visibleByCode.has(code))
          .sort()
          .map((prjCode) => {
            const receivedAt = metadata?.receiveTimesByProject.get(prjCode)
            return {
              prjCode,
              receiveFeatureTime: receivedAt === undefined ? null : formatProjectDate(receivedAt)
            }
          })
      }
    }),
    code: [...codeByProject.values()]
      .sort(
        (a, b) =>
          a.roomName.localeCompare(b.roomName, "zh-CN") ||
          (a.groupName ?? "").localeCompare(b.groupName ?? "", "zh-CN") ||
          a.prjCode.localeCompare(b.prjCode)
      )
      .map((code) => ({
        ...code,
        prjName: visibleByCode.get(code.prjCode)?.prjName || null,
        projectRoomName: visibleByCode.get(code.prjCode)?.roomName || null
      })),
    monthly: monthly.map((raw) => ({
      orgLevel: raw.orgLevel as "team" | "room",
      teamName: string(raw.teamName),
      roomName: string(raw.roomName) || null,
      month: string(raw.timeRange),
      totalPushedLines: number(raw.totalPushedLines),
      devagentIdePushedLines: number(raw.devagentIdePushedLines),
      devagentCloudPushedLines: number(raw.devagentCloudPushedLines),
      devagentCliPushedLines: number(raw.devagentCliPushedLines),
      updatedAt: string(raw.updatedAt) || null,
      updatedBy: string(raw.updatedBy) || null
    }))
  }
  const exportRooms = rooms
    ? [...rooms].sort((a, b) => a.localeCompare(b, "zh-CN"))
    : strings([
        ...options,
        ...roomFacts.map((p) => p.roomName),
        ...monthly.filter((p) => p.orgLevel === "room").map((p) => p.roomName),
        ...evidence.code.map((p) => readOrgText(p.roomName))
      ])
  const completeContext = {
    ...ctx,
    items: visibleProjects.filter((p) => p.factAvailable).map((p) => p.project)
  }
  const forScope = (roomName: string | null, group?: ProjectMetricGroup) => {
    const scopeFilters = {
      ...scopedFilters,
      upperOrgLv1: roomName === null ? [] : [roomName],
      selectedGroups: group ? [group] : []
    }
    const candidates = new Set(
      completeContext.items
        .filter((p) => !projectCandidateReason(p, scopeFilters))
        .flatMap((p) => p.featureCodes)
    )
    const intelligent = [...candidates].filter((feature) => intelligentFeatures.has(feature)).length
    const lines = evidence.code.filter(
      (p) =>
        (roomName === null || p.roomName === roomName) &&
        (!group || p.groupName === group.groupName)
    )
    const pushedAdoptedLines = lines.reduce((sum, p) => sum + p.pushedAdoptedLines, 0)
    const pushedEffectiveGeneratedLines = lines.reduce(
      (sum, p) => sum + p.pushedEffectiveGeneratedLines,
      0
    )
    const code = {
      pushedAdoptedLines,
      pushedEffectiveGeneratedLines,
      pushedAdoptionRate:
        pushedEffectiveGeneratedLines > 0
          ? pushedAdoptedLines / pushedEffectiveGeneratedLines
          : null
    }
    return {
      summary: summarize(completeContext, scopeFilters),
      overview: {
        features: {
          total: candidates.size,
          intelligent,
          rate: candidates.size ? intelligent / candidates.size : null
        },
        code,
        monthly:
          months.length && !group
            ? monthlyOverview(months, monthly, roomName === null ? null : [roomName], code)
            : null,
        featureError: null,
        codeError: null,
        monthlyError: null
      }
    }
  }
  const groups = wholeTeam
    ? undefined
    : uniqueGroups(groupScoped ? selectedGroups : [...ctx.items, ...groupsWithCode])
  return {
    team: wholeTeam ? forScope(null) : null,
    rooms: groupScoped ? [] : exportRooms.map((roomName) => ({ roomName, ...forScope(roomName) })),
    groups: groups?.map((group) => ({ ...group, ...forScope(group.roomName, group) })),
    evidence,
    exportedAt: formatProjectDate(Date.now())
  }
}

function groupOptionProjectFilters(options: ProjectMetricGroupOptions): ProjectMetricFilters {
  validateFilters(options)
  if (!["month", "week", "day", "custom"].includes(options.granularity))
    throw new Error("组候选日期类型无效")
  if (options.granularity === "month") return options
  const day = 86_400_000
  return {
    ...options,
    range: {
      from: formatProjectDate(projectDateMillis(options.range.from)! - 15 * day),
      to: formatProjectDate(projectDateMillis(options.range.to)! + 15 * day)
    }
  }
}

function uniqueGroups(records: Array<{ roomName: string; groupName?: string }>): ProjectMetricGroup[] {
  const groups = new Map<string, ProjectMetricGroup>()
  for (const record of records) {
    const roomName = readOrgText(record.roomName)
    if (
      roomName &&
      roomName !== DASHBOARD_UNCLASSIFIED_ORG &&
      typeof record.groupName === "string" &&
      readOrgText(record.groupName)
    ) {
      const group = { roomName, groupName: record.groupName }
      groups.set(projectMetricGroupKey(group), group)
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      a.roomName.localeCompare(b.roomName, "zh-CN") ||
      a.groupName.trim().localeCompare(b.groupName.trim(), "zh-CN") ||
      a.groupName.localeCompare(b.groupName)
  )
}

export async function fetchProjectMetricGroupOptions(
  options: ProjectMetricGroupOptions,
  deps: ProjectMetricDependencies
): Promise<ProjectMetricGroup[]> {
  const filters = groupOptionProjectFilters(options)
  const rooms = roomsFor(filters, deps)
  if (!rooms?.length) return []
  const field = (await deps.factGroupField?.()) ?? "groupName"
  const groups: ProjectMetricGroup[] = []
  const cursors = new Set<string>()
  let after: RecordValue | undefined
  for (;;) {
    const raw = await query(deps, "项目室组候选", deps.factIndex, {
      size: 0,
      track_total_hits: false,
      query: { bool: { filter: [...organizationFilters(rooms), periodFilter(filters)] } },
      aggs: {
        groups: {
          composite: {
            size: PAGE_SIZE,
            sources: [{ room: { terms: { field: "roomName" } } }, { group: { terms: { field } } }],
            ...(after ? { after } : {})
          }
        }
      }
    })
    const page = record(raw.aggregations?.groups)
    if (!Array.isArray(page.buckets)) throw new Error("项目室组候选未完整返回")
    for (const bucket of page.buckets) {
      const key = record(record(bucket).key)
      if (typeof key.room === "string" && typeof key.group === "string")
        groups.push({ roomName: key.room, groupName: key.group })
    }
    if (!page.buckets.length || !page.after_key) return uniqueGroups(groups)
    after = record(page.after_key)
    const cursor = JSON.stringify(after)
    if (typeof after.room !== "string" || typeof after.group !== "string" || cursors.has(cursor))
      throw new Error("项目室组候选分页游标无效")
    cursors.add(cursor)
  }
}

export function makeMockProjectMetricGroupOptions(
  options: ProjectMetricGroupOptions
): ProjectMetricGroup[] {
  const filters = groupOptionProjectFilters(options)
  if (!filters.upperOrgLv1?.length) return []
  return uniqueGroups(mockItems().filter((project) => !projectCandidateReason(project, filters)))
}
function mockItems(): ProjectMetricProjectItem[] {
  const snapshot: Snapshot = {
    projects: [],
    byCode: new Map(),
    pluginOptions: ["CMBDevClaw"],
    chatBindings: [],
    chatByCode: new Map()
  }
  for (const row of PROJECT_METRIC_MOCK_TELEMETRY)
    snapshot.byCode.set(row.prjCode, [
      { harnessProjectId: `mock-${row.prjCode}`, prjCode: row.prjCode, adapterName: "CMBDevClaw" }
    ])
  const items = PROJECT_METRIC_MOCK_PROJECTS.map((fact) => {
    const project = parseFact(fact, snapshot)
    const telemetry = PROJECT_METRIC_MOCK_TELEMETRY.find((row) => row.prjCode === project.prjCode)
    if (telemetry) {
      project.totalInputTokens = telemetry.input
      project.totalOutputTokens = telemetry.output
      project.pushedAdoptedLines = telemetry.lines
      project.inputTokensPerAdoptedLine = telemetry.input / telemetry.lines
      project.outputTokensPerAdoptedLine = telemetry.output / telemetry.lines
      project.tokensPerAdoptedLine = (telemetry.input + telemetry.output) / telemetry.lines
    }
    return project
  })
  applyProjectFeatureDetails(
    items,
    new Map(PROJECT_METRIC_MOCK_FEATURES.map((feature) => [feature.featureCode, feature]))
  )
  return items
}
function mockSummary(
  items: ProjectMetricProjectItem[],
  filters: ProjectMetricFilters
): ProjectMetricSummaryData {
  return {
    groups: projectMetricGroups(items, filters),
    pluginOptions: ["CMBDevClaw"],
    truncated: false,
    warnings: [PROJECT_CALENDAR_NOTE]
  }
}
function mockCodeEvidence(
  range: ProjectMetricFilters["range"]
): ProjectMetricIndicatorExportData["evidence"]["code"] {
  return PROJECT_METRIC_MOCK_CODE.filter((event) => projectInPeriod(event.generatedAt, range)).map(
    (event) => {
      const project = PROJECT_METRIC_MOCK_PROJECTS.find((item) => item.prjCode === event.prjCode)!
      return {
        roomName: PROJECT_METRIC_MOCK_ROOMS[event.room],
        groupName: `示例开发组${event.room + 1}`,
        prjCode: event.prjCode,
        prjName: project.prjName,
        projectRoomName: project.roomName,
        pushedAdoptedLines: event.adopted,
        pushedEffectiveGeneratedLines: event.effective
      }
    }
  )
}
function mockOverview(
  filters: ProjectMetricFilters,
  items: ProjectMetricProjectItem[],
  codeEvidence: ProjectMetricIndicatorExportData["evidence"]["code"],
  monthlyRecords: ReturnType<typeof projectMetricMockMonthlyRecords>
): ProjectMetricOverviewData {
  const candidates = new Set(
    items
      .filter((project) => !projectCandidateReason(project, filters))
      .flatMap((project) => project.featureCodes)
  )
  const intelligent = new Set(
    items
      .filter((project) => project.developmentMode === "devclaw")
      .flatMap((project) => project.featureCodes)
  )
  const intelligentCount = [...candidates].filter((code) => intelligent.has(code)).length
  const selectedCode = codeEvidence.filter(
    (row) => (!filters.upperOrgLv1?.length || filters.upperOrgLv1.includes(row.roomName)) &&
      matchesProjectMetricGroups(row, filters.selectedGroups)
  )
  const pushedAdoptedLines = selectedCode.reduce((sum, row) => sum + row.pushedAdoptedLines, 0)
  const pushedEffectiveGeneratedLines = selectedCode.reduce(
    (sum, row) => sum + row.pushedEffectiveGeneratedLines,
    0
  )
  const code = {
    pushedAdoptedLines,
    pushedEffectiveGeneratedLines,
    pushedAdoptionRate: pushedEffectiveGeneratedLines
      ? pushedAdoptedLines / pushedEffectiveGeneratedLines
      : null
  }
  const months = projectCompleteMonths(filters.range)
  return {
    features: {
      total: candidates.size,
      intelligent: intelligentCount,
      rate: candidates.size ? intelligentCount / candidates.size : null
    },
    code,
    monthly: months.length && !filters.selectedGroups?.length
      ? monthlyOverview(
          months,
          monthlyRecords,
          filters.upperOrgLv1?.length ? filters.upperOrgLv1 : null,
          code
        )
      : null,
    featureError: null,
    codeError: null,
    monthlyError: null
  }
}
export function makeMockProjectMetricSummary(
  filters: ProjectMetricFilters
): ProjectMetricComparisonData {
  const items = mockItems()
  const scoped = items.filter(
    (project) =>
      !projectCandidateReason(project, filters) || !projectCandidateReason(project, filters, true)
  )
  return {
    ...projectMetricComparison(items, filters),
    pluginOptions: ["CMBDevClaw"],
    featureTypeOptions: strings(scoped.flatMap((project) => project.featureTypes ?? [])),
    truncated: false,
    warnings: [PROJECT_CALENDAR_NOTE]
  }
}
export function makeMockProjectMetricProjects(
  filters: ProjectMetricFilters,
  options: ProjectMetricListOptions = {}
): ProjectMetricProjectsData {
  validateMetricSample(options)
  return {
    ...selectProjectMetricProjects(mockItems(), filters, options),
    truncated: false,
    warnings: [PROJECT_CALENDAR_NOTE]
  }
}
export function makeMockProjectMetricTrend(
  filters: ProjectMetricTrendFilters
): ProjectMetricTrendData {
  const items = mockItems()
  return {
    months: recentMonths().map(({ month, range }) => ({
      month,
      groups: projectMetricGroups(items, { ...filters, range }, false)
    })),
    truncated: false,
    warnings: [PROJECT_CALENDAR_NOTE]
  }
}
export function makeMockProjectMetricOverview(
  filters: ProjectMetricFilters
): ProjectMetricOverviewData {
  return mockOverview(
    filters,
    mockItems(),
    mockCodeEvidence(filters.range),
    projectMetricMockMonthlyRecords(projectCompleteMonths(filters.range))
  )
}
export function makeMockProjectMetricIndicatorExport(
  filters: ProjectMetricFilters
): ProjectMetricIndicatorExportData {
  const allProjects = mockItems()
  const groups = filters.selectedGroups ?? []
  const roomNames = groups.length
    ? strings(groups.map((group) => group.roomName)).filter(
        (room) => !filters.upperOrgLv1?.length || filters.upperOrgLv1.includes(room)
      )
    : filters.upperOrgLv1?.length ? filters.upperOrgLv1 : PROJECT_METRIC_MOCK_ROOMS
  const wholeTeam = !filters.upperOrgLv1?.length && !groups.length
  const projects = allProjects.filter(
    (p) => roomNames.includes(p.roomName) && matchesProjectMetricGroups(p, groups)
  )
  const code = mockCodeEvidence(filters.range).filter(
    (row) => roomNames.includes(row.roomName) && matchesProjectMetricGroups(row, groups)
  )
  const records = groups.length ? [] : projectMetricMockMonthlyRecords(projectCompleteMonths(filters.range))
    .filter((row) => wholeTeam || (row.orgLevel === "room" && roomNames.includes(row.roomName)))
  const forScope = (rooms: string[], scopeGroups: ProjectMetricGroup[] = []) => {
    const scope = { ...filters, upperOrgLv1: rooms, selectedGroups: scopeGroups }
    return {
      summary: mockSummary(projects, scope),
      overview: mockOverview(scope, allProjects, code, records)
    }
  }
  const exportGroups = wholeTeam ? undefined : uniqueGroups(groups.length
    ? groups.filter((group) => roomNames.includes(group.roomName))
    : [
        ...projects.filter((p) => !projectCandidateReason(p, filters) || !projectCandidateReason(p, filters, true)),
        ...code.map(({ roomName, groupName }) => ({ roomName, groupName: groupName ?? "" }))
      ])
  return {
    team: wholeTeam ? forScope([]) : null,
    rooms: groups.length ? [] : roomNames.map((roomName) => ({ roomName, ...forScope([roomName]) })),
    groups: exportGroups?.map((group) => ({ ...group, ...forScope([group.roomName], [group]) })),
    evidence: {
      projects: projects.map((project) => ({
        project,
        factAvailable: true,
        eligibleBindingCount: project.developmentMode === "devclaw" ? 1 : 0
      })),
      features: PROJECT_METRIC_MOCK_FEATURES.map(
        ({ featureCode, featureName, receiveFeatureTime }) => ({
          featureCode,
          featureName,
          syncedAt: "2026-11-16 16:46:28",
          syncBatchNo: "mock-20261116",
          projects: projects
            .filter((project) => project.featureCodes.includes(featureCode))
            .map(({ prjCode }) => ({ prjCode, receiveFeatureTime })),
          intelligent: allProjects.some(
            (p) => p.developmentMode === "devclaw" && p.featureCodes.includes(featureCode)
          ),
          classificationComplete: true
        })
      ),
      code,
      monthly: records.map((row) => ({ ...row, month: row.timeRange }))
    },
    exportedAt: formatProjectDate(Date.now())
  }
}
