import { join } from "node:path"
import { closeDatabase } from "../db"
import { CLEAN_MAIN_RECEIPT } from "../db/clean-main-database"
import { writeJsonAtomic } from "../storage-migration/filesystem"
import { getStorageControlDir, getStorageLocation } from "./location"
import { activeMainProof } from "./main-database-proof"

const CHECK_BUDGET_MS = 1800

/** Best-effort optimization after shutdown has drained business work. An oversized or slow
 * database uses the regular full startup check, without extending the hard exit deadline. */
export async function recordCleanMainExit(): Promise<void> {
  const location = getStorageLocation()
  const transaction = activeMainProof(location)
  if (!transaction) return
  await closeDatabase({ alreadyFlushed: true })
  const path = join(location.root, "cmbcoworkagent.sqlite")
  const { default: start } = await import("../db/clean-main-worker?nodeWorker")
  const worker = start({ name: "storage-clean-exit", workerData: { path, transaction } })
  worker.unref()
  const receipt = await new Promise<string | undefined>((done) => {
    const timer = setTimeout(() => {
      done(undefined)
      void worker.terminate().catch(() => undefined)
    }, CHECK_BUDGET_MS)
    const finish = (result?: string) => {
      clearTimeout(timer)
      done(result)
    }
    worker.once("message", (value: unknown) =>
      finish(typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined)
    )
    worker.once("error", () => finish())
    worker.once("exit", () => finish())
  })
  if (receipt) await writeJsonAtomic(join(getStorageControlDir(), CLEAN_MAIN_RECEIPT), receipt)
}
