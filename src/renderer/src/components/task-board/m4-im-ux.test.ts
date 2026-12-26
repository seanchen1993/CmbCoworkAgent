import { createElement, type PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, expect, it, vi } from "vitest"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import type { BotProjectConfig, BotSpaceImChannel } from "../../../../shared/bots/work"
import { BotConversationHeader } from "../bots/BotConversationHeader"
import { BotImChannelDialog } from "../bots/BotImChannelDialog"
import { BotProjectConversationRows } from "../bots/BotProjectConversationRows"
import { DEFAULT_BOT_VIEW, useBotViewStore } from "../bots/view-store"
import { ProjectDetailTabs } from "../harness-board/ProjectDetailTabs"
import { BotsHubView } from "./BotsHubView"
import { BotSurfaceSwitcher } from "./BotSurfaceSwitcher"
import { ProjectBotBindingSection, ProjectImChannels } from "./ProjectBotBindingSection"
import { prepareCreatedProjectIm } from "./ProjectImBindingDialogs"
import { ProjectZhaohuBadge } from "./ProjectZhaohuBadge"
import { TaskDetailDrawer } from "./TaskDetailDrawer"
import { boardWork } from "./board-test-fixture"

const data = vi.hoisted(() => ({
  value: undefined as BotProjectConfig | null | undefined,
  personalIm: [] as Array<{ botId: string; connected: boolean }>,
  embedded: vi.fn()
}))
vi.mock("../bots/use-bots", () => ({
  useBots: () => ({ snapshot: { bots: [{ id: "bot-a", name: "项目助手", color: "#123456" }], personalIm: data.personalIm } }),
  useLocalBotsUnread: () => false
}))
vi.mock("../bots/view-store", async original => {
  const actual = await original<typeof import("../bots/view-store")>()
  const useBotViewStore = Object.assign(
    <T,>(select: (state: ReturnType<typeof actual.useBotViewStore.getState>) => T) =>
      select(actual.useBotViewStore.getState()),
    actual.useBotViewStore
  )
  return { ...actual, useBotViewStore }
})
vi.mock("../bots/BoardBotConversation", () => ({
  BoardBotConversation: (props: unknown) => {
    data.embedded(props)
    return createElement("div", null, "项目对话内容")
  }
}))
vi.mock("@radix-ui/react-dialog", async original => ({
  ...await original<typeof import("@radix-ui/react-dialog")>(),
  Portal: ({ children }: PropsWithChildren) => children
}))
vi.mock("./use-task-board", async original => ({
  ...await original<typeof import("./use-task-board")>(),
  useProjectBotConfig: () => ({ value: data.value, refresh: vi.fn() }),
  useBoardSidebar: () => ({ value: { projects: [{ projectId: "project-a", name: "审批项目", activeCount: 4, preview: [] }], historyProjects: [],
    allActiveCount: 7, runningCount: 0, attentionCount: 0, unassignedCount: 3 } }),
  useBoardBots: () => ({ value: [bot] }),
  useProjectActiveCount: () => undefined
}))

const bot = { id: "bot-a", name: "项目助手", color: "#123456" } as BotDefinition
const config: BotProjectConfig = { projectId: "project-a", spaceId: "space-a", defaultBotId: "bot-a",
  mainThreadId: "bot-space-a", hasTaskHistory: false, createdAt: 1, updatedAt: 1 }
const group: BotSpaceImChannel = { spaceId: config.spaceId, botId: bot.id, channelType: "group",
  bindingId: "local-group", externalBindingId: "group", label: "审批群", conversationKey: "group", state: "active",
  connected: true, syncEnabled: true, createdAt: 1, updatedAt: 1 }
const setSpaceImDmSync = vi.fn(async () => config)
const client = { hostId: "local", im: {}, board: {}, projectConfig: { setSpaceImDmSync },
  snapshot: async () => ({ personalIm: data.personalIm }) } as unknown as BotClient
const noop = () => {}
const renderHub = () =>
  renderToStaticMarkup(
    createElement(BotsHubView, { client, onOpenWorkbench: noop, onReturnToHarness: noop })
  )

afterEach(() => {
  data.value = undefined
  data.personalIm = []
  data.embedded.mockClear()
  setSpaceImDmSync.mockClear()
  useBotViewStore.setState({ hosts: {} })
})

