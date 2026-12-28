import { createElement, type PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotWorkFeatureSnapshot } from "../../../../shared/bots/work"
import { FeatureBotLinkButton } from "../harness-board/FeatureBotLinkButton"
import { featureBoardTaskEntry, ProjectDetailTabs } from "../harness-board/ProjectDetailTabs"
import { ProjectTaskBoard } from "./ProjectTaskBoard"
import { TaskCard } from "./TaskCard"
import { TaskDetailDrawer } from "./TaskDetailDrawer"
import { boardWork } from "./board-test-fixture"

const data = vi.hoisted(() => ({
  bound: true,
  workId: "active-work" as string | null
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
    value: fallback.includes("特性卡") ? data.workId : undefined,
    refresh: () => {}
  }),
  useTaskBoard: () => ({ detail: { value: undefined } }),
  useProjectBotConfig: () => ({ value: data.bound ? { defaultBotId: "bot-a" } : null }),
  useBoardSidebar: () => ({ value: undefined }),
  useHistoryProjectCount: () => undefined
}))

const client = { hostId: "local", board: { featureWorkId: vi.fn() } } as unknown as BotClient
const onOpenWorkThread = vi.fn()
const noOp = () => {}
afterEach(() => {
  data.bound = true
  data.workId = "active-work"
  vi.unstubAllGlobals()
})

describe("M3 Feature 看板入口", () => {
  it("项目看板不再提供手动导入，未关联的特性不显示建卡操作", () => {
    vi.stubGlobal("window", { api: { bots: client } })
    const board = renderToStaticMarkup(createElement(ProjectTaskBoard, {
      client, scope: "project", projectId: "p", onOpenWorkThread, onRequestBindBot: noOp
    }))
    expect(board).not.toContain("从 Feature 导入")
    data.workId = null
    expect(renderToStaticMarkup(createElement(FeatureBotLinkButton, {
      projectId: "p", slug: "unlinked", onOpenBoardTask: noOp
    }))).toBe("")
  })

  it("F03 已关联的特性原位进入该项目的任务 Tab 并指定任务抽屉", () => {
    vi.stubGlobal("window", { api: { bots: client } })
    const button = renderToStaticMarkup(createElement(FeatureBotLinkButton, {
      projectId: "p", slug: "linked", onOpenBoardTask: noOp
    }))
    expect(button).toContain("查看看板任务")
    vi.unstubAllGlobals()
    const initialBoard = featureBoardTaskEntry("p", "active-work")
    expect(initialBoard).toMatchObject({ projectId: "p", tab: "tasks", preferences: { selectedWorkId: "active-work" } })
    const tabs = renderToStaticMarkup(createElement(ProjectDetailTabs, {
      client, projectId: "p", featureCount: 2, initialBoard, onOpenWork: noOp, onBindBot: noOp,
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

  it("待办和已完成特性卡都展示运行态，不提供悬停快捷启动", () => {
    for (const boardStatus of ["todo", "done"] as const) {
      const work = boardWork({ boardStatus, projectId: "p", featureSlug: "linked", featureSnapshot: {
        projectId: "p", slug: "linked", updatedAt: 2, attentions: [], sessionRunning: true
      } })
      const card = renderToStaticMarkup(createElement(TaskCard, { work, onOpen: noOp, onQuickStart: noOp }))
      expect(card).toContain("正在执行")
      expect(card).not.toContain("开始")
    }
  })

  it("F05 特性卡在待办和进行中可编辑跟进要求，不提供手动改名和结单操作", () => {
    const featureSnapshot: BotWorkFeatureSnapshot = { projectId: "p", slug: "linked", stageName: "设计",
      featureStatus: "done", updatedAt: 2, attentions: [] }
    for (const boardStatus of ["todo", "in_progress", "done"] as const) {
      const work = boardWork({ projectId: "p", featureSlug: "linked", boardStatus, featureSnapshot })
      const card = renderToStaticMarkup(createElement(TaskCard, { work, onOpen: noOp }))
      expect(card).toContain(">设计<")
      expect(card).not.toContain("设计 · ")
      expect(card.includes("已完成")).toBe(boardStatus !== "done")
      const drawer = renderToStaticMarkup(createElement(TaskDetailDrawer, {
        client, work, onChanged: noOp, onClose: noOp, onOpenWorkThread
      }))
      expect(drawer).toContain("跟进要求")
      expect(drawer).toContain(work.goal)
      expect(drawer).not.toMatch(/data-task-field="title"|重新打开|标记完成|取消任务/)
      expect(drawer.includes('aria-label="更多任务操作"')).toBe(boardStatus !== "done")
      if (boardStatus === "todo") expect(drawer).toContain("开始托管")
    }
  })

  it("特性卡在对应看板列中不重复显示阶段名称和进行中状态，异常或告警状态保留标签", () => {
    const inProgressCard = renderToStaticMarkup(createElement(TaskCard, {
      work: boardWork({
        projectId: "p",
        featureSlug: "quick-sort",
        boardStatus: "in_progress",
        featureSnapshot: {
          projectId: "p",
          slug: "quick-sort",
          stageName: "Biz-需求澄清与 PRD",
          stageStatus: "进行中",
          featureStatus: "in_progress",
          updatedAt: 2,
          attentions: []
        }
      }),
      onOpen: noOp
    }))
    expect(inProgressCard).toContain(">Biz-需求澄清与 PRD<")
    expect(inProgressCard.match(/Biz-需求澄清与 PRD/g)?.length).toBe(2) // title attribute + text content
    expect(inProgressCard).not.toContain('aria-label="特性状态"')
    expect(inProgressCard).not.toContain("进行中")

    const blockedStageCard = renderToStaticMarkup(createElement(TaskCard, {
      work: boardWork({
        projectId: "p",
        featureSlug: "quick-sort",
        boardStatus: "in_progress",
        featureSnapshot: {
          projectId: "p",
          slug: "quick-sort",
          stageName: "Biz-需求澄清与 PRD",
          stageStatus: "阻断",
          featureStatus: "error",
          updatedAt: 2,
          attentions: []
        }
      }),
      onOpen: noOp
    }))
    expect(blockedStageCard).toContain(">Biz-需求澄清与 PRD<")
    expect(blockedStageCard).toContain('aria-label="特性状态"')
    expect(blockedStageCard).toContain(">阻断<")
    expect(blockedStageCard).not.toContain("Biz-需求澄清与 PRD · 阻断")
  })
})
