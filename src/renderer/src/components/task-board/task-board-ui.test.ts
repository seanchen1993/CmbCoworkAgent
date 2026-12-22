import { createElement, forwardRef, type PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { UserInputResponse } from "@/types"
import type { BotClient, BotSchedule } from "../../../../shared/bots/contracts"
import type { BotBoardClient, BotWorkQuestion } from "../../../../shared/bots/work"
import { boardWork } from "./board-test-fixture"
import { ProjectTaskBoard } from "./ProjectTaskBoard"
import { TaskCard } from "./TaskCard"
import { TaskCreateDialog } from "./TaskCreateDialog"
import { ProjectBotBindingSection } from "./ProjectBotBindingSection"
import { TaskDetailDrawer } from "./TaskDetailDrawer"
import { readBoardWork, answerBoardQuestion, boardCreationState, completeAgedBoardWorks, openBoardExecution, readBoardQuestion, sendBoardProgress, splitBoardColumn, taskDraftFields } from "./board-actions"
import { makeBoardQuery, nextBoardQuery } from "./use-task-board"

vi.mock("@radix-ui/react-dialog", async importOriginal => ({
  ...await importOriginal<typeof import("@radix-ui/react-dialog")>(),
  Portal: ({ children }: PropsWithChildren) => children,
  Content: ({ children }: PropsWithChildren) => createElement("div", null, children)
}))

const mocks = vi.hoisted(() => ({
  pagination: { page: undefined, detail: {}, loadingMore: null },
  config: { value: null, refresh: vi.fn() },
  pendingQuestion: undefined as BotWorkQuestion | null | undefined,
  wakeups: undefined as BotSchedule[] | undefined,
  selectPortal: vi.fn(),
  selectContentClass: vi.fn()
}))
vi.mock("@radix-ui/react-select", async importOriginal => {
  const actual = await importOriginal<typeof import("@radix-ui/react-select")>()
  return {
    ...actual,
    Portal: ({ children, container }: PropsWithChildren<{ container?: HTMLElement | DocumentFragment | null }>) => {
      mocks.selectPortal(container)
      return children
    },
    Content: forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof actual.Content>>((props, ref) => {
      mocks.selectContentClass(props.className)
      return createElement(actual.Content, { ...props, ref })
    })
  }
})
vi.mock("./use-task-board", async importOriginal => {
  const actual = await importOriginal<typeof import("./use-task-board")>()
  return {
    ...actual,
    useBoardRead: (...args: Parameters<typeof actual.useBoardRead>) => args[2] === "无法读取待回答的问题。"
      ? { value: mocks.pendingQuestion, refresh: vi.fn() }
      : args[2] === "无法读取任务定时计划。" ? { value: mocks.wakeups, refresh: vi.fn() } : actual.useBoardRead(...args),
    useProjectBotConfig: () => mocks.config,
    useTaskBoard: () => mocks.pagination
  }
})

const client = { hostId: "local", board: {} } as BotClient
const pendingQuestion: BotWorkQuestion = {
  kind: "question", taskId: "run-1", workId: "work-1", workTitle: "核对项目进度", askedBy: "负责 Bot",
  request: {
    requestId: "rq-1", threadId: "thread-1", createdAt: "2031-01-01 08:00:00",
    questions: [{ id: "scope", header: "范围", question: "要检查哪个分组？",
      options: [{ label: "全部分组", description: "逐个核对" }] }]
  }
}
const multiQuestion: BotWorkQuestion = {
  ...pendingQuestion,
  request: { ...pendingQuestion.request, questions: [...pendingQuestion.request.questions,
    { id: "order", header: "顺序", question: "先检查哪一项？", options: [] }] }
}

describe("任务看板交互", () => {
  it("历史链接和缓存选中项必须匹配当前项目与负责 Bot", async () => {
    const row = { id: "work", projectId: "A", botId: "owner" } as import("../../../../shared/bots/work").BotBoardWorkItem
    const board = { get: async () => row }
    await expect(readBoardWork(board, "work", "A", "owner")).resolves.toBe(row)
    await expect(readBoardWork(board, "work")).resolves.toBe(row)
    await expect(readBoardWork(board, "work", "B")).rejects.toThrow("当前项目")
    await expect(readBoardWork(board, "work", "A", "other")).rejects.toThrow("当前项目")
    await expect(readBoardWork(board, "other", "A", "owner")).rejects.toThrow("当前项目")
  })

  it("T05 在抽屉定时与同步页签显示人类计划、Bot 预约和立即执行一次，并在详情顶部显示下次提醒时间", () => {
    const plan: BotSchedule = {
      id: "human-plan", botId: "bot-a", workId: "work-1", frequency: "weekdays", runAtTime: "09:00",
      name: "任务定时计划", message: "跟进财务", enabled: true, version: 1,
      timezone: "Asia/Shanghai", nextRunAt: "2026-12-03T01:00:00.000Z",
      taskWakeup: { createdBy: "user", mode: "remind_only", kind: "periodic", reason: "跟进财务" }
    }
    mocks.wakeups = [plan, {
      ...plan, id: "bot-plan", frequency: "interval", intervalMinutes: 5, runAtTime: undefined,
      nextRunAt: "2026-12-03T02:00:00.000Z",
      taskWakeup: { createdBy: "bot", mode: "check_in", kind: "bot_followup", reason: "等待审批结果" }
    }]
    try {
      const work = boardWork({ lastCheck: { status: "unchanged", checkedAt: 1000, summary: "此前没有变化" },
        nextWakeupAt: Date.parse(plan.nextRunAt!), nextWakeupMode: "remind_only" })
      const overviewMarkup = renderToStaticMarkup(createElement(TaskDetailDrawer, {
        client, work, onClose: vi.fn(), onChanged: vi.fn(), onOpenWorkThread: vi.fn()
      }))
      expect(overviewMarkup).toContain("任务说明")
      expect(overviewMarkup).toContain('aria-label="最新进展"')
      expect(overviewMarkup).toContain("此前没有变化")
      expect(overviewMarkup).toContain("下次提醒 2026-12-03 09:00")
      expect(overviewMarkup).not.toContain("标记完成")
      expect(overviewMarkup.match(/立即执行一次/g)).toHaveLength(1)

      const scheduleMarkup = renderToStaticMarkup(createElement(TaskDetailDrawer, {
        client, work, initialTab: "schedule", onClose: vi.fn(), onChanged: vi.fn(), onOpenWorkThread: vi.fn()
      }))
      expect(scheduleMarkup).toContain('aria-label="定时计划"')
      for (const label of ["仅提醒我", "工作日 09:00", "跟进财务", "2026-12-03 09:00:00", "Bot 预约跟进", "每隔 5 分钟",
        "2026-12-03 10:00:00", "等待审批结果", "立即执行一次", "编辑", "删除", "改期", "取消预约", "添加定时计划"]) {
        expect(scheduleMarkup).toContain(label)
      }
      const card = renderToStaticMarkup(createElement(TaskCard, { work, onOpen: vi.fn() }))
      expect(card).toContain("下次提醒 12-03 09:00")
    } finally {
      mocks.wakeups = undefined
    }
  })

  it.each([
    [null, pendingQuestion, "直接输入回答当前问题，或在上方选择选项…"],
    ["project-a", pendingQuestion, "直接输入回答当前问题，或在上方选择选项…"],
    ["project-a", multiQuestion, "请先在上方回答当前问题；此处发送将作为补充评论排队"]
  ] as const)("任务 %s 在抽屉上方显示提问，下方提示对应的提交方式", (projectId, question, placeholder) => {
    mocks.pendingQuestion = question
    try {
      const markup = renderToStaticMarkup(createElement(TaskDetailDrawer, {
        client, work: boardWork({ projectId, spaceId: projectId ? "space-a" : null, entityType: projectId ? "harness_project" : null, entityId: projectId, audienceKey: projectId ? "space:space-a" : "desktop",
          boardStatus: "blocked", blockedInfo: { kind: "user_input", requestId: "rq-1", reason: "等待确认检查范围", sinceAt: 1000 } }),
        onClose: vi.fn(), onChanged: vi.fn(), onOpenWorkThread: vi.fn()
      }))
      expect(markup).toContain("要检查哪个分组？")
      expect(markup).toContain("全部分组")
      expect(markup).not.toContain("需要你处理 · 待回答问题")
      expect(markup).not.toContain("等待确认检查范围")
      expect(markup).toContain(`placeholder="${placeholder}"`)
    } finally {
      mocks.pendingQuestion = undefined
    }
  })

  it("按任务 ID 读取提问，仅在看板读取接口缺失时回退到 Bot 提问列表", async () => {
    const pendingQuestionRead = vi.fn().mockResolvedValueOnce(pendingQuestion).mockResolvedValueOnce(null)
    const pendingQuestions = vi.fn(async () => [{ ...pendingQuestion, workId: "another-work" }, pendingQuestion])
    const work = boardWork()
    const current = { board: { pendingQuestion: pendingQuestionRead }, works: { pendingQuestions } } as unknown as BotClient
    expect(await readBoardQuestion(current, work.id, work.botId)).toBe(pendingQuestion)
    expect(await readBoardQuestion(current, work.id, work.botId)).toBeNull()
    expect(pendingQuestionRead).toHaveBeenCalledWith(work.id)
    expect(pendingQuestions).not.toHaveBeenCalled()
    expect(await readBoardQuestion({ works: current.works }, work.id, work.botId, "rq-1")).toBe(pendingQuestion)
    expect(await readBoardQuestion({ works: current.works }, work.id, work.botId, "replaced")).toBeNull()
    expect(pendingQuestions).toHaveBeenCalledWith(work.botId)
  })

  it("单题从评论框直答，多题将补充评论入队", async () => {
    const answerQuestion = vi.fn(async () => {})
    const comment = vi.fn<BotBoardClient["comment"]>(async () => boardWork({
      boardStatus: "blocked", blockedInfo: { kind: "user_input", requestId: "rq-1", reason: "等待回答", sinceAt: 1000 }
    }))
    const work = boardWork({ projectId: "project-a", spaceId: "space-a", entityType: "harness_project", entityId: "project-a", audienceKey: "space:space-a" })
    const current = { board: { answerQuestion, comment } } as unknown as BotClient
    const operation = { workId: work.id, expectedVersion: work.version, operationId: "comment-1" }
    const answer = (response: UserInputResponse) =>
      answerBoardQuestion(current, work, pendingQuestion.taskId, response)
    const message = "请核对全部分组"
    const postComment = () => comment({ ...operation, message })
    expect(await sendBoardProgress(pendingQuestion, message, answer, postComment)).toBe("回答已提交。")
    expect(answerQuestion).toHaveBeenCalledExactlyOnceWith(work.id, "run-1", {
      requestId: "rq-1", answers: { scope: { type: "other", questionId: "scope", text: message } }
    })
    expect(comment).not.toHaveBeenCalled()
    expect(await sendBoardProgress(multiQuestion, message, answer, postComment)).toContain("评论已排队")
    expect(comment).toHaveBeenCalledExactlyOnceWith({ ...operation, message })
    expect(answerQuestion).toHaveBeenCalledOnce()
  })

  it("项目弹窗卡片使用弹窗自己的下拉 Portal 和更高的层级", () => {
    const portalContainer = {} as HTMLElement
    mocks.selectPortal.mockClear()
    mocks.selectContentClass.mockClear()
    const markup = renderToStaticMarkup(createElement(ProjectBotBindingSection, {
      client, imOptions: { dm: false, group: false }, onImOptionsChange: vi.fn(), mode: "create", defaultBotId: "", onChange: vi.fn(), variant: "harness-card", portalContainer
    }))
    expect(markup).toContain("项目 Bot 配置")
    expect(markup).toContain("rounded-md border border-border bg-muted/30 p-3")
    expect(markup).toContain("text-xs font-medium text-muted-foreground")
    expect(markup).toContain("h-9")
    expect(mocks.selectPortal).toHaveBeenCalledExactlyOnceWith(portalContainer)
    expect(mocks.selectContentClass).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("z-[70]"))
  })

  it("执行中抽屉渲染完整交付 Markdown，目标只读并保留行内标题编辑和评论", () => {
    const markup = renderToStaticMarkup(createElement(TaskDetailDrawer, {
      client, work: boardWork({ resultConclusion: {
        kind: "ready", summary: "仅列表预览",
        detail: "<think>内部思考</think>首行正文\n\n## 审批结果\n\n- **材料齐全**"
      } }),
      onClose: vi.fn(), onChanged: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(markup).toContain("首行正文")
    expect(markup).toMatch(/<h2[^>]*>审批结果<\/h2>/)
    expect(markup).toContain("<strong>材料齐全</strong>")
    expect(markup).not.toContain("内部思考")
    expect(markup).not.toContain("仅列表预览")
    expect(markup).not.toContain("在执行对话中补充说明")
    expect(markup.match(/完整对话/g)).toHaveLength(1)
    expect(markup).toContain('data-task-field="title"')
    expect(markup).not.toContain('data-task-field="goal"')
    expect(markup).toContain('aria-label="评论或补充指令"')
    const info = markup.match(/任务说明<\/span><p[^>]*>(.*?)<\/p>/)?.[1]
    expect(info).toContain(boardWork().goal)
    expect(info).not.toContain(">编辑</button>")
  })

  it("长交付默认折叠，验收意见使用底部输入栏", () => {
    const markup = renderToStaticMarkup(createElement(TaskDetailDrawer, {
      client, work: boardWork({ boardStatus: "in_review", resultConclusion: {
        kind: "ready", summary: "部分摘要", detail: "报告正文\n".repeat(13) + "折叠之外的结论"
      } }),
      onClose: vi.fn(), onChanged: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(markup).toContain("展开全文")
    expect(markup).not.toContain("折叠之外的结论")
    expect(markup).toContain("确认完成")
    expect(markup).toContain("退回修改")
    expect(markup).toContain("针对当前成果提问…")
  })

  it("定时与同步页保留底部验收操作，执行未结束时禁止确认", () => {
    const markup = renderToStaticMarkup(createElement(TaskDetailDrawer, {
      client, work: boardWork({ boardStatus: "in_review", executionState: "running",
        reviewInfo: { kind: "delivery", summary: "成果摘要", sinceAt: 1 } }),
      initialTab: "schedule", onClose: vi.fn(), onChanged: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(markup).not.toMatch(/待确认成果|审核成果|成果摘要/)
    expect(markup).toMatch(/<form[^>]*>[^]*提问[^]*退回修改[^]*data-board-primary-action="accept-review"[^>]*disabled=""/)
    expect(markup).toContain("针对当前成果提问…")
  })

  it("拖拽时在详情确认停用定时计划、填写阻塞原因或输入返工意见", () => {
    const render = (initialPrompt: "finish" | "block" | "revise") => renderToStaticMarkup(createElement(TaskDetailDrawer, {
      client, work: boardWork({ boardStatus: initialPrompt === "revise" ? "in_review" : "in_progress",
        nextWakeupAt: 2000, nextWakeupMode: "check_in" }), initialPrompt,
      onClose: vi.fn(), onChanged: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(render("finish")).toContain("完成并停用")
    expect(render("block")).toContain('aria-label="阻塞原因"')
    const revision = render("revise")
    expect(revision).toMatch(/aria-pressed="false"[^>]*>提问<[^]*aria-pressed="true"[^]*退回修改/)
    expect(revision).toContain("输入修改要求，退回 Bot 返工…")
    expect(revision).toContain('aria-label="退回修改"')
    expect(revision).toContain("border-primary/50 ring-1 ring-primary/20")
  })

  it("七天以上的待审批或运行中聊天任务留在进行中列", () => {
    const now = 8 * 86_400_000
    const approval = boardWork({ id: "approval", updatedAt: 0, pendingApprovalRequestId: "approval-1" })
    const running = boardWork({ id: "running", updatedAt: 0, executionState: "running" })
    const idle = boardWork({ id: "idle", updatedAt: 0 })
    expect(splitBoardColumn([approval, running, idle], false, now))
      .toEqual({ visible: [approval, running], aged: [idle] })
  })

  it("未绑定负责 Bot 时显示引导并禁用新建任务", () => {
    const view = renderToStaticMarkup(createElement(ProjectTaskBoard, {
      client,
      scope: "project", projectId: "A", onRequestBindBot: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(view).toContain("先选一个负责 Bot，即可创建项目任务")
    expect(view).toContain("绑定负责 Bot")
    expect(view).toMatch(/<button[^>]*disabled=""[^>]*>.*新建任务/)
    expect(boardCreationState("A", undefined)).toBe("loading")
    expect(boardCreationState(undefined, null)).toBe("ready")
  })

  it("新建任务沿用 Bot 自动标题，保留完整要求与项目归属", () => {
    expect(taskDraftFields(" ", "  ## 核对订单。附上明细\n按日期排序  ", "bot")).toEqual({
      input: { title: "核对订单", goal: "## 核对订单。附上明细\n按日期排序", botId: "bot" }
    })
    expect(taskDraftFields("", "核对 https://example.test/report", "ignored", "A")).toEqual({
      input: { title: "核对 网页", goal: "核对 https://example.test/report", projectId: "A" }
    })
    expect(taskDraftFields("标题", " ", "bot")).toEqual({ error: "请填写任务要求。" })
    expect(taskDraftFields("标题", "目标", "")).toEqual({ error: "请选择负责 Bot。" })
    expect(taskDraftFields(" 标题 ", "目标 ", "", "A")).toEqual({ input: { title: "标题", goal: "目标", projectId: "A" } })
    expect(taskDraftFields("标题", "目标", "bot")).toEqual({ input: { title: "标题", goal: "目标", botId: "bot" } })
    for (const projectId of ["A", undefined]) {
      const markup = renderToStaticMarkup(createElement(TaskCreateDialog, {
        client, projectId, bots: [], refreshBots: vi.fn(), onClose: vi.fn(), onCreate: vi.fn()
      }))
      expect(markup).toContain("自定义任务标题")
      expect(markup).not.toContain("<input")
      expect(markup).toContain('aria-label="任务要求"')
      expect(markup.includes("新建 Bot")).toBe(!projectId)
      expect(markup).not.toMatch(/技能|截止时间|结单策略/)
    }
  })

  it.each([["chat", "聊天交办"], ["manual", "手动创建"], ["feature", "特性卡"]] as const)("渲染 %s 卡片来源", (taskOriginKind, label) => {
    expect(renderToStaticMarkup(createElement(TaskCard, { work: boardWork({ taskOriginKind }), onOpen: vi.fn() }))).toContain(label)
  })

  it("隐藏聊天交办使用后端查询筛选，分页沿用同一搜索和过滤条件", () => {
    const visible = makeBoardQuery("project", "A", " 进度 ", false)
    expect(visible).toEqual({ scope: "project", projectId: "A", search: "进度" })
    const hidden = makeBoardQuery("project", "A", " 进度 ", true)
    expect(hidden.hideChatOrigin).toBe(true)
    expect(nextBoardQuery(hidden, "done", "next-done")).toEqual({ ...hidden, doneCursor: "next-done" })
    expect(nextBoardQuery(hidden, "in_progress", "next-active")).toEqual({ ...hidden, activeCursor: { in_progress: "next-active" } })
    expect(splitBoardColumn([boardWork()], true).visible).toEqual([])
  })

  it("只收纳进行中的老化聊天卡，并按收纳集合请求批量完成", async () => {
    const now = 8 * 86_400_000
    const aged = boardWork({ id: "old", updatedAt: 0 })
    const fresh = boardWork({ id: "new", updatedAt: now })
    const notChat = boardWork({ id: "manual", taskOriginKind: "manual" })
    const blocked = boardWork({ id: "blocked", boardStatus: "blocked" })
    const groups = splitBoardColumn([aged, fresh, notChat, blocked], false, now)
    expect(groups).toEqual({ aged: [aged], visible: [fresh, notChat, blocked] })
    const batchComplete = vi.fn(async () => ({ completedIds: ["old"], skippedIds: [] }))
    expect(await completeAgedBoardWorks({ batchComplete }, groups.aged)).toEqual({ completed: 1, skipped: 0 })
    expect(batchComplete).toHaveBeenCalledWith({ workIds: ["old"], operationId: expect.any(String) })
  })

  it("审批卡留在进行中并带批准角标", () => {
    const work = boardWork({ pendingApprovalRequestId: "approval", updatedAt: 100 })
    const { visible } = splitBoardColumn([work], false, 100)
    expect(visible[0].boardStatus).toBe("in_progress")
    const markup = renderToStaticMarkup(createElement(TaskCard, { work, onOpen: vi.fn() }))
    expect(markup).toContain("待你批准操作")
    expect(markup).toContain("待你批准本机操作")
  })

  it("执行对话的下钻仅调用注入的入口回调，并拒绝未启动草稿", () => {
    const fromBots = vi.fn()
    const fromHarness = vi.fn()
    const draft = boardWork({ threadInitialized: false, boardStatus: "todo" })
    const markup = renderToStaticMarkup(createElement(TaskDetailDrawer, {
      work: draft, client, onChanged: vi.fn(), onClose: vi.fn(), onOpenWorkThread: fromBots
    }))
    expect(markup).toContain('title="启动后可查看"')
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>[^]*?完整对话<\/button>/)
    openBoardExecution(draft, fromBots)
    openBoardExecution(draft, fromHarness)
    expect(fromBots).not.toHaveBeenCalled()
    expect(fromHarness).not.toHaveBeenCalled()
    const started = boardWork({ threadInitialized: true })
    openBoardExecution(started, fromBots)
    expect(fromBots).toHaveBeenCalledExactlyOnceWith(started)
    expect(fromHarness).not.toHaveBeenCalled()
    openBoardExecution(started, fromHarness)
    expect(fromHarness).toHaveBeenCalledExactlyOnceWith(started)
  })

  it("默认聚焦 4 个活跃列，通过视图设置打开显示已完成/已取消任务后展示已完成和已取消列", () => {
    const defaultMarkup = renderToStaticMarkup(createElement(ProjectTaskBoard, {
      client, scope: "all", onRequestBindBot: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(defaultMarkup).toContain('aria-label="视图设置"')
    expect(defaultMarkup).not.toContain("显示已结单")
    for (const active of ["待办", "进行中", "审核中", "已阻塞"]) {
      expect(defaultMarkup).toContain(`aria-label="${active}"`)
    }
    expect(defaultMarkup).not.toContain('aria-label="已完成"')
    expect(defaultMarkup).not.toContain('aria-label="已取消"')

    const hiddenToolbarSettings = renderToStaticMarkup(createElement(ProjectTaskBoard, {
      client, scope: "all", hideViewSettings: true, onRequestBindBot: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(hiddenToolbarSettings).not.toContain('aria-label="视图设置"')

    const expandedMarkup = renderToStaticMarkup(createElement(ProjectTaskBoard, {
      client, scope: "all",
      preferences: { search: "", hideChatOrigin: false, selectedWorkId: null, showClosedColumns: true },
      onRequestBindBot: vi.fn(), onOpenWorkThread: vi.fn()
    }))
    expect(expandedMarkup).toContain('aria-label="已完成"')
    expect(expandedMarkup).toContain('aria-label="已取消"')
  })

  it("待办卡片提供悬浮快捷开始按钮并带有状态语义左侧色条", () => {
    const todo = boardWork({ boardStatus: "todo", title: "生成周报" })
    const todoCard = renderToStaticMarkup(createElement(TaskCard, {
      work: todo, onOpen: vi.fn(), onQuickStart: vi.fn()
    }))
    expect(todoCard).toContain('aria-label="开始执行 生成周报"')
    expect(todoCard).toContain(">开始</button>")

    const runningCard = renderToStaticMarkup(createElement(TaskCard, {
      work: boardWork({ boardStatus: "in_progress", executionState: "running" }),
      onOpen: vi.fn(), onQuickStart: vi.fn()
    }))
    expect(runningCard).toContain("border-l-status-info")
    expect(runningCard).not.toContain(">开始</button>")

    const blockedCard = renderToStaticMarkup(createElement(TaskCard, {
      work: boardWork({ boardStatus: "blocked", blockedInfo: { kind: "business", reason: "缺权限", sinceAt: 1 } }),
      onOpen: vi.fn()
    }))
    expect(blockedCard).toContain("border-l-status-warning")
  })

  it("卡片右上角提供快捷删除与更多操作按钮，并遵循现有可删规则", () => {
    const todo = boardWork({ boardStatus: "todo", title: "生成周报" })
    const todoCard = renderToStaticMarkup(createElement(TaskCard, {
      work: todo, onOpen: vi.fn(), onCancel: vi.fn(), onDelete: vi.fn()
    }))
    expect(todoCard).toContain('aria-label="更多操作 生成周报"')
    expect(todoCard).toContain('aria-label="删除任务 生成周报"')
    expect(todoCard.indexOf('aria-label="更多操作 生成周报"')).toBeLessThan(
      todoCard.indexOf('aria-label="删除任务 生成周报"')
    )

    const idleInProgressCard = renderToStaticMarkup(createElement(TaskCard, {
      work: boardWork({ boardStatus: "in_progress", title: "待清理任务" }),
      onOpen: vi.fn(), onCancel: vi.fn(), onDelete: vi.fn()
    }))
    expect(idleInProgressCard).toContain('aria-label="删除任务 待清理任务"')

    const runningCard = renderToStaticMarkup(createElement(TaskCard, {
      work: boardWork({ boardStatus: "in_progress", executionState: "running", title: "运行中任务" }),
      onOpen: vi.fn(), onCancel: vi.fn(), onDelete: vi.fn()
    }))
    expect(runningCard).toContain('aria-label="更多操作 运行中任务"')
    expect(runningCard).not.toContain('aria-label="删除任务 运行中任务"')

    const inReviewCard = renderToStaticMarkup(createElement(TaskCard, {
      work: boardWork({ boardStatus: "in_review", title: "审核中任务" }),
      onOpen: vi.fn(), onCancel: vi.fn(), onDelete: vi.fn()
    }))
    expect(inReviewCard).toContain('aria-label="更多操作 审核中任务"')
    expect(inReviewCard).not.toContain('aria-label="删除任务 审核中任务"')

    const doneCard = renderToStaticMarkup(createElement(TaskCard, {
      work: boardWork({ boardStatus: "done", title: "已完成任务" }),
      onOpen: vi.fn(), onCancel: vi.fn(), onDelete: vi.fn()
    }))
    expect(doneCard).toContain('aria-label="删除任务 已完成任务"')
    expect(doneCard).not.toContain('aria-label="更多操作 已完成任务"')

    const noActionCard = renderToStaticMarkup(createElement(TaskCard, {
      work: todo, onOpen: vi.fn()
    }))
    expect(noActionCard).not.toContain('aria-label="更多操作 生成周报"')
    expect(noActionCard).not.toContain('aria-label="删除任务 生成周报"')
  })
})
