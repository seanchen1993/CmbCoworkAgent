import { v7 as uuidv7 } from "uuid"
import { BoundedWorkerAdmission } from "../bounded-worker-admission"
import { markDevAgentEdit } from "./devagent-cache"
import {
  createInclusionLog,
  diagnosticError,
  diagnosticFile,
  type DiagnosticFields,
  type InclusionLog
} from "./diagnostics"
import { describeEdit, languageFor } from "./edit"
import { InclusionOutbox } from "./outbox"
import { repositoryFor } from "./repository"
import type { Generation, WorkerConfig, WorkerReply, WorkerRequest } from "./protocol"

export class InclusionProcessor {
  private readonly outbox: InclusionOutbox
  private readonly log: InclusionLog
  private readonly capacity = new BoundedWorkerAdmission(3, 32, "inclusion-rate")
  private readonly paths = new Map<string, Promise<void>>()
  private readonly decisions = new Map<number, (success: boolean) => void>()
  private stopping = false

  constructor(
    private readonly config: WorkerConfig,
    private readonly reply: (message: WorkerReply) => void,
    post: typeof fetch = fetch
  ) {
    this.log = createInclusionLog(reply)
    try {
      this.outbox = new InclusionOutbox(config.endpoint, config.dataDir, post, this.log)
    } catch (error) {
      this.log("warn", "queue_open_failed", { code: diagnosticError(error) })
      throw error
    }
    this.log("info", "ready")
  }

  receive(message: WorkerRequest): void {
    if (message.kind === "settle") {
      this.decisions.get(message.id)?.(message.success)
      return
    }
    if (message.kind === "stop") {
      this.stopping = true
      void Promise.all(this.paths.values())
        .then(() => this.outbox.close())
        .catch((error) => this.log("warn", "queue_close_failed", { code: diagnosticError(error) }))
        .finally(() => this.reply({ kind: "stopped" }))
      return
    }
    const { edit, id, tool } = message
    const tentative = tool === "edit_file"
    const details = { editId: id, tool, file: diagnosticFile(edit.filePath) }
    if (this.stopping) {
      this.reply({ kind: "done", id })
      return
    }
    let result: boolean | undefined = tentative ? undefined : true
    const cancelled = () => result === false
    const settled = tentative
      ? new Promise<boolean>((resolve) => {
          this.decisions.set(id, (success) => {
            result = success
            resolve(success)
          })
        })
      : Promise.resolve(true)
    const key = process.platform === "win32" ? edit.filePath.toLowerCase() : edit.filePath
    const previous = this.paths.get(key) ?? Promise.resolve()
    let stage = "worker_capacity"
    const task = previous
      .then(async () => {
        if (cancelled()) return
        const release = await this.capacity.acquire()
        try {
          if (cancelled()) return
          const metadata = repositoryFor(edit).catch((error) => {
            this.log("warn", "capture_skipped", {
              ...details,
              reason: "repository",
              code: diagnosticError(error)
            })
            return undefined
          })
          // Shell attribution already verified the worktree. Stage its marker while
          // Git configuration is being read, as a live DevAgent may observe the same write.
          if (!edit.repository && !(await metadata)) return
          stage = "diff"
          const { fragments, marker } = describeEdit(edit)
          const actor: Generation = {
            user_id: edit.user_id,
            user_name: edit.user_name,
            model: edit.model,
            session_id: edit.session_id,
            ...(edit.skills?.length ? { skills: edit.skills } : {})
          }
          let undo: (() => Promise<void>) | undefined
          let cache: DiagnosticFields["cache"] = "not_needed"
          try {
            if (marker && !cancelled()) {
              // File tools can stage this before the write; shells supply an observed delta afterwards.
              try {
                undo = await markDevAgentEdit(this.config.devAgentCacheDir, edit.filePath, marker)
                cache = "written"
              } catch (error) {
                cache = "failed"
                this.log("warn", "cache_failed", {
                  ...details,
                  reason: "write",
                  code: diagnosticError(error)
                })
              }
            }
            if (tentative) this.reply({ kind: "ready", id })
            if (!(await settled)) return
            const repo = await metadata
            if (!repo) return
            const language = languageFor(edit.filePath)
            stage = "queue_write"
            const receipt = this.outbox.enqueue(
              fragments.map((fragment) => ({
                ...fragment,
                ...actor,
                ...repo,
                type: "ai",
                source: "devclaw",
                ide_type: "desktop",
                ext_version: this.config.version,
                language,
                time: edit.time,
                report_id: uuidv7().replace(/-/g, "")
              }))
            )
            undo = undefined
            if (receipt) this.log("info", "capture_queued", { ...details, cache, ...receipt })
            else this.log("info", "capture_skipped", { ...details, reason: "no_added_text", cache })
          } finally {
            // Also release the marker if local persistence rejected the event.
            await undo?.().catch((error) =>
              this.log("warn", "cache_failed", {
                ...details,
                reason: "rollback",
                code: diagnosticError(error)
              })
            )
          }
        } finally {
          release()
        }
      })
      .catch((error) =>
        this.log("warn", "capture_skipped", {
          ...details,
          reason: stage,
          code: diagnosticError(error)
        })
      )
      .finally(() => {
        if (cancelled())
          this.log("info", "capture_skipped", { ...details, reason: "write_cancelled_or_failed" })
        this.decisions.delete(id)
        if (this.paths.get(key) === task) this.paths.delete(key)
        this.reply({ kind: "done", id })
      })
    this.paths.set(key, task)
  }
}
