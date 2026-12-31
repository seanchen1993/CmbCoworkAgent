import { botChannelMode } from "../../shared/bots/channel-policy"
import type { BotImGroupMember } from "../../shared/bots/im-mentions"
import { usesBotMainThread } from "../../shared/bots/im-channel"
import { createHash } from "node:crypto"
import type { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import type {
  BotImBinding,
  BotChannelMode,
  BotDmGroupTarget,
  BotImEvent,
  BotImConversation,
  BotImReplacement,
  BotGroupPublicationMode
} from "../../shared/bots/im-channel"
import { BotError } from "../../shared/bots/contracts"

export type BotDmGroupSnapshot = BotDmGroupTarget & { mode: BotChannelMode }
export interface StoredBotImEvent {
  id: string
  bindingId: string
  payload: BotImEvent
  messageRoles?: string[]
  // staged is retryable. received marks the durable boundary immediately before ACQUIRE.
  // Older clients also used received while ACQUIRE was in flight, so recover it conservatively.
  state: "staged" | "received" | "active" | "completed" | "failed" | "unknown"
  leaseId: string
  expiresAt: number
  taskId: string | null
}
export interface StoredBotImBinding {
  id: string
  realm: string
  principal: string
  binding: BotImBinding
}
export const botImScopeId = (...parts: string[]): string =>
  `im-${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`

/** Search results and reply selections use the same directory freshness window. */
export const GROUP_MEMBER_FRESHNESS_MS = 3 * 60_000

/** Routing receipts and scoped local directory. Bot content and tasks belong to BotStore. */
export class BotImGatewayStore {
  private readonly memberRevisions = new Map<string, number>()

  constructor(
    private readonly db: NativeSqliteAdapter,
    private readonly changed: () => void = () => {}
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS bot_im_routes (
      id TEXT PRIMARY KEY,realm TEXT NOT NULL,principal TEXT NOT NULL,bot_id TEXT NOT NULL,binding_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS bot_im_routes_owner ON bot_im_routes(realm,principal,bot_id);
      CREATE TABLE IF NOT EXISTS bot_im_group_members (
        binding_id TEXT NOT NULL,grant_version INTEGER NOT NULL,member_ref TEXT NOT NULL,
        name TEXT NOT NULL,nickname TEXT,platform_role TEXT NOT NULL,
        roles TEXT NOT NULL DEFAULT '[]',last_seen_at INTEGER NOT NULL,
        PRIMARY KEY(binding_id,grant_version,member_ref));
      CREATE INDEX IF NOT EXISTS bot_im_member_roles ON bot_im_group_members(binding_id,grant_version,member_ref)
        WHERE roles!='[]';
      CREATE INDEX IF NOT EXISTS bot_im_member_recent ON bot_im_group_members(last_seen_at)
        WHERE roles='[]';
      CREATE TABLE IF NOT EXISTS bot_im_replacements (binding_id TEXT PRIMARY KEY,target_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_im_removed_bindings (binding_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS bot_im_ingress (
      id TEXT PRIMARY KEY,binding_id TEXT NOT NULL,payload_json TEXT NOT NULL,fingerprint TEXT NOT NULL,
      state TEXT NOT NULL,lease_id TEXT NOT NULL,expires_at INTEGER NOT NULL,task_id TEXT);
      CREATE INDEX IF NOT EXISTS bot_im_ingress_state ON bot_im_ingress(state,id);
      CREATE INDEX IF NOT EXISTS bot_im_ingress_binding ON bot_im_ingress(binding_id,id);
      CREATE TABLE IF NOT EXISTS bot_im_local_execution(
        task_id TEXT PRIMARY KEY,session_only INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS bot_im_personal_owners (
        bot_id TEXT PRIMARY KEY,realm TEXT NOT NULL,principal TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_im_dm_intents (
        binding_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, space_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_im_dm_groups (
        binding_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, group_version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_im_personal_links (
        binding_id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,activated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS bot_im_personal_links_bot ON bot_im_personal_links(bot_id,activated_at);
      CREATE INDEX IF NOT EXISTS bot_im_task_event ON bot_tasks(json_extract(mock_source_json,'$.eventId'),state)
        WHERE json_extract(mock_source_json,'$.transport')='im';`)
    if (!this.rows("PRAGMA table_info(bot_im_ingress)").some((row) => row.name === "needs_ack"))
      db.run("ALTER TABLE bot_im_ingress ADD COLUMN needs_ack INTEGER NOT NULL DEFAULT 0")
    if (!this.rows("PRAGMA table_info(bot_im_ingress)").some((row) => row.name === "message_roles"))
      db.run("ALTER TABLE bot_im_ingress ADD COLUMN message_roles TEXT")
    if (!this.rows("PRAGMA table_info(bot_im_ingress)").some(row => row.name === "dm_group_json"))
      db.run("ALTER TABLE bot_im_ingress ADD COLUMN dm_group_json TEXT")
    // Only desktop-issued grants survive a restart. Older databases mixed
    // those with resumed inbound events, so drop the latter on upgrade.
    if (!this.rows("PRAGMA table_info(bot_im_local_execution)").some(row => row.name === "session_only")) {
      db.run(`ALTER TABLE bot_im_local_execution ADD COLUMN session_only INTEGER NOT NULL DEFAULT 0;
        DELETE FROM bot_im_local_execution WHERE task_id IN (
          SELECT t.id FROM bot_tasks t JOIN bot_im_ingress e ON e.id=json_extract(t.mock_source_json,'$.eventId')
          WHERE t.work_id IS NOT NULL AND json_extract(t.mock_source_json,'$.transport')='im'
            AND (json_extract(t.origin_json,'$.kind')='mock' OR
              (json_extract(t.origin_json,'$.kind')='work' AND json_extract(t.origin_json,'$.sourceTaskId')=e.task_id))
            AND NOT EXISTS (SELECT 1 FROM bot_im_continuations c WHERE c.task_id=t.id))`)
    }
    db.run("DELETE FROM bot_im_local_execution WHERE session_only=1")
    // The host independently interrupts old tasks. A process restart is never a new execution grant.
    db.run(
      "UPDATE bot_im_ingress SET state='unknown',expires_at=0,needs_ack=1 WHERE state IN ('received','active')"
    )
  }
  private rows(sql: string, args: readonly unknown[] = []): Record<string, unknown>[] {
    const query = this.db.prepare(sql, args),
      rows: Record<string, unknown>[] = []
    try {
      while (query.step()) rows.push(query.getAsObject())
      return rows
    } finally {
      query.free()
    }
  }
  register(realm: string, principal: string, binding: BotImBinding): StoredBotImBinding {
    const id = botImScopeId(realm, principal, binding.id)
    const old = this.binding(id)
    // A delayed create/list response must not downgrade a consumed proof or a revocation.
    if (
      old &&
      (old.binding.version > binding.version ||
        (old.binding.version === binding.version &&
          old.binding.state !== "pending" &&
          binding.state === "pending"))
    )
      return old
    if (
      old &&
      (old.binding.botId !== binding.botId ||
        old.binding.kind !== binding.kind ||
        (old.binding.conversationKey && old.binding.conversationKey !== binding.conversationKey) ||
        (old.binding.state === "revoked" && binding.state !== "revoked"))
    )
      throw new BotError("CONFLICT", "IM 绑定与本地记录不一致")
    // A list response may omit the code issued by create. Keep it for this pending
    // grant only, so reopening its conversation can still show the same instruction.
    if (binding.kind === "group" && binding.state === "pending" && !binding.instruction && old?.binding.state === "pending" &&
      binding.version === old.binding.version && old.binding.instruction)
      binding = { ...binding, instruction: old.binding.instruction }
    if (binding.kind === "dm" && binding.state === "active") {
      const owner = this.rows("SELECT realm,principal FROM bot_im_personal_owners WHERE bot_id=?", [
        binding.botId
      ])[0]
      // A locally created binding proves that the user chose this Bot in the new
      // environment. Listing an unknown remote binding alone cannot migrate it.
      if (owner && (owner.realm === realm ? owner.principal !== principal : !old))
        throw new BotError("CONFLICT", "此 Bot 的个人主会话已关联另一登录身份，请使用该身份连接。")
      this.db.run(
        `INSERT INTO bot_im_personal_owners VALUES(?,?,?)
        ON CONFLICT(bot_id) DO UPDATE SET realm=excluded.realm,principal=excluded.principal`,
        [binding.botId, realm, principal]
      )
      this.db.run("INSERT OR IGNORE INTO bot_im_personal_links VALUES(?,?,?)", [
        id,
        binding.botId,
        Date.now()
      ])
    }
    this.db.run(
      "INSERT INTO bot_im_routes(id,realm,principal,bot_id,binding_json) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET binding_json=excluded.binding_json",
      [id, realm, principal, binding.botId, JSON.stringify(binding)]
    )
    if (old && (old.binding.version !== binding.version || old.binding.state !== binding.state)) {
      this.db.run("DELETE FROM bot_im_group_members WHERE binding_id=?", [id])
      this.memberRevisions.delete(id)
    }
    if (
      binding.kind === "group" &&
      (old?.binding.peerLabel !== binding.peerLabel ||
        (old?.binding.state === "active") !== (binding.state === "active"))
    )
      this.changed()
    return { id, realm, principal, binding }
  }
  /** Remove only the local configuration entry; retain routing proofs and conversation history. */
  removeBinding(botId: string, id: string): void {
    const route = this.binding(id)
    if (!route || route.binding.botId !== botId)
      throw new BotError("NOT_FOUND", "绑定不属于当前 Bot")
    if (!["revoked", "expired"].includes(route.binding.state))
      throw new BotError("CONFLICT", "只能删除已撤销或已过期的接入记录")
    this.db.run("INSERT OR IGNORE INTO bot_im_removed_bindings(binding_id) VALUES(?)", [id])
  }
  visibleBindings(realm: string, principal: string, bindings: BotImBinding[]): BotImBinding[] {
    if (!bindings.length) return bindings
    const ids = bindings.map((binding) => botImScopeId(realm, principal, binding.id))
    const removed = new Set(
      this.rows(
        `SELECT binding_id FROM bot_im_removed_bindings WHERE binding_id IN (${ids.map(() => "?").join(",")})`,
        ids
      ).map((row) => String(row.binding_id))
    )
    // A newer live binding must remain visible even if an earlier expired snapshot was removed.
    return bindings.filter(
      (binding, index) =>
        !["revoked", "expired"].includes(binding.state) || !removed.has(ids[index])
    )
  }
  // Historical proofs remain valid across environments; outbound delivery still
  // requires the current owner below and the original binding's active grant.
  isPersonalBinding(id: string): boolean {
    return (
      this.rows(
        `SELECT 1 FROM bot_im_personal_links l JOIN bot_im_routes r ON r.id=l.binding_id
      WHERE l.binding_id=? AND json_extract(r.binding_json,'$.kind')='dm'`,
        [id]
      ).length > 0
    )
  }
  // Keep the destination even after a group is revoked. A stale DM must
  // never become a main-chat DM as a side effect of a missing group.
  dmGroup(bindingId: string): BotDmGroupTarget | undefined {
    const [row] = this.rows("SELECT * FROM bot_im_dm_groups WHERE binding_id=?", [bindingId])
    return row && { id: String(row.group_id), version: Number(row.group_version) }
  }
  setDmGroup(bindingId: string, target?: BotDmGroupTarget) {
    this.db.run("DELETE FROM bot_im_dm_groups WHERE binding_id=?", [bindingId])
    if (target) this.db.run("INSERT INTO bot_im_dm_groups VALUES(?,?,?)", [bindingId, target.id, target.version])
  }
  reserveGroupDm(bindingId: string, target: BotDmGroupTarget) {
    const current = this.dmGroup(bindingId)
    if (current?.id === target.id && current.version === target.version) return
    if (current || this.binding(bindingId) || this.projectDmIntent(bindingId))
      throw new BotError("CONFLICT", "私聊接入目标已变化，请重新生成指令。")
    this.setDmGroup(bindingId, target)
  }
  reserveProjectDm(bindingId: string, projectId: string, spaceId: string) {
    if (this.binding(bindingId)?.binding.state === "active") return
    if (this.dmGroup(bindingId)) throw new BotError("CONFLICT", "私聊已指定群会话，请重新生成指令。")
    this.db.run("INSERT OR IGNORE INTO bot_im_dm_intents VALUES(?,?,?)", [bindingId, projectId, spaceId])
    const target = this.projectDmIntent(bindingId)
    if (target?.projectId !== projectId || target.spaceId !== spaceId)
      throw new BotError("CONFLICT", "私聊接入目标已变化，请重新生成指令。")
  }
  projectDmIntent(bindingId: string) {
    const [row] = this.rows("SELECT * FROM bot_im_dm_intents WHERE binding_id=?", [bindingId])
    return row && { projectId: String(row.project_id), spaceId: String(row.space_id) }
  }
  clearProjectDmIntent(bindingId: string) {
    this.db.run("DELETE FROM bot_im_dm_intents WHERE binding_id=?", [bindingId])
  }
  /** Only a dedicated group owns the DM destination. A group attached to the
   * main chat can change without moving the DM. Always use its live grant,
   * not the persistent group scope (which survives a reconnect). */
  private mainGroup(botId: string): BotDmGroupTarget | null | undefined {
    const rows = this.rows(`SELECT b.id,b.grant_version FROM bots bot
      JOIN bot_thread_contexts ctx ON ctx.bot_id=bot.id AND ctx.thread_id=bot.thread_id
      LEFT JOIN bot_im_bindings b ON b.bot_id=ctx.bot_id AND b.channel_key=ctx.group_key
        AND b.kind='group' AND b.revoked=0 AND EXISTS (
          SELECT 1 FROM bot_im_context_conversations c WHERE c.binding_id=b.id
            AND c.bot_id=ctx.bot_id AND c.thread_id=ctx.thread_id)
      WHERE bot.id=? AND ctx.mode='connect_current' LIMIT 2`, [botId])
    if (!rows.length) return undefined
    if (rows.length !== 1 || !rows[0].id) return null
    return { id: String(rows[0].id), version: Number(rows[0].grant_version) }
  }
  /** Resolve the single current conversation for both ingress and publication. */
  personalChannel(botId: string, acceptedAt: number) {
    const route = this.findPersonalBinding(botId, acceptedAt)
    return route && this.resolvePersonalChannel(route)
  }
  private resolvePersonalChannel(route: StoredBotImBinding) {
    const { botId } = route.binding
    const targets = this.rows("SELECT space_id FROM space_im_channels WHERE binding_id=? AND channel_type='dm' AND sync_enabled=1", [route.id])
    if (targets.length > 1) return null
    const spaceId = targets.length ? String(targets[0].space_id)
      : route.binding.state === "pending" ? this.projectDmIntent(route.id)?.spaceId : undefined
    const dedicated = this.dmGroup(route.id)
    const group = dedicated ?? (spaceId ? undefined : this.mainGroup(botId))
    if (group === null) return null
    if (group) {
      const target = this.binding(group.id)
      if (spaceId || target?.binding.state !== "active" || target.binding.kind !== "group" ||
          target.binding.botId !== botId || target.binding.version !== group.version ||
          target.realm !== route.realm || target.principal !== route.principal) return null
    }
    return { route, spaceId, group, dedicated }
  }
  /** Take the upper bound on visibility before queuing. A redelivery can only
   * reuse a persisted snapshot, never discover a group for an older message. */
  personalGroupSnapshot(realm: string, payload: BotImEvent): BotDmGroupSnapshot | undefined {
    if (payload.route.kind !== "dm" || payload.event.redelivered) return
    const route = this.binding(botImScopeId(realm, payload.event.principalId, payload.route.bindingId))
    if (!route || route.binding.kind !== "dm" || route.binding.version !== payload.route.version ||
        route.binding.botId !== payload.route.botId) return
    const channel = this.resolvePersonalChannel(route)
    if (!channel) return
    if (channel.group) return { ...channel.group, mode: this.publicationMode(channel.group.id) }
    if (!channel.spaceId) return
    const id = this.rows(
      "SELECT binding_id FROM space_im_channels WHERE space_id=? AND bot_id=? AND channel_type='group' AND sync_enabled=1",
      [channel.spaceId, route.binding.botId])[0]?.binding_id
    if (!id) return
    const group = this.binding(String(id))
    if (!group || group.binding.kind !== "group" || group.binding.state !== "active" ||
        group.binding.botId !== route.binding.botId || group.realm !== route.realm || group.principal !== route.principal) return
    return { id: group.id, version: group.binding.version, mode: this.publicationMode(group.id) }
  }
  /** Missing or pre-upgrade receipts have no authority to publish to a group. */
  receivedGroupMode(source: { bindingId: string; eventId?: string }, group: BotDmGroupTarget) {
    if (!source.eventId) return
    const [row] = this.rows(`SELECT json_extract(dm_group_json,'$.mode') AS mode FROM bot_im_ingress
      WHERE id=? AND binding_id=? AND json_extract(dm_group_json,'$.id')=?
        AND json_extract(dm_group_json,'$.version')=?`, [source.eventId, source.bindingId, group.id, group.version])
    return row?.mode ? botChannelMode("group", row.mode) : undefined
  }
  /** Check the selected DM destination, not its optional group mirror. Joining
   * or leaving a main group must not invalidate the owner's queued replies. */
  personalBinding(botId: string, acceptedAt: number, spaceId?: string | null, groupId?: string): StoredBotImBinding | null {
    const channel = this.personalChannel(botId, acceptedAt)
    return channel && channel.spaceId === (spaceId ?? undefined) && channel.dedicated?.id === groupId
      ? channel.route : null
  }
  /** Management still needs the old remote grant while a channel switch is settling. */
  personalGrant(botId: string): StoredBotImBinding | null {
    return this.findPersonalBinding(botId, Number.MAX_SAFE_INTEGER)
  }
  private findPersonalBinding(botId: string, acceptedAt: number): StoredBotImBinding | null {
    const rows = this.rows(
      `SELECT r.id FROM bot_im_personal_links l JOIN bot_im_routes r ON r.id=l.binding_id
      JOIN bot_im_bindings b ON b.id=r.id AND b.revoked=0
      JOIN bot_im_personal_owners o ON o.bot_id=r.bot_id AND o.realm=r.realm AND o.principal=r.principal
      WHERE l.bot_id=? AND l.activated_at<=? AND json_extract(r.binding_json,'$.kind')='dm'
      AND json_extract(r.binding_json,'$.state')='active'
      AND b.grant_version=json_extract(r.binding_json,'$.version') LIMIT 2`,
      [botId, acceptedAt]
    )
    // A transient conflicting route must never fan private messages out to multiple destinations.
    return rows.length === 1 ? this.binding(String(rows[0].id)) : null
  }
  personalStatuses() {
    return this.rows(
      `SELECT r.bot_id,MIN(b.online) AS online,e.entity_id AS project_id,g.group_id,g.group_version,
        json_extract(r.binding_json,'$.id') AS binding_id,b.grant_version
      FROM bot_im_personal_links l
      JOIN bot_im_routes r ON r.id=l.binding_id JOIN bot_im_bindings b ON b.id=r.id
      JOIN bot_im_personal_owners o ON o.bot_id=r.bot_id AND o.realm=r.realm AND o.principal=r.principal
      LEFT JOIN bot_im_dm_groups g ON g.binding_id=r.id
      LEFT JOIN space_im_channels c ON c.binding_id=r.id AND c.bot_id=r.bot_id AND c.channel_type='dm' AND c.sync_enabled=1
      LEFT JOIN bot_space_entities e ON e.space_id=c.space_id AND e.entity_type='harness_project'
      WHERE b.revoked=0 AND json_extract(r.binding_json,'$.state')='active'
      GROUP BY r.bot_id HAVING COUNT(*)=1`
    ).map((row) => ({
      botId: String(row.bot_id),
      connected: Boolean(row.online),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      ...(row.group_id ? { dmGroup: { id: String(row.group_id), version: Number(row.group_version) } } : {}),
      bindingId: String(row.binding_id), bindingVersion: Number(row.grant_version),
      publicationMode: botChannelMode("dm", null)
    }))
  }
  quitNoticeBindings(realm: string, principal: string): { id: string; version: number; running: number }[] {
    return this.rows(`WITH running AS (
        SELECT DISTINCT w.id,w.bot_id,w.space_id,w.sync_to_group,w.im_owner_binding,w.audience_key,w.source_json
        FROM bot_tasks t JOIN bot_work_items w ON w.id=t.work_id
        WHERE t.state='running' AND t.injected_into IS NULL AND w.detached=0 AND w.deleting=0)
      SELECT json_extract(r.binding_json,'$.id') AS binding,b.grant_version,COUNT(DISTINCT w.id) AS running
      FROM bot_im_routes r JOIN bot_im_bindings b ON b.id=r.id
      LEFT JOIN bot_im_context_conversations c ON c.binding_id=r.id AND c.bot_id=r.bot_id
      LEFT JOIN bot_thread_contexts ctx ON ctx.thread_id=c.thread_id AND ctx.bot_id=r.bot_id
      LEFT JOIN space_im_channels s ON s.binding_id=r.id AND s.bot_id=r.bot_id AND s.channel_type='group' AND s.sync_enabled=1
      LEFT JOIN running w ON b.kind='group' AND w.bot_id=r.bot_id AND (
        w.audience_key='im:'||COALESCE(ctx.scope_id,r.id) OR (json_extract(w.source_json,'$.bindingId')=r.id AND json_extract(w.source_json,'$.grantVersion')=b.grant_version)
        OR (w.space_id=s.space_id AND w.sync_to_group=1 AND w.im_owner_binding IS NULL))
      WHERE r.realm=? AND r.principal=? AND b.revoked=0 AND json_extract(r.binding_json,'$.state')='active'
        AND (b.kind='group' OR EXISTS(SELECT 1 FROM bot_im_personal_owners o
          JOIN bot_im_personal_links l ON l.bot_id=o.bot_id AND l.binding_id=r.id
          WHERE o.bot_id=r.bot_id AND o.realm=r.realm AND o.principal=r.principal))
        AND b.grant_version=json_extract(r.binding_json,'$.version')
      GROUP BY r.id HAVING b.kind='dm' OR COUNT(w.id)>0`, [realm, principal])
      .map(row => ({ id: String(row.binding), version: Number(row.grant_version), running: Number(row.running) }))
  }
  groupConversations(): BotImConversation[] {
    return this.rows(
      `SELECT r.id,r.bot_id,json_extract(r.binding_json,'$.id') AS binding_id,
        json_extract(r.binding_json,'$.peerLabel') AS title,b.revoked,b.online,b.grant_version,b.created_at,b.publication_mode,
        a.version,a.updated_at,a.preview,a.attention_version,a.seen_version,c.thread_id,
        CASE WHEN b.revoked THEN COALESCE(json_extract(i.target,'$.mode'),ctx.mode) ELSE ctx.mode END AS mode,
        ctx.scope_id,json_extract(i.target,'$.spaceConnect.projectId') AS space_project_id
       FROM bot_im_routes r JOIN bot_im_bindings b ON b.id=r.id
       JOIN bots bot ON bot.id=r.bot_id
       LEFT JOIN bot_activity a ON a.kind='im' AND a.id=r.id
       LEFT JOIN bot_im_context_conversations c ON c.binding_id=r.id AND c.bot_id=r.bot_id
       LEFT JOIN bot_thread_contexts ctx ON ctx.thread_id=c.thread_id AND ctx.bot_id=c.bot_id
       LEFT JOIN bot_group_context_intents i ON i.binding_id=r.id AND i.ready=1
       WHERE b.kind='group'
       ORDER BY COALESCE(a.updated_at,b.created_at) DESC,r.id`
    ).map((row) => ({
      id: String(row.id),
      botId: String(row.bot_id),
      bindingId: String(row.binding_id),
      memberRevision: this.memberRevisions.get(String(row.id)),
      ...(row.mode === "independent" || usesBotMainThread(row.mode) ? { contextMode: row.mode, groupScopeId:String(row.scope_id) } : {}),
      ...(row.thread_id ? { threadId: String(row.thread_id) } : {}),
      ...(row.space_project_id ? { spaceProjectId: String(row.space_project_id) } : {}),
      bindingVersion: Number(row.grant_version),
      publicationMode: botChannelMode("group", row.publication_mode),
      ...(row.publication_mode == null ? { showPublicationUpgrade: true } : {}),
      title: String(row.title || "招乎群聊"),
      state: row.revoked ? "revoked" : "active",
      connected: !row.revoked && Boolean(row.online),
      activity: {
        kind: "im",
        id: String(row.id),
        version: Number(row.version ?? 0),
        updatedAt: Number(row.updated_at ?? row.created_at),
        preview: String(row.preview ?? ""),
        unread: Number(row.attention_version ?? 0) > Number(row.seen_version ?? 0)
      }
    }))
  }
  publicationMode(id: string) {
    const [row] = this.rows("SELECT publication_mode FROM bot_im_bindings WHERE id=? AND kind='group'", [id])
    return botChannelMode("group", row?.publication_mode)
  }
  setPublicationMode(botId: string, id: string, mode?: BotGroupPublicationMode): void {
    if (mode !== undefined && mode !== "manual" && mode !== "sync_conversation" && mode !== "key_updates")
      throw new BotError("INVALID_INPUT", "请选择有效的群消息设置。")
    const route = this.binding(id)
    if (!route || route.binding.botId !== botId || route.binding.kind !== "group" || route.binding.state !== "active")
      throw new BotError("CONFLICT", "群连接已变化，请重新打开本群设置。")
    this.db.run(`UPDATE bot_im_bindings SET publication_mode=? WHERE id=? AND
      ${mode === undefined ? "publication_mode IS NULL" : "publication_mode IS NOT ?"}`,
      mode === undefined ? ["key_updates", id] : [mode, id, mode])
    if (this.db.getRowsModified()) this.changed()
  }
  binding(id: string): StoredBotImBinding | null {
    const row = this.rows("SELECT * FROM bot_im_routes WHERE id=?", [id])[0]
    return row
      ? {
          id,
          realm: String(row.realm),
          principal: String(row.principal),
          binding: JSON.parse(String(row.binding_json))
        }
      : null
  }
  /** A project directory belongs to its exact active link and original project thread,
   * whether the owner created a group or connected an existing one. */
  hasMemberDirectory(id: string, version: number): boolean {
    return !!this.rows(`SELECT 1 FROM bot_im_bindings b JOIN bots bot ON b.bot_id=bot.id
      JOIN bot_im_routes r ON r.id=b.id AND r.bot_id=b.bot_id
      LEFT JOIN bot_group_context_intents i ON i.binding_id=b.id
      LEFT JOIN bot_im_context_conversations c ON c.binding_id=b.id AND c.bot_id=b.bot_id
      LEFT JOIN bot_thread_contexts ctx ON ctx.thread_id=c.thread_id
      WHERE b.id=? AND b.grant_version=? AND b.kind='group' AND b.revoked=0 AND b.online=1
        AND bot.archived=0 AND bot.deleting=0
        AND (json_extract(r.binding_json,'$.spaceProjectId') IS NULL
          OR json_extract(r.binding_json,'$.spaceProjectId')=json_extract(i.target,'$.spaceConnect.projectId'))
        AND (json_extract(i.target,'$.spaceConnect') IS NULL OR (
          i.ready=1 AND EXISTS (
            SELECT 1 FROM space_im_channels link JOIN bot_spaces s ON s.id=link.space_id
            WHERE link.space_id=json_extract(i.target,'$.spaceConnect.spaceId') AND link.channel_type='group'
              AND link.binding_id=b.id AND link.bot_id=b.bot_id AND link.sync_enabled=1 AND s.default_bot_id=b.bot_id
              AND s.main_thread_id=json_extract(i.target,'$.threadId'))))
        AND ctx.mode IS NOT 'reuse_bot_thread' AND json_extract(i.target,'$.mode') IS NOT 'reuse_bot_thread'`,
      [id, version]).length
  }

  private memberChanged(id: string): void {
    this.memberRevisions.set(id, (this.memberRevisions.get(id) ?? 0) + 1)
    this.changed()
  }

  /** Resolve a page of member refs in one query, without scanning other groups or the transcript. */
  groupMembers(id: string, version: number, refs: readonly string[], since = 0): Map<string, BotImGroupMember> {
    if (!refs.length) return new Map()
    const rows = this.rows(`SELECT * FROM bot_im_group_members WHERE binding_id=? AND grant_version=?
      AND member_ref IN (SELECT value FROM json_each(?)) AND last_seen_at>0 AND last_seen_at>=?`,
      [id, version, JSON.stringify(refs), since])
    return new Map(rows.map(row => {
      const roles = JSON.parse(String(row.roles)) as string[]
      return [String(row.member_ref), {
        memberRef: String(row.member_ref), name: String(row.name), role: row.platform_role as BotImGroupMember["role"],
        ...(row.nickname ? { nickname: String(row.nickname) } : {}),
        ...(roles.length ? { businessRoles: roles } : {})
      }]
    }))
  }

  groupMember(id: string, version: number, ref: string): BotImGroupMember | undefined {
    return this.groupMembers(id, version, [ref]).get(ref)
  }

  /** Keep labels for invited identities until the first authenticated directory
   * lookup. -1 means awaiting verification, 0 means a lookup already ruled it out.
   * Neither state can supply recipients, names or permissions to a conversation. */
  seedInvitedRoles(id: string, version: number,
    members: { memberRef: string; name: string; roles: string[] }[]): void {
    if (!members.length) return
    if (!this.hasMemberDirectory(id, version))
      throw new BotError("CONFLICT", "群连接已变化，请在群设置中核对角色。")
    this.db.run(`INSERT INTO bot_im_group_members
      (binding_id,grant_version,member_ref,name,platform_role,roles,last_seen_at)
      SELECT ?,?,json_extract(value,'$.memberRef'),json_extract(value,'$.name'),'member',
        json_extract(value,'$.roles'),-1 FROM json_each(?) WHERE 1
      ON CONFLICT(binding_id,grant_version,member_ref) DO UPDATE SET roles=excluded.roles
      WHERE roles='[]'`, [id, version, JSON.stringify(members)])
    if (this.db.getRowsModified()) this.memberChanged(id)
  }

  /** Save only verified directory results. A refresh can never change locally assigned roles.
   * Limit the expendable cache across all groups. Tagged rows survive cache eviction. */
  cacheGroupMembers(id: string, version: number, members: BotImGroupMember[]): void {
    if (!members.length) return
    const now = Date.now()
    this.db.withImmediateWriteTransaction(() => {
      const prior = this.groupMembers(id, version, members.map(member => member.memberRef))
      this.db.run(`INSERT INTO bot_im_group_members(binding_id,grant_version,member_ref,name,nickname,platform_role,last_seen_at)
        SELECT ?,?,json_extract(value,'$.memberRef'),json_extract(value,'$.name'),json_extract(value,'$.nickname'),
          json_extract(value,'$.role'),? FROM json_each(?) WHERE 1
        ON CONFLICT(binding_id,grant_version,member_ref) DO UPDATE SET name=excluded.name,nickname=excluded.nickname,
          platform_role=excluded.platform_role,last_seen_at=excluded.last_seen_at
        WHERE name!=excluded.name OR nickname IS NOT excluded.nickname OR platform_role!=excluded.platform_role
          OR last_seen_at<?`, [id, version, now, JSON.stringify(members), now - 60_000])
      if (!this.db.getRowsModified()) return
      this.trimMemberCache()
      if (members.some(member => {
        const before = prior.get(member.memberRef)
        return !before || before.name !== member.name || before.nickname !== member.nickname || before.role !== member.role
      })) this.memberChanged(id)
    })
  }

  private trimMemberCache(): void {
    this.db.run(`DELETE FROM bot_im_group_members WHERE rowid IN
      (SELECT rowid FROM bot_im_group_members WHERE roles='[]' ORDER BY last_seen_at DESC,rowid DESC LIMIT -1 OFFSET 5000)`)
  }

  /** A failed identity check hides the stale member without discarding user labels.
   * Seeing the exact member again via authenticated search reactivates the labels. */
  expireGroupMember(id: string, version: number, ref: string, since: number): void {
    this.db.run(`UPDATE bot_im_group_members SET last_seen_at=0 WHERE binding_id=? AND grant_version=?
      AND member_ref=? AND last_seen_at!=0 AND last_seen_at<?`, [id, version, ref, since])
    if (this.db.getRowsModified()) this.memberChanged(id)
  }

  groupBusinessRoles(id: string, version: number): string[] {
    return this.rows(`SELECT DISTINCT role.value AS role FROM bot_im_group_members m JOIN json_each(m.roles) role
      WHERE binding_id=? AND grant_version=? AND m.roles!='[]' AND m.last_seen_at!=0 ORDER BY role.value`,
      [id, version]).map(row => String(row.role))
  }

  groupRolePage(id: string, version: number, role: string, keyword: string, offset: number) {
    return this.rows(`SELECT m.member_ref,m.name,m.last_seen_at FROM bot_im_group_members m
      WHERE binding_id=? AND grant_version=? AND roles!='[]' AND last_seen_at!=0 AND EXISTS (SELECT 1 FROM json_each(m.roles) WHERE value=?)
        AND (instr(lower(name),lower(?))>0 OR instr(lower(nickname),lower(?))>0)
      ORDER BY member_ref LIMIT 21 OFFSET ?`, [id, version, role, keyword, keyword, offset])
      .map(row => ({ memberRef: String(row.member_ref), name: String(row.name), lastSeen: Number(row.last_seen_at) }))
  }

  setGroupMemberRoles(id: string, version: number, ref: string, roles: string[]): void {
    const member = this.groupMember(id, version, ref)
    if (!member) throw new BotError("CONFLICT", "请重新查询并选择本群成员。")
    if (JSON.stringify(member.businessRoles ?? []) === JSON.stringify(roles)) return
    this.db.run(`UPDATE bot_im_group_members SET roles=? WHERE binding_id=? AND grant_version=? AND member_ref=?`,
      [JSON.stringify(roles), id, version, ref])
    if (!roles.length) this.trimMemberCache()
    this.memberChanged(id)
  }

  botIds(realm: string, principal: string): string[] {
    return this.rows(
      "SELECT DISTINCT bot_id FROM bot_im_routes WHERE realm=? AND principal=? ORDER BY bot_id",
      [realm, principal]
    ).map((row) => String(row.bot_id))
  }
  replacement(bindingId: string): BotImReplacement | undefined {
    const row = this.rows("SELECT target_json FROM bot_im_replacements WHERE binding_id=?", [
      bindingId
    ])[0]
    return row ? JSON.parse(String(row.target_json)) : undefined
  }
  rememberReplacement(bindingId: string, target: BotImReplacement): void {
    const value = JSON.stringify({
      botId: target.botId,
      bindingId: target.bindingId,
      version: target.version
    })
    this.db.run("INSERT OR IGNORE INTO bot_im_replacements VALUES(?,?)", [bindingId, value])
    const saved = this.replacement(bindingId)!
    if (
      saved.botId !== target.botId ||
      saved.bindingId !== target.bindingId ||
      saved.version !== target.version
    )
      throw new BotError("CONFLICT", "同一绑定指令的替换目标已确定，请重新生成指令。")
  }
  hasRoute(realm: string, principal: string, conversation: string): boolean {
    return (
      this.rows(
        "SELECT id FROM bot_im_routes WHERE realm=? AND principal=? AND json_extract(binding_json,'$.state')='active' AND json_extract(binding_json,'$.conversationKey')=? LIMIT 1",
        [realm, principal, conversation]
      ).length > 0
    )
  }
  receive(realm: string, principal: string, payload: BotImEvent, dmGroup?: BotDmGroupSnapshot): StoredBotImEvent {
    const bindingId = botImScopeId(realm, principal, payload.route.bindingId),
      route = this.binding(bindingId)
    if (
      !route ||
      payload.event.principalId !== principal ||
      route.binding.botId !== payload.route.botId ||
      route.binding.kind !== payload.route.kind ||
      route.binding.version !== payload.route.version ||
      !["pending", "active"].includes(route.binding.state) ||
      (route.binding.conversationKey &&
        route.binding.conversationKey !== payload.event.conversationKey)
    )
      throw new BotError("CONFLICT", "此 IM 绑定未在本机授权，或授权已变化")
    const id = botImScopeId(realm, principal, payload.event.eventId)
    const { lease: _lease, redelivered: _redelivered, ...event } = payload.event
    const fingerprint = botImScopeId(JSON.stringify({ event, route: payload.route }))
    const old = this.rows("SELECT * FROM bot_im_ingress WHERE id=?", [id])[0]
    if (old && old.fingerprint !== fingerprint)
      throw new BotError("CONFLICT", "IM 事件标识对应不同内容")
    // The authenticated sender proves identity even while a name lookup is stale.
    // Snapshot local roles by grant and ref, without reviving an expired directory entry
    // or changing the signed payload, including on redelivery.
    this.db.run(
      `INSERT OR IGNORE INTO bot_im_ingress(id,binding_id,payload_json,fingerprint,state,lease_id,expires_at,task_id,dm_group_json,message_roles)
       VALUES(?,?,?,?,'staged',?,0,NULL,?,(SELECT roles FROM bot_im_group_members
         WHERE binding_id=? AND grant_version=? AND member_ref=? AND roles!='[]'))`,
      [id, bindingId, JSON.stringify(payload), fingerprint, payload.event.lease.id,
        dmGroup ? JSON.stringify(dmGroup) : null, bindingId, payload.route.version, payload.route.senderId]
    )
    this.db.run("UPDATE bot_im_ingress SET lease_id=? WHERE id=?", [payload.event.lease.id, id])
    return this.event(id)!
  }
  event(id: string): StoredBotImEvent | null {
    const row = this.rows("SELECT * FROM bot_im_ingress WHERE id=?", [id])[0]
    return row ? this.readEvent(row) : null
  }
  private readEvent(row: Record<string, unknown>): StoredBotImEvent {
    return {
      id: String(row.id),
      bindingId: String(row.binding_id),
      payload: JSON.parse(String(row.payload_json)),
      ...(row.message_roles ? { messageRoles: JSON.parse(String(row.message_roles)) as string[] } : {}),
      state: row.state as StoredBotImEvent["state"],
      leaseId: String(row.lease_id),
      expiresAt: Number(row.expires_at),
      taskId: row.task_id == null ? null : String(row.task_id)
    }
  }

  activeCount(realm: string, principal: string): number {
    // Until admission completes, the service owns the slot. Controls never create a task.
    return Number(this.rows(`SELECT COUNT(*) AS n FROM bot_im_ingress e
      JOIN bot_im_routes r ON r.id=e.binding_id
      WHERE e.state='active' AND e.task_id IS NOT NULL AND r.realm=? AND r.principal=?`, [realm, principal])[0].n)
  }

  active(scope?: { realm: string; principal: string }, expiresBy?: number): StoredBotImEvent[] {
    return this.rows(`SELECT e.* FROM bot_im_ingress e
      ${scope ? "JOIN bot_im_routes r ON r.id=e.binding_id" : ""}
      WHERE e.state='active' ${scope ? "AND r.realm=? AND r.principal=?" : ""}
      ${expiresBy === undefined ? "" : "AND e.expires_at<=?"}
      ORDER BY e.expires_at,e.id`, [
        ...(scope ? [scope.realm, scope.principal] : []),
        ...(expiresBy === undefined ? [] : [expiresBy])
      ]).map(row => this.readEvent(row))
  }

  outstandingForBinding(bindingId: string): StoredBotImEvent[] {
    return this.rows("SELECT * FROM bot_im_ingress WHERE binding_id=? AND state IN ('staged','received','active')", [bindingId])
      .map(row => this.readEvent(row))
  }

  /** Revalidate the original delivery after an asynchronous boundary, before installing or using a grant. */
  authorized(event: StoredBotImEvent, installed: boolean): boolean {
    const { route, event: wire } = event.payload
    return !!this.rows(`SELECT 1 FROM bot_im_ingress e JOIN bot_im_routes r ON r.id=e.binding_id
      LEFT JOIN bot_im_bindings b ON b.id=r.id
      WHERE e.id=? AND e.binding_id=? AND e.state=? AND e.lease_id=? AND r.bot_id=?
        AND (e.state IN ('staged','received') OR e.expires_at>?)
        AND json_extract(r.binding_json,'$.version')=?
        AND json_extract(r.binding_json,'$.kind')=?
        AND (json_extract(r.binding_json,'$.conversationKey')=? OR json_extract(r.binding_json,'$.state')='pending')
        AND (b.id IS NULL OR (b.revoked=0 AND b.grant_version=?))
        AND ${installed
          ? "json_extract(r.binding_json,'$.state')='active' AND b.revoked=0 AND b.online=1 AND b.grant_version=?"
          : "json_extract(r.binding_json,'$.state') IN ('active','pending')"}`, [
      event.id, event.bindingId, event.state, event.leaseId, route.botId, Date.now(),
      route.version, route.kind, wire.conversationKey, route.version,
      ...(installed ? [route.version] : [])
    ]).length
  }

  /** Delayed responses may only advance the state and lease they observed. Terminal states are final. */
  settle(
    expected: string | StoredBotImEvent, state: StoredBotImEvent["state"],
    taskId?: string, expiresAt?: number, leaseId?: string
  ): boolean {
    const snapshot = typeof expected === "string" ? undefined : expected
    this.db.run(
      `UPDATE bot_im_ingress SET state=?,task_id=COALESCE(?,task_id),expires_at=COALESCE(?,expires_at),
        needs_ack=?,lease_id=COALESCE(?,lease_id)
        WHERE id=? AND state IN ('staged','received','active') ${snapshot ? "AND state=? AND lease_id=?" : ""}`,
      [
        state, taskId ?? null, expiresAt ?? null,
        ["completed", "failed", "unknown"].includes(state) ? 1 : 0,
        leaseId ?? null, typeof expected === "string" ? expected : expected.id,
        ...(snapshot ? [snapshot.state, snapshot.leaseId] : [])
      ]
    )
    return this.db.getRowsModified() === 1
  }
  pendingAcknowledgements(realm: string, principal: string): StoredBotImEvent[] {
    return this.rows(
      "SELECT e.id FROM bot_im_ingress e JOIN bot_im_routes r ON r.id=e.binding_id WHERE e.needs_ack=1 AND r.realm=? AND r.principal=? ORDER BY e.id LIMIT 40",
      [realm, principal]
    ).map((row) => this.event(String(row.id))!)
  }
  acknowledged(id: string, leaseId?: string): void {
    this.db.run("UPDATE bot_im_ingress SET needs_ack=0 WHERE id=? AND (? IS NULL OR lease_id=?)", [id, leaseId ?? null, leaseId ?? null])
  }
  releaseQueuedRestarts(): void {
    // An approved checkpoint can still be waiting for a runtime slot. A new
    // connection must re-authorize it before the scheduler can claim it.
    this.db.run(`DELETE FROM bot_im_local_execution AS grant_row WHERE session_only=1 AND EXISTS (
      SELECT 1 FROM bot_tasks t WHERE t.id=grant_row.task_id AND t.state='queued'
        AND t.work_restart_checkpoint=t.continuation_checkpoint_id)`)
  }

  pendingWorkRestarts(realm: string, principal: string) {
    return this.rows(`SELECT t.id,r.id AS local_binding,json_extract(r.binding_json,'$.id') AS binding,
      b.grant_version,json_extract(e.payload_json,'$.event.eventId') AS event
      FROM bot_tasks t JOIN bot_im_ingress e ON e.id=json_extract(t.mock_source_json,'$.eventId')
      JOIN bot_im_routes r ON r.id=e.binding_id JOIN bot_im_bindings b ON b.id=r.id
      WHERE t.state='queued' AND t.work_id IS NOT NULL AND t.work_restart_checkpoint=t.continuation_checkpoint_id
        AND r.realm=? AND r.principal=? AND b.online=1 AND b.revoked=0
        AND b.grant_version=json_extract(t.mock_source_json,'$.grantVersion')
        AND NOT EXISTS(SELECT 1 FROM bot_im_local_execution l WHERE l.task_id=t.id)
      ORDER BY t.created_at,t.id LIMIT 40`, [realm,principal]).map(row => ({
        taskId: String(row.id), localBinding: String(row.local_binding), bindingId: String(row.binding),
        version: Number(row.grant_version), eventId: String(row.event)
      }))
  }

  authorizeWorkRestart(id: string, binding: string, version: number) {
    this.db.run(`INSERT OR IGNORE INTO bot_im_local_execution(task_id,session_only) SELECT t.id,1 FROM bot_tasks t JOIN bot_im_bindings b
      ON b.id=json_extract(t.mock_source_json,'$.bindingId') AND b.bot_id=t.bot_id
      WHERE t.id=? AND b.id=? AND b.online=1 AND b.revoked=0 AND b.grant_version=?
        AND t.state='queued' AND t.work_id IS NOT NULL AND t.work_restart_checkpoint=t.continuation_checkpoint_id
        AND json_extract(t.mock_source_json,'$.grantVersion')=b.grant_version`, [id,binding,version])
    return this.db.getRowsModified() > 0
  }

  pendingTasks(eventId: string): string[] {
    return this.pendingEventTasks(eventId).map(task => task.id)
  }

  pendingEventTasks(eventId: string) {
    return this.rows(
      `SELECT id,state,work_id FROM bot_tasks WHERE json_extract(mock_source_json,'$.transport')='im'
       AND json_extract(mock_source_json,'$.eventId')=? AND state IN ('queued','running','waiting_user')
       AND NOT EXISTS(SELECT 1 FROM bot_im_local_execution l WHERE l.task_id=bot_tasks.id) ORDER BY created_at`,
      [eventId]
    ).map(row => ({ id: String(row.id), state: String(row.state), workId: row.work_id }))
  }

  /** A resumed IM wait owns only this exact physical task. Never reactivate its old ingress lease. */
  authorizeWaitingWork(id: string, event: StoredBotImEvent): boolean {
    this.db.run(`INSERT OR IGNORE INTO bot_im_local_execution(task_id,session_only) SELECT t.id,1 FROM bot_tasks t
      JOIN bot_im_bindings b ON b.id=json_extract(t.mock_source_json,'$.bindingId') AND b.bot_id=t.bot_id
      LEFT JOIN bot_work_items w ON w.id=t.work_id AND w.bot_id=t.bot_id AND w.thread_id=t.thread_id
      WHERE t.id=? AND b.id=? AND b.online=1 AND b.revoked=0 AND b.grant_version=?
        AND json_extract(t.mock_source_json,'$.grantVersion')=b.grant_version
        AND json_extract(t.mock_source_json,'$.eventId')=? AND t.injected_into IS NULL
        AND ((t.work_id IS NULL AND t.id=? AND t.state='waiting_user' AND json_extract(t.origin_json,'$.kind')='mock')
          OR (t.state IN ('queued','waiting_user') AND w.detached=0 AND w.deleting=0
              AND w.dispatch_stopped=0 AND w.state='active' AND w.board_epoch=t.claimed_board_epoch))`,
      [id, event.bindingId, event.payload.route.version, event.id, event.taskId])
    return this.db.getRowsModified() > 0
  }

  pendingWaitingWork(id: string): boolean {
    return !!this.rows("SELECT 1 FROM bot_tasks WHERE id=? AND state IN ('queued','running','waiting_user')", [id]).length
  }

  releaseWaitingWork(id: string): void {
    this.db.run("DELETE FROM bot_im_local_execution WHERE task_id=? AND session_only=1", [id])
  }
  settledTaskOutcome(eventId: string): "completed" | "failed" | "unknown" {
    const row = this.rows(
      "SELECT state FROM bot_tasks WHERE json_extract(mock_source_json,'$.transport')='im' AND json_extract(mock_source_json,'$.eventId')=? AND state IN ('failed','cancelled','interrupted','outcome_unknown') AND NOT EXISTS(SELECT 1 FROM bot_im_local_execution l WHERE l.task_id=bot_tasks.id) ORDER BY (state='outcome_unknown') DESC LIMIT 1",
      [eventId]
    )[0]
    return row?.state === "outcome_unknown" ? "unknown" : row ? "failed" : "completed"
  }
  hasLiveBindings(botId: string): boolean {
    return (
      this.rows(
        "SELECT 1 FROM bot_im_routes WHERE bot_id=? AND (json_extract(binding_json,'$.state')='active' OR (json_extract(binding_json,'$.state')='pending' AND julianday(json_extract(binding_json,'$.expiresAt'))>julianday(?))) LIMIT 1",
        [botId, new Date().toISOString()]
      ).length > 0
    )
  }
  removeBot(botId: string): void {
    this.db.run(
      "DELETE FROM bot_im_replacements WHERE binding_id IN (SELECT id FROM bot_im_routes WHERE bot_id=?)",
      [botId]
    )
    this.db.run(
      "DELETE FROM bot_im_continuations WHERE owner_bot_id=? OR task_id IN (SELECT id FROM bot_tasks WHERE bot_id=?)",
      [botId, botId]
    )
    this.db.run("DELETE FROM bot_im_dm_intents WHERE binding_id IN (SELECT id FROM bot_im_routes WHERE bot_id=?)", [botId])
    this.db.run("DELETE FROM bot_im_dm_groups WHERE binding_id IN (SELECT id FROM bot_im_routes WHERE bot_id=?)", [botId])
    this.db.run("DELETE FROM bot_im_personal_links WHERE bot_id=?", [botId])
    this.db.run("DELETE FROM bot_im_personal_owners WHERE bot_id=?", [botId])
    this.db.run(
      "DELETE FROM bot_im_local_execution WHERE task_id IN (SELECT id FROM bot_tasks WHERE bot_id=?)",
      [botId]
    )
    this.db.run(
      "DELETE FROM bot_im_ingress WHERE binding_id IN (SELECT id FROM bot_im_routes WHERE bot_id=?)",
      [botId]
    )
    this.db.run(
      "DELETE FROM bot_im_removed_bindings WHERE binding_id IN (SELECT id FROM bot_im_routes WHERE bot_id=?)",
      [botId]
    )
    for (const row of this.rows("SELECT id FROM bot_im_routes WHERE bot_id=?", [botId]))
      this.memberRevisions.delete(String(row.id))
    this.db.run("DELETE FROM bot_im_group_members WHERE binding_id IN (SELECT id FROM bot_im_routes WHERE bot_id=?)", [botId])
    this.db.run("DELETE FROM bot_im_routes WHERE bot_id=?", [botId])
  }
}
