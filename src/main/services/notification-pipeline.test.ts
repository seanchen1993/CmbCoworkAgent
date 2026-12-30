import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { ensureAppNotificationsSchema } from "../db/app-notifications-schema"
import type { AppNotification } from "../../shared/app-notifications"

const dependencies = vi.hoisted(() => ({
  database: undefined as NativeSqliteAdapter | undefined,
  enqueue: vi.fn(),
  grant: vi.fn(),
  conversation: vi.fn(),
  cardAccepted: false,
  threadMessages: [] as Array<{ role: string; content: string }>,
  cardInteractions: new Map<string, Record<string, unknown>>(),
  cardPublish: vi.fn(),
  cardResolveDetached: vi.fn(),
  replyMode: "card" as "card" | "text"
}))
vi.mock("../db", () => ({
  getDb: () => dependencies.database,
  getThread: () => ({ title: "Thread" }),
  getThreadMessages: () => dependencies.threadMessages,
  getThreadMessagesPage: () => ({ messages: dependencies.threadMessages })
}))
vi.mock("./im/event-store", () => ({
  imEventStore: { enqueueProactiveReplies: dependencies.enqueue }
}))
vi.mock("./im/remote-access-service", () => ({
  imRemoteAccessService: {
    getThreadGrant: dependencies.grant,
    getFeatureGrant: () => undefined
  }
}))
vi.mock("./im/conversation-state", () => ({
  imConversationStateStore: {
    getConversation: dependencies.conversation,
    getReplyMode: () => dependencies.replyMode
  }
}))
vi.mock("./im/card-publisher", () => ({
  imCardPublisher: {
    publish: dependencies.cardPublish,
    resolveDetached: dependencies.cardResolveDetached,
    interactions: {
      findByRequestRef: (requestRef: string) => dependencies.cardInteractions.get(requestRef)
    }
  }
}))

let sqlite: DatabaseSync
let service: (typeof import("./notification-service"))["notificationService"]
let store: (typeof import("./app-notifications"))["appNotificationStore"]
let channels: typeof import("./notification-channels")
let actions: typeof import("./notification-actions")
let observe: (typeof import("./notification-service"))["onNotificationChanged"]

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  vi.setSystemTime(new Date("2026-09-13T00:00:00Z"))
  sqlite = new DatabaseSync(":memory:")
  dependencies.database = new NativeSqliteAdapter(sqlite)
  ensureAppNotificationsSchema(dependencies.database)
  dependencies.enqueue.mockResolvedValue(undefined)
  dependencies.grant.mockReturnValue({
    state: "active",
    principalId: "user",
    conversationKey: "chat"
  })
  dependencies.conversation.mockReturnValue({ state: "active", principalId: "user" })
  dependencies.cardAccepted = false
  dependencies.replyMode = "card"
  dependencies.threadMessages.length = 0
  dependencies.cardInteractions.clear()
  dependencies.cardPublish.mockImplementation(
    async (input: {
      kind: string
      threadId: string
      principalId: string
      conversationKey: string
      requestRef: string
      targetLabel: string
      build: (tag: string) => unknown
    }) => {
      if (!dependencies.cardAccepted) return null
      const interaction = {
        interactionId: `card-${input.requestRef}`,
        tag: "t".repeat(32),
        kind: input.kind,
        threadId: input.threadId,
        principalId: input.principalId,
        conversationKey: input.conversationKey,
        requestRef: input.requestRef,
        targetLabel: input.targetLabel,
        cardVersion: 1,
        createdAt: Date.now(),
        content: input.build("t".repeat(32))
      }
      dependencies.cardInteractions.set(input.requestRef, interaction)
      return interaction
    }
  )
  const lifecycle = await import("./notification-service")
  service = lifecycle.notificationService
  observe = lifecycle.onNotificationChanged
  store = (await import("./app-notifications")).appNotificationStore
  channels = await import("./notification-channels")
  actions = await import("./notification-actions")
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  sqlite.close()
})
function create(type = "human_gate", id = "message"): AppNotification {
  return service.create({
    notificationId: id,
    kind: "decision",
    type,
    title: "确认",
    message: "请确认",
    targets: ["app_view", "im"],
    payload: {
      projectId: "project",
      featureId: "feature",
      sourceThreadId: "thread",
      humanGate: { hookId: "hook" },
      bizRetry: {}
    }
  })
}
function seed(
  id: string,
  completedAt: string,
  status: AppNotification["status"] = "resolved"
): void {
  store.insert({
    notificationId: id,
    kind: "decision",
    type: "biz_retry",
    status,
    targets: ["app_view"],
    payload: {},
    title: "历史",
    message: "历史",
    createdAt: completedAt,
    updatedAt: completedAt,
    completedAt: status === "pending" ? undefined : completedAt
  })
}

