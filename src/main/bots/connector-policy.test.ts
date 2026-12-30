import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { botConnectorIds } from "./connector-policy"
import { canSteerBotTask } from "./continuation"
import type { BotTask } from "../../shared/bots/contracts"
import { LocalBotHost } from "./host"

const profile = { name: "A", instructions: "", modelRef: null, color: "#ea2845" }
let db: NativeSqliteAdapter
let store: BotStore
beforeEach(() => {
  db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  store = new BotStore(db)
})
afterEach(() => {
  db.close()
})

describe("Bot connector permissions at execution", () => {
  it("scopes private, personal IM, IM group, project and group-synced work independently", () => {
    const bot = store.create({
      ...profile,
      allowedConnectorIds: ["personal", "team"],
      groupConnectorIds: ["team"]
    })
    const root = store.enqueue({ botId: bot.id, requestId: "desktop", message: "hello" })
    const source = {
      bindingId: "im",
      conversationId: "chat",
      grantVersion: 1,
      transport: "im" as const,
      audienceKey: "im:im",
      eventId: "event",
      messageId: "message",
      senderId: "user"
    }
    const groupContext = { threadId: "group", revision: 2, groupScopeId: "im", connected: false }
    const access = (patch: Partial<BotTask>) => botConnectorIds(store, { ...root, ...patch })
    expect(access({})).toEqual(["personal", "team"])
    expect(access({ mockSource: { ...source, personal: true } })).toEqual(["personal", "team"])
    expect(access({ spaceId: "project" })).toEqual(["personal", "team"])
    expect(access({ mockSource: source })).toEqual(["team"])
    expect(access({ threadContext: groupContext })).toEqual(["team"])
    expect(access({ workId: "task", origin: { kind: "user", groupReplySource: source } })).toEqual([
      "team"
    ])
    expect(access({ origin: { kind: "user", appGroupBindingId: "im" } })).toEqual(["team"])
    expect(
      access({ origin: { kind: "schedule", scheduleId: "scheduled" }, threadContext: groupContext })
    ).toEqual(["team"])
    expect(
      access({
        origin: { kind: "work", sourceTaskId: "source", projectGroupRequest: true },
        spaceId: "project"
      })
    ).toEqual(["team"])
    vi.spyOn(store, "getWork").mockReturnValue({ syncToGroup: true } as ReturnType<
      BotStore["getWork"]
    >)
    const channels = vi.spyOn(store, "spaceImTargets").mockReturnValue([])
    expect(access({ workId: "task", spaceId: "project" })).toEqual(["personal", "team"])
    channels.mockReturnValue([{ binding: { kind: "group" } }] as ReturnType<
      BotStore["spaceImTargets"]
    >)
    expect(access({ workId: "task", spaceId: "project" })).toEqual(["team"])
  })

  it("keeps project group follow-ups, callbacks and repairs out of the private execution", () => {
    const bot = store.create({
      ...profile,
      allowedConnectorIds: ["private", "team"],
      groupConnectorIds: ["team"]
    })
    const root = store.enqueue({ botId: bot.id, requestId: "desktop", message: "hello" })
    const desktop = { ...root, workId: "item", spaceId: "project" }
    const group: BotTask = {
      ...desktop,
      id: "group",
      origin: {
        kind: "work",
        dispatch: "follow_up",
        sourceTaskId: "chat",
        projectGroupRequest: true
      }
    }
    expect(canSteerBotTask(desktop, group)).toBe(false)
    expect(canSteerBotTask(group, desktop)).toBe(false)
    expect(canSteerBotTask(group, { ...group, id: "next" })).toBe(true)
    const callback: BotTask = {
      ...desktop,
      id: "job",
      origin: {
        kind: "notification",
        notificationKind: "command",
        key: "job",
        sourceTaskId: group.id
      }
    }
    const review: BotTask = {
      ...root,
      spaceId: "project",
      id: "review",
      origin: {
        kind: "work_result",
        workTitle: "item",
        workId: "item",
        workThreadId: desktop.threadId,
        executionState: "completed",
        executionTaskId: callback.id
      }
    }
    const repair: BotTask = {
      ...desktop,
      id: "repair",
      origin: {
        kind: "work",
        dispatch: "repair",
        sourceTaskId: review.id
      }
    }
    vi.spyOn(store, "getWork").mockReturnValue({ syncToGroup: false } as ReturnType<
      BotStore["getWork"]
    >)
    vi.spyOn(store, "getTask").mockImplementation(
      (id) => [group, callback, review].find((task) => task.id === id)!
    )
    expect(botConnectorIds(store, desktop)).toEqual(["private", "team"])
    for (const task of [group, callback, review, repair])
      expect(botConnectorIds(store, task)).toEqual(["team"])
  })

  it("limits nested delegates and their continuations to the intersection of the handoff chain", () => {
    const a = store.create({ ...profile, allowedConnectorIds: ["a", "common"] })
    const b = store.create({ ...profile, name: "B", allowedConnectorIds: ["b", "common"] })
    const c = store.create({ ...profile, name: "C", allowedConnectorIds: null })
    const root = store.enqueue({ botId: a.id, requestId: "root", message: "hello" })
    store.transition(root.id, "running")
    const peer = store.delegate(root.id, b.id, "Review", "first")
    store.transition(peer.id, "running")
    const nested = store.delegate(peer.id, c.id, "Verify", "second")
    expect(botConnectorIds(store, nested)).toEqual(["common"])
    expect(
      botConnectorIds(store, {
        ...nested,
        id: "wake",
        origin: {
          kind: "notification",
          key: "job",
          notificationKind: "workflow",
          sourceTaskId: nested.id,
          rootTaskId: root.id
        }
      })
    ).toEqual(["common"])
    store.update({ ...a, expectedVersion: a.version, allowedConnectorIds: ["a"] })
    expect(botConnectorIds(store, nested)).toEqual([])
    expect(
      botConnectorIds(store, {
        ...peer,
        origin: {
          kind: "bot",
          fromBotId: a.id,
          rootTaskId: "pruned",
          depth: 1,
          expectsReply: true
        }
      })
    ).toEqual([])
  })

  it("rechecks the grant on a live host and expires access with its lease", async () => {
    const bot = store.create({ ...profile, allowedConnectorIds: null })
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const host = new LocalBotHost(store, {
      onAvailable: () => () => {},
      acquire: () => ({
        release: vi.fn(),
        async execute() {
          await done
          return { state: "completed" }
        }
      })
    })
    try {
      const task = host.send({ botId: bot.id, requestId: "live", message: "hello" })
      await vi.waitFor(() => expect(host.connectorIdsForTask(task.id)).toBeNull())
      host.update({ ...bot, expectedVersion: bot.version, allowedConnectorIds: ["one"] })
      expect(host.connectorIdsForTask(task.id)).toEqual(["one"])
      finish()
      await vi.waitFor(() => expect(host.connectorIdsForTask(task.id)).toEqual([]))
    } finally {
      finish()
      await host.stop()
    }
  })
})
