import { activeMainProof } from "../storage-management/main-database-proof"
import { getStorageLocation } from "../storage-management/location"
import { storageRootReference } from "../storage-management/root-reference"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { readFile, rename, utimes } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { openSqliteFile } from "../db/sqlite-file"
import { createInterface } from "node:readline"
import { externalReceiptBucket, verifyExternalWorkflows } from "../thread-storage/whole-move"
import { activeManagedStorageMoves } from "./managed-paths"
import { sanitizeHistoryPathComponent, workspaceHistoryKeys } from "../agent/context-history-path"
import { TraceLocalStorage } from "../agent/trace/local-storage"
import {
  findNativeSqliteRecoverySource,
  findReadableMainDatabase
} from "../db/native-sqlite-adapter"
import { sqliteDurableVariantBase } from "../utils/sqlite-durable-file"
import { normalizeWorkspacePathKey } from "../../shared/workspace-path"
import { checkOperationalConfig, migrateOperationalConfigs } from "./configuration"
import { designRecordConverter, isManagedDesignPath } from "./design-sessions"
import { migrateDesignMarketFile } from "./design-market"
import { migrateBrowserScriptLibrary } from "./browser-library"
import { isAdoptionHistoryColumn, migrateAdoptionHistory } from "./adoption-history"
import { migratePreviewSources } from "./preview-sources"
import { migrateImEventTargets } from "./im-event-targets"
import { inputAttachmentHash } from "../bots/input-files"
import { verifyPublishedHistory, markPublishedHistory } from "./history-proof"
import { migrateTurnFileHistory } from "./turn-file-history"
import { convertThreadContextField } from "./thread-context-metadata"
import {
  isManagedWorkspace,
  managedWorkspaceName as workspaceName
} from "../storage-management/managed-workspace"
import { assertDisabledHooksRemoved } from "../storage-management/windows-git-hooks"
import { convertBotWorkResult, migrateBotSkillOrigin } from "./bot-work-results"
import { convertBotSchedule, convertHarnessProjects, threadTextReferencesKnown } from "./business-records"
import { validateWorkflowHistory } from "./workflow-history"
import { migrateTrackedFiles } from "./thread-file-tracking"
import { migrateThreadHookScope } from "./thread-hook-scope"
import { parseBotFileDelivery, type BotDeliveredFile } from "../../shared/bots/file-delivery"
import { exists, isWithin, type TreeManifest, writeJsonAtomic } from "./filesystem"
import { isDatabaseKind, preflightStamp, type PreflightFile } from "./preflight-files"

const slash = (path: string) => path.replace(/\\/g, "/")
const folded = (path: string) => (process.platform === "win32" ? slash(path).toLowerCase() : path)

// These are schema fields, never arbitrary prose, serialized commands, receipts or messages.
const simplePathFields = new Set([
  "workspacePath",
  "filePath",
  "workingDirectory",
  "cwd",
  "workspace_path"
])
const sqlPlainFields = new Set([
  "workspace_path",
  "file_path",
  "file_path_key",
  "workspace_key",
  "cwd"
])
const sqlJsonFields = new Set(["threads.metadata"])
const skipArchiveFields = new Set([
  "message",
  "content_json",
  "reasoning",
  "tool_calls_json",
  "title",
  "command",
  "text"
])

function projectKey(path: string): string {
  const identity = process.platform === "win32" ? path.toLowerCase() : path
  return createHash("sha256").update(identity).digest("hex").slice(0, 12)
}

interface ReferenceMap {
  designPath(value: string, key: string): string
  hookActivationMoves(value: string): boolean
  botSkillPath(value: string): string
  coordinatorSkillPath(value: string): string
  historyPath(value: string): string
  previewPath(value: string): string | null
  path(input: string, key: string): string
  hasOldRoot(text: string): boolean
  renames: Map<string, string>
  verifySnapshot(path: string, size: number, owner?: string): void
  deliveryPath(file: BotDeliveredFile): string
  interimDeliveryPath(filePath: string, attachmentPath: string | null): string
  memories: Map<string, { gitRoot: string; id: string; newId: string }>
}

function publishedName(name: string, renames: Map<string, string>): string {
  const key = folded(name)
  for (const [before, after] of renames) {
    const prefix = folded(before)
    if (key === prefix || key.startsWith(prefix + "/")) return join(after, relative(before, name))
  }
  return name
}

// Both roots are resolved before staging. Names in the manifest use the physical spelling
// returned by readdir; the history reader additionally applies NFC to that spelling.
function projectHistoryKey(physicalPath: string): string {
  return sanitizeHistoryPathComponent(physicalPath.normalize("NFC"))
}