describe("message persistence and retention", () => {
  it("publishes only after persistence, keeps completion in one column, and rejects a second finish", () => {
    const seen: AppNotification[] = []
    observe((value) => {
      seen.push(service.get(value.notificationId)!)
    })
    create()
    expect(seen[0].createdAt).toBe("2026-09-13 08:00:00")
    expect(
      service.finish("message", {
        status: "resolved",
        reasonCode: "user_decision",
        result: "done",
        action: "approve",
        channel: "desktop"
      })
    ).toBe(true)
    expect(
      service.finish("message", {
        status: "resolved",
        reasonCode: "user_decision",
        result: "done",
        action: "reject",
        channel: "im"
      })
    ).toBe(false)
    expect(seen).toHaveLength(2)
    expect(service.get("message")?.action).toBe("approve")
    const row = sqlite.prepare("SELECT * FROM app_messages").get()!
    expect(row.completed_at).toBe("2026-09-13 08:00:00")
    expect(JSON.parse(String(row.envelope_json))).not.toHaveProperty("completedAt")
  })

  it("does not publish an insertion that failed", () => {
    create()
    const listener = vi.fn()
    observe(listener)
    expect(() => create()).toThrow()
    expect(listener).not.toHaveBeenCalled()
  })

  it("reads domain pending messages directly from storage without initialization", async () => {
    create()
    create("other_source", "unrelated")
    const { harnessNotifications } = await import("../harness-board/notifications")
    expect(harnessNotifications.pending().map((value) => value.notificationId)).toEqual(["message"])
    service.disableChannel("message", "im")
    expect(harnessNotifications.pending()[0].disabledTargets?.im).toBe(true)
    create("biz_retry", "second")
    expect(harnessNotifications.pending()).toHaveLength(2)
    service.finish("message", {
      status: "resolved",
      channel: "desktop",
      reasonCode: "user_decision",
      result: "done"
    })
    expect(harnessNotifications.pending().map((value) => value.notificationId)).toEqual(["second"])
    // Even a storage change without a lifecycle broadcast must be visible on the next read.
    sqlite.exec("UPDATE app_messages SET status='invalidated' WHERE notification_id='second'")
    expect(harnessNotifications.pending()).toEqual([])
  })

  it("recovers pending records without reading them again by id", async () => {
    create()
    const get = vi.spyOn(store, "get")
    await service.recover()
    expect(get).not.toHaveBeenCalled()
    expect(store.get("message")?.status).toBe("invalidated")
  })

  it("paginates tied timestamps without skipping valid records after malformed JSON", () => {
    for (let i = 0; i < 405; i++) seed(String(i).padStart(4, "0"), "2026-09-01 08:00:00")
    sqlite.exec("UPDATE app_messages SET envelope_json='broken' WHERE notification_id='0205'")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const ids: string[] = []
    let cursor: import("./app-notifications").NotificationCursor | undefined
    let rows = 0
    do {
      const page = store.recoveryPage("terminal", "2026-07-15 08:00:00", cursor)
      rows += page.count
      ids.push(...page.values.map((item) => item.notificationId))
      cursor = page.count ? page.cursor : undefined
    } while (cursor)
    expect(rows).toBe(405)
    expect(new Set(ids).size).toBe(404)
    expect(ids).toContain("0000")
  })

  it("deletes terminal messages of any kind in bounded batches, preserving the cutoff and pending messages", () => {
    for (let i = 0; i < 205; i++) seed(`old-${i}`, "2026-07-15 07:59:59")
    seed("boundary", "2026-07-15 08:00:00")
    seed("pending", "2020-01-01 00:00:00", "pending")
    seed("info", "2020-01-01 00:00:00")
    sqlite.exec("UPDATE app_messages SET kind='information' WHERE notification_id='info'")
    expect(store.deleteExpiredBatch("2026-07-15 08:00:00")).toBe(200)
    expect(store.deleteExpiredBatch("2026-07-15 08:00:00")).toBe(6)
    expect(store.deleteExpiredBatch("2026-07-15 08:00:00")).toBe(0)
    for (const id of ["boundary", "pending"]) expect(store.get(id)).toBeDefined()
    expect(store.get("info")).toBeUndefined()
  })

  it("counts all terminal kinds toward overflow without extending pending-decision recovery", () => {
    seed("decision", "2026-09-01 08:00:00")
    seed("info-old", "2026-08-01 08:00:00")
    seed("info-new", "2026-09-02 08:00:00", "invalidated")
    seed("info-pending", "2020-01-01 00:00:00", "pending")
    sqlite.exec("UPDATE app_messages SET kind='information' WHERE notification_id LIKE 'info-%'")
    expect(store.recoveryPage("pending", "2026-07-15 08:00:00").values).toEqual([])
    expect(
      store
        .recoveryPage("terminal", "2026-07-15 08:00:00")
        .values.map((item) => item.notificationId)
    ).toEqual(["info-new", "decision", "info-old"])
    expect(store.deleteOverflowBatch(1)).toBe(2)
    expect(store.get("info-new")).toBeDefined()
    expect(store.get("info-pending")).toBeDefined()
    expect(store.get("decision")).toBeUndefined()
    expect(store.get("info-old")).toBeUndefined()
  })

  it("replaces the decision-only index and supports repeated schema initialization", () => {
    sqlite.exec(`DROP INDEX idx_app_messages_terminal;
      CREATE INDEX idx_app_messages_completed ON app_messages(completed_at DESC, notification_id DESC)
      WHERE kind='decision' AND status IN ('resolved', 'invalidated')`)
    seed("info", "2020-01-01 00:00:00")
    sqlite.exec("UPDATE app_messages SET kind='information' WHERE notification_id='info'")
    ensureAppNotificationsSchema(dependencies.database!)
    ensureAppNotificationsSchema(dependencies.database!)
    expect(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE name='idx_app_messages_completed'").get()
    ).toBeUndefined()
    expect(store.deleteExpiredBatch("2026-07-15 08:00:00")).toBe(1)
  })

  it("recovers pending decisions, limits historical replay to 10000 and cleans daily", async () => {
    sqlite.exec("BEGIN")
    for (let i = 0; i < 10005; i++)
      seed(`recent-${String(i).padStart(5, "0")}`, "2026-09-01 08:00:00")
    seed("expired", "2026-01-01 00:00:00")
    create("human_gate", "waiting")
    sqlite.exec("COMMIT")
    const replayed: string[] = []
    observe((value, change) => {
      if (change === "recovered") replayed.push(value.notificationId)
    })
    const delivery = vi.fn()
    channels.registerNotificationChannel("im", "im", { created: delivery, ended: vi.fn() })
    await service.recover()
    expect(service.get("waiting")).toMatchObject({
      status: "invalidated",
      reasonCode: "app_restarted"
    })
    expect(replayed).toHaveLength(10000)
    expect(replayed).not.toContain("expired")
    expect(store.get("recent-00000")).toBeUndefined()
    expect(store.get("expired")).toBeUndefined()
    expect(delivery).not.toHaveBeenCalled()
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM app_messages").get()!.n).toBe(10000)
    seed("daily", "2026-01-01 00:00:00")
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000)
    expect(store.get("daily")).toBeDefined()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(store.get("daily")).toBeUndefined()
  })
})

