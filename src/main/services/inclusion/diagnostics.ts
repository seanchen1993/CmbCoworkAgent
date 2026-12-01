import { win32 } from "node:path"

export type InclusionTool = "write_file" | "edit_file" | "execute"
type DiagnosticEvent =
  | "disabled"
  | "ready"
  | "worker_unavailable"
  | "capture_skipped"
  | "capture_unconfirmed"
  | "capture_spool_failed"
  | "capture_queued"
  | "cache_failed"
  | "cache_wait_timeout"
  | "cache_cleaned"
  | "queue_recovered"
  | "queue_expired"
  | "queue_open_failed"
  | "queue_close_failed"
  | "batch_retry"
  | "batch_paused"
  | "batch_split"
  | "batch_ack"
  | "record_rejected"
  | "record_deferred"

/** Only local operational metadata belongs here. Never pass edits, requests, responses or Error objects. */
export interface DiagnosticFields {
  reason?: string
  code?: string
  tool?: InclusionTool
  file?: string
  editId?: number
  cache?: "written" | "not_needed" | "failed"
  count?: number
  firstQueueId?: number
  lastQueueId?: number
  firstReportId?: string
  queueIds?: number[]
  httpStatus?: number
  returnCode?: string
  nextLimit?: number
  retryInMs?: number
  elapsedMs?: number
  suppressed?: number
}
export interface InclusionDiagnostic {
  kind: "diagnostic"
  level: "info" | "warn"
  event: DiagnosticEvent
  fields: DiagnosticFields
}
export type InclusionLog = (
  level: InclusionDiagnostic["level"],
  event: DiagnosticEvent,
  fields?: DiagnosticFields
) => void

export function writeInclusionDiagnostic({ level, event, fields }: InclusionDiagnostic): void {
  try {
    console[level]("[InclusionRate]", event, fields)
  } catch {
    // A failing log sink must not change a tool or delivery outcome.
  }
}

export function createInclusionLog(sink = writeInclusionDiagnostic): InclusionLog {
  const bursts = new Map<string, { until: number; count: number; suppressed: number }>()
  return (level, event, fields = {}) => {
    try {
      if (
        event === "capture_skipped" ||
        event === "capture_unconfirmed" ||
        event === "capture_spool_failed" ||
        event === "cache_failed" ||
        event === "cache_wait_timeout"
      ) {
        // Keys are fixed local reasons, never file names, error text or peer-supplied codes.
        const key = event + "/" + (fields.reason ?? "")
        const now = Date.now()
        const burst = bursts.get(key)
        if (burst && now < burst.until) {
          if (++burst.count > 5) {
            burst.suppressed++
            return
          }
        } else {
          if (burst?.suppressed) fields = { ...fields, suppressed: burst.suppressed }
          bursts.set(key, { until: now + 10_000, count: 1, suppressed: 0 })
        }
      }
      sink({ kind: "diagnostic", level, event, fields })
    } catch {
      // The worker can lose its diagnostic channel during shutdown.
    }
  }
}

export const logInclusion = createInclusionLog()

export function diagnosticFile(file: string): string {
  return win32.basename(file).slice(-128).replace(/\p{C}/gu, " ")
}

const knownErrors = new Set([
  "no worktree",
  "outside worktree",
  "invalid HEAD",
  "line diff budget",
  "edit diff budget",
  "character diff budget",
  "cache size limit",
  "cache busy",
  "invalid cache",
  "unsupported cache file",
  "cache changed during read",
  "inclusion record exceeds payload limit"
])
export function diagnosticError(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return
  const e = error as NodeJS.ErrnoException & {
    errcode?: number
    killed?: boolean
    stderr?: string
    cause?: { code?: unknown }
  }
  if (e.killed || e.name === "TimeoutError") return "timeout"
  if (e.name === "AbortError") return "aborted"
  if (e instanceof SyntaxError) return "invalid_json"
  if (
    typeof e.stderr === "string" &&
    /^fatal: not a git repository \(or any (?:of the parent directories\)|parent up to mount point )/m.test(
      e.stderr
    )
  )
    return "not_a_git_repository"
  if (typeof e.errcode === "number" && Number.isInteger(e.errcode)) {
    return sqliteErrors[e.errcode & 0xff] ?? "SQLITE_" + e.errcode
  }
  if (typeof e.code === "number") return "exit_" + e.code
  const code = e.cause?.code ?? e.code
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,47}$/.test(code)) return code
  if (typeof e.message === "string" && e.message.length <= 32 && knownErrors.has(e.message))
    return e.message.toLowerCase().replaceAll(" ", "_")
  return
}
const sqliteErrors: Record<number, string> = {
  3: "SQLITE_PERM",
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  8: "SQLITE_READONLY",
  10: "SQLITE_IOERR",
  11: "SQLITE_CORRUPT",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  26: "SQLITE_NOTADB"
}

export function diagnosticReturnCode(value: unknown): string {
  if (value == null) return "missing"
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value : "invalid"
}