it("UX-① pairs each project with its responsible Bot, group, preview and unread state", () => {
  const markup = renderToStaticMarkup(createElement(BotProjectConversationRows, {
    rows: [{ bot, project: { ...config, botId: bot.id, projectName: "审批项目", threadId: "bot-space-a",
      groupLabel: "审批群", activity: { kind: "project", id: "bot-space-a", updatedAt: 100, version: 1,
        preview: "审批结果", unread: true }, unread: true } }],
    selectedProjectId: config.projectId, searching: false, onModeChange: noop, onSelect: noop
  }))
  for (const label of [">关联项目</span>", "关联项目：审批项目，负责 Bot：项目助手", "已绑定招乎群", "审批结果", "未读动态",
    'data-selected="true"', 'data-bot-unread-count="1"', '>项目助手</span>'])
    expect(markup).toContain(label)
})

it("keeps the active project and unread links accessible when compact, and searches all rows", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    bot, project: { botId: bot.id, projectId: "p" + i, projectName: "项目" + i,
      spaceId: "space" + i, threadId: "t" + i, unread: i === 5 || i === 7 }
  }))
  const render = (mode: "compact" | "collapsed" | "all", searching = false) =>
    renderToStaticMarkup(createElement(BotProjectConversationRows, {
      rows, mode, searching, selectedProjectId: "p7", onModeChange: noop, onSelect: noop
    }))
  expect(render("compact").match(/class="bot-project-row"/g)).toHaveLength(4)
  expect(render("compact")).toContain('data-bot-row-key="project:p7"')
  expect(render("compact")).toContain('data-bot-row-key="projects:more" data-bot-expand-unread="true" data-bot-unread-count="1"')
  expect(render("collapsed")).toContain('data-bot-unread-count="2"')
  expect(render("collapsed")).not.toContain('class="bot-project-row"')
  expect(render("collapsed", true).match(/class="bot-project-row"/g)).toHaveLength(8)
  expect(render("all").match(/class="bot-project-row"/g)).toHaveLength(8)
})

it("labels active counts when the board also includes completed and cancelled tasks", () => {
  useBotViewStore.getState().update(client.hostId, { ...DEFAULT_BOT_VIEW, boardScope: "project",
    boardProjectId: config.projectId, boardProjectTab: "chat", showClosedBoardColumns: true })
  const text = renderHub().replace(/<[^>]+>/g, "")
  expect(text).toContain("全部任务未完成 7")
  expect(text).toContain("非项目任务未完成 3")
  expect(text).not.toContain("任务 4")
})

function renderProjectTab(tab: "chat" | "tasks") {
  const props = {
    client, projectId: config.projectId, projectName: "审批项目", featureCount: 1, onOpenWork: noop, onBindBot: noop,
    initialBoard: { kind: "harness" as const, projectId: config.projectId, tab,
      preferences: { search: "", selectedWorkId: null } }, children: null
  }
  return renderToStaticMarkup(createElement(ProjectDetailTabs, props))
}

it("UX-② mounts project chat in both tab surfaces and preserves the return tab", () => {
  data.value = { ...config, imChannels: [group] }
  const view = { ...DEFAULT_BOT_VIEW, boardScope: "project" as const, boardProjectId: config.projectId, boardProjectTab: "chat" as const }
  useBotViewStore.getState().update(client.hostId, view)
  const hub = renderHub()
  for (const label of ["项目助手", "任务 4", "项目对话内容", "任务视图", "Bots", "全部任务", "会话运行中", "收件箱", "非项目任务", 'aria-label="设置"']) expect(hub).toContain(label)
  expect(hub).toContain('aria-label="群聊「审批群」在线"')
  expect(hub).toContain('aria-label="项目对话说明"')
  expect(hub).toContain('data-project-chat-actions=""')
  expect(data.embedded).toHaveBeenCalledWith(expect.objectContaining({ projectActionsContainer: null }))
  for (const removed of ["概览", ">对话<", "切换到旧版 Bots", "Bot 会话与管理", "启用任务看板"]) expect(hub).not.toContain(removed)
  const tabs = renderProjectTab("chat")
  for (const label of ["特性列表", "任务看板", "项目助手", "项目对话内容", 'aria-label="项目对话说明"', 'data-project-chat-actions=""']) expect(tabs).toContain(label)
  expect(data.embedded).toHaveBeenCalledTimes(2)
  expect(data.embedded).toHaveBeenLastCalledWith(expect.objectContaining({
    embedded: true, destination: { kind: "project", projectId: config.projectId }
  }))
  expect(data.embedded.mock.lastCall?.[0].projectActionsContainer).toBeNull()
})