describe("notification routing", () => {
  it("keeps projection invalidation separate from writes, lifecycle events and delivery", async () => {
    const { invalidateNotificationProjection, onNotificationProjectionChanged } =
      await import("./notification-read-model")
    const changed = vi.fn()
    onNotificationProjectionChanged(changed)
    const delivery = vi.fn()
    channels.registerNotificationChannel("projection-test", "im", {
      created: delivery,
      ended: delivery
    })
    create()
    const before = service.get("message")
    const lifecycle = vi.fn()
    observe(lifecycle)
    delivery.mockClear()
    changed.mockClear()
    invalidateNotificationProjection("message")
    expect(changed).toHaveBeenCalledExactlyOnceWith("message")
    expect(lifecycle).not.toHaveBeenCalled()
    expect(delivery).not.toHaveBeenCalled()
    expect(service.get("message")).toEqual(before)
  })

  it("routes by source, isolates delivery failure and signals disabled targets without re-delivering", async () => {
    const { onNotificationProjectionChanged } = await import("./notification-read-model")
    const changed = vi.fn()
    onNotificationProjectionChanged(changed)
    const imEnded = vi.fn()
    const unrelated = vi.fn()
    const broken = vi.fn(() => Promise.reject(new Error("offline")))
    vi.spyOn(console, "warn").mockImplementation(() => {})
    channels.registerNotificationChannel(
      "broken",
      "im",
      { created: broken, ended: imEnded },
      "human_gate"
    )
    channels.registerNotificationChannel(
      "other",
      "im",
      { created: unrelated, ended: unrelated },
      "biz_retry"
    )
    create()
    expect(changed).toHaveBeenCalledExactlyOnceWith("message")
    changed.mockClear()
    await Promise.resolve()
    service.disableChannel("message", "im")
    expect(broken).toHaveBeenCalledTimes(1)
    expect(changed).toHaveBeenCalledExactlyOnceWith("message")
    expect(imEnded).toHaveBeenCalledTimes(1)
    expect(unrelated).not.toHaveBeenCalled()
    expect(service.get("message")?.status).toBe("pending")
  })

  it("rejects unsupported or disabled actions and keeps failed domain actions pending", async () => {
    create()
    const handler = vi.fn(async () => ({ applied: false, message: "retry" }))
    actions.registerNotificationActions("human_gate", handler)
    service.disableChannel("message", "im")
    expect(
      (
        await actions.decideNotification(
          { notificationId: "message", action: "approve" },
          { channel: "im" }
        )
      ).applied
    ).toBe(false)
    expect(handler).not.toHaveBeenCalled()
    await actions.decideNotification(
      { notificationId: "message", action: "approve" },
      { channel: "desktop" }
    )
    expect(handler).toHaveBeenCalledTimes(1)
    expect(service.get("message")?.status).toBe("pending")
    create("unknown", "unsupported")
    expect(
      (
        await actions.decideNotification(
          { notificationId: "unsupported", action: "x" },
          { channel: "desktop" }
        )
      ).applied
    ).toBe(false)
  })
})

