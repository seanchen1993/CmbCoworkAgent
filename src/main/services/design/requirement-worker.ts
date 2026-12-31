import { parentPort, workerData } from "node:worker_threads"
import { computeRequirementComparison, type RequirementComparisonInput } from "./requirement-source"
import { RequirementDiffLimit } from "./requirement-diff"

if (!parentPort) throw new Error("设计差异计算必须在 worker 中运行")

const port = parentPort
void computeRequirementComparison(workerData as RequirementComparisonInput).then(
  value => port.postMessage({ success: true, value }),
  error => port.postMessage({ success: false, overBudget: error instanceof RequirementDiffLimit,
    error: error instanceof Error ? error.message : String(error) })
)
