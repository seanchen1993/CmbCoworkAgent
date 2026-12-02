import type { TreeManifest } from "./filesystem"
import { performStorageValidation, verifyHistoricalTrace, type ValidationRequest } from "./validate"

async function runValidation(
  request: ValidationRequest,
  signal?: AbortSignal
): Promise<boolean | void> {
  signal?.throwIfAborted()
  if (process.versions.electron && process.type === "browser") {
    const factory = await import("./validation-worker?nodeWorker")
    const worker = factory.default({
      name: "storage-migration-validation",
      workerData: request
    })
    let result: { ok: boolean; error?: string; mainHistoryConfirmed?: boolean } | undefined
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
      return result?.mainHistoryConfirmed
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

export async function preflightThreadMetadata(
  source: string,
  tree: TreeManifest,
  signal?: AbortSignal
) {
  const main = tree.files.find((entry) => entry.name === "cmbcoworkagent.sqlite")
  if (
    !main?.size ||
    tree.files.some(
      (entry) => entry.size && /^cmbcoworkagent\.sqlite-(?:wal|shm|journal)$/i.test(entry.name)
    )
  )
    return
  await runValidation({ action: "preflightThreads", source, main }, signal)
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