for (const source of ["human_gate", "biz_retry"] as const) {
  describe(`${source} IM lifecycle with real message persistence`, () => {
    async function setup(drainer?: Pick<import("./im/reply-client").ImReplyClient, "sendPending">) {
      const gate = await import("./im/human-gate-adapter")
      const retry = await import("./im/biz-retry-adapter")
      gate.initializeImHumanGateChannel()
      retry.initializeImBizRetryChannel()
      const handler = vi.fn(
        async (
          notification: AppNotification,
          input: { action: string },
          origin: { channel: "desktop" | "im" }
        ) => ({
          applied: service.finish(notification.notificationId, {
            status: "resolved",
            reasonCode: "user_decision",
            result: "done",
            action: input.action,
            channel: origin.channel
          }),
          message: "done"
        })
      )
      actions.registerNotificationActions(source, handler)
      const resolve = (code: string, principalId = "user", conversationKey = "chat") =>
        source === "human_gate"
          ? gate.imHumanGateAdapter.resolveCode({
              code,
              decision: "approve",
              principalId,
              conversationKey
            })
          : retry.imBizRetryAdapter.resolveCode({
              code,
              choice: "continue",
              principalId,
              conversationKey
            })
      const adapter = source === "human_gate" ? gate.imHumanGateAdapter : retry.imBizRetryAdapter
      if (drainer) adapter.registerReplyDrainer(drainer)
      create(source)
      await Promise.resolve()
      const sent = JSON.stringify(dependencies.enqueue.mock.calls[0])
      const code = sent.match(
        source === "human_gate" ? /门禁批准 ([A-F0-9]{6})/ : /停止托管运行 ([A-F0-9]{6})/
      )?.[1]
      expect(code).toBeDefined()
      return { code: code!, resolve, handler, adapter }
    }
    it("APP completion invalidates the IM code and prevents a second action", async () => {
      const { code, resolve, handler } = await setup()
      await actions.decideNotification(
        { notificationId: "message", action: "approve" },
        { channel: "desktop" }
      )
      await resolve(code)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(service.get("message")?.channel).toBe("desktop")
    })
    it("publishes a card and reflects an APP decision back into its terminal state", async () => {
      dependencies.cardAccepted = true
      const gate = await import("./im/human-gate-adapter")
      const retry = await import("./im/biz-retry-adapter")
      gate.initializeImHumanGateChannel()
      retry.initializeImBizRetryChannel()
      actions.registerNotificationActions(source, async (notification, input, origin) => ({
        applied: service.finish(notification.notificationId, {
          status: "resolved",
          reasonCode: "user_decision",
          result: "done",
          action: input.action,
          channel: origin.channel
        }),
        message: "done"
      }))
      create(source, "card-message")
      await vi.waitFor(() => expect(dependencies.cardPublish).toHaveBeenCalledTimes(1))
      expect(dependencies.enqueue).not.toHaveBeenCalled()

      await actions.decideNotification(
        {
          notificationId: "card-message",
          action: source === "human_gate" ? "approve" : "continue"
        },
        { channel: "desktop" }
      )

      expect(dependencies.cardResolveDetached).toHaveBeenCalledTimes(1)
      const rendered = JSON.stringify(dependencies.cardResolveDetached.mock.calls[0]?.[1])
      expect(rendered).toContain("桌面")
      expect(rendered).not.toContain("APP")
      expect(rendered).not.toContain("interactive")
    })
    const deliveryId = (id: string) =>
      source === "human_gate" ? `human-gate:${id}` : `managed-biz-retry:${id}`
    const decisionCommand =
      source === "human_gate" ? /门禁批准 [A-F0-9]{6}/ : /停止托管运行 [A-F0-9]{6}/
    async function cardAdapter() {
      dependencies.cardAccepted = true
      const gate = await import("./im/human-gate-adapter")
      const retry = await import("./im/biz-retry-adapter")
      gate.initializeImHumanGateChannel()
      retry.initializeImBizRetryChannel()
      return source === "human_gate" ? gate.imHumanGateAdapter : retry.imBizRetryAdapter
    }
    it("hands over the text its card stood in for, once, when the reader switches to text", async () => {
      const adapter = await cardAdapter()
      create(source, "held-message")
      await vi.waitFor(() => expect(dependencies.cardPublish).toHaveBeenCalledTimes(1))
      expect(dependencies.enqueue).not.toHaveBeenCalled()

      // Retried until the card's confirmation has recorded the notice; a call
      // made before that finds nothing and consumes nothing.
      await vi.waitFor(async () =>
        expect(await adapter.resendPendingAsText("chat")).toEqual({ resent: 1, failed: 0 })
      )
      expect(dependencies.enqueue).toHaveBeenCalledTimes(1)
      const [replies] = dependencies.enqueue.mock.calls[0] as [Array<{ deliveryId: string }>]
      expect(replies[0]?.deliveryId).toBe(deliveryId("held-message"))
      expect(JSON.stringify(replies)).toMatch(decisionCommand)

      expect(await adapter.resendPendingAsText("chat")).toEqual({ resent: 0, failed: 0 })
      expect(await adapter.resendPendingAsText("elsewhere")).toEqual({ resent: 0, failed: 0 })
      expect(dependencies.enqueue).toHaveBeenCalledTimes(1)
    })
    it("hands the text over at once when the switch landed while the card was in flight", async () => {
      // The card was already on its way; by its confirmation the mode is text.
      dependencies.replyMode = "text"
      const adapter = await cardAdapter()
      create(source, "in-flight-message")
      await vi.waitFor(() => expect(dependencies.enqueue).toHaveBeenCalledTimes(1))
      const [replies] = dependencies.enqueue.mock.calls[0] as [Array<{ deliveryId: string }>]
      expect(replies[0]?.deliveryId).toBe(deliveryId("in-flight-message"))
      expect(await adapter.resendPendingAsText("chat")).toEqual({ resent: 0, failed: 0 })
      expect(dependencies.enqueue).toHaveBeenCalledTimes(1)
    })
    if (source === "biz_retry") {
      it("uses the text reply truncation strategy for the card's assistant message", async () => {
        dependencies.cardAccepted = true
        dependencies.threadMessages.push({
          role: "assistant",
          content: `${"开".repeat(4_000)}${"尾".repeat(4_000)}`
        })
        const retry = await import("./im/biz-retry-adapter")
        const { IM_REPLY_TRUNCATION_NOTICE } = await import("./im/reply-segmentation")
        retry.initializeImBizRetryChannel()

        create("biz_retry", "truncated-card")
        await vi.waitFor(() => expect(dependencies.cardPublish).toHaveBeenCalledTimes(1))

        const interaction = dependencies.cardInteractions.get("truncated-card")
        const components = interaction?.content as Array<Record<string, unknown>>
        const modelRow = components
          .filter((component) => component.type === "kv")
          .flatMap(
            (component) =>
              component.list as Array<{ title: string; value: Array<{ content: string }> }>
          )
          .find((item) => item.title === "模型返回：")
        const rendered = modelRow?.value.map((item) => item.content).join("\n") ?? ""
        expect(rendered).toContain(IM_REPLY_TRUNCATION_NOTICE)
        expect(rendered).toContain("开".repeat(300))
        expect(rendered).toContain("尾".repeat(300))
        expect(rendered).not.toContain("开".repeat(4_000))
      })
    }
    it("closes a card accepted after its notification already ended", async () => {
      dependencies.cardAccepted = true
      const gate = await import("./im/human-gate-adapter")
      const retry = await import("./im/biz-retry-adapter")
      create(source, "stale-card-message")
      service.finish("stale-card-message", {
        status: "resolved",
        reasonCode: "user_decision",
        result: "done",
        action: source === "human_gate" ? "approve" : "continue",
        channel: "desktop"
      })

      if (source === "human_gate") {
        await gate.imHumanGateAdapter.publish({
          gateId: "stale-card-message",
          status: "pending",
          projectId: "project",
          featureId: "feature",
          sourceThreadId: "thread",
          hookId: "hook",
          message: "请确认",
          createdAt: "2026-09-13 08:00:00"
        })
      } else {
        const { projectHarnessNotification } = await import("../../shared/harness-notifications")
        const notification = projectHarnessNotification(service.get("stale-card-message"))
        expect(notification).toBeDefined()
        await retry.imBizRetryAdapter.publish(notification!)
      }

      expect(dependencies.cardResolveDetached).toHaveBeenCalledTimes(1)
      const rendered = JSON.stringify(dependencies.cardResolveDetached.mock.calls[0]?.[1])
      expect(rendered).toContain("桌面")
      expect(rendered).not.toContain("APP")
      expect(rendered).not.toContain("interactive")
    })
    it("directs a disabled 招乎 card to 桌面", async () => {
      dependencies.cardAccepted = true
      const gate = await import("./im/human-gate-adapter")
      const retry = await import("./im/biz-retry-adapter")
      gate.initializeImHumanGateChannel()
      retry.initializeImBizRetryChannel()
      create(source, "disabled-card")
      await vi.waitFor(() => expect(dependencies.cardPublish).toHaveBeenCalledTimes(1))

      service.disableChannel("disabled-card", "im")

      expect(dependencies.cardResolveDetached).toHaveBeenCalledTimes(1)
      const rendered = JSON.stringify(dependencies.cardResolveDetached.mock.calls[0]?.[1])
      expect(rendered).toContain("请在桌面处理")
      expect(rendered).toContain("招乎渠道已关闭")
      expect(rendered).not.toContain("招呼")
      expect(rendered).not.toContain("APP")
    })
    it("labels an IM card decision as 招乎", async () => {
      dependencies.cardAccepted = true
      const gate = await import("./im/human-gate-adapter")
      const retry = await import("./im/biz-retry-adapter")
      gate.initializeImHumanGateChannel()
      retry.initializeImBizRetryChannel()
      actions.registerNotificationActions(source, async (notification, input, origin) => ({
        applied: service.finish(notification.notificationId, {
          status: "resolved",
          reasonCode: "user_decision",
          result: "done",
          action: input.action,
          channel: origin.channel
        }),
        message: "done"
      }))
      create(source, "im-card")
      await vi.waitFor(() => expect(dependencies.cardPublish).toHaveBeenCalledTimes(1))

      await actions.decideNotification(
        { notificationId: "im-card", action: source === "human_gate" ? "approve" : "continue" },
        { channel: "im" }
      )

      expect(dependencies.cardResolveDetached).toHaveBeenCalledTimes(1)
      const rendered = JSON.stringify(dependencies.cardResolveDetached.mock.calls[0]?.[1])
      expect(rendered).toContain("招乎")
      expect(rendered).not.toContain("招呼")
      expect(rendered).not.toContain("APP")
    })
    it("IM completion removes the APP pending message and rejects repeated IM/APP decisions", async () => {
      const { onNotificationProjectionChanged } = await import("./notification-read-model")
      const changed = vi.fn()
      onNotificationProjectionChanged(changed)
      const { code, resolve, handler } = await setup()
      changed.mockClear()
      await resolve(code)
      expect(service.pending()).toEqual([])
      expect(changed).toHaveBeenCalledExactlyOnceWith("message")
      await resolve(code)
      await actions.decideNotification(
        { notificationId: "message", action: "approve" },
        { channel: "desktop" }
      )
      expect(handler).toHaveBeenCalledTimes(1)
      expect(service.get("message")?.channel).toBe("im")
    })
    it("rejects another principal or conversation without consuming the valid code", async () => {
      const { code, resolve, handler } = await setup()
      await resolve(code, "intruder")
      await resolve(code, "user", "other-chat")
      expect(handler).not.toHaveBeenCalled()
      await resolve(code)
      expect(handler).toHaveBeenCalledTimes(1)
    })
    it("keeps a temporarily rejected code retryable and returns the domain reason", async () => {
      const { code, resolve, handler } = await setup()
      handler.mockResolvedValueOnce({ applied: false, message: "请先处理 Human Gate" })
      expect(await resolve(code)).toBe("请先处理 Human Gate")
      expect(service.get("message")?.status).toBe("pending")
      await resolve(code)
      expect(handler).toHaveBeenCalledTimes(2)
      expect(service.get("message")?.status).toBe("resolved")
    })
    it("cleans a code when its runtime is invalidated without a persistent ended event", async () => {
      const { code, resolve, handler } = await setup()
      const { registerNotificationVisibility } = await import("./notification-read-model")
      registerNotificationVisibility(source, () => false)
      expect(await resolve(code)).toContain("已失效")
      registerNotificationVisibility(source, () => true)
      expect(await resolve(code)).toContain("已失效")
      expect(handler).not.toHaveBeenCalled()
      expect(service.get("message")?.status).toBe("pending")
    })
    it("cleans a code when outbox insertion fails, while retaining APP action", async () => {
      dependencies.enqueue.mockRejectedValue(new Error("disk failure"))
      vi.spyOn(console, "warn").mockImplementation(() => {})
      const { code, resolve, handler } = await setup()
      await Promise.resolve()
      await resolve(code)
      expect(handler).not.toHaveBeenCalled()
      expect(service.pending()).toHaveLength(1)
    })
    it("disabling IM invalidates its code while APP remains actionable", async () => {
      const { code, resolve, handler } = await setup()
      service.disableChannel("message", "im")
      await resolve(code)
      expect(handler).not.toHaveBeenCalled()
      expect(service.pending()).toHaveLength(1)
      await actions.decideNotification(
        { notificationId: "message", action: "approve" },
        { channel: "desktop" }
      )
      expect(handler).toHaveBeenCalledTimes(1)
    })
    it("retains the code when an already queued reply temporarily fails to send", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {})
      const sendPending = vi.fn(async () => {
        throw new Error("network offline")
      })
      const { code, resolve, handler } = await setup({ sendPending })
      await Promise.resolve()
      expect(sendPending).toHaveBeenCalledTimes(1)
      await resolve(code)
      expect(handler).toHaveBeenCalledTimes(1)
    })
    it("does not send to an inactive grant or mismatched conversation", async () => {
      const gate = await import("./im/human-gate-adapter")
      const retry = await import("./im/biz-retry-adapter")
      gate.initializeImHumanGateChannel()
      retry.initializeImBizRetryChannel()
      dependencies.grant.mockReturnValueOnce({ state: "revoked" })
      create(source, "inactive")
      dependencies.conversation.mockReturnValue({ state: "active", principalId: "someone-else" })
      create(source, "mismatched")
      await Promise.resolve()
      expect(dependencies.enqueue).not.toHaveBeenCalled()
      expect(service.pending()).toHaveLength(2)
    })
    it("restart invalidates its code without re-sending IM requests", async () => {
      const { code, resolve, handler } = await setup()
      await service.recover()
      await resolve(code)
      expect(handler).not.toHaveBeenCalled()
      expect(dependencies.enqueue).toHaveBeenCalledTimes(1)
    })
  })
}

