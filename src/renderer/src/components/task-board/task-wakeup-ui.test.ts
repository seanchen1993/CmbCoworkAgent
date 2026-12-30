import { Children, isValidElement, type ReactElement, type ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BotClient, BotSchedule } from "../../../../shared/bots/contracts"
import { boardWork } from "./board-test-fixture"
import { TaskWakeupSection } from "./TaskWakeupSection"

const fixture = vi.hoisted(() => ({
  hooks: undefined as unknown[] | undefined,
  index: 0,
  schedules: [] as BotSchedule[],
  refresh: vi.fn()
}))

// Exercise component event handlers without mounting a browser or a DOM.
vi.mock("react", async importOriginal => {
  const react = await importOriginal<typeof import("react")>()
  return {
    ...react,
    useId: () => fixture.hooks ? "wakeup-test" : react.useId(),
    useCallback: <T extends (...args: never[]) => unknown>(callback: T, dependencies: unknown[]) =>
      fixture.hooks ? callback : react.useCallback(callback, dependencies),
    useState: <T>(initial: T | (() => T)) => {
      const values = fixture.hooks
      if (!values) return react.useState(initial)
      const index = fixture.index++
      if (!(index in values)) values[index] = typeof initial === "function" ? (initial as () => T)() : initial
      return [values[index], (next: T) => { values[index] = next }]
    }
  }
})
vi.mock("./use-task-board", () => ({
  useBoardRead: () => ({ value: fixture.schedules, refresh: fixture.refresh })
}))

function render<T>(hooks: unknown[], component: () => T): T {
  fixture.hooks = hooks
  fixture.index = 0
  try { return component() } finally { fixture.hooks = undefined }
}

type Element = ReactElement<Record<string, unknown>>
function find(root: ReactNode, predicate: (element: Element) => boolean): Element | undefined {
  for (const node of Children.toArray(root)) {
    if (!isValidElement<Record<string, unknown>>(node)) continue
    if (predicate(node)) return node
    const child = find(node.props.children as ReactNode, predicate)
    if (child) return child
  }
  return undefined
}
function action(root: ReactNode, text: string): Element | undefined {
  return find(root, node => node.props.children === text && typeof node.props.onClick === "function")
}
async function click(root: ReactNode, text: string) {
  const button = action(root, text)
  expect(button).toBeDefined()
  const onClick = button!.props.onClick as () => void
  onClick()
  await Promise.resolve()
}
function form(root: ReactNode, hooks: unknown[]): Element {
  const component = find(root, node => typeof node.props.onSave === "function")!
  const renderForm = component.type as (props: Record<string, unknown>) => Element
  return render(hooks, () => renderForm(component.props))
}
function changeField(root: ReactNode, predicate: (element: Element) => boolean, value: string) {
  const onChange = find(root, predicate)!.props.onChange as (event: { target: { value: string } }) => void
  onChange({ target: { value } })
}
async function submit(root: Element) {
  const onSubmit = root.props.onSubmit as (event: { preventDefault(): void }) => void
  const event = { preventDefault: vi.fn() }
  onSubmit(event)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  await Promise.resolve()
}

const userPlan: BotSchedule = {
  id: "user-plan", botId: "bot-1", workId: "work-1", frequency: "weekdays", runAtTime: "09:00", enabled: true,
  version: 1, name: "任务定时计划", message: "看审批", nextRunAt: "2026-12-04T01:00:00Z", timezone: "Asia/Shanghai",
  taskWakeup: { createdBy: "user", kind: "periodic", mode: "remind_only", reason: "看审批" }
}
const followup: BotSchedule = {
  id: "bot-plan", botId: "bot-1", workId: "work-1", frequency: "once", runAt: "2026-12-04T04:05:00Z", enabled: true,
  version: 1, name: "Bot 预约跟进", message: "等回执", nextRunAt: "2026-12-04T04:05:00Z", timezone: "Asia/Shanghai",
  taskWakeup: { createdBy: "bot", kind: "bot_followup", mode: "check_in", reason: "等回执" }
}

function setup(work = boardWork()) {
  const board = {
    listWakeups: vi.fn(async () => fixture.schedules),
    saveWakeup: vi.fn(async () => userPlan),
    deleteWakeup: vi.fn(async () => {}),
    checkNow: vi.fn(async () => work)
  }
  const client = { board } as unknown as BotClient
  const onChanged = vi.fn()
  const hooks: unknown[] = []
  return { board, onChanged, work, section: () => render(hooks, () => TaskWakeupSection({ client, work, onChanged, disabled: false })) }
}

beforeEach(() => {
  fixture.schedules = [userPlan, followup]
  fixture.refresh.mockClear()
})

