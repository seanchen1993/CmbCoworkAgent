import { DatabaseSync } from "node:sqlite"
import { EventEmitter } from "node:events"
import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { expect, it, vi } from "vitest"
import { initializeSidebar } from "../db/sidebar-pins"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { notifySidebarDeletion } from "../db/thread-directory-lifecycle"
import { checkSidebarGuard, registerChatSidebar } from "./chat-sidebar"
import type { SidebarPreferences } from "../../shared/chat-sidebar"

const state = vi.hoisted(() => ({
  db: undefined as NativeSqliteAdapter | undefined,
  readOnly: false,
  binding: {} as Record<string, unknown>
}))
vi.mock("../db", () => ({
  getDb: () => state.db,
  getThreadCore: () => ({
    created_at: 1,
    metadata: JSON.stringify({ remoteReadOnly: state.readOnly, ...state.binding })
  })
}))
vi.mock("../storage", () => ({ getUserInfo: () => ({ sapId: "12345678" }) }))
vi.mock("../thread-metadata-hydration/client", () => ({ readSidebarInWorker: vi.fn() }))

it("invalidates authenticated peers without exposing contents, and refuses read-only writes", () => {
  const native = new DatabaseSync(":memory:")
  native.exec("CREATE TABLE threads(thread_id TEXT, created_at INTEGER, updated_at INTEGER)")
  state.db = new NativeSqliteAdapter(native)
  initializeSidebar(state.db)
  const window = () => ({
    sender: Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => false })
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
    const remember = handlers.get("threads:sidebar-remember")!
    expect(() => remember(foreign, target, session)).toThrow("untrusted")
    expect(() => remember(first, target, "stale")).toThrow()
    expect(() =>
      remember(first, { ...target, incarnation: { token: null, legacyCreatedAt: 2 } }, session)
    ).toThrow()
    state.binding = { requirementId: "req" }
    expect(() => remember(first, target, session)).toThrow()
    state.binding = {}
    expect(read(first, true).lastChat).toBeUndefined()
    remember(first, target, session)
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