function referenceMap(source: string, target: string, tree: TreeManifest): ReferenceMap {
  const names = new Set([...tree.directories, ...tree.files.map((entry) => entry.name)])
  const identities = new Set([...names].map(folded))
  const directoryNames = new Map(tree.directories.map((name) => [folded(name), name]))
  const files = new Map(tree.files.map((entry) => [folded(entry.name), entry]))
  const renames = new Map<string, string>()
  const legacyRequirements = directoryNames.get("designworkbench/requirements")
  const promoteRequirements = legacyRequirements && !identities.has("requirements")
  if (promoteRequirements) renames.set(legacyRequirements, "requirements")
  const memories: ReferenceMap["memories"] = new Map()
  for (const name of tree.directories) {
    // Only these application-owned workspace families may change project identity.
    if (!workspaceName(name)) continue
    const oldPath = join(source, name)
    const newPath = promoteRequirements && isWithin(legacyRequirements, name)
      ? join(target, "requirements", relative(legacyRequirements, name))
      : join(target, name)
    const oldProject = join("projects", projectHistoryKey(oldPath))
    if (names.has(oldProject)) {
      const newProject = join("projects", projectHistoryKey(newPath))
      if (renames.has(oldProject) && renames.get(oldProject) !== newProject) {
        throw new Error("托管工作区的历史目录键发生冲突")
      }
      renames.set(oldProject, newProject)
    }
    const oldId = projectKey(oldPath),
      newId = projectKey(newPath)
    const memory = join("memory", "projects", oldId)
    if (names.has(memory)) {
      renames.set(memory, join("memory", "projects", newId))
      memories.set(memory, { gitRoot: oldPath, id: oldId, newId })
    }
  }
  // Memory index rows and metadata contain this ID. Moving just its directory loses associations.
  for (const [oldKey, newKey] of renames) {
    if (
      newKey !== oldKey &&
      (names.has(newKey) || [...renames.values()].filter((item) => item === newKey).length > 1)
    ) {
      throw new Error("目标工作区历史目录键已存在，无法确定归属")
    }
  }
  return {
    renames,
    memories,
    designPath(value, key) {
      if (key === "workspacePath") return this.path(value, key)
      if (!isAbsolute(value) || !isWithin(source, value)) return value
      const name = relative(source, value)
      return isManagedDesignPath(name, key)
        ? join(target, publishedName(name, renames))
        : this.path(value, "filePath")
    },
    hookActivationMoves(value) {
      if (!isAbsolute(value)) return false
      if (isWithin(target, value)) return true
      if (!isWithin(source, value)) return false
      const name = relative(source, value)
      return isManagedWorkspace(name) ||
        /^(?:plugins|skills|enabled-skills(?:-builtin|-custom)?)(?:\/|$)/i.test(slash(name))
    },
    botSkillPath(value) {
      if (!isAbsolute(value) || !isWithin(source, value)) return value
      const name = relative(source, value)
      // A completed task can legitimately outlive a removed skill. Exact skill registry
      // admission still checks both name and file before a future execution.
      return /^(?:skills|plugins)\/.+\/SKILL\.md$/i.test(slash(name)) ? join(target, name) : value
    },
    coordinatorSkillPath(value) {
      if (!isAbsolute(value) || !isWithin(source, value)) return value
      const name = relative(source, value)
      if (!isManagedWorkspace(name) && !/^(?:skills|plugins)(?:\/|$)/i.test(slash(name))) return value
      // A resumed coordinator can instruct its worker to open this path directly.
      if (basename(value).toLowerCase() !== "skill.md" || !files.has(folded(name))) {
        throw new Error("协调器所选技能缺少可验证的 SKILL.md 文件：" + name + "。请返回原应用重新选择技能。")
      }
      return join(target, publishedName(name, renames))
    },
    historyPath(value) {
      // Event labels can outlive the workspace or file they describe. They carry no read grant.
      if (!isAbsolute(value) || !isWithin(source, value)) return value
      const name = relative(source, value)
      return isManagedWorkspace(name) ? join(target, publishedName(name, renames)) : value
    },
    previewPath(value) {
      if (!isAbsolute(value)) return null
      if (!isWithin(source, value)) return value
      if (!files.has(folded(relative(source, value)))) return null
      return this.path(value, "filePath")
    },
    hasOldRoot: storageRootReference(source),
    verifySnapshot(path, size, owner) {
      if (!isWithin(source, path)) return
      const name = relative(source, path)
      const file = files.get(folded(name))
      const digest = basename(dirname(path)),
        workspace = dirname(dirname(dirname(path)))
      const legacy = /^bots\/workspaces\/[^/]+$/.test(slash(relative(source, workspace)))
      const importedImage =
        /^bot-image-inputs\/[a-f0-9-]{36}\/\.bot-deliveries\/[a-f0-9]{64}\/source\.(png|jpe?g|webp)$/i.test(
          slash(name)
        )
      const pinned =
        /^projects\/[^/]+\/[^/]+\/attachments\/(?:thread-[a-f0-9]{64}|work-[a-zA-Z0-9_-]+)$/.test(
          slash(relative(source, workspace))
        )
      if (
        !file ||
        file.hash !== digest ||
        file.size !== size ||
        basename(dirname(dirname(path))) !== ".bot-deliveries" ||
        !(legacy || pinned || importedImage) ||
        (owner && relative(workspace, owner))
      ) {
        throw new Error("托管附件的回执、归属或内容摘要不匹配")
      }
    },
    interimDeliveryPath(filePath, attachmentPath) {
      if (!attachmentPath) return this.path(filePath, "filePath")
      const saved = files.get(folded(relative(source, attachmentPath)))
      if (!saved && (!isWithin(source, filePath) || identities.has(folded(relative(source, filePath))))) {
        return this.path(filePath, "filePath")
      }
      const size = saved?.size ?? externalReceiptBucket(source, attachmentPath)?.size
      if (size === undefined) return this.path(filePath, "filePath")
      return this.deliveryPath({
        filePath,
        attachmentPath,
        name: basename(filePath),
        size
      })
    },
    deliveryPath(file) {
      if (file.attachmentPath)
        this.verifySnapshot(file.attachmentPath, file.size, file.attachmentRoot)
      const name = relative(source, file.filePath)
      if (
        !file.attachmentPath ||
        !isWithin(source, file.filePath) ||
        identities.has(folded(name)) ||
        !workspaceName(name)
      ) {
        return this.path(file.filePath, "filePath")
      }
      if (!isWithin(source, file.attachmentPath)) {
        const proof = externalReceiptBucket(source, file.attachmentPath, file.size, file.attachmentRoot)
        if (!proof) return this.path(file.filePath, "filePath")
        for (let dir = dirname(file.filePath); isWithin(source, dir) && relative(source, dir); dir = dirname(dir)) {
          const original = directoryNames.get(folded(relative(source, dir)))
          if (original && workspaceHistoryKeys(join(source, original), activeManagedStorageMoves()).includes(proof.bucket)) {
            return join(target, publishedName(name, renames))
          }
        }
        throw new Error("外置附件的固定回执无法证明已删除原件的工作区归属")
      }
      const owner = dirname(dirname(dirname(file.attachmentPath)))
      const ownerName = slash(relative(source, owner))
      if (workspaceName(ownerName) === folded(ownerName) && isWithin(owner, file.filePath))
        return join(target, publishedName(name, renames))
      const bucket = /^projects\/([^/]+)\/[^/]+\/attachments\//.exec(ownerName)?.[1]
      if (bucket) {
        for (
          let dir = dirname(file.filePath);
          isWithin(source, dir) && relative(source, dir);
          dir = dirname(dir)
        ) {
          const physicalName = directoryNames.get(folded(relative(source, dir)))
          if (
            physicalName &&
            projectHistoryKey(join(source, physicalName)) === bucket &&
            renames.has(join("projects", bucket))
          ) {
            // The old spelling identifies this output. Only the retained snapshot grants file access.
            return join(target, publishedName(name, renames))
          }
        }
      }
      throw new Error("原交付文件已删除，保留快照未能证明所属工作区")
    },
    path(value, key) {
      if (!isAbsolute(value) || !isWithin(source, value)) return value
      const oldName = relative(source, value)
      const workspace = /workspace|^cwd$|^workDir$|^workingDirectory$|^gitRoot$/i.test(key)
      const owned = isManagedWorkspace(oldName)
      if (
        !owned &&
        key !== "installedPluginPath" &&
        !(key === "inputSnapshot" && /^bot-image-inputs\//.test(slash(oldName))) &&
        (workspace ||
          !/^(?:projects|memory|subagent-transcript-content|traces)(?:\/|$)/.test(slash(oldName)))
      ) {
        // Users can place their own checkout inside the old home. Its name and files remain
        // external to application ownership even though the storage tree contains a copy.
        return value
      }
      if (!identities.has(folded(oldName))) {
        throw new Error("历史托管路径缺少可验证的文件或目录（" + key + "）")
      }
      const newPath = join(target, publishedName(oldName, renames))
      return key.endsWith("_key") ? normalizeWorkspacePathKey(newPath) : newPath
    }
  }
}

export function publishedNameResolver(
  source: string,
  target: string,
  tree: TreeManifest
): (name: string) => string {
  const { renames } = referenceMap(source, target, tree)
  return (name) => publishedName(name, renames)
}

// Cap both memory and the size of the recovery dialog. Never include metadata values.
class UnsupportedThreadFields {
  private names = new Set<string>()
  private omitted = false

  add(key: string): void {
    if (
      key.length <= 64 &&
      /^[\p{L}\p{N}_.$-]+$/u.test(key) &&
      (this.names.size < 12 || this.names.has(key))
    )
      this.names.add(key)
    else this.omitted = true
  }

  message(): string | undefined {
    if (!this.names.size && !this.omitted) return
    const names = [...this.names].sort()
    if (this.omitted) names.push("其他字段（已省略）")
    return "会话元数据含尚未识别的托管路径字段：" + names.join("、")
  }
}

type ThreadReferences = ReferenceMap | Pick<ReferenceMap, "hasOldRoot">

function convertThreadField(
  record: Record<string, unknown>,
  key: string,
  value: unknown,
  hasSource: boolean,
  refs: ThreadReferences,
  unsupported: UnsupportedThreadFields
): boolean {
  let next: unknown
  if (key === "hookScope") {
    next = migrateThreadHookScope(value, refs)
  } else {
    if (!hasSource) return false
    const contextChanged = convertThreadContextField(record, key, refs)
    if (contextChanged !== undefined) return contextChanged
    if (key === "title" && typeof value === "string") return false
    const knownText = threadTextReferencesKnown(key, value, refs.hasOldRoot)
    if (knownText !== undefined) {
      if (!knownText) unsupported.add(key)
      return false
    }
    if (key === "llmModifiedFiles" || key === "llmRecentlyRevertedFiles" || key === "llmFileHistory") {
      next = migrateTrackedFiles(key, value, refs)
    } else if (typeof value === "string" && simplePathFields.has(key)) {
      if (!("path" in refs)) return false
      next = refs.path(value, key)
    } else {
      if (refs.hasOldRoot(JSON.stringify([key, value]))) unsupported.add(key)
      return false
    }
  }
  if (next === value) return false
  record[key] = next
  return true
}

function convertThreadMetadata(
  raw: string,
  refs: ThreadReferences,
  unsupported: UnsupportedThreadFields,
  collectIssue?: (error: unknown) => void
): string {
  const hasSource = refs.hasOldRoot(raw)
  if (!("path" in refs) && !hasSource) return raw
  // A stale grant can name only the future destination (e.g. after moving back).
  // The unit separator in a persisted six-part key is escaped in the outer JSON.
  if (!hasSource && !raw.includes('"hookScope"') && !/\\u001f/i.test(raw)) return raw
  let record: Record<string, unknown>
  try {
    record = JSON.parse(raw)
  } catch (error) {
    if (hasSource) throw error
    return raw
  }
  let modified = false
  for (const [key, value] of Object.entries(record)) {
    try {
      if (convertThreadField(record, key, value, hasSource, refs, unsupported)) modified = true
    } catch (error) {
      if (!collectIssue) throw error
      collectIssue(error)
    }
  }
  return modified ? JSON.stringify(record) : raw
}

function quoteIdentifier(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"'
}

function convertDeliveryFiles(files: BotDeliveredFile[], refs: ReferenceMap): BotDeliveredFile[] {
  return files.map((file) => {
    return {
      ...file,
      filePath: refs.deliveryPath(file),
      ...(file.attachmentPath
        ? { attachmentPath: refs.path(file.attachmentPath, "attachmentPath") }
        : {}),
      ...(file.attachmentRoot
        ? { attachmentRoot: refs.path(file.attachmentRoot, "attachmentRoot") }
        : {})
    }
  })
}

function convertBotWorkspace(
  workspace: { kind?: string; path?: string },
  refs: ReferenceMap
): void {
  if (
    !workspace ||
    !["default", "directory", "project"].includes(workspace.kind ?? "") ||
    typeof workspace.path !== "string"
  ) {
    throw new Error("Bot 工作区类型或路径无效")
  }
  workspace.path = refs.path(workspace.path, "workspacePath")
}

function convertBotField(field: string, raw: string, refs: ReferenceMap): string {
  if (field === "bot_input_files.payload" || field === "bot_group_image_inputs.payload") {
    const input = JSON.parse(raw)
    const file = field === "bot_group_image_inputs.payload" ? input.file : input
    if (
      !file ||
      typeof file.filePath !== "string" ||
      !Number.isSafeInteger(file.size) ||
      (input.attachment && inputAttachmentHash(input.attachment) !== input.blockHash)
    ) {
      throw new Error("Bot 历史输入凭证格式或授权摘要无效")
    }
    // attachment and blockHash bind the originally submitted text. Only filePath is
    // reopened by the host (after rechecking the byte digest and owner of the receipt).
    refs.verifySnapshot(file.filePath, file.size)
    file.filePath = refs.path(file.filePath, "inputSnapshot")
    return JSON.stringify(input)
  }
  if (field === "bot_work_items.workspace_json") {
    const workspace = JSON.parse(raw)
    convertBotWorkspace(workspace, refs)
    return JSON.stringify(workspace)
  }
  if (
    ["bot_tasks.origin_json", "bot_exchange_archive.origin_json", "bot_reply_outbox.origin_json"].includes(field)
  ) {
    const origin = JSON.parse(raw)
    if (migrateBotSkillOrigin(origin, refs.botSkillPath)) return JSON.stringify(origin)
  }
  if (field === "bot_schedules.payload") return convertBotSchedule(raw, refs)
  if (field === "bot_work_commands.receipt") {
    const value = JSON.parse(raw)
    // Work creation/continuation returns { work, task }, a send returns the task itself.
    const task = value.task ?? value
    const hasTask = typeof task.id === "string" && typeof task.requestId === "string"
    const skill = hasTask && migrateBotSkillOrigin(task.origin, refs.botSkillPath)
    if (typeof value.work?.id === "string" && value.work.workspace)
      convertBotWorkspace(value.work.workspace, refs)
    if (skill || (value.work?.workspace && typeof value.work.id === "string")) {
      const original = { ...task, message: undefined, preparedInput: undefined }
      if (skill) original.origin = { ...task.origin, requestSkillPath: undefined }
      const remaining = value.task
        ? { ...value, task: original, work: { ...value.work, workspace: undefined, title: undefined, goal: undefined } }
        : original
      if (!refs.hasOldRoot(JSON.stringify(remaining))) return JSON.stringify(value)
    }
  }
  if (
    [
      "bot_tasks.delivered_files_json",
      "bot_tasks.continuation_files_json",
      "bot_group_messages.files_json"
    ].includes(field)
  ) {
    const value = JSON.parse(raw)
    const files = parseBotFileDelivery(raw)
    if (!files) throw new Error("Bot 交付回执无效")
    value.files = convertDeliveryFiles(files, refs)
    if (value.outputBindings) {
      for (const [output, path] of Object.entries(value.outputBindings)) {
        const index = files.findIndex((file) => file.filePath === path)
        if (index < 0) throw new Error("Bot 交付回执的工作成果引用不一致")
        value.outputBindings[output] = value.files[index].filePath
      }
    }
    if (!parseBotFileDelivery(JSON.stringify(value)))
      throw new Error("转换后的 Bot 交付引用发生冲突")
    return JSON.stringify(value)
  }
  const workResult = convertBotWorkResult(field, raw, refs, (files) =>
    convertDeliveryFiles(files, refs)
  )
  if (workResult !== undefined) return workResult
  throw new Error("Bot 历史引用需要专用转换：" + field)
}

function convertToolReceipts(db: DatabaseSync, refs: ReferenceMap): void {
  const columns = db
    .prepare("PRAGMA table_info(thread_messages)")
    .all()
    .map((record) => String(record.name))
  if (!["name", "role", "content_json"].every((key) => columns.includes(key))) return
  const successful = columns.includes("is_error") ? " AND COALESCE(is_error, 0) = 0" : ""
  const read = db.prepare(
    "SELECT rowid AS rid,content_json FROM thread_messages " +
      "WHERE role='tool' AND name='bot_deliver_files'" +
      successful
  )
  const update = db.prepare("UPDATE thread_messages SET content_json=? WHERE rowid=?")
  for (const row of read.iterate()) {
    const raw = String(row.content_json)
    if (!refs.hasOldRoot(raw)) continue
    const inner = JSON.parse(raw)
    if (typeof inner !== "string" || !parseBotFileDelivery(inner))
      throw new Error("历史 Bot 交付回执格式无法确认")
    const receipt = JSON.parse(inner)
    const files = receipt.files as BotDeliveredFile[]
    delete receipt.files
    if (refs.hasOldRoot(JSON.stringify(receipt))) throw new Error("历史 Bot 交付别名需要专用转换")
    receipt.files = convertDeliveryFiles(files, refs)
    update.run(JSON.stringify(JSON.stringify(receipt)), row.rid)
  }
}

function migrateSubmissionScopes(db: DatabaseSync, refs: ReferenceMap): void {
  const select = db.prepare(
    "SELECT rowid AS id,images_json,request_digest FROM chat_image_messages"
  )
  const update = db.prepare("UPDATE chat_image_messages SET images_json=? WHERE rowid=?")
  for (const row of select.iterate()) {
    const raw = String(row.images_json)
    if (!refs.hasOldRoot(raw)) continue
    const value = JSON.parse(raw)
    if (Array.isArray(value) || typeof value?.scope?.workspace !== "string") continue
    const previous = value.scope.workspace
    const next = refs.path(previous, "workspace_key")
    if (previous === next) continue
    if (typeof value.scope.incarnation !== "string") throw new Error("图片当前所属会话的身份不完整")
    if (String(row.request_digest).startsWith("v3:")) value.scope.digestWorkspace ??= previous
    value.scope.workspace = next
    update.run(JSON.stringify(value), row.id)
  }
}

function prepareTaskCommitBindings(db: DatabaseSync, refs: ReferenceMap): void {
  const read = db.prepare(
    "SELECT thread_id,workspace,card,repositories,dirty_at_selection,guards FROM task_commit_bindings"
  )
  const update = db.prepare("UPDATE task_commit_bindings SET workspace=? WHERE thread_id=?")
  for (const row of read.iterate()) {
    const prior = String(row.workspace)
    const next = refs.path(prior, "workspacePath")
    const dependent = [row.repositories, row.guards, row.dirty_at_selection].some(
      (value) => typeof value === "string" && refs.hasOldRoot(value)
    )
    if (next === prior && !dependent) continue
    if ([row.card, row.repositories, row.guards, row.dirty_at_selection].some((v) => v !== null)) {
      throw new Error(
        "任务 " +
          row.thread_id +
          " 的提交授权绑定了原 Git 工作区，请在该会话撤销选卡/仓库授权后重试"
      )
    }
    // Empty edit records carry no Git authorization. Keep their identity and version
    // consistent before the normal metadata trigger sees the new workspace.
    update.run(next, row.thread_id)
  }
}

function verifyDatabase(path: string, file: string, refs: ReferenceMap, elected: boolean): void {
  const name = slash(file)
  const main = /^cmbcoworkagent\.sqlite(?:\.|$)/.test(name)
  const health = openSqliteFile(path, { readOnly: true })
  try {
    if (health.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
      if (!elected) return
      throw new Error("数据库完整性检查失败：" + file)
    }
    if (main && !health.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='threads'").get()) {
      if (!elected) return
      throw new Error("主数据库缺少会话表")
    }
  } catch (error) {
    // A corrupt historical copy stays byte-for-byte in the manifest. Access and I/O
    // errors can be transient and may conceal valid data, so they still stop migration.
    const code = (error as { errcode?: number }).errcode
    if (!elected && code !== undefined && [11, 26].includes(code & 0xff)) return
    throw error
  } finally {
    health.close()
  }
  const bot = /^bots\/control\.sqlite(?:\.|$)/.test(name)
  const adoption = /^adoption-index\.sqlite(?:\.|$)/.test(name)
  const memory = /^memory\/(?:index|global\/index|projects\/[^/]+\/index)\.sqlite(?:\.|$)/.test(
    name
  )
  if (!main && !bot && !memory && !adoption) return
  const db = openSqliteFile(path)
  try {
    db.exec("PRAGMA trusted_schema=OFF")
    const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table'").all()
    db.exec("BEGIN IMMEDIATE")
    if (main && tables.some((row) => row.name === "task_commit_bindings"))
      prepareTaskCommitBindings(db, refs)
    if (main && tables.some((row) => row.name === "chat_image_messages"))
      migrateSubmissionScopes(db, refs)
    if (main && tables.some((row) => row.name === "turn_file_changes")) {
      migrateTurnFileHistory(db, refs.path)
    }
    const unsupported = new UnsupportedThreadFields()
    if (main) convertToolReceipts(db, refs)
    if (main) migrateImEventTargets(db, refs)
    if (adoption) migrateAdoptionHistory(db, refs.historyPath)
    if (main && tables.some((row) => row.name === "trusted_tool_file_preview_sources"))
      migratePreviewSources(db, refs.previewPath.bind(refs))
    for (const table of tables) {
      const tableName = String(table.name)
      if (main && tableName === "trusted_tool_file_preview_sources") continue
      if (tableName.startsWith("sqlite_") || /VIRTUAL TABLE|WITHOUT ROWID/i.test(String(table.sql)))
        continue
      const columns = db.prepare("PRAGMA table_info(" + quoteIdentifier(tableName) + ")").all()
      for (const column of columns) {
        const key = String(column.name)
        if (adoption && isAdoptionHistoryColumn(tableName, key)) continue
        if (bot && tableName === "bot_tasks" && key === "prepared_input") continue
        if (skipArchiveFields.has(key) || !/TEXT|CHAR|CLOB/i.test(String(column.type))) continue
        const typed =
          sqlPlainFields.has(key) ||
          (adoption && key === "repo_path") ||
          (tableName === "task_commit_edits" && key === "path") ||
          (tableName === "workspace_project_defaults" && key === "path") ||
          (memory && ["chunks", "file_hashes"].includes(tableName) && key === "path")
        const json = sqlJsonFields.has(tableName + "." + key)
        const design = main && designRecordConverter(tableName, key)
        // Block unversioned bot receipts instead of guessing a new hash or changing the
        // request/attachment the historical permission authorizes.
        const pendingCommit =
          tableName.startsWith("task_commit_") && /worktree|candidate|recovery|result/i.test(key)
        if (
          !typed &&
          !json &&
          !design &&
          !pendingCommit &&
          !(bot && /json|payload|receipt|prepared_input/i.test(key))
        )
          continue
        const t = quoteIdentifier(tableName),
          c = quoteIdentifier(key)
        const update = db.prepare("UPDATE " + t + " SET " + c + "=? WHERE rowid=?")
        for (const row of db
          .prepare(
            "SELECT rowid AS rid," + c + " AS v FROM " + t + " WHERE typeof(" + c + ")='text'"
          )
          .iterate()) {
          const raw = String(row.v)
          if (!json && !refs.hasOldRoot(raw)) continue
          if (pendingCommit)
            throw new Error("存在仍绑定旧目录的提交记录，请先在原工作区完成或保全相关任务")
          const value = design
            ? design(raw, refs.designPath.bind(refs))
            : json
              ? convertThreadMetadata(raw, refs, unsupported)
              : typed
                ? refs.path(raw, tableName === "workspace_project_defaults" ? "workspace_key" : key)
                : convertBotField(tableName + "." + key, raw, refs)
          if (value !== raw) update.run(value, row.rid)
        }
      }
    }
    const unknown = unsupported.message()
    if (unknown) throw new Error(unknown)
    db.exec("COMMIT")
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
      throw new Error("转换后数据库校验失败")
  } finally {
    db.close()
  }
}

function managedDatabase(name: string): boolean {
  return /^(?:cmbcoworkagent|langgraph|adoption-index)\.sqlite$|^threads\/[A-Za-z0-9_-]+\.sqlite$|^bots\/control\.sqlite$|^memory\/(?:index|global\/index|projects\/[^/]+\/index)\.sqlite$/.test(
    slash(name)
  )
}

export async function verifyHistoricalTrace(
  root: string,
  files: TreeManifest["files"]
): Promise<void> {
  const key = files.find((entry) => slash(entry.name) === "traces/.trace-key-v1.json")
  if (!key) return
  const { safeStorage } = await import("electron")
  const wrapped = JSON.parse(await readFile(join(root, key.name), "utf8"))
  if (
    typeof wrapped.wrappedKey !== "string" ||
    !safeStorage.isEncryptionAvailable() ||
    Buffer.from(safeStorage.decryptString(Buffer.from(wrapped.wrappedKey, "base64")), "base64")
      .length !== 32
  ) {
    throw new Error("当前账户无法验证历史 trace 密钥")
  }
  const store = new TraceLocalStorage(join(root, "traces"), { protector: safeStorage })
  for (const file of files) {
    if (!/^traces\/[^/]+\/[^/]+\.jsonl$/i.test(slash(file.name))) continue
    const stream = createReadStream(join(root, file.name))
    const reader = createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of reader) {
        if (!line.includes('"cmbcowork.trace"')) break
        store.decodeStoredLine(line)
        return
      }
    } finally {
      reader.close()
      stream.destroy()
    }
  }
}