describe("Bot Feature managed retry choices in the selected Zhaohu group", () => {
  async function request(card: boolean, origin: "group" | "dm" = "group") {
    dependencies.cardAccepted = card
    dependencies.enqueue.mockResolvedValue([])
    const { botFeatureDecisionRoutes, botInteractionRoutes } =
      await import("./im/bot-interaction-route")
    const { initializeImBizRetryChannel, imBizRetryAdapter: adapter } =
      await import("./im/biz-retry-adapter")
    botInteractionRoutes.setTransport(() => true)
    let current = true
    const destination = { principalId: "owner", conversationKey: "bot-group" }
    const fallback = vi.fn()
    const route = {
      ...destination,
      threadId: "thread",
      realm: "realm",
      kind: "group" as const,
      ...(origin === "group"
        ? { botEventId: "source-event" }
        : { botBindingRef: "binding:bot-group:1" }),
      prefix: "【任务】",
      isCurrent: () => current,
      featureGate: {
        projectId: "project",
        slug: "feature",
        projectName: "项目",
        featureName: "需求整理",
        threadTitle: "项目会话",
        publicText: (value: string) => value.replaceAll("/private/workspace", "项目目录"),
        onUndeliverable: fallback
      }
    }
    observe((note, change) => {
      if (note.type !== "biz_retry") return
      if (change === "created") botFeatureDecisionRoutes.register(note.notificationId, route)
      if (change === "ended") botFeatureDecisionRoutes.remove(note.notificationId)
    })
    const handler = vi.fn(async (note, input, context) => {
      if (context.isCurrent?.() === false) return { applied: false, message: "连接失效" }
      service.finish(note.notificationId, {
        status: "resolved",
        action: input.action,
        channel: context.channel,
        reasonCode: "confirmed",
        result: "已处理"
      })
      return { applied: true, message: "已处理" }
    })
    actions.registerNotificationActions("biz_retry", handler)
    initializeImBizRetryChannel()
    dependencies.threadMessages.push({
      role: "assistant",
      content: "文件保存在 /private/workspace"
    })
    create("biz_retry", "retry")
    for (let i = 0; i < 8; i++) await Promise.resolve()
    return {
      adapter,
      destination,
      handler,
      fallback,
      revoke: () => {
        current = false
      },
      route
    }
  }

  it.each(["continue", "new_thread", "stop"] as const)(
    "applies %s from a group card without a separate project grant",
    async (choice) => {
      const { adapter, destination, handler } = await request(true)
      expect(dependencies.cardPublish.mock.calls[0][0]).toMatchObject({
        kind: "biz_retry",
        botEventId: "source-event",
        conversationKey: "bot-group",
        threadId: "thread"
      })
      expect(JSON.stringify(dependencies.cardInteractions.get("retry"))).not.toContain(
        "/private/workspace"
      )
      expect(dependencies.enqueue).not.toHaveBeenCalled()
      expect(
        await adapter.resolveCardDecision({ ...destination, notificationId: "retry", choice })
      ).toBeNull()
      expect(handler).toHaveBeenCalledOnce()
      expect(handler.mock.calls[0][2]).toMatchObject({
        channel: "im",
        context: { route: destination }
      })
      expect(service.get("retry")).toMatchObject({
        status: "resolved",
        channel: "im",
        action: choice
      })
      await adapter.resolveCardDecision({ ...destination, notificationId: "retry", choice })
      expect(handler).toHaveBeenCalledOnce()
      expect(dependencies.cardResolveDetached).toHaveBeenCalledOnce()
    }
  )

  it("accepts a proactive retry card only in the selected group", async () => {
    const { adapter, destination, handler } = await request(true, "dm")
    expect(dependencies.cardPublish).toHaveBeenCalledOnce()
    expect(dependencies.cardPublish.mock.calls[0][0]).toMatchObject({
      ...destination,
      botBindingRef: "binding:bot-group:1",
      botEventId: undefined
    })
    const submit = (conversationKey: string) =>
      adapter.resolveCardDecision({
        ...destination,
        conversationKey,
        notificationId: "retry",
        choice: "continue"
      })
    expect(await submit("dm-owner")).toContain("失效")
    expect(handler).not.toHaveBeenCalled()
    expect(await submit(destination.conversationKey)).toBeNull()
    expect(handler).toHaveBeenCalledOnce()
  })

  it("falls back to scoped @ text commands on an old gateway, keeping the continue message", async () => {
    const { adapter, destination, handler } = await request(false)
    const replies = dependencies.enqueue.mock.calls[0][0]
    expect(replies[0].conversationKey).toBe("bot-group")
    const text = replies
      .map((reply: { message: { content: string } }) => reply.message.content)
      .join("\n")
    expect(text).toContain("@机器人")
    const code = text.match(/\/在当前会话继续托管 (\S+)/u)![1]
    expect(
      await adapter.resolveCode({
        ...destination,
        conversationKey: "private",
        code,
        choice: "continue"
      })
    ).toContain("不属于")
    expect(
      await adapter.resolveCode({
        ...destination,
        code,
        choice: "continue",
        message: "按已确认的方案继续"
      })
    ).toBe("已处理")
    expect(handler.mock.calls[0][1]).toMatchObject({
      action: "continue",
      message: "按已确认的方案继续"
    })
  })

  it("checks a Bot short-code command again when the managed decision can commit", async () => {
    const { adapter, destination, handler } = await request(false)
    const code = JSON.stringify(dependencies.enqueue.mock.calls[0]).match(/停止托管运行 ([A-F0-9]{6})/)![1]
    let current = true
    handler.mockImplementationOnce(async (_note, _input, context) => {
      await Promise.resolve()
      return context.isCurrent?.() === false
        ? { applied: false, message: "连接失效" }
        : { applied: true, message: "已处理" }
    })
    const submit = () => adapter.resolveCode({ ...destination, code, choice: "stop", isCurrent: () => current })
    const pending = submit()
    current = false
    expect(await pending).toBe("连接失效")
    expect(service.get("retry")?.status).toBe("pending")
    current = true
    expect(await submit()).toBe("已处理")
    expect(service.get("retry")?.status).toBe("resolved")
  })

  it("refuses another group and a revoked binding without consuming the pending native decision", async () => {
    const { adapter, destination, handler, revoke } = await request(true)
    expect(
      await adapter.resolveCardDecision({
        ...destination,
        conversationKey: "other-group",
        notificationId: "retry",
        choice: "continue"
      })
    ).toContain("失效")
    revoke()
    expect(
      await adapter.resolveCardDecision({ ...destination, notificationId: "retry", choice: "stop" })
    ).toContain("失效")
    expect(handler).not.toHaveBeenCalled()
    expect(service.get("retry")?.status).toBe("pending")
  })

  it("keeps the App action available if both card and text delivery fail", async () => {
    dependencies.cardPublish.mockRejectedValueOnce(new Error("gateway unavailable"))
    const { fallback, adapter, destination } = await request(false)
    // Initial card transport failure still has the normal durable text fallback.
    expect(dependencies.enqueue).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
    dependencies.enqueue.mockRejectedValueOnce(new Error("outbox failure"))
    const note = service.get("retry")!
    const { projectHarnessNotification } = await import("../../shared/harness-notifications")
    await expect(adapter.publish(projectHarnessNotification(note)!)).rejects.toThrow(
      "outbox failure"
    )
    expect(fallback).toHaveBeenCalledWith("retry")
    expect(service.get("retry")?.status).toBe("pending")
    expect(destination.conversationKey).toBe("bot-group")
  })
})

