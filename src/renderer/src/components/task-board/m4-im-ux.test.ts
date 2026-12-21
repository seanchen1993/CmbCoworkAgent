import { createElement, type PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, expect, it, vi } from "vitest"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import type { BotProjectConfig, BotSpaceImChannel } from "../../../../shared/bots/work"
import { BotImChannelDialog } from "../bots/BotImChannelDialog"
import { BotProjectConversationRows } from "../bots/BotProjectConversationRows"
import { DEFAULT_BOT_VIEW, useBotViewStore } from "../bots/view-store"
import { ProjectDetailTabs } from "../harness-board/ProjectDetailTabs"
import { BotsHubView } from "./BotsHubView"
import { BotSurfaceSwitcher } from "./BotSurfaceSwitcher"
import { ProjectBotBindingSection } from "./ProjectBotBindingSection"
import { prepareCreatedProjectIm } from "./ProjectImBindingDialogs"
import { ProjectZhaohuBadge } from "./ProjectZhaohuBadge"
import { TaskDetailDrawer } from "./TaskDetailDrawer"
import { boardWork } from "./board-test-fixture"

const data = vi.hoisted(() => ({
  value: undefined as BotProjectConfig | undefined,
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

it("UX-② mounts project chat in both tab surfaces and preserves the return tab", () => {
  data.value = { ...config, imChannels: [group] }
  const view = { ...DEFAULT_BOT_VIEW, boardScope: "project" as const, boardProjectId: config.projectId, boardProjectTab: "chat" as const }
  useBotViewStore.getState().update(client.hostId, view)
  const hub = renderHub()
  for (const label of ["概览", "任务 4", "对话", "项目对话内容", "任务视图", "Bots", "全部任务", "会话运行中", "收件箱", "非项目任务", 'aria-label="视图设置"']) expect(hub).toContain(label)
  expect(hub).toContain("招乎群「审批群」")
  expect(data.embedded).toHaveBeenCalledWith(expect.objectContaining({ hideProjectHeader: true }))
  for (const removed of ["切换到旧版 Bots", "Bot 会话与管理", "启用任务看板"]) expect(hub).not.toContain(removed)
  const tabs = renderToStaticMarkup(createElement(ProjectDetailTabs, {
    client, projectId: config.projectId, projectName: "审批项目", featureCount: 1, onOpenWork: noop, onBindBot: noop,
    initialBoard: { kind: "harness", projectId: config.projectId, tab: "chat",
      preferences: { search: "", hideChatOrigin: false, selectedWorkId: null } }, children: null
  }))
  for (const label of ["特性列表", "任务看板", "对话", "项目对话内容"]) expect(tabs).toContain(label)
  expect(data.embedded).toHaveBeenCalledTimes(2)
  expect(data.embedded).toHaveBeenLastCalledWith(expect.objectContaining({
    embedded: true, destination: { kind: "project", projectId: config.projectId }
  }))
  expect(data.embedded.mock.lastCall?.[0].hideProjectHeader).toBeFalsy()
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

it("项目概览保留负责 Bot 的更换限制和招乎配置，任务数仅在标签和侧栏显示", () => {
  data.value = { ...config, hasTaskHistory: true, imChannels: [group] }
  useBotViewStore.getState().update(client.hostId, {
    surface: "board",
    boardScope: "project",
    boardProjectId: config.projectId,
    boardProjectTab: "overview"
  })
  const hub = renderHub()
  expect(hub).toMatch(/负责 Bot<\/label><button[^>]*disabled/)
  expect(hub).toContain("招乎接入")
  expect(hub).toContain("任务 4")
  for (const label of ["该项目已有任务历史", "与项目 Bot 对话", "活跃任务"]) {
    expect(hub).not.toContain(label)
  }
})

it("UX shows the project binding choices and uses the existing dialog for a project group", () => {
  data.value = { ...config, imChannels: [group] }
  const edit = renderToStaticMarkup(createElement(ProjectBotBindingSection, {
    mode: "edit", client, projectId: config.projectId, projectName: "审批项目"
  }))
  for (const label of ["项目专属招乎群", "审批群 · 在线", "换绑", "解绑", "本人私聊同步"]) expect(edit).toContain(label)
  const create = renderToStaticMarkup(createElement(ProjectBotBindingSection, {
    mode: "create", client, defaultBotId: bot.id, onChange: noop, onImOptionsChange: noop,
    imOptions: { dm: true, group: true }
  }))
  expect(create).toContain("开启本人招乎私聊同步")
  expect(create).toContain("创建后绑定项目专属招乎群")
  const dialog = renderToStaticMarkup(createElement(BotImChannelDialog, { client, bot, onClose: noop, onOpenWork: noop,
    spaceProject: { projectId: config.projectId, projectName: "审批项目", spaceId: config.spaceId } }))
  expect(dialog).toContain("为项目「审批项目」接入招乎群")
  expect(dialog).toContain("群消息将直连本项目主对话")
  expect(dialog).toContain('aria-label="刷新"')
  expect(dialog).not.toContain("接入位置")
  expect(dialog).not.toContain("将群接到当前 Bot 对话")
  const dmDialog = renderToStaticMarkup(createElement(BotImChannelDialog, { client, bot, onClose: noop, onOpenWork: noop,
    spaceProject: { projectId: config.projectId, projectName: "审批项目", spaceId: config.spaceId, initialKind: "dm" } }))
  expect(dmDialog).toContain("为「项目助手」接入本人招乎私聊")
  expect(dmDialog).toContain("开启本人私聊同步")
  expect(dmDialog).not.toContain("接入位置")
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
  expect(switcher).toContain('aria-label="视图设置"')
  expect(switcher).toContain('aria-label="任务视图有待处理事项"')
  expect(switcher).toContain('aria-label="Bots 有未读消息"')

  // Unconfigured project with bound bot -> 接入招乎
  data.value = { ...config, imChannels: [] }
  expect(renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))).toContain("接入招乎")
  // Online active group -> 招乎群「审批群」
  data.value = { ...config, imChannels: [group] }
  expect(renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))).toContain("招乎群「审批群」")
  // Offline active group
  data.value = { ...config, imChannels: [{ ...group, connected: false }] }
  expect(renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))).toContain("离线")
  // DM sync only
  data.value = {
    ...config,
    imChannels: [{ ...group, channelType: "dm", label: null, syncEnabled: true, state: "active" }]
  }
  expect(renderToStaticMarkup(createElement(ProjectZhaohuBadge, { client, projectId: config.projectId }))).toContain("私聊同步中")
})

it("UX saves an existing DM subscription directly and opens the remaining binding dialogs in order", async () => {
  expect(await prepareCreatedProjectIm(client, config, "审批项目", { dm: true, group: true }))
    .toEqual({ config, projectName: "审批项目", kinds: ["dm", "group"] })
  expect(setSpaceImDmSync).not.toHaveBeenCalled()
  data.personalIm = [{ botId: bot.id, connected: false }]
  expect(await prepareCreatedProjectIm(client, config, "审批项目", { dm: true, group: true }))
    .toEqual({ config, projectName: "审批项目", kinds: ["group"] })
  expect(setSpaceImDmSync).toHaveBeenCalledExactlyOnceWith(config.projectId, true)
})

type BotBoardWorkItemStatus = ReturnType<typeof boardWork>["boardStatus"]
