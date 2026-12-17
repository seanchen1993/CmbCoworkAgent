import { Worker } from "node:worker_threads"
import {
  RequirementDesignSourceError, type RequirementComparison, type RequirementComparisonInput
} from "./requirement-source"
import { RequirementDiffLimit } from "./requirement-diff"

type WorkerResult =
  | { success: true; value: RequirementComparison }
  | { success: false; error: string; overBudget: boolean }

export function createRequirementComparisonWorker(entry: string) {
  let active = 0
  return (input: RequirementComparisonInput, signal: AbortSignal): Promise<RequirementComparison> => {
    signal.throwIfAborted()
    if (active >= 2) throw new RequirementDesignSourceError("BUSY", "正在比较其他设计页面，请稍后重试")
    const worker = new Worker(entry, {
      name: "design-requirement-comparison",
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: 384 }
    })
    active++
    let onAbort: () => void = () => {}
    return new Promise<RequirementComparison>((resolve, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) onAbort()
      worker.once("message", (message: WorkerResult) => {
        if (message.success) resolve(message.value)
        else reject(message.overBudget ? new RequirementDiffLimit(message.error) : new Error(message.error))
      })
      worker.on("error", error => reject((error as NodeJS.ErrnoException).code === "ERR_WORKER_OUT_OF_MEMORY"
        ? new RequirementDiffLimit("设计页面超过差异计算内存限制") : error))
      worker.once("exit", () => reject(new Error("设计差异计算提前结束")))
    }).finally(async () => {
      // Keep the abort subscription scoped to this worker even when it exits before its deadline.
      signal.removeEventListener("abort", onAbort)
      try { await worker.terminate() } finally { active-- }
    })
  }
}
