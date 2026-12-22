import { rm } from "node:fs/promises"
import type { IpcMain } from "electron"
import { afterAll, expect, it, vi } from "vitest"
import { MAODOU_PRO_MODEL_REF } from "../../shared/model-catalog"
import type { Thread } from "../types"
import * as storage from "../storage"
import { closeDatabase, getThreadCore, initializeDatabase } from "../db"
import { resolveStandardTurnRouting } from "../agent/standard-thread-turn"
import { registerThreadHandlers } from "./threads"

const root = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = await mkdtemp(join(tmpdir(), "thread-model-priority-"))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", dir)
  return dir
})

vi.mock("electron", () => ({
  app: { getAppPath: () => "/unused", getVersion: () => "1.0.0", isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] }
}))

afterAll(async () => {
  await closeDatabase()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it("uses the latest priority for desktop and project creation without rerouting an existing thread", async () => {
  expect(storage.getOpenworkDir()).toBe(root)
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_PROD_BASE_URL", "https://gateway.example.test/v1")
  vi.stubEnv("MAIN_VITE_IDLE_MODEL_PROD_API_KEY", "test")
  vi.spyOn(storage, "getUserInfo").mockReturnValue({ sapId: "ABCDEFGH" })
  vi.spyOn(storage, "getCustomModelConfigs").mockReturnValue([
    {
      id: "chosen",
      name: "Chosen",
      model: "chosen",
      baseUrl: "https://example.test/v1",
      apiKey: "test"
    }
  ])
  await initializeDatabase()
  storage.setStoredDefaultModelId("custom:chosen")
  const handlers = new Map<string, (...args: unknown[]) => Promise<Thread>>()
  registerThreadHandlers({
    handle: (name: string, handler: (...args: unknown[]) => Promise<Thread>) =>
      handlers.set(name, handler)
  } as unknown as IpcMain)
  const create = handlers.get("threads:create")!
  const route = (thread: Thread) => {
    const metadata = JSON.parse(getThreadCore(thread.thread_id)!.metadata!)
    return resolveStandardTurnRouting({
      threadId: thread.thread_id,
      taskSource: "chat",
      routingMode: "pinned",
      threadMetadata: metadata,
      requestedModelId: metadata.model
    })
  }

  const first = await create({}, { workspacePath: null })
  expect(first.metadata).toMatchObject({ model: MAODOU_PRO_MODEL_REF, preferMaodou: true })
  storage.setNewThreadModelPriority("default")
  const project = await create({}, { workspacePath: root }, { code: "demo", fromLean: false })
  expect(project.metadata?.model).toBe("custom:chosen")
  expect(project.metadata).not.toHaveProperty("preferMaodou")
  expect((await route(first)).orderedModelIds).toEqual([MAODOU_PRO_MODEL_REF, "custom:chosen"])
  storage.setNewThreadModelPriority("maodou")
  expect((await route(project)).orderedModelIds).toEqual(["custom:chosen"])
  expect(storage.getStoredDefaultModelId()).toBe("custom:chosen")
})