it("项目模式和 Bots 任务视图共享已完成和已取消列的显示设置", () => {
  data.value = config
  for (const showClosedBoardColumns of [true, false]) {
    useBotViewStore.getState().update(client.hostId, { surface: "board", boardScope: "all", showClosedBoardColumns })
    for (const html of [renderProjectTab("tasks"), renderHub()]) {
      expect(html).not.toContain("隐藏聊天交办")
      expect(html.includes('aria-label="已完成"')).toBe(showClosedBoardColumns)
      expect(html.includes('aria-label="已取消"')).toBe(showClosedBoardColumns)
    }
  }
})

it("任务视图等待顶栏挂载时不重复显示会话标题，Bots 页面保留独立标题和操作", () => {
  const props = { bot, hostId: client.hostId, open: false, onToggle: noop, triggerRef: null }
  const embedded = renderToStaticMarkup(createElement(BotConversationHeader, {
    ...props, projectTitle: "审批项目", actionsContainer: null
  }))
  expect(embedded).toBe("")
  const standalone = renderToStaticMarkup(createElement(BotConversationHeader, props))
  for (const label of ["项目助手", "查看 Bot 详情", "查看执行过程", "打开详情"]) expect(standalone).toContain(label)
  expect(standalone).not.toContain("项目对话说明")
})

it("非项目任务与收件箱同级，项目列表不提供新建入口", () => {
  useBotViewStore.getState().update(client.hostId, { surface: "board", boardScope: "unassigned" })
  const hub = renderHub()
  const [sidebar, main] = hub.split("<main")
  expect(sidebar).toMatch(/收件箱.*非项目任务.*>项目<.*审批项目/)
  expect(sidebar).toMatch(/aria-current="page".*非项目任务<span[^>]*>3<\/span>/)
  expect(main).toContain(">非项目任务</h2>")
  expect(hub).not.toContain("新建项目")
})

it("任务视图未绑定时直接选择负责 Bot，绑定后显示名称和渠道入口", () => {
  data.value = null
  useBotViewStore.getState().update(client.hostId, {
    surface: "board", boardScope: "project", boardProjectId: config.projectId, boardProjectTab: "tasks"
  })
  const unbound = renderHub()
  expect(unbound).toContain("绑定 Bot")
  expect(unbound).not.toMatch(/概览|接入招乎|绑定负责 Bot|项目助手/)
  data.value = { ...config, hasTaskHistory: true, imChannels: [group] }
  const hub = renderHub()
  expect(hub).toContain('title="项目助手"')
  expect(hub).not.toContain("data-project-chat-actions")
  expect(hub).toContain('aria-label="群聊「审批群」在线"')
  expect(hub).toContain("任务 4")
  expect(hub).not.toMatch(/概览|绑定 Bot|负责 Bot<\/label>|与项目 Bot 对话/)
})

it.each([false, true])("编辑项目时已绑定的负责 Bot 只读，任务历史为 %s", hasTaskHistory => {
  data.value = { ...config, hasTaskHistory, imChannels: [group] }
  const edit = renderToStaticMarkup(createElement(ProjectBotBindingSection, {
    mode: "edit", client, projectId: config.projectId, defaultBotId: "", onChange: noop
  }))
  expect(edit).toContain("项目助手")
  expect(edit).not.toMatch(/combobox|更换|解除绑定|招乎接入|绑定私聊|换绑/)
})

it("未绑定的项目允许选择负责 Bot，招乎接入保留在创建流程", () => {
  data.value = null
  const edit = renderToStaticMarkup(createElement(ProjectBotBindingSection, {
    mode: "edit", client, projectId: config.projectId, defaultBotId: bot.id, onChange: noop
  }))
  expect(edit).toContain('role="combobox"')
  expect(edit).not.toContain("招乎接入")
  const create = renderToStaticMarkup(createElement(ProjectBotBindingSection, {
    mode: "create", client, defaultBotId: bot.id, onChange: noop, onImOptionsChange: noop,
    imOptions: { dm: true, group: true }
  }))
  expect(create).toContain("接入本人招乎私聊")
  expect(create).toContain("创建后绑定项目专属招乎群")
  const dialog = renderToStaticMarkup(createElement(BotImChannelDialog, { client, bot, onClose: noop, onOpenWork: noop,
    spaceProject: { projectId: config.projectId, projectName: "审批项目", spaceId: config.spaceId } }))
  expect(dialog).toContain("为项目「审批项目」接入招乎群")
  expect(dialog).toContain("群消息会进入当前项目对话")
  expect(dialog).toContain('aria-label="刷新"')
  expect(dialog).not.toContain("接入位置")
  expect(dialog).not.toContain("将群接到当前 Bot 对话")
  const dmDialog = renderToStaticMarkup(createElement(BotImChannelDialog, { client, bot, onClose: noop, onOpenWork: noop,
    spaceProject: { projectId: config.projectId, projectName: "审批项目", spaceId: config.spaceId, initialKind: "dm" } }))
  expect(dmDialog).toContain("为项目「审批项目」接入本人招乎私聊")
  expect(dmDialog).toContain("私聊消息会进入当前项目对话，与 Bot 页面的对话不互通")
  expect(dmDialog).not.toContain("接入位置")
})

