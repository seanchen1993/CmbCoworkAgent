import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardPendingApproval, BotWorkFeatureSnapshot } from "../../../../shared/bots/work"
import { boardWork } from "./board-test-fixture"
import { TaskDetailContent } from "./TaskDetailContent"
import { decideFeatureHumanGate } from "./TaskFeatureSection"
import { TaskCommentTimeline } from "./TaskProgressComments"

const mocks = vi.hoisted(() => ({
  pendingApproval: undefined as BotBoardPendingApproval | null | undefined
}))

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: ReactNode }) => children,
  PopoverContent: ({ children }: { children: ReactNode }) => createElement("div", { "data-popover-menu": "true" }, children)
}))
vi.mock("@/components/chat/AgentGitCommitDialog", () => ({
  AgentGitCommitDialog: (props: Record<string, unknown>) =>
    createElement("div", { "data-git-commit-dialog": String(props.requestId ?? "") }, "MockGitCommitDialog")
}))
vi.mock("./use-task-board", async importOriginal => {
  const actual = await importOriginal<typeof import("./use-task-board")>()
  return {
    ...actual,
    useBoardRead: (_client: unknown, _read: unknown, fallback: string) =>
      fallback === "无法读取待审批操作。"
        ? { value: mocks.pendingApproval, refresh: vi.fn() }
        : { value: undefined, refresh: vi.fn() },
    useProjectBotConfig: () => ({ value: null, refresh: vi.fn() })
  }
})

const client = {
  hostId: "local",
  board: {
    delete: vi.fn(async () => {}),
    pendingApproval: vi.fn(async () => mocks.pendingApproval ?? null),
    decideApproval: vi.fn(async () => {}),
    getFeatureDetail: vi.fn(async () => null)
  },
  works: {
    stop: vi.fn(async () => {})
  }
} as unknown as BotClient

afterEach(() => {
  mocks.pendingApproval = undefined
  vi.unstubAllGlobals()
})