export function checkWorktrees(tree: TreeManifest): void {
  const record = tree.files.find((file) => {
    const path = slash(file.name)
    return (
      path.startsWith("worktrees/") ||
      path.endsWith("/.git") ||
      (path.includes("/.git/worktrees/") && path.endsWith("/gitdir"))
    )
  })
  if (record)
    throw new Error("存在仍需核对的 Git 工作树，请先完成或保全工作树后再迁移：" + record.name)
}

export type ValidationRequest =
  | {
      action: "validate"
      source: string
      payload: string
      target: string
      tree: TreeManifest
      transaction: string
      previousTransaction?: string
    }
  | { action: "preflightRecords"; source: string; files: PreflightFile[] }
  | { action: "verifyHistory"; root: string; transaction: string; activeTransaction: string }

function semanticError(error: unknown): string {
  // JSON.parse's native SyntaxError can quote private source contents.
  return error instanceof Error && !(error instanceof SyntaxError)
    ? error.message
    : "历史配置 JSON 无法解析"
}

// undefined is clean for the rules checked here; null defers to final staged validation.
function preflightDatabase(
  path: string,
  kind: "threads" | "schedules",
  refs: Pick<ReferenceMap, "hasOldRoot">
): string | null | undefined {
  const db = openSqliteFile(path, { readOnly: true }, "immutable=1")
  try {
    db.exec("PRAGMA trusted_schema=OFF")
    const [table, column] =
      kind === "threads" ? ["threads", "metadata"] : ["bot_schedules", "payload"]
    const schema = db
      .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
      .get(table)
    if (!schema) return kind === "threads" ? null : undefined
    if (/VIRTUAL TABLE|WITHOUT ROWID/i.test(String(schema.sql))) return null
    const readable = db
      .prepare("PRAGMA table_info(" + table + ")").all()
      .some((col) => col.name === column && /TEXT|CHAR|CLOB/i.test(String(col.type)))
    if (!readable) return null
    const unsupported = new UnsupportedThreadFields()
    const details = new Set<string>()
    let omitted = false
    const collectIssue = (error: unknown) => {
      const message = semanticError(error)
      if (details.has(message)) return
      if (details.size < 12) details.add(message)
      else omitted = true
    }
    const rows = db
      .prepare("SELECT " + column + " AS v FROM " + table + " WHERE typeof(" + column + ")='text'")
      .iterate()
    for (const row of rows) {
      const raw = String(row.v)
      try {
        if (kind === "threads") convertThreadMetadata(raw, refs, unsupported, collectIssue)
        else convertBotSchedule(raw, refs)
      } catch (error) {
        collectIssue(error)
      }
    }
    const unknown = unsupported.message()
    if (unknown) details.add(unknown)
    if (omitted) details.add("其他诊断（已省略）")
    if (!details.size) return undefined
    // A damaged non-elected backup can be retained verbatim by the final validator.
    // Its unreadable pages must never turn a tentative early finding into a rejection.
    if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") return null
    return [...details].join("\n")
  } finally {
    db.close()
  }
}