describe("T05 定时计划抽屉交互", () => {
  it.each([
    ["2026-12-09T16:30", "2026-12-09T16:30:00+08:00"],
    ["2026-12-09T16:30:25", "2026-12-09T16:30:25+08:00"]
  ])("新增单次计划时将 %s 作为北京时间传给看板接口", async (localTime, runAt) => {
    const f = setup()
    await click(f.section(), "＋ 添加定时计划")
    const state: unknown[] = []
    const editor = form(f.section(), state)
    changeField(editor, node => node.props.type === "datetime-local", localTime)
    changeField(editor, node => node.props.maxLength === 500, "  看进度  ")
    await submit(form(f.section(), state))
    expect(f.board.saveWakeup).toHaveBeenCalledExactlyOnceWith({
      workId: f.work.id, mode: "remind_only", frequency: "once", enabled: true,
      runAt, reason: "看进度", scheduleId: undefined
    })
    expect(f.onChanged).toHaveBeenCalledOnce()
    expect(fixture.refresh).toHaveBeenCalledOnce()
    expect(action(f.section(), "＋ 添加定时计划")).toBeDefined()
  })

  it("编辑人类计划，切换启用状态并删除正确的计划", async () => {
    fixture.schedules = [userPlan]
    const f = setup()
    await click(f.section(), "编辑")
    const state: unknown[] = []
    const editor = form(f.section(), state)
    expect(find(editor, node => node.props.type === "time")?.props.value).toBe("09:00")
    changeField(editor, node => node.props.type === "time", "10:30")
    await submit(form(f.section(), state))
    expect(f.board.saveWakeup).toHaveBeenLastCalledWith(expect.objectContaining({
      workId: f.work.id, scheduleId: userPlan.id, frequency: "weekdays", runAtTime: "10:30", reason: "看审批"
    }))
    await click(f.section(), "停用")
    expect(f.board.saveWakeup).toHaveBeenLastCalledWith(expect.objectContaining({ scheduleId: userPlan.id, enabled: false }))
    fixture.schedules = [{ ...userPlan, enabled: false, nextRunAt: null }, followup]
    await click(f.section(), "启用")
    expect(f.board.saveWakeup).toHaveBeenLastCalledWith(expect.objectContaining({ scheduleId: userPlan.id, enabled: true }))
    await click(f.section(), "删除")
    expect(f.board.deleteWakeup).toHaveBeenCalledExactlyOnceWith({ workId: f.work.id, scheduleId: userPlan.id })
  })

  it("Bot 预约按北京时间显示原预约，可改期和取消，不能改变唤醒方式", async () => {
    const f = setup()
    await click(f.section(), "改期")
    const state: unknown[] = []
    const editor = form(f.section(), state)
    expect(find(editor, node => node.props.type === "datetime-local")?.props.value).toBe("2026-12-04T12:05")
    expect(find(editor, node => node.props.id === "wakeup-test-mode")).toBeUndefined()
    expect(find(editor, node => node.props.id === "wakeup-test-frequency")?.props.value).toBe("once")
    changeField(editor, node => node.props.type === "datetime-local", "2026-12-09T11:00")
    await submit(form(f.section(), state))
    expect(f.board.saveWakeup).toHaveBeenCalledExactlyOnceWith({
      workId: f.work.id, scheduleId: followup.id, frequency: "once", mode: "check_in",
      enabled: true, reason: "等回执", runAt: "2026-12-09T11:00:00+08:00"
    })
    await click(f.section(), "取消预约")
    expect(f.board.deleteWakeup).toHaveBeenCalledExactlyOnceWith({ workId: f.work.id, scheduleId: followup.id })
  })

  it("Bot 预约可从单次改为每周，停用后仍可启用或取消", async () => {
    const f = setup()
    await click(f.section(), "改期")
    const state: unknown[] = []
    changeField(form(f.section(), state), node => node.props.id === "wakeup-test-frequency", "weekly")
    const weekly = form(f.section(), state)
    changeField(weekly, node => node.props.id === "wakeup-test-weekday", "0")
    changeField(weekly, node => node.props.type === "time", "12:30")
    await submit(form(f.section(), state))
    expect(f.board.saveWakeup).toHaveBeenCalledExactlyOnceWith({
      workId: f.work.id,
      scheduleId: followup.id,
      frequency: "weekly",
      weekday: 0,
      runAtTime: "12:30",
      mode: "check_in",
      enabled: true,
      reason: "等回执"
    })
    fixture.schedules = [
      { ...followup, frequency: "weekly", weekday: 0, runAtTime: "12:30", runAt: undefined }
    ]
    await click(f.section(), "停用")
    expect(f.board.saveWakeup).toHaveBeenLastCalledWith(
      expect.objectContaining({ scheduleId: followup.id, enabled: false })
    )
    fixture.schedules = [{ ...fixture.schedules[0], enabled: false, nextRunAt: null }]
    await click(f.section(), "启用")
    expect(f.board.saveWakeup).toHaveBeenLastCalledWith(
      expect.objectContaining({ scheduleId: followup.id, enabled: true, frequency: "weekly" })
    )
    await click(f.section(), "取消预约")
    expect(f.board.deleteWakeup).toHaveBeenCalledWith({ workId: f.work.id, scheduleId: followup.id })
  })

  it("定时计划不重复提供执行按钮，终态禁止修改计划", () => {
    expect(action(setup().section(), "立即执行一次")).toBeUndefined()
    const ended = setup(boardWork({ boardStatus: "done" }))
    for (const text of ["立即检查", "＋ 添加定时计划", "编辑", "删除", "改期", "取消预约"])
      expect(action(ended.section(), text)).toBeUndefined()
  })
})
