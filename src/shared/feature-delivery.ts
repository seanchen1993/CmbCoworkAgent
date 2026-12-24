import type { ProjectMetricFilters, ProjectMetricGroup } from "./project-metrics"

export const DEFAULT_FEATURE_IMPL_INDEX = "devclaw_feature_impl_info"
export const UNCLASSIFIED_FEATURE_TYPE = "未分类"
export const FEATURE_DELIVERY_STATES = ["待立项", "开发中", "测试中", "待上线", "已交付"] as const
export const FEATURE_DELIVERY_COUNT_RULE =
  "同一特性在各实施组分别统计。组内每个项目编号各计一次，无项目编号的记录另计一次。"
export const FEATURE_DELIVERY_SAME_DAY_TEST_NOTE =
  "按北京时间，测试同日发起并结束的记录不纳入耗时统计。"
export type FeatureDeliveryState = (typeof FEATURE_DELIVERY_STATES)[number]

export const FEATURE_DELIVERY_PHASES = {
  pendingDays: "等待立项耗时",
  developmentDays: "开发耗时",
  testingDays: "测试耗时",
  releaseDays: "测试完成到上线耗时"
} as const
export type FeatureDeliveryPhase = keyof typeof FEATURE_DELIVERY_PHASES

export const FEATURE_DELIVERY_DATE_LABELS = {
  receiveFeatureTime: "收到特性时间",
  createDate: "立项日期",
  testDate: "首次发起 ST/UAT 时间",
  testEndDate: "首次 ST/UAT 结束时间",
  onlineDate: "首次上线日期"
} as const
export const FEATURE_DELIVERY_DATE_FIELDS = Object.keys(
  FEATURE_DELIVERY_DATE_LABELS
) as (keyof typeof FEATURE_DELIVERY_DATE_LABELS)[]

export type FeatureDeliveryFilters = Pick<
  ProjectMetricFilters,
  "range" | "upperOrgLv1" | "selectedGroups" | "factRefreshKey"
> & {
  featureTypes?: string[]
  detailState?: FeatureDeliveryState
  detailKeyword?: string
  detailSort?: { phase: FeatureDeliveryPhase; order: "asc" | "desc" }
}

export interface FeatureDeliveryRow {
  featureCode: string
  featureName: string
  type: string
  roomName: string
  groupName: string
  groupCode: string
  prjCode: string
  prjName: string
  pm: string
  state: FeatureDeliveryState
  receiveFeatureTime: string
  syncedAt: string
  createDate: string
  testDate: string
  testEndDate: string
  onlineDate: string
  pendingDays: number | null
  developmentDays: number | null
  testingDays: number | null
  releaseDays: number | null
  issues: string[]
}

export interface FeatureDeliveryDurationStats {
  mean: number | null
  p90: number | null
  sampleCount: number
}

export interface FeatureDeliverySummary {
  counts: Record<FeatureDeliveryState, number>
  durations: Record<FeatureDeliveryPhase, FeatureDeliveryDurationStats>
  completedDurations: Record<FeatureDeliveryPhase, FeatureDeliveryDurationStats>
  total: number
}

export interface FeatureDeliveryPage {
  summary: FeatureDeliverySummary
  featureTypes: string[]
  rows: FeatureDeliveryRow[]
  detailTotal: number
  asOf: string
  page: number
  pageSize: number
}

const PHASE_ENDPOINTS = {
  pendingDays: ["receiveFeatureTime", "createDate", "待立项"],
  developmentDays: ["createDate", "testDate", "开发中"],
  testingDays: ["testDate", "testEndDate", "测试中"],
  releaseDays: ["testEndDate", "onlineDate", "待上线"]
} as const

export function isFeatureDeliveryPhaseComplete(
  state: FeatureDeliveryState,
  phase: FeatureDeliveryPhase
): boolean {
  return (
    FEATURE_DELIVERY_STATES.indexOf(state) >
    FEATURE_DELIVERY_STATES.indexOf(PHASE_ENDPOINTS[phase][2])
  )
}

export function featureDeliveryPhaseDates(
  row: Pick<FeatureDeliveryRow, "state" | keyof typeof FEATURE_DELIVERY_DATE_LABELS>,
  phase: FeatureDeliveryPhase,
  asOf: string
) {
  const [start, end, inProgress] = PHASE_ENDPOINTS[phase]
  if (FEATURE_DELIVERY_STATES.indexOf(row.state) < FEATURE_DELIVERY_STATES.indexOf(inProgress))
    return null
  return {
    start: { label: FEATURE_DELIVERY_DATE_LABELS[start], value: row[start] },
    end:
      row.state === inProgress
        ? { label: "统计截止时间", value: asOf }
        : { label: FEATURE_DELIVERY_DATE_LABELS[end], value: row[end] }
  }
}

export interface FeatureDeliveryOrgOptions {
  rooms: string[]
  groups: ProjectMetricGroup[]
}
