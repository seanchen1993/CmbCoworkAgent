import { DatabaseSync } from "node:sqlite"
import { EventEmitter } from "node:events"
import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { expect, it, vi } from "vitest"
import { initializeSidebar } from "../db/sidebar-pins"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { getThreadCore } from "../db"
import { readSidebarInWorker } from "../thread-metadata-hydration/client"
import { invalidateSidebarSession } from "../services/sidebar-session"
import {
  notifySidebarDeletion,
  publishThreadDirectoryIdentityChanged
} from "../db/thread-directory-lifecycle"
import { checkSidebarGuard, registerChatSidebar } from "./chat-sidebar"
import type { SidebarPreferences, SidebarIdentity, SidebarQuery } from "../../shared/chat-sidebar"

const state = vi.hoisted(() => ({
  db: undefined as NativeSqliteAdapter | undefined,
  readOnly: false,
  lifetime: "original" as string | null,
  binding: {} as Record<string, unknown>
}))
vi.mock("../db", () => ({
  getDb: () => state.db,
  getThreadRowLifetime: () => state.lifetime,
  getThreadCore: vi.fn(() => ({
    created_at: 1,
    metadata: JSON.stringify({ remoteReadOnly: state.readOnly, ...state.binding })
  }))
}))
vi.mock("../storage", () => ({ getUserInfo: () => ({ sapId: "12345678" }) }))
vi.mock("../thread-metadata-hydration/client", () => ({ readSidebarInWorker: vi.fn() }))

const page = (id?: string, token?: string) => ({
  threads: id
    ? [
        {
          thread_id: id,
          created_at: new Date(1),
          updated_at: new Date(1),
          status: "idle" as const,
          metadata: { cmb_thread_incarnation: token }
        }
      ]
    : [],
  beforeUpdatedAt: null,
  beforeThreadId: null,
  hasMore: false
})

type Remember = (
  event: { sender: { id: number } },
  target: SidebarIdentity,
  session: string,
  automatic?: boolean
) => Promise<void>

it("reuses a confirmed identity and ignores invalidated or superseded worker results", async () => {
  const native = new DatabaseSync(":memory:")
  native.exec("CREATE TABLE threads(thread_id TEXT, created_at INTEGER, updated_at INTEGER)")
  state.db = new NativeSqliteAdapter(native)
  initializeSidebar(state.db)
  const sender = Object.assign(new EventEmitter(), {
    id: 42,
    send: vi.fn(),
    isDestroyed: () => false
  })
  const event = { sender }
  let trusted = true
  const handlers = new Map<string, unknown>()
  registerChatSidebar(
    {
      handle: (name: string, handler: unknown) => handlers.set(name, handler)
    } as unknown as IpcMain,
    () => {
      if (!trusted) throw new Error("untrusted")
    }
  )
  const read = handlers.get("threads:sidebar-preferences") as (
    e: typeof event,
    include: boolean,
    recent?: boolean
  ) => SidebarPreferences
  const remember = handlers.get("threads:sidebar-remember") as Remember
  const lookup = handlers.get("threads:sidebar-page") as (
    e: typeof event,
    q: SidebarQuery,
    s: string
  ) => Promise<unknown>
  const { session } = read(event, true)
  const worker = vi.mocked(readSidebarInWorker).mockReset()
  vi.mocked(getThreadCore).mockClear()
  const a = { id: "a", incarnation: { token: "token", legacyCreatedAt: 1 } }
  const b = { id: "b", incarnation: { token: null, legacyCreatedAt: 1 } }
  const stored = () => read(event, true).lastChat
  try {
    worker.mockResolvedValueOnce(page("a", "token"))
    await lookup(event, { sort: "updated", ids: ["a"] }, session)
    await remember(event, a, session, true)
    expect(stored()).toEqual(a)
    expect(read(event, false, true).recent).toEqual([])
    await remember(event, a, session)
    expect(worker).toHaveBeenCalledTimes(1)
    expect(stored()).toEqual(a)
    expect(read(event, false).recent).toBeUndefined()
    expect(read(event, false, true).recent).toEqual([a])
    expect(read(event, false, true).lastChat).toBeUndefined()

    worker.mockResolvedValueOnce(page("b"))
    const slow = remember(event, b, session)
    await remember(event, a, session)
    await slow
    expect(stored()).toEqual(a)
    expect(worker).toHaveBeenCalledTimes(2)

    worker.mockResolvedValueOnce(page("b")).mockResolvedValueOnce(page())
    const changed = remember(event, b, session)
    publishThreadDirectoryIdentityChanged("b")
    await expect(changed).rejects.toThrow()
    expect(worker).toHaveBeenCalledTimes(4)
    worker.mockResolvedValueOnce(page("b"))
    const recreated = remember(event, b, session)
    state.lifetime = "new"
    await expect(recreated).rejects.toThrow()
    expect(stored()).toEqual(a)

    state.lifetime = "original"
    worker.mockResolvedValueOnce(page("b"))
    await remember(event, b, session)
    expect(stored()).toEqual(b)
    worker.mockResolvedValueOnce(page())
    await expect(remember({ sender: { id: 43 } }, a, session)).rejects.toThrow()
    publishThreadDirectoryIdentityChanged("a")
    worker.mockResolvedValueOnce(page("a", "replacement"))
    await expect(remember(event, a, session)).rejects.toThrow()
    worker.mockRejectedValueOnce(new Error("unavailable"))
    await expect(remember(event, a, session)).rejects.toThrow("unavailable")
    worker.mockResolvedValueOnce(page("a", "token"))
    const closed = remember(event, a, session)
    trusted = false
    await expect(closed).rejects.toThrow("untrusted")
    trusted = true
    worker.mockResolvedValueOnce(page("a", "token"))
    const rotated = remember(event, a, session)
    invalidateSidebarSession()
    await expect(rotated).rejects.toThrow()
    expect(stored()).toEqual(b)
    expect(getThreadCore).not.toHaveBeenCalled()
  } finally {
    sender.emit("destroyed")
    native.close()
  }
})

