import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotClient } from "../../../../shared/bots/contracts"
import type {
  BotBoardTimeline,
  BotBoardPage,
  BotBoardPendingApproval,
  BotBoardWorkItem,
  BotBoardWorkSummary
} from "../../../../shared/bots/work"
import { DEFAULT_BOT_VIEW, migrateBotViews, useBotViewStore } from "../bots/view-store"
import { boardWork } from "./board-test-fixture"
import { BotsHubView } from "./BotsHubView"
import {
  attentionPillForWork,
  projectAttentionInboxItems,
  resolveNextInboxSelection,
  TaskAttentionInbox
} from "./TaskAttentionInbox"

const mocks = vi.hoisted(() => ({
  inboxItems: [] as BotBoardWorkSummary[],
  inboxLoaded: true,
  timeline: undefined as BotBoardTimeline | undefined,
  approvalKinds: {} as Record<string, BotBoardPendingApproval["kind"]>,
  detailWork: undefined as BotBoardWorkItem | undefined,
  pendingApproval: undefined as BotBoardPendingApproval | null | undefined,
  sidebar: {
    allActiveCount: 3,
    runningCount: 1,
    attentionCount: 2,
    unassignedCount: 0,
    projects: [{ projectId: "proj-1", name: "测试项目", activeCount: 2, preview: [] }],
    historyProjects: []
  }
}))

vi.mock("../bots/view-store", async importOriginal => {
  const actual = await importOriginal<typeof import("../bots/view-store")>()
  const useBotViewStore = Object.assign(
    <T,>(select: (state: ReturnType<typeof actual.useBotViewStore.getState>) => T) =>
      select(actual.useBotViewStore.getState()),
    actual.useBotViewStore
  )
  return { ...actual, useBotViewStore }
})
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: ReactNode }) => children,
  PopoverContent: ({ children }: { children: ReactNode }) => createElement("div", null, children)
}))
vi.mock("@/components/chat/AgentGitCommitDialog", () => ({
  AgentGitCommitDialog: (props: Record<string, unknown>) =>
    createElement("div", { "data-git-commit-dialog": String(props.requestId ?? "") }, "MockGitCommitDialog")
}))
vi.mock("../bots/use-bots", () => ({
  useLocalBotsUnread: () => false
}))
vi.mock("./use-task-board", async importOriginal => {
  const actual = await importOriginal<typeof import("./use-task-board")>()
  return {
    ...actual,
    useBoardSidebar: () => ({ value: mocks.sidebar, refresh: vi.fn() }),
    useBoardAttention: () => mocks.inboxItems.length > 0,
    useBoardBots: () => ({ value: [], refresh: vi.fn() }),
    useProjectBotConfig: () => ({ value: null, refresh: vi.fn() }),
    useTaskBoard: () => ({
      page: undefined,
      error: undefined,
      refresh: vi.fn(),
      loadMore: vi.fn(),
      loadingMore: null,
      filtersPending: false,
      detail: { value: undefined, refresh: vi.fn() }
    }),
    useBoardWork: (_client: unknown, workId: string | null) => ({
      value: workId && mocks.detailWork?.id === workId ? mocks.detailWork : undefined,
      error: undefined,
      refresh: vi.fn()
    }),
    useBoardRead: (_client: unknown, _read: unknown, fallback: string) => {
      if (fallback === "无法读取待处理事项。") {
        return {
          value: mocks.inboxLoaded ? { items: mocks.inboxItems, approvalKinds: mocks.approvalKinds } : undefined,
          refresh: vi.fn()
        }
      }
      if (fallback === "无法读取任务进展。") return { value: mocks.timeline, refresh: vi.fn() }
      if (fallback === "无法读取待审批操作。") {
        return { value: mocks.pendingApproval, refresh: vi.fn() }
      }
      return { value: undefined, refresh: vi.fn() }
    }
  }
})

