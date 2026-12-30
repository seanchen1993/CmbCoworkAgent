import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { botTaskAudience } from "../../shared/bots/contracts"
import { workTitleCandidates } from "./work-recall"

const databases: NativeSqliteAdapter[] = []
afterEach(() => databases.splice(0).forEach((database) => database.close()))

function fixture() {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  databases.push(db)
  let time = 1000
  const store = new BotStore(db, () => ++time)
  const profile = { instructions: "", color: "#123456", modelRef: null }
  const owner = store.create({ ...profile, name: "Owner" })
  const other = store.create({ ...profile, name: "Other" })
  const works = Array.from({ length: 45 }, (_, index) => {
    const created = store.createWork({
      botId: owner.id,
      operationId: `work-${index}`,
      title: `Work ${index}`,
      goal: "Verify current work"
    })
    store.transition(created.task.id, "running")
    store.settle(created.task.id, "completed", null, "Initial result")
    return created
  })
  const peers = (["queued", "running", "waiting_user"] as const).map((state, index) => {
    const peer = store.create({ ...profile, name: `Peer ${index}` })
    const source = store.enqueue({
      botId: owner.id,
      workId: works[index].work.id,
      requestId: `follow-up-${index}`,
      message: "Get this work's peer result"
    })
    store.transition(source.id, "running")
    const child = store.delegate(source.id, peer.id, "Verify", `peer-${index}`)
    if (state !== "queued") store.transition(child.id, "running")
    if (state === "waiting_user") store.transition(child.id, "waiting_user")
    store.settle(source.id, "completed", null, "Waiting for peer")
    return child
  })
  return { db, store, owner, other, works, peers }
}

function addPrivateHistory(f: ReturnType<typeof fixture>, count: number) {
  f.db.run(`WITH RECURSIVE history(n) AS (
      SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n<?
    )
    INSERT INTO bot_tasks(id,bot_id,thread_id,request_id,message,state,origin_json,created_at,updated_at)
    SELECT 'unrelated-'||n,?,?,'unrelated-private-'||n,'Unrelated private task','completed',
      '{"kind":"user"}',n,n FROM history`, [count, f.other.id, f.other.threadId])
}

