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
import { ImGroupComposer } from "../components/bots/ImGroupComposer"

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
const connection = (group: BotImConversation) => renderToStaticMarkup(createElement(BotImGroupConnection, {
  bot, group, status: { connected: true, available: true }, binding: null, busy: false,
  refreshing: false, waitingReceipt: false, onRefresh: vi.fn(), onDisconnect: vi.fn(),
  onReconnect: vi.fn(), saveMode: vi.fn()
}))

it("defaults existing groups to key updates and shows which messages the Bot can reference", () => {
  const html = connection(room)
  expect(html).toContain("<legend>App 里的哪些消息会发到本群？</legend>")
  expect(html.match(/type="radio"/g)).toHaveLength(3)
  expect(html).toMatch(/checked=""[^>]*\/><span><strong>关键更新/)
  expect(html).toContain("群里交办的事，Bot 只报重点")
  expect(html).toContain("你来决定哪些进展发到群里")
  expect(html).toContain("需要确认时 Bot 会来问，有了结果也会告诉大家")
  expect(html).toContain("原话不会自动发群")
  expect(html).toContain("可能提到你们在 App 聊过的事")
  expect(connection({ ...room, spaceProjectId: "board" })).not.toContain("App 里的哪些消息会发到本群？")
})

it("describes what group members receive when syncing, without implying access to a separate Bot chat", () => {
  const synced = connection({ ...room, publicationMode: "sync_conversation" })
  expect(synced).toContain("除了关键更新，群里还能看到你在 App 里直接发给「小 R」的消息和 Bot 的回复")
  expect(synced).toContain("开启同步前的聊天记录不会补发")
  expect(synced).not.toContain("原话不会自动发群")
  const separate = connection({ ...room, contextMode: "independent", publicationMode: "sync_conversation" })
  expect(separate).toContain("你在本群的 App 对话里发的消息和 Bot 的回复")
  expect(separate).not.toContain("直接发给「小 R」")
  expect(separate).not.toContain("可能提到你们在 App 聊过的事")
})

it.each([
  ["app", "在 App 中和「小 R」讨论", "Bot 回答群成员时，仍可能参考这里聊过的内容"],
  ["sync", "当前交流同步到「支付群」", "群成员会看到你的原话和 Bot 的回复"],
  ["group", "发到「支付群」", "发到「支付群」 · 群成员可见"]
] as const)("labels the %s composer with the audience before sending", (intent, label, hint) => {
  const html = renderToStaticMarkup(createElement(ImGroupComposer, {
    client: { hostId: "local" } as BotClient, conversation: room, botName: bot.name, intent
  }))
  expect(html).toContain(`placeholder="${label}"`)
  if (hint) expect(html).toContain(hint)
})
