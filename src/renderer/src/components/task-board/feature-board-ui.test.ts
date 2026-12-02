import { createElement, type PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotWorkFeatureSnapshot } from "../../../../shared/bots/work"
import { addCreatedFeatureToBoard, FeatureBotLinkButton } from "../harness-board/FeatureBotLinkButton"
import { FeatureListBoardSelection } from "../harness-board/FeatureListBoardSelection"
import { featureBoardTaskEntry, ProjectDetailTabs } from "../harness-board/ProjectDetailTabs"
import { FeatureBatchImportDialog } from "./FeatureBatchImportDialog"
import { ProjectTaskBoard } from "./ProjectTaskBoard"
import { TaskCard } from "./TaskCard"
import { TaskDetailDrawer } from "./TaskDetailDrawer"
import { boardWork } from "./board-test-fixture"

const data = vi.hoisted(() => ({
  bound: true,
  features: [{ slug: "unlinked", title: "可导入特性", activeWorkId: null },
    { slug: "linked", title: "已有任务的特性", activeWorkId: "active-work" }],
  notice: { cleanedCount: 2, dismissed: false },
  batch: vi.fn()
}))
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock("@radix-ui/react-dialog", async original => ({
  ...await original<typeof import("@radix-ui/react-dialog")>(),
  Portal: ({ children }: PropsWithChildren) => children,
  Content: ({ children }: PropsWithChildren) => createElement("div", null, children)
}))
vi.mock("../bots/use-bots", () => ({
  useBots: () => ({ snapshot: { bots: [{ id: "bot-a", name: "项目助手" }] } })
}))
vi.mock("./use-task-board", async original => ({
  ...await original<typeof import("./use-task-board")>(),
  useBoardRead: (_client: BotClient, _read: unknown, fallback: string) => ({
    value: fallback.includes("项目特性") ? data.features : fallback.includes("迁移提示") ? data.notice : undefined,
    refresh: () => {}
  }),
  useTaskBoard: () => ({ detail: { value: undefined } }),
  useProjectBotConfig: () => ({ value: data.bound ? { defaultBotId: "bot-a" } : null }),
  useBoardSidebar: () => ({ value: undefined }),
  useHistoryProjectCount: () => undefined
}))

const client = { hostId: "local", board: { batchCreateFromFeatures: data.batch } } as unknown as BotClient
const onOpenWorkThread = vi.fn()
const noOp = () => {}
afterEach(() => {
  data.bound = true
  data.notice.dismissed = false
  vi.unstubAllGlobals()
})