describe("V2.1 任务详情主体与原位拍板", () => {
  it("按状态渲染统一白话主按钮与右上角删除菜单（运行中置灰提示）", () => {
    const render = (overrides: Parameters<typeof boardWork>[0]) =>
      renderToStaticMarkup(createElement(TaskDetailContent, {
        client,
        work: boardWork(overrides),
        onChanged: vi.fn(),
        onOpenWorkThread: vi.fn()
      }))

    // 待办任务可以直接修改标题和任务要求。
    const todoHtml = render({ boardStatus: "todo", threadInitialized: false })
    expect(todoHtml).toContain("开始执行")
    expect(todoHtml).toContain('data-task-field="title"')
    expect(todoHtml).toContain('data-task-field="goal"')
    expect(todoHtml).not.toMatch(/编辑目标|编辑标题|>编辑<|>保存</)
    expect(todoHtml).toContain("取消任务")
    expect(todoHtml).toContain("删除任务")
    expect(todoHtml).not.toContain("停止本轮后可删除")
    expect(todoHtml).toContain("概览")
    expect(todoHtml).toContain("进展与讨论")
    expect(todoHtml).toContain("定时与同步")
    expect(todoHtml).toContain('aria-label="任务要求"')

    // in_progress (running): 停止本轮 + 删除任务(禁用并提示停止本轮后可删除)
    const runningHtml = render({ boardStatus: "in_progress", executionState: "running" })
    expect(runningHtml).toContain("停止本轮")
    expect(runningHtml).toContain("停止本轮后可删除")
    expect(runningHtml).toMatch(/<button[^>]*disabled=""[^>]*>[^]*?删除任务/)

    // in_progress (idle): 标记完成 + 删除任务(可用)
    const idleHtml = render({ boardStatus: "in_progress", executionState: "completed" })
    expect(idleHtml).toContain("标记完成")
    expect(idleHtml).toContain("删除任务")
    expect(idleHtml).not.toContain("停止本轮后可删除")

    // in_review: 确认完成 + 提修改意见
    const reviewHtml = render({ boardStatus: "in_review", reviewInfo: { kind: "delivery", summary: "初稿完成", sinceAt: 1 } })
    expect(reviewHtml).toContain("确认完成")
    expect(reviewHtml).toContain("提修改意见")
    expect(reviewHtml).toContain('data-board-primary-action="accept-review"')

    // done: 重新打开 + 删除任务(可用)
    const doneHtml = render({ boardStatus: "done" })
    expect(doneHtml).toContain("重新打开")
    expect(doneHtml).toContain("删除任务")

    // cancelled: 只读提示 + 删除任务(可用)
    const cancelledHtml = render({ boardStatus: "cancelled" })
    expect(cancelledHtml).toContain("任务已取消")
    expect(cancelledHtml).not.toContain("data-task-field")
    expect(cancelledHtml).toContain("删除任务")
  })

  it("原位渲染普通本机操作审批卡（批准 / 拒绝）与 Git 提交确认卡（查看提交并确认 / 暂不提交）", () => {
    mocks.pendingApproval = {
      requestId: "req-tool-1",
      workId: "work-1",
      threadId: "thread-1",
      kind: "tool",
      toolName: "execute",
      summary: "npm run typecheck:node",
      detail: "工作目录: /workspace"
    }
    const toolHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({ boardStatus: "in_progress", pendingApprovalRequestId: "req-tool-1" }),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(toolHtml).toContain("待你批准本机操作 · execute")
    expect(toolHtml).toContain("npm run typecheck:node")
    expect(toolHtml).toContain("查看详情")
    expect(toolHtml).toContain("批准")
    expect(toolHtml).toContain("拒绝")
    expect(toolHtml).toContain('data-board-primary-action="approve"')

    mocks.pendingApproval = {
      requestId: "req-git-1",
      workId: "work-1",
      threadId: "thread-1",
      kind: "git_commit",
      toolName: "execute",
      summary: "feat: implement inbox",
      gitCommit: {
        workspacePath: "/workspace",
        independentWork: true,
        suggestedMessage: "feat: implement inbox",
        reviewReason: "请确认提交文件和任务卡"
      }
    }
    const gitHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({ boardStatus: "in_progress", pendingApprovalRequestId: "req-git-1" }),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(gitHtml).toContain("待你确认 Git 提交")
    expect(gitHtml).toContain("feat: implement inbox")
    expect(gitHtml).toContain("请确认提交文件和任务卡")
    expect(gitHtml).toContain("查看提交并确认")
    expect(gitHtml).toContain("暂不提交")
    expect(gitHtml).toContain('data-board-primary-action="git-commit"')

    // Graceful fallback when pendingApproval resolves to null
    mocks.pendingApproval = null
    const fallbackHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({ boardStatus: "in_progress", pendingApprovalRequestId: "req-gone" }),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(fallbackHtml).toContain("打开完整对话")
  })

  it("原位渲染 Feature 门禁行动卡与关联特性门禁操作，并通过 appNotifications.decide 提交决议", async () => {
    const featureSnapshot: BotWorkFeatureSnapshot = {
      projectId: "proj-1",
      slug: "auth-upgrade",
      stageName: "代码评审",
      updatedAt: 2000,
      attentions: [
        {
          kind: "human_gate",
          label: "发布前人工确认",
          detail: "请核对回归测试报告后放行",
          notificationId: "gate-42",
          threadId: "feature-thread-1"
        }
      ]
    }
    const html = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({
        projectId: "proj-1",
        featureSlug: "auth-upgrade",
        featureSnapshot
      }),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(html).toContain("特性门禁待确认 · 发布前人工确认")
    expect(html).toContain("请核对回归测试报告后放行")
    expect(html).toContain("通过门禁")
    expect(html).toContain("驳回")
    expect(html).toContain("查看特性")
    expect(html).toContain('data-board-primary-action="human-gate"')

    const decide = vi.fn()
      .mockResolvedValueOnce({ applied: true, message: "ok" })
      .mockResolvedValueOnce({ applied: false, message: "stale" })
    vi.stubGlobal("window", { api: { appNotifications: { decide } } })

    await expect(decideFeatureHumanGate("gate-42", "approve")).resolves.toBeUndefined()
    expect(decide).toHaveBeenCalledWith({ notificationId: "gate-42", action: "approve" })
    await expect(decideFeatureHumanGate("gate-42", "reject")).rejects.toThrow("门禁状态已变化，请刷新后重试")
    expect(decide).toHaveBeenCalledWith({ notificationId: "gate-42", action: "reject" })
  })

  it("进展与讨论时间流使用 Markdown 完整渲染加粗与行内代码，不泄露原始星号或嵌套滚动条", () => {
    const html = renderToStaticMarkup(createElement(TaskCommentTimeline, {
      onRetry: vi.fn(),
      messages: [
        { id: 1, actor: "bot", kind: "status", fromStatus: "in_progress", toStatus: "in_review", createdAt: 1, body: "" },
        { id: 2, actor: "bot", kind: "comment", createdAt: 2, fromStatus: null, toStatus: null, body: "已完成 **核心检查**，详见 `src/main/bots/host.ts`。" }
      ]
    }))
    expect(html).toContain("Bot将状态从「进行中」改为「审核中」")
    expect(html).toContain("提交了成果，等待验收")
    expect(html).toContain("<strong>核心检查</strong>")
    expect(html).toContain("<code>src/main/bots/host.ts</code>")
    expect(html).not.toContain("**核心检查**")
    expect(html).not.toContain("max-h-64")
  })

  it("显示负责 Bot、按日期分组，长评论默认折叠且可以查看更早记录", () => {
    const html = renderToStaticMarkup(createElement(TaskCommentTimeline, {
      bot: { id: "bot-1", name: "对账助手", color: "#168e87", shape: "drop", archived: false },
      onRetry: vi.fn(), onMore: vi.fn(),
      messages: [
        { id: 1, actor: "bot", kind: "comment", fromStatus: null, toStatus: null, createdAt: 1,
          body: "**核对结果**\n" + "详细记录\n".repeat(20) + "最后一条" },
        { id: 2, actor: "user", kind: "comment", fromStatus: null, toStatus: null, createdAt: 60000, body: "请复核" },
        { id: 3, actor: "system", kind: "status", fromStatus: "in_progress", toStatus: "blocked", createdAt: 86400000, body: "" }
      ]
    }))
    expect(html).toContain(">对账助手<")
    expect(html).toContain(">你<")
    expect(html).toContain("<strong>核对结果</strong>")
    expect(html).toContain("展开全文")
    expect(html).not.toContain("最后一条")
    expect(html).toContain("查看更早记录")
    expect(html.match(/>1970-01-01</g)).toHaveLength(1)
    expect(html).toContain(">1970-01-02<")
    expect(html).toContain(">08:01<")
  })

  it("讨论页保留验收和修改入口，区分空记录、加载和失败", () => {
    const html = renderToStaticMarkup(createElement(TaskDetailContent, {
      client, work: boardWork({ boardStatus: "in_review", reviewInfo: { kind: "delivery", summary: "核对结果", sinceAt: 5 } }),
      initialTab: "discussion", onChanged: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(html).toContain("待你验收")
    expect(html).toContain("确认完成")
    expect(html).toContain("提修改意见")
    expect(html).toContain("正在读取任务进展")
    expect(html).toContain('aria-label="发送"')
    const render = (error?: string) => renderToStaticMarkup(createElement(TaskCommentTimeline, {
      messages: [], onRetry: vi.fn(), error
    }))
    expect(render()).toContain("还没有进展与讨论")
    expect(render("暂时不可用")).toContain("重试")
    expect(render("暂时不可用")).not.toContain("还没有进展与讨论")
  })
})
