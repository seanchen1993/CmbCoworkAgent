import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { BotError, type BotDefinition, type BotTask } from "../../shared/bots/contracts"
import { usesBotMainThread, type BotGroupContextSelection, type BotThreadContext } from "../../shared/bots/im-channel"
import type { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import type { BotGroupBusinessContext } from "../../shared/bots/im-create-group"

/** A group owns these copies. Neither the native source thread nor its grants are used on read. */
export interface BotGroupCopiedWork {
  id: string
  title: string
  goal: string
  completed: boolean
  progress?: string
  files?: string[]
  workspace?: string
  workspaceReference?: import("../../shared/bots/work").BotWorkWorkspace
  /** Relative to the new group’s file copy, resolved only when the group is activated. */
  workspaceFolder?: string
  /** Host-only, immutable publication receipts; discarded as soon as the private copies are ready. */
  retained?: import("../../shared/bots/file-delivery").BotDeliveredFile[]
  sourceWorkspace?: string
  /** Verification root for a default task's retained files, never a directory to enumerate. */
  retainedWorkspace?: string
}
export interface BotGroupChatLine { role: "user" | "assistant"; text: string }
export interface BotGroupCopy {
  history: (append: (message: BotGroupChatLine) => void) => void
  works: BotGroupCopiedWork[]
}
// While a revoked run is winding down, no part of the mixed transcript is eligible for a private-history copy.
export const PENDING_PRIVATE_HISTORY_BOUNDARY = Number.MAX_SAFE_INTEGER
type Row = Record<string, unknown>
type Rows = (sql: string, args?: readonly unknown[]) => Row[]
type Mode = NonNullable<BotThreadContext["mode"]>
export interface GroupIntent {
  mode: Mode
  spaceConnect?: { projectId: string; spaceId: string; replaceBindingId?: string; createdGroup?: true }
  threadId: string
  revision: number
  watermark?: string
  copiedPrivateHistory?: boolean
  copiedWorkCount?: number
  copiedWorkspaceFileCount?: number
  preparingFiles?: boolean
  expectedGroup?: string
  command?: { operationId: string; label: string }
  businessContext?: BotGroupBusinessContext
}
function conflict(message: string): never {
  throw new BotError("CONFLICT", message)
}
export function readBotThreadContext(
  json: unknown,
  threadId: string
): BotThreadContext | undefined {
  if (json === null || json === undefined) return undefined
  const item = JSON.parse(String(json)) as BotThreadContext
  if (
    !item ||
    item.threadId !== threadId ||
    !Number.isSafeInteger(item.revision) ||
    item.revision < 0 ||
    !!item.groupScopeId !== !!item.mode ||
    (item.mode && (!item.nativeConversationId || !mode(item.mode)))
  )
    conflict("已保存的会话范围无效，请检查会话接入。")
  return item
}
function mode(value: unknown): Mode {
  if (value !== "independent" && !usesBotMainThread(value))
    conflict("无法识别已保存的群上下文，请检查接入设置。")
  return value
}

/** The control DB commits scope and grant-to-thread mapping together. Native history stays in place. */
export class BotThreadContexts {
  constructor(
    private db: NativeSqliteAdapter,
    private rows: Rows,
    private atomic: <T>(body: () => T) => T,
    private installCopy: (botId: string, bindingId: string, work: BotGroupCopiedWork) => void
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS bot_thread_contexts (
      thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      mode TEXT, scope_id TEXT, group_key TEXT, group_label TEXT, incarnation TEXT);
      CREATE TABLE IF NOT EXISTS bot_group_context_intents (
      operation_key TEXT PRIMARY KEY, bot_id TEXT NOT NULL, selection TEXT NOT NULL, target TEXT NOT NULL,
      binding_id TEXT UNIQUE, ready INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS bot_group_chat_history (
        thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(thread_id,ordinal)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS bot_group_pending_works (
        thread_id TEXT PRIMARY KEY, works TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS bot_context_thread_routes ON bot_group_context_intents(json_extract(target,'$.threadId')) WHERE ready=1;
      CREATE INDEX IF NOT EXISTS bot_context_unassigned ON bot_group_context_intents(bot_id) WHERE binding_id IS NULL;
      CREATE VIEW IF NOT EXISTS bot_im_context_conversations AS SELECT c.id,c.binding_id,c.bot_id,
        COALESCE(json_extract(i.target,'$.threadId'),c.thread_id) AS thread_id,c.initialized
        FROM bot_im_conversations c LEFT JOIN bot_group_context_intents i ON i.binding_id=c.binding_id AND i.ready=1;`)
    if (!rows("PRAGMA table_info(bot_thread_contexts)").some(r => r.name === "private_history_after"))
      db.run("ALTER TABLE bot_thread_contexts ADD COLUMN private_history_after INTEGER")
    for (const [table, column] of [
      ["bot_tasks", "thread_context_json"],
      ["bot_work_items", "thread_context_json"]
    ]) {
      if (!rows("PRAGMA table_info(" + table + ")").some((r) => r.name === column))
        db.run("ALTER TABLE " + table + " ADD COLUMN " + column + " TEXT")
    }
  }

  /** A disconnected IM entrance keeps its own receipts and group-only data. The native Bot
   * conversation stays in place. Offline (but still authorised) bindings are never released. */
  releaseDisconnectedMain(bot: BotDefinition) {
    this.atomic(() => {
      const old = bot.threadContext
      if (!old?.groupScopeId || !usesBotMainThread(old.mode) || old.connected ||
          old.threadId !== bot.threadId || bot.threadId.startsWith("bot-space-")) return
      const channel = this.rows(`SELECT c.thread_id FROM bot_im_conversations c JOIN bot_im_bindings b ON b.id=c.binding_id
        WHERE c.bot_id=? AND b.id=? AND b.kind='group' AND b.revoked=1`, [bot.id, old.groupScopeId])[0]
      if (!channel) return
      const archive = String(channel.thread_id)
      if (archive === bot.threadId || archive.startsWith("bot-space-")) return
      this.db.run(`INSERT INTO bot_thread_contexts(thread_id,bot_id,revision,mode,scope_id,group_key,group_label)
        SELECT ?,bot_id,revision+1,'independent',scope_id,group_key,group_label
        FROM bot_thread_contexts WHERE thread_id=? AND bot_id=?
        ON CONFLICT(thread_id) DO UPDATE SET revision=excluded.revision,group_label=excluded.group_label`,
        [archive, bot.threadId, bot.id])
      this.db.run(`UPDATE bot_group_context_intents SET target=json_set(target,'$.threadId',?)
        WHERE bot_id=? AND ready=1 AND json_extract(target,'$.threadId')=?`, [archive, bot.id, bot.threadId])
      if (old.mode === "connect_current") {
        // Keep ordinary work on the same native threads. Only change where a *new*
        // request can manage them. Past runs, publications and outbox proofs stay frozen.
        this.db.run(`UPDATE bot_work_items SET audience_key='desktop',version=version+1,source_json=NULL,
          workspace_json=json_remove(workspace_json,'$.originalGroupTaskDirectory'),
          thread_context_json=json_remove(json_set(thread_context_json,
            '$.revision',?, '$.nativeWorkAudience',COALESCE(json_extract(thread_context_json,'$.nativeWorkAudience'),audience_key),
            '$.nativeWorkSource',json(COALESCE(source_json,json_extract(thread_context_json,'$.nativeWorkSource')))),
            '$.mode','$.groupScopeId','$.groupLabel','$.nativeConversationId','$.incarnation','$.connected')
          WHERE bot_id=? AND parent_thread_id=? AND space_id IS NULL AND audience_key=? AND detached=0
            AND json_extract(thread_context_json,'$.mode')='connect_current'
            AND id NOT IN (SELECT json_extract(payload,'$.workId') FROM bot_schedules WHERE bot_id=?
              AND json_extract(payload,'$.dedicatedWork')=1 AND json_type(payload,'$.workId')='text')`,
          [old.revision + 1, bot.id, bot.threadId, "im:" + old.groupScopeId, bot.id])
      }
      // Group routines and legacy group-owned work keep their original audience.
      this.db.run(`UPDATE bot_work_items SET parent_thread_id=?,
        thread_context_json=json_set(thread_context_json,'$.mode','independent')
        WHERE bot_id=? AND parent_thread_id=? AND space_id IS NULL AND audience_key=?`,
        [archive, bot.id, bot.threadId, "im:" + old.groupScopeId])
      this.db.run("UPDATE bot_meta SET revision=revision+1 WHERE id=1")
      this.db.run(`UPDATE bot_thread_contexts SET revision=revision+1,mode=NULL,scope_id=NULL,group_key=NULL,
        group_label=NULL,incarnation=NULL,private_history_after=? WHERE thread_id=? AND bot_id=?`,
        [PENDING_PRIVATE_HISTORY_BOUNDARY, bot.threadId, bot.id])
    })
  }
  startPrivateHistory(bot: BotDefinition, lastMixedOrdinal: number) {
    this.db.run(`UPDATE bot_thread_contexts SET private_history_after=?
      WHERE bot_id=? AND thread_id=? AND mode IS NULL AND private_history_after=?`,
      [lastMixedOrdinal, bot.id, bot.threadId, PENDING_PRIVATE_HISTORY_BOUNDARY])
  }
  /** Recover confirmed revocations from older App versions, including when starting offline. */
  disconnectedMainBots(): string[] {
    return this.rows(`SELECT b.id FROM bots b JOIN bot_thread_contexts c ON c.thread_id=b.thread_id
      JOIN bot_im_bindings g ON g.id=c.scope_id WHERE c.mode IN ('connect_current','reuse_bot_thread') AND g.revoked=1
        AND NOT EXISTS(SELECT 1 FROM bot_group_context_intents i JOIN bot_im_bindings r ON r.id=i.binding_id
          WHERE i.ready=1 AND json_extract(i.target,'$.threadId')=b.thread_id AND r.revoked=0)`).map(row => String(row.id))
  }
  wasShared(botId: string, threadId: string) {
    return !!this.rows(`SELECT 1 FROM bot_group_context_intents WHERE ready=1 AND bot_id=?
      AND json_extract(target,'$.threadId')=? AND json_extract(target,'$.mode') IN ('reuse_bot_thread','connect_current') LIMIT 1`,
      [botId, threadId]).length
  }
  get(botId: string, threadId: string): BotThreadContext | undefined {
    const row = this.rows(
      `SELECT ctx.*, c.id AS native_id, (EXISTS(SELECT 1 FROM bot_im_bindings original WHERE original.id=ctx.scope_id AND original.revoked=0)
      OR EXISTS(SELECT 1 FROM bot_group_context_intents i JOIN bot_im_bindings b ON b.id=i.binding_id
        WHERE i.ready=1 AND json_extract(i.target,'$.threadId')=ctx.thread_id AND b.revoked=0)) AS connected
      FROM bot_thread_contexts ctx LEFT JOIN bot_im_conversations c ON c.binding_id=ctx.scope_id WHERE ctx.thread_id=?`,
      [threadId]
    )[0]
    if (!row) return undefined
    if (
      row.bot_id !== botId ||
      !!row.mode !== !!row.scope_id ||
      !!row.mode !== !!row.group_key ||
      (row.mode && !row.native_id)
    )
      conflict("会话范围与 Bot 身份不匹配，请检查接入设置。")
    return {
      threadId,
      revision: Number(row.revision),
      ...(row.private_history_after != null ? { privateHistoryAfter: Number(row.private_history_after) } : {}),
      ...(row.mode
        ? {
            mode: mode(row.mode),
            groupScopeId: String(row.scope_id),
            groupLabel: String(row.group_label || "招乎群聊"),
            connected: !!row.connected,
            ...(row.native_id ? { nativeConversationId: String(row.native_id) } : {}),
            ...(row.incarnation ? { incarnation: String(row.incarnation) } : {})
          }
        : {})
    }
  }
  forNewTask(botId: string, parentThreadId: string, threadId: string): BotThreadContext | undefined {
    const parent = this.get(botId, parentThreadId)
    return parent && (parent.groupScopeId || (parentThreadId === threadId && parent.privateHistoryAfter !== undefined))
      ? { ...parent, threadId } : undefined
  }
  private targetAudience(botId: string, threadId: string) {
    const id = this.get(botId, threadId)?.groupScopeId ?? this.groupRoute(botId, threadId)?.id
    return id ? "im:" + id : "desktop"
  }
  groupRoute(botId: string, threadId: string) {
    return this.rows(
      `SELECT b.id,b.channel_key,b.label FROM bot_im_context_conversations c JOIN bot_im_bindings b ON b.id=c.binding_id
      WHERE c.thread_id=? AND b.bot_id=? AND b.kind='group' ORDER BY b.ordinal LIMIT 1`,
      [threadId, botId]
    )[0]
  }
  workThreads(botId: string, threadId: string) {
    return this.rows(
      "SELECT thread_id FROM bot_work_items WHERE bot_id=? AND parent_thread_id=? AND detached=0",
      [botId, threadId]
    ).map((row) => String(row.thread_id))
  }
  uninitialized(botId: string, threadId: string) {
    return !!this.rows(
      `SELECT 1 FROM bot_im_context_conversations c WHERE bot_id=? AND thread_id=?
      AND NOT EXISTS(SELECT 1 FROM bot_im_context_conversations WHERE thread_id=c.thread_id AND initialized=1)
      AND NOT EXISTS(SELECT 1 FROM bot_tasks WHERE thread_id=c.thread_id) LIMIT 1`,
      [botId, threadId]
    ).length
  }
  removeBot(botId: string) {
    for (const table of ["bot_group_chat_history", "bot_group_pending_works"])
      this.db.run(`DELETE FROM ${table} WHERE thread_id IN
        (SELECT json_extract(target,'$.threadId') FROM bot_group_context_intents WHERE bot_id=?)`, [botId])
    this.db.run("DELETE FROM bot_group_context_intents WHERE bot_id=?", [botId])
    this.db.run("DELETE FROM bot_thread_contexts WHERE bot_id=?", [botId])
  }
  /** Keep the revision even when a previously paused routine is enabled from a legacy client. */
  assertIdle(botId: string, threadId: string, sharing: boolean) {
    if (
      this.rows(
        `SELECT 1 FROM bot_tasks t LEFT JOIN bot_work_items w ON w.id=t.work_id
      WHERE (t.thread_id=? OR w.parent_thread_id=?) AND t.state IN ('queued','running','waiting_user') LIMIT 1`,
        [threadId, threadId]
      ).length
    )
      conflict("请先等待当前会话的任务、待办、审批和结果回传结束。")
    if (
      this.rows(
        `SELECT 1 FROM bot_commands c JOIN bot_tasks t ON t.id=c.source_task_id LEFT JOIN bot_work_items w ON w.id=t.work_id
      WHERE (t.thread_id=? OR w.parent_thread_id=?) AND (c.state='accepted' OR c.pending_notification IS NOT NULL AND c.suppressed=0) LIMIT 1`,
        [threadId, threadId]
      ).length
    )
      conflict("会话仍有后台命令或未送达的结果，请稍后再试。")
    if (
      this.rows(
        `SELECT 1 FROM bot_work_items WHERE parent_thread_id=? AND detached=0 AND
      json_extract(work_review_json,'$.phase') IN ('executing','waiting','checking') LIMIT 1`,
        [threadId]
      ).length ||
      this.rows(
        `SELECT 1 FROM bot_feature_ops o JOIN bot_feature_follows f ON f.id=o.follow_id WHERE f.bot_id=? AND f.audience=? AND o.state IN ('starting','active') LIMIT 1`,
        [botId, this.targetAudience(botId, threadId)]
      ).length
    )
      conflict("原会话还有待结算的任务结果或 Feature 操作，请先完成处理。")
    if (
      this.rows(
        `SELECT 1 FROM bot_reply_outbox o JOIN bot_work_items w ON w.id=json_extract(o.origin_json,'$.workId')
      WHERE w.parent_thread_id=? AND o.blocked=0 LIMIT 1`,
        [threadId]
      ).length
    )
      conflict("还有任务结果等待返回原会话，请在送达后重试。")
    if (
      sharing &&
      this.rows(
        `SELECT 1 FROM bot_schedules WHERE bot_id=? AND json_extract(payload,'$.enabled')=1
      AND COALESCE(json_extract(payload,'$.audienceKey'),'desktop')=? LIMIT 1`,
        [botId, this.targetAudience(botId, threadId)]
      ).length
    )
      conflict("请先暂停原会话的例行任务并等待本次执行结束，再调整会话范围。")
  }
  forBinding(botId: string, bindingId: string) {
    const row = this.rows(
      "SELECT thread_id FROM bot_im_context_conversations WHERE bot_id=? AND binding_id=?",
      [botId, bindingId]
    )[0]
    return row && this.get(botId, String(row.thread_id))
  }
  prior(botId: string, previousId: string) {
    const row = this.rows(
      `SELECT c.thread_id,b.channel_key,b.revoked,bot.thread_id AS main_thread,json_extract(i.target,'$.mode') AS mode
      FROM bot_im_context_conversations c JOIN bots bot ON bot.id=c.bot_id
      JOIN bot_im_bindings b ON b.id=c.binding_id LEFT JOIN bot_group_context_intents i ON i.binding_id=b.id AND i.ready=1
      WHERE c.binding_id=? AND c.bot_id=? AND b.kind='group'`,
      [previousId, botId]
    )[0]
    if (!row || !row.revoked) conflict("只能从此 Bot 已解除的原群接入记录恢复。")
    return {
      threadId: String(usesBotMainThread(row.mode) ? row.main_thread : row.thread_id),
      groupKey: String(row.channel_key),
      main: usesBotMainThread(row.mode)
    }
  }
  saved(key: string, botId: string, selection: BotGroupContextSelection): GroupIntent | undefined {
    const row = this.rows("SELECT * FROM bot_group_context_intents WHERE operation_key=?", [key])[0]
    if (!row) return undefined
    if (row.bot_id !== botId || row.selection !== JSON.stringify(selection))
      conflict("此绑定指令已有不同的选择，请重新生成。")
    return JSON.parse(String(row.target))
  }
  reserve(
    key: string,
    bot: BotDefinition,
    selection: BotGroupContextSelection,
    watermark?: string,
    previousId?: string,
    command?: GroupIntent["command"],
    capture?: () => BotGroupCopy,
    spaceTarget?: { threadId: string; replaceBindingId?: string; createdGroup?: true }
  ): GroupIntent {
    return this.atomic(() => {
      const existing = this.saved(key, bot.id, selection)
      if (existing) return existing
      const prior = previousId ? this.prior(bot.id, previousId) : undefined
      if (selection.mode === "space_connect" && !spaceTarget)
        conflict("请先准备项目主对话。")
      const threadId = spaceTarget?.threadId ?? prior?.threadId ??
        (usesBotMainThread(selection.mode) ? bot.threadId : "bot-im-" + randomUUID())
      const current = this.get(bot.id, threadId)
      if ((selection.mode === "connect_current" || prior?.main) && current?.groupScopeId)
        conflict("当前对话已接到招乎群，请先解除本群接入。")
      const includeWorkspace = "includeWorkspaceFiles" in selection && selection.includeWorkspaceFiles === true
      if (includeWorkspace && (usesBotMainThread(bot.threadContext?.mode) || bot.threadContext?.privateHistoryAfter !== undefined || this.wasShared(bot.id, bot.threadId)))
        conflict("这个工作空间曾与旧群共用，请在群里单独添加需要的文件。")
      let preparingFiles = includeWorkspace
      if (selection.mode === "copy_private_history" || selection.mode === "copy_tasks") {
        if (!capture) conflict("当前设备无法准备群聊副本。")
        const copy = capture()
        preparingFiles ||= selection.includeTaskWorkspaces === true || copy.works.some(work => work.retained?.length)
        if (selection.mode === "copy_private_history") {
          let ordinal = 0
          const insert = this.db.prepare("INSERT INTO bot_group_chat_history VALUES(?,?,?,?)")
          try {
            copy.history(message => {
              insert.bind([threadId, ++ordinal, message.role, message.text])
              insert.step()
            })
          } finally { insert.free() }
        }
        this.db.run("INSERT INTO bot_group_pending_works VALUES(?,?)", [threadId, JSON.stringify(copy.works)])
      } else if (includeWorkspace) {
        this.db.run("INSERT INTO bot_group_pending_works VALUES(?,?)", [threadId, "[]"])
      }
      const target: GroupIntent = {
        threadId,
        ...(selection.mode === "space_connect" ? { spaceConnect: {
          spaceId: selection.spaceId, projectId: selection.projectId,
          ...(spaceTarget?.createdGroup ? { createdGroup: true as const } : {}),
          ...(spaceTarget?.replaceBindingId ? { replaceBindingId: spaceTarget.replaceBindingId } : {})
        } } : {}),
        mode: prior
          ? (prior.main ? "connect_current" : current?.mode ?? "independent")
          : usesBotMainThread(selection.mode)
            ? selection.mode
            : "independent",
        revision: current?.revision ?? 0,
        ...("workIds" in selection ? {
          copiedWorkCount: selection.workIds.length,
          copiedPrivateHistory: selection.mode === "copy_private_history"
        } : {}),
        ...(preparingFiles ? { preparingFiles: true } : {}),
        ...(command ? { command } : {}),
        ...(watermark !== undefined ? { watermark } : {}),
        ...(prior ? { expectedGroup: prior.groupKey } : {})
      }
      this.db.run(
        "INSERT INTO bot_group_context_intents(operation_key,bot_id,selection,target) VALUES(?,?,?,?)",
        [key, bot.id, JSON.stringify(selection), JSON.stringify(target)]
      )
      return target
    })
  }
  attach(key: string, id: string) {
    this.db.run(
      "UPDATE bot_group_context_intents SET binding_id=? WHERE operation_key=? AND (binding_id IS NULL OR binding_id=?)",
      [id, key, id]
    )
    if (
      !this.rows("SELECT 1 FROM bot_group_context_intents WHERE operation_key=? AND binding_id=?", [
        key,
        id
      ]).length
    )
      conflict("绑定指令与原操作不一致，请刷新。")
  }
  intent(id: string): { target: GroupIntent; ready: boolean; botId: string } | undefined {
    const row = this.rows(
      "SELECT target,ready,bot_id FROM bot_group_context_intents WHERE binding_id=?",
      [id]
    )[0]
    return (
      row && {
        target: JSON.parse(String(row.target)),
        ready: !!row.ready,
        botId: String(row.bot_id)
      }
    )
  }
  /** Keep the confirmed snapshot in the local intent. It never travels with the binding or Bot profile. */
  setGroupBackground(bindingId: string, background: BotGroupBusinessContext) {
    const intent = this.intent(bindingId)
    if (!intent || intent.target.spaceConnect || intent.target.expectedGroup)
      conflict("群接入已变化，请重新选择。")
    if (intent.target.businessContext) {
      if (JSON.stringify(intent.target.businessContext) !== JSON.stringify(background))
        conflict("此群接入已有不同的业务背景。")
      return
    }
    if (intent.ready) conflict("群聊已接入，不能更改建群时的业务背景。")
    this.db.run("UPDATE bot_group_context_intents SET target=json_set(target,'$.businessContext',json(?)) WHERE binding_id=? AND ready=0",
      [JSON.stringify(background), bindingId])
  }
  /** A restored connection has a new live grant, while the snapshot belongs to its original scope. */
  groupBackground(task: BotTask, parentThreadId = task.threadId): BotGroupBusinessContext | undefined {
    const scopeId = task.threadContext?.groupScopeId
    const proof = task.mockSource?.personal ? task.origin.groupReplySource : task.mockSource ?? task.origin.groupReplySource
    if (task.spaceId || !scopeId || (proof && (proof.transport !== "im" || proof.personal))) return
    const bindingId = proof?.bindingId ?? task.origin.appGroupBindingId
    const version = proof?.grantVersion ?? task.origin.appGroupGrantVersion
    if (!bindingId || !version) return
    const row = this.rows(`SELECT json_extract(i.target,'$.businessContext') AS background
      FROM bot_group_context_intents i
      JOIN bot_thread_contexts ctx ON ctx.scope_id=i.binding_id AND ctx.bot_id=i.bot_id
      JOIN bot_im_bindings b ON b.bot_id=ctx.bot_id AND b.channel_key=ctx.group_key
      WHERE i.binding_id=? AND i.bot_id=? AND i.ready=1 AND ctx.thread_id=?
        AND b.id=? AND b.grant_version=? AND b.kind='group' AND b.revoked=0`,
      [scopeId, task.botId, parentThreadId, bindingId, version])[0]
    return row?.background ? JSON.parse(String(row.background)) : undefined
  }
  /** Only an activated, group-owned thread can read its archive. Cursors page newest first. */
  copiedHistory(botId: string, threadId: string, after = 0, offset = 0, query = "") {
    const rows = this.rows(`SELECT h.ordinal,h.role,substr(h.body,?,8000) AS text,length(h.body) AS size
      FROM bot_group_chat_history h WHERE h.thread_id=? AND h.ordinal>=? AND
      EXISTS(SELECT 1 FROM bot_thread_contexts c WHERE c.thread_id=h.thread_id AND c.bot_id=? AND c.mode='independent')
      AND (?='' OR instr(lower(h.body),lower(?))>0) ORDER BY h.ordinal LIMIT 7`,
      [offset + 1, threadId, after || 1, botId, query, query])
    const messages: BotGroupChatLine[] = []
    let size = 0
    for (const row of rows) {
      const ordinal = Number(row.ordinal)
      const start = ordinal === after ? offset : 0
      if (messages.length && (offset || messages.length >= 6 || size + String(row.text).length > 8000))
        return { messages, next: { ordinal, offset: 0 } }
      const text = String(row.text)
      messages.push({ role: row.role as BotGroupChatLine["role"], text })
      size += text.length
      if (Number(row.size) > start + 8000) return { messages, next: { ordinal, offset: start + 8000 } }
      if (offset) return { messages, next: rows.length > 1 ? { ordinal: ordinal + 1, offset: 0 } : null }
    }
    return { messages, next: null }
  }
  pendingCopy(key: string) {
    const row = this.rows(`SELECT p.thread_id,p.works,
      json_extract(i.selection,'$.includeWorkspaceFiles') AS private_workspace,
      json_extract(i.selection,'$.includeTaskWorkspaces') AS task_workspaces FROM bot_group_pending_works p
      JOIN bot_group_context_intents i ON p.thread_id=json_extract(i.target,'$.threadId')
      WHERE i.operation_key=? AND i.ready=0 AND json_extract(i.target,'$.preparingFiles')=1`, [key])[0]
    return row && {
      threadId: String(row.thread_id), includePrivateWorkspace: !!row.private_workspace,
      includeTaskWorkspaces: !!row.task_workspaces, works: JSON.parse(String(row.works)) as BotGroupCopiedWork[]
    }
  }
  savePreparedCopy(threadId: string, works: BotGroupCopiedWork[], workspaceFileCount?: number) {
    this.atomic(() => {
      this.db.run("UPDATE bot_group_pending_works SET works=? WHERE thread_id=?", [JSON.stringify(works), threadId])
      this.db.run(`UPDATE bot_group_context_intents SET target=json_patch(json_remove(target,'$.preparingFiles'),?)
        WHERE json_extract(target,'$.threadId')=? AND ready=0`, [JSON.stringify({ copiedWorkspaceFileCount: workspaceFileCount }), threadId])
    })
  }
  pendingWorkspaceCopies(botId: string) {
    return this.rows(`SELECT operation_key,json_extract(target,'$.threadId') AS thread_id
      FROM bot_group_context_intents WHERE bot_id=? AND ready=0 AND
        (json_extract(selection,'$.includeWorkspaceFiles')=1 OR json_extract(selection,'$.includeTaskWorkspaces')=1)`, [botId])
      .map(row => ({ key: String(row.operation_key), threadId: String(row.thread_id) }))
  }
  discardPending(bindingId: string) {
    const intent = this.intent(bindingId)
    if (intent?.target.businessContext && !intent.ready)
      this.db.run("UPDATE bot_group_context_intents SET target=json_remove(target,'$.businessContext') WHERE binding_id=? AND ready=0", [bindingId])
    if (!intent || intent.ready || (intent.target.copiedWorkCount === undefined && intent.target.copiedWorkspaceFileCount === undefined)) return
    return this.atomic(() => {
      const { threadId } = intent.target
      const row = this.rows("SELECT works FROM bot_group_pending_works WHERE thread_id=?", [threadId])[0]
      if (!row) return
      const works: BotGroupCopiedWork[] = JSON.parse(String(row.works))
      this.db.run("DELETE FROM bot_group_chat_history WHERE thread_id=?", [threadId])
      this.db.run("DELETE FROM bot_group_pending_works WHERE thread_id=?", [threadId])
      return { botId: intent.botId, threadId, workspace: intent.target.copiedWorkspaceFileCount !== undefined,
        workIds: works.filter(work => work.workspace || work.retained?.length).map(work => work.id) }
    })
  }
  unassigned(botId: string) {
    return this.rows(
      "SELECT operation_key,target FROM bot_group_context_intents WHERE bot_id=? AND binding_id IS NULL",
      [botId]
    ).flatMap((row) => {
      const target = JSON.parse(String(row.target)) as GroupIntent
      return target.command && !target.preparingFiles ? [{ key: String(row.operation_key), command: target.command }] : []
    })
  }
  activateSpaceGroup(bindingId: string): void {
    this.db.run("UPDATE bot_group_context_intents SET ready=1 WHERE binding_id=?", [bindingId])
  }

  detachSpaceGroup(bindingId: string): void {
    this.db.run(`UPDATE bot_group_context_intents SET target=json_set(target,'$.threadId',
      (SELECT thread_id FROM bot_im_conversations WHERE binding_id=?))
      WHERE binding_id=? AND ready=1 AND json_type(target,'$.spaceConnect')='object'`, [bindingId, bindingId])
  }

  activate(
    bot: BotDefinition,
    bindingId: string,
    groupKey: string,
    label: string,
    watermark: string | undefined,
    importRoute: () => void,
    installWorkspace?: (threadId: string, scopeId: string, fileCount: number) => string
  ) {
    this.atomic(() => {
      const intent = this.intent(bindingId)
      if (!intent || intent.botId !== bot.id) conflict("未找到原群接入意图，请重新接入。")
      const t = intent.target
      const ctx = this.get(bot.id, t.threadId)
      if (intent.ready) {
        importRoute()
        return
      }
      if (t.preparingFiles) conflict("文件副本还在准备，请稍后重试。")
      if ((ctx?.revision ?? 0) !== t.revision || t.watermark !== watermark)
        conflict("确认后会话内容已变化，请解除此接入并重新确认。")
      if (t.threadId.startsWith("bot-space-") || (usesBotMainThread(t.mode) && (bot.threadId !== t.threadId || !watermark)))
        conflict("原 Bot 对话身份已变化，请重新确认。")
      const prior = this.rows("SELECT group_key FROM bot_thread_contexts WHERE thread_id=?", [
        t.threadId
      ])[0]
      if (
        (prior?.group_key && prior.group_key !== groupKey) ||
        (t.expectedGroup && t.expectedGroup !== groupKey)
      )
        conflict("此对话已有其他群的历史，请为新群使用独立上下文。")
      if (
        this.rows(
          `SELECT 1 FROM bot_im_context_conversations c JOIN bot_im_bindings b ON c.binding_id=b.id
          WHERE c.thread_id=? AND b.revoked=0 AND b.kind='group' AND b.id<>? LIMIT 1`,
          [t.threadId, bindingId]
        ).length
      )
        conflict("原对话已有有效群接入，请先解除原接入。")
      if (usesBotMainThread(t.mode) || t.expectedGroup)
        this.assertIdle(bot.id, t.threadId, true)
      importRoute()
      const legacy = t.expectedGroup
        ? this.rows(
            `SELECT b.id FROM bot_im_bindings b JOIN bot_im_context_conversations c ON c.binding_id=b.id
        WHERE c.thread_id=? AND b.bot_id=? AND b.channel_key=? ORDER BY b.ordinal LIMIT 1`,
            [t.threadId, bot.id, groupKey]
          )[0]
        : undefined
      // A fresh instruction may be used in any group. Reuse a group's stable scope only
      // when the authenticated receipt identifies the same account, Bot and group.
      const archived = t.mode === "connect_current" ? this.rows(
        `SELECT ctx.thread_id,ctx.scope_id FROM bot_thread_contexts ctx
         JOIN bot_im_conversations c ON c.binding_id=ctx.scope_id AND c.thread_id=ctx.thread_id
         WHERE ctx.bot_id=? AND ctx.group_key=? AND ctx.thread_id NOT LIKE 'bot-space-%' AND EXISTS(
           SELECT 1 FROM bot_group_context_intents i WHERE i.ready=1 AND json_extract(i.target,'$.threadId')=ctx.thread_id
             AND json_extract(i.target,'$.mode') IN ('connect_current','reuse_bot_thread')) LIMIT 1`,
        [bot.id, groupKey])[0] : undefined
      const scope = ctx?.groupScopeId ?? String(archived?.scope_id ?? legacy?.id ?? bindingId)
      if (archived) {
        this.db.run(`UPDATE bot_group_context_intents SET target=json_set(target,'$.threadId',?)
          WHERE bot_id=? AND ready=1 AND json_extract(target,'$.threadId')=?`, [t.threadId, bot.id, archived.thread_id])
        this.db.run(`UPDATE bot_work_items SET parent_thread_id=?
          WHERE bot_id=? AND parent_thread_id=? AND space_id IS NULL AND audience_key=?`,
          [t.threadId, bot.id, archived.thread_id, "im:" + scope])
      }
      this.db.run(
        `INSERT INTO bot_thread_contexts(thread_id,bot_id,mode,scope_id,group_key,group_label,incarnation) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET revision=revision+1,mode=excluded.mode,scope_id=excluded.scope_id,group_key=excluded.group_key,group_label=excluded.group_label,incarnation=excluded.incarnation`,
        [
          t.threadId,
          bot.id,
          t.mode,
          scope,
          groupKey,
          label,
          watermark?.startsWith("uninitialized/") ? null : (watermark?.split("/")[0] ?? null)
        ]
      )
      this.db.run("UPDATE bot_group_context_intents SET ready=1 WHERE binding_id=?", [bindingId])
      this.db.run("UPDATE bot_meta SET revision=revision+1 WHERE id=1")
      if (t.mode === "connect_current") {
        const active = this.get(bot.id, t.threadId)!
        // Keep existing task IDs, native threads and directories. Only tasks
        // owned by this conversation enter its group audience. Routine targets keep their
        // original audience; delayed results retain their original request proof.
        this.db.run(`UPDATE bot_work_items SET audience_key=?,version=version+1,
          workspace_json=CASE WHEN json_extract(workspace_json,'$.kind') IN ('directory','project')
            THEN json_set(workspace_json,'$.originalGroupTaskDirectory',json('true')) ELSE workspace_json END,
          thread_context_json=json_set(COALESCE(thread_context_json,'{}'),'$.threadId',thread_id,
            '$.revision',?,'$.mode','connect_current','$.groupScopeId',?,'$.groupLabel',?,'$.nativeConversationId',?,
            '$.nativeWorkAudience',COALESCE(json_extract(thread_context_json,'$.nativeWorkAudience'),'desktop'))
          WHERE bot_id=? AND parent_thread_id=? AND space_id IS NULL AND audience_key='desktop' AND source_json IS NULL AND detached=0
            AND id NOT IN (SELECT json_extract(payload,'$.workId') FROM bot_schedules WHERE bot_id=?
              AND json_extract(payload,'$.dedicatedWork')=1 AND json_type(payload,'$.workId')='text')`,
          ["im:" + scope, active.revision, scope, label, active.nativeConversationId!, bot.id, t.threadId, bot.id])
      }
      if (t.copiedWorkCount !== undefined || t.copiedWorkspaceFileCount !== undefined) {
        const row = this.rows("SELECT works FROM bot_group_pending_works WHERE thread_id=?", [t.threadId])[0]
        if (!row) conflict("此指令的私聊副本已过期，请生成新指令。")
        const works = JSON.parse(String(row.works)) as BotGroupCopiedWork[]
        let importRoot: string | undefined
        if (t.copiedWorkspaceFileCount !== undefined) {
          if (!installWorkspace) conflict("当前设备无法安装群工作空间文件副本。")
          importRoot = installWorkspace(t.threadId, scope, t.copiedWorkspaceFileCount)
        }
        for (const work of works) {
          if (work.retained?.length || (work.workspaceFolder && !importRoot))
            conflict("任务文件尚未复制完成，请稍后再试。")
          this.installCopy(bot.id, bindingId, work.workspaceFolder
            ? { ...work, workspace: join(importRoot!, work.workspaceFolder) }
            : work)
        }
        this.db.run("DELETE FROM bot_group_pending_works WHERE thread_id=?", [t.threadId])
      }
    })
  }
}
