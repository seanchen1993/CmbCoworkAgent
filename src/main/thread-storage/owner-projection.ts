import { Worker } from "node:worker_threads"
import { THREAD_INCARNATION_METADATA_KEY } from "../../shared/thread-incarnation"
import { sqliteFileLocation } from "../db/sqlite-file"

type WorkerThreads = typeof import("node:worker_threads")

interface OwnerRow {
  thread_id: string
  title: string | null
  created_at: number
  token: string | null
}

// Only the small identity projection crosses into Electron main. Legacy rows can contain
// many MiB of file history per thread. Read in one SQLite snapshot without copying that
// history to the JS heap or pinning the desktop event loop while SQLite parses it.
function projectOwnerRows(): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite")
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { parentPort, workerData } = require("node:worker_threads") as WorkerThreads
  const db = new DatabaseSync(workerData.path, { readOnly: true })
  try {
    // SQLite rejects unusually deep, otherwise valid legacy JSON. Keep the same
    // incarnation as the ordinary image reader even for those rows.
    db.function("legacy_token", (raw) => {
      if (typeof raw !== "string") return null
      try {
        const token: unknown = JSON.parse(raw)?.[workerData.key]
        return typeof token === "string" ? token : null
      } catch {
        return null
      }
    })
    const rows = db.prepare(`SELECT thread_id, ${workerData.includeTitle ? "title" : "NULL"} AS title, created_at,
      CASE WHEN json_valid(metadata) THEN (
        SELECT CASE WHEN type='text' THEN value END FROM json_each(threads.metadata)
        WHERE key=? ORDER BY id DESC LIMIT 1
      ) ELSE legacy_token(metadata) END AS token FROM threads`)
    let batch: Record<string, import("node:sqlite").SQLOutputValue>[] = []
    for (const row of rows.iterate(workerData.key)) {
      batch.push(row)
      if (batch.length === 512) {
        parentPort!.postMessage(batch)
        batch = []
      }
    }
    if (batch.length) parentPort!.postMessage(batch)
  } finally {
    db.close()
  }
}

export async function readOwnerRows(path: string, { includeTitle = true } = {}): Promise<OwnerRow[]> {
  const worker = new Worker(`(${projectOwnerRows.toString()})()`, {
    eval: true,
    name: "thread-storage-owners",
    resourceLimits: { maxOldGenerationSizeMb: 96 },
    workerData: { path: sqliteFileLocation(path), key: THREAD_INCARNATION_METADATA_KEY, includeTitle }
  })
  const rows: OwnerRow[] = []
  return new Promise((resolve, reject) => {
    worker.on("message", (batch: OwnerRow[]) => rows.push(...batch))
    worker.once("error", reject)
    worker.once("exit", (code) => {
      if (code) reject(new Error("无法读取会话索引，工作进程退出码 " + code))
      else resolve(rows)
    })
  })
}
