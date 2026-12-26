import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BOT_WORK_BOARD_STATUSES, type BotWorkBoardStatus } from "../../shared/bots/work"
import { BotStore } from "./store"
import { TaskBoardService } from "./task-board-service"
import { LocalBotHost } from "./host"

const close: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of close.splice(0)) await cleanup()
})

function setup() {
  const sqlite = new DatabaseSync(":memory:")
  const db = new NativeSqliteAdapter(sqlite)
  const store = new BotStore(db, () => 1924992000000)
  const bot = store.create({ name: "Board Bot", instructions: "", color: "#123456", modelRef: null })
  const projects = [
    { projectId: "one", name: "项目一", archived: false, projectCode: undefined as string | undefined },
    { projectId: "archived", name: "已归档", archived: true }
  ]
  const executionProbe = vi.fn()
  const reportProjectBindingChange = vi.fn<(projectId: string) => Promise<void>>().mockResolvedValue(undefined)
  const waitingHooks = new Map<string, (waiting: boolean) => void>()
  const pendingThreads = new Set<string>()
  const approvalRequests = new Map<string, string>()
  const host = new LocalBotHost(store, {
    boardProjects: async () => projects,
    reportProjectBindingChange,
    workRuntimeStatus: executionProbe,
    hasPendingWork: async threadIds => threadIds.some(id => pendingThreads.has(id)),
    pendingApproval: (task, ids) => {
      const requestId = approvalRequests.get(task.id)
      return requestId && ids.has(requestId) ? requestId : undefined
    },
    onAvailable: () => () => {},
    acquire: (_bot, task) => ({
      approvalRequestIds: new Set([`approval-${task.id}`]),
      execute: (signal, waiting) => new Promise(resolve => {
        waitingHooks.set(task.id, waiting)
        signal.addEventListener("abort", () => resolve({ state: "completed" }), { once: true })
      }),
      release: vi.fn()
    })
  }, Number.POSITIVE_INFINITY)
  close.push(async () => { await host.stop(); db.close() })
  const insert = sqlite.prepare(`INSERT INTO bot_work_items
    (id,bot_id,thread_id,parent_thread_id,title,goal,audience_key,created_at,updated_at,space_id,entity_type,entity_id,board_status,task_key,state)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const populate = (status: BotWorkBoardStatus, count: number, projectId: string | null = "one") => {
    const binding = projectId ? store.getProjectConfig(projectId) ?? store.setProjectConfig(projectId, bot.id) : null
    for (let n = 1; n <= count; n++) {
      const id = `${projectId}-${status}-${n}`
      insert.run(id, bot.id, `thread-${id}`, bot.threadId, `标题 ${status} ${n}`, "说明",
        binding ? `space:${binding.spaceId}` : "desktop", 1000, 1000, binding?.spaceId ?? null,
        binding ? "harness_project" : null, projectId, status, id,
        status === "done" || status === "cancelled" ? "completed" : "active")
    }
  }
  return { db, store, host, bot, populate, projects, executionProbe, waitingHooks, pendingThreads, approvalRequests, reportProjectBindingChange }
}

it("仅成功改变项目绑定后触发即时快照", async () => {
  const { store, host, bot, reportProjectBindingChange } = setup()
  const peer = store.create({ name: "Peer", instructions: "", color: "#112233", modelRef: null })
  await host.setProjectConfig("one", bot.id)
  await host.setProjectConfig("one", bot.id)
  await host.setProjectConfig("one", peer.id)
  await host.clearProjectConfig("one")
  await host.clearProjectConfig("one")
  await expect(host.setProjectConfig("missing", bot.id)).rejects.toThrow()
  expect(reportProjectBindingChange.mock.calls).toEqual([["one"], ["one"], ["one"]])
})

it("每个活跃列独立限流与分页，终态列各返回 30 条，游标保留筛选范围", async () => {
  const f = setup()
  // Start with the required 200 active and 200 done cards, then grow all four
  // active columns beyond their cap so each independent cursor is exercised.
  for (const status of BOT_WORK_BOARD_STATUSES.slice(0, 4)) f.populate(status, 50)
  f.populate("done", 200)
  f.populate("cancelled", 40)
  f.populate("blocked", 1, "archived")
  f.populate("blocked", 1, "deleted")
  const first = await f.host.board.query({ scope: "project", projectId: "one" })
  expect(first.todo.items).toHaveLength(50)
  expect(first.in_review.items).toHaveLength(50)
  expect(first.blocked.items).toHaveLength(50)
  expect(first.done.items).toHaveLength(30)
  expect(first.cancelled.items).toHaveLength(30)
  const second = await f.host.board.query({ scope: "project", projectId: "one",
    doneCursor: first.done.nextCursor!, cancelledCursor: first.cancelled.nextCursor! })
  expect(second.done.items).toHaveLength(30)
  expect(second.cancelled.items).toHaveLength(10)
  expect(second.cancelled.nextCursor).toBeNull()
  expect(second.done.items.some(row => first.done.items.some(old => old.id === row.id))).toBe(false)
  for (const status of BOT_WORK_BOARD_STATUSES.slice(0, 4))
    f.populate(status, 11, null)
  const all = await f.host.board.query({ scope: "all" })
  const activeCursor = {
    todo: all.todo.nextCursor!, in_progress: all.in_progress.nextCursor!,
    in_review: all.in_review.nextCursor!, blocked: all.blocked.nextCursor!
  }
  expect(Object.values(activeCursor).every(Boolean)).toBe(true)
  const next = await f.host.board.query({ scope: "all", activeCursor })
  for (const status of ["todo", "in_progress", "in_review", "blocked"] as const) {
    expect(all[status].items).toHaveLength(50)
    expect(next[status].items).toHaveLength(11)
    expect(next[status].nextCursor).toBeNull()
    expect(next[status].items.some(row => all[status].items.some(old => old.id === row.id))).toBe(false)
  }
  await expect(f.host.board.query({ scope: "all", activeCursor: { todo: all.blocked.nextCursor! } })).rejects.toThrow("游标")
  await expect(f.host.board.query({ scope: "all", search: "标题", activeCursor })).rejects.toThrow("游标")
  const search = await f.host.board.query({ scope: "all", search: "PROJ-140" })
  expect(search.in_review.items.map(item => item.id)).toEqual(["one-in_review-40"])
  const detail = await f.host.board.get(search.in_review.items[0].id)
  expect(detail.goal).toBe("说明")
  expect(search.in_review.items[0]).not.toHaveProperty("goal")
  const history = await f.host.board.query({ scope: "archived_history" })
  expect(history.blocked.items.map(row => row.projectId)).toEqual(["deleted", "archived"])
  const sidebar = await f.host.board.sidebar()
  expect(sidebar).toMatchObject({ allActiveCount: 244, attentionCount: 122, runningCount: 0, unassignedCount: 44 })
  expect(sidebar.projects[0]).toMatchObject({ projectId: "one", activeCount: 200 })
  expect(sidebar.projects[0].preview).toHaveLength(5)
  const attention = await f.host.board.query({ scope: "attention" })
  for (const status of ["in_review", "blocked"] as const) {
    expect(new Set(attention[status].items.map(work => work.projectId))).toEqual(new Set([null, "one"]))
    expect(attention[status].items.map(work => work.id)).toContain(`null-${status}-1`)
  }
  expect(f.executionProbe).not.toHaveBeenCalled()
})

it("表中存在同名 project_id 列时，仍按任务实际归属统计项目和非项目任务", async () => {
  const f = setup()
  f.db.run("ALTER TABLE bot_work_items ADD COLUMN project_id TEXT")
  f.projects.push({ projectId: "two", name: "项目二", archived: false })
  f.populate("todo", 2)
  f.populate("in_progress", 2, "two")
  f.populate("blocked", 1, "archived")
  f.populate("in_review", 3, null)
  expect(await f.host.board.sidebar()).toMatchObject({
    allActiveCount: 7, attentionCount: 3, unassignedCount: 3,
    projects: [{ projectId: "one", activeCount: 2 }, { projectId: "two", activeCount: 2 }]
  })
})

it("从看板列表、计数、预览和历史项目中隐藏删除中及已删除的任务", async () => {
  const f = setup()
  f.populate("in_review", 2)
  f.populate("in_progress", 2, null)
  f.populate("done", 2, null)
  f.populate("blocked", 1, "archived")
  f.populate("blocked", 1, "deleted")
  const run = f.host.send({
    botId: f.bot.id, workId: "null-in_progress-1", requestId: "visible-run", message: "继续"
  })
  const deletingRun = f.host.send({
    botId: f.bot.id, workId: "null-in_progress-2", requestId: "deleting-run", message: "继续"
  })
  await vi.waitFor(() => expect(f.waitingHooks.has(run.id) && f.waitingHooks.has(deletingRun.id)).toBe(true))
  expect(await f.host.board.sidebar()).toMatchObject({ allActiveCount: 4, attentionCount: 2, runningCount: 2 })

  const beginDeletion = (workId: string) => {
    const work = f.store.getBoardWork(workId)
    return f.store.beginWorkDeletion({
      botId: work.botId, workId, threadId: work.threadId, version: work.version,
      incarnation: null, audienceKey: work.audienceKey
    })
  }
  beginDeletion("one-in_review-2")
  beginDeletion("null-in_progress-2")
  beginDeletion("deleted-blocked-1")
  const stopping = beginDeletion("null-done-2")
  const ready = f.store.advanceWorkDeletion(stopping, "ready")
  f.store.advanceWorkDeletion(ready, "deleted")
  expect(f.store.getWork(f.bot.id, "one-in_review-2").deletionPending).toBe(true)
  expect(f.store.getWork(f.bot.id, "null-done-2").deletionCommitted).toBe(true)

  const all = await f.host.board.query({ scope: "all" })
  expect(all.in_review.items.map(work => work.id)).toEqual(["one-in_review-1"])
  expect(all.in_progress.items.map(work => work.id)).toEqual(["null-in_progress-1"])
  expect(all.done.items.map(work => work.id)).toEqual(["null-done-1"])
  const running = await f.host.board.query({ scope: "running" })
  expect(running.in_progress.items.map(work => work.id)).toEqual(["null-in_progress-1"])
  const history = await f.host.board.query({ scope: "archived_history" })
  expect(history.blocked.items.map(work => work.id)).toEqual(["archived-blocked-1"])
  const sidebar = await f.host.board.sidebar()
  expect(sidebar).toMatchObject({
    allActiveCount: 2, unassignedCount: 1, attentionCount: 1, runningCount: 1,
    projects: [{ projectId: "one", activeCount: 1, preview: [{ id: "one-in_review-1" }] }],
    historyProjects: [{ projectId: "archived" }]
  })
})

it("从 SQLite 投影 followupEpoch 到看板详情和列表", async () => {
  const f = setup()
  f.populate("todo", 1)
  const id = "one-todo-1"
  expect((await f.host.board.get(id)).followupEpoch).toBe(1)
  f.db.run("UPDATE bot_work_items SET followup_epoch=? WHERE id=?", [7, id])
  expect((await f.host.board.get(id)).followupEpoch).toBe(7)
  const page = await f.host.board.query({ scope: "all" })
  expect(page.todo.items).toMatchObject([{ id, followupEpoch: 7 }])
})

it("任务编号随项目编号变更，并统一用于列表、详情、预览、搜索和操作回执", async () => {
  const f = setup()
  f.populate("todo", 1)
  f.populate("todo", 1, null)
  const id = "one-todo-1"
  const work = f.store.getBoardWork(id)
  const edit = { workId: id, expectedVersion: work.version, operationId: "rename", meta: { title: "已更名" } }
  expect(await f.host.updateBoardWorkMeta(edit)).toMatchObject({ taskKey: "PROJ-1" })
  f.projects[0].projectCode = "现-a.b0123456"
  expect(await f.host.board.get(id)).toMatchObject({ taskKey: "AB012345-1", pendingApprovalRequestId: null })
  expect(await f.host.updateBoardWorkMeta(edit)).toMatchObject({ taskKey: "AB012345-1" })
  expect((await f.host.board.sidebar()).projects[0].preview).toMatchObject([{ taskKey: "AB012345-1" }])
  expect((await f.host.board.query({ scope: "all", search: "ab012345-1" })).todo.items).toMatchObject([{ id }])
  expect((await f.host.board.query({ scope: "all", search: "PROJ-1" })).todo.items).toEqual([])
  expect((await f.host.board.query({ scope: "unassigned" })).todo.items).toMatchObject([{ taskKey: "TASK-2" }])
})

it("看板分页保留聊天交办、手动创建和特性卡三类任务", async () => {
  const f = setup()
  f.populate("in_progress", 53)
  f.db.run("UPDATE bot_work_items SET completion_policy='review_required' WHERE id=?", ["one-in_progress-1"])
  f.db.run("UPDATE bot_work_items SET feature_slug='fixture-feature' WHERE id=?", ["one-in_progress-2"])
  f.db.run("UPDATE bot_work_items SET task_origin_kind='manual' WHERE id=?", ["one-in_progress-3"])
  const all = await f.host.board.query({ scope: "all" })
  expect(all.in_progress.items.every(item => item.taskOriginKind === "chat")).toBe(true)
  expect(all.in_progress.items).toHaveLength(50)
  const next = await f.host.board.query({ scope: "all", activeCursor: { in_progress: all.in_progress.nextCursor! } })
  expect(next.in_progress.items).toMatchObject([
    { id: "one-in_progress-3", taskOriginKind: "manual" },
    { id: "one-in_progress-2", taskOriginKind: "feature" },
    { id: "one-in_progress-1", taskOriginKind: "manual" }
  ])
  await expect(f.host.board.query({ scope: "all", search: "other",
    activeCursor: { in_progress: all.in_progress.nextCursor! } })).rejects.toThrow("游标")
})

it("待我介入在进行中收录未归档项目和无项目的审批，并排除归档、已删除项目和待删除卡片", async () => {
  const f = setup()
  const projectIds = ["one", null, "archived", "deleted"] as const
  for (const projectId of projectIds) f.populate("in_progress", 1, projectId)
  const tasks = projectIds.map(projectId => f.host.send({
    botId: f.bot.id, workId: `${projectId}-in_progress-1`, requestId: `approve-${projectId}`, message: "核对"
  }))
  await vi.waitFor(() => expect(tasks.every(task => f.waitingHooks.has(task.id))).toBe(true))
  for (const task of tasks) f.approvalRequests.set(task.id, `approval-${task.id}`)
  expect(await f.host.board.sidebar()).toMatchObject({ attentionCount: 2, runningCount: 0 })
  const attention = await f.host.board.query({ scope: "attention" })
  expect(attention.in_progress.items).toMatchObject(
    tasks.slice(0, 2).reverse().map(task => ({ id: task.workId, pendingApprovalRequestId: `approval-${task.id}` }))
  )
  const deleting = await f.host.board.get(tasks[0].workId!)
  f.store.beginWorkDeletion({ botId: deleting.botId, workId: deleting.id, threadId: deleting.threadId,
    version: deleting.version, incarnation: null, audienceKey: deleting.audienceKey })
  expect((await f.host.board.sidebar()).attentionCount).toBe(1)
  expect((await f.host.board.query({ scope: "attention" })).in_progress.items.map(work => work.id))
    .toEqual([tasks[1].workId])
})

it("批量完成只处理空闲的进行中任务，并按操作标识重放原结果", async () => {
  const f = setup()
  f.populate("in_progress", 4, null)
  f.populate("todo", 1, null)
  const [idle, running, pending, deleting] = [1, 2, 3, 4].map(n => `null-in_progress-${n}`)
  const run = f.host.send({ botId: f.bot.id, workId: running, requestId: "busy", message: "继续" })
  await vi.waitFor(() => expect(f.waitingHooks.has(run.id)).toBe(true))
  f.pendingThreads.add(`thread-${pending}`)
  const target = f.store.getBoardWork(deleting)
  f.store.beginWorkDeletion({ botId: target.botId, workId: target.id, threadId: target.threadId,
    version: target.version, incarnation: null, audienceKey: target.audienceKey })
  const input = { operationId: "complete-many", workIds: [pending, idle, running, "missing", "null-todo-1", deleting] }
  const result = { completedIds: [idle], skippedIds: [pending, running, "missing", "null-todo-1", deleting] }
  expect(await f.host.batchComplete(input)).toEqual(result)
  expect(await f.host.board.get(idle)).toMatchObject({
    boardStatus: "done", state: "completed", boardEpoch: 2, closedAt: 1924992000000
  })
  f.pendingThreads.clear()
  expect(await f.host.batchComplete(input)).toEqual(result)
  expect((await f.host.board.get(pending)).boardStatus).toBe("in_progress")
  await expect(f.host.batchComplete({ ...input, workIds: [idle] })).rejects.toThrow("不同内容")
  for (const invalid of [{ ...input, operationId: "" }, { ...input, workIds: [] },
    { ...input, workIds: Array.from({ length: 101 }, (_, n) => String(n)) }])
    await expect(f.host.batchComplete(invalid)).rejects.toThrow("参数无效")
})

it("运行中计数和筛选聚合 Host 活动执行，忽略等待与非活跃历史", async () => {
  const f = setup()
  f.populate("in_progress", 200, null)
  f.populate("done", 200, null)
  const run = f.host.send({ botId: f.bot.id, workId: "null-in_progress-2", requestId: "work-run", message: "继续" })
  const wait = f.host.send({ botId: f.bot.id, workId: "null-in_progress-3", requestId: "work-wait", message: "继续" })
  await vi.waitFor(() => expect(f.waitingHooks.has(wait.id) && f.waitingHooks.has(run.id)).toBe(true))
  f.waitingHooks.get(wait.id)!(true)
  expect(await f.host.board.sidebar()).toMatchObject({ runningCount: 1, allActiveCount: 200 })
  const running = await f.host.board.query({ scope: "running" })
  expect(running.in_progress.items.map(work => work.id)).toEqual(["null-in_progress-2"])
  expect(running.done.items).toEqual([])
  expect(f.executionProbe).not.toHaveBeenCalled()
})

it("折叠项目只取计数，同时展开多个项目也只批量取一次预览", async () => {
  const f = setup()
  for (let i = 0; i < 50; i++) {
    const projectId = `p-${i}`
    f.projects.push({ projectId, name: projectId, archived: false })
    f.populate("todo", 6, projectId)
  }
  f.populate("blocked", 1, "archived")
  await f.host.stop()
  const board = new TaskBoardService(f.store, async () => f.projects, () => [])
  const read = vi.spyOn(f.db, "prepare")
  const closed = await board.sidebar([])
  const boardQueries = () => read.mock.calls.filter(([sql]) => /bot_work_items w|WITH page AS MATERIALIZED/.test(sql)).length
  const foldedQueries = boardQueries()
  expect(closed.allActiveCount).toBe(300)
  expect(closed.projects.every(project => !project.preview.length)).toBe(true)
  read.mockClear()
  const open = await board.sidebar(f.projects.map(project => project.projectId))
  expect(boardQueries()).toBe(foldedQueries + 1)
  expect(open.projects.find(project => project.projectId === "p-1")?.preview).toHaveLength(5)
  expect(board.projectActiveCount("p-3")).toBe(6)
  expect(board.projectActiveCount("archived")).toBe(1)
  expect(await board.hasAttention()).toBe(false)
  f.populate("in_review", 1, "p-3")
  expect(await board.hasAttention()).toBe(true)
  expect(board.bots()[0]).not.toHaveProperty("instructions")
})
