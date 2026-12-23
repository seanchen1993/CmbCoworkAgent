import { formatProjectDate, projectDateMillis } from "../../shared/project-metric-calendar"
import { PROJECT_METRIC_TEAM } from "../../shared/project-metrics"
import { PROJECT_METRIC_MOCK_FEATURES, PROJECT_METRIC_MOCK_ROOMS } from "./project-metric-mock-data"

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const MOCK_FEATURE_TYPES = [
  "业务类",
  "报表类",
  "数据应用类",
  "指标类",
  "入湖类",
  "模型算法类",
  "技术类",
  "技术类特性",
  "非开发类",
  "专项类",
  "" // 缺失类型在看板中显示为「未分类」。
]

export function makeMockFeatureDeliveryFacts(now = Date.now()) {
  const today = projectDateMillis(formatProjectDate(now).slice(0, 10))!
  const dateAt = (day: number, hour: number) =>
    formatProjectDate(Math.min(day + hour * HOUR_MS, now))
  const features: Record<string, unknown>[] = []
  const projects: Record<string, unknown>[] = []

  // 当天的五个状态都可见，往前切日期也有不同批次供筛选。
  for (const age of [0, 1, 3, 7, 14, 30]) {
    const approvalDay = today - age * DAY_MS
    const dateKey = formatProjectDate(approvalDay).slice(0, 10).replaceAll("-", "")
    for (const [room, roomName] of PROJECT_METRIC_MOCK_ROOMS.entries()) {
      for (let slot = 0; slot < 10; slot++) {
        const phase = slot % 5
        const group = slot % 2
        // 同一特性由同室两个组实施，可看到不同交付状态。
        const featureNumber = slot === 1 ? 0 : slot
        const featureIndex = room * 4 + featureNumber
        const featureKey = `${dateKey}-${room + 1}-${featureNumber + 1}`
        const prjCode = phase === 0 ? null : `MOCK-P-${dateKey}-${room + 1}-${slot + 1}`
        const { featureName } =
          PROJECT_METRIC_MOCK_FEATURES[featureIndex % PROJECT_METRIC_MOCK_FEATURES.length]
        features.push({
          featureCode: `MOCK-F-${featureKey}`,
          featureName,
          type: MOCK_FEATURE_TYPES[featureIndex % MOCK_FEATURE_TYPES.length],
          featureExecuteTeam: PROJECT_METRIC_TEAM,
          featureExecuteRoom: roomName,
          featureDevGroupCode: `MOCK-G-${room + 1}-${group + 1}`,
          featureDevGroupName: group === 0 ? `示例开发组${room + 1}` : `示例交付组${room + 1}`,
          prjCode,
          approvedDate: dateAt(approvalDay, 8 + (featureNumber % 3)),
          syncedAt: formatProjectDate(now)
        })

        if (!prjCode) continue
        const created = Math.min(today, approvalDay + (slot % 3) * DAY_MS)
        const testStarted = Math.min(today, created + (1 + (slot % 4)) * DAY_MS)
        const testEnded = Math.min(today, testStarted + DAY_MS)
        const online = Math.min(today, testEnded + (1 + (slot % 3)) * DAY_MS)
        const usesSt = slot < 5
        projects.push({
          prjCode,
          prjName: `${featureName}实施项目`,
          pm: `示例负责人${room + 1}/MOCK000${room + 1}`,
          roomName,
          createDate: dateAt(created, 0),
          firstStStartDate: phase >= 2 && usesSt ? dateAt(testStarted, 13) : null,
          firstUatStartDate: phase >= 2 && !usesSt ? dateAt(testStarted, 15) : null,
          firstStEndDate: phase >= 3 && usesSt ? dateAt(testEnded, 17) : null,
          firstUatEndDate: phase >= 3 && !usesSt ? dateAt(testEnded, 17) : null,
          firstOnlineDate: phase === 4 ? dateAt(online, 0) : null
        })
      }
    }
  }
  return { features, projects }
}
