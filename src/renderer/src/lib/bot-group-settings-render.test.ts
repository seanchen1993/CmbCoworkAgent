import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { BotClient, BotDefinition, BotGroup } from "../../../shared/bots/contracts"
import type { BotImConversation } from "../../../shared/bots/im-channel"

vi.mock("@/components/ui/dialog", () => {
  const content = ({ children }: { children: unknown }) => children
  return {
    Dialog: content,
    DialogContent: content,
    DialogDescription: content,
    DialogFooter: content,
    DialogHeader: content,
    DialogTitle: content
  }
})
vi.mock("../components/bots/BotDeleteDialog", () => ({ BotDeleteDialog: () => null }))
vi.mock("../components/bots/BotAvatar", () => ({ BotAvatar: () => null }))
import { BotGroupEditor } from "../components/bots/BotGroupEditor"
import { BotImGroupConnection } from "../components/bots/BotImGroupConnection"
import { BotImChannelDialog } from "../components/bots/BotImChannelDialog"
import { BotGroupChatStart } from "../components/bots/BotGroupChatStart"
import { groupStartDraft } from "../components/bots/use-group-start-selection"
import { ImGroupComposer } from "../components/bots/ImGroupComposer"
import { BotContextBanner } from "../components/bots/BotContextBanner"
import { configurablePublicationMode, groupPublicationOptions } from "./bot-group-publication"

afterEach(() => vi.unstubAllGlobals())
const group = {
  id: "history",
  hostId: "local",
  name: "Retained history",
  memberIds: [],
  version: 3
} satisfies BotGroup
const render = (value: BotGroup | null, nameOnly = true) => {
  vi.stubGlobal("document", { activeElement: null })
  return renderToStaticMarkup(
    createElement(BotGroupEditor, {
      group: value,
      bots: [],
      client: {} as BotClient,
      nameOnly,
      onClose() {},
      onSaved() {}
    })
  )
}

describe("group metadata editor", () => {
  it("allows an existing empty historical group to save its name in either editor mode", () => {
    for (const nameOnly of [true, false]) {
      const html = render(group, nameOnly)
      expect(html).toMatch(/<button[^>]*>保存<\/button>/)
      expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>保存<\/button>/)
    }
  })
  it("keeps empty creation and blank names disabled", () => {
    for (const value of [null, { ...group, name: "  " }])
      expect(render(value, false)).toMatch(/<button[^>]*disabled=""[^>]*>保存<\/button>/)
  })
  it("keeps ordinary populated group renaming available", () => {
    expect(render({ ...group, memberIds: ["member"] })).not.toMatch(
      /<button[^>]*disabled=""[^>]*>保存<\/button>/
    )
  })
})

const room: BotImConversation = {
  id: "payments", bindingId: "payments", botId: "xiaor", groupScopeId: "payments",
  title: "支付群", state: "active", connected: true, contextMode: "connect_current",
  activity: { kind: "im", id: "payments", version: 1, updatedAt: 1, unread: false, preview: "" }
}
const bot = { id: "xiaor", name: "小 R" } as BotDefinition

it("offers the main DM after direct group linking and never promises to remove it", () => {
  vi.stubGlobal("localStorage", { getItem: () => null })
  const linked = { ...bot, threadId: "main", threadContext: {
    threadId: "main", revision: 1, groupScopeId: room.id, mode: "connect_current" as const
  } }
  const renderDialog = (values: Partial<BotImConversation>) => renderToStaticMarkup(
    createElement(BotImChannelDialog, {
      bot: linked, client: { hostId: "local", im: {} } as BotClient,
      group: { ...room, bindingVersion: 1, threadId: "main", ...values },
      onClose: vi.fn(), onOpenWork: vi.fn()
    })
  )
  expect(renderDialog({})).toContain('aria-label="接入招乎私聊"')
  expect(renderDialog({ ownerDm: { connected: true } })).toContain('aria-label="管理招乎私聊"')
  expect(renderDialog({ contextMode: "independent", threadId: "separate" })).toContain('aria-label="接入招乎私聊"')
  for (const item of [{ state: "revoked" }, { contextMode: "reuse_bot_thread" }, { spaceProjectId: "p" }] as const)
    expect(renderDialog(item)).not.toContain('aria-label="接入招乎私聊"')
  const start = renderToStaticMarkup(createElement(BotGroupChatStart, {
    bot, works: undefined, draft: { ...groupStartDraft(), start: "current" },
    workIds: [], summary: "", noRecentRuns: true, recentFailed: false, disabled: false,
    legacyTaskRetry: false, onChange: vi.fn(), onRetry: vi.fn()
  }))
  expect(start).toContain("将群接到当前 Bot 对话")
  expect(start).toContain("在 App 或招乎私聊交办新任务时，Bot 默认把结果和交付文件发到群里")
  expect(start).not.toContain("原招乎私聊连接会解除")
})

it("keeps the discussion header clear while retaining sync and legacy sharing notices", () => {
  const banner = (mode: "connect_current" | "reuse_bot_thread", sync = false) =>
    renderToStaticMarkup(createElement(BotContextBanner, {
      bot: { ...bot, threadContext: { threadId: "main", revision: 1, groupLabel: room.title, mode } }, sync
    }))
  expect(banner("connect_current")).toBe("")
  expect(banner("connect_current", true)).toContain("当前交流同步到「支付群」")
  expect(banner("reuse_bot_thread")).toContain("主对话与「支付群」共享")
})

