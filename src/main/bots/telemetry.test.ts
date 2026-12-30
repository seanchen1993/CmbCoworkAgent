import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { once } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { botTraceForTask } from "./trace-attribution"
import { BotStore } from "./store"
import { BotTelemetryReporter } from "./telemetry-reporter"
import { BOT_EVENTS } from "../../shared/bots/telemetry"
import type { BotImBinding } from "../../shared/bots/im-channel"
import type { CoworkEvent } from "../services/event-reporter"

vi.mock("../storage", () => ({ getUserInfo: () => null }))
const closes: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close()
})

function fixture(path = ":memory:") {
  const db = new NativeSqliteAdapter(new DatabaseSync(path))
  let closed = false
  const close = () => {
    if (!closed) {
      closed = true
      db.close()
    }
  }
  closes.push(close)
  const clock = { time: 1_800_000_000_000, owner: "account-one" }
  const store = new BotStore(
    db,
    () => ++clock.time,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => ({ userName: "Test", userIp: "127.0.0.1", sapId: clock.owner, upperOrgLv1: "Test org" })
  )
  const bot = store.create({
    name: "Secret Bot name",
    instructions: "Secret instructions",
    color: "#123456",
    modelRef: null
  })
  const enqueue = (requestId: string) =>
    store.enqueue({
      botId: bot.id,
      requestId,
      message: "Secret message /private/file.docx sk-secret"
    })
  const events = () => store.telemetry.due(Number.MAX_SAFE_INTEGER).map((row) => row.event)
  return { db, store, bot, clock, close, enqueue, events }
}