describe("Bot Feature stage decisions in the selected Zhaohu conversation", () => {
  beforeEach(() => {
    const snapshot = {
      runId: "managed",
      currentSession: { threadId: "thread" },
      decisionBaseline: { nodeId: "review" }
    }
    vi.doMock("../harness-board/service", () => ({ getHarnessFeatureBinding: async () => ({}) }))
    vi.doMock("../harness-board/managed-run-store", () => ({
      managedRunStore: {
        getRun: () => ({ snapshot }),
        findRunningRun: () => ({ snapshot }),
        appendEvent: vi.fn()
      }
    }))
    vi.doMock("./event-reporter", () => ({ trackEvent: vi.fn() }))
    vi.doMock("./im/remote-approval-service", () => ({ imRemoteApprovalService: {} }))
    vi.doMock("./im/remote-user-input-service", () => ({ imRemoteUserInputService: {} }))
    dependencies.enqueue.mockResolvedValue([])
  })
  afterEach(() => {
    vi.doUnmock("../harness-board/service")
    vi.doUnmock("../harness-board/managed-run-store")
    vi.doUnmock("./event-reporter")
    vi.doUnmock("./im/remote-approval-service")
    vi.doUnmock("./im/remote-user-input-service")
  })
  async function request(card: boolean, channel: "group" | "dm" = "group") {
    dependencies.cardAccepted = card
    const { botInteractionRoutes } = await import("./im/bot-interaction-route")
    const { initializeImHumanGateChannel, imHumanGateAdapter: adapter } =
      await import("./im/human-gate-adapter")
    const { initializeHumanGateSource, requestHumanGate } =
      await import("../harness-board/human-gate-service")
    const recordDecision = vi.fn(async () => true)
    initializeHumanGateSource({ recordDecision, failConflict: async () => true })
    initializeImHumanGateChannel()
    botInteractionRoutes.setTransport(() => true)
    const original: import("./im/bot-interaction-route").BotInteractionRoute = {
      principalId: "owner",
      conversationKey: "group-a",
      threadId: "thread",
      realm: "gateway",
      kind: "group",
      prefix: "",
      botEventId: "original-event",
      isCurrent: () => true,
      featureGate: {
        projectId: "project",
        slug: "feature",
        projectName: "市场",
        featureName: "周报",
        threadTitle: "需求评审",
        publicText: (text) => text.replace("/private/plan.md", "plan.md"),
        onUndeliverable: vi.fn()
      }
    }
    const destination = {
      principalId: original.principalId,
      conversationKey: channel === "dm" ? "dm-owner" : original.conversationKey
    }
    const release = botInteractionRoutes.registerThread("thread", {
      route: original,
      forQuestion: () =>
        channel === "dm"
          ? { ...original, ...destination, kind: "dm", botEventId: undefined }
          : original
    })
    const outcome = requestHumanGate({
      projectId: "project",
      featureId: "feature",
      threadId: "thread",
      runtimeThreadId: "thread",
      hookId: "review",
      hookPluginId: "dev",
      harnessPluginId: "dev",
      message: "确认 /private/plan.md"
    }).then(
      (lease) => {
        lease.release()
        return "approved"
      },
      (error) => error.message
    )
    await vi.waitFor(() => expect(dependencies.cardPublish).toHaveBeenCalledTimes(1))
    const id = service.pending()[0].notificationId
    expect(dependencies.cardPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        ...destination,
        kind: "human_gate",
        botEventId: channel === "dm" ? undefined : "original-event",
        requestRef: id
      })
    )
    expect(dependencies.grant).not.toHaveBeenCalled()
    return { adapter, destination, id, outcome, release, recordDecision }
  }

  it("only accepts the private stage approval when the run started in a group", async () => {
    const { adapter, destination, id, outcome, recordDecision } = await request(true, "dm")
    const approve = (conversationKey: string) =>
      adapter.resolveCardDecision({
        ...destination,
        conversationKey,
        notificationId: id,
        decision: "approve"
      })
    expect(await approve("group-a")).toContain("失效")
    expect(service.get(id)?.status).toBe("pending")
    expect(await approve(destination.conversationKey)).toBeNull()
    expect(await outcome).toBe("approved")
    expect(recordDecision).toHaveBeenCalledOnce()
  })

  it("advances the original run once despite a racing desktop rejection", async () => {
    const { adapter, destination, id, outcome, recordDecision } = await request(true)
    const rendered = JSON.stringify(dependencies.cardInteractions.get(id)?.content)
    for (const word of ["市场", "周报", "批准推进", "拒绝并终止", "@机器人"])
      expect(rendered).toContain(word)
    expect(rendered).not.toContain("/private/")
    const approve = (conversationKey: string) =>
      adapter.resolveCardDecision({
        ...destination,
        conversationKey,
        notificationId: id,
        decision: "approve"
      })
    expect(await approve("group-b")).toContain("失效")
    expect(service.get(id)?.status).toBe("pending")
    const [card, desktop] = await Promise.all([
      approve("group-a"),
      actions.decideNotification({ notificationId: id, action: "reject" }, { channel: "desktop" })
    ])
    expect(card).toBeNull()
    expect(desktop.applied).toBe(false)
    expect(await outcome).toBe("approved")
    expect(recordDecision).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        runId: "managed",
        threadId: "thread",
        decision: "approve",
        channel: "im"
      })
    )
    expect(dependencies.cardResolveDetached).toHaveBeenCalledTimes(1)
  })

  it("falls back to a group short code when the gateway declines the card and rejects only the original run", async () => {
    const { id, outcome, recordDecision } = await request(false)
    const { handleBotImInteractionCommand } = await import("./im/bot-interaction-command")
    const text = JSON.stringify(dependencies.enqueue.mock.calls[0])
    const code = text.match(/门禁拒绝 ([A-F0-9]{6})/)?.[1]
    expect(code).toBeDefined()
    expect(text).toContain("@机器人")
    expect(text).not.toContain("/private/")
    const send = (conversationKey: string, command: string) =>
      handleBotImInteractionCommand(
        {
          route: { kind: "group", senderId: "group-member" },
          event: { conversationKey, message: { text: command } }
        } as never,
        "owner",
        "incoming-" + command
      )
    await send("group-b", "/门禁拒绝 " + code)
    await send("group-a", "/批准 " + code)
    expect(service.get(id)?.status).toBe("pending")
    await send("group-a", "/门禁拒绝 " + code)
    expect(await outcome).toContain("终止")
    await send("group-a", "/门禁拒绝 " + code)
    expect(recordDecision).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        runId: "managed",
        decision: "reject",
        channel: "im"
      })
    )
  })

  it("keeps desktop control after the source binding closes", async () => {
    const { adapter, destination, id, release, outcome } = await request(true)
    release()
    expect(
      await adapter.resolveCardDecision({ ...destination, notificationId: id, decision: "approve" })
    ).toContain("失效")
    expect(service.get(id)?.status).toBe("pending")
    await actions.decideNotification(
      { notificationId: id, action: "approve" },
      { channel: "desktop" }
    )
    expect(await outcome).toBe("approved")
    expect(service.get(id)?.channel).toBe("desktop")
  })

  it("keeps the human gate open if the Bot command expires waiting for the feature lock", async () => {
    const { adapter, destination, id, outcome, recordDecision } = await request(false)
    const code = JSON.stringify(dependencies.enqueue.mock.calls[0]).match(/门禁批准 ([A-F0-9]{6})/)![1]
    let current = true
    const submit = () => adapter.resolveCode({ ...destination, code, decision: "approve", isCurrent: () => current })
    const pending = submit()
    current = false
    await pending
    expect(recordDecision).not.toHaveBeenCalled()
    expect(service.get(id)?.status).toBe("pending")
    current = true
    await submit()
    expect(await outcome).toBe("approved")
    expect(recordDecision).toHaveBeenCalledOnce()
  })
})
