import { createReadStream } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { sanitizeHistoryPathComponent } from "../agent/context-history-path"
import { isPersistedWorkflowRunShape, isValidWorkflowRunId } from "../agent/workflow/run-store"
import { isWorkflowWorktreeRecord } from "../services/git-worktree"
import { isManagedWorkspace } from "../storage-management/managed-workspace"

const managedRun = /^projects\/[^/]+\/([^/]+)\/workflows\/([^/]+)$/i
const legacyRun = /^(.+)\/\.cmbdevclaw\/workflows\/([^/]+)\/([^/]+)$/i
const projectWorkflowJson = /^projects\/.*\/workflows?\/.*\.json(?:\.bak)?$/i
const historyFields = new Set([
  "workflowName",
  "description",
  "phases",
  "currentPhase",
  "logs",
  "result",
  "error",
  "warning",
  "agents",
  "worktrees",
  "journal"
])
const agentText = new Set(["label", "phase", "promptPreview", "resultPreview", "error"])

/** Only v1 display fields can contain a retired root as historical evidence. Saved
 * scripts, resume args and ownership records retain their normal execution semantics. */
export async function validateWorkflowHistory(
  payload: string,
  name: string,
  source: string,
  hasOldRoot: (text: string) => boolean
): Promise<void> {
  const extension = /\.(json(?:\.bak)?|journal|workflow\.js)$/i.exec(name)?.[0]
  if (!extension) return
  const managed = managedRun.exec(name)
  const legacy = legacyRun.exec(name)
  const inLegacyStore = legacy && isManagedWorkspace(legacy[1])
  if (!managed && !inLegacyStore && !projectWorkflowJson.test(name)) return
  const fail = (reason: string): never => {
    throw new Error(`工作流 ${name}：${reason}`)
  }
  const threadDir = managed?.[1] ?? (inLegacyStore ? legacy[2] : undefined)
  const file = managed?.[2] ?? (inLegacyStore ? legacy[3] : undefined)
  const runId = file?.slice(0, -extension.length)
  const path = join(payload, name)
  if (/^\.(journal|workflow\.js)$/i.test(extension)) {
    if (!runId || !isValidWorkflowRunId(runId)) return
    // A journal can contain 128 MiB of model output. Check the serialized resume
    // input without materializing the complete array. Keep a normalized tail so
    // a path spanning reads (including escaped Windows separators) still matches.
    let tail = ""
    for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
      const text = tail + chunk
      if (hasOldRoot(text)) fail("脚本或恢复缓存引用旧数据目录，请先保全该工作流或更新恢复输入")
      tail = text.replace(/\\+/g, "\\").slice(-source.length)
    }
    return
  }
  const raw = await readFile(path, "utf8")
  if (!hasOldRoot(raw)) return
  if (!runId || !isValidWorkflowRunId(runId)) fail("无法确认引用旧数据目录的工作流文件归属")
  let run: unknown
  try {
    run = JSON.parse(raw)
  } catch {
    return fail("引用旧数据目录的工作流文件无法解析")
  }
  if (
    !isPersistedWorkflowRunShape(run) ||
    run.runId !== runId ||
    (managed ? sanitizeHistoryPathComponent(run.threadId) : run.threadId) !== threadDir
  ) {
    return fail("无法验证引用旧数据目录的工作流版本、状态或所属会话")
  }
  if (run.status === "running") fail("请先完成或恢复尚未结束的工作流")
  if (run.notificationDelivered !== true) fail("请先处理工作流的待送达通知")
  const checkField = (key: string, value: unknown) => {
    if (hasOldRoot(JSON.stringify(value)))
      fail(`字段 ${key} 引用旧数据目录，请先处理恢复输入或操作记录`)
  }
  for (const [key, value] of Object.entries(run)) {
    if (!historyFields.has(key)) checkField(key, value)
  }
  for (const [index, entry] of run.journal.entries()) checkField(`journal[${index}]`, entry)
  for (const agent of run.agents) {
    if (!["completed", "cached", "error"].includes(agent.status)) fail("有未结束或未知状态的子任务")
    for (const [key, value] of Object.entries(agent)) {
      if (!agentText.has(key) || typeof value !== "string") checkField(`agents.${key}`, value)
    }
  }
  for (const record of run.worktrees ?? []) {
    if (
      !isWorkflowWorktreeRecord(record) ||
      (record.status !== "merged" && record.status !== "discarded") ||
      record.cleanupPending === true ||
      record.runId !== run.runId ||
      record.threadId !== run.threadId
    ) {
      fail("请先完成或保全工作树，并确认其清理状态和归属")
    }
    for (const [key, value] of Object.entries(record)) {
      if (key !== "error" || typeof value !== "string") checkField(`worktrees.${key}`, value)
    }
  }
}
