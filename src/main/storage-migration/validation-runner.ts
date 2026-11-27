import type { TreeManifest } from "./filesystem"
import { validateDataFiles, verifyHistoricalTrace } from "./validate"

export async function validateCopiedDataset(
  source: string,
  payload: string,
  target: string,
  tree: TreeManifest,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted()
  if (process.versions.electron && process.type === "browser") {
    const factory = await import("./validation-worker?nodeWorker")
    const worker = factory.default({
      name: "storage-migration-validation",
      workerData: { source, payload, target, tree }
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
    await validateDataFiles(source, payload, target, tree)
  }
  signal?.throwIfAborted()
  // safeStorage is owned by Electron's main process and is never passed to a worker.
  await verifyHistoricalTrace(payload, tree.files)
}
