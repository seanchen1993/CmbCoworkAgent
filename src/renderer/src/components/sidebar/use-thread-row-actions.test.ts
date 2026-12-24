import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Thread } from "@/types"
import type { SidebarGuard } from "../../../../shared/chat-sidebar"
import { useThreadRowActions } from "./use-thread-row-actions"

const fixture = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  deleteThread: vi.fn(),
  updateThread: vi.fn(),
  forkThread: vi.fn(),
  exportSession: vi.fn(),
  error: vi.fn()
}))

// Exercise the actual action callbacks with deterministic hook state and synthetic IPC.
vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const index = fixture.cursor++
    if (!(index in fixture.slots)) fixture.slots[index] = initial
    return [fixture.slots[index], (value: unknown) => { fixture.slots[index] = value }]
  },
  useRef: (initial: unknown) => {
    const index = fixture.cursor++
    return fixture.slots[index] ??= { current: initial }
  },
  useCallback: (fn: unknown) => fn
}))
vi.mock("@/lib/store", () => ({
  useAppStore: (selector: (store: typeof fixture) => unknown) => selector(fixture)
}))
vi.mock("sonner", () => ({ toast: { error: fixture.error, success: vi.fn() } }))

const thread: Thread = { thread_id: "ordinary", title: "Before", created_at: new Date(1), updated_at: new Date(1), status: "idle" }
const guard: SidebarGuard = {
  id: thread.thread_id, incarnation: { token: null, legacyCreatedAt: 1 },
  session: "session", workspace: null, readOnly: false
}
const cleanupThread = vi.fn()
const markRead = vi.fn()
function actions() {
  fixture.cursor = 0
  // This test supplies a deterministic mock hook dispatcher instead of mounting React.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useThreadRowActions({ threads: [thread], threadStateSummaries: { ordinary: {} }, cleanupThread, markRead })
}

beforeEach(() => {
  vi.clearAllMocks()
  fixture.slots = []
  fixture.deleteThread.mockReset().mockResolvedValue(undefined)
  fixture.updateThread.mockReset().mockResolvedValue(undefined)
  fixture.forkThread.mockReset().mockResolvedValue({ thread_id: "fork" })
  fixture.exportSession.mockReset().mockResolvedValue({ success: true })
  vi.stubGlobal("window", { api: { threads: { exportSession: fixture.exportSession } } })
})

afterEach(() => vi.unstubAllGlobals())

describe("ordinary shared row actions", () => {
  it("forwards the original rename guard and clears editor after save", async () => {
    const initial = actions()
    initial.editingGuard.current = guard
    initial.startEditing(thread.thread_id, thread.title!)
    actions().setEditingTitle("  After  ")
    await actions().saveTitle()
    expect(fixture.updateThread).toHaveBeenCalledExactlyOnceWith(thread.thread_id, { title: "After" }, guard)
    expect(actions().editingThreadId).toBeNull()
  })

  it("retains the existing guarded delete and deduplicates rapid confirmation", async () => {
    let finish!: () => void
    fixture.deleteThread.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    actions().setThreadToDelete({ ...thread, guard })
    const first = actions().confirmDeleteThread()
    await actions().confirmDeleteThread()
    expect(fixture.deleteThread).toHaveBeenCalledExactlyOnceWith(thread.thread_id, { sidebarGuard: guard })
    expect(actions().confirmingDelete).toBe(true)
    finish()
    await first
    expect(cleanupThread).toHaveBeenCalledExactlyOnceWith(thread.thread_id)
    expect(markRead).toHaveBeenCalledExactlyOnceWith(thread.thread_id)
    expect(actions().threadToDelete).toBeNull()
    expect(actions().confirmingDelete).toBe(false)
  })

  it("leaves a rejected managed/remote guarded deletion open without local cleanup", async () => {
    fixture.deleteThread.mockRejectedValueOnce(new Error("会话已受 Bot 管理"))
    actions().setThreadToDelete({ ...thread, guard })
    await actions().confirmDeleteThread()
    expect(cleanupThread).not.toHaveBeenCalled()
    expect(markRead).not.toHaveBeenCalled()
    expect(actions().threadToDelete?.thread_id).toBe(thread.thread_id)
    expect(actions().confirmingDelete).toBe(false)
    expect(fixture.error).toHaveBeenCalledWith("会话已受 Bot 管理")
  })

  it("preserves ordinary export and both fork guard paths", async () => {
    const current = actions()
    await current.handleExportThread(thread, guard)
    await current.handleForkThread(thread, guard)
    current.openForkCheckpointDialog(thread, guard)
    expect(fixture.exportSession).toHaveBeenCalledExactlyOnceWith(thread.thread_id, guard)
    expect(fixture.forkThread).toHaveBeenCalledExactlyOnceWith({ sourceThreadId: thread.thread_id, sidebarGuard: guard })
    expect(markRead).toHaveBeenCalledExactlyOnceWith("fork")
    expect(actions().forkDialogThread).toEqual({ ...thread, guard })
  })
})