describe("work activity projection query boundaries", () => {
  it("keeps repeated checks off the front page without changing the board's latest check", () => {
    const { db, store, owner, works } = fixture()
    const { id, boardEpoch } = store.getBoardWork(works[0].work.id)
    const check = (checkedAt: number, status: "waiting_external" | "unchanged" | "progressed",
      summary: string, waitingOn?: string) => {
      expect(store.transitionBoardStatusWithCas(id, boardEpoch, "in_progress", "in_progress", {
        actor: "bot", lastCheck: { status, checkedAt, summary, waitingOn }
      })).toBe(true)
    }
    const page = (s: BotStore) => s.workActivityPage(owner.id, "desktop").items.map(item => item.id)
    const before = page(store)
    const activity = store.getWork(owner.id, id).activity
    check(10_000, "unchanged", "暂无变化")
    expect(page(store)).toEqual(before)
    check(11_000, "waiting_external", "等待审批", "财务审批")
    expect(page(store)[0]).toBe(id)
    db.run("UPDATE bot_activity SET updated_at=12000 WHERE kind='work' AND id=?", [works[1].work.id])
    for (let i = 0; i < 6; i++) check(13_000 + i, "waiting_external", "仍在等待审批", "财务审批")
    expect(store.getBoardWork(id).lastCheck).toMatchObject({ checkedAt: 13_005, summary: "仍在等待审批" })
    expect(store.getBoardWork(id)).not.toHaveProperty("recentProgress")
    const modelRow = store.listWorks(owner.id, undefined, "Work 0", "desktop", "model").items.find(row => row.id === id)
    expect(modelRow).toBeDefined()
    expect(modelRow).not.toHaveProperty("recentProgress")
    expect(store.getWork(owner.id, id).activity).toEqual(activity)
    expect(page(store).slice(0, 2)).toEqual([works[1].work.id, id])
    check(14_000, "unchanged", "没有新结果")
    const reopened = new BotStore(db)
    expect(reopened.getBoardWork(id).lastCheck?.checkedAt).toBe(14_000)
    expect(reopened.getWork(owner.id, id).recentProgress).toMatchObject({ checkedAt: 11_000, summary: "等待审批" })
    expect(page(reopened).slice(0, 2)).toEqual([works[1].work.id, id])
    check(15_000, "progressed", "审批已通过")
    check(16_000, "progressed", "审批已通过")
    expect(page(store)[0]).toBe(id)
    expect(store.workSummaries(owner.id, [id])[0].recentProgress?.checkedAt).toBe(15_000)
    expect(store.getBoardWork(id).lastCheck?.checkedAt).toBe(16_000)
    check(17_000, "waiting_external", "等待复核", "财务复核")
    check(18_000, "waiting_external", "等待复核", "合规复核")
    expect(store.getWork(owner.id, id).recentProgress).toEqual({
      status: "waiting_external", summary: "等待复核", checkedAt: 18_000
    })
  })

  it("keeps the current group on work summaries even when the task has no IM source", () => {
    const { db, store, owner, works } = fixture()
    const { work } = works[0]
    const context = {
      threadId: work.threadId, projectId: null, revision: 1,
      mode: "connect_current", groupScopeId: "pay", nativeConversationId: "original-group"
    }
    db.run("UPDATE bot_work_items SET audience_key=?, thread_context_json=? WHERE id=?", [
      "im:pay", JSON.stringify(context), work.id
    ])
    db.run("UPDATE bot_activity SET attention_version=seen_version+1 WHERE kind='work' AND id=?", [work.id])

    const page = store.listWorks(owner.id, undefined, "", "im:pay")
    for (const rows of [
      page.items, page.priority,
      store.workSummaries(owner.id, [work.id]),
      store.workActivityPage(owner.id, "im:pay").items
    ]) {
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id: work.id, threadContext: { groupScopeId: "pay" } })
      expect(rows[0].source).toBeUndefined()
    }
    expect(store.workActivityPage(owner.id, "im:other").items).toEqual([])
  })

  it("keeps group ownership on both live and completed task previews without an IM grant", () => {
    const { db, store, owner, works } = fixture()
    const { work, task } = works[0]
    const reply = store.enqueue({ botId: owner.id, requestId: "chat", message: "Follow up" })
    for (const row of [task, reply]) {
      db.run("UPDATE bot_tasks SET thread_context_json=? WHERE id=?", [
        JSON.stringify({
          threadId: row.threadId, projectId: null, revision: 1, mode: "connect_current",
          groupScopeId: "pay", nativeConversationId: "original-group"
        }), row.id
      ])
    }
    const previews = new Map(store.recentTasks(true).map(item => [item.id, item]))
    expect(previews.get(task.id)?.threadId).toBe(work.threadId)
    expect(previews.get(reply.id)?.threadId).toBe(owner.threadId)
    for (const row of [task, reply]) {
      const preview = previews.get(row.id)!
      expect(preview.mockSource).toBeUndefined()
      expect(botTaskAudience(preview)).toBe("im:pay")
    }
    expect(botTaskAudience(previews.get(works[1].task.id)!)).toBe("desktop")
  })

  it("pages by activity and ordinal across the directory boundary and keeps cursors scoped", () => {
    const { db, store, owner, other, works } = fixture()
    const ids = works.map(({ work }) => work.id)
    db.run("UPDATE bot_activity SET updated_at=2000 WHERE kind='work'")
    db.run("UPDATE bot_activity SET updated_at=5000 WHERE kind='work' AND id=?", [ids[0]])
    db.run("UPDATE bot_work_items SET audience_key='im:other' WHERE id=?", [ids[1]])
    db.run("UPDATE bot_work_items SET detached=1 WHERE id=?", [ids[2]])
    db.run("UPDATE bot_work_items SET closed_at=4000 WHERE id=?", [ids[3]])
    db.run("UPDATE bot_work_items SET last_check_json=? WHERE id=?", [JSON.stringify({ checkedAt: 3000 }), ids[4]])
    const page = (cursor?: string) => store.workActivityPage(owner.id, "desktop", cursor)
    const first = page()
    const second = page(first.nextCursor!)
    const third = page(second.nextCursor!)
    expect(first.items).toHaveLength(15)
    expect([...first.items, ...second.items, ...third.items].map(row => row.id))
      .toEqual([ids[0], ids[3], ids[4], ...ids.slice(5).reverse()])
    expect(third.nextCursor).toBeNull()
    expect(() => store.workActivityPage(other.id, "desktop", first.nextCursor!)).toThrow("游标无效")
    expect(() => store.workActivityPage(owner.id, "im:other", first.nextCursor!)).toThrow("游标无效")
    expect(() => page("broken")).toThrow("游标无效")
  })

  it("suggests the three most recently dispatched private works, including stopped runs but excluding drafts and other scopes", () => {
    const { db, store, owner, other, works } = fixture()
    const create = (operationId: string, botId = owner.id) =>
      store.createWork({ botId, operationId, title: "同名任务", goal: "继续处理" })
    const recent = create("ran-then-stopped")
    store.transition(recent.task.id, "running")
    store.transition(recent.task.id, "cancelled")
    const oldest = works[8].work
    const again = store.enqueue({ botId: owner.id, workId: oldest.id, requestId: "ran-again", message: "继续" })
    store.transition(again.id, "running")
    store.settle(again.id, "completed", null, "完成")
    const newest = create("active")
    store.transition(newest.task.id, "running")
    const neverRan = create("never-started")
    store.transition(create("withdrawn").task.id, "cancelled")
    const outside = create("another-bot", other.id)
    store.transition(outside.task.id, "running")
    db.run("UPDATE bot_work_items SET updated_at=9999999 WHERE id=?", [neverRan.work.id])
    expect(store.recentWorksForGroupImport(owner)).toEqual([newest.work.id, oldest.id, recent.work.id])
    expect(store.recentWorksForGroupImport(other)).toEqual([outside.work.id])
    expect(store.recentWorksForGroupImport({ ...owner, threadContext: {
      threadId: owner.threadId, revision: 1, mode: "reuse_bot_thread"
    } })).toEqual([])
    db.run("UPDATE bot_work_items SET audience_key='im:other-group' WHERE id=?", [newest.work.id])
    db.run("UPDATE bot_work_items SET thread_context_json=? WHERE id=?", [JSON.stringify({ groupScopeId: "legacy-group" }), oldest.id])
    db.run("UPDATE bot_work_items SET detached=1 WHERE id=?", [recent.work.id])
    const eligible = store.recentWorksForGroupImport(owner)
    expect(eligible).toHaveLength(3)
    expect(eligible).not.toContain(newest.work.id)
    expect(eligible).not.toContain(oldest.id)
    expect(eligible).not.toContain(recent.work.id)
    db.run("INSERT INTO bot_work_commands(command_id,fingerprint,receipt) VALUES (?,?,?)",
      ["work-delete:" + eligible[0], "pending", JSON.stringify({ phase: "stopping" })])
    expect(store.recentWorksForGroupImport(owner)).not.toContain(eligible[0])
    db.run("UPDATE bot_work_items SET last_run_at=-9999999999 WHERE bot_id=?", [owner.id])
    expect(store.recentWorksForGroupImport(owner)).toEqual([])
  })

  it("backfills recent executions on upgrade without selecting a previously queued task", () => {
    const { db, store, owner } = fixture()
    const queued = store.createWork({ botId: owner.id, operationId: "pending", title: "新任务", goal: "待处理" })
    const expected = store.recentWorksForGroupImport(owner)
    // Simulate an existing desktop database created before last_run_at was introduced.
    db.run("DROP INDEX bot_work_private_runs")
    db.run("ALTER TABLE bot_work_items DROP COLUMN last_run_at")
    const upgraded = new BotStore(db, () => 100_000)
    const ids = upgraded.recentWorksForGroupImport(owner)
    expect(ids).toEqual(expected)
    expect(ids).not.toContain(queued.work.id)
  })

  it("seeks the existing family index for list, detail and summaries despite unrelated private history", () => {
    const f = fixture()
    addPrivateHistory(f, 2000)
    const queries: Array<Parameters<NativeSqliteAdapter["prepare"]>> = []
    const prepare = f.db.prepare.bind(f.db)
    const capture = vi.spyOn(f.db, "prepare").mockImplementation((sql, bindings) => {
      if (sql.includes("AS pending_peers")) queries.push([sql, bindings])
      return prepare(sql, bindings)
    })
    try {
      const first = f.store.listWorks(f.owner.id)
      expect(first.items).toHaveLength(40)
      expect(first.items.every(item => item.lastExecution?.state === "completed")).toBe(true)
      expect(first.nextCursor).not.toBeNull()
      expect(f.store.listWorks(f.owner.id, first.nextCursor!).items).toHaveLength(5)
      expect(f.store.getWork(f.owner.id, f.works[0].work.id).pendingPeers).toBe(1)
      const summaries = f.store.workSummaries(
        f.owner.id,
        f.works.slice(0, 3).map((entry) => entry.work.id)
      )
      const byId = new Map(summaries.map((item) => [item.id, item]))
      expect(f.works.slice(0, 3).map((entry) => byId.get(entry.work.id))).toMatchObject([
        { id: f.works[0].work.id, executionState: "queued", pendingPeers: 1 },
        { id: f.works[1].work.id, executionState: "running", pendingPeers: 1 },
        { id: f.works[2].work.id, executionState: "waiting_user", pendingPeers: 1 }
      ])
    } finally {
      capture.mockRestore()
    }
    expect(queries).toHaveLength(6)
    for (const [sql, bindings] of queries) {
      const plan = f.db
        .exec(`EXPLAIN QUERY PLAN ${sql}`, bindings)[0]
        .values.map((row) => String(row[3]))
      // Both correlated branches must seek one family/state, not scan work_id=NULL history.
      for (const alias of ["t", "p"]) {
        expect(
          plan.some(
            (detail) =>
              detail.startsWith(`SEARCH ${alias} USING INDEX bot_tasks_work_family`) &&
              detail.includes("<expr>=? AND state=?")
          )
        ).toBe(true)
      }
      expect(
        plan.some((detail) => detail.startsWith("SEARCH p USING INDEX bot_tasks_work_history"))
      ).toBe(false)
      // Workflow ownership also seeks exact source IDs; it must not scan unrelated task history.
      expect(plan.some(detail => detail.startsWith("SCAN wf_owner"))).toBe(false)
      expect(plan.some(detail => detail.includes("bot_workflow_refs_live"))).toBe(true)
      expect(plan.some(detail => detail.startsWith("SEARCH t USING INDEX bot_tasks_work_order") && detail.includes("work_id=?"))).toBe(true)
      expect(plan.some(detail => detail.startsWith("SCAN t"))).toBe(false)
      expect(plan.some(detail => detail.startsWith("SCAN x"))).toBe(false)
      expect(plan.some(detail => detail.startsWith("SEARCH t USING INDEX bot_tasks_injected"))).toBe(false)
      // Compare every projected field against the prior SQL, not only peer counts.
      const priorProjection = `(SELECT version FROM bot_activity a WHERE a.kind='work' AND a.id=w.id) AS activity_version,
      (SELECT attention_version FROM bot_activity a WHERE a.kind='work' AND a.id=w.id) AS attention_version,
      (SELECT seen_version FROM bot_activity a WHERE a.kind='work' AND a.id=w.id) AS seen_version,
      (SELECT updated_at FROM bot_activity a WHERE a.kind='work' AND a.id=w.id) AS activity_at,
      (SELECT preview FROM bot_activity a WHERE a.kind='work' AND a.id=w.id) AS activity_preview,
      (SELECT t.state FROM bot_tasks t WHERE t.work_id=w.id OR
        (json_extract(t.origin_json,'$.rootWorkId')=+w.id AND t.state IN ('queued','running','waiting_user'))
      ORDER BY CASE t.state WHEN 'waiting_user' THEN 0 WHEN 'running' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END,
      t.created_at DESC,t.rowid DESC LIMIT 1) AS execution_state,
      (SELECT json_object('taskId',t.id,'state',t.state,'updatedAt',t.updated_at,'error',substr(t.error,1,1000))
        FROM bot_tasks t INDEXED BY bot_tasks_work_history WHERE t.work_id=w.id AND t.injected_into IS NULL
        ORDER BY t.created_at DESC,t.rowid DESC LIMIT 1) AS last_execution,
      (SELECT COUNT(*) FROM bot_tasks p WHERE json_extract(p.origin_json,'$.rootWorkId')=+w.id
        AND p.work_id IS NULL AND p.state IN ('queued','running','waiting_user')) AS pending_peers,
      (EXISTS(SELECT 1 FROM bot_commands c LEFT JOIN bot_tasks p ON p.id=c.source_task_id
        WHERE (c.state='accepted' OR (c.pending_notification IS NOT NULL AND c.suppressed=0)) AND (c.thread_id=w.thread_id OR json_extract(p.origin_json,'$.rootWorkId')=w.id))
       OR EXISTS(SELECT 1 FROM bot_workflow_refs r WHERE r.retired_at IS NULL AND r.source_task_id IN (
         SELECT wf_owner.id FROM bot_tasks wf_owner WHERE wf_owner.work_id=w.id OR json_extract(wf_owner.origin_json,'$.rootWorkId')=+w.id
       ))) AS background_busy`
      // Detail reads include the timeline receipt. Replace the matching projection in each query.
      const priorSql = sql
        .replace((f.store as any).workActivityProjection("detail"), priorProjection)
        .replace((f.store as any).workActivityProjection("display"), priorProjection)
      expect(priorSql).not.toBe(sql)
      const before = f.db.exec(priorSql, bindings)[0]
      const after = f.db.exec(sql, bindings)[0]
      const indices = before.columns.map(column => after.columns.indexOf(column))
      expect(indices).not.toContain(-1)
      expect(after.values.map(row => indices.map(index => row[index]))).toEqual(before.values)
    }
    expect(
      f.db.exec("SELECT typeof(+id),+id,id FROM bot_work_items WHERE id=?", [f.works[0].work.id])[0]
        .values[0]
    ).toEqual(["text", f.works[0].work.id, f.works[0].work.id])
  })

  it("keeps direct and peer command work in priority without admitting unrelated private commands", () => {
    const f = fixture()
    const direct = f.store.enqueue({ botId: f.owner.id, workId: f.works[4].work.id, requestId: "direct", message: "Run" })
    const unrelated = f.store.enqueue({ botId: f.other.id, requestId: "private", message: "Run privately" })
    for (const task of [direct, unrelated, f.peers[1]]) {
      if (task.state === "queued") f.store.transition(task.id, "running")
      f.store.acceptCommand(task.id, { id: `command-${task.id}`, threadId: task.threadId,
        command: "fixture", cwd: "/fixture", startedAt: 1 })
      f.store.settle(task.id, "completed", null, "Command running")
    }
    // Retire the other two peers so only background commands make these works active.
    for (const task of [f.peers[0], f.peers[2]]) {
      if (task.state === "queued") f.store.transition(task.id, "running")
      f.store.settle(task.id, "completed", null, "Done")
    }
    for (const work of f.works) f.db.run("UPDATE bot_activity SET seen_version=attention_version WHERE kind='work' AND id=?", [work.work.id])
    const page = f.store.listWorks(f.owner.id, undefined, "", "desktop")
    expect(new Set(page.priority.map(work => work.id))).toEqual(new Set([f.works[1].work.id, f.works[4].work.id]))
    expect(page.priority.every(work => work.backgroundBusy)).toBe(true)
    expect(f.store.listWorks(f.owner.id, undefined, "", "another-audience").priority).toEqual([])
    expect(f.store.listWorks(f.other.id).priority).toEqual([])
    // A completed command with an undelivered notification must still attract attention.
    f.db.run("UPDATE bot_commands SET state='completed',pending_notification='pending' WHERE id=?", [`command-${f.peers[1].id}`])
    expect(f.store.listWorks(f.owner.id).priority.map(work => work.id)).toContain(f.works[1].work.id)
    f.db.run("UPDATE bot_commands SET suppressed=1 WHERE id=?", [`command-${f.peers[1].id}`])
    expect(f.store.listWorks(f.owner.id).priority.map(work => work.id)).not.toContain(f.works[1].work.id)
  })

  it("preserves family state, owner and audience isolation as peers finish", () => {
    const f = fixture()
    const ids = f.works.slice(0, 3).map((entry) => entry.work.id)
    const all = f.store.listWorks(f.owner.id)
    expect(all.priority.filter((item) => ids.includes(item.id))).toHaveLength(3)
    const desktop = f.store.listWorks(f.owner.id, undefined, "", "desktop")
    expect(desktop.items).toEqual(all.items)
    expect(desktop.priority).toEqual(all.priority)
    expect(f.store.listWorks(f.owner.id, undefined, "", "another-audience").items).toEqual([])
    expect(f.store.listWorks(f.other.id).items).toEqual([])
    expect(() => f.store.getWork(f.other.id, ids[0])).toThrow("工作不属于")
    expect(() => f.store.workSummaries(f.other.id, ids)).toThrow("工作摘要不属于")
    expect(
      f.store.listWorks(f.owner.id, undefined, "Work 44").items.map((item) => item.id)
    ).toEqual([f.works[44].work.id])
    for (const peer of f.peers) {
      if (peer.state === "queued") f.store.transition(peer.id, "running")
      f.store.settle(peer.id, "completed", null, "Verified result")
    }
    expect(f.store.workSummaries(f.owner.id, ids).map((item) => item.pendingPeers)).toEqual([
      0, 0, 0
    ])
    expect(f.store.getWork(f.owner.id, f.works[44].work.id)).toMatchObject({
      state: "active",
      executionState: "completed",
      pendingPeers: 0
    })
  })

  it("paginates smaller prompt snapshots without omissions or extra database requests", () => {
    const f = fixture()
    const ids: string[] = []
    let cursor: string | undefined
    do {
      const page = f.store.listWorks(f.owner.id, cursor, "", "desktop", 8)
      expect(page.items.length).toBeLessThanOrEqual(8)
      ids.push(...page.items.map(item => item.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(ids).toHaveLength(45)
    expect(new Set(ids).size).toBe(45)
  })

  it("retains the newest primary outcome for same-millisecond turns without reading result bodies", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    databases.push(db)
    const store = new BotStore(db, () => 1000)
    const bot = store.create({ name: "Owner", instructions: "", color: "#123456", modelRef: null })
    const first = store.createWork({ botId: bot.id, operationId: "first", title: "Work", goal: "Start" })
    store.transition(first.task.id, "running")
    store.settle(first.task.id, "completed", null, "Old successful output")
    const next = store.enqueue({ botId: bot.id, workId: first.work.id, requestId: "next", message: "Continue" })
    store.transition(next.id, "running")
    store.settle(next.id, "failed", "Error ".repeat(400), "Large output ".repeat(10000))
    const current = store.getWork(bot.id, first.work.id)
    expect(current.lastExecution).toMatchObject({ taskId: next.id, state: "failed", updatedAt: 1000 })
    expect(current.lastExecution?.error).toHaveLength(1000)
    expect(JSON.stringify(current.lastExecution)).not.toContain("Large output")
  })
})