describe("Bot operational facts", () => {
  it("preserves the first binding across main thread creation, unlink, rebind and restart", () => {
    const { store, db, bot, clock, events } = fixture()
    const peer = store.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null })
    const project = "first"
    const initial = store.setProjectConfig(project, bot.id)!
    const botFirstBoundAt = new Date(initial.createdAt).toISOString()
    clock.time += 60_000
    store.ensureProjectMainThread(project, () => {})
    store.setProjectConfig("second", peer.id)
    const query = vi.spyOn(db, "prepare")
    const batch = store.telemetry.projectBindings([project, "second", "never"])
    expect(query).toHaveBeenCalledTimes(1)
    query.mockRestore()
    expect(batch.get(project)).toEqual({ botManaged: true, botId: bot.id, botFirstBoundAt })
    expect(batch.get("second")?.botId).toBe(peer.id)
    expect(batch.get("never")).toEqual({ botManaged: false, botId: null, botFirstBoundAt: null })
    store.setProjectConfig(project, peer.id)
    expect(store.telemetry.projectBindings([project]).get(project)).toEqual({
      botManaged: true, botId: peer.id, botFirstBoundAt
    })
    store.setProjectConfig(project, null)
    expect(store.getProjectConfig(project)).toBeNull()
    expect(store.telemetry.projectBindings([project]).get(project)).toEqual({
      botManaged: false, botId: null, botFirstBoundAt
    })
    const changes = events().filter(e => e.eventName === BOT_EVENTS.bindingChanged)
    expect(changes).toHaveLength(4)
    expect(changes[0]).toMatchObject({
      eventTime: botFirstBoundAt,
      eventCategory: "bot",
      sapId: "account-one"
    })
    expect(changes[0].properties).toEqual({
      botMetricsVersion: 1, botEntityType: "harness_project", botEntityId: project,
      botBindingAction: "bind", previousBotId: null, botId: bot.id
    })
    expect(changes[2].properties).toMatchObject({
      botBindingAction: "rebind", previousBotId: bot.id, botId: peer.id
    })
    expect(changes[3].properties).toMatchObject({
      botBindingAction: "unbind", previousBotId: peer.id, botId: null
    })
    const reopened = new BotStore(db, () => ++clock.time)
    expect(events().filter(e => e.eventName === BOT_EVENTS.bindingChanged)).toEqual(changes)
    reopened.setProjectConfig(project, bot.id)
    expect(reopened.telemetry.projectBindings([project]).get(project)).toEqual(batch.get(project))
    const rebound = events().filter(e => e.eventName === BOT_EVENTS.bindingChanged)
    expect(rebound).toHaveLength(5)
    expect(rebound[4].properties).toEqual(changes[0].properties)
    expect(new Set(rebound.map(event => event.eventId)).size).toBe(5)
  })

  it("records only committed binding transitions, including repeated changes within one millisecond", () => {
    const { db, store, bot, events } = fixture()
    const bindings = () => events().filter(e => e.eventName === BOT_EVENTS.bindingChanged)
    db.run("BEGIN")
    store.setProjectConfig("rolled-back", bot.id)
    db.run("ROLLBACK")
    expect(bindings()).toHaveLength(0)
    const fixed = new BotStore(db, () => 1_800_000_010_000)
    for (const botId of [null, bot.id, bot.id, null, null, bot.id]) {
      fixed.setProjectConfig("same-ms", botId)
    }
    const changes = bindings()
    expect(changes).toHaveLength(3)
    expect(new Set(changes.map(e => e.eventId)).size).toBe(3)
    expect(new Set(changes.map(e => e.eventTime)).size).toBe(1)
    expect(changes.filter(e => e.properties?.botBindingAction === "bind")).toHaveLength(2)
    expect(changes.filter(e => e.properties?.botBindingAction === "unbind")).toHaveLength(1)
    expect(JSON.stringify(changes)).not.toMatch(/Secret|instructions|message|rolled-back/)
  })

  it("uses the same event for future entity types, even when their IDs coincide", () => {
    const { store, db, bot, events } = fixture()
    const { spaceId } = store.setProjectConfig("shared-id", bot.id)!
    for (const type of ["product_mode", "design"]) {
      db.run("INSERT INTO bot_space_entities(space_id,entity_type,entity_id,created_at) VALUES(?,?,?,?)",
        [spaceId, type, "shared-id", 1_800_000_000_010])
    }
    const peer = store.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null })
    store.setProjectConfig("shared-id", peer.id)
    db.run("DELETE FROM bot_space_entities WHERE space_id=? AND entity_type='design'", [spaceId])
    store.setProjectConfig("shared-id", null)
    db.run("DELETE FROM bot_space_entities WHERE space_id=? AND entity_type='product_mode'", [spaceId])
    const changes = events().filter(e => e.eventName === BOT_EVENTS.bindingChanged)
    expect(changes).toHaveLength(9)
    for (const type of ["harness_project", "product_mode", "design"]) {
      const rows = changes.filter(e => e.properties?.botEntityType === type)
      expect(rows.every(e => e.properties?.botEntityId === "shared-id")).toBe(true)
      expect(rows.map(e => e.properties?.botBindingAction).sort()).toEqual(["bind", "rebind", "unbind"])
    }
  })

  it("counts a linked Feature once and does not count project binding changes as assignments", () => {
    const { store, bot, events } = fixture()
    const project = "project-fixture"
    store.setProjectConfig(project, bot.id)
    store.setProjectConfig(project, null)
    store.setProjectConfig(project, bot.id)
    store.ensureProjectMainThread(project, () => {})
    expect(events().filter(e => e.eventName === BOT_EVENTS.bindingChanged)).toHaveLength(3)
    expect(events().some(e => e.eventName === BOT_EVENTS.workCreated)).toBe(false)
    const work = store.ensureFeatureWork(project, "demo", "Feature title")
    expect(store.ensureFeatureWork(project, "demo", "Feature title").id).toBe(work.id)
    const created = events().filter(e => e.eventName === BOT_EVENTS.workCreated)
    expect(created).toHaveLength(1)
    expect(created[0].properties).toMatchObject({ botId: bot.id, botWorkId: work.id })
    expect(JSON.stringify(created)).not.toContain("Feature title")
    expect(() => store.setProjectConfig(project, null)).toThrow(/任务历史/)
    expect(events().filter(e => e.eventName === BOT_EVENTS.bindingChanged)).toHaveLength(3)
  })

  it("commits events with business writes, but does not publish rolled-back or duplicate work", () => {
    const f = fixture()
    f.db.run("BEGIN")
    f.store.create({ name: "Rolled back", instructions: "", color: "#123456", modelRef: null })
    f.db.run("ROLLBACK")
    const input = {
      botId: f.bot.id,
      operationId: "work",
      title: "Secret title",
      goal: "Secret goal"
    }
    const created = f.store.createWork(input)
    expect(f.store.createWork(input)).toEqual(created)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.created)).toHaveLength(1)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.workCreated)).toHaveLength(1)
    expect(JSON.stringify(f.events())).not.toMatch(
      /Secret|sk-secret|private\/file|instructions|message/
    )
  })

  it("counts a paused/resumed run once, with a separate work confirmation lifecycle", () => {
    const f = fixture()
    const { work, task } = f.store.createWork({
      botId: f.bot.id,
      operationId: "work",
      title: "Draft",
      goal: "Write"
    })
    f.store.transition(task.id, "running")
    f.store.transition(task.id, "waiting_user")
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "completed", null, "Secret result")
    f.store.settle(task.id, "completed", null, "Secret result")
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.started)).toHaveLength(1)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.ended)).toHaveLength(1)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.workCompleted)).toHaveLength(0)
    let current = f.store.getWork(f.bot.id, work.id)
    current = f.store.changeWork(f.bot.id, work.id, current.version, "done", "complete")
    f.store.changeWork(f.bot.id, work.id, current.version, "still-done", "complete")
    current = f.store.changeWork(f.bot.id, work.id, current.version, "continue", "continue")
    f.store.changeWork(f.bot.id, work.id, current.version, "done-again", "complete")
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.workCompleted)).toHaveLength(2)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.workReopened)).toHaveLength(1)
    expect(f.events().find((e) => e.eventName === BOT_EVENTS.ended)?.properties).toMatchObject({
      botRunKind: "work",
      botOutcome: "completed"
    })
  })

  it("does not count checkpoint continuation as a new logical run", () => {
    const f = fixture(),
      task = f.store.enqueue(
        { botId: f.bot.id, requestId: "deferred", message: "Check quietly" },
        { kind: "schedule", scheduleId: "routine" }
      )
    f.store.transition(task.id, "running")
    f.store.deferTask(task.id, "checkpoint")
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "completed", null)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.started)).toHaveLength(1)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.ended)).toHaveLength(1)
  })

  it("observes injected turns and bulk interruption recovery without double counting", () => {
    const f = fixture(),
      parent = f.enqueue("parent"),
      child = f.enqueue("child")
    f.store.transition(parent.id, "running")
    f.store.injectIntoRun(child.id, parent.id)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.started)).toHaveLength(2)
    f.store.recover()
    f.store.recover()
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.ended)).toHaveLength(2)
    expect(
      f
        .events()
        .filter((e) => e.eventName === BOT_EVENTS.ended)
        .every((e) => e.properties?.botOutcome === "interrupted")
    ).toBe(true)
  })

  it.each([
    [null, { kind: "user" }, null, "app_private", "chat"],
    [null, { kind: "group", groupId: "g" }, null, "app_group", "chat"],
    [{ transport: "im", personal: true }, { kind: "user" }, null, "zhaohu_private", "chat"],
    [{ transport: "im" }, { kind: "mock" }, "w", "zhaohu_group", "work"],
    [{ transport: "im" }, { kind: "schedule" }, null, "zhaohu_group", "schedule"],
    [null, { kind: "bot" }, null, "app_private", "collaboration"],
    [null, { kind: "work_result" }, null, "app_private", "notification"],
    [{}, { kind: "mock" }, null, "simulation", "chat"],
    [null, { kind: "work_result", workId: "work", executionTaskId: "exec", traceChannel: "app_group" }, null, "app_group", "notification"],
    [null, { kind: "bot", rootWorkId: "work", rootTaskId: "root", sourceTaskId: "dispatch" }, null, "app_private", "collaboration"],
    [null, { kind: "user", controlMode: "takeover" }, "work", "app_private", "work"],
    [{ transport: "im" }, { kind: "user", traceChannel: "app_private" }, "work", "app_private", "work"],
    [{}, { kind: "user", controlMode: "takeover" }, "work", "simulation", "work"],
    [null, { kind: "introduction" }, null, "app_private", "introduction"]
  ])(
    "keeps channel and execution kind orthogonal (%s, %s)",
    (source, origin, workId, channel, kind) => {
      const f = fixture(),
        task = f.enqueue("case")
      // Set control-state fixtures, then exercise the same SQL observer used by every writer.
      f.db.run(
        "UPDATE bot_tasks SET mock_source_json=?,origin_json=?,work_id=?,state='running',updated_at=? WHERE id=?",
        [
          source === null ? null : JSON.stringify({
            bindingId: "g", grantVersion: 1, conversationId: "g", eventId: "event", messageId: "msg", senderId: "member",
            audienceKey: channel === "zhaohu_private" ? "desktop" : channel === "simulation" ? "mock:g" : "im:g", ...source
          }),
          JSON.stringify(origin),
          workId,
          f.clock.time,
          task.id
        ]
      )
      expect(f.events().find((e) => e.eventName === BOT_EVENTS.started)?.properties).toMatchObject({
        ...botTraceForTask(f.store.getTask(task.id)),
        botChannel: channel,
        botRunKind: kind
      })
    }
  )

  it("freezes user takeover at admission without relabelling the automatic work", () => {
    const f = fixture()
    const { work, task } = f.store.createWork({ botId: f.bot.id, operationId: "create", title: "task", goal: "draft" })
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "completed", null)
    const control = (action: "take" | "return") => f.store.changeWorkControl({
      botId: f.bot.id, workId: work.id, action, operationId: action, expectedVersion: f.store.getWork(f.bot.id, work.id).version
    })
    control("take")
    const manual = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "manual", message: "continue" })
    f.store.transition(manual.id, "running")
    f.store.settle(manual.id, "completed", null)
    control("return")
    expect(botTraceForTask(f.store.getTask(manual.id))).toMatchObject({ botWorkId: work.id, botControlMode: "takeover" })
    expect(botTraceForTask(f.store.getTask(task.id)).botControlMode).toBe("automatic")
  })

  it("counts accepted bindings, not pending codes, polls or group-name changes", () => {
    const f = fixture()
    const binding: BotImBinding = {
      id: "binding",
      botId: f.bot.id,
      kind: "group",
      label: "Secret group",
      state: "pending",
      version: 1,
      conversationKey: null,
      createdAt: new Date().toISOString(),
      expiresAt: new Date().toISOString()
    }
    f.store.imGateway.register("realm", "private-user-id", binding)
    const active = { ...binding, state: "active" as const, version: 2, conversationKey: "room" }
    f.store.imGateway.register("realm", "private-user-id", active)
    f.store.imGateway.register("realm", "private-user-id", {
      ...active,
      peerLabel: "Renamed group"
    })
    f.store.imGateway.register("realm", "private-user-id", {
      ...active,
      state: "revoked",
      version: 3
    })
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.connected)).toHaveLength(1)
    expect(f.events().filter((e) => e.eventName === BOT_EVENTS.revoked)).toHaveLength(1)
    expect(JSON.stringify(f.events())).not.toMatch(
      /private-user-id|Secret group|Renamed group|realm/
    )
  })

  it.each(["dm", "group"] as const)(
    "counts individual confirmed %s attachments, excluding acceptance, failures and retry duplicates",
    (kind) => {
      const f = fixture()
      const binding = f.store.im.create({
        simulation: true,
        botId: f.bot.id,
        operationId: "files",
        kind,
        channelKey: "private-channel",
        label: "Secret group",
        allowedSenderIds: ["sender"]
      })
      const events = () => f.events().filter((e) => e.eventName === BOT_EVENTS.attachmentSent)
      for (const [index, name] of ["report.docx", "screenshot.png", "sheet.xlsx"].entries()) {
        f.db.run(
          `INSERT INTO bot_im_outbox(id,bot_id,binding_id,grant_version,conversation_id,
            reply_to_message_id,source_task_id,work_id,text,state,created_at,delivery_kind,files_json,file_delivery_id)
           VALUES(?,?,?,1,'conversation','request','task','work','','pending',1,?,?,?)`,
          [
            String(index),
            f.bot.id,
            binding.id,
            `file:${index}`,
            JSON.stringify({
              kind: "bot-file-delivery",
              files: [{ name, filePath: `/private/${name}`, size: 1 }]
            }),
            `wire-${index}`
          ]
        )
        f.db.run("UPDATE bot_im_outbox SET state='sending' WHERE id=?", [String(index)])
        f.store.im.delivered(String(index), "accepted")
      }
      expect(events()).toEqual([])
      f.store.im.receipt("0", "failed")
      f.store.im.receipt("1", "sent")
      f.store.im.receipt("2", "unknown")
      expect(events()).toHaveLength(1)
      f.store.im.retryFile(f.bot.id, "0")
      f.db.run("UPDATE bot_im_outbox SET state='sending' WHERE id='0'")
      f.store.im.delivered("0", "sent") // Gateways may return a final receipt immediately.
      f.store.im.receipt("1", "sent") // Repeated status polling must not inflate the total.
      f.db.run("UPDATE bot_im_outbox SET state='accepted' WHERE id='1'")
      f.store.im.receipt("1", "sent") // The durable wire identity also survives state replay.
      expect(events()).toHaveLength(2)
      expect(new Set(events().map((e) => e.eventId)).size).toBe(2)
      expect(events()[0].properties).toEqual({
        botMetricsVersion: 1,
        botId: f.bot.id,
        botTaskId: "task",
        botWorkId: "work",
        botChannel: kind === "group" ? "zhaohu_group" : "zhaohu_private"
      })
      expect(JSON.stringify(events())).not.toMatch(
        /Secret|\/private|report\.docx|screenshot\.png|wire-/
      )
      f.db.run("BEGIN")
      f.db.run("UPDATE bot_im_outbox SET state='sent' WHERE id='2'")
      f.db.run("ROLLBACK")
      expect(events()).toHaveLength(2)

      // Text receipts, local simulation and already-sent history are not new attachment sends.
      f.db.run("UPDATE bot_im_outbox SET file_delivery_id=NULL,state='sending' WHERE id='2'")
      f.store.im.delivered("2", "sent")
      const columns = f.db.exec("PRAGMA table_info(bot_mock_outbox)")[0].values.map(row => String(row[1])).join(",")
      f.db.run(`INSERT INTO bot_mock_outbox(${columns}) SELECT ${columns} FROM bot_im_outbox`)
      f.db.run("UPDATE bot_mock_outbox SET state='accepted'")
      f.db.run("UPDATE bot_mock_outbox SET state='sent'")
      expect(events()).toHaveLength(2)
      const plan = JSON.stringify(
        f.db.exec("EXPLAIN QUERY PLAN SELECT kind FROM bot_im_bindings WHERE id=?", [binding.id])
      )
      expect(plan).toContain("USING INDEX")
      expect(plan).not.toContain("SCAN bot_im_bindings")
    }
  )

  it("keeps attachment send receipts through restart without backfilling old sent files", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-file-metrics-"))
    closes.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, "bots.db"),
      f = fixture(path)
    f.db.run(
      `INSERT INTO bot_im_outbox(id,bot_id,binding_id,grant_version,conversation_id,
      reply_to_message_id,source_task_id,text,state,created_at,delivery_kind,file_delivery_id)
      VALUES('file',?,'binding',1,'conversation','request','task','','accepted',1,'file:0','wire')`,
      [f.bot.id]
    )
    f.store.im.receipt("file", "sent")
    const event = f.events().find((e) => e.eventName === BOT_EVENTS.attachmentSent)!
    // Pre-upgrade sent records may exist without telemetry; opening the database must not backfill them.
    f.db.run(
      `INSERT INTO bot_im_outbox(id,bot_id,binding_id,grant_version,conversation_id,
        reply_to_message_id,source_task_id,text,state,created_at,delivery_kind,file_delivery_id)
        VALUES('old-file',?,'binding',1,'conversation','request','old-task','','sent',1,'file:0','old-wire')`,
      [f.bot.id]
    )
    f.close()
    const db = new NativeSqliteAdapter(new DatabaseSync(path))
    closes.push(() => db.close())
    const reloaded = new BotStore(db)
    expect(
      reloaded.telemetry
        .due(Number.MAX_SAFE_INTEGER)
        .filter((row) => row.event.eventName === BOT_EVENTS.attachmentSent)
        .map((row) => row.event)
    ).toEqual([event])
    const receipt = reloaded.telemetry
      .due(Number.MAX_SAFE_INTEGER)
      .find((row) => row.event.eventName === BOT_EVENTS.attachmentSent)!
    reloaded.telemetry.settle(receipt.id, { ok: true, status: 200 }, 0, Date.now())
    db.run("UPDATE bot_im_outbox SET state='accepted' WHERE id='file'")
    reloaded.im.receipt("file", "sent")
    expect(
      reloaded.telemetry
        .due(Number.MAX_SAFE_INTEGER)
        .filter((row) => row.event.eventName === BOT_EVENTS.attachmentSent)
    ).toEqual([])
  })

  it("retains original event identity across retries/restart and lets older Apps reopen the database", () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-metrics-")),
      path = join(dir, "bots.db")
    closes.push(() => rmSync(dir, { recursive: true, force: true }))
    const f = fixture(path)
    f.store.setProjectConfig("project-disk", f.bot.id)
    const [event, binding] = f.store.telemetry.due(f.clock.time)
    expect(binding.event.eventName).toBe(BOT_EVENTS.bindingChanged)
    f.clock.owner = "account-two"
    f.store.telemetry.settle(
      event.id,
      { ok: false, retryable: true, error: "offline" },
      0,
      f.clock.time
    )
    f.close()
    // A connection without the new SQL function must still be able to write old tables.
    const oldApp = new DatabaseSync(path)
    oldApp.prepare("UPDATE bots SET name='Changed by older App' WHERE id=?").run(f.bot.id)
    oldApp.prepare("UPDATE bot_spaces SET default_bot_id=NULL WHERE default_bot_id=?").run(f.bot.id)
    // Another project was first bound before the App recorded binding events.
    const first = f.clock.time + 1_000
    oldApp.prepare(
      "INSERT INTO bot_spaces(id,default_bot_id,created_at,updated_at) VALUES('legacy',?,?,?)"
    ).run(f.bot.id, first, first + 60_000)
    oldApp.prepare(
      `INSERT INTO bot_space_entities(space_id,entity_type,entity_id,created_at)
       VALUES('legacy','harness_project','old-project',?)`
    ).run(first)
    oldApp.close()
    const db = new NativeSqliteAdapter(new DatabaseSync(path))
    closes.push(() => db.close())
    const reloaded = new BotStore(db)
    const due = reloaded.telemetry.due(Number.MAX_SAFE_INTEGER)
    // The old writer has no telemetry triggers. Reopening must neither infer an
    // unlink nor rewrite the original pending event from the latest project state.
    expect(due).toHaveLength(2)
    const pendingBinding = due.find(row => row.id === binding.id)!
    expect(pendingBinding.event).toEqual(binding.event)
    expect(reloaded.getProjectConfig("project-disk")).toBeNull()
    const snapshots = reloaded.telemetry.projectBindings(["project-disk", "old-project"])
    expect(snapshots.get("project-disk")).toEqual({
      botManaged: false, botId: null, botFirstBoundAt: binding.event.eventTime
    })
    expect(snapshots.get("old-project")).toEqual({
      botManaged: true, botId: f.bot.id, botFirstBoundAt: new Date(first).toISOString()
    })
    reloaded.telemetry.settle(pendingBinding.id, { ok: true, status: 200 }, 0, Date.now())
    const retry = due.find(row => row.id === event.id)!
    expect(retry.event).toEqual(event.event)
    expect(retry.event.sapId).toBe("account-one")
    reloaded.telemetry.settle(retry.id, { ok: true, status: 200 }, 1, Date.now())
    expect(reloaded.telemetry.due(Number.MAX_SAFE_INTEGER)).toEqual([])
    const row = db.exec("SELECT state,context_json,properties_json FROM bot_telemetry_outbox")[0]
      .values[0]
    expect(row).toEqual(["sent", null, null])
  })

  it("uses an indexed bounded batch even with a large backlog", () => {
    const f = fixture()
    f.db.run(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v+1 FROM n WHERE v<10000)
      INSERT INTO bot_telemetry_outbox(id,event_name,event_time,context_json,properties_json)
      SELECT 'load-'||v,'bot.created',v,'{}','{}' FROM n`)
    expect(f.store.telemetry.due(Number.MAX_SAFE_INTEGER, 1_000_000)).toHaveLength(20)
    const plan = JSON.stringify(
      f.db.exec(
        "EXPLAIN QUERY PLAN SELECT * FROM bot_telemetry_outbox WHERE state='pending' AND next_attempt_at<=9999999999999 ORDER BY next_attempt_at,event_time,id LIMIT 20"
      )
    )
    expect(plan).toContain("bot_telemetry_due")
    expect(plan).not.toContain("TEMP B-TREE")
  })
})

describe("Bot event delivery", () => {
  it("bounds in-flight work and applies offline backoff to the whole backlog", async () => {
    const f = fixture()
    let resolve!: (result: { ok: true; status: number }) => void
    const report = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r
          })
      )
      .mockResolvedValueOnce({ ok: false, retryable: true, error: "offline", retryAfterMs: 60000 })
      .mockResolvedValue({ ok: true, status: 200 })
    for (let i = 0; i < 30; i++) {
      const task = f.enqueue(`r-${i}`)
      f.store.transition(task.id, "running")
      f.store.settle(task.id, "completed", null)
    }
    const reporter = new BotTelemetryReporter(
      f.store.telemetry,
      () => ({ report }),
      () => f.clock.time
    )
    closes.push(() => reporter.close())
    const first = reporter.flush()
    expect(reporter.flush()).toBe(first)
    expect(report).toHaveBeenCalledTimes(1)
    resolve({ ok: true, status: 200 })
    await first
    expect(report).toHaveBeenCalledTimes(2)
    await reporter.flush()
    expect(report).toHaveBeenCalledTimes(2)
    f.clock.time += 60000
    await reporter.flush()
    expect(report).toHaveBeenCalledTimes(22) // max 20 per flush, rather than draining the entire backlog
    await reporter.close()
    await reporter.flush()
    expect(report).toHaveBeenCalledTimes(22)
  })

  it.each([BOT_EVENTS.created, BOT_EVENTS.bindingChanged])("sends %s and retries an ambiguous response with the same eventId", async name => {
    const { HttpEventReporter } = await import("../services/event-reporter")
    const received: CoworkEvent[] = []
    const server = createServer(async (req, res) => {
      let body = ""
      for await (const chunk of req) body += chunk
      expect(req.url).toBe("/api/traces/events")
      received.push(JSON.parse(body))
      res.writeHead(received.length === 1 ? 503 : 200, { "content-type": "application/json" })
      res.end(JSON.stringify({ code: 200, success: true }))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    closes.push(
      () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    )
    const address = server.address() as { port: number },
      f = fixture()
    if (name === BOT_EVENTS.bindingChanged) {
      const created = f.store.telemetry.due(f.clock.time)[0]
      f.store.telemetry.settle(created.id, { ok: true, status: 200 }, 0, f.clock.time)
      f.store.setProjectConfig("project-http", f.bot.id)
    }
    let http = new HttpEventReporter(`http://127.0.0.1:${address.port}`)
    const reporter = new BotTelemetryReporter(
      f.store.telemetry,
      () => http,
      () => f.clock.time
    )
    closes.push(() => reporter.close())
    await reporter.flush()
    expect(received).toHaveLength(1)
    expect(f.store.telemetry.due(Number.MAX_SAFE_INTEGER)).toHaveLength(1)
    // New reporter simulates app restart; durable record preserves ID and time.
    http = new HttpEventReporter(`http://127.0.0.1:${address.port}`)
    f.clock.time += 600_000
    await reporter.flush()
    expect(received).toHaveLength(2)
    expect(received[1]).toEqual(received[0])
    expect(received[1].eventCategory).toBe("bot")
    expect(received[1].eventName).toBe(name)
    if (name === BOT_EVENTS.bindingChanged) {
      expect(received[1].properties).toMatchObject({
        botEntityType: "harness_project", botEntityId: "project-http", botBindingAction: "bind", botId: f.bot.id
      })
    }
    expect(f.store.telemetry.due(Number.MAX_SAFE_INTEGER)).toHaveLength(0)
  })
})
