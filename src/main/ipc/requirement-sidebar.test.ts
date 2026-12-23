import type { IpcMain } from "electron"
import { expect, it, vi } from "vitest"
import { readSidebarInWorker } from "../thread-metadata-hydration/client"
import { registerRequirementSidebar } from "./requirement-sidebar"
import { registerChatSidebar } from "./chat-sidebar"
import type { SidebarQuery } from "../../shared/chat-sidebar"

vi.mock("../storage", () => ({ getUserInfo: () => ({ sapId: "12345678" }) }))
vi.mock("../thread-metadata-hydration/client", () => ({ readSidebarInWorker: vi.fn() }))
vi.mock("../db", () => ({ getDb: vi.fn(), getThreadCore: vi.fn(), getThreadRowLifetime: vi.fn(() => null) }))

it("offers only bounded product reads without pin persistence or changing the ordinary API", async () => {
  const handlers = new Map<string, unknown>()
  const ipc = { handle: (channel: string, handler: unknown) => handlers.set(channel, handler) } as unknown as IpcMain
  registerRequirementSidebar(ipc, () => {})
  registerChatSidebar(ipc, () => {})
  const session = (handlers.get("requirements:sidebar-session") as () => string)()
  const page = handlers.get("requirements:sidebar-page") as (event: unknown, query: SidebarQuery, session: string) => Promise<unknown>
  const ordinary = handlers.get("threads:sidebar-page") as typeof page
  const worker = vi.mocked(readSidebarInWorker)
  worker.mockResolvedValue({ threads: [], beforeUpdatedAt: null, beforeThreadId: null, hasMore: false })
  await expect(page(null, { sort: "created" }, session)).rejects.toThrow("须指定 ID")
  expect(worker).not.toHaveBeenCalled()
  await page(null, { ids: ["draft"], sort: "created" }, session)
  expect(worker).toHaveBeenCalledWith({ ids: ["draft"], sort: "created", mode: "product" })
  await ordinary(null, { ids: ["draft"], sort: "created", mode: "product" }, session)
  expect(worker).toHaveBeenLastCalledWith({ ids: ["draft"], sort: "created" })
  expect(handlers.has("requirements:sidebar-change")).toBe(false)
})
