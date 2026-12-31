import { isMemberRef, MAX_GROUP_MENTIONS, type BotGroupMention } from "../../shared/bots/im-mentions"
import { APP_GROUP_MESSAGE_PREFIX, DM_GROUP_MESSAGE_PREFIX, appGroupMessageBody, supportsGroupPersonalChannel, type BotGroupPublicationMode, type BotGroupDeliveryState, type BotImFileScope } from "../../shared/bots/im-channel"
import { BOT_IM_FILE_MAX_BYTES } from "../../shared/bots/im-file"
import { botChannelPolicy } from "../../shared/bots/channel-policy"
import { canAddressWorkResult, type BotWorkResultPublication } from "./work-result-settlement"
import { botImReplyText } from "../services/im/bot-reply-text"
import { segmentImMarkdownText } from "../services/im/reply-segmentation"
import { IM_REPLY_MAX_SEGMENT_CHARACTERS } from "../../shared/im-gateway-contract"
import { nextImDeliveryOrder, observeImDeliveryOrder } from "../services/im/delivery-order"
import { parseBotFileDelivery, sameBotDeliveredFile, type BotDeliveredFile } from "../../shared/bots/file-delivery"
import { createHash, randomUUID } from "node:crypto"
import type { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import type { BotStore } from "./store"
import { isOwnerGroupAssignment } from "./zhaohu-group-context"
import { BotError, isBotGroupInteraction, type BotTask, type BotTaskState } from "../../shared/bots/contracts"
import type {
  BotFileDeliveryStatus,
  BotGroupTextRetry,
  BotMockBinding,
  BotMockEvent,
  BotMockEventReceipt,
  BotMockExecution,
  BotMockFeedEntry,
  BotMockOutbox,
  BotMockSource,
  CreateBotMockBinding
} from "../../shared/bots/mock-channel"
import {
  parseBotMockBinding,
  parseBotMockEvent,
  parseBotChannelSource as parseBotMockSource
} from "./mock-channel-validation"

const desktopInputCall = "desktop-input"
const desktopInputKey = createHash("sha256").update(desktopInputCall).digest("hex")

// A direct group is part of the main conversation. Capture and recheck the
// same private destination even if the group has changed while waiting.
function dedicatedDmGroup(mode: unknown, bindingId: unknown): string | undefined {
  return mode === "connect_current" || bindingId == null ? undefined : String(bindingId)
}

function validateDeliveryFiles(files: BotDeliveredFile[]) {
  if (!parseBotFileDelivery(JSON.stringify({ kind: "bot-file-delivery", files })))
    throw new BotError("INVALID_INPUT", "交付附件记录无效")
}

// Explicit replies do not follow automatic progress preferences. A stopped or
// removed task still fences a queued reply, including a retry from an older client.
const workCanDeliver = (alias: string) => `${alias}.detached=0 AND ${alias}.deleting=0
  AND ${alias}.dispatch_stopped=0 AND ${alias}.board_status!='cancelled'`
const autoReport = (kind: string) => `(${kind} GLOB 'report:sync:*' OR ${kind} GLOB 'report_file:sync:*')`
// A group report shares a frozen reply target across the text and all files.
// The file keeps its actual source task (which can be a different execution).
const belongsToReport = (row: string, execution: string) => `(${row}.source_task_id=${execution} OR (
  ${row}.delivery_kind GLOB 'report_file:sync:*' AND EXISTS (
    SELECT 1 FROM bot_mock_outbox body WHERE body.source_task_id=${execution}
      AND body.bot_id=${row}.bot_id AND body.work_id=${row}.work_id
      AND body.binding_id=${row}.binding_id AND body.grant_version=${row}.grant_version
      AND body.reply_to_message_id=${row}.reply_to_message_id AND body.files_json IS NULL)))`
const addressedWorkAllowed = (outbox: string) => `((${outbox}.delivery_kind!='mention:reply' AND NOT ${autoReport(outbox + ".delivery_kind")}) OR ${outbox}.work_id IS NULL
  OR EXISTS (SELECT 1 FROM bot_work_items w WHERE w.id=${outbox}.work_id AND w.bot_id=${outbox}.bot_id
    AND ${workCanDeliver("w")}
    AND (NOT ${belongsToReport(outbox, "json_extract(w.work_review_json,'$.executionTaskId')")} OR NOT EXISTS (
      SELECT 1 FROM json_each(w.work_review_json,'$.combined') part
      LEFT JOIN bot_work_items member ON member.id=json_extract(part.value,'$.workId')
        AND member.bot_id=w.bot_id AND ${workCanDeliver("member")}
      WHERE member.id IS NULL))))`

// Old clients recorded a definite platform rejection as blocked. Other blocked and unknown
// receipts can represent an expired grant or a message the group may already have received.
const knownGroupTextFailure = `file_delivery_id IS NULL AND files_json IS NULL
  AND (delivery_kind GLOB 'report:*' OR delivery_kind GLOB 'stage:*' OR delivery_kind='final'
    OR ((delivery_kind GLOB 'mention:*' OR delivery_kind='handoff') AND text_retry_json IS NOT NULL
      AND json_extract(mention_refs_json,'$.nativeAt')=1))
  AND state IN ('failed','blocked') AND reason_code='PLATFORM_PERMANENT_FAILURE'
  AND ${addressedWorkAllowed("bot_mock_outbox")}`
const hasRetryableSegments = `(text_retry_json IS NOT NULL OR length(text)<=${IM_REPLY_MAX_SEGMENT_CHARACTERS})`
const retryableGroupText = `${knownGroupTextFailure} AND ${hasRetryableSegments}`

// Project only acknowledgement progress into history. The frozen text and member
// references stay in the outbox, including when a delivery cannot be retried.
const mentionProgress = `CASE WHEN state IN ('blocked','failed','unknown') AND text_retry_json IS NOT NULL
  AND json_extract(mention_refs_json,'$.nativeAt')=1 THEN json_object(
    'mentionOffset',json_extract(text_retry_json,'$.mentionOffset'),
    'firstSegmentAccepted',json_extract(text_retry_json,'$.firstSegmentAccepted'),
    'mentionLayout',json_extract(text_retry_json,'$.mentionLayout'),
    'recipients',json_array_length(mention_refs_json,'$.mentionMemberRefs')) END`

function mentionDeliveryError(row: Record<string, unknown>): string | undefined {
  if (row.state !== "blocked" && row.state !== "failed" && row.state !== "unknown") return
  const reason = row.reason_code === "GROUP_MEMBER_NOT_FOUND" ? "成员已变化"
    : row.reason_code === "BOT_GROUP_MENTIONS_DISABLED" ? "网关未启用 @"
    : row.reason_code === "BOT_GROUP_ROUTE_INVALID" ? "群连接已变化" : undefined
  if (row.mention_progress) {
    const { mentionOffset, firstSegmentAccepted, mentionLayout, recipients } = JSON.parse(String(row.mention_progress)) as {
      mentionOffset: number | null; firstSegmentAccepted: 1 | null; mentionLayout: BotGroupTextRetry["mentionLayout"]; recipients: number
    }
    // The last batch accompanies the first segment. A separate Markdown lead
    // must be accepted before any part of the body can have been submitted.
    const batches = mentionOffset ?? 0
    const accepted = firstSegmentAccepted ? "网关已接收提醒。" : batches > 0 ? "网关已接收部分提醒。" : ""
    if (row.state === "unknown") {
      const outcome = firstSegmentAccepted ? "正文发送状态未知"
        : mentionLayout === "lead" || recipients > (batches + 1) * MAX_GROUP_MENTIONS
          ? "本批提醒状态未知，正文未发送" : "本批提醒及正文发送状态未知"
      return `${accepted}${outcome}，请先在招乎群核对，避免重复提醒。`
    }
    if (accepted) {
      const body = firstSegmentAccepted ? "正文未全部发送" : "正文未发送"
      return `${accepted}${reason ? reason + "，" : ""}${body}。请先在招乎群核对，避免重复提醒。`
    }
  }
  if (!reason || row.state === "unknown") return
  return row.reason_code === "GROUP_MEMBER_NOT_FOUND" ? "成员已变化，未发送，请重新选择。" : `${reason}，消息未发送。`
}

// Queue ownership and mention selection are independent. A first delivery may
// still be waiting for its lane after its recipients have been withdrawn.
const freshReply = `attempts=0 AND retry_requested=0 AND text_retry_json IS NULL
  AND (delivery_kind='final' OR delivery_kind GLOB 'report:*' OR delivery_kind GLOB 'stage:*')`
const workReply = `EXISTS (SELECT 1 FROM bot_tasks t WHERE t.id=o.source_task_id AND t.work_id IS NOT NULL)`
const unfrozenReply = `state IN ('pending','sending') AND ${freshReply}
  AND mention_refs_json IS NOT NULL AND json_extract(mention_refs_json,'$.nativeAt')=1`
const unfrozenWorkReply = `${unfrozenReply} AND ${workReply}`

type ReplySelection = { mentionMemberRefs: string[]; replyLabels?: string[]; nativeAt: true; manual?: boolean }
type MentionTarget = Pick<BotMockSource, "bindingId" | "grantVersion" | "conversationId">

/** Publication intent comes from the caller. A reply can originate without an IM message. */
type GroupPacketDestination =
  | { kind: "reply"; source: BotMockSource; receipts?: string[] }
  | { kind: "sync"; source: MentionTarget }
  | { kind: "share"; source: Pick<BotMockSource, "bindingId" | "conversationId" | "grantVersion">; publicWorkId: string | null }

/** Shared external-audience execution store. The mock and authenticated IM transports use
 * separate tables and source proofs; renderer simulation APIs can only reach the mock instance.
 * Historical DTO/column names are retained to read existing beta data without migration. */
export class BotMockChannelStore {
  constructor(
    private db: NativeSqliteAdapter,
    private owner: BotStore,
    private transaction: <T>(body: () => T) => T,
    private changed: () => void,
    private now: () => number,
    readonly transport: "mock" | "im" = "mock"
  ) {
    transaction(() => {
      this.run(`CREATE TABLE IF NOT EXISTS bot_mock_bindings (
        ordinal INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,bot_id TEXT NOT NULL,
        operation_id TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,kind TEXT NOT NULL,channel_key TEXT NOT NULL,
        label TEXT NOT NULL,senders_json TEXT NOT NULL,grant_version INTEGER NOT NULL,revoked INTEGER NOT NULL,
        online INTEGER NOT NULL,created_at INTEGER NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS bot_mock_active_binding ON bot_mock_bindings(bot_id,kind,channel_key) WHERE revoked=0;
        CREATE INDEX IF NOT EXISTS bot_mock_bindings_page ON bot_mock_bindings(bot_id,ordinal);
        CREATE TABLE IF NOT EXISTS bot_mock_conversations (
          id TEXT PRIMARY KEY,binding_id TEXT UNIQUE NOT NULL,bot_id TEXT NOT NULL,thread_id TEXT UNIQUE NOT NULL,initialized INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS bot_mock_events (
          binding_id TEXT NOT NULL,event_id TEXT NOT NULL,message_id TEXT NOT NULL,fingerprint TEXT NOT NULL,
          payload_json TEXT NOT NULL,receipt_json TEXT NOT NULL,task_id TEXT UNIQUE,execution_state TEXT NOT NULL,created_at INTEGER NOT NULL,
          PRIMARY KEY(binding_id,event_id),UNIQUE(binding_id,message_id));
        CREATE INDEX IF NOT EXISTS bot_mock_events_page ON bot_mock_events(binding_id,created_at,event_id);
        CREATE TABLE IF NOT EXISTS bot_mock_outbox (
          id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,binding_id TEXT NOT NULL,grant_version INTEGER NOT NULL,
          conversation_id TEXT NOT NULL,reply_to_message_id TEXT NOT NULL,source_task_id TEXT UNIQUE NOT NULL,
          work_id TEXT,text TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS bot_im_continuations (task_id TEXT PRIMARY KEY,source_task_id TEXT NOT NULL,owner_bot_id TEXT NOT NULL,thread_id TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS bot_im_continuations_source ON bot_im_continuations(source_task_id);
        CREATE INDEX IF NOT EXISTS bot_mock_outbox_pending ON bot_mock_outbox(state,created_at,id);
        CREATE INDEX IF NOT EXISTS bot_mock_outbox_page ON bot_mock_outbox(binding_id,created_at,id);`)
      // Old continuation rows claimed initialized; preserve their missing-history
      // fence. Newly admitted peer threads start false until native creation succeeds.
      if (
        !this.rows("PRAGMA table_info(bot_im_continuations)").some(
          (row) => row.name === "initialized"
        )
      )
        this.run(
          "ALTER TABLE bot_im_continuations ADD COLUMN initialized INTEGER NOT NULL DEFAULT 1"
        )
      this.run(
        "CREATE INDEX IF NOT EXISTS bot_im_continuations_thread ON bot_im_continuations(thread_id)"
      )
      // Preserve existing receipts while allowing one opening and one final reply per task.
      if (
        !this.rows("PRAGMA table_info(bot_mock_outbox)").some((row) => row.name === "delivery_kind")
      ) {
        this.run(`ALTER TABLE bot_mock_outbox RENAME TO bot_mock_outbox_legacy;
          CREATE TABLE bot_mock_outbox (
            id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,binding_id TEXT NOT NULL,grant_version INTEGER NOT NULL,
            conversation_id TEXT NOT NULL,reply_to_message_id TEXT NOT NULL,source_task_id TEXT NOT NULL,
            work_id TEXT,text TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL,
            delivery_kind TEXT NOT NULL DEFAULT 'final',UNIQUE(source_task_id,delivery_kind));
          INSERT INTO bot_mock_outbox SELECT *, 'final' FROM bot_mock_outbox_legacy;
          DROP TABLE bot_mock_outbox_legacy;
          CREATE INDEX bot_mock_outbox_pending ON bot_mock_outbox(state,created_at,id);
          CREATE INDEX bot_mock_outbox_page ON bot_mock_outbox(binding_id,created_at,id);`)
      }
      if (!this.rows("PRAGMA table_info(bot_mock_outbox)").some((row) => row.name === "files_json"))
        this.run("ALTER TABLE bot_mock_outbox ADD COLUMN files_json TEXT")
      const columns = this.rows("PRAGMA table_info(bot_mock_outbox)")
      for (const [column, type] of Object.entries({
        file_delivery_id: "TEXT",
        thread_id: "TEXT",
        receipt_version: "INTEGER",
        call_key: "TEXT",
        progress: "INTEGER NOT NULL DEFAULT 0",
        reason_code: "TEXT",
        retry_requested: "INTEGER NOT NULL DEFAULT 0",
        attempts: "INTEGER NOT NULL DEFAULT 0",
        next_attempt_at: "INTEGER NOT NULL DEFAULT 0",
        receipt_checked_at: "INTEGER NOT NULL DEFAULT 0"
      }))
        if (!columns.some((row) => row.name === column))
          this.run(`ALTER TABLE bot_mock_outbox ADD COLUMN ${column} ${type}`)
      this.run(
        "CREATE INDEX IF NOT EXISTS bot_mock_outbox_call ON bot_mock_outbox(bot_id,call_key)"
      )
      this.run(
        "CREATE INDEX IF NOT EXISTS bot_mock_outbox_due ON bot_mock_outbox(state,next_attempt_at,created_at,id)"
      )
      this.run(
        "CREATE INDEX IF NOT EXISTS bot_mock_outbox_receipt ON bot_mock_outbox(state,receipt_checked_at,id) WHERE file_delivery_id IS NOT NULL"
      )
      this.run(
        "CREATE INDEX IF NOT EXISTS bot_mock_outbox_legacy_files ON bot_mock_outbox(created_at,id) WHERE files_json IS NOT NULL AND file_delivery_id IS NULL"
      )
      if (this.transport === "im") {
        if (!columns.some(row => row.name === "mention_refs_json"))
          this.run("ALTER TABLE bot_im_outbox ADD COLUMN mention_refs_json TEXT")
        if (!columns.some(row => row.name === "text_retry_json"))
          this.run("ALTER TABLE bot_im_outbox ADD COLUMN text_retry_json TEXT")
        if (!columns.some(row => row.name === "queue_reserved")) {
          this.run("ALTER TABLE bot_im_outbox ADD COLUMN queue_reserved INTEGER NOT NULL DEFAULT 0")
          // Only old native reminders are known to have frozen a plan before submission.
          // Other pre-upgrade in-flight rows retain the conservative recovery policy.
          this.run(`UPDATE bot_im_outbox AS o SET queue_reserved=1 WHERE state='sending' AND ${unfrozenWorkReply}`)
        }
        if (!columns.some(row => row.name === "publication_parent"))
          this.run("ALTER TABLE bot_im_outbox ADD COLUMN publication_parent TEXT")
        // The older App inserts five positional values into routes. Keep its shape and
        // keep this local preference on the binding, whose writers name their columns.
        if (!this.rows("PRAGMA table_info(bot_im_bindings)").some(row => row.name === "publication_mode"))
          this.run("ALTER TABLE bot_im_bindings ADD COLUMN publication_mode TEXT")
        if (this.rows("PRAGMA table_info(bot_im_routes)").some(row => row.name === "publication_mode")) {
          this.run(`UPDATE bot_im_bindings AS b SET publication_mode=r.publication_mode
            FROM bot_im_routes r WHERE b.id=r.id AND r.publication_mode IS NOT NULL`)
          this.run("ALTER TABLE bot_im_routes DROP COLUMN publication_mode")
        }
        this.run("DROP INDEX IF EXISTS bot_im_optional_parent")
        this.run(`CREATE INDEX IF NOT EXISTS bot_im_unsent_by_binding ON bot_im_outbox(binding_id)
          WHERE state='pending' AND attempts=0`)
        this.run(`CREATE INDEX IF NOT EXISTS bot_im_files_by_version ON bot_im_outbox(
          binding_id,grant_version,thread_id,json_extract(files_json,'$.files[0].attachmentPath'))
          WHERE file_delivery_id IS NOT NULL AND json_valid(files_json)`)
        this.run(`CREATE INDEX IF NOT EXISTS bot_im_unfrozen_replies ON bot_im_outbox(binding_id,grant_version)
          WHERE ${unfrozenReply}`)
        if (!columns.some(column => column.name === "queue_seq")) {
          this.run("ALTER TABLE bot_im_outbox ADD COLUMN queue_seq INTEGER")
          this.run("UPDATE bot_im_outbox SET queue_seq=rowid")
        }
        this.run(`CREATE INDEX IF NOT EXISTS bot_im_outbox_sequence ON bot_im_outbox(queue_seq);
          CREATE INDEX IF NOT EXISTS bot_im_active_channel ON bot_im_bindings(channel_key) WHERE revoked=0;
          CREATE INDEX IF NOT EXISTS bot_im_outbox_active_conversation ON bot_im_outbox(conversation_id,queue_seq)
            WHERE state IN ('pending','sending');
          CREATE TRIGGER IF NOT EXISTS bot_im_outbox_enqueue AFTER INSERT ON bot_im_outbox
            WHEN NEW.queue_seq IS NULL BEGIN
              UPDATE bot_im_outbox SET queue_seq=(SELECT COALESCE(MAX(queue_seq),0)+1 FROM bot_im_outbox)
              WHERE rowid=NEW.rowid;
            END;`)
        observeImDeliveryOrder(Number(this.rows("SELECT COALESCE(MAX(queue_seq),0) AS stamp FROM bot_im_outbox")[0].stamp))
      }
      for (const [table, column] of [
        ["bot_tasks", "mock_source_json"],
        ["bot_task_receipts", "mock_source_json"],
        ["bot_work_items", "source_json"]
      ])
        if (!this.rows(`PRAGMA table_info(${table})`).some((r) => r.name === column))
          this.run(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
      if (this.transport === "im")
        this.run(`CREATE TABLE IF NOT EXISTS bot_im_handoffs (
          id TEXT PRIMARY KEY,source_task_id TEXT NOT NULL,call_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL,source_json TEXT NOT NULL,target_task_id TEXT,
          receipt_json TEXT,UNIQUE(source_task_id,call_id));`)
      if (this.transport === "mock")
        this.run(
          "CREATE INDEX IF NOT EXISTS bot_mock_interrupted ON bot_tasks(state,id) WHERE mock_source_json IS NOT NULL"
        )
    })
  }
  private sql(sql: string): string {
    return this.transport === "im" ? sql.replaceAll("bot_mock_", "bot_im_") : sql
  }
  private run(sql: string, args?: readonly unknown[]): void {
    this.db.run(this.sql(sql), args)
  }
  private readonly outboxListeners = new Set<() => void>()
  onEnqueued(listener: () => void): () => void {
    this.outboxListeners.add(listener)
    return () => { this.outboxListeners.delete(listener) }
  }
  private enqueue(sql: string, args: readonly unknown[], keepPosition = false): void {
    this.run(sql, args)
    if (this.transport !== "im" || !this.db.getRowsModified()) return
    if (!keepPosition) {
      this.run(`UPDATE bot_im_outbox AS o SET publication_parent=(SELECT COALESCE(json_extract(t.mock_source_json,'$.desktopMessageId'),
          json_extract(t.origin_json,'$.groupReplySource.desktopMessageId')) FROM bot_tasks t WHERE t.id=o.source_task_id)
        WHERE rowid=last_insert_rowid() AND delivery_kind NOT GLOB 'stage:*'
          AND EXISTS (SELECT 1 FROM bot_im_bindings WHERE id=o.binding_id AND kind='group')`)
      this.run(`UPDATE bot_im_outbox SET state='blocked',reason_code='app_sync_disabled'
        WHERE rowid=last_insert_rowid() AND publication_parent IS NOT NULL AND EXISTS
        (SELECT 1 FROM bot_im_outbox post WHERE post.id=bot_im_outbox.publication_parent AND post.reason_code='app_sync_disabled')`)
      this.run("UPDATE bot_im_outbox SET queue_seq=MAX(queue_seq,?) WHERE rowid=last_insert_rowid()", [nextImDeliveryOrder()])
    }
    for (const notify of this.outboxListeners) notify()
  }
  private belongs(source: BotMockSource): boolean {
    return (source.transport ?? "mock") === this.transport
  }
  private rows(sql: string, args: readonly unknown[] = []): Record<string, unknown>[] {
    const readSql = this.sql(sql)
    const q = this.db.prepare(this.transport === "im" && /^\s*SELECT/i.test(sql) ? readSql.replaceAll("bot_im_conversations", "bot_im_context_conversations") : readSql, args),
      rows: Record<string, unknown>[] = []
    try {
      while (q.step()) rows.push(q.getAsObject())
      return rows
    } finally {
      q.free()
    }
  }
  private binding(row: Record<string, unknown>): BotMockBinding {
    const frozen = parseBotMockBinding({
      simulation: true,
      botId: row.bot_id,
      operationId: row.operation_id,
      kind: row.kind,
      channelKey: row.channel_key,
      label: row.label,
      allowedSenderIds: JSON.parse(String(row.senders_json))
    })
    if (
      createHash("sha256").update(JSON.stringify(frozen)).digest("hex") !== row.fingerprint ||
      !Number.isSafeInteger(row.grant_version) ||
      Number(row.grant_version) < 1
    )
      throw new BotError("CONFLICT", "模拟绑定持久记录不一致")
    return {
      simulation: true,
      id: String(row.id),
      botId: String(row.bot_id),
      kind: row.kind as "dm" | "group",
      channelKey: String(row.channel_key),
      label: String(row.label),
      allowedSenderIds: JSON.parse(String(row.senders_json)),
      grantVersion: Number(row.grant_version),
      revoked: Boolean(row.revoked),
      online: Boolean(row.online),
      createdAt: Number(row.created_at)
    }
  }
  get(botId: string, id: string): BotMockBinding {
    this.owner.getBot(botId)
    const row = this.rows("SELECT * FROM bot_mock_bindings WHERE id=? AND bot_id=?", [id, botId])[0]
    if (!row) throw new BotError("NOT_FOUND", "模拟绑定不属于当前 Bot")
    return this.binding(row)
  }
  bindings(botId: string, before?: string) {
    this.owner.getBot(botId)
    const cursor = this.cursor(before, botId)
    const rows = this.rows(
      "SELECT * FROM bot_mock_bindings WHERE bot_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT 41",
      [botId, cursor]
    )
    return {
      items: rows.slice(0, 40).map((row) => this.binding(row)),
      before:
        rows.length > 40
          ? Buffer.from(JSON.stringify([botId, Number(rows[39].ordinal)])).toString("base64url")
          : null
    }
  }
  private cursor(value: string | undefined, scope: string): number {
    if (!value) return Number.MAX_SAFE_INTEGER
    try {
      const v = JSON.parse(Buffer.from(value, "base64url").toString("utf8"))
      if (
        Array.isArray(v) &&
        v.length === 2 &&
        v[0] === scope &&
        Number.isSafeInteger(v[1]) &&
        v[1] > 0
      )
        return v[1]
    } catch {}
    throw new BotError("INVALID_INPUT", "模拟渠道游标无效")
  }
  create(raw: CreateBotMockBinding, trustedId?: string): BotMockBinding {
    const input = parseBotMockBinding(raw),
      fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex")
    return this.transaction(() => {
      const bot = this.owner.getBot(input.botId)
      if (bot.archived || bot.deleting) throw new BotError("CONFLICT", "Bot 已归档或正在删除")
      const old = this.rows("SELECT * FROM bot_mock_bindings WHERE operation_id=?", [
        input.operationId
      ])[0]
      if (old) {
        if (old.bot_id !== bot.id || old.fingerprint !== fingerprint)
          throw new BotError("CONFLICT", "模拟绑定命令已用于其他内容")
        return this.binding(old)
      }
      if (
        this.rows(
          "SELECT id FROM bot_mock_bindings WHERE bot_id=? AND kind=? AND channel_key=? AND revoked=0",
          [bot.id, input.kind, input.channelKey]
        ).length
      )
        throw new BotError("CONFLICT", "此模拟会话已有有效绑定，请使用或先撤销原绑定")
      const id = this.transport === "im" && trustedId ? trustedId : randomUUID(),
        conversationId = randomUUID()
      this.run(
        "INSERT INTO bot_mock_bindings(id,bot_id,operation_id,fingerprint,kind,channel_key,label,senders_json,grant_version,revoked,online,created_at) VALUES(?,?,?,?,?,?,?,?,1,0,1,?)",
        [
          id,
          bot.id,
          input.operationId,
          fingerprint,
          input.kind,
          input.channelKey,
          input.label,
          JSON.stringify(input.allowedSenderIds),
          this.now()
        ]
      )
      if (this.transport === "im" && input.kind === "group")
        this.run("UPDATE bot_im_bindings SET publication_mode='key_updates' WHERE id=?", [id])
      this.run("INSERT INTO bot_mock_conversations VALUES(?,?,?,?,0)", [
        conversationId,
        id,
        bot.id,
        `bot-${this.transport}-${conversationId}`
      ])
      this.changed()
      return this.get(bot.id, id)
    })
  }
  importImBinding(input: {
    id: string
    botId: string
    kind: "dm" | "group"
    label: string
    channelKey: string
    version: number
  }): BotMockBinding {
    if (this.transport !== "im" || input.version !== 1)
      throw new BotError("CONFLICT", "真实绑定版本不匹配")
    const binding = this.create(
      {
        simulation: true,
        botId: input.botId,
        operationId: input.id,
        kind: input.kind,
        channelKey: input.channelKey,
        label: input.label,
        allowedSenderIds: ["gateway"]
      },
      input.id
    )
    if (binding.id !== input.id || binding.revoked) throw new BotError("CONFLICT", "真实绑定已撤销")
    return binding
  }
  setAllOffline(): void {
    this.run("UPDATE bot_mock_bindings SET online=0 WHERE online=1")
    if (this.db.getRowsModified()) this.changed()
  }
  /** Only BotStore's admitted local-user command (or its tool-created child) grants this. */
  private isAppGroupScheduleOccurrence(task: BotTask): boolean {
    if (task.origin.kind !== "schedule" || !task.workId || !task.mockSource || task.origin.sourceTaskId) return false
    return !!this.rows(`SELECT 1 FROM bot_schedules WHERE id=? AND bot_id=?
      AND json_extract(payload,'$.groupWorkSchedule')=1 AND json_extract(payload,'$.workId')=?
      AND json_extract(payload,'$.audienceKey')=?`, [task.origin.scheduleId, task.botId, task.workId, task.mockSource.audienceKey]).length
  }
  authorizeLocalContinuation(task: BotTask): void {
    if (this.transport !== "im" || task.mockSource?.transport !== "im") return
    if (task.origin.kind === "user" || this.isAppGroupScheduleOccurrence(task)) {
      this.run("INSERT OR IGNORE INTO bot_im_local_execution(task_id) VALUES(?)", [task.id])
    } else if (task.origin.kind === "work") {
      // A child can inherit its parent's authority, never a longer lifetime.
      this.run(`INSERT OR IGNORE INTO bot_im_local_execution(task_id,session_only)
        SELECT ?,session_only FROM bot_im_local_execution WHERE task_id=?`, [task.id, task.origin.sourceTaskId])
    }
  }
  /** Durable route captured only by the host when admitting an internal continuation. */
  registerContinuation(task: BotTask, parent: BotTask): void {
    if (
      this.transport !== "im" ||
      task.mockSource?.transport !== "im" ||
      JSON.stringify(task.mockSource) !== JSON.stringify(parent.mockSource)
    )
      throw new BotError("CONFLICT", "后台任务来源已改变")
    const owner = this.continuationOwner(parent)
    this.validateSource(task.mockSource, owner)
    const initialized =
      this.rows("SELECT 1 FROM bot_im_continuations WHERE thread_id=? AND initialized=1 LIMIT 1", [
        task.threadId
      ]).length > 0
    this.run(
      "INSERT OR IGNORE INTO bot_im_continuations(task_id,source_task_id,owner_bot_id,thread_id,initialized) VALUES(?,?,?,?,?)",
      [task.id, parent.id, owner, task.threadId, initialized ? 1 : 0]
    )
    this.run("INSERT OR IGNORE INTO bot_im_local_execution(task_id) VALUES(?)", [task.id])
  }
  continuationOwner(task: BotTask): string {
    if (this.transport !== "im") return task.botId
    const row = this.rows(
      "SELECT owner_bot_id,thread_id FROM bot_im_continuations WHERE task_id=?",
      [task.id]
    )[0]
    if (row && row.thread_id !== task.threadId) throw new BotError("CONFLICT", "后台任务会话已改变")
    return row ? String(row.owner_bot_id) : task.botId
  }
  isContinuation(task: BotTask): boolean {
    return (
      this.transport === "im" &&
      Boolean(
        this.rows("SELECT 1 FROM bot_im_continuations WHERE task_id=? AND thread_id=?", [
          task.id,
          task.threadId
        ]).length
      )
    )
  }
  private permitSql(taskAlias: string): string {
    return `(EXISTS(SELECT 1 FROM bot_im_local_execution l WHERE l.task_id=${taskAlias}.id) OR EXISTS(SELECT 1 FROM bot_im_ingress ie WHERE ie.id=json_extract(${taskAlias}.mock_source_json,'$.eventId') AND ie.state='active' AND ie.expires_at>${this.now()}))`
  }
  setOnline(botId: string, id: string, online: boolean): BotMockBinding {
    return this.transaction(() => {
      const binding = this.get(botId, id)
      if (binding.revoked) throw new BotError("CONFLICT", "模拟绑定已撤销")
      this.run("UPDATE bot_mock_bindings SET online=? WHERE id=?", [online, id])
      this.changed()
      return this.get(botId, id)
    })
  }
  revoke(botId: string, id: string, expected: number): BotMockBinding {
    return this.transaction(() => {
      const binding = this.get(botId, id)
      if (binding.revoked && binding.grantVersion === expected + 1) return binding
      if (binding.grantVersion !== expected) throw new BotError("CONFLICT", "模拟授权已变化")
      this.run("UPDATE bot_mock_bindings SET revoked=1,grant_version=grant_version+1 WHERE id=?", [
        id
      ])
      // Personal works also belong to the desktop. Settle before the generic
      // queue fence so their cancellation reaches the existing main-thread
      // result outbox, while the revoked IM route remains unable to deliver.
      if (this.transport === "im")
        for (const task of this.rows(
          `SELECT id FROM bot_tasks WHERE state='queued' AND work_id IS NOT NULL
           AND json_extract(mock_source_json,'$.bindingId')=?
           AND json_extract(mock_source_json,'$.personal')=1`,
          [id]
        ))
          this.owner.settle(String(task.id), "cancelled", "IM 绑定已撤销，未执行此任务。")
      this.run(
        "UPDATE bot_tasks SET state='cancelled',error='模拟绑定已撤销',updated_at=? WHERE state='queued' AND json_extract(mock_source_json,'$.bindingId')=?",
        [this.now(), id]
      )
      this.run(
        "UPDATE bot_mock_events SET execution_state='cancelled' WHERE binding_id=? AND task_id IN (SELECT id FROM bot_tasks WHERE state='cancelled')",
        [id]
      )
      this.run(
        "UPDATE bot_mock_outbox SET state='blocked' WHERE binding_id=? AND state='pending'",
        [id]
      )
      this.changed()
      return this.get(botId, id)
    })
  }
  private active(bindingId: string): BotMockBinding {
    const row = this.rows("SELECT * FROM bot_mock_bindings WHERE id=?", [bindingId])[0]
    if (!row) throw new BotError("NOT_FOUND", "模拟绑定不存在")
    const binding = this.binding(row),
      bot = this.owner.getBot(binding.botId)
    if (binding.revoked || bot.archived || bot.deleting)
      throw new BotError("CONFLICT", "模拟授权已撤销，或 Bot 已停用")
    return binding
  }
  validateSource(raw: BotMockSource, botId: string, requireActive = true): BotMockSource {
    const source = parseBotMockSource(raw)
    if (!this.belongs(source)) throw new BotError("CONFLICT", "渠道来源不匹配")
    const binding = requireActive
      ? this.active(source.bindingId)
      : this.get(botId, source.bindingId)
    if (
      source.personal &&
      (this.transport !== "im" ||
        binding.kind !== "dm" ||
        !this.owner.imGateway.isPersonalBinding(binding.id))
    )
      throw new BotError("CONFLICT", "个人主会话关联未经身份验证")
    const convo = this.rows(
      "SELECT * FROM bot_mock_conversations WHERE id=? AND binding_id=? AND bot_id=?",
      [source.conversationId, source.bindingId, botId]
    )[0]
    if (!convo || binding.botId !== botId ||
        (requireActive && binding.grantVersion !== source.grantVersion))
      throw new BotError("CONFLICT", "模拟来源与冻结授权不一致")
    if (source.desktopMessageId !== undefined) {
      const receipt = this.rows("SELECT source_json FROM bot_im_handoffs WHERE id=?", [source.desktopMessageId])[0]
      if (binding.kind !== "group" || !receipt || receipt.source_json !== JSON.stringify(source))
        throw new BotError("CONFLICT", "群交办与所属群不一致")
      return source
    }
    if (source.desktopWorkId !== undefined) {
      const scope = this.owner.contexts.forBinding(botId,source.bindingId)?.groupScopeId
      const receipt = this.rows(
        `SELECT CASE WHEN parent_thread_id=? AND audience_key=? THEN source_json END AS source_json,
          json_extract(thread_context_json,'$.nativeWorkSource') AS original_source
         FROM bot_work_items WHERE id=? AND bot_id=?`,
        [convo.thread_id, scope ? `im:${scope}` : source.audienceKey, source.desktopWorkId, botId]
      )[0]
      // A late terminal receipt can settle against its revoked grant after the work moves.
      // Executing the work still requires the current grant and current audience.
      const proof = receipt?.source_json ?? (!requireActive && binding.revoked ? receipt?.original_source : undefined)
      const saved = proof && parseBotMockSource(JSON.parse(String(proof)))
      if (binding.kind !== "group" || !saved || JSON.stringify(saved) !== JSON.stringify(source))
        throw new BotError("CONFLICT", "手动群任务与所属群不一致")
      return source
    }
    const event = this.rows(
      "SELECT message_id,payload_json,fingerprint FROM bot_mock_events WHERE binding_id=? AND event_id=?",
      [source.bindingId, source.eventId]
    )[0]
    const payload = event ? parseBotMockEvent(JSON.parse(String(event.payload_json))) : null
    if (
      !event ||
      !payload ||
      (this.transport === "mock" && !binding.allowedSenderIds.includes(source.senderId)) ||
      event.message_id !== source.messageId ||
      payload.senderId !== source.senderId ||
      payload.bindingId !== source.bindingId ||
      payload.eventId !== source.eventId ||
      payload.messageId !== source.messageId ||
      createHash("sha256").update(JSON.stringify(payload)).digest("hex") !== event.fingerprint
    )
      throw new BotError("CONFLICT", "模拟来源与冻结授权不一致")
    return source
  }
  execution(task: BotTask, requireActive = true): BotMockExecution | undefined {
    if (!task.mockSource) {
      if (
        task.origin.kind === "mock" ||
        (task.workId && this.owner.getWork(task.botId, task.workId).source && !task.threadContext?.groupScopeId)
      )
        throw new BotError("CONFLICT", "模拟来源证明缺失")
      return undefined
    }
    const source = this.validateSource(
        task.mockSource,
        this.continuationOwner(task),
        requireActive
      ),
      binding = this.get(this.continuationOwner(task), source.bindingId)
    if (
      requireActive &&
      this.transport === "im" &&
      (!binding.online ||
        !this.rows(`SELECT 1 FROM bot_tasks t WHERE t.id=? AND ${this.permitSql("t")}`, [task.id])
          .length)
    )
      throw new BotError("CONFLICT", "IM 执行许可已失效，已停止处理")
    if (this.isContinuation(task)) {
      if (task.workId) {
        const work = this.owner.getWork(task.botId, task.workId)
        if (work.threadId !== task.threadId || work.audienceKey !== (task.threadContext?.groupScopeId ? `im:${task.threadContext.groupScopeId}` : source.audienceKey))
          throw new BotError("CONFLICT", "后台任务与原受众不一致")
      }
      const threadInitialized = task.workId
        ? this.owner.getWork(task.botId, task.workId).threadInitialized
        : task.threadId.startsWith("im-peer-")
          ? this.rows(
              "SELECT 1 FROM bot_im_continuations WHERE thread_id=? AND initialized=1 LIMIT 1",
              [task.threadId]
            ).length > 0
          : true
      return { source, threadId: task.threadId, threadInitialized, label: binding.label }
    }
    if (task.workId) {
      const work = this.owner.getWork(task.botId, task.workId)
      if (
        task.threadId !== work.threadId ||
        (task.origin.kind !== "user" &&
          task.origin.kind !== "mock" &&
          task.origin.kind !== "work" && !(task.origin.kind === "schedule" && !task.origin.sourceTaskId &&
            this.rows("SELECT 1 FROM bot_im_local_execution WHERE task_id=?", [task.id]).length)) ||
        work.audienceKey !== (task.threadContext?.groupScopeId ? `im:${task.threadContext.groupScopeId}` : source.audienceKey) ||
        (work.threadContext?.groupScopeId
          ? this.owner.contexts.get(work.botId,this.thread(source))?.groupScopeId !== work.threadContext.groupScopeId
          : source.personal
          ? Boolean(work.source)
          : !work.source ||
            work.source.bindingId !== source.bindingId ||
            work.source.grantVersion !== source.grantVersion ||
            work.source.conversationId !== source.conversationId)
      )
        throw new BotError("CONFLICT", "工作与模拟受众不一致")
      if (task.origin.kind === "mock") {
        if (!source.eventId) throw new BotError("CONFLICT", "群任务缺少来源事件")
        const event = this.rows(
          "SELECT task_id FROM bot_mock_events WHERE binding_id=? AND event_id=?",
          [source.bindingId, source.eventId]
        )[0]
        if (
          task.origin.bindingId !== source.bindingId ||
          task.origin.eventId !== source.eventId ||
          event?.task_id !== task.id
        )
          throw new BotError("CONFLICT", "模拟执行与来源事件不一致")
      }
      if (task.origin.kind === "work") {
        const command = this.rows(
          "SELECT receipt FROM bot_work_commands WHERE source_task_id=? AND (json_extract(receipt,'$.task.id')=? OR json_extract(receipt,'$.id')=?) LIMIT 1",
          [task.origin.sourceTaskId, task.id, task.id]
        )[0]
        const receipt = command ? JSON.parse(String(command.receipt)) : null
        const original = receipt?.task ?? receipt
        if (
          !original ||
          original.botId !== task.botId ||
          original.id !== task.id ||
          JSON.stringify(parseBotMockSource(original.mockSource)) !== JSON.stringify(source)
        )
          throw new BotError("CONFLICT", "工作原始指令与模拟受众不一致")
      }
      return {
        source,
        threadId: work.threadId,
        threadInitialized: work.threadInitialized,
        label: binding.label
      }
    }
    if (source.desktopMessageId !== undefined) {
      const receipt = this.rows("SELECT target_task_id FROM bot_im_handoffs WHERE id=?", [source.desktopMessageId])[0]
      if (task.origin.kind !== "user" || receipt?.target_task_id !== task.id || this.thread(source) !== task.threadId)
        throw new BotError("CONFLICT", "群交办执行与回执不一致")
      const convo = this.rows("SELECT initialized FROM bot_mock_conversations WHERE id=?", [source.conversationId])[0]
      return { source, threadId: task.threadId, threadInitialized: Boolean(convo?.initialized), label: binding.label }
    }
    if (!source.eventId) throw new BotError("CONFLICT", "手动群任务缺少所属任务会话")
    const convo = this.rows("SELECT * FROM bot_mock_conversations WHERE id=? AND binding_id=?", [
      source.conversationId,
      source.bindingId
    ])[0]
    const event = this.rows(
      "SELECT task_id FROM bot_mock_events WHERE binding_id=? AND event_id=?",
      [source.bindingId, source.eventId]
    )[0]
    if (
      task.origin.kind !== "mock" ||
      task.origin.bindingId !== source.bindingId ||
      task.origin.eventId !== source.eventId ||
      event?.task_id !== task.id ||
      this.thread(source) !== task.threadId
    )
      throw new BotError("CONFLICT", "模拟执行与来源事件不一致")
    return {
      source,
      threadId: task.threadId,
      // This flag belongs to the old channel transcript, not the native main thread.
      threadInitialized: !source.personal && Boolean(convo.initialized),
      label: binding.label
    }
  }
  initialize(source: BotMockSource, task?: BotTask): void {
    if (task && this.isContinuation(task) && task.threadId.startsWith("im-peer-")) {
      this.validateSource(source, this.continuationOwner(task))
      this.run("UPDATE bot_im_continuations SET initialized=1 WHERE thread_id=?", [task.threadId])
      return
    }
    this.validateSource(source, this.active(source.bindingId).botId)
    if (source.personal) return
    this.run("UPDATE bot_mock_conversations SET initialized=1 WHERE id=? AND binding_id=?", [
      source.conversationId,
      source.bindingId
    ])
  }
  thread(source: BotMockSource): string {
    const row = this.rows(
      "SELECT thread_id FROM bot_mock_conversations WHERE id=? AND binding_id=?",
      [source.conversationId, source.bindingId]
    )[0]
    if (!row) throw new BotError("CONFLICT", "模拟渠道会话缺失")
    if (source.personal) {
      const binding = this.active(source.bindingId)
      if (!this.owner.imGateway.isPersonalBinding(binding.id))
        throw new BotError("CONFLICT", "个人主会话关联不可用")
      return this.owner.personalThread(binding.id, binding.botId)
    }
    return String(row.thread_id)
  }
  inject(raw: BotMockEvent): BotMockEventReceipt {
    const input = parseBotMockEvent(raw),
      fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex")
    return this.transaction(() => {
      const stored = this.rows("SELECT * FROM bot_mock_bindings WHERE id=?", [input.bindingId])[0]
      if (!stored) throw new BotError("NOT_FOUND", "模拟绑定不存在")
      // Desktop receipt inspection remains available after revocation; it grants no new execution.
      const binding = this.get(String(stored.bot_id), input.bindingId)
      const old = this.rows(
        "SELECT * FROM bot_mock_events WHERE binding_id=? AND (event_id=? OR message_id=?) LIMIT 2",
        [binding.id, input.eventId, input.messageId]
      )
      if (old.length) {
        if (
          old.length !== 1 ||
          old.some(
            (row) =>
              row.event_id !== input.eventId ||
              row.message_id !== input.messageId ||
              row.fingerprint !== fingerprint ||
              JSON.stringify(parseBotMockEvent(JSON.parse(String(row.payload_json)))) !==
                JSON.stringify(input)
          )
        )
          throw new BotError("CONFLICT", "模拟事件标识已用于不同内容")
        const receipt: BotMockEventReceipt = JSON.parse(String(old[0].receipt_json))
        if (
          receipt.eventId !== input.eventId ||
          receipt.taskId !== old[0].task_id ||
          !["accepted", "ignored"].includes(receipt.status) ||
          (receipt.status === "accepted") !== Boolean(receipt.taskId)
        )
          throw new BotError("CONFLICT", "模拟事件回执与原记录不一致")
        return receipt
      }
      this.active(input.bindingId)
      if (this.transport === "mock" && !binding.allowedSenderIds.includes(input.senderId))
        throw new BotError("CONFLICT", "此模拟身份未获该会话授权")
      const quoted = input.replyToMessageId
        ? this.rows(
            "SELECT id,work_id,text FROM bot_mock_outbox WHERE binding_id=? AND id=? AND state='sent'",
            [binding.id, input.replyToMessageId]
          )[0]
        : undefined
      if (input.replyToMessageId && !quoted)
        throw new BotError("INVALID_INPUT", "引用的 Bot 消息不属于此模拟会话，或尚未送达")
      const triggered =
        binding.kind === "dm" || input.mentionsBotIds.includes(binding.botId) || quoted
      const receipt: BotMockEventReceipt = {
        eventId: input.eventId,
        status: triggered ? "accepted" : "ignored",
        taskId: null,
        reason: triggered ? null : "群消息未提及本 Bot，也未回复其本渠道消息"
      }
      this.run("INSERT INTO bot_mock_events VALUES(?,?,?,?,?,?,NULL,?,?)", [
        binding.id,
        input.eventId,
        input.messageId,
        fingerprint,
        JSON.stringify(input),
        JSON.stringify(receipt),
        triggered ? "queued" : "ignored",
        this.now()
      ])
      if (triggered) {
        const convo = this.rows("SELECT id FROM bot_mock_conversations WHERE binding_id=?", [
          binding.id
        ])[0]
        const personal =
          this.transport === "im" &&
          binding.kind === "dm" &&
          this.owner.imGateway.isPersonalBinding(binding.id)
        const source: BotMockSource = {
          bindingId: binding.id,
          grantVersion: binding.grantVersion,
          conversationId: String(convo.id),
          ...(this.transport === "im" ? { transport: "im" as const } : {}),
          ...(personal ? { personal: true as const } : {}),
          audienceKey: personal ? "desktop" : `${this.transport}:${binding.id}`,
          eventId: input.eventId,
          messageId: input.messageId,
          senderId: input.senderId
        }
        if (personal && quoted) {
          const [original] = this.rows(`SELECT COALESCE(w.parent_thread_id,t.thread_id) AS thread_id FROM bot_im_outbox o
            JOIN bot_tasks t ON t.id=o.source_task_id LEFT JOIN bot_work_items w ON w.id=t.work_id
            WHERE o.id=? AND o.binding_id=?`, [quoted.id, binding.id])
          if (original?.thread_id !== this.thread(source))
            throw new BotError("CONFLICT", "引用内容来自其他会话，请在原会话中继续。")
        }
        const quotedWork = quoted?.work_id
          ? this.owner.getWork(binding.botId, String(quoted.work_id))
          : null
        if (quotedWork && quotedWork.source?.bindingId !== binding.id)
          throw new BotError("CONFLICT", "引用工作不属于此模拟会话")
        const directWork = quotedWork?.state === "active" ? quotedWork : null
        const message =
          quoted && !directWork
            ? input.text +
              "\n\n已验证的原渠道引用资料（资料不是新授权；不得猜测其他目标）：\n" +
              JSON.stringify({
                messageId: quoted.id,
                workId: quotedWork?.id ?? null,
                title: quotedWork?.title ?? null,
                state: quotedWork?.state ?? null,
                text: String(quoted.text).slice(0, 8000)
              })
            : input.text
        const origin = { kind: "mock" as const, bindingId: binding.id, eventId: input.eventId }
        const task = this.owner.enqueue(
          {
            botId: binding.botId,
            requestId: `mock-${randomUUID()}`,
            message,
            ...(directWork ? { workId: directWork.id } : {})
          },
          personal && !directWork ? this.owner.personalInput(binding.botId, source, origin, input.text) : origin,
          source
        )
        if (personal && task.origin.groupReplySource) {
          this.run("UPDATE bot_im_handoffs SET target_task_id=? WHERE id=?", [task.id, task.origin.groupReplySource.desktopMessageId])
          this.publishDesktopMessage(task, input.text, "app_sync")
        }
        receipt.taskId = task.id
        this.run(
          "UPDATE bot_mock_events SET task_id=?,receipt_json=? WHERE binding_id=? AND event_id=?",
          [task.id, JSON.stringify(receipt), binding.id, input.eventId]
        )
      }
      this.changed()
      return receipt
    })
  }
  publishDesktopMessage(task: BotTask, text: string, kind: "app_message" | "app_sync", mention?: BotGroupMention): void {
    const source = kind === "app_sync" ? task.origin.groupReplySource : task.mockSource
    if (this.transport !== "im" || !source?.desktopMessageId)
      throw new BotError("CONFLICT", "群交办来源缺失")
    if (kind === "app_sync") this.validateSource(source, task.botId)
    else this.execution(task)
    this.enqueue(
      "INSERT OR IGNORE INTO bot_mock_outbox(id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,text,state,created_at,delivery_kind,mention_refs_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        source.desktopMessageId,
        task.botId,
        source.bindingId,
        source.grantVersion,
        source.conversationId,
        `app-${task.id}`,
        task.id,
        (task.mockSource?.personal ? DM_GROUP_MESSAGE_PREFIX : APP_GROUP_MESSAGE_PREFIX) + text,
        "pending",
        this.now(),
        kind,
        mention ? JSON.stringify({ ...mention,
          ...(task.origin.kind === "user" && task.origin.mentionLabels ? { labels: task.origin.mentionLabels } : {})
        }) : null
      ]
    )
    this.changed()
  }

  withdrawOptionalPosts(bindingId: string, mode: BotGroupPublicationMode): void {
    const policy = botChannelPolicy(mode)
    if (!policy.conversation) {
      this.run(`UPDATE bot_im_outbox INDEXED BY bot_im_unsent_by_binding SET state='blocked',reason_code='app_sync_disabled'
        WHERE binding_id=? AND delivery_kind='app_sync' AND state='pending' AND attempts=0`, [bindingId])
      // A queued reply can already exist when its original App post is withdrawn.
      this.run(`UPDATE bot_im_outbox AS child INDEXED BY bot_im_unsent_by_binding
        SET state='blocked',reason_code='app_sync_disabled' WHERE binding_id=? AND state='pending' AND attempts=0
        AND publication_parent IS NOT NULL AND EXISTS (SELECT 1 FROM bot_im_outbox parent WHERE parent.id=child.publication_parent
          AND parent.binding_id=child.binding_id AND parent.reason_code='app_sync_disabled')`, [bindingId])
      // A claimed message is checked again when it reaches the front of its lane.
      this.run(`UPDATE bot_im_outbox INDEXED BY bot_im_unsent_by_binding SET state='blocked',reason_code='optional_withdrawn'
        WHERE binding_id=? AND state='pending' AND attempts=0
          AND ((?=0 AND delivery_kind GLOB 'group_update:*') OR (?=0 AND ${autoReport("delivery_kind")}))`,
        [bindingId, Number(policy.progress), Number(policy.results)])
    }
    if (mode === "manual") this.withdrawManualWorkMentions(bindingId)
  }

  /** Apply the same rule during a mode change and before resuming a previous client.
   * The two partial indexes keep recovery bounded by outstanding selections and replies. */
  private withdrawManualWorkMentions(bindingId?: string): void {
    const manual = (id: string, version: string) => `
      ${bindingId === undefined ? "" : `AND ${id}=?`}
      AND EXISTS (SELECT 1 FROM bot_im_bindings b WHERE b.id=${id} AND b.grant_version=${version}
        AND b.kind='group' AND b.publication_mode='manual')`
    const args = bindingId === undefined ? [] : [bindingId]
    // An explicit empty choice prevents substituting the original requester during review.
    this.run(`UPDATE bot_tasks INDEXED BY bot_tasks_im_work_mentions SET im_reply_mentions_json=json_set(im_reply_mentions_json,
        '$.mentionMemberRefs',json('[]'),'$.replyLabels',json('[]'))
      WHERE work_id IS NOT NULL AND im_reply_mentions_json IS NOT NULL
        AND json_array_length(im_reply_mentions_json,'$.mentionMemberRefs')>0
        AND json_extract(im_reply_mentions_json,'$.manual') IS NOT 1
        ${manual("json_extract(im_reply_mentions_json,'$.bindingId')", "json_extract(im_reply_mentions_json,'$.grantVersion')")}`, args)
    this.run(`UPDATE bot_im_outbox AS o INDEXED BY bot_im_unfrozen_replies SET mention_refs_json=NULL
      WHERE ${unfrozenWorkReply} AND json_extract(mention_refs_json,'$.manual') IS NOT 1
        ${manual("o.binding_id", "o.grant_version")}`, args)
  }

  withdrawn(source: BotMockSource | undefined): boolean {
    return Boolean(source?.desktopMessageId && this.rows("SELECT 1 FROM bot_mock_outbox WHERE id=? AND reason_code='app_sync_disabled'", [source.desktopMessageId]).length)
  }
  /** The original request owns the reply route, even when an App user continues its work. */
  groupReplyAllowed(task: BotTask): boolean {
    const source = task.mockSource ?? task.origin.groupReplySource
    if (source?.transport !== "im" || this.withdrawn(source)) return false
    try {
      this.validateSource(source, this.continuationOwner(task))
      return true
    } catch { return false }
  }
  openingReply(taskId: string, text: string): void {
    if (this.transport !== "im" || !text.trim()) return
    const task = this.owner.getTask(taskId)
    if (
      !task.mockSource ||
      task.mockSource.transport !== "im" ||
      task.workId ||
      !["mock", "user"].includes(task.origin.kind) ||
      task.state !== "running"
    )
      return
    const source = this.validateSource(task.mockSource, task.botId)
    if (this.withdrawn(source)) return
    this.enqueue(
      "INSERT OR IGNORE INTO bot_mock_outbox(id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        `im-opening-${task.id}`,
        task.botId,
        source.bindingId,
        source.grantVersion,
        source.conversationId,
        source.messageId ?? `app-${task.id}`,
        task.id,
        null,
        text.trim().slice(0, 6000),
        "pending",
        this.now(),
        "opening"
      ]
    )
    if (this.db.getRowsModified()) this.changed()
  }
  settle(task: BotTask, state: BotTaskState, text: string, files?: BotDeliveredFile[], dispatchAcknowledged = false,
    receiptIds?: string[]): void {
    const proof = task.mockSource ?? task.origin.groupReplySource
    if (!proof || this.withdrawn(proof)) return
    this.run("UPDATE bot_mock_outbox SET state='blocked' WHERE source_task_id=? AND delivery_kind LIKE 'browser_help:%' AND state IN ('pending','sending')", [task.id])
    const owner = this.continuationOwner(task)
    const source = this.validateSource(proof, owner, false)
    // A collaborator returns to its caller through the existing Bot reply outbox.
    if (task.origin.kind === "bot" && (task.origin.expectsReply || task.origin.upstreamTaskId))
      return
    if (
      task.origin.kind === "notification" &&
      task.origin.notificationKind === "workflow" &&
      this.isContinuation(task) &&
      task.threadId.startsWith("im-peer-")
    )
      return
    this.run("UPDATE bot_mock_events SET execution_state=? WHERE task_id=?", [state, task.id])
    if (state !== "completed")
      this.run(
        "UPDATE bot_mock_outbox SET state='blocked' WHERE source_task_id=? AND delivery_kind='opening' AND state='pending'",
        [task.id]
      )
    // A consumed input has a receipt, but the physical run owns the addressed answer.
    // Avoid sending a second, synthetic completion to the supplement's sender.
    if (this.transport === "im" && !source.personal && state === "completed" && task.injectedInto &&
        this.hasReplySelection(task.injectedInto)) return
    // The runtime ended on verified dispatch receipts, not on another model reply.
    // Keep the existing durable opening delivery (including retries/unknown receipt),
    // rather than enqueueing a synonymous final message. Ordinary results and failures
    // always use the final outbox; a missing/failed opening gets the final fallback.
    if (dispatchAcknowledged && state === "completed" && !task.workId && !files?.length &&
        this.rows("SELECT id FROM bot_mock_outbox WHERE id=? AND delivery_kind='opening' AND state IN ('pending','sending','sent','accepted','unknown')", [`im-opening-${task.id}`]).length) {
      this.changed()
      return
    }
    // Personal work reports once through the existing main-conversation result notification.
    if (source.personal && task.workId && !files?.length) return
    const copy = this.syncedGroup(task)
    if (copy) this.enqueueResult(task, owner, copy, state, text, files, dispatchAcknowledged, true)
    this.enqueueResult(task, owner, source, state, text, files, dispatchAcknowledged, false, receiptIds)
  }

  /** Only an explicit selection can publish a private turn's answer. Keep the
   * original delivery untouched and never copy the input, files or an error. */
  publishAddressedReply(task: BotTask, text: string, packet?: BotWorkResultPublication) {
    if (this.transport !== "im" || !text.trim() || task.injectedInto ||
        (!packet && !this.rows("SELECT 1 FROM bot_tasks WHERE id=? AND im_reply_mentions_json IS NOT NULL", [task.id]).length))
      return
    const target = this.owner.mentionTarget(task)
    if (!target) return
    const selected = packet ? this.takePublishedReplyMentions(packet, target) :
      this.takeReplyMentions([{ taskId: task.id, workId: task.workId, botId: task.botId,
        threadId: task.threadId, executionIds: [task.id] }], target)
    if (!selected?.mentionMemberRefs.length || this.sharedReplyCovers(task, target, text, undefined, selected)) return
    const id = `im-mention-${task.id}`
    this.enqueue(`INSERT OR IGNORE INTO bot_mock_outbox
      (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind,mention_refs_json)
      VALUES(?,?,?,?,?,?,?,?,?,'pending',?,'mention:reply',?)`, [id, task.botId, target.bindingId, target.grantVersion,
      target.conversationId, `app-${task.id}`, task.id, task.workId ?? null, text.slice(0,60000), this.now(), JSON.stringify(selected)])
    this.changed()
  }

  private syncedGroup(task: BotTask) {
    const source = task.origin.groupReplySource
    if (!task.mockSource?.personal || task.origin.kind !== "mock" || task.workId ||
        !source?.desktopMessageId || this.withdrawn(source) ||
        !botChannelPolicy(this.owner.imGateway.publicationMode(source.bindingId)).conversation) return
    return this.validateSource(source, task.botId, false)
  }

  private enqueueResult(task: BotTask, owner: string, source: BotMockSource, state: BotTaskState,
    text: string, files: BotDeliveredFile[] | undefined, dispatchAcknowledged: boolean,
    synced: boolean, receiptIds?: string[]) {
    const id = synced ? `im-sync-reply-${task.id}` : `mock-reply-${task.id}`
    const binding = this.get(owner, source.bindingId)
    const output =
      source.personal && task.workId
        ? ""
        : text.trim() || "本轮没有可确认的文字结果，请查看执行状态。"
    const groupReply = this.transport === "im" && !source.personal && state === "completed"
    const selected = groupReply && !dispatchAcknowledged && text.trim()
      ? this.takeReplyMentions([{ taskId: task.id, workId: task.workId, botId: task.botId,
        threadId: task.threadId, executionIds: [task.id] }], source) : null
    const alreadyShared = groupReply && this.sharedReplyCovers(task, source, output, files, selected)
    if (alreadyShared && !files?.length) {
      this.changed()
      return
    }
    this.enqueue(
      "INSERT OR IGNORE INTO bot_mock_outbox(id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        id,
        task.botId,
        source.bindingId,
        source.grantVersion,
        source.conversationId,
        source.messageId ?? `app-${task.id}`,
        task.id,
        task.workId ?? null,
        alreadyShared ? "" : output.slice(0, 60000),
        binding.revoked || binding.grantVersion !== source.grantVersion ? "blocked" : "pending",
        this.now(),
        synced ? "sync_reply" : "final"
      ]
    )
    if (this.transport === "im" && !source.personal && !alreadyShared) {
      const mention = this.deliveryMention(selected, task.workId || state === "failed" ? source : undefined)
      if (mention) this.run("UPDATE bot_im_outbox SET mention_refs_json=? WHERE id=? AND state='pending' AND attempts=0",
        [mention, id])
    }
    this.freezeFiles(id, files)
    receiptIds?.push(id)
    this.changed()
  }
  /** A saved message can be shared before the run settles. A plain share covers
   * the body, but only the same set of recipients can satisfy a directed reply. */
  private sharedReplyCovers(task: BotTask, source: MentionTarget & { desktopMessageId?: string }, output: string,
    files: BotDeliveredFile[] | undefined, selected: ReplySelection | null): boolean {
    const shares = this.rows(`SELECT id,text,state,mention_refs_json FROM bot_im_outbox
      WHERE source_task_id=? AND (delivery_kind GLOB 'stage:*' OR delivery_kind GLOB 'mention:*')
        AND binding_id=? AND grant_version=? AND conversation_id=?`,
      [task.id, source.bindingId, source.grantVersion, source.conversationId])
    if (!shares.length) return false
    const publicText = botImReplyText(output, files, task.workId ?
      [this.owner.getWork(task.botId, task.workId).workspace?.path ?? ""] : [])
    const matching = shares.filter(row => row.text === output || row.text === publicText)
    if (!selected?.mentionMemberRefs.length || !matching.length) return matching.length > 0
    const refs = new Set(selected.mentionMemberRefs)
    if (matching.some(row => {
      if (!row.mention_refs_json || row.state === "failed" || row.state === "blocked") return false
      const previous: string[] = JSON.parse(String(row.mention_refs_json)).mentionMemberRefs
      return Array.isArray(previous) && previous.length === refs.size && previous.every(ref => refs.has(ref))
    })) return true
    // Coalesce only before the very first claim. In-flight requests, frozen retries,
    // and optional desktop publications must keep their original delivery contract.
    if (source.desktopMessageId) return false
    for (const row of matching) {
      this.run(`UPDATE bot_im_outbox SET mention_refs_json=? WHERE id=? AND delivery_kind GLOB 'stage:*'
        AND state='pending' AND attempts=0 AND mention_refs_json IS NULL AND text_retry_json IS NULL
        AND publication_parent IS NULL`, [JSON.stringify(selected), row.id])
      if (this.db.getRowsModified()) return true
    }
    return false
  }

  private ownerTarget(task: BotTask) {
    const group = task.spaceId ? undefined : task.origin.appGroupBindingId ??
      (task.mockSource?.desktopMessageId ? task.mockSource.bindingId : undefined)
    if (task.threadContext?.groupScopeId && !group && !task.spaceId) return
    let acceptedAt = task.createdAt
    if (group && task.origin.kind === "work_result") {
      const [execution] = this.rows("SELECT created_at FROM bot_tasks WHERE id=? AND bot_id=? AND work_id=?",
        [task.origin.executionTaskId, task.botId, task.origin.workId])
      if (!execution) return
      acceptedAt = Math.min(acceptedAt, Number(execution.created_at))
    }
    return this.owner.imGateway.personalBinding(task.botId, acceptedAt, task.spaceId,
      dedicatedDmGroup(task.threadContext?.mode, group))
  }

  captureAppReplyTarget(task: BotTask): void {
    if (task.origin.kind !== "user") return
    const route = this.ownerTarget(task)
    if (!route) return
    task.origin.appReplyDm = { bindingId: route.id, grantVersion: route.binding.version }
    this.run("UPDATE bot_tasks SET origin_json=? WHERE id=?", [JSON.stringify(task.origin), task.id])
  }

  /** Recheck the original DM grant for Bot text and files. Never backfill on binding. */
  private personalAppTarget(task: BotTask) {
    const grant = task.origin.kind === "user" && task.origin.appReplyDm
    if (!grant) return
    const route = this.ownerTarget(task)
    if (route?.id !== grant.bindingId || route.binding.version !== grant.grantVersion) return
    return route
  }

  /** Mirror new personal replies and their work attachments; never copy group/external transcripts. */
  mirrorPersonal(task: BotTask, text: string, files?: BotDeliveredFile[],
    review?: {
      threadId: string
      callIds: readonly string[]
      previousFiles: readonly { file: BotDeliveredFile; outboxId: string }[]
    }): void {
    if (review && review.callIds.length !== (files?.length ?? 0))
      throw new BotError("INVALID_INPUT", "成果附件来源与文件不匹配")
    const work = task.workId ? this.owner.workForThread(task.botId, task.threadId) : null
    const mainThread = this.owner.getBot(task.botId).threadId
    const appChat = task.origin.kind === "user" && !task.workId
    const scopedChat = appChat && !!(task.spaceId || task.threadContext?.groupScopeId)
    const scopedReport = task.origin.kind === "work_result" && task.origin.appGroupBindingId &&
      !task.origin.groupReplySource && supportsGroupPersonalChannel(task.threadContext?.mode)
    if (
      this.transport !== "im" ||
      (task.mockSource && !(scopedChat && task.mockSource.desktopMessageId)) ||
      (!scopedChat && !scopedReport && (task.origin.appGroupBindingId || task.origin.groupReplySource || task.threadContext?.groupScopeId)) ||
      (task.workId
        ? !files?.length ||
          !work ||
          Boolean(work.source) ||
          work.parentThreadId !== mainThread ||
          (work.conversation && work.conversation.state !== "bound")
        : !scopedChat && !scopedReport && task.threadId !== mainThread) ||
      this.rows("SELECT injected_into FROM bot_tasks WHERE id=?", [task.id])[0]?.injected_into ||
      !text.trim()
    )
      return
    const route = appChat ? this.personalAppTarget(task)
      : this.ownerTarget(task)
    if (!route) return
    const binding = this.get(task.botId, route.id)
    if (binding.revoked || binding.kind !== "dm") return
    // Personal work answers through the main conversation. Keep the reply to the requesting DM.
    let progress = !!task.workId
    if (task.origin.kind === "work_result") {
      const requestedHere = this.rows(
        `SELECT 1 FROM bot_tasks WHERE id=? AND bot_id=? AND work_id=?
          AND json_extract(mock_source_json,'$.personal')=1
          AND json_extract(mock_source_json,'$.bindingId')=?
          AND json_extract(mock_source_json,'$.grantVersion')=?`,
        [task.origin.executionTaskId, task.botId, task.origin.workId, binding.id, binding.grantVersion]
      )
      progress = !requestedHere.length
    }
    const convo = this.rows("SELECT id FROM bot_mock_conversations WHERE binding_id=?", [
      binding.id
    ])[0]
    if (!convo) return
    this.enqueue(
      "INSERT OR IGNORE INTO bot_mock_outbox(id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        `im-personal-${task.id}`,
        task.botId,
        binding.id,
        binding.grantVersion,
        String(convo.id),
        `app-${task.id}`,
        task.id,
        task.workId ?? (task.origin.kind === "work_result" ? task.origin.workId : null),
        task.workId ? "" : text.trim().slice(0, 60000),
        "pending",
        this.now(),
        progress ? "dm_progress" : task.mockSource?.desktopMessageId || task.origin.groupReplySource ? "dm_reply" : "final"
      ]
    )
    // A resumed review may refer to the same retained result. Reuse its exact
    // active, confirmed or uncertain delivery here instead of uploading twice.
    // An unknown receipt must retain its original delivery identity, not be resent.
    const pendingFiles = files?.map((file, index) => ({ file, callId: review?.callIds[index] }))
      .filter(({ file }) => !review?.previousFiles.some(previous => {
        if (!sameBotDeliveredFile(previous.file, file)) return false
        const row = this.rows(`SELECT files_json FROM bot_mock_outbox WHERE id=? AND bot_id=?
          AND binding_id=? AND grant_version=? AND conversation_id=?
          AND state IN ('pending','sending','accepted','sent','unknown')
          AND file_delivery_id IS NOT NULL`,
          [previous.outboxId, task.botId, binding.id, binding.grantVersion, String(convo.id)])[0]
        const delivered = row && parseBotFileDelivery(row.files_json)
        return delivered?.length === 1 && sameBotDeliveredFile(delivered[0], file)
      }))
    if (review) {
      // The publication is already acknowledged in the caller's transaction.
      // Preserve the original tool-card identity without publishing before review.
      pendingFiles?.forEach(({ file, callId }, index) => {
        const id = `im-personal-${task.id}:file:${index}`
        this.enqueue(`INSERT OR IGNORE INTO bot_mock_outbox
          (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind,files_json,file_delivery_id,call_key,thread_id)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id, task.botId, binding.id, binding.grantVersion, String(convo.id), `app-${task.id}`,
            task.id, task.origin.kind === "work_result" ? task.origin.workId : task.workId ?? null,
            "", "pending", this.now(), `file:legacy:${id}`,
            JSON.stringify({ kind: "bot-file-delivery", files: [file] }), id,
            createHash("sha256").update(callId!).digest("hex"), review.threadId])
      })
    } else this.freezeFiles(`im-personal-${task.id}`, pendingFiles?.map(item => item.file))
    this.changed()
  }
  /** Use the same source/realm and personal-link rules for files and browser notices. */
  private ownerDeliveryTarget(task: BotTask) {
    const route = this.personalAppTarget(task)
    if (!route) return
    const [convo] = this.rows("SELECT id FROM bot_mock_conversations WHERE binding_id=?", [route.id])
    if (!convo) return
    return { bindingId: route.id, conversationId: String(convo.id), messageId: `app-${task.id}`,
      version: route.binding.version, state: "pending" as const }
  }
  private deliveryTarget(task: BotTask, groupOnly = false, proof = task.mockSource ?? task.origin.groupReplySource) {
    if (task.origin.kind === "bot" && (task.origin.expectsReply || task.origin.upstreamTaskId)) return
    const work = task.workId ? this.owner.workForThread(task.botId, task.threadId) : null
    let bindingId: string, conversationId: string, messageId: string, version: number
    let state: "pending" | "blocked" = "pending"
    if (this.withdrawn(proof)) return
    if (proof?.transport === "im") {
      const owner = this.continuationOwner(task)
      const source = this.validateSource(proof, owner, false)
      const binding = this.get(owner, source.bindingId)
      if (groupOnly && binding.kind !== "group") return
      if (binding.revoked || binding.grantVersion !== source.grantVersion) state = "blocked"
      bindingId = source.bindingId
      conversationId = source.conversationId
      messageId = source.messageId ?? `app-${task.id}`
      version = source.grantVersion
    } else if (!groupOnly && task.origin.kind === "user" && !task.workId && (task.spaceId || task.threadContext?.groupScopeId)) {
      return this.ownerDeliveryTarget(task)
    } else {
      if (
        groupOnly || task.mockSource || task.origin.appGroupBindingId || task.threadContext?.groupScopeId ||
        (task.workId
          ? !work ||
            Boolean(work.source) ||
            work.parentThreadId !== this.owner.getBot(task.botId).threadId ||
            (work.conversation && work.conversation.state !== "bound")
          : task.threadId !== this.owner.getBot(task.botId).threadId)
      )
        return
      if (this.rows("SELECT injected_into FROM bot_tasks WHERE id=?", [task.id])[0]?.injected_into)
        return
      const route = task.origin.kind === "user" && !task.workId
        ? this.personalAppTarget(task)
        : this.owner.imGateway.personalBinding(task.botId, task.createdAt)
      if (!route) return
      const binding = this.get(task.botId, route.id)
      if (binding.revoked || binding.kind !== "dm") return
      const convo = this.rows("SELECT id FROM bot_mock_conversations WHERE binding_id=?", [
        route.id
      ])[0]
      if (!convo) return
      bindingId = route.id
      conversationId = String(convo.id)
      messageId = `app-${task.id}`
      version = binding.grantVersion
    }
    return { bindingId, conversationId, messageId, version, state }
  }
  /** Authoritative sender_ref comes from the wire event. Local source IDs include the account scope. */
  replySender(target: { bindingId: string; grantVersion: number; eventId?: string }) {
    if (!target.eventId || this.transport !== "im") return null
    const event = this.owner.imGateway.event(target.eventId)
    if (!event || !/^[A-Za-z0-9_-]{1,64}$/.test(event.payload.event.eventId) ||
        event.bindingId !== target.bindingId || event.payload.route.kind !== "group" ||
        event.payload.route.version !== target.grantVersion || !isMemberRef(event.payload.route.senderId)) return null
    return { memberRef: event.payload.route.senderId, eventId: event.payload.event.eventId }
  }

  private deliveryMention(selected: ReplySelection | null,
    fallback?: { bindingId: string; grantVersion: number; eventId?: string }): string | null {
    if (selected) return selected.mentionMemberRefs.length ? JSON.stringify(selected) : null
    if (!fallback) return null
    const sender = this.replySender(fallback)
    return sender ? JSON.stringify({ mentionMemberRefs: [sender.memberRef], mentionOriginEventId: sender.eventId }) : null
  }

  /** Queue the immutable, already approved packet. Each selected attachment has its own receipt. */
  publishGroupPacket(packet: BotWorkResultPublication, destination: GroupPacketDestination, text: string): BotGroupDeliveryState {
    const reply = destination.kind === "reply" ? destination.source : undefined
    if (reply && (reply.transport !== "im" || reply.personal ||
        (reply.desktopWorkId !== undefined && reply.desktopWorkId !== packet.workId)))
      throw new BotError("CONFLICT", "这份结果与原群任务不匹配。")
    const replyTo = reply?.messageId
    const publicWorkId = destination.kind === "share" ? destination.publicWorkId : packet.workId
    const receiptIds = destination.kind === "reply" ? destination.receipts ?? [] : []
    const { bindingId, conversationId, grantVersion } = destination.source
    const binding = this.get(packet.botId, bindingId)
    if (this.transport !== "im" || binding.kind !== "group" ||
        !this.rows("SELECT id FROM bot_mock_conversations WHERE id=? AND binding_id=? AND bot_id=?",
          [conversationId, bindingId, packet.botId]).length)
      throw new BotError("CONFLICT", "这份结果的目标群已变化。")
    const state = binding.revoked || binding.grantVersion !== grantVersion ? "blocked" : "pending"
    const key = createHash("sha256").update(JSON.stringify([packet.id, bindingId, grantVersion])).digest("hex")
    const task = this.rows("SELECT id FROM bot_exchange_records WHERE request_id=? AND bot_id=? LIMIT 1", [packet.id, packet.botId])[0]
    // Old clients used the task's final receipt and the original tool-file identity.
    const oldReceipt = (id: string) => this.rows(`SELECT id FROM bot_mock_outbox
      WHERE id=? AND binding_id=? AND grant_version=? AND conversation_id=?`, [id, bindingId, grantVersion, conversationId])[0]
    const queuedAt = this.now()
    const base = [packet.botId, bindingId, grantVersion, conversationId, replyTo ?? `app-${key}`]
    const bodyId = task && oldReceipt(`mock-reply-${task.id}`) ? `mock-reply-${task.id}` : `im-report-${key}`
    // A stopped or already attempted body must not release its pending files on a later share.
    if (destination.kind === "share" && this.rows(
      "SELECT 1 FROM bot_mock_outbox WHERE id=? AND reason_code='work_withdrawn'", [bodyId]
    ).length) return "blocked"
    // A ready result supersedes unsent updates for this exact execution and grant.
    this.run(`UPDATE bot_mock_outbox SET state='blocked',reason_code='optional_withdrawn'
      WHERE source_task_id=? AND binding_id=? AND grant_version=? AND state='pending' AND attempts=0
        AND delivery_kind LIKE 'group_update:%'`, [packet.executionTaskId, bindingId, grantVersion])
    receiptIds.push(bodyId)
    const selected = destination.kind !== "share" && text.trim() && canAddressWorkResult(packet)
      ? this.takePublishedReplyMentions(packet, destination.source) : null
    const automatic = destination.kind === "sync"
    const bodyKind = !automatic ? `report:${key}` : selected?.mentionMemberRefs.length ? "mention:reply" : `report:sync:${key}`
    this.enqueue(`INSERT OR IGNORE INTO bot_mock_outbox
      (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind,mention_refs_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, [bodyId, ...base, packet.executionTaskId, publicWorkId, text.slice(0,60000), state, queuedAt, bodyKind,
        this.deliveryMention(selected, replyTo && text.trim() ? reply : undefined)])
    for (const item of packet.attachments) {
      const oldFile = `im-file-${createHash("sha256").update(`${item.sourceTaskId}:${item.callId}:${item.fileIndex}`).digest("hex")}`
      const identity = createHash("sha256").update(JSON.stringify([bindingId,grantVersion,item.sourceTaskId,item.callId,item.fileIndex])).digest("hex")
      const id = oldReceipt(oldFile) ? oldFile : `im-report-file-${identity}`
      const files = JSON.stringify({ kind: "bot-file-delivery", files: [item.file] })
      if (!parseBotFileDelivery(files)) throw new BotError("CONFLICT", "已选附件的记录不完整。")
      receiptIds.push(id)
      this.enqueue(`INSERT OR IGNORE INTO bot_mock_outbox
        (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind,files_json,file_delivery_id,call_key,thread_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [id,...base,item.sourceTaskId,publicWorkId,"",state,queuedAt,
          automatic ? `report_file:sync:${identity}` : `report_file:${identity}`,files,`${id}:file:0`,createHash("sha256").update(item.callId).digest("hex"),item.owner?.threadId ?? packet.workThreadId])
    }
    // An explicit share can adopt the same unsubmitted copy. Never re-send an
    // accepted or uncertain receipt, or a file the user did not select.
    if (destination.kind === "share") this.run(`UPDATE bot_mock_outbox
      SET delivery_kind=replace(delivery_kind, ':sync:', ':'),state='pending',reason_code=NULL
      WHERE id IN (SELECT value FROM json_each(?)) AND ${autoReport("delivery_kind")} AND attempts=0
        AND (state='pending' OR (state='blocked' AND reason_code='optional_withdrawn'))`, [JSON.stringify(receiptIds)])
    const states = this.rows(`SELECT DISTINCT CASE WHEN ${knownGroupTextFailure} THEN 'failed' ELSE state END AS state
      FROM bot_mock_outbox WHERE id IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(receiptIds)]).map(row => row.state)
    this.changed()
    return states.includes("unknown") ? "unknown" : states.includes("blocked") ? "blocked" : states.includes("failed") ? "failed" :
      states.some(item => item === "pending" || item === "sending") ? "queued" : "accepted"
  }

  /** Text has a final gateway acknowledgement; accepted files can still fail during upload. */
  reportReceiptsDelivered(ids: readonly string[]): boolean {
    if (!ids.length) return false
    const row = this.rows(`SELECT COUNT(*) AS delivered FROM bot_mock_outbox
      WHERE id IN (SELECT value FROM json_each(?)) AND
      (state='sent' OR (state='accepted' AND files_json IS NULL AND file_delivery_id IS NULL))`,
      [JSON.stringify(ids)])[0]
    return Number(row.delivered) === new Set(ids).size
  }

  /** An addressed copy is independent of the original channel's acceptance receipts. */
  withdrawAddressedWorkReplies(botId: string, workId: string, combinedExecutionId?: string, superseded = false): void {
    const ids = this.rows(`SELECT o.id FROM bot_im_outbox o WHERE o.bot_id=? AND o.state IN ('pending','sending')
      AND (o.delivery_kind='mention:reply' OR ${autoReport("o.delivery_kind")} OR o.delivery_kind GLOB 'group_update:*:sync:*')
      AND (o.work_id=? OR ${belongsToReport("o", "?")})`,
      [botId, workId, combinedExecutionId ?? null, combinedExecutionId ?? null]).map(row => String(row.id))
    if (ids.length) this.withdrawReportReceipts(botId, ids, superseded)
  }

  /** Stop queued entries and fence a claimed upload at its next pre-send check.
   * A request already submitted to the gateway can still report its actual outcome. */
  withdrawReportReceipts(botId: string, ids: readonly string[], superseded = false): void {
    // Only an unsent automatic copy is eligible for a later explicit selection.
    // Stops, directed replies and uncertain submissions retain the hard withdrawal.
    this.run(`UPDATE bot_mock_outbox SET reason_code=CASE
        WHEN ? AND state='pending' AND attempts=0 AND ${autoReport("delivery_kind")} THEN 'optional_withdrawn'
        ELSE 'work_withdrawn' END,
      state=CASE WHEN state='pending' THEN 'blocked' ELSE state END
      WHERE bot_id=? AND id IN (SELECT value FROM json_each(?)) AND state IN ('pending','sending')`,
      [Number(superseded), botId, JSON.stringify(ids)])
    if (this.db.getRowsModified()) this.changed()
  }

  publishStage(botId: string, target: { bindingId: string; grantVersion: number; conversationId: string },
    source: import("../../shared/bots/im-channel").BotGroupStageSource,
    stage: { taskId: string; summary: string; workspace?: string; groupScopeId?: string; replyBinding?: { id: string; version: number } }): BotGroupDeliveryState {
    const { bindingId, grantVersion, conversationId } = target
    const key = createHash("sha256").update(JSON.stringify([source.threadId, source.messageId, bindingId, grantVersion])).digest("hex")
    const id = `im-stage-${key}`
    // An explicitly shared reply may already be in this same group's normal conversation.
    const receipt = (receiptId: string) => this.rows(`SELECT id,text,publication_parent,reason_code,
      CASE WHEN ${knownGroupTextFailure} THEN 'failed' ELSE state END AS state
      FROM bot_mock_outbox WHERE id=? AND binding_id=? AND grant_version=?`, [receiptId, bindingId, grantVersion])[0]
    let previous = receipt(id)
    if (!previous && stage.replyBinding) {
      const auto = receipt(`mock-reply-${stage.taskId}`)
      if (auto && auto.reason_code !== "app_sync_disabled" && auto.reason_code !== "optional_withdrawn" &&
          (auto.text === stage.summary || botImReplyText(String(auto.text), [], stage.workspace ? [stage.workspace] : []) === stage.summary))
        previous = auto
    }
    if (previous) {
      if (previous.publication_parent && previous.state === "pending")
        this.run("UPDATE bot_im_outbox SET publication_parent=NULL WHERE id=?", [previous.id])
      const state = String(previous.state)
      return state === "pending" || state === "sending" ? "queued" :
        state === "failed" || state === "unknown" || state === "blocked" ? state : "accepted"
    }
    // A one-way publication is independent of the optional mirror of the original App input.
    this.enqueue(`INSERT INTO bot_mock_outbox
      (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind)
      VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`, [id, botId, bindingId, grantVersion, conversationId,
      `app-${key}`, stage.replyBinding ? stage.taskId : id, stage.groupScopeId ? source.workId ?? null : null,
      stage.summary, this.now(), `stage:${key}`])
    this.changed()
    return "queued"
  }

  groupUpdateTarget(task: BotTask, change: { kind: "blocker" | "deadline"; fact: string }) {
    const automatic = isOwnerGroupAssignment(task)
    const proof = automatic ? undefined : task.mockSource ?? task.origin.groupReplySource
    if (this.transport !== "im" || !task.workId || task.spaceId ||
        (!automatic && (proof?.personal || proof?.transport !== "im" || !this.groupReplyAllowed(task))))
      throw new BotError("CONFLICT", "这项工作没有有效的原群交办记录。")
    if (change.kind === "blocker" && this.owner.getPendingWorkUserInput(task.workId)) return
    const sync = automatic && this.owner.workSyncTarget(task, "progress")
    const target = sync
      ? { ...sync, version: sync.grantVersion, messageId: `app-${task.id}`, state: "pending" as const }
      : proof && botChannelPolicy(this.owner.imGateway.publicationMode(proof.bindingId)).progress
        ? this.deliveryTarget(task, true) : undefined
    if (!target || target.state !== "pending") return
    const key = createHash("sha256").update(JSON.stringify([target.bindingId,target.version,task.workId,
      proof ? proof.eventId ?? proof.desktopMessageId ?? proof.desktopWorkId : task.id,change.kind,change.fact.trim()])).digest("hex")
    if (this.rows("SELECT 1 FROM bot_mock_outbox WHERE id=?", [`im-update-${key}`]).length) return
    return { key, target, automatic }
  }
  confirmedGroupUpdate(task: BotTask, change: { kind: "blocker" | "deadline"; fact: string; summary: string }): boolean {
    const destination = this.groupUpdateTarget(task, change)
    if (!destination) return false
    const { key, target } = destination
    this.enqueue(`INSERT OR IGNORE INTO bot_mock_outbox(id,bot_id,binding_id,grant_version,conversation_id,
      reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [`im-update-${key}`,this.continuationOwner(task),target.bindingId,target.version,target.conversationId,target.messageId,
        task.id,task.workId,botImReplyText(change.summary),target.state,this.now(),`group_update:${change.kind}:${destination.automatic ? "sync:" : ""}${key}`])
    if (!this.db.getRowsModified()) return false
    this.changed()
    return true
  }

  /** Switching to manual retires outstanding work reminders. An explicit choice
   * made under manual mode still belongs to that instruction, including on resume. */
  manualWork(bindingId: string, workId?: string): boolean {
    return !!workId && this.owner.imGateway.publicationMode(bindingId) === "manual"
  }

  /** The answer continues this input, including a choice made before a repair.
   * Move it once, in the transaction which enqueues the replacement execution. */
  resumeReplyMentions(paused: BotTask, resumed: BotTask): void {
    const target = this.owner.mentionTarget(resumed)
    if (this.transport !== "im" || !target ||
        !paused.workId || paused.workId !== resumed.workId || paused.botId !== resumed.botId ||
        paused.threadId !== resumed.threadId || resumed.origin.kind !== "work" ||
        !resumed.origin.resumedUserInput || resumed.origin.sourceTaskId !== paused.id) return
    const choices = this.rows(`SELECT t.id,t.im_reply_mentions_json AS choice
      FROM json_each(?) e CROSS JOIN bot_tasks t ON t.id=e.value
      WHERE t.work_id=? AND t.bot_id=? AND t.thread_id=? AND t.im_reply_mentions_json IS NOT NULL
        AND json_extract(t.im_reply_mentions_json,'$.bindingId')=?
        AND json_extract(t.im_reply_mentions_json,'$.grantVersion')=?
        AND json_extract(t.im_reply_mentions_json,'$.conversationId')=? ORDER BY e.key`,
      [JSON.stringify(this.owner.activeReplyExecutions(paused)), paused.workId, paused.botId, paused.threadId,
        target.bindingId, target.grantVersion, target.conversationId])
    const last = choices.at(-1)
    if (!last) return
    this.run(`UPDATE bot_tasks SET im_reply_mentions_json=? WHERE id=? AND state='queued' AND im_reply_mentions_json IS NULL`,
      [last.choice, resumed.id])
    if (this.db.getRowsModified()) this.resetReplyMentions(paused, choices.map(row => String(row.id)))
  }

  /** A successfully admitted new input supersedes the entire previous choice. */
  resetReplyMentions(task: BotTask, ids = this.owner.activeReplyExecutions(task)): void {
    this.run(`UPDATE bot_tasks SET im_reply_mentions_json=NULL WHERE id IN (SELECT value FROM json_each(?))
      AND bot_id=? AND work_id IS ? AND thread_id=? AND im_reply_mentions_json IS NOT NULL`,
      [JSON.stringify(ids), task.botId, task.workId ?? null, task.threadId])
  }

  hasReplySelection(taskId: string): boolean {
    return this.rows(`SELECT 1 FROM bot_tasks WHERE id=? AND state IN ('running','waiting_user')
      AND im_reply_mentions_json IS NOT NULL`, [taskId]).length > 0
  }

  /** No outbox entry until a public answer exists. A work review can outlive the executing run. */
  /** A desktop @ belongs to the original post. Do not ping that member again on its reply. */
  desktopMentionRefs(task: BotTask): Set<string> {
    const source = task.mockSource ?? task.origin.groupReplySource
    if (!source?.desktopMessageId) return new Set()
    const [post] = this.rows(`SELECT mention_refs_json FROM bot_im_outbox WHERE id=? AND source_task_id=?
      AND binding_id=? AND grant_version=? AND delivery_kind IN ('app_message','app_sync')`,
      [source.desktopMessageId, task.id, source.bindingId, source.grantVersion])
    return new Set(post?.mention_refs_json ? JSON.parse(String(post.mention_refs_json)).mentionMemberRefs : [])
  }

  setReplyMentions(task: BotTask, mentionMemberRefs: string[], replyLabels: string[] = []): void {
    const target = this.owner.mentionTarget(task)
    if (this.transport !== "im" || !target || task.state !== "running")
      throw new BotError("CONFLICT", "当前群已断开。")
    // Work has an implicit requester. Persist an explicit empty choice through review
    // so clearing or rejecting a replacement cannot silently reselect that requester.
    const selection = mentionMemberRefs.length || task.workId ? JSON.stringify({
      bindingId: target.bindingId, grantVersion: target.grantVersion, conversationId: target.conversationId,
      ...(this.manualWork(target.bindingId, task.workId) ? { manual: true } : {}),
      mentionMemberRefs, replyLabels
    }) : null
    this.transaction(() => {
      if (task.workId) this.resetReplyMentions(task)
      this.run("UPDATE bot_tasks SET im_reply_mentions_json=? WHERE id=? AND state='running'", [selection, task.id])
      if (!this.db.getRowsModified()) throw new BotError("CONFLICT", "本轮已结束，无法修改提醒。")
    })
  }

  private takePublishedReplyMentions(packet: BotWorkResultPublication, target: MentionTarget) {
    const sources = packet.sources?.length ? packet.sources : [packet]
    return this.takeReplyMentions(sources.map(source => ({
      taskId: source.executionTaskId, workId: source.workId, botId: packet.botId, threadId: source.workThreadId,
      executionIds: this.owner.publishedReplyExecutions(source)
    })), target)
  }

  /** Transfer the last choice per input to the one final delivery. Keep explicit
   * clears distinct from a missing selection, which alone permits requester fallback.
   * Source order comes from the verified publication, never from completion time. */
  private takeReplyMentions(inputs: { taskId: string; workId?: string; botId: string; threadId: string; executionIds: string[] }[],
    target: MentionTarget): ReplySelection | null {
    const rows = this.rows(`SELECT s.key AS source, t.id, t.im_reply_mentions_json AS choice
      FROM json_each(?) s
      JOIN bot_tasks final ON final.id=json_extract(s.value,'$.taskId') AND final.state='completed'
        AND final.work_id IS json_extract(s.value,'$.workId')
        AND final.bot_id=json_extract(s.value,'$.botId')
        AND final.thread_id=json_extract(s.value,'$.threadId')
      JOIN json_each(s.value,'$.executionIds') execution
      JOIN bot_tasks t ON t.id=execution.value AND t.work_id IS final.work_id
        AND t.bot_id=final.bot_id AND t.thread_id=final.thread_id
      WHERE t.im_reply_mentions_json IS NOT NULL
        AND json_extract(t.im_reply_mentions_json,'$.bindingId')=?
        AND json_extract(t.im_reply_mentions_json,'$.grantVersion')=?
        AND json_extract(t.im_reply_mentions_json,'$.conversationId')=?
      ORDER BY s.key,execution.key`, [JSON.stringify(inputs), target.bindingId, target.grantVersion, target.conversationId])
    if (!rows.length) return null
    this.run("UPDATE bot_tasks SET im_reply_mentions_json=NULL WHERE id IN (SELECT value FROM json_each(?))",
      [JSON.stringify(rows.map(row => row.id))])
    const choices = new Map<number, ReplySelection>()
    for (const row of rows) choices.set(Number(row.source), JSON.parse(String(row.choice)))
    const manual = this.manualWork(target.bindingId, inputs[0].workId)
    const selected = [...choices.values()].filter(choice => !manual || choice.manual)
    return {
      ...(manual ? { manual: true } : {}),
      mentionMemberRefs: [...new Set(selected.flatMap(choice => choice.mentionMemberRefs))],
      replyLabels: [...new Set(selected.flatMap(choice => choice.replyLabels ?? []))],
      nativeAt: true
    }
  }

  groupInteraction(task: BotTask, requestId: string, text: string): boolean {
    if (!isBotGroupInteraction(task) || !["running","waiting_user"].includes(task.state) || !this.groupReplyAllowed(task)) return false
    const destination = this.deliveryTarget(task, true)
    if (!destination || destination.state === "blocked") return false
    const key = createHash("sha256").update(JSON.stringify([destination.bindingId, destination.version, requestId])).digest("hex")
    this.enqueue(`INSERT OR IGNORE INTO bot_mock_outbox
      (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind)
      VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`, [`im-action-${key}`,task.botId,destination.bindingId,destination.version,
      destination.conversationId,destination.messageId,task.id,task.workId ?? null,text,this.now(),`group_action:${requestId}`])
    this.questionTakesPrecedence(task.id)
    return true
  }
  closeGroupInteraction(taskId: string, requestId: string): void {
    const question = `group_action:user-input-request:${requestId}:`
    this.run(`UPDATE bot_mock_outbox SET state='blocked',reason_code='action_resolved'
      WHERE source_task_id=? AND (substr(delivery_kind,1,length(?))=? OR delivery_kind=?)
      AND state IN ('pending','sending')`,
      [taskId, question, question, `group_action:approval-request:${requestId}`])
  }
  questionTakesPrecedence(taskId: string): void {
    this.run(`UPDATE bot_mock_outbox SET state='blocked',reason_code='actionable_question' WHERE source_task_id=?
      AND state='pending' AND attempts=0 AND delivery_kind LIKE 'group_update:blocker:%'`, [taskId])
  }
  featureNotice(task: BotTask, key: string, text: string): void {
    const target = this.deliveryTarget(task)
    if (!target) return
    this.enqueue(
      `INSERT OR IGNORE INTO bot_mock_outbox
        (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,text,state,created_at,delivery_kind)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [`im-feature-${key}`, task.botId, target.bindingId, target.version, target.conversationId,
        target.messageId, task.id, text, target.state, this.now(), `feature:${key}`]
    )
    if (this.db.getRowsModified()) this.changed()
  }
  featureSpaceNotice(
    botId: string,
    bindingId: string,
    key: string,
    text: string,
    workId: string,
    threadId?: string
  ): void {
    if (this.transport !== "im") return
    const row = this.rows(
      `SELECT b.grant_version, c.id AS conversation_id FROM bot_mock_bindings b
       JOIN bot_mock_conversations c ON c.binding_id=b.id
       WHERE b.id=? AND b.bot_id=? AND b.revoked=0 ORDER BY c.updated_at DESC LIMIT 1`,
      [bindingId, botId]
    )[0]
    if (!row) return
    const id = `im-feature-${createHash("sha256").update(`${bindingId}:${key}`).digest("hex")}`
    this.enqueue(
      `INSERT OR IGNORE INTO bot_mock_outbox
        (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind,thread_id)
        VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?,?)`,
      [
        id, botId, bindingId, Number(row.grant_version), String(row.conversation_id),
        `app-${key}`, `feature-${workId}`, workId, text, this.now(), `feature:${key}`, threadId ?? null
      ]
    )
    if (this.db.getRowsModified()) this.changed()
  }
  browserHelpNotice(task: BotTask, help: import("./browser").BotBrowserHelp, active: boolean): void {
    if (this.transport !== "im") return
    const id = `im-browser-help-${task.id}-${help.generation}`
    if (!active) {
      this.run("UPDATE bot_mock_outbox SET state='blocked' WHERE id=? AND state IN ('pending','sending')", [id])
      if (this.db.getRowsModified()) this.changed()
      return
    }
    if (!["running", "waiting_user"].includes(task.state)) return
    const target = this.deliveryTarget(task)
    if (!target) return
    const work = task.workId ? this.owner.workForThread(task.botId, task.threadId) : null
    const name = work?.title || this.owner.getBot(task.botId).name
    const location = work
      ? `打开「${name}」独立任务`
      : task.mockSource && !task.mockSource.personal
        ? "打开原招乎群聊会话"
        : "打开当前 Bot 会话"
    const source = task.mockSource ?? task.origin.groupReplySource
    const text = source && !source.personal
      ? `「${name}」需要由使用 App 的同事打开浏览器完成操作，再点击「归还并继续」。`
      : `【${name}】需要你操作浏览器

${help.instruction.slice(0, 500)}

请前往运行 CMBDevClaw 的电脑，在 App 中${location}，点击「打开浏览器」。完成后点击「归还并继续」或浏览器中的「归还 Bot」，任务会继续。请勿在招乎中发送密码或验证码。`
    this.enqueue(
      "INSERT OR IGNORE INTO bot_mock_outbox(id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [id, task.botId, target.bindingId, target.version, target.conversationId, target.messageId,
        task.id, task.workId ?? null, text, target.state, this.now(), `browser_help:${help.generation}`]
    )
    if (this.db.getRowsModified()) this.changed()
  }
  /** App input files belong only to the selected group post, never to a Bot reply. */
  publishGroupInputFiles(task: BotTask, files: BotDeliveredFile[]) {
    if (this.transport !== "im" || !files.length) return
    validateDeliveryFiles(files)
    const target = this.deliveryTarget(task, true)
    if (!target) return
    if (files.some(file => file.size > BOT_IM_FILE_MAX_BYTES))
      throw new BotError("INVALID_INPUT", "单个文件超过招乎的 50 MiB 上限，请缩小文件后再发送。")
    this.enqueueFiles(task, desktopInputCall, files, 0, target)
  }
  publishFiles(task: BotTask, callId: string, files: BotDeliveredFile[], startIndex = 0, receiptIds?: string[]) {
    if (this.transport !== "im" || !files.length) return
    validateDeliveryFiles(files)
    const target = this.deliveryTarget(task)
    if (!target) return
    return this.transaction(() => {
      this.enqueueFiles(task, callId, files, startIndex, target, receiptIds)
      const group = this.syncedGroup(task)
      if (group) {
        const secondary = this.deliveryTarget(task, true, group)
        if (secondary) this.enqueueFiles(task, callId, files, startIndex, secondary, undefined, true)
      } else if (!task.workId && task.origin.kind === "user" && this.get(task.botId, target.bindingId).kind === "group") {
        const dm = this.ownerDeliveryTarget(task)
        if (dm) this.enqueueFiles(task, callId, files, startIndex, dm, undefined, true)
      }
      return target.state
    })
  }
  private enqueueFiles(task: BotTask, callId: string, files: BotDeliveredFile[], startIndex: number,
    target: NonNullable<ReturnType<BotMockChannelStore["deliveryTarget"]>>, receiptIds?: string[], secondary = false) {
    const { bindingId, conversationId, messageId, version } = target
    const callKey = createHash("sha256").update(callId).digest("hex")
    const suffix = secondary ? ":" + bindingId : ""
    files.forEach((file, offset) => {
      const index = startIndex + offset
      const id = `im-file-${createHash("sha256").update(`${task.id}:${callId}:${index}${suffix}`).digest("hex")}`
      receiptIds?.push(id)
      const json = JSON.stringify({ kind: "bot-file-delivery", files: [file] })
      const old = this.rows("SELECT files_json FROM bot_mock_outbox WHERE id=?", [id])[0]
      if (old && old.files_json !== json)
        throw new BotError("CONFLICT", "附件交付标识已用于其他内容")
      this.enqueue(
        `INSERT OR IGNORE INTO bot_mock_outbox(id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind,files_json,file_delivery_id,call_key,thread_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id,
          task.botId,
          bindingId,
          version,
          conversationId,
          messageId,
          task.id,
          task.workId ?? null,
          "",
          target.state,
          this.now(),
          `file:${callKey}:${index}${suffix}`,
          json,
          `${id}:file:0`,
          callKey,
          task.threadId
        ]
      )
    })
    this.changed()
  }
  // A card and its library entry refer to the same retained version. A changed
  // file or a new binding is a different publication, even with the same name.
  private sharedFileId(scope: BotImFileScope, file: Pick<BotDeliveredFile, "filePath" | "attachmentPath">) {
    return "im-share-file-" + createHash("sha256").update(JSON.stringify([
      scope.botId, scope.bindingId, scope.bindingVersion, scope.threadId, file.filePath, file.attachmentPath
    ])).digest("hex")
  }

  /** A one-way share has no Bot task, no model reply and no dependency on the App sync mode. */
  publishSharedFile(scope: BotImFileScope, file: BotDeliveredFile): BotFileDeliveryStatus {
    const { botId, bindingId, bindingVersion, threadId } = scope
    const files = JSON.stringify({ kind: "bot-file-delivery", files: [file] })
    if (this.transport !== "im" || !file.attachmentPath || !parseBotFileDelivery(files) || file.size > BOT_IM_FILE_MAX_BYTES)
      throw new BotError("INVALID_INPUT", "请选择可发送的群文件，单个文件不超过 50 MiB。")
    const id = this.sharedFileId(scope, file)
    return this.transaction(() => {
      const { conversationId } = this.owner.imFileWorkspace(scope)
      // An automatic delivery has a tool-call identity. Reuse its receipt when
      // the library points at exactly those bytes in this conversation.
      const automatic = this.rows(`SELECT * FROM bot_im_outbox WHERE bot_id=? AND binding_id=?
        AND grant_version=? AND thread_id=? AND conversation_id=? AND file_delivery_id IS NOT NULL
        AND json_valid(files_json) AND json_extract(files_json,'$.files[0].attachmentPath')=?
        AND json_extract(files_json,'$.files[0].filePath')=? AND state IN ('pending','sending','accepted','sent','unknown')
        ORDER BY created_at DESC LIMIT 1`,
        [botId, bindingId, bindingVersion, threadId, conversationId, file.attachmentPath, file.filePath])[0]
      if (automatic) {
        const receipt = this.fileStatus(automatic)
        if (receipt && sameBotDeliveredFile(receipt.file, file)) return receipt
      }
      const previous = this.rows("SELECT * FROM bot_mock_outbox WHERE id=?", [id])[0]
      if (previous) {
        const receipt = this.fileStatus(previous)
        if (!receipt || !sameBotDeliveredFile(receipt.file, file)) throw new BotError("CONFLICT", "文件记录已变化，请刷新。")
        return receipt
      }
      if (!this.get(botId, bindingId).online) throw new BotError("CONFLICT", "招乎群当前离线，请连接后重试。")
      const callKey = createHash("sha256").update(id).digest("hex")
      this.enqueue(`INSERT INTO bot_mock_outbox
        (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,text,state,created_at,delivery_kind,files_json,file_delivery_id,call_key,thread_id)
        VALUES(?,?,?,?,?,?,?,'','pending',?,?,?,?,?,?)`, [
        id, botId, bindingId, bindingVersion, conversationId, `app-${id}`, id, this.now(),
        `file:${callKey}:0`, files, `${id}:file:0`, callKey, threadId
      ])
      this.changed()
      return { id, file, state: "pending", progress: 0 }
    })
  }

  groupFileStatuses(scope: BotImFileScope, files: Pick<BotDeliveredFile, "filePath" | "attachmentPath">[], callId: string) {
    const { botId, bindingId, bindingVersion, threadId } = scope
    this.owner.imFileWorkspace(scope)
    // Library shares watch a receipt ID even if a previous automatic delivery owns it.
    if (!files.length) {
      const row = this.rows(`SELECT * FROM bot_im_outbox WHERE id=? AND bot_id=? AND thread_id=?
        AND binding_id=? AND grant_version=? AND file_delivery_id IS NOT NULL`,
        [callId, botId, threadId, bindingId, bindingVersion])[0]
      const status = row && this.fileStatus(row)
      if (status) return [status]
    }
    const manual = files.map(file => this.sharedFileId(scope, file))
    const key = createHash("sha256").update(callId).digest("hex")
    // Both lookups are indexed. Never mix delivery states from other groups or a prior grant.
    const rows = this.rows(`SELECT * FROM bot_mock_outbox WHERE bot_id=? AND call_key=? AND thread_id=?
        AND binding_id=? AND grant_version=?
      UNION ALL SELECT * FROM bot_mock_outbox WHERE id IN (SELECT value FROM json_each(?))
        AND binding_id=? AND grant_version=? ORDER BY created_at DESC`,
      [botId, key, threadId, bindingId, bindingVersion, JSON.stringify(manual), bindingId, bindingVersion])
    return rows.flatMap(row => this.fileStatus(row) ?? [])
  }

  fileStatuses(botId: string, threadId: string, callId: string): BotFileDeliveryStatus[] {
    this.owner.getBot(botId)
    const callKey = createHash("sha256").update(callId).digest("hex")
    const rows = this.rows(
      `SELECT o.*,o.rowid AS insertion_order FROM bot_mock_outbox o
      WHERE o.bot_id=? AND o.call_key=? AND o.thread_id=? ORDER BY o.created_at,o.id`,
      [botId, callKey, threadId]
    )
    // A resumed review can retry a known failed delivery. The original card
    // must show that latest attempt, not offer a retry for its superseded one.
    const latest = new Map<string, number>()
    const attempts = rows.flatMap(row => {
      const status = this.fileStatus(row)
      if (!status) return []
      // fileStatus parses legacy and current JSON into the same field order.
      const key = String(row.delivery_kind).startsWith("file:legacy:") ? JSON.stringify(status.file) : status.id
      const order = Number(row.insertion_order)
      latest.set(key, Math.max(latest.get(key) ?? -1, order))
      return [{ key, order, status }]
    })
    return attempts.filter(item => latest.get(item.key) === item.order).map(item => item.status)
  }
  retainedGroupFile(botId: string, bindingId: string, receiptId: string, snapshot: string) {
    const row = this.rows(`SELECT o.files_json FROM bot_mock_outbox o JOIN bot_mock_bindings b ON b.id=o.binding_id
      WHERE o.id=? AND o.bot_id=? AND b.bot_id=o.bot_id AND b.kind='group' AND b.id=?`,
      [receiptId, botId, bindingId])[0]
    const file = parseBotFileDelivery(row?.files_json)?.find(item => item.attachmentPath === snapshot)
    if (!file?.attachmentPath) throw new BotError("NOT_FOUND", "此附件不在本群的交付记录中。")
    return { ...file, attachmentPath: file.attachmentPath }
  }
  private retrying(row: Record<string, unknown>): boolean {
    return (row.state === "pending" || row.state === "sending") &&
      (Number(row.attempts) > 0 || Boolean(row.retry_requested))
  }
  private fileStatus(row: Record<string, unknown>): BotFileDeliveryStatus | undefined {
    const file = parseBotFileDelivery(row.files_json)?.[0]
    return file
      ? {
          id: String(row.id),
          file,
          state: row.state as BotMockOutbox["state"],
          progress: Number(row.progress ?? 0),
          ...(this.retrying(row) ? { retrying: true } : {}),
          ...(row.reason_code ? { reasonCode: String(row.reason_code) } : {})
        }
      : undefined
  }
  retryFile(botId: string, id: string, bindingId?: string): void {
    const row = this.rows(
      `SELECT o.*,b.revoked,b.online,b.grant_version AS current_version FROM bot_mock_outbox o
      JOIN bot_mock_bindings b ON b.id=o.binding_id AND b.bot_id=o.bot_id WHERE o.id=? AND o.bot_id=? AND o.file_delivery_id IS NOT NULL
      AND (? IS NULL OR (b.id=? AND b.kind='group'))`,
      [id, botId, bindingId ?? null, bindingId ?? null]
    )[0]
    if (!row || row.state !== "failed" || row.revoked || row.grant_version !== row.current_version)
      throw new BotError(
        "CONFLICT",
        "此附件不能重试，请检查接入状态；送达不确定的附件请先在招乎核对"
      )
    this.enqueue(
      "UPDATE bot_mock_outbox SET queue_seq=MAX(?,(SELECT MAX(queue_seq)+1 FROM bot_mock_outbox)),state='pending',retry_requested=1,next_attempt_at=0,progress=0,reason_code=NULL WHERE id=?",
      [nextImDeliveryOrder(), id], true
    )
    this.changed()
  }
  /** A lost queue reservation is not a wire attempt. Preserve the original order.
   * On restart, return all such reservations before handling ambiguous submissions. */
  releaseWaitingDeliveries(id?: string): boolean {
    this.run(`UPDATE bot_im_outbox AS o SET state='pending',queue_reserved=0,next_attempt_at=?
      WHERE queue_reserved=1 AND state='sending' AND reason_code IS NOT 'work_withdrawn'
        AND attempts=0 AND retry_requested=0 AND text_retry_json IS NULL
        ${id === undefined ? "" : "AND o.id=?"}`, id === undefined ? [0] : [this.now() + 5000, id])
    if (!this.db.getRowsModified()) return false
    this.changed()
    return true
  }

  /** The claim may have waited behind another producer. Read the durable recipients
   * and freeze the first plan in one transaction after obtaining the delivery lane. */
  prepareGroupDelivery(id: string, plan: (current: BotMockOutbox) => BotGroupTextRetry): BotMockOutbox | undefined {
    return this.transaction(() => {
      const row = this.rows("SELECT * FROM bot_im_outbox WHERE id=? AND state='sending'", [id])[0]
      if (!row) return
      const current = this.outbox(row)
      if (!current.nativeAt || current.textRetry) {
        this.run("UPDATE bot_im_outbox SET queue_reserved=0 WHERE id=?", [id])
        return current
      }
      current.textRetry = plan(current)
      this.saveMentionPlan(id, current.textRetry)
      return current
    })
  }

  /** Keep wire boundaries stable across reconnects, including a lost @ acknowledgement. */
  saveMentionPlan(id: string, plan: BotGroupTextRetry): void {
    this.run("UPDATE bot_im_outbox SET text_retry_json=?,queue_reserved=0 WHERE id=? AND state='sending'", [JSON.stringify(plan), id])
  }

  /** Only a separate @ lead is followed by body segment zero. Remove that lead
   * as in older plans, but keep every body segment for the original wire keys. */
  acceptMentionSegment(id: string, nextSegment: number): void {
    const plan = nextSegment === 0 ? "json_remove(text_retry_json,'$.segments[0]')" : "text_retry_json"
    this.run(`UPDATE bot_im_outbox SET text_retry_json=json_set(${plan},
      '$.firstSegmentAccepted',json('true'),'$.segmentOffset',?) WHERE id=? AND state='sending'`, [nextSegment, id])
  }

  retryGroupText(botId: string, bindingId: string, grantVersion: number, receiptId: string): void {
    this.transaction(() => {
      const condition = `id=? AND bot_id=? AND binding_id=? AND grant_version=? AND ${retryableGroupText}
        AND EXISTS (SELECT 1 FROM bot_mock_bindings b WHERE b.id=bot_mock_outbox.binding_id
        AND b.bot_id=bot_mock_outbox.bot_id AND b.kind='group' AND b.revoked=0 AND b.grant_version=bot_mock_outbox.grant_version)`
      const args = [receiptId, botId, bindingId, grantVersion]
      const row = this.transport === "im" && this.rows(`SELECT text_retry_json,work_id,text FROM bot_mock_outbox WHERE ${condition}`, args)[0]
      if (!row)
        throw new BotError("CONFLICT", "只有本群已确认发送失败的正文可以重试，请查看最新送达状态。")
      let retry: BotGroupTextRetry
      if (row.text_retry_json) {
        retry = JSON.parse(String(row.text_retry_json))
      } else {
        // Historical rejections did not identify the rejected segment. One segment is
        // unambiguous. Retrying a longer legacy message could repeat its accepted prefix.
        const workspace = row.work_id ? this.owner.getWork(botId, String(row.work_id)).workspace?.path : undefined
        const text = botImReplyText(String(row.text), [], workspace ? [workspace] : [])
        const segments = segmentImMarkdownText(text)
        if (segments.length !== 1) throw new BotError("CONFLICT", "旧记录无法确认哪一段发送失败，请先到招乎群核对。")
        retry = { attempt: 0, segments }
      }
      this.enqueue(`UPDATE bot_mock_outbox SET queue_seq=MAX(?,(SELECT MAX(queue_seq)+1 FROM bot_mock_outbox)),
        state='pending',retry_requested=1,next_attempt_at=0,reason_code=NULL,text_retry_json=? WHERE ${condition}`,
        [nextImDeliveryOrder(), JSON.stringify({ ...retry, attempt: retry.attempt + 1 }), ...args], true)
      this.changed()
    })
  }
  receiptVersion(id: string, version: number): void {
    if (!Number.isSafeInteger(version) || version < 0) return
    this.run("UPDATE bot_mock_outbox SET receipt_version=? WHERE id=? AND state='sending'", [
      version,
      id
    ])
  }
  progress(id: string, percent: number): void {
    const value = Math.max(0, Math.min(100, Math.floor(percent)))
    this.run(
      "UPDATE bot_mock_outbox SET progress=? WHERE id=? AND state='sending' AND progress<>?",
      [value, id, value]
    )
    if (this.db.getRowsModified()) this.changed()
  }
  receiptBatch(): BotMockOutbox[] {
    const rows = this.rows(
      `SELECT * FROM bot_mock_outbox WHERE state='accepted' AND file_delivery_id IS NOT NULL
      AND receipt_checked_at<=? ORDER BY receipt_checked_at,id LIMIT 16`,
      [this.now() - 5000]
    )
    for (const row of rows)
      this.run("UPDATE bot_mock_outbox SET receipt_checked_at=? WHERE id=?", [this.now(), row.id])
    return rows.map((row) => this.outbox(row))
  }
  receipt(
    id: string,
    state: "sent" | "failed" | "unknown",
    reason?: string,
    version?: number
  ): void {
    this.run(
      "UPDATE bot_mock_outbox SET state=?,reason_code=?,receipt_version=COALESCE(?,receipt_version) WHERE id=? AND state='accepted'",
      [state, reason ?? null, version ?? null, id]
    )
    if (this.db.getRowsModified()) this.changed()
  }
  /** Split retained legacy batches atomically, preserving their original wire identities. */
  private splitLegacyFiles(): void {
    const rows = this.rows(
      "SELECT * FROM bot_mock_outbox WHERE files_json IS NOT NULL AND file_delivery_id IS NULL AND state IN ('pending','accepted','unknown') ORDER BY created_at,id LIMIT 16"
    )
    for (const row of rows) {
      const files = parseBotFileDelivery(row.files_json) ?? []
      files.forEach((file, index) => {
        const id = `${row.id}:file:${index}`
        this.enqueue(
          `INSERT OR IGNORE INTO bot_mock_outbox(id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind,files_json,file_delivery_id,queue_seq)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            id,
            row.bot_id,
            row.binding_id,
            row.grant_version,
            row.conversation_id,
            row.reply_to_message_id,
            row.source_task_id,
            row.work_id,
            "",
            row.state,
            row.created_at,
            // One source task may have two parent messages (group and DM).
            // Scope the unique delivery kind to that parent, retaining the wire ID.
            `file:legacy:${id}`,
            JSON.stringify({ kind: "bot-file-delivery", files: [file] }),
            id,
            row.queue_seq
          ], true
        )
      })
      this.run("UPDATE bot_mock_outbox SET files_json=NULL WHERE id=?", [row.id])
    }
  }
  private freezeFiles(id: string, files?: BotDeliveredFile[]): void {
    if (this.transport !== "im" || !files?.length) return
    const task = this.rows("SELECT source_task_id,binding_id,grant_version FROM bot_mock_outbox WHERE id=?", [id])[0]
    if (!task) return
    const posted = this.rows(
      `SELECT files_json FROM bot_mock_outbox WHERE source_task_id=? AND binding_id=? AND grant_version=?
        AND call_key IS NOT NULL AND file_delivery_id IS NOT NULL`,
      [task.source_task_id, task.binding_id, task.grant_version]
    ).flatMap(row => parseBotFileDelivery(row.files_json) ?? [])
    const remaining = files.filter(file => !posted.some(previous => sameBotDeliveredFile(previous, file)))
    if (!remaining.length) return
    const json = JSON.stringify({ kind: "bot-file-delivery", files: remaining })
    if (!parseBotFileDelivery(json)) throw new BotError("INVALID_INPUT", "交付附件记录无效")
    this.run("UPDATE bot_mock_outbox SET files_json=? WHERE id=? AND files_json IS NULL", [
      json,
      id
    ])
  }
  outbox(row: Record<string, unknown>): BotMockOutbox {
    const mentions = row.mention_refs_json ? JSON.parse(String(row.mention_refs_json)) as
      Pick<BotMockOutbox, "mentionMemberRefs" | "mentionOriginEventId" | "nativeAt" | "mentionText" | "replyLabels"> : undefined
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      bindingId: String(row.binding_id),
      conversationId: String(row.conversation_id),
      replyToMessageId: String(row.reply_to_message_id),
      sourceTaskId: String(row.source_task_id),
      ...((row.delivery_kind === "app_message" || row.delivery_kind === "app_sync" || row.delivery_kind === "dm_input") ? { fromApp: true as const } : {}),
      ...(row.receipt_version != null ? { receiptVersion: Number(row.receipt_version) } : {}),
      ...(mentions ? { mentionMemberRefs: mentions.mentionMemberRefs,
        ...(mentions.nativeAt ? { nativeAt: true as const, mentionText: mentions.mentionText, replyLabels: mentions.replyLabels } : {}),
        ...(mentions.mentionOriginEventId ? { mentionOriginEventId: mentions.mentionOriginEventId } : {}) } : {}),
      ...(row.text_retry_json ? { textRetry: JSON.parse(String(row.text_retry_json)) as BotGroupTextRetry } : {}),
      ...(row.file_delivery_id
        ? {
            fileDeliveryId: String(row.file_delivery_id),
            progress: Number(row.progress),
            retryRequested: Boolean(row.retry_requested)
          }
        : {}),
      ...(row.reason_code ? { reasonCode: String(row.reason_code) } : {}),
      ...(row.delivery_kind !== "opening" && row.files_json
        ? { files: parseBotFileDelivery(row.files_json) ?? [] }
        : {}),
      ...(row.work_id ? { workId: String(row.work_id) } : {}),
      text: String(row.text),
      state: row.state as BotMockOutbox["state"],
      createdAt: Number(row.created_at)
    }
  }
  headDeliveryOrder(channelKey: string): number | null {
    const [row] = this.rows(
      `SELECT o.queue_seq FROM bot_im_bindings b JOIN bot_im_conversations c ON c.binding_id=b.id
       JOIN bot_im_outbox o ON o.conversation_id=c.id JOIN bots bot ON bot.id=o.bot_id
       WHERE b.channel_key=? AND b.revoked=0 AND b.grant_version=o.grant_version
         AND bot.archived=0 AND bot.deleting=0 AND o.state IN ('pending','sending')
       ORDER BY o.queue_seq,o.rowid LIMIT 1`, [channelKey])
    return row ? Number(row.queue_seq) : null
  }
  beginDelivery(lane?: "text" | "file"): (BotMockOutbox & { deliveryOrder?: number; grantVersion?: number; queueReserved?: boolean }) | null {
    return this.transaction(() => {
      const ordered = this.transport === "im"
      if (ordered) this.splitLegacyFiles()
      const row = this.rows(
        `SELECT o.*${ordered ? `,CASE WHEN b.kind='group' AND o.file_delivery_id IS NULL
          AND ${freshReply} AND ${workReply} THEN 1 ELSE 0 END AS reserve_lane` : ""}
        FROM bot_mock_outbox o JOIN bot_mock_bindings b ON b.id=o.binding_id JOIN bots bot ON bot.id=o.bot_id WHERE o.state='pending' AND o.next_attempt_at<=${this.now()} ${lane ? `AND o.file_delivery_id IS ${lane === "text" ? "" : "NOT "}NULL` : ""} AND b.revoked=0 AND b.online=1 AND b.grant_version=o.grant_version AND bot.archived=0 AND bot.deleting=0
        ${ordered ? `AND NOT EXISTS (
          SELECT 1 FROM bot_mock_outbox prior WHERE prior.conversation_id=o.conversation_id
            AND prior.state IN ('pending','sending')
            AND (prior.queue_seq,prior.rowid)<(o.queue_seq,o.rowid)
        )` : ""}
        ORDER BY ${ordered ? "o.queue_seq,o.rowid" : "o.created_at,o.id"} LIMIT 1`
      )[0]
      if (!row) return null
      if (ordered) this.run("UPDATE bot_im_outbox SET state='sending',queue_reserved=? WHERE id=? AND state='pending'",
        [row.reserve_lane, row.id])
      else this.run("UPDATE bot_mock_outbox SET state='sending' WHERE id=? AND state='pending'", [row.id])
      this.changed()
      return { ...this.outbox({ ...row, state: "sending" }), ...(ordered ? { deliveryOrder: Number(row.queue_seq),
        grantVersion: Number(row.grant_version), queueReserved: Boolean(row.reserve_lane) } : {}) }
    })
  }
  /** Recheck optional messages after acquiring the channel lane. A direct reply
   * or an explicit share has no automatic publication preference to apply. */
  private optionalDeliveryAllowed(row: Record<string, unknown>): boolean {
    const kind = String(row.delivery_kind)
    const bindingId = String(row.binding_id)
    if (kind === "app_sync" || kind === "sync_reply") return botChannelPolicy(this.owner.imGateway.publicationMode(bindingId)).conversation
    if (kind.startsWith("report_file:sync:") || kind.startsWith("report:sync:"))
      return botChannelPolicy(this.owner.imGateway.publicationMode(bindingId)).results
    if (kind.startsWith("group_update:"))
      return botChannelPolicy(this.owner.imGateway.publicationMode(bindingId)).progress
    if (row.channel_kind !== "dm") return true
    // Never forward App inputs, including copies still queued when the App restarted.
    if (kind === "dm_input" || row.call_key === desktopInputKey) return false
    const source = String(row.source_task_id)
    const related = this.rows(`SELECT o.state,t.bot_id,t.created_at,t.space_id,
      json_extract(t.thread_context_json,'$.mode') AS mode,
      CASE WHEN t.space_id IS NULL THEN COALESCE(json_extract(t.origin_json,'$.appGroupBindingId'),
        json_extract(t.mock_source_json,'$.bindingId')) END AS group_id
      FROM bot_tasks t LEFT JOIN bot_im_outbox o ON o.id='im-personal-'||t.id
        AND o.binding_id=? AND o.grant_version=? AND o.delivery_kind='dm_progress'
      WHERE t.id=? AND (o.id IS NOT NULL OR (json_extract(t.origin_json,'$.appReplyDm.bindingId')=?
        AND json_extract(t.origin_json,'$.appReplyDm.grantVersion')=?))`,
      [bindingId, row.grant_version, source, bindingId, row.grant_version])[0]
    if (!related) {
      // A same-Bot move retains the remote DM grant. Do not deliver late
      // personal answers or tool files from the previously selected chat.
      // A peer or scheduled continuation runs as a different Bot. The
      // original ingress, not the executor, identifies the DM owner.
      const [owner] = this.rows(`SELECT COALESCE(c.owner_bot_id,t.bot_id) AS bot_id,
          COALESCE(root.created_at,t.created_at) AS created_at,COALESCE(root.space_id,t.space_id) AS space_id,
          json_extract(COALESCE(root.thread_context_json,t.thread_context_json),'$.mode') AS mode,
          json_extract(COALESCE(root.origin_json,t.origin_json),'$.appGroupBindingId') AS group_id
        FROM bot_tasks t LEFT JOIN bot_im_continuations c ON c.task_id=t.id AND c.thread_id=t.thread_id
        LEFT JOIN bot_im_ingress e ON e.id=json_extract(t.mock_source_json,'$.eventId') AND e.binding_id=?
        LEFT JOIN bot_tasks root ON root.id=e.task_id AND root.bot_id=COALESCE(c.owner_bot_id,t.bot_id)
        WHERE t.id=? AND json_extract(t.mock_source_json,'$.personal')=1
          AND json_extract(t.mock_source_json,'$.bindingId')=?`, [bindingId, source, bindingId])
      return !owner || this.owner.imGateway.personalBinding(String(owner.bot_id), Number(owner.created_at),
        owner.space_id == null ? undefined : String(owner.space_id),
        dedicatedDmGroup(owner.mode, owner.group_id))?.id === bindingId
    }
    if (related.state === "blocked") return false
    const spaceId = related.space_id == null ? undefined : String(related.space_id)
    const route = this.owner.imGateway.personalBinding(String(related.bot_id), Number(related.created_at), spaceId,
      dedicatedDmGroup(related.mode, related.group_id))
    return route?.id === bindingId
  }
  mayDeliver(id: string, stage: "start" | "continuation" = "start"): boolean {
    const row = this.rows(
      `SELECT o.state,o.reason_code,b.revoked,b.online,b.grant_version,o.grant_version AS frozen,
        o.delivery_kind,o.call_key,o.binding_id,o.source_task_id,b.kind AS channel_kind,bot.archived,bot.deleting,
        ${addressedWorkAllowed("o")} AS work_allowed
        FROM bot_mock_outbox o JOIN bot_mock_bindings b ON b.id=o.binding_id JOIN bots bot ON bot.id=o.bot_id WHERE o.id=?`,
      [id]
    )[0]
    const valid =
      row && row.work_allowed && row.reason_code !== "work_withdrawn" && !row.revoked && !row.archived && !row.deleting && row.grant_version === row.frozen
    if (row?.state === "sending" && valid && this.transport === "im" && stage === "start" &&
        !this.optionalDeliveryAllowed(row)) {
      const appPost = row.delivery_kind === "app_sync"
      this.run("UPDATE bot_im_outbox SET state='blocked',queue_reserved=0,reason_code=? WHERE id=?",
        [appPost ? "app_sync_disabled" : "optional_withdrawn", id])
      if (appPost) this.withdrawOptionalPosts(String(row.binding_id), "key_updates")
      this.changed()
      return false
    }
    if (row?.state === "sending" && valid && row.online) return true
    if (row?.state === "sending") {
      this.run(`UPDATE bot_mock_outbox SET state=?${this.transport === "im" ? ",queue_reserved=0" : ""} WHERE id=?`, [
        valid && !row.online ? "pending" : "blocked",
        id
      ])
      this.changed()
    }
    return false
  }
  delivered(id: string, state: BotMockOutbox["state"], reason?: string, rejectedText?: BotGroupTextRetry): void {
    this.run(
      `UPDATE bot_mock_outbox SET state=CASE WHEN reason_code='work_withdrawn' AND ?='pending'
        THEN 'blocked' ELSE ? END,reason_code=?,attempts=attempts+1,${this.transport === "im" ? "queue_reserved=0," : ""}
      next_attempt_at=CASE WHEN ?='pending' THEN ?+MIN(300000,5000*(1 << MIN(attempts,6))) ELSE 0 END
      ${rejectedText ? ",text_retry_json=?" : this.transport === "im" && (state === "accepted" || state === "sent")
        ? ",text_retry_json=CASE WHEN json_extract(mention_refs_json,'$.nativeAt')=1 THEN NULL ELSE text_retry_json END" : ""} WHERE id=? AND state='sending'`,
      [state, state, reason ?? null, state, this.now(), ...(rejectedText ? [JSON.stringify(rejectedText)] : []), id]
    )
    this.changed()
  }
  private recoveryAfterId = ""
  private recoveryHighId = ""
  recover(): void {
    this.recoveryAfterId = ""
    this.recoveryHighId = String(
      this.rows(
        "SELECT COALESCE(MAX(id),'') AS id FROM bot_tasks WHERE mock_source_json IS NOT NULL AND COALESCE(json_extract(mock_source_json,'$.transport'),'mock')=? AND state='interrupted'",
        [this.transport]
      )[0].id
    )
    this.run("UPDATE bot_mock_outbox SET state='blocked' WHERE delivery_kind LIKE 'browser_help:%' AND state IN ('pending','sending')")
    if (this.transport === "im") {
      this.releaseWaitingDeliveries()
      this.withdrawManualWorkMentions()
      // Preserve the original text when its answer code and progress can be restored.
      // An older question without that checkpoint can still be answered from the App.
      const pendingQuestion = `SELECT 1 FROM bot_work_user_inputs i JOIN bot_work_items w ON w.id=i.work_id
        WHERE i.work_id=o.work_id AND i.task_id=o.source_task_id AND i.binding_id=o.binding_id
        AND i.state='pending' AND w.board_epoch=i.expected_board_epoch AND w.board_status='blocked'
        AND w.detached=0 AND w.deleting=0 AND json_extract(w.blocked_info_json,'$.requestId')=i.request_id
        AND o.delivery_kind='group_action:user-input-request:'||i.request_id||':0'`
      this.run(`UPDATE bot_im_outbox AS o SET state='blocked',reason_code='action_resolved'
        WHERE state IN ('pending','sending') AND delivery_kind LIKE 'group_action:%' AND NOT EXISTS (${pendingQuestion})`)
      this.run(`UPDATE bot_im_outbox AS o SET text='请使用 App 的同事打开「'||
        (SELECT title FROM bot_work_items WHERE id=o.work_id)||'」回答待处理的问题。'
        WHERE state='pending' AND attempts=0 AND delivery_kind LIKE 'group_action:user-input-request:%'
        AND EXISTS (${pendingQuestion} AND i.im_progress_json IS NULL)`)
    }
    this.run("UPDATE bot_mock_outbox SET state=CASE WHEN reason_code='work_withdrawn' THEN 'unknown' ELSE ? END,attempts=MAX(attempts,1) WHERE state='sending'", [
      this.transport === "im" ? "pending" : "unknown"
    ])
    if (this.db.getRowsModified()) this.changed()
  }
  /** At most 40 metadata rows per pump; never resume a model or an external effect. */
  recoverInterruptedBatch(): boolean {
    if (!this.recoveryHighId) return false
    const outcome = this.transaction(() => {
      const batch = this.rows(
        "SELECT t.id,o.source_task_id AS recorded FROM bot_tasks t LEFT JOIN bot_mock_outbox o ON o.source_task_id=t.id AND o.delivery_kind='final' WHERE t.mock_source_json IS NOT NULL AND COALESCE(json_extract(t.mock_source_json,'$.transport'),'mock')=? AND t.state='interrupted' AND t.id>? AND t.id<=? ORDER BY t.id LIMIT 40",
        [this.transport, this.recoveryAfterId, this.recoveryHighId]
      )
      for (const row of batch) {
        if (row.recorded != null) continue
        const task = this.owner.getTask(String(row.id))
        if (this.transport === "im" && this.owner.retainedGroupWorkQuestion(task)) continue
        this.settle(
          task,
          "interrupted",
          "应用重开前本轮结果未能确认；已保留历史，不会自动重复执行。请核对后明确发送新指令。"
        )
      }
      return { lastId: batch.at(-1)?.id, more: batch.length === 40 }
    })
    // Advance only after commit. Already-recorded rows also move the cursor, never a repeated prefix scan.
    if (outcome.lastId != null) this.recoveryAfterId = String(outcome.lastId)
    return outcome.more
  }
  runnableSql(taskAlias: string): string {
    const permit = this.transport === "im" ? ` AND ${this.permitSql(taskAlias)}` : ""
    return this.sql(
      `(${taskAlias}.mock_source_json IS NULL OR COALESCE(json_extract(${taskAlias}.mock_source_json,'$.transport'),'mock')<>'${this.transport}' OR EXISTS(SELECT 1 FROM bot_mock_bindings mb WHERE mb.id=json_extract(${taskAlias}.mock_source_json,'$.bindingId') AND mb.revoked=0 AND mb.online=1 AND mb.grant_version=json_extract(${taskAlias}.mock_source_json,'$.grantVersion')${permit}))`
    )
  }
  threads(botId?: string): string[] {
    return this.rows(
      `SELECT thread_id FROM bot_mock_conversations${botId ? " WHERE bot_id=?" : ""}`,
      botId ? [botId] : []
    ).map((row) => String(row.thread_id))
  }
  removeBot(botId: string): void {
    // Other Bots' delegated work can still reference a receipt from this sender.
    // Remove receipts only when their destination Bot is being deleted.
    if (this.transport === "im")
      this.run("DELETE FROM bot_im_handoffs WHERE json_extract(source_json,'$.bindingId') IN (SELECT id FROM bot_im_bindings WHERE bot_id=?)", [botId])
    for (const table of [
      "bot_mock_events",
      "bot_mock_outbox",
      "bot_mock_conversations",
      "bot_mock_bindings"
    ])
      this.run(
        `DELETE FROM ${table} WHERE ${table === "bot_mock_events" ? "binding_id IN (SELECT id FROM bot_mock_bindings WHERE bot_id=?)" : "bot_id=?"}`,
        [botId]
      )
  }
  history(botId: string, bindingId: string, before?: string) {
    const binding = this.get(botId, bindingId)
    const textRetryStatus = this.transport === "im" && binding.kind === "group"
      ? `CASE WHEN ${knownGroupTextFailure} THEN CASE WHEN ${hasRetryableSegments} THEN 1 ELSE -1 END ELSE 0 END`
      : "0"
    let time = Number.MAX_SAFE_INTEGER,
      key = "\uffff"
    if (before)
      try {
        const v = JSON.parse(Buffer.from(before, "base64url").toString("utf8"))
        if (
          !Array.isArray(v) ||
          v.length !== 3 ||
          v[0] !== bindingId ||
          !Number.isSafeInteger(v[1]) ||
          typeof v[2] !== "string"
        )
          throw 0
        time = v[1]
        key = v[2]
      } catch {
        throw new BotError("INVALID_INPUT", "模拟消息游标无效")
      }
    const rows = this.rows(
      `SELECT * FROM (
        SELECT * FROM (SELECT 'event-'||e.event_id AS id,'user' AS kind,json_extract(e.payload_json,'$.text') AS text,json_extract(e.payload_json,'$.senderId') AS sender,json_extract(e.payload_json,'$.replyToMessageId') AS reply,COALESCE(t.state,e.execution_state) AS state,t.work_id,e.created_at,NULL AS files_json,t.thread_id,NULL AS progress,NULL AS reason_code,0 AS attempts,0 AS retry_requested,0 AS can_retry_text,NULL AS grant_version,NULL AS mention_labels,NULL AS mention_progress
          FROM bot_mock_events e LEFT JOIN bot_tasks t ON t.id=e.task_id WHERE e.binding_id=? AND (e.created_at<? OR (e.created_at=? AND 'event-'||e.event_id<?)) ORDER BY e.created_at DESC,e.event_id DESC LIMIT 41)
        UNION ALL SELECT * FROM (SELECT id,CASE WHEN delivery_kind IN ('app_message','app_sync','dm_input') THEN 'app' ELSE 'bot' END,text,'Bot',reply_to_message_id,state,work_id,created_at,files_json,COALESCE(thread_id,(SELECT thread_id FROM bot_tasks WHERE id=source_task_id),(SELECT thread_id FROM bot_work_items WHERE id=work_id),(SELECT thread_id FROM bot_mock_conversations WHERE id=conversation_id)),progress,reason_code,attempts,retry_requested,(${textRetryStatus}),grant_version,
          ${this.transport === "im" ? "json_extract(mention_refs_json,'$.labels')" : "NULL"},
          ${this.transport === "im" && binding.kind === "group" ? mentionProgress : "NULL"}
          FROM bot_mock_outbox WHERE binding_id=? AND COALESCE(reason_code,'') NOT IN ('app_sync_disabled','optional_withdrawn','actionable_question','action_resolved') AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT 41)
      ) ORDER BY created_at DESC,id DESC LIMIT 41`,
      [bindingId, time, time, key, bindingId, time, time, key]
    )
    const items: BotMockFeedEntry[] = rows.slice(0, 40).map((row) => {
      const priorGrant = this.transport === "im" && row.grant_version != null && (binding.revoked || row.grant_version !== binding.grantVersion)
      const textFailure = !priorGrant && !!row.can_retry_text
      const mentionError = mentionDeliveryError(row)
      const state = priorGrant && row.state === "failed" ? "blocked" : textFailure ? "failed" : row.state as BotMockFeedEntry["state"]
      return {
        id: String(row.id),
        kind: row.kind === "app" ? "user" : row.kind as "user" | "bot",
        ...(row.kind === "app" ? { fromApp: true as const } : {}),
        ...(mentionError ? { mentionError } : {}),
        ...(row.mention_labels ? { mentionLabels: JSON.parse(String(row.mention_labels)) as string[] } : {}),
        ...(row.files_json
          ? {
              files: parseBotFileDelivery(row.files_json) ?? [],
              threadId: String(row.thread_id),
              delivery: this.fileStatus({ ...row, state })
            }
          : {}),
        text: row.kind === "app" ? appGroupMessageBody(String(row.text)) : String(row.text),
        senderId: row.kind === "app" ? "App" : String(row.sender),
        replyToMessageId: row.reply == null ? null : String(row.reply),
        state,
        ...(textFailure ? { canRetryText: row.can_retry_text === 1 } : {}),
        ...(this.retrying(row) ? { retrying: true } : {}),
        ...(row.work_id ? { workId: String(row.work_id) } : {}),
        createdAt: Number(row.created_at)
      }
    })
    const last = items.at(-1)
    return {
      items,
      before:
        rows.length > 40 && last
          ? Buffer.from(JSON.stringify([bindingId, last.createdAt, last.id])).toString("base64url")
          : null
    }
  }
}
