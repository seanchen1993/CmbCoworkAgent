import type { TreeManifest } from "./filesystem"
import { performStorageValidation, verifyHistoricalTrace, type ValidationRequest } from "./validate"

async function runValidation(request: ValidationRequest, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (process.versions.electron && process.type === "browser") {
    const factory = await import("./validation-worker?nodeWorker")
    const worker = factory.default({
      name: "storage-migration-validation",
      workerData: request
    })
    let result: { ok: boolean; error?: string } | undefined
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
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  } else {
    // Node-only recovery fixtures have no Electron worker loader.
    await performStorageValidation(request)
  }
  signal?.throwIfAborted()
}

export function verifyCleanupHistory(
  root: string,
  transaction: string,
  activeTransaction: string
): Promise<void> {
  return runValidation({ action: "verifyHistory", root, transaction, activeTransaction })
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