describe("M3 Feature 看板入口", () => {
  it("F01 看板导入只允许选中尚无活跃卡的特性，特性列表也提供多选入口", () => {
    const dialog = renderToStaticMarkup(createElement(FeatureBatchImportDialog, {
      client, projectId: "p", onClose: noOp, onImported: noOp
    }))
    expect(dialog).toContain("全选当前结果")
    expect(dialog).toContain("搜索特性")
    expect(dialog).toMatch(/<input[^>]*type="checkbox"[^>]*\/><span[^>]*>可导入特性/)
    expect(dialog).toMatch(/<input[^>]*disabled=""[^>]*\/><span[^>]*>已有任务的特性/)
    expect(dialog).toContain("已关联")
    const list = renderToStaticMarkup(createElement(FeatureListBoardSelection, {
      client, projectId: "p", onBindBot: noOp, onImported: noOp, children: () => null
    }))
    expect(list).toContain("多选加入任务看板")
  })

  it("F01 新建特性复用批量接口，未绑定负责 Bot 时禁用同步建卡", async () => {
    vi.stubGlobal("window", { api: { bots: client } })
    const props = { mode: "create" as const, projectId: "p", checked: true, onCheckedChange: noOp }
    const enabled = renderToStaticMarkup(createElement(FeatureBotLinkButton, props))
    expect(enabled).toContain("同时加入本项目任务看板（生成待办卡）")
    expect(enabled).toContain("项目助手")
    expect(enabled).toContain('checked=""')
    data.bound = false
    const disabled = renderToStaticMarkup(createElement(FeatureBotLinkButton, props))
    expect(disabled).toContain('disabled=""')
    expect(disabled).toContain("请先为项目绑定负责 Bot")
    data.batch.mockResolvedValueOnce({ created: [{ id: "new-work" }], skippedExisting: [], failed: [] })
    await addCreatedFeatureToBoard("p", "new-feature")
    expect(data.batch).toHaveBeenCalledExactlyOnceWith({ projectId: "p", slugs: ["new-feature"], requestKey: expect.any(String) })
  })

  it("F02 已迁移未确认时展示导入提示，确认后保留正常导入入口", () => {
    const markup = () => renderToStaticMarkup(createElement(ProjectTaskBoard, {
      client, scope: "project", projectId: "p", onOpenWorkThread, onRequestBindBot: noOp
    }))
    expect(markup()).toContain("已升级为任务看板管理 Feature")
    expect(markup()).toContain("知道了")
    data.notice.dismissed = true
    expect(markup()).not.toContain("已升级为任务看板管理 Feature")
    expect(markup()).toContain("从 Feature 导入")
  })

  it("F03 已关联的特性原位进入该项目的任务 Tab 并指定任务抽屉", () => {
    vi.stubGlobal("window", { api: { bots: client } })
    const button = renderToStaticMarkup(createElement(FeatureBotLinkButton, {
      mode: "detail", projectId: "p", slug: "linked", onOpenBoardTask: noOp, onBindBot: noOp
    }))
    expect(button).toContain("查看看板任务")
    vi.unstubAllGlobals()
    const initialBoard = featureBoardTaskEntry("p", "active-work")
    expect(initialBoard).toMatchObject({ projectId: "p", tab: "tasks", preferences: { selectedWorkId: "active-work" } })
    const tabs = renderToStaticMarkup(createElement(ProjectDetailTabs, {
      client, projectId: "p", featureCount: 2, initialBoard, onOpenWork: noOp, onOpenProjectChat: noOp, onBindBot: noOp,
      children: null
    }))
    expect(tabs).toContain('aria-label="任务看板"')
    expect(tabs).toContain("正在读取任务…")
  })

  it("F04 任务问答与 Feature 卡点各自显示，抽屉提供跳转处理", () => {
    const featureSnapshot: BotWorkFeatureSnapshot = { projectId: "p", slug: "linked", stageName: "设计", updatedAt: 2,
      attentions: [{ kind: "human_gate", label: "待项目确认", threadId: "feature-thread" }] }
    const work = boardWork({ projectId: "p", featureSlug: "linked", featureSnapshot, boardStatus: "blocked",
      blockedInfo: { kind: "user_input", requestId: "q", reason: "等你确认任务范围", sinceAt: 2 } })
    const card = renderToStaticMarkup(createElement(TaskCard, { work, onOpen: noOp }))
    expect(card).toContain("待项目确认")
    expect(card).toContain("需要你回答问题")
    const drawer = renderToStaticMarkup(createElement(TaskDetailDrawer, {
      client, work, onChanged: noOp, onClose: noOp, onOpenWorkThread
    }))
    for (const text of ["已阻塞", "等你确认任务范围", "待项目确认", "前往处理", "在项目模式中打开"]) expect(drawer).toContain(text)
  })

  it("F05 Feature 完成标记与看板待办及已完成任务的操作并存", () => {
    const featureSnapshot: BotWorkFeatureSnapshot = { projectId: "p", slug: "linked", stageName: "设计",
      featureStatus: "done", updatedAt: 2, attentions: [] }
    for (const [boardStatus, action] of [["todo", "交给 Bot 启动"], ["done", "重新打开"]] as const) {
      const work = boardWork({ projectId: "p", featureSlug: "linked", boardStatus, featureSnapshot })
      const card = renderToStaticMarkup(createElement(TaskCard, { work, onOpen: noOp }))
      expect(card).toContain("设计 · 已完成")
      const drawer = renderToStaticMarkup(createElement(TaskDetailDrawer, {
        client, work, onChanged: noOp, onClose: noOp, onOpenWorkThread
      }))
      expect(drawer).toContain(action)
    }
  })
})