const client = {
  hostId: "local",
  subscribe: () => () => {},
  board: {
    query: vi.fn(),
    get: vi.fn(),
    sidebar: vi.fn(),
    pendingApproval: vi.fn(),
    decideApproval: vi.fn(),
    delete: vi.fn(),
    acceptReview: vi.fn(),
    getFeatureDetail: vi.fn()
  },
  works: {
    stop: vi.fn()
  }
} as unknown as BotClient

function emptyPage(overrides: Partial<BotBoardPage> = {}): BotBoardPage {
  return {
    todo: { items: [], nextCursor: null },
    in_progress: { items: [], nextCursor: null },
    in_review: { items: [], nextCursor: null },
    blocked: { items: [], nextCursor: null },
    done: { items: [], nextCursor: null },
    cancelled: { items: [], nextCursor: null },
    ...overrides
  }
}

afterEach(() => {
  mocks.inboxItems = []
  mocks.inboxLoaded = true
  mocks.timeline = undefined
  mocks.approvalKinds = {}
  mocks.detailWork = undefined
  mocks.pendingApproval = undefined
  useBotViewStore.setState({ hosts: {} })
})

describe("V2.1-B 「待我介入」双视图切换与收件箱", () => {
  it("view-store 默认与迁移后均使用收件箱模式，保留显式选择的看板模式", () => {
    expect(DEFAULT_BOT_VIEW.attentionViewMode).toBe("inbox")
    const migrated = migrateBotViews({
      hosts: {
        legacy: { surface: "board", boardScope: "attention" },
        explicitBoard: { surface: "board", boardScope: "attention", attentionViewMode: "board" }
      }
    })
    expect(migrated.hosts.legacy.attentionViewMode).toBe("inbox")
    expect(migrated.hosts.explicitBoard.attentionViewMode).toBe("board")
  })

  it("BotsHubView 顶栏显示「任务视图 | Bots」，attention 视图更名为「收件箱」并始终纯收件箱渲染（不展示看板切换）", () => {
    const item = boardWork({
      id: "work-review",
      taskKey: "PROJ-7",
      projectId: "proj-1",
      boardStatus: "in_review",
      title: "审核发布方案",
      reviewInfo: { kind: "delivery", summary: "已完成发布清单", sinceAt: 1000 }
    })
    mocks.inboxItems = [item]
    mocks.detailWork = item

    useBotViewStore.getState().update("local", { surface: "board", boardScope: "attention" })
    const inboxHtml = renderToStaticMarkup(createElement(BotsHubView, {
      client,
      onReturnToHarness: vi.fn(),
      onOpenWorkbench: vi.fn()
    }))
    expect(inboxHtml).toContain(">任务视图<")
    expect(inboxHtml).toContain(">Bots<")
    expect(inboxHtml).toContain("收件箱")
    expect(inboxHtml).not.toContain("待我介入")
    expect(inboxHtml).not.toContain('aria-label="待我介入视图切换"')
    expect(inboxHtml).toContain('aria-label="待处理收件箱"')
    expect(inboxHtml).not.toContain('aria-label="任务看板"')

    // Even if legacy persisted attentionViewMode is "board", attention scope renders pure inbox
    useBotViewStore.getState().update("local", { attentionViewMode: "board" })
    const stillInboxHtml = renderToStaticMarkup(createElement(BotsHubView, {
      client,
      onReturnToHarness: vi.fn(),
      onOpenWorkbench: vi.fn()
    }))
    expect(stillInboxHtml).toContain('aria-label="待处理收件箱"')
    expect(stillInboxHtml).not.toContain('aria-label="任务看板"')
  })

  it("按等待时长排序并去重，且按卡点类型生成准确胶囊，选中项移除后自动前进", () => {
    const olderBlocked = boardWork({
      id: "w-old",
      boardStatus: "blocked",
      blockedInfo: { kind: "user_input", requestId: "q1", reason: "请确认范围", sinceAt: 100 },
      updatedAt: 900
    })
    const newerReview = boardWork({
      id: "w-mid",
      boardStatus: "in_review",
      reviewInfo: { kind: "delivery", summary: "初稿完成", sinceAt: 500 },
      updatedAt: 1000
    })
    const newestApproval = boardWork({
      id: "w-new",
      boardStatus: "in_progress",
      pendingApprovalRequestId: "app-1",
      updatedAt: 800
    })
    const items = projectAttentionInboxItems(emptyPage({
      in_progress: { items: [newestApproval], nextCursor: null },
      in_review: { items: [newerReview], nextCursor: null },
      blocked: { items: [olderBlocked, newestApproval], nextCursor: null }
    }))
    expect(items.map(work => work.id)).toEqual(["w-old", "w-mid", "w-new"])

    expect(attentionPillForWork(newestApproval)).toEqual({ label: "待批准操作", tone: "warning" })
    expect(attentionPillForWork(newestApproval, "git_commit")).toEqual({ label: "Git 提交确认", tone: "warning" })
    expect(attentionPillForWork(boardWork({
      featureSnapshot: {
        projectId: "proj-1",
        slug: "s",
        updatedAt: 1,
        attentions: [{ kind: "human_gate", label: "发布门禁", notificationId: "n1" }]
      }
    }))).toEqual({ label: "待门禁", tone: "warning" })
    expect(attentionPillForWork(boardWork({
      featureSnapshot: {
        projectId: "proj-1",
        slug: "s",
        updatedAt: 1,
        attentions: [{ kind: "question", label: "待回答", threadId: "ft-1" }]
      }
    }))).toEqual({ label: "待回答", tone: "warning" })
    expect(attentionPillForWork(boardWork({
      featureSnapshot: {
        projectId: "proj-1",
        slug: "s",
        updatedAt: 1,
        attentions: [{ kind: "approval", label: "待审批", threadId: "ft-1" }]
      }
    }))).toEqual({ label: "待审批", tone: "warning" })
    expect(attentionPillForWork(boardWork({
      featureSnapshot: {
        projectId: "proj-1",
        slug: "s",
        updatedAt: 1,
        attentions: [{ kind: "approval", label: "待审批", threadId: "ft-1" }]
      }
    }), "git_commit")).toEqual({ label: "Git 提交确认", tone: "warning" })
    expect(attentionPillForWork(boardWork({
      featureSnapshot: {
        projectId: "proj-1",
        slug: "s",
        updatedAt: 1,
        attentions: [{ kind: "biz_retry", label: "待选择重试方式", notificationId: "n2" }]
      }
    }))).toEqual({ label: "待重试", tone: "warning" })
    expect(attentionPillForWork(boardWork({
      featureSnapshot: {
        projectId: "proj-1",
        slug: "s",
        updatedAt: 1,
        attentions: [{ kind: "failed", label: "托管失败", detail: "超时" }]
      }
    }))).toEqual({ label: "托管失败", tone: "warning" })
    expect(attentionPillForWork(boardWork({
      boardStatus: "blocked",
      blockedInfo: { kind: "browser", reason: "需要登录", sinceAt: 1 }
    }))).toEqual({ label: "浏览器接管", tone: "warning" })
    expect(attentionPillForWork(olderBlocked)).toEqual({ label: "待回答", tone: "warning" })
    expect(attentionPillForWork(newerReview)).toEqual({ label: "待确认成果", tone: "primary" })
    expect(attentionPillForWork(boardWork({
      boardStatus: "blocked",
      blockedInfo: { kind: "execution_failed", reason: "执行失败", sinceAt: 1 }
    }))).toEqual({ label: "待处理", tone: "warning" })

    // Auto-advance selection when resolved
    expect(resolveNextInboxSelection([{ id: "a" }, { id: "c" }], "b", ["a", "b", "c"])).toBe("c")
    expect(resolveNextInboxSelection([{ id: "a" }], "b", ["a", "b"])).toBe("a")
    expect(resolveNextInboxSelection([], "a", ["a"])).toBeNull()
  })

  it("收件箱快捷键可定位底部唯一的确认完成按钮，有待审批操作时优先处理审批", () => {
    const render = (pendingApprovalRequestId?: string) => {
      mocks.detailWork = boardWork({ boardStatus: "in_review", pendingApprovalRequestId,
        reviewInfo: { kind: "delivery", summary: "报告已生成", sinceAt: 1 } })
      mocks.inboxItems = [mocks.detailWork]
      return renderToStaticMarkup(createElement(TaskAttentionInbox, {
        client, onOpenWorkThread: vi.fn(), onOpenAllActive: vi.fn()
      }))
    }
    const html = render()
    const primary = html.match(/<button[^>]*data-board-primary-action="[^"]+"[^>]*>/g)
    expect(primary).toHaveLength(1)
    expect(primary?.[0]).toContain('data-board-primary-action="accept-review"')
    expect(primary?.[0]).not.toContain("disabled=")
    expect(render("approval")).not.toContain('data-board-primary-action="accept-review"')
  })

  it("验收时展示本次成果、附件和后续问答，任务要求和较早讨论默认收起", () => {
    const attachment = (name: string) => ({
      file: { name, filePath: "/" + name, size: 24 },
      source: { assistantMessageId: name, callId: name, fileIndex: 0, threadId: "thread-1" }
    })
    const first = attachment("初稿.md")
    const revised = attachment("修订.md")
    const extra = attachment("说明.md")
    mocks.detailWork = boardWork({
      boardStatus: "in_review",
      attachments: [extra, revised, first],
      reviewInfo: { kind: "delivery", summary: "修订后的成果", sinceAt: 4 }
    })
    mocks.inboxItems = [mocks.detailWork]
    const comment = { kind: "comment", actor: "bot", fromStatus: null, toStatus: null } as const
    mocks.timeline = {
      beforeId: null,
      commentCount: 4,
      items: [
        { ...comment, id: 1, createdAt: 1, body: "旧成果", attachments: [first] },
        {
          id: 2,
          createdAt: 2,
          actor: "bot",
          kind: "status",
          body: "提交了成果",
          fromStatus: "in_progress",
          toStatus: "in_review"
        },
        { ...comment, id: 3, createdAt: 4, body: "修订后的成果", attachments: [revised] },
        { ...comment, id: 4, createdAt: 5, actor: "user", body: "如何理解" },
        { ...comment, id: 5, createdAt: 6, body: "补充说明", attachments: [extra] }
      ]
    }
    const html = renderToStaticMarkup(
      createElement(TaskAttentionInbox, { client, onOpenWorkThread: vi.fn() })
    )
    const [visible, ...context] = html.split("<details")
    expect(visible).toContain("修订后的成果")
    expect(visible).toContain("修订.md")
    expect(visible).toContain("补充说明")
    expect(visible).toContain("说明.md")
    expect(visible).not.toMatch(/旧成果|初稿.md|提交了成果/)
    expect(context.join("")).toContain("旧成果")
    expect(html).toContain("相关讨论（1）")
    expect(html).toContain("任务要求")
    expect(html).not.toMatch(/<textarea|<details[^>]* open|快捷确认|切换任务状态/)
    for (const label of ["提问", "退回修改", "确认完成", "任务详情"]) expect(html).toContain(label)
  })

  it("收到与原成果同文的回复时不把补充答复当成新交付", () => {
    mocks.detailWork = boardWork({
      boardStatus: "in_review",
      reviewInfo: { kind: "delivery", summary: "报告已提交", sinceAt: 2 }
    })
    mocks.inboxItems = [mocks.detailWork]
    const comment = { kind: "comment", actor: "bot", fromStatus: null, toStatus: null } as const
    mocks.timeline = {
      beforeId: null,
      commentCount: 3,
      items: [
        { ...comment, id: 1, createdAt: 1, body: "报告已提交" },
        {
          id: 2,
          createdAt: 2,
          actor: "bot",
          kind: "status",
          body: "报告已提交",
          fromStatus: "in_progress",
          toStatus: "in_review"
        },
        { ...comment, id: 3, createdAt: 3, actor: "user", body: "确认提交了吗" },
        { ...comment, id: 4, createdAt: 4, body: "报告已提交" }
      ]
    }
    const html = renderToStaticMarkup(
      createElement(TaskAttentionInbox, { client, onOpenWorkThread: vi.fn() })
    )
    const [visible] = html.split("<details")
    expect(visible).toContain("确认提交了吗")
    expect(visible.match(/报告已提交/g)).toHaveLength(2)
    expect(html).not.toContain("相关讨论")
  })

  it("收件箱列表展示待办类型，审批区只展示本次决策，清空时展示空态", () => {
    const gitWork = boardWork({
      id: "work-git",
      taskKey: "PROJ-12",
      projectId: "proj-1",
      title: "提交重构代码",
      boardStatus: "in_progress",
      pendingApprovalRequestId: "git-req-1",
      updatedAt: Date.now() - 12 * 60_000
    })
    const reviewWork = boardWork({
      id: "work-rev",
      taskKey: "PROJ-13",
      projectId: "proj-1",
      title: "确认周报内容",
      boardStatus: "in_review",
      reviewInfo: { kind: "delivery", summary: "周报已生成", sinceAt: Date.now() - 2 * 60_000 }
    })
    mocks.inboxItems = [gitWork, reviewWork]
    mocks.approvalKinds = { "work-git": "git_commit" }
    mocks.detailWork = gitWork
    mocks.pendingApproval = {
      requestId: "git-req-1",
      workId: "work-git",
      threadId: "thread-1",
      kind: "git_commit",
      toolName: "execute",
      summary: "refactor: clean task board",
      gitCommit: {
        workspacePath: "/workspace",
        independentWork: true,
        suggestedMessage: "refactor: clean task board",
        suggestedFilePaths: ["TaskAttentionInbox.tsx"]
      }
    }

    const html = renderToStaticMarkup(createElement(TaskAttentionInbox, {
      client,
      projectNames: new Map([["proj-1", "测试项目"]]),
      onOpenWorkThread: vi.fn(),
      onOpenAllActive: vi.fn()
    }))
    expect(html).toContain("提交重构代码")
    expect(html).toContain("PROJ-12")
    expect(html).toContain("测试项目")
    expect(html).toContain("Git 提交确认")
    expect(html).toContain("确认周报内容")
    expect(html).toContain("待确认成果")
    expect(html).toContain("待你确认 Git 提交")
    expect(html).toContain("TaskAttentionInbox.tsx")
    expect(html).toContain("查看提交并确认")
    expect(html).toContain("暂不提交")
    expect(html).toContain("任务详情")
    expect(html).not.toMatch(/进展与讨论|定时与同步|切换任务状态|评论或补充指令/)

    // Empty state when all items cleared
    mocks.inboxItems = []
    mocks.detailWork = undefined
    const emptyHtml = renderToStaticMarkup(createElement(TaskAttentionInbox, {
      client,
      onOpenWorkThread: vi.fn(),
      onOpenAllActive: vi.fn()
    }))
    expect(emptyHtml).toContain("所有待处理事项已清空")
    expect(emptyHtml).toContain("查看全部任务")
  })
})

it("收件箱只保留未读终态并按任务去重", () => {
  const work = boardWork({ boardStatus: "done", unreadEventId: 2 })
  const cancelled = boardWork({ id: "cancel", boardStatus: "cancelled", unreadEventId: 3 })
  const items = projectAttentionInboxItems(emptyPage({
    done: { items: [work, work, boardWork({ id: "read", boardStatus: "done" })], nextCursor: null },
    cancelled: { items: [cancelled], nextCursor: null }
  }))
  expect(items.map(item => attentionPillForWork(item).label).sort()).toEqual(["已取消", "已完成"])
})