it("项目页分别管理群聊和本人私聊的解绑", () => {
  data.value = { ...config, imChannels: [group, { ...group, channelType: "dm", label: null }] }
  const channels = renderToStaticMarkup(createElement(ProjectImChannels, {
    client, config: data.value, projectName: "审批项目", refresh: noop
  }))
  expect(channels).toContain('aria-label="解绑招乎群"')
  expect(channels).toContain('aria-label="解绑本人私聊"')
  expect(channels).not.toMatch(/切回主对话|绑定私聊/)
})

it("UX shows the work sync switch only for a configured project channel", () => {
  const drawer = (projectId: string | null, status: BotBoardWorkItemStatus = "todo") =>
    renderToStaticMarkup(createElement(TaskDetailDrawer, { client, work: boardWork({ projectId, boardStatus: status }),
      initialTab: "schedule", onClose: noop, onChanged: noop, onOpenWorkThread: noop }))
  expect(drawer(config.projectId)).not.toContain("同步进展到招乎")
  data.value = { ...config, imChannels: [group] }
  expect(drawer(null)).not.toContain("同步进展到招乎")
  expect(drawer(config.projectId)).toMatch(/同步进展到招乎.*<button[^>]+role="switch"[^>]+aria-checked="true"/)
  expect(drawer(config.projectId, "done")).toMatch(/同步进展到招乎.*<button[^>]+disabled=""/)
})

it("UX renders flat [任务视图 | Bots] switcher and ProjectZhaohuBadge states", () => {
  const switcher = renderToStaticMarkup(createElement(BotSurfaceSwitcher, {
    surface: "board",
    preference: "remember",
    hasAttention: true,
    hasUnread: true,
    onSelectSurface: noop,
    onChangePreference: noop
  }))
  expect(switcher).toContain("任务视图")
  expect(switcher).toContain("Bots")
  expect(switcher).toContain('aria-label="设置"')
  expect(switcher).toContain('aria-label="任务视图有待处理事项"')
  expect(switcher).toContain('aria-label="Bots 有未读消息"')

  // Unconfigured project with bound bot -> 接入招乎
  data.value = { ...config, imChannels: [] }
  expect(renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))).toContain("接入招乎")
  data.value = { ...config, imChannels: [group] }
  expect(renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))).toContain('aria-label="群聊「审批群」在线"')
  // Offline active group
  data.value = { ...config, imChannels: [{ ...group, connected: false }] }
  expect(renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))).toContain("离线")
  const dm = { ...group, channelType: "dm" as const, label: null }
  data.value = { ...config, imChannels: [dm] }
  expect(renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))).toContain('aria-label="私聊在线"')
  data.value = { ...config, imChannels: [{ ...dm, connected: false }, group] }
  const both = renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))
  expect(both).toContain('aria-label="群聊「审批群」在线，私聊离线"')
  expect(both).toContain("bg-status-nominal")
  expect(both).toContain("bg-status-warning")
  expect(both.replace(/<[^>]*>/g, "")).toBe("群聊私聊")
})

it("UX asks before moving an existing DM to a new project", async () => {
  expect(await prepareCreatedProjectIm(client, config, "审批项目", { dm: true, group: true }))
    .toEqual({ config, projectName: "审批项目", kinds: ["dm", "group"] })
  expect(setSpaceImDmSync).not.toHaveBeenCalled()
  data.personalIm = [{ botId: bot.id, connected: false }]
  expect(await prepareCreatedProjectIm(client, config, "审批项目", { dm: true, group: true }))
    .toEqual({ config, projectName: "审批项目", kinds: ["dm", "group"] })
  expect(setSpaceImDmSync).not.toHaveBeenCalled()
})

type BotBoardWorkItemStatus = ReturnType<typeof boardWork>["boardStatus"]