async function preflightRecords(source: string, files: PreflightFile[]): Promise<string[]> {
  const location = getStorageLocation()
  if (location.threadRegistryId) {
    await verifyExternalWorkflows(source, () => findReadableMainDatabase(join(source, "cmbcoworkagent.sqlite"), activeMainProof(location)))
  }
  const deferred: string[] = []
  const findings: { file: PreflightFile; message: string }[] = []
  const refs = { hasOldRoot: storageRootReference(source) }
  for (const file of files) {
    const path = join(source, file.name)
    const sqlite = isDatabaseKind(file.kind)
    let issue: string | null | undefined = null
    if (await preflightStamp(source, file.name, sqlite) === file.stamp) {
      try {
        if (file.kind === "harness" || file.kind === "config") {
          const raw = await readFile(path, "utf8")
          try {
            if (file.kind === "harness") convertHarnessProjects(raw, source, refs)
            else checkOperationalConfig(file.name, raw, source, refs.hasOldRoot)
            issue = undefined
          } catch (error) {
            issue = semanticError(error)
          }
        } else issue = preflightDatabase(path, file.kind, refs)
      } catch {
        // I/O and SQLite read failures require the final recovery election and full validator.
      }
      if (await preflightStamp(source, file.name, sqlite) !== file.stamp) issue = null
    }
    if (issue === null) deferred.push(file.name)
    else if (issue) findings.push({ file, message: issue })
  }
  const issues: string[] = []
  // A later candidate can take time to read. Only report findings that still describe
  // the same checkpointed data when the whole early check completes.
  for (const { file, message } of findings) {
    if (await preflightStamp(source, file.name, isDatabaseKind(file.kind)) === file.stamp)
      issues.push(file.name + "：" + message)
    else deferred.push(file.name)
  }
  if (issues.length) throw new Error(issues.join("\n"))
  return deferred
}

