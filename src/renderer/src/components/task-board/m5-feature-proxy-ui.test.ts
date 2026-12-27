import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotFeatureSession } from "../../../../shared/bots/feature"
import type {
  BotBoardPendingApproval,
  BotProjectConfig,
  BotWorkFeatureSnapshot,
  BotWorkQuestion
} from "../../../../shared/bots/work"
import {
  NEW_FEATURE_SESSION_TARGET,
  resolveFeatureTarget,
  resolveFeatureOpenThreadId
} from "./board-actions"
import { boardWork } from "./board-test-fixture"
import { TaskAttentionInbox } from "./TaskAttentionInbox"
import { TaskDetailContent } from "./TaskDetailContent"

const mocks = vi.hoisted(() => ({
  featureDetail: undefined as BotWorkFeatureSnapshot | null | undefined,
  pendingQuestion: undefined as BotWorkQuestion | null | undefined,
  pendingApproval: undefined as BotBoardPendingApproval | null | undefined,
  projectConfig: null as BotProjectConfig | null,
  inboxItems: [] as ReturnType<typeof boardWork>[],
  approvalKinds: {} as Record<string, BotBoardPendingApproval["kind"]>,
  detailWork: undefined as ReturnType<typeof boardWork> | undefined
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
    useProjectBotConfig: () => ({ value: mocks.projectConfig, refresh: vi.fn() }),
    useBoardWork: (_client: unknown, workId: string | null) => ({
      value: workId && mocks.detailWork?.id === workId ? mocks.detailWork : undefined,
      error: undefined,
      refresh: vi.fn()
    }),
    useBoardRead: (_client: unknown, read: unknown, fallback: string) => {
      if (fallback === "无法读取特性详情。") {
        return { value: read ? mocks.featureDetail : undefined, refresh: vi.fn() }
      }
      if (fallback === "无法读取待回答的问题。") {
        return { value: read ? mocks.pendingQuestion : undefined, refresh: vi.fn() }
      }
      if (fallback === "无法读取待审批操作。") {
        return { value: read ? mocks.pendingApproval : undefined, refresh: vi.fn() }
      }
      if (fallback === "无法读取待处理事项。") {
        return { value: { items: mocks.inboxItems, approvalKinds: mocks.approvalKinds }, refresh: vi.fn() }
      }
      return { value: undefined, refresh: vi.fn() }
    }
  }
})

const client = {
  hostId: "local",
  subscribe: () => () => {},
  board: {
    start: vi.fn(async () => boardWork()),
    comment: vi.fn(async () => boardWork()),
    controlFeature: vi.fn(async () => boardWork()),
    complete: vi.fn(async () => boardWork()),
    delete: vi.fn(async () => {}),
    pendingQuestion: vi.fn(async () => mocks.pendingQuestion ?? null),
    answerQuestion: vi.fn(async () => {}),
    pendingApproval: vi.fn(async () => mocks.pendingApproval ?? null),
    decideApproval: vi.fn(async () => {}),
    getFeatureDetail: vi.fn(async () => mocks.featureDetail ?? null)
  },
  works: {
    stop: vi.fn(async () => {})
  }
} as unknown as BotClient

const sampleSessions: BotFeatureSession[] = [
  { threadId: "ft-1", title: "需求拆解会话", phase: "idle", stageName: "需求分析" },
  { threadId: "ft-2", title: "方案设计会话", phase: "running", stageName: "设计" },
  { threadId: "ft-3", title: "核心编码会话", phase: "idle", stageName: "编码" },
  { threadId: "ft-4", title: "回归测试会话", phase: "idle", stageName: "验证" },
  { threadId: "ft-5", title: "上线检查会话", phase: "idle", stageName: "发布" }
]

const configuredProject: BotProjectConfig = {
  projectId: "proj-1",
  spaceId: "space-1",
  defaultBotId: "bot-1",
  mainThreadId: "main-1",
  hasTaskHistory: true,
  createdAt: 1,
  updatedAt: 1,
  imChannels: [
    {
      spaceId: "space-1",
      botId: "bot-1",
      channelType: "group",
      bindingId: "bind-1",
      conversationKey: "conv-1",
      syncEnabled: true,
      label: "研发群",
      state: "active",
      connected: true,
      createdAt: 1,
      updatedAt: 1
    }
  ]
}

afterEach(() => {
  mocks.featureDetail = undefined
  mocks.pendingQuestion = undefined
  mocks.pendingApproval = undefined
  mocks.projectConfig = null
  mocks.inboxItems = []
  mocks.approvalKinds = {}
  mocks.detailWork = undefined
})

