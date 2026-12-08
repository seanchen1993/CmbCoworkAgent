import type { ProjectMetricFilters, ProjectMetricGroup } from "./project-metrics"

export const DEFAULT_FEATURE_IMPL_INDEX = "devclaw_feature_impl_info"
export const FEATURE_DELIVERY_STATES = ["待立项", "开发中", "测试中", "已交付"] as const
export type FeatureDeliveryState = (typeof FEATURE_DELIVERY_STATES)[number]

export const FEATURE_DELIVERY_PHASES = {
  pendingDays: "待立项停留天数",
  developmentDays: "开发天数",
  testingDays: "测试到上线天数"
} as const
export type FeatureDeliveryPhase = keyof typeof FEATURE_DELIVERY_PHASES

export type FeatureDeliveryFilters = Pick<
  ProjectMetricFilters,
  "range" | "upperOrgLv1" | "selectedGroups" | "factRefreshKey"
>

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
  approvedDate: string
  syncedAt: string
  createDate: string
  testDate: string
  onlineDate: string
  pendingDays: number | null
  developmentDays: number | null
  testingDays: number | null
  issues: string[]
}

export interface FeatureDeliverySummary {
  counts: Record<FeatureDeliveryState, number>
  durations: Record<FeatureDeliveryPhase, { mean: number | null; p90: number | null }>
  total: number
}

export interface FeatureDeliveryPage {
  summary: FeatureDeliverySummary
  rows: FeatureDeliveryRow[]
  page: number
  pageSize: number
}

export interface FeatureDeliveryOrgOptions {
  rooms: string[]
  groups: ProjectMetricGroup[]
}