export type ValidationResult = boolean | string[] | void

export async function performStorageValidation(request: ValidationRequest): Promise<ValidationResult> {
  if (request.action === "preflightRecords") return preflightRecords(request.source, request.files)
  if (request.action === "verifyHistory")
    return verifyPublishedHistory(request.root, request.transaction, request.activeTransaction)
  await validateDataFiles(
    request.source,
    request.payload,
    request.target,
    request.tree,
    request.previousTransaction
  )
  await markPublishedHistory(
    request.payload,
    request.transaction,
    request.tree,
    request.previousTransaction
  )
}

export async function validateDataFiles(
  source: string,
  payload: string,
  target: string,
  tree: TreeManifest,
  previousTransaction?: string
): Promise<void> {
  checkWorktrees(tree)
  if (getStorageLocation().threadRegistryId) {
    await verifyExternalWorkflows(source, () => findReadableMainDatabase(join(payload, "cmbcoworkagent.sqlite"), previousTransaction))
  }
  const refs = referenceMap(source, target, tree)
  const managedGitRoot = (value: unknown) =>
    typeof value === "string" &&
    isAbsolute(value) &&
    isWithin(source, value) &&
    isManagedWorkspace(relative(source, value))
  const registry = join(payload, "git-hooks", "repos.json")
  if (await exists(registry)) {
    const repos = JSON.parse(await readFile(registry, "utf8"))
    if (!Array.isArray(repos)) throw new Error("Git hook 仓库登记表无法验证")
    let changed = false
    for (const repo of repos) {
      if (!managedGitRoot(repo?.gitRoot)) continue
      if (repo.enabled !== false)
        throw new Error("托管工作区有 Git hook 仓库登记，请先解除对应登记并处理待消费事件")
      // Disabled rows also outlive removal of a checkout. A tombstone cannot authorize
      // capture, so preserve it under the corresponding target name even if the repo is gone.
      if (await exists(join(repo.gitRoot, ".git"))) await assertDisabledHooksRemoved(repo.gitRoot)
      repo.gitRoot = join(target, publishedName(relative(source, repo.gitRoot), refs.renames))
      changed = true
    }
    if (changed) {
      const keys = repos.map((repo) =>
        typeof repo?.gitRoot === "string" ? folded(repo.gitRoot) : undefined
      )
      if (new Set(keys).size !== keys.length) throw new Error("迁移后的 Git 仓库登记路径重复")
      await writeJsonAtomic(registry, repos)
    }
  }
  const managedBuckets = new Set(
    tree.directories
      .filter((name) => managedGitRoot(join(source, name)))
      .map((name) =>
        createHash("sha1")
          .update(slash(join(source, name)).trim().toLowerCase())
          .digest("hex")
      )
  )
  for (const file of tree.files) {
    const path = slash(file.name)
    const pendingBucket =
      /^git-hooks\/events\/([0-9a-f]{40})\/(?:ready|pending|push-intents)\//.exec(path)
    if (pendingBucket && managedBuckets.has(pendingBucket[1]))
      throw new Error("托管 Git 仓库的旧事件桶尚未排空")
    const match =
      /^git-hooks\/events\/([0-9a-f]{40})\/(?:(?:ready|pending)\/[^/]+\/meta\.json|push-intents\/[^/]+\.json)$/.exec(
        path
      )
    if (!match) continue
    const event = JSON.parse(await readFile(join(payload, file.name), "utf8"))
    if (
      managedBuckets.has(match[1]) ||
      managedGitRoot(event?.gitRoot) ||
      managedGitRoot(event?.gitCommonDir)
    ) {
      throw new Error("托管 Git 仓库仍有待处理快照或推送事件，请先处理后再迁移")
    }
  }
  const families = new Set<string>()
  for (const file of tree.files) {
    const base = sqliteDurableVariantBase(basename(file.name))
    if (base) {
      const family = join(dirname(file.name), base + ".sqlite")
      if (managedDatabase(family)) families.add(family)
    }
  }
  if (!families.has("cmbcoworkagent.sqlite")) throw new Error("源目录缺少可识别的主数据库")
  for (const family of families) {
    const dbPath = join(payload, family)
    const elected = () =>
      family === "cmbcoworkagent.sqlite"
        ? findReadableMainDatabase(dbPath, previousTransaction)
        : findNativeSqliteRecoverySource(dbPath, Number.MAX_SAFE_INTEGER)
    const winner = elected()
    if (!winner) throw new Error("未找到完整的数据库恢复候选：" + family)
    verifyDatabase(winner, family, refs, true)
    // Preserve relative mtimes used to choose a newer .tmp/.flush.tmp over the live DB.
    const file = tree.files.find((entry) => entry.name === relative(payload, winner))
    if (file) await utimes(winner, file.modified, file.modified)
    // A second readable backup can be elected by a later recovery. If it carries old paths,
    // do not leave it silently pointing into the retired data set.
    for (const suffix of ["", ".bak", ".tmp", ".flush.tmp", ".bak.tmp"]) {
      const candidate = dbPath + suffix
      if (winner === candidate) continue
      const entry = tree.files.find((item) => item.name === family + suffix)
      if (!entry?.size) continue
      verifyDatabase(candidate, family + suffix, refs, false)
      await utimes(candidate, entry.modified, entry.modified)
    }
    if (relative(winner, elected() || payload)) {
      throw new Error("转换前后的数据库恢复候选不同：" + family)
    }
  }
  const browserLibrary = tree.files.find((file) => folded(file.name) === "browser/browser.json")
  if (browserLibrary) {
    await migrateBrowserScriptLibrary(join(payload, browserLibrary.name), refs.historyPath)
  }
  await migrateOperationalConfigs(
    source,
    payload,
    target,
    tree.files.map((file) => file.name),
    refs
  )
  const harness = join(payload, "harness-board-projects.json")
  if (await exists(harness)) {
    const raw = await readFile(harness, "utf8")
    const converted = convertHarnessProjects(raw, source, refs)
    if (converted !== raw) await writeJsonAtomic(harness, JSON.parse(converted))
  }
  for (const file of tree.files) {
    const name = slash(file.name)
    if (/^memory\/projects\/[0-9a-f]{12}\/\.project\.json$/.test(name)) {
      const path = join(payload, file.name)
      const record = JSON.parse(await readFile(path, "utf8"))
      const meta = refs.memories.get(dirname(file.name))
      if (meta) {
        if (
          record.projectId !== meta.id ||
          typeof record.gitRoot !== "string" ||
          relative(record.gitRoot, meta.gitRoot)
        ) {
          throw new Error("项目记忆所有权与索引不一致")
        }
        record.projectId = meta.newId
        record.gitRoot = refs.path(meta.gitRoot, "gitRoot")
        await writeJsonAtomic(path, record)
      } else if (
        typeof record.gitRoot === "string" &&
        refs.path(record.gitRoot, "gitRoot") !== record.gitRoot
      ) {
        throw new Error("托管项目记忆没有可验证的 Git 工作区归属")
      }
    }
    if (/^design-market-local\//i.test(name)) {
      await migrateDesignMarketFile(payload, name, source, target)
    }
    await validateWorkflowHistory(payload, name, source, refs.hasOldRoot)
  }
  for (const dir of refs.memories.keys()) {
    if (!(await exists(join(payload, dir, ".project.json"))))
      throw new Error("缺少项目记忆归属记录")
  }
  for (const [oldKey, newKey] of refs.renames) {
    if (oldKey !== newKey) await rename(join(payload, oldKey), join(payload, newKey))
  }
}