describe("M5 特性代理卡前端交互与全量 UI 直通", () => {
  it("特性卡只有一页，隐藏默认跟进要求，已接入招乎时也不显示单卡推送开关", () => {
    const render = () => renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({
        projectId: "proj-1", featureSlug: "feat-auth", taskOriginKind: "feature",
        goal: "追踪该特性的进展。", threadInitialized: false, boardStatus: "todo"
      }),
      initialTab: "schedule",
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    const noImHtml = render()
    expect(noImHtml).not.toMatch(/role="tablist"|进展与讨论|同步设置|定时计划|追踪该特性的进展|关联特性/)
    expect(noImHtml).toContain("编辑跟进要求")
    expect(noImHtml).not.toContain("推送执行结果到招乎")
    mocks.projectConfig = configuredProject
    const withImHtml = render()
    expect(withImHtml).not.toContain("推送执行结果到招乎")
    expect(withImHtml).not.toMatch(/role="tablist"|定时计划/)
  })

  it("特性卡用标题旁的入口打开特性，运行状态决定托管和会话操作", () => {
    const render = (
      overrides: Parameters<typeof boardWork>[0],
      detail?: BotWorkFeatureSnapshot
    ) => {
      mocks.featureDetail = detail
      return renderToStaticMarkup(createElement(TaskDetailContent, {
        client,
        work: boardWork({
          projectId: "proj-1",
          featureSlug: "feat-auth",
          taskOriginKind: "feature",
          threadInitialized: false,
          ...overrides
        }),
        onChanged: vi.fn(),
        onOpenWorkThread: vi.fn()
      }))
    }

    const todoHtml = render({ boardStatus: "todo" }, {
      projectId: "proj-1",
      slug: "feat-auth",
      updatedAt: 10,
      attentions: [],
      sessions: []
    })
    expect(todoHtml).not.toMatch(/当前项目会话|完整对话/)
    expect(todoHtml).toContain('aria-label="在项目模式中打开"')
    expect(todoHtml).toContain("发送消息并新建当前阶段会话")
    expect(todoHtml).toContain("开始托管")
    expect(todoHtml).toContain("默认模型")
    expect(todoHtml).toContain("码豆模型PRO")
    expect(todoHtml).toContain("闲时模型 Ultra")
    expect(todoHtml).toContain("托管设置…")
    expect(todoHtml).toContain("单开当前阶段会话")

    for (const boardStatus of ["todo", "done"] as const) {
      const snapshot = { projectId: "proj-1", slug: "feat-auth", updatedAt: 20, attentions: [] }
      const managed = render({ boardStatus }, { ...snapshot, managedRun: { runId: "running", status: "running" } })
      expect(managed).toContain("停止托管")
      expect(managed).not.toMatch(/开始托管|继续托管/)
      const session = render({ boardStatus }, { ...snapshot, sessions: [sampleSessions[1]] })
      expect(session).toContain("停止本轮")
      expect(session).not.toMatch(/开始托管|继续托管/)
    }
    const done = render({ boardStatus: "done" }, {
      projectId: "proj-1", slug: "feat-auth", updatedAt: 20, attentions: [], sessions: [], featureStatus: "done"
    })
    expect(done).toContain("继续托管")
    expect(done).toContain("单开当前阶段会话")
    expect(done).toContain("发送消息并新建当前阶段会话")
    const archived = render({ boardStatus: "done" }, {
      projectId: "proj-1", slug: "feat-auth", updatedAt: 20, attentions: [], featureStatus: "archived"
    })
    expect(archived).not.toMatch(/开始托管|继续托管|单开当前阶段会话|评论或补充指令/)
    // in_progress 托管运行中：主按钮「停止托管」
    const managedHtml = render({ boardStatus: "in_progress" }, {
      projectId: "proj-1",
      slug: "feat-auth",
      updatedAt: 20,
      attentions: [],
      managedRun: { runId: "run-1", status: "running", currentThreadId: "ft-2" },
      sessions: sampleSessions.slice(0, 2)
    })
    expect(managedHtml).toContain("停止托管")
    expect(managedHtml).not.toContain("停止本轮")
    expect(managedHtml).not.toContain("删除")
    expect(managedHtml).not.toContain("当前项目会话")

    // in_progress 单原生会话运行中：主按钮「停止本轮」
    const singleRunningHtml = render({ boardStatus: "in_progress" }, {
      projectId: "proj-1",
      slug: "feat-auth",
      updatedAt: 30,
      attentions: [],
      managedRun: null,
      sessions: [sampleSessions[1]]
    })
    expect(singleRunningHtml).toContain("停止本轮")
    expect(singleRunningHtml).not.toContain("停止托管")

    // in_progress 空闲：主按钮「继续托管」+ 切换模型/单会话菜单
    const idleHtml = render({ boardStatus: "in_progress" }, {
      projectId: "proj-1",
      slug: "feat-auth",
      updatedAt: 40,
      attentions: [],
      managedRun: { runId: "run-1", status: "completed", currentThreadId: "ft-1" },
      sessions: [sampleSessions[0]]
    })
    expect(idleHtml).not.toContain("标记完成")
    expect(idleHtml).toContain("继续托管")
    expect(idleHtml).toContain("单开当前阶段会话")
  })

  it("未读取会话时不能新建，多条空闲会话必须明确选择，托管期间锁定目标", () => {
    const sessions = sampleSessions.filter(session => session.phase === "idle")
    expect(resolveFeatureTarget({})).toBeUndefined()
    expect(resolveFeatureTarget({ sessions: [] })).toBe(NEW_FEATURE_SESSION_TARGET)
    expect(resolveFeatureTarget({ sessions: [sessions[0]] })).toBe("ft-1")
    expect(resolveFeatureTarget({ sessions })).toBeUndefined()
    expect(resolveFeatureTarget({ sessions }, "ft-3")).toBe("ft-3")
    expect(resolveFeatureTarget({ sessions }, "removed")).toBeUndefined()
    expect(resolveFeatureTarget({ sessions }, NEW_FEATURE_SESSION_TARGET)).toBe(NEW_FEATURE_SESSION_TARGET)
    expect(resolveFeatureTarget({ sessions: sampleSessions })).toBe("ft-2")
    expect(resolveFeatureTarget({
      managedRun: { runId: "run-1", status: "running", currentThreadId: "ft-2" },
      sessions: sampleSessions
    }, "ft-1")).toBe("ft-2")
    expect(resolveFeatureTarget({
      managedRun: { runId: "run-1", status: "running" }, sessions
    }, "ft-1")).toBeUndefined()
    expect(resolveFeatureOpenThreadId({ managedRun: null, sessions: sampleSessions, attentions: [] })).toBe("ft-2")
  })

  it("只显示一份会话列表，选中和打开分开，托管期间其他会话只能查看", () => {
    mocks.featureDetail = {
      projectId: "proj-1",
      slug: "feat-auth",
      updatedAt: 100,
      attentions: [],
      managedRun: null,
      sessions: sampleSessions
    }
    const unlockedHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({
        projectId: "proj-1",
        featureSlug: "feat-auth",
        taskOriginKind: "feature",
        threadInitialized: false,
        boardStatus: "in_progress"
      }),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(unlockedHtml).toContain("需求拆解会话")
    expect(unlockedHtml).toContain("方案设计会话")
    expect(unlockedHtml).toContain("核心编码会话")
    expect(unlockedHtml).toContain("回归测试会话")
    expect(unlockedHtml).toContain('aria-label="打开项目会话：上线检查会话"')
    expect(unlockedHtml).not.toMatch(/发消息到此会话|选择发送目标会话|<select/)
    expect(unlockedHtml).toContain("新建会话")
    expect(unlockedHtml.match(/aria-pressed="true"/g)).toHaveLength(1)

    mocks.featureDetail = {
      projectId: "proj-1",
      slug: "feat-auth",
      updatedAt: 200,
      attentions: [],
      managedRun: { runId: "run-1", status: "running", currentThreadId: "ft-2" },
      sessions: sampleSessions.slice(0, 3)
    }
    const lockedHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({
        projectId: "proj-1",
        featureSlug: "feat-auth",
        taskOriginKind: "feature",
        threadInitialized: false,
        boardStatus: "in_progress"
      }),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(lockedHtml).not.toContain("新建会话")
    expect(lockedHtml).toContain('aria-label="打开项目会话：需求拆解会话"')
    expect(lockedHtml).not.toContain('aria-label="选择发送目标会话"')
    expect(lockedHtml).toContain('title="托管运行中不可切换会话"')
  })

  it("全量人类决策卡点 UI 直通：原生 question / approval / git_commit / human_gate（不重复） / biz_retry 均原位呈现", () => {
    const baseFeatureWork = (attentions: BotWorkFeatureSnapshot["attentions"]) =>
      boardWork({
        id: "work-feat",
        projectId: "proj-1",
        featureSlug: "feat-auth",
        taskOriginKind: "feature",
        threadInitialized: false,
        boardStatus: "in_progress",
        featureSnapshot: {
          projectId: "proj-1",
          slug: "feat-auth",
          stageName: "开发",
          updatedAt: 1000,
          attentions
        }
      })

    // 1. 原生 request_user_input（即使 boardStatus === "in_progress" 只要 attentions 有 question 也原位渲染）
    mocks.pendingQuestion = {
      kind: "question",
      taskId: "feature-thread:ft-2",
      workId: "work-feat",
      workTitle: "登录改造",
      askedBy: "项目会话",
      request: {
        requestId: "rq-native-1",
        threadId: "ft-2",
        createdAt: "2026-12-09 10:00:00",
        questions: [
          {
            id: "auth-mode",
            header: "鉴权方式",
            question: "选择哪一种令牌刷新策略？",
            options: [{ label: "静默续期", description: "后台自动刷新" }]
          }
        ]
      }
    }
    const questionHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: baseFeatureWork([{ kind: "question", label: "待回答", threadId: "ft-2" }]),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(questionHtml).toContain("选择哪一种令牌刷新策略？")
    expect(questionHtml).toContain("静默续期")
    mocks.pendingQuestion = undefined

    // 2. 原生 approval（git_commit）原位渲染「查看提交并确认」
    mocks.pendingApproval = {
      requestId: "git-native-1",
      workId: "work-feat",
      threadId: "ft-2",
      kind: "git_commit",
      toolName: "execute",
      summary: "feat: native feature commit",
      source: "feature_session",
      gitCommit: {
        workspacePath: "/workspace",
        independentWork: true,
        suggestedMessage: "feat: native feature commit"
      }
    }
    const gitApprovalHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: baseFeatureWork([{ kind: "approval", label: "待审批", threadId: "ft-2" }]),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(gitApprovalHtml).toContain("待你确认 Git 提交")
    expect(gitApprovalHtml).toContain("查看提交并确认")
    expect(gitApprovalHtml).toContain('data-board-primary-action="git-commit"')
    mocks.pendingApproval = undefined

    // 3. 原生 human_gate 顶部原位渲染，下方 TaskFeatureSection 不重复渲染第 2 套门禁按钮
    const gateHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: baseFeatureWork([{
        kind: "human_gate",
        label: "发布门禁",
        detail: "请核对回归结果",
        notificationId: "gate-99",
        threadId: "ft-2"
      }]),
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(gateHtml.match(/通过门禁/g)).toHaveLength(1)
    expect(gateHtml).toContain('data-board-primary-action="human-gate"')

    // 4. 原生 biz_retry 在顶部挂载 BizRetryDecisionCard，收件箱同步显示「待重试」胶囊
    const bizRetryWork = baseFeatureWork([{
      kind: "biz_retry",
      label: "待选择重试方式",
      detail: "连续两轮无有效代码进展，请选择下一步处理方式",
      notificationId: "retry-7",
      threadId: "ft-2"
    }])
    mocks.inboxItems = [bizRetryWork]
    mocks.detailWork = bizRetryWork
    const inboxHtml = renderToStaticMarkup(createElement(TaskAttentionInbox, {
      client,
      onOpenWorkThread: vi.fn()
    }))
    expect(inboxHtml).toContain("待重试")
    expect(inboxHtml).toContain("托管运行需要人工确认")
    expect(inboxHtml).toContain("连续两轮无有效代码进展，请选择下一步处理方式")
    expect(inboxHtml).toContain("在当前会话继续")
    expect(inboxHtml).toContain("开启新会话")
    expect(inboxHtml).toContain("终止运行")
    expect(inboxHtml).toContain('data-board-primary-action="biz-retry"')
  })

  it("同名会话显示时间和上次托管，状态和重试操作不重复", () => {
    mocks.featureDetail = {
      projectId: "proj-1",
      slug: "feat-auth",
      updatedAt: 100,
      stageName: "开发",
      stageStatus: "进行中",
      featureStatus: "in_progress",
      attentions: [{ kind: "failed", label: "托管失败" }],
      managedRun: { runId: "run", status: "failed", currentThreadId: "ft-1" },
      sessions: ["ft-1", "ft-2"].map((threadId, index) => ({
        threadId, title: "autodev-specs·行为规格", phase: "idle", updatedAt: 1000 + index * 60000
      }))
    }
    const discussionHtml = renderToStaticMarkup(createElement(TaskDetailContent, {
      client,
      work: boardWork({
        projectId: "proj-1",
        featureSlug: "feat-auth",
        taskOriginKind: "feature",
        threadInitialized: false,
        boardStatus: "in_progress"
      }),
      initialTab: "discussion",
      onChanged: vi.fn(),
      onOpenWorkThread: vi.fn()
    }))
    expect(discussionHtml).not.toContain("无法读取任务进展")
    expect(discussionHtml).not.toMatch(/进展与讨论|继续托管|重新托管|原生会话动态/)
    expect(discussionHtml.match(/进行中/g)).toHaveLength(1)
    expect(discussionHtml.match(/重试托管/g)).toHaveLength(1)
    expect(discussionHtml.match(/>行为规格</g)).toHaveLength(2)
    expect(discussionHtml).toContain("上次托管")
    expect(discussionHtml).toContain("01-01 08:01")
    expect(discussionHtml).toContain("请先选择项目会话")
  })
})