it("invalidates authenticated peers without exposing contents, and refuses read-only writes", async () => {
  const native = new DatabaseSync(":memory:")
  native.exec("CREATE TABLE threads(thread_id TEXT, created_at INTEGER, updated_at INTEGER)")
  state.db = new NativeSqliteAdapter(native)
  initializeSidebar(state.db)
  let senderId = 0
  const window = () => ({
    sender: Object.assign(new EventEmitter(), {
      id: ++senderId,
      send: vi.fn(),
      isDestroyed: () => false
    })
  })
  const first = window(),
    second = window(),
    foreign = window()
  const handlers = new Map<
    string,
    (event: ReturnType<typeof window>, input?: unknown, session?: string) => SidebarPreferences
  >()
  try {
    registerChatSidebar(
      {
        handle: (
          name: string,
          callback: (event: ReturnType<typeof window>) => SidebarPreferences
        ) => handlers.set(name, callback)
      } as unknown as IpcMain,
      (event: IpcMainInvokeEvent) => {
        if (event === (foreign as unknown as IpcMainInvokeEvent)) throw new Error("untrusted")
      }
    )
    const read = handlers.get("threads:sidebar-preferences")!
    const change = handlers.get("threads:sidebar-change")!
    const { session, revision } = read(first)
    read(second)
    expect(() => read(foreign)).toThrow("untrusted")
    const target = { id: "id", incarnation: { token: null, legacyCreatedAt: 1 } }
    const remember = handlers.get("threads:sidebar-remember")! as unknown as Remember
    const worker = vi.mocked(readSidebarInWorker).mockReset()
    vi.mocked(getThreadCore).mockClear()
    await expect(remember(foreign, target, session)).rejects.toThrow("untrusted")
    await expect(remember(first, target, "stale")).rejects.toThrow()
    await expect(remember(first, { ...target, id: "" }, session)).rejects.toThrow()
    expect(worker).not.toHaveBeenCalled()
    worker.mockResolvedValueOnce(page("id"))
    await expect(
      remember(first, { ...target, incarnation: { token: null, legacyCreatedAt: 2 } }, session)
    ).rejects.toThrow()
    // The sidebar worker omits non-chat and unreadable rows.
    worker.mockResolvedValueOnce(page())
    await expect(remember(first, target, session)).rejects.toThrow()
    expect(read(first, true).lastChat).toBeUndefined()
    worker.mockResolvedValueOnce(page("id"))
    await remember(first, target, session)
    expect(getThreadCore).not.toHaveBeenCalled()
    expect(read(second, true)).toMatchObject({ lastChat: target, revision })
    expect(read(first).lastChat).toBeUndefined()
    expect(second.sender.send).not.toHaveBeenCalled()
    change(first, { action: "pin", session, revision, target })
    expect(second.sender.send).toHaveBeenCalledExactlyOnceWith("threads:sidebar-invalidated")
    expect(foreign.sender.send).not.toHaveBeenCalled()
    expect(() => change(second, { action: "down", session, revision, target })).toThrow()
    expect(second.sender.send).toHaveBeenCalledTimes(1)
    notifySidebarDeletion()
    expect(first.sender.send).toHaveBeenCalledExactlyOnceWith("threads:sidebar-invalidated")
    state.readOnly = true
    const guard = { ...target, session, workspace: null, readOnly: true }
    expect(() => checkSidebarGuard("id", guard)).toThrow()
    expect(() => checkSidebarGuard("id", guard, true)).not.toThrow()
    state.binding = { botId: "bot", botHostId: "local", botWorkId: "w", botAudienceKey: "desktop" }
    expect(() => checkSidebarGuard("id", guard, true)).toThrow()
    state.binding = {}
    native.exec("DROP TABLE sidebar_pins")
    expect(read(first)).toMatchObject({ session, unavailable: true, revision: -1, pins: [] })
    expect(() => change(first, { action: "pin", session, revision: -1, target })).toThrow()
  } finally {
    first.sender.emit("destroyed")
    second.sender.emit("destroyed")
    native.close()
  }
})
