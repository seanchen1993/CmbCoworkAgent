import { describe, expect, it } from "vitest"
import type { BotDefinition, BotSnapshot } from "../../../shared/bots/contracts"
import type { BotImConversation } from "../../../shared/bots/im-channel"
import type { BotProjectConfig } from "../../../shared/bots/work"
import { botMessageChannels, canRetryDmBinding } from "./bot-message-channels"

const bot = { id: "bot", threadId: "main" } as BotDefinition
const room = {
  id: "room", title: "支付协作群", botId: bot.id, state: "active", connected: true,
  contextMode: "independent", publicationMode: "sync_conversation", threadId: "room-thread",
  bindingId: "external", bindingVersion: 2
} as BotImConversation
const projectRoom = { ...room, id: "bound", threadId: "project-main", spaceProjectId: "p" }
const channels: Pick<BotSnapshot, "imAttention" | "imConversations" | "personalIm"> = {
  imAttention: "dm",
  personalIm: [{ botId: bot.id, connected: true, publicationMode: "sync_conversation" }],
  imConversations: [room, projectRoom, { ...room, id: "revoked", state: "revoked" }, { ...room, id: "foreign", botId: "other" }]
}
const project = { mainThreadId: projectRoom.threadId, projectId: "p", defaultBotId: bot.id, imChannels: [
  { channelType: "group", state: "active", syncEnabled: true, bindingId: projectRoom.id, label: room.title, connected: true },
  { channelType: "dm", state: "active", syncEnabled: true, bindingId: "private", connected: true }
] } as BotProjectConfig

it("重新打开私聊接入时丢弃与当前绑定冲突的重试，保留回执未知的原操作", () => {
  const current = { id: "dm", botId: "other", version: 3 }
  const confirmed = { bindingId: current.id, botId: current.botId, version: current.version }
  expect(canRetryDmBinding(null, current)).toBe(false)
  expect(canRetryDmBinding(undefined, current)).toBe(false)
  expect(canRetryDmBinding(confirmed, current)).toBe(true)
  expect(canRetryDmBinding(confirmed, { ...current, version: 4 })).toBe(false)
  expect(canRetryDmBinding(confirmed, { ...current, id: "new" })).toBe(false)
  expect(canRetryDmBinding(confirmed, { ...current, botId: "changed" })).toBe(false)
  expect(canRetryDmBinding(confirmed, undefined)).toBe(true)
  expect(canRetryDmBinding(null, undefined)).toBe(true)
})

describe("Bot 消息渠道", () => {
  it("主对话没有接群时隐藏发送范围，保留消息渠道摘要", () => {
    expect(botMessageChannels(bot, {})).toMatchObject({ summary: "App", label: undefined })
    expect(botMessageChannels(bot, { imConversations: [room] }))
      .toMatchObject({ summary: "App · 1 个独立招乎群", label: undefined })
    expect(botMessageChannels(bot, channels, { ...project, imChannels: project.imChannels!.filter(c => c.channelType === "dm") }))
      .toMatchObject({ summary: "App · 招乎私聊", label: undefined })
  })
  it("普通 Bot 只把独立群计入接入摘要，主对话不自动发给这些群", () => {
    const model = botMessageChannels(bot, channels)
    expect(model.summary).toBe("App · 招乎私聊 · 1 个独立招乎群")
    expect(model.label).toBeUndefined()
    expect(model.independent.map(c => c.conversation?.id)).toEqual(["room"])
    expect(model.group).toBeUndefined()
  })
  it.each(["manual", "key_updates", "sync_conversation"] as const)("本人私聊接收 Bot 输出，忽略历史设置 %s", mode => {
    const personalIm = [{ botId: bot.id, connected: false, publicationMode: mode }]
    const model = botMessageChannels(bot, { ...channels, personalIm })
    expect(model.dm?.connected).toBe(false)
    expect(model.label).toBeUndefined()
    expect(model.toDm).toBe(true)
  })
  it("接入群专属会话的私聊不再显示为主对话渠道", () => {
    const model = botMessageChannels(bot, { ...channels,
      personalIm: [{ botId: bot.id, connected: true, dmGroup: { id: room.id, version: 2 } }] })
    expect(model.dm).toBeUndefined()
    expect(model.label).toBeUndefined()
  })
  it("项目的群同步与私聊互不覆盖", () => {
    const model = botMessageChannels(bot, { ...channels,
      imConversations: [{ ...projectRoom, publicationMode: "manual" }] }, project)
    expect(model.toGroup).toBe(false)
    expect(model.label).toBe("仅本人")
    expect(model.group?.mode).toBe("手动汇报")
  })
  it("切换到项目的私聊不会在普通 Bot 主对话中显示", () => {
    const model = botMessageChannels(bot, { ...channels, personalIm: [{ botId: bot.id, connected: true, projectId: "p" }] })
    expect(model.dm).toBeUndefined()
    expect(model.label).toBeUndefined()
  })
  it("群接到主对话后保留本人私聊，切换期间不推断群投递目标", () => {
    const shared = { ...bot, threadContext: { mode: "connect_current", threadId: bot.threadId, revision: 2 } } as BotDefinition
    expect(botMessageChannels(shared, channels)).toMatchObject({ unavailable: true, label: "群连接不可用" })
    const current = { ...room, id: "main-group", contextMode: "connect_current", threadId: bot.threadId } as const
    const model = botMessageChannels(shared, { ...channels, imConversations: [current, room] })
    expect(model.summary).toBe("App · 招乎私聊 · 招乎群 · 1 个独立招乎群")
    expect(model.label).toBe("同步至支付协作群")
    expect(model.dm?.connected).toBe(true)
    expect(botMessageChannels(shared, { ...channels,
      personalIm: [{ botId: bot.id, connected: true, dmGroup: { id: room.id, version: 2 } }]
    }).dm).toBeUndefined()
    expect(botMessageChannels(shared, { ...channels,
      personalIm: [{ botId: bot.id, connected: true, projectId: "p" }]
    }).dm).toBeUndefined()
    expect(botMessageChannels(shared, { ...channels, imConversations: [{ ...current, publicationMode: "key_updates" }] }).label)
      .toBe("仅本人")
  })
  it.each([
    [true, true, "同步至支付协作群"],
    [true, false, "仅本人"],
    [false, true, "同步至支付协作群"],
    [false, false, "仅本人"]
  ] as const)("项目对话按当前设置显示发送范围，私聊 %s，群聊 %s", (dm, group, label) => {
    const model = botMessageChannels(bot, { ...channels,
      imConversations: [{ ...projectRoom, publicationMode: group ? "sync_conversation" : "key_updates" }] },
      { ...project, imChannels: project.imChannels!.map(c => c.channelType === "dm"
        ? { ...c, publicationMode: dm ? "sync_conversation" : "manual" } : c) })
    expect(model.summary).toBe("App · 招乎私聊 · 招乎群")
    expect(model.label).toBe(label)
    expect(model.attention).toBe("dm")
    expect(model.independent).toEqual([])
  })
  it("本人私聊不再依赖同步设置", () => {
    expect(botMessageChannels(bot, { personalIm: [{ botId: bot.id, connected: true }] }).label).toBeUndefined()
  })
})
