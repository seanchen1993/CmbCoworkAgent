import type { TreeManifest } from "./filesystem"
import { collectPreflightFiles } from "./preflight-files"
import type { WindowsStorageInspection } from "./windows-stream-inspection"
import {
  performStorageValidation,
  verifyHistoricalTrace,
  type ValidationRequest,
  type ValidationResult
} from "./validate"

async function runValidation(
  request: ValidationRequest,
  signal?: AbortSignal
): Promise<ValidationResult> {
  signal?.throwIfAborted()
  if (process.versions.electron && process.type === "browser") {
    const factory = await import("./validation-worker?nodeWorker")
    const worker = factory.default({
      name: "storage-migration-validation",
      workerData: request
    })
    let result: { ok: boolean; error?: string; value?: ValidationResult } | undefined
    const cancel = () => {
      void worker.terminate()
    }
    try {
      await new Promise<void>((done, fail) => {
        worker.once("message", (message) => {
          result = message
        })
        worker.once("error", fail)
        worker.once("exit", (code) => {
          if (signal?.aborted) fail(signal.reason)
          else if (code !== 0 || !result?.ok)
            fail(new Error(result?.error || "验证进程退出，未切换数据"))
          else done()
        })
        signal?.addEventListener("abort", cancel, { once: true })
        if (signal?.aborted) cancel()
      })
      signal?.throwIfAborted()
      return result?.value
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  } else {
    // Node-only recovery fixtures have no Electron worker loader.
    const result = await performStorageValidation(request)
    signal?.throwIfAborted()
    return result
  }
}

export async function verifyCleanupHistory(
  root: string,
  transaction: string,
  activeTransaction: string
): Promise<boolean> {
  const result = await runValidation({
    action: "verifyHistory",
    root,
    transaction,
    activeTransaction
  })
  if (typeof result !== "boolean") throw new Error("活动数据集验证结果缺失，已保留旧副本")
  return result
}

export async function preflightStorageRecords(
  source: string,
  inspection: Pick<WindowsStorageInspection, "mustPreserve">,
  signal?: AbortSignal
): Promise<string[]> {
  const { files, deferred } = await collectPreflightFiles(source, inspection, signal)
  if (!files.length) return deferred
  const result = await runValidation({ action: "preflightRecords", source, files }, signal)
  if (!Array.isArray(result)) throw new Error("业务记录预检未返回检查结果")
  return [...deferred, ...result]
}

export async function validateCopiedDataset(
  source: string,
  payload: string,
  target: string,
  tree: TreeManifest,
  transaction: string,
  previousTransaction?: string,
  signal?: AbortSignal
): Promise<void> {
  await runValidation(
    { action: "validate", source, payload, target, tree, transaction, previousTransaction },
    signal
  )
  // safeStorage is owned by Electron's main process and is never passed to a worker.
  await verifyHistoricalTrace(payload, tree.files)
}
