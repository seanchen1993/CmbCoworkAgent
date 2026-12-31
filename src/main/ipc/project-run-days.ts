import type { RunAnalysisFeature, RunDayCounts } from "../../shared/project-run-analysis"

function days(field: "startedAt" | "eventTime") {
  return {
    date_histogram: {
      field,
      calendar_interval: "day",
      time_zone: "Asia/Shanghai",
      min_doc_count: 1
    }
  }
}

const writeTools = ["write_file", "edit_file"]
const namedWrite = { terms: { toolNames: writeTools } }
const recordedWrite = {
  nested: {
    path: "toolUsage",
    ignore_unmapped: true,
    score_mode: "none",
    query: {
      bool: {
        filter: [
          { terms: { "toolUsage.name": writeTools } },
          { range: { "toolUsage.count": { gt: 0 } } }
        ]
      }
    }
  }
}

export function traceDayAggs(useNested = true) {
  return {
    execution_days: days("startedAt"),
    writes: {
      filter: useNested
        ? { bool: { should: [namedWrite, recordedWrite], minimum_should_match: 1 } }
        : namedWrite,
      aggs: { days: days("startedAt") }
    }
  }
}

export const generationDays = {
  filter: {
    bool: {
      filter: [{ terms: { eventName: ["code_gen", "code_test_gen"] } }],
      must_not: [{ exists: { field: "properties.source" } }]
    }
  },
  aggs: { days: days("eventTime") }
}

// The ES key is the epoch millisecond of midnight in Asia/Shanghai.
// A write is evidence of execution, including runs whose Trace was not retained.
type Days = Map<number, boolean>

function counts(days: Days): RunDayCounts {
  let effectiveDays = 0
  for (const written of days.values()) if (written) effectiveDays++
  return { activeDays: days.size, effectiveDays }
}

/** Short-lived per project batch. Only the two counts at each level cross IPC. */
export class RunDayCollector {
  private readonly byFeature = new Map<RunAnalysisFeature, Days>()

  observe(row: RunAnalysisFeature, midnight: number, written: boolean): void {
    const days = this.byFeature.get(row) ?? new Map<number, boolean>()
    days.set(midnight, written || days.get(midnight) === true)
    this.byFeature.set(row, days)
  }

  collect(row: RunAnalysisFeature, histogram: Record<string, unknown>, written: boolean): void {
    if (!Array.isArray(histogram.buckets) || Number(histogram.sum_other_doc_count) > 0)
      throw new Error("运行天数聚合缺失或截断，请重试")
    for (const bucket of histogram.buckets) {
      if (
        !Number.isSafeInteger(bucket?.key) ||
        !Number.isSafeInteger(bucket.doc_count) ||
        bucket.doc_count <= 0
      )
        throw new Error("运行天数聚合数据无效，请重试")
      this.observe(row, bucket.key, written)
    }
  }

  finish(projectCounts: Map<string, RunDayCounts>, executedOnly: boolean): void {
    const byProject = new Map<string, Days>()
    for (const [row, days] of this.byFeature) {
      if (executedOnly && !row.executedInRange) continue
      Object.assign(row, counts(days))
      const union = byProject.get(row.projectId) ?? new Map<number, boolean>()
      for (const [day, written] of days) union.set(day, written || union.get(day) === true)
      byProject.set(row.projectId, union)
    }
    for (const [id, days] of byProject) projectCounts.set(id, counts(days))
  }
}