const connection = (group: BotImConversation) => renderToStaticMarkup(createElement(BotImGroupConnection, {
  bot, group, status: { connected: true, available: true }, binding: null, busy: false,
  refreshing: false, waitingReceipt: false, onRefresh: vi.fn(), onDisconnect: vi.fn(),
  onReconnect: vi.fn(), saveMode: vi.fn()
}))

it("uses the saved group mode outside settings only when the current binding supports it", () => {
  expect(configurablePublicationMode(room, true)).toBe("key_updates")
  for (const publicationMode of ["key_updates", "sync_conversation", "manual"] as const) {
    expect(configurablePublicationMode({ ...room, connected: false, publicationMode }, true)).toBe(publicationMode)
  }
  expect(configurablePublicationMode(room, false)).toBeUndefined()
  for (const values of [{ state: "revoked" }, { spaceProjectId: "board" }, { contextMode: "reuse_bot_thread" }] as const) {
    const group = { ...room, ...values }
    expect(configurablePublicationMode(group, true)).toBeUndefined()
    expect(connection(group)).not.toContain('type="radio"')
  }
})

it("defaults existing groups to key updates and shows which messages the Bot can reference", () => {
  const html = connection(room)
  expect(html).toContain("<legend>哪些内容同步到招乎群？</legend>")
  expect(html.match(/type="radio"/g)).toHaveLength(3)
  expect(html).toContain("同步工作交流")
  expect(html).toMatch(/checked=""[^>]*\/><span><strong>关键更新/)
  expect(html).toContain("自动同步任务结果、交付文件和协作请求")
  expect(html).toContain("由你选择发群内容，群内交办仍会回复")
  expect(html).not.toContain("@ 成员不会改变同步方式")
  expect(html).not.toContain("请 Bot 代为 @")
  expect(html).toContain("开启同步前的聊天记录不会补发")
  expect(html).toContain("可能提到你们在 App 聊过的事")
  expect(connection({ ...room, spaceProjectId: "board" })).not.toContain("哪些内容同步到招乎群？")
})

it("describes what group members receive when syncing, without implying access to a separate Bot chat", () => {
  expect(groupPublicationOptions(room)).toEqual(groupPublicationOptions({ ...room, contextMode: "independent" }))
  expect(groupPublicationOptions({ ...room, spaceProjectId: "board" })[0][1]).toContain("允许发群的任务")
  const synced = connection({ ...room, publicationMode: "sync_conversation" })
  expect(synced.match(/type="radio"/g)).toHaveLength(3)
  expect(synced).toMatch(/checked=""[^>]*\/><span><strong>同步工作交流/)
  expect(synced).toContain("开启同步前的聊天记录不会补发")
  expect(synced).toContain("关联的招乎私聊")
  expect(synced).not.toContain("原话不会自动发群")
  const separate = connection({ ...room, contextMode: "independent", publicationMode: "sync_conversation" })
  expect(separate.match(/type="radio"/g)).toHaveLength(3)
  expect(separate).toContain("自动同步任务结果、交付文件和协作请求")
  expect(separate).toContain("同步日常对话、任务进展和附件")
  expect(separate).toContain("由你选择发群内容，群内交办仍会回复")
  expect(separate).not.toContain("直接发给「小 R」")
  expect(separate).not.toContain("可能提到你们在 App 聊过的事")
})

it.each([
  ["app", "给 小 R 发消息…"],
  ["sync", "发到「支付群」"],
  ["group", "发到「支付群」"]
] as const)("shows the %s destination in one composer", (intent, label) => {
  const html = renderToStaticMarkup(createElement(ImGroupComposer, {
    client: { hostId: "local", im: { setPublicationMode: vi.fn(), attachFiles: vi.fn() } } as unknown as BotClient,
    conversation: room, botName: bot.name, intent
  }))
  expect(html).toContain(`placeholder="${label}"`)
  expect(html.includes('aria-label="发群方式"')).toBe(intent !== "group")
  if (intent === "app") expect(html).toContain('title="关键更新 · 支付群"')
  expect(html).toContain('aria-label="添加文件"')
  expect(html).not.toContain("<select")
})

it.each(["key_updates", "manual", "sync_conversation"] as const)(
  "shows the same in-composer menu for project posts (%s) when channel controls are available", publicationMode => {
    const conversation = { ...room, spaceProjectId: "project", publicationMode }
    const renderComposer = (hasChannels: boolean) => renderToStaticMarkup(createElement(ImGroupComposer, {
      client: { hostId: "local", im: { setPublicationMode: vi.fn() } } as unknown as BotClient,
      conversation, intent: publicationMode === "sync_conversation" ? "group" : "app",
      channelHint: hasChannels ? { label: "同步至支付群" } : undefined
    }))
    expect(renderComposer(true)).toContain('aria-label="发群方式"')
    expect(renderComposer(false)).not.toContain('aria-label="发群方式"')
  }
)

it("keeps the audience visible without a channel management shortcut when settings are unavailable", () => {
  const html = renderToStaticMarkup(createElement(ImGroupComposer, {
    client: { hostId: "local" } as BotClient, conversation: room, intent: "app", channelHint: { label: "仅本人" }
  }))
  expect(html).toContain("仅本人")
  expect(html).not.toMatch(/查看消息渠道|aria-haspopup="dialog"|aria-label="发群方式"/)
})

it("lets users draft offline with one cue in the empty group composer", () => {
  const html = renderToStaticMarkup(createElement(ImGroupComposer, {
    client: { hostId: "local" } as BotClient, conversation: { ...room, connected: false }
  }))
  expect(html).toContain('placeholder="招乎离线，可以先写草稿"')
  expect(html).toMatch(/<button[^>]*disabled/)
  expect(html).not.toMatch(/<textarea[^>]*disabled|<p\b/)
})