it("recalls old titles by scoped index, bounds duplicate names, and keeps directory cursors stable", () => {
  const { db, store, owner, other, works } = fixture()
  db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO bot_work_items (id,bot_id,thread_id,parent_thread_id,title,goal,audience_key,state,created_at,updated_at)
    SELECT 'bulk-'||i,?, 'bulk-thread-'||i,?, '归档任务 '||i, '', 'desktop','completed',i+2000,i+2000 FROM n`, [owner.id, owner.threadId])
  const setup = (n: number, title: string, audience = "desktop", botId = owner.id) =>
    db.run("UPDATE bot_work_items SET title=?,audience_key=?,bot_id=? WHERE id=?", [title, audience, botId, "bulk-" + n])
  setup(1, "支付对账")
  setup(2, "支付对账", "im:group-a")
  setup(3, "支付对账", "im:group-b")
  setup(4, "支付对账", "desktop", other.id)
  setup(5, "支付对账")
  setup(6, "支付对账")
  setup(7, "支付对账")
  db.run("UPDATE bot_work_items SET detached=1 WHERE id='bulk-5'")
  db.run("UPDATE bot_work_items SET omit_result_title=1 WHERE id='bulk-6'")
  db.run("INSERT INTO bot_work_commands(command_id,fingerprint,receipt) VALUES('work-delete:bulk-7','f','{\"phase\":\"prepared\"}')")
  for (let i = 10; i < 110; i++) setup(i, "结算网关回归")
  const run = (input: string, audience = "desktop") => store.namedWorksForModel(owner.id, audience, workTitleCandidates(input))
  const queries: Array<Parameters<NativeSqliteAdapter["prepare"]>> = []
  const prepare = db.prepare.bind(db)
  const observe = vi.spyOn(db, "prepare").mockImplementation((sql, args) => {
    queries.push([sql, args])
    return prepare(sql, args)
  })
  const samples: number[] = []
  try {
    expect(run("接着做支付对账，检查昨天的差异")).toMatchObject({
      items: [{ workId: "bulk-1", title: "支付对账", businessState: "completed" }], hasMore: false
    })
    expect(run("继续「支付对账」","im:group-a").items.map(item => item.workId)).toEqual(["bulk-2"])
    expect(run("继续《支付对账》","im:group-b").items.map(item => item.workId)).toEqual(["bulk-3"])
    expect(run("给我写一封欢迎邮件").items).toEqual([])
    const duplicates = run("继续结算网关回归")
    expect(duplicates.items).toHaveLength(4)
    expect(duplicates.hasMore).toBe(true)
    expect(run("继续 Work 36").items.map(item => item.workId)).toEqual([works[36].work.id])
    expect(workTitleCandidates("非常长的需求说明".repeat(300) + "继续「支付对账」")).toContain("支付对账")
    expect(workTitleCandidates("测试工作 ".repeat(500)).length).toBeLessThanOrEqual(192)

    const first = store.listWorks(owner.id, undefined, "", "desktop")
    db.run("UPDATE bot_work_items SET updated_at=999999 WHERE id='bulk-1'")
    expect(store.recentWorksForModel(owner.id, "desktop").items[0].id).toBe("bulk-1")
    expect(store.listWorks(owner.id, first.nextCursor!, "", "desktop").items.some(w => first.items.some(v => v.id === w.id))).toBe(false)
    expect(store.listWorks(owner.id, undefined, "回归 网关", "desktop", "model").items).toHaveLength(40)
    const exact = queries.find(([sql]) => sql.includes("FROM json_each(?) term"))!
    const recent = queries.find(([sql]) => sql.includes("ORDER BY w.updated_at DESC,w.ordinal DESC LIMIT"))!
    for (const [query, index] of [[exact, "bot_work_named"], [recent, "bot_work_recent"]] as const) {
      const details = db.exec("EXPLAIN QUERY PLAN " + query[0], query[1])[0].values.map(row => String(row[3]))
      expect(details.filter(detail => detail.includes(index)), index + " | " + details.filter(detail => /^(?:SEARCH|SCAN) [wx] /u.test(detail)).join(", ")).not.toHaveLength(0)
      if (index === "bot_work_named") {
        expect(details.some(detail => /^SCAN (x|w)( |$)/u.test(detail))).toBe(false)
        expect(details.some(detail => detail.includes("title=?"))).toBe(true)
      }
    }
  } finally { observe.mockRestore() }
  for (let i = 0; i < 120; i++) {
    const started = performance.now()
    run(i % 2 ? "继续处理支付对账，把昨天的差异分开列" : "继续「结算网关回归」，整理回归结果")
    samples.push(performance.now() - started)
  }
  samples.sort((a, b) => a-b)
  console.info("Scoped title recall | 10,000 historical tasks + 45 existing | 120 warm samples | p50 "+
    samples[60].toFixed(2)+" ms | p95 "+samples[114].toFixed(2)+" ms")
})
