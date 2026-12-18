import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotClient, BotSchedule } from "../../../../shared/bots/contracts"
import type { BotBoardPendingApproval, BotWorkFeatureSnapshot } from "../../../../shared/bots/work"
import { boardWork } from "./board-test-fixture"
import { TaskDetailContent } from "./TaskDetailContent"
import { decideFeatureHumanGate } from "./TaskFeatureSection"
import { TaskCommentTimeline } from "./TaskProgressComments"

const mocks = vi.hoisted(() => ({
  wakeups: [] as BotSchedule[],
  pendingApproval: undefined as BotBoardPendingApproval | null | undefined,
  hasResultComment: false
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
        : fallback === "无法读取任务进展。" && mocks.hasResultComment
          ? { value: { items: [], hasResultComment: true }, refresh: vi.fn() }
          : { value: fallback === "无法读取任务定时计划。" ? mocks.wakeups : undefined, refresh: vi.fn() },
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
  mocks.wakeups = []
  mocks.pendingApproval = undefined
  mocks.hasResultComment = false
  vi.unstubAllGlobals()
})

describe("V2.1 任务详情主体与原位拍板", () => {
  it("定时与同步保留已停用的 Bot 周期预约和管理操作", () => {
    const work = boardWork()
    mocks.wakeups = [{
      id: "follow",
      botId: work.botId,
      workId: work.id,
      version: 2,
      enabled: false,
      name: "Bot 预约跟进",
      message: "检查回执",
      frequency: "weekly",
      weekday: 0,
      runAtTime: "09:00",
      timezone: "Asia/Shanghai",
      nextRunAt: null,
      taskWakeup: { createdBy: "bot", mode: "check_in", kind: "bot_followup" }
    }]
    const html = renderToStaticMarkup(
      createElement(TaskDetailContent, {
        client,
        work,
        initialTab: "schedule",
        onChanged: vi.fn(),
        onOpenWorkThread: vi.fn()
      })
    )
    for (const text of ["Bot 预约跟进", "每周日 09:00", "已停用", "启用", "改期", "取消预约"]) {
      expect(html).toContain(text)
    }
    expect(html).not.toContain("暂无下次执行")
  })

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
    expect(todoHtml).not.toContain("概览")
    expect(todoHtml).toMatch(/role="tab" aria-selected="true"[^>]*><span>进展与讨论/)
    expect(todoHtml).not.toContain("<details")
    const field = todoHtml.match(/<textarea data-task-field="goal"[^>]*>/)?.[0]
    expect(field).toContain("w-full")
    expect(field).toContain("overflow-y-auto")
    expect(field).not.toMatch(/-mx-2|w-\[calc/)
    expect(todoHtml).toContain("进展与讨论")
    expect(todoHtml).toContain("定时与同步")
    expect(todoHtml).toContain('aria-label="任务要求"')

    // in_progress (running): 停止本轮 + 删除任务(禁用并提示停止本轮后可删除)
    const runningHtml = render({ boardStatus: "in_progress", executionState: "running" })
    expect(runningHtml).toContain("停止本轮")
    expect(runningHtml).toContain("正在处理…")
    expect(runningHtml).not.toContain("正在读取任务进展")
    expect(runningHtml).toContain("停止本轮后可删除")
    expect(runningHtml).toMatch(/<button[^>]*disabled=""[^>]*>[^]*?删除任务/)

    // in_progress (idle): 标记完成 + 删除任务(可用)
    const idleHtml = render({ boardStatus: "in_progress", executionState: "completed" })
    expect(idleHtml).toContain("标记完成")
    expect(idleHtml).toContain("删除任务")
    expect(idleHtml).not.toContain("停止本轮后可删除")

    // in_review: 确认完成 + 退回修改
    const reviewHtml = render({ boardStatus: "in_review", reviewInfo: { kind: "delivery", summary: "初稿完成", sinceAt: 1 } })
    expect(reviewHtml).toContain("确认完成")
    expect(reviewHtml).toContain("退回修改")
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

  it("已启动任务直接显示短要求，长说明可展开，均不可编辑", () => {
    const render = (goal: string, taskOriginKind: "manual" | "chat") =>
      renderToStaticMarkup(createElement(TaskDetailContent, {
        client, work: boardWork({ goal, taskOriginKind }), onChanged: vi.fn(), onOpenWorkThread: vi.fn()
      }))
    const short = render("请核对清单", "manual")
    expect(short).toMatch(/任务要求<\/span><p[^>]*>请核对清单<\/p>/)
    expect(short).not.toMatch(/<details|>展开<|data-task-field="goal"/)
    for (const goal of ["第一行\n第二行\n第三行", "请核对清单".repeat(30)]) {
      const long = render(goal, "chat")
      expect(long).toContain("任务说明")
      expect(long).toContain("line-clamp-2")
      expect(long).toContain(goal)
      expect(long).toMatch(/aria-expanded="false"[^>]*>展开<\/button>/)
      expect(long).not.toContain('data-task-field="goal"')
    }
  })

  it("旧概览入口打开讨论，历次交付默认收起，评论下可预览和保存文件", () => {
    const attachments = ["first", "second"].map(assistantMessageId => ({
      file: { name: "核对表.csv", filePath: "/核对表.csv", size: 10, attachmentPath: "/" + assistantMessageId + "/核对表.csv" },
      source: { threadId: "thread-1", assistantMessageId, callId: "delivery", fileIndex: 0 }
    }))
    const work = boardWork({ taskOriginKind: "manual", attachments, executionState: "running" })
    const html = renderToStaticMarkup(createElement(TaskDetailContent, {
      client, work, initialTab: "overview", onChanged: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(html).not.toContain("概览")
    expect(html).toContain('aria-label="进展与讨论"')
    expect(html).not.toMatch(/<details[^>]*open=/)
    expect(html).toContain("交付附件（2）")
    expect(html).toContain("[&amp;::-webkit-details-marker]:hidden")
    expect(html.match(/aria-label="打开 核对表.csv"/g)).toHaveLength(2)
    const timeline = renderToStaticMarkup(createElement(TaskCommentTimeline, {
      client, work, onRetry: vi.fn(),
      messages: [{ id: 1, actor: "bot", kind: "comment", createdAt: 1, body: "表已更新",
        fromStatus: null, toStatus: null, attachments: attachments.slice(1) }]
    }))
    expect(timeline).toMatch(/表已更新[^]*aria-label="打开 核对表.csv"[^]*正在处理…/)
    expect(timeline).toContain("bot-delivered-file-save")
  })

  it("聊天交办的结论仅在讨论中尚无对应评论时单独展示", () => {
    const work = boardWork({ resultConclusion: { kind: "ready", summary: "已完成合并核查" } })
    const render = () => renderToStaticMarkup(createElement(TaskDetailContent, {
      client, work, onChanged: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(render()).toContain("已完成合并核查")
    mocks.hasResultComment = true
    expect(render()).not.toContain("已完成合并核查")
  })

  it("进展与讨论时间流使用 Markdown 完整渲染加粗与行内代码，不泄露原始星号或嵌套滚动条", () => {
    const html = renderToStaticMarkup(createElement(TaskCommentTimeline, {
      client, work: boardWork(),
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
      client, work: boardWork(),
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
    expect(html).not.toMatch(/待你验收|待确认成果|核对结果/)
    expect(html).toMatch(/<form[^>]*>[^]*aria-pressed="true"[^>]*>提问<[^]*退回修改[^]*accept-review[^]*确认完成[^]*<textarea/)
    expect(html).toContain("确认完成")
    expect(html).toContain("退回修改")
    expect(html).toContain("正在读取任务进展")
    expect(html).toContain('aria-label="发送"')
    const render = (error?: string) => renderToStaticMarkup(createElement(TaskCommentTimeline, {
      client, work: boardWork(),
      messages: [], onRetry: vi.fn(), error
    }))
    expect(render()).toContain("还没有进展与讨论")
    expect(render("暂时不可用")).toContain("重试")
    expect(render("暂时不可用")).not.toContain("还没有进展与讨论")
  })

  it("普通阻塞去掉顶部大橙框，底部统一展示补充并继续、提问与取消任务，特殊阻塞仍保留顶部介入卡", () => {
    const business = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({
        boardStatus: "blocked",
        blockedInfo: { kind: "business", reason: "虚假银行名称，无法查询", sinceAt: 5 }
      }),
      initialTab: "discussion",
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(business).not.toMatch(/需要你处理|重试 \/ 补充说明|可在下方输入新指令让 Bot 继续/)
    expect(business).toMatch(/<form[^>]*>[^]*aria-pressed="true"[^>]*>[^]*补充并继续[^]*aria-pressed="false"[^>]*>提问<[^]*取消任务[^]*<textarea/)
    expect(business).toContain('aria-label="继续执行"')

    const browser = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({
        boardStatus: "blocked",
        blockedInfo: { kind: "browser", reason: "请完成登录验证", sinceAt: 5 }
      }),
      initialTab: "discussion",
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(browser).toContain("bot-browser-help")
    expect(browser.match(/请完成登录验证/g)).toHaveLength(1)
    expect(browser).not.toContain("需要你处理 · 浏览器接管")
    expect(browser).not.toContain("补充并继续")

    const timeline = renderToStaticMarkup(createElement(TaskCommentTimeline, {
      client,
      work: boardWork({
        boardStatus: "blocked",
        blockedInfo: { kind: "execution_failed", reason: "连接超时", actionHint: "请检查网络后重试", sinceAt: 5 }
      }),
      onRetry: vi.fn(),
      messages: [
        { id: 1, actor: "bot", kind: "comment", fromStatus: null, toStatus: null, createdAt: 1, body: "已解释业务阻塞原因" },
        { id: 2, actor: "bot", kind: "status", fromStatus: "in_progress", toStatus: "blocked", createdAt: 2, body: "重复的阻塞摘要" },
        { id: 3, actor: "system", kind: "status", fromStatus: "in_progress", toStatus: "blocked", createdAt: 3, body: "连接超时" }
      ]
    }))
    expect(timeline).not.toContain("重复的阻塞摘要")
    expect(timeline).toContain("连接超时")
    expect(timeline).toContain("请检查网络后重试")

    const questionTimeline = renderToStaticMarkup(createElement(TaskCommentTimeline, {
      client,
      work: boardWork({
        boardStatus: "blocked",
        blockedInfo: {
          kind: "user_input",
          requestId: "q-1",
          reason: "是否恢复 5 分钟股价监控？",
          actionHint: "请在任务详情或招乎中回复问题",
          sinceAt: 5
        }
      }),
      onRetry: vi.fn(),
      messages: [
        { id: 1, actor: "system", kind: "status", fromStatus: "in_progress", toStatus: "blocked", createdAt: 1, body: "是否恢复 5 分钟股价监控？" }
      ]
    }))
    expect(questionTimeline).toContain("将任务标记为已阻塞")
    expect(questionTimeline).not.toContain("是否恢复 5 分钟股价监控？")
    expect(questionTimeline).not.toContain("请在任务详情或招乎中回复问题")
  })

  it("已启动且未结束的普通任务显示浏览器 Tab 并复用 BotBrowserPanel，终态和未启动草稿隐藏", () => {
    const browserClient = {
      ...client,
      browserPreview: vi.fn(async () => ({ control: "bot" as const, generation: 1, pageId: null, pages: [] }))
    } as unknown as BotClient
    const active = renderToStaticMarkup(createElement(TaskDetailContent, {
      client: browserClient,
      work: boardWork({ boardStatus: "in_review", threadInitialized: true }),
      initialTab: "browser",
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(active).toContain(">浏览器<")
    expect(active).toContain('aria-label="工作浏览器"')
    expect(active).toContain("bot-browser-panel")

    for (const work of [
      boardWork({ boardStatus: "todo", threadInitialized: false }),
      boardWork({ boardStatus: "done", threadInitialized: true }),
      boardWork({ boardStatus: "cancelled", threadInitialized: true })
    ]) {
      const hidden = renderToStaticMarkup(createElement(TaskDetailContent, {
        client: browserClient,
        work,
        initialTab: "browser",
        onChanged: vi.fn(),
        onOpenWorkThread: vi.fn()
      }))
      expect(hidden).not.toContain(">浏览器<")
      expect(hidden).not.toContain('aria-label="工作浏览器"')
    }
  })
})
