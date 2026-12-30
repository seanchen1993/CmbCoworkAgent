import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import AdmZip from "adm-zip"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb } from "../db"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { DESIGN_PUSH_GRANTS_SCHEMA } from "../services/design/capabilities/push-grant-repository"
import type { DesignCapabilityService } from "../services/design/capabilities/service"
import type { DesignRunManager } from "../services/design/run-manager"
import type { DesignSessionSnapshot } from "../../shared/managed-design-session"
import { createDesignState } from "../../shared/managed-design-session"
import * as sessionExport from "../services/design/session-export"

const mocks = vi.hoisted(() => ({
  root: "",
  realStore: null as typeof import("../services/design/session-store").DesignSessionStore | null,
  realManager: null as typeof DesignRunManager | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  runtime: vi.fn(),
  validate: vi.fn(),
  fromWebContents: vi.fn(),
  getFocusedWindow: vi.fn(),
  getAllWindows: vi.fn(),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  snapshot: null as DesignSessionSnapshot | null
}))

vi.mock("electron", () => ({
  ipcMain: {
    on: (name: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(name, handler),
    handle: (name: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(name, handler)
  },
  app: { on: vi.fn(), getPath: () => mocks.root, getAppPath: () => mocks.root },
  BrowserWindow: {
    fromWebContents: mocks.fromWebContents,
    getFocusedWindow: mocks.getFocusedWindow,
    getAllWindows: mocks.getAllWindows
  },
  dialog: { showOpenDialog: mocks.showOpenDialog, showSaveDialog: mocks.showSaveDialog }
}))
vi.mock("electron-store", () => ({
  default: class {
    get(key: string) {
      return key === "workspacePath" ? null : null
    }
  }
}))
vi.mock("../storage", async (original) => ({
  ...(await original<typeof import("../storage")>()),
  getOpenworkDir: () => mocks.root,
  getSkillsSources: () => [mocks.root],
  deleteThreadCheckpoint: vi.fn(),
  getCustomModelConfigs: () => [{ id: "test", apiKey: "test" }]
}))
vi.mock("../db", async (original) => ({ ...(await original<typeof import("../db")>()), getDb: vi.fn() }))
vi.mock("../agent/runtime", async (original) => {
  const actual = await original<typeof import("../agent/runtime")>()
  return {
    createAgentRuntime: mocks.runtime,
    closeCheckpointer: vi.fn(),
    getModelInstance: (...args: Parameters<typeof actual.getModelInstance>) => actual.getModelInstance(...args),
    createRetryingFetch: actual.createRetryingFetch,
    getCapturedSystemPromptPreview: vi.fn(),
    setCapturedSystemPromptPreview: vi.fn()
  }
})
vi.mock("../services/design/model-config", () => ({
  resolveCanvasDefaultModel: () => null,
  getCanvasDesignModelConfig: () => ({ id: "test", apiKey: "test", baseUrl: "http://mock.invalid/v1" }),
  getDesignModelConfig: () => ({ id: "test", apiKey: "test", baseUrl: "http://mock.invalid/v1" })
}))
vi.mock("../agent/approval-decision-broker", () => ({
  approvalDecisionBroker: { subscribePending: vi.fn(), subscribeRemoved: vi.fn() }
}))
vi.mock("../services/design/session-store", () => ({
  get DesignSessionStore() {
    return mocks.realStore ?? class {
      canvasOutbox() { return [] }
      listHtmlCleanup() { return [] }
      listWorkspaceRelocations() { return [] }
      get(id: string) { return mocks.snapshot?.id === id ? mocks.snapshot : undefined }
      wasDeleted() { return false }
      findRequest() { return null }
      hasGeneration() { return false }
    }
  }
}))
vi.mock("../services/design/run-manager", () => ({
  get DesignRunManager() {
    return mocks.realManager ?? class {
      get() { return mocks.snapshot }
      getActiveRun() { return null }
      canvasBusy() { return false }
      syncArtifacts = vi.fn()
      notifyGroupsChanged = vi.fn()
      assertNoPendingEdit = vi.fn()
    }
  }
}))
vi.mock("../chat-image-decoder", () => ({ decodeInlineChatImage: vi.fn() }))
vi.mock("./design-url-import", () => ({ registerDesignUrlImportHandlers: vi.fn() }))
vi.mock("./design-system-library", () => ({ registerDesignSystemLibraryHandlers: vi.fn() }))
vi.mock("./design-market", () => ({ registerDesignMarketHandlers: vi.fn() }))
vi.mock("../services/design/browser-validation-runner", async (original) => ({
  ...(await original<typeof import("../services/design/browser-validation-runner")>()),
  validateDesignBrowserWithRetry: mocks.validate
}))

import { registerDesignHandlers } from "./design"

let database: NativeSqliteAdapter
let capabilities: DesignCapabilityService
const temporary: string[] = []

beforeEach(() => {
  vi.clearAllMocks()
  mocks.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "design-session-export-")))
  temporary.push(mocks.root)
  mocks.handlers.clear()
  mocks.fromWebContents.mockReset().mockReturnValue(null)
  mocks.getFocusedWindow.mockReset().mockReturnValue(null)
  mocks.getAllWindows.mockReset().mockReturnValue([])
  mocks.showOpenDialog.mockReset()
  mocks.showSaveDialog.mockReset()
  mocks.snapshot = null
  database = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  database.run(DESIGN_PUSH_GRANTS_SCHEMA)
  vi.mocked(getDb).mockReturnValue(database)
  capabilities = registerDesignHandlers().capabilities
})

afterEach(async () => {
  await capabilities?.close()
  database?.close()
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function openWindow() {
  const sender = {
    id: 9,
    isDestroyed: () => false,
    mainFrame: {},
    on: vi.fn(),
    once: vi.fn(),
    send: vi.fn()
  }
  const owner = { webContents: sender, isDestroyed: () => false }
  mocks.fromWebContents.mockReturnValue(owner)
  return { sender, owner, event: { sender, senderFrame: sender.mainFrame } }
}

function exportSnapshot(id = "ds_export", title = "设计会话"): DesignSessionSnapshot {
  const state = createDesignState()
  state.messages = [{ id: "m1", role: "user", content: "导出这段对话" }]
  return {
    id,
    seq: 1,
    meta: { id, title, createdAt: 1, updatedAt: 2 },
    state,
    workspacePath: null,
    activeRunId: null,
    lastSeenSeq: 1
  }
}

describe("design session export IPC", () => {
  it("registers the handler and writes the expected ZIP", async () => {
    const { event } = openWindow()
    const output = path.join(mocks.root, "conversation.zip")
    mocks.snapshot = exportSnapshot("ds_export", "首页:销售")
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output })

    const handler = mocks.handlers.get("design:session-export")
    expect(handler).toBeTypeOf("function")
    await expect(handler!(event, "ds_export")).resolves.toEqual({ success: true, filePath: output })
    expect(mocks.showSaveDialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: "导出会话",
        defaultPath: expect.stringContaining("首页-销售-session-"),
        filters: [{ name: "Zip Archive", extensions: ["zip"] }]
      })
    )
    expect(new AdmZip(output).getEntries().map((entry) => entry.entryName).sort()).toEqual([
      "raw_api_call.json",
      "session.json",
      "session.md"
    ])
  })

  it("uses the focused-window fallback and preserves cancellation", async () => {
    const { event, owner } = openWindow()
    mocks.fromWebContents.mockReset().mockReturnValueOnce(owner).mockReturnValueOnce(null)
    mocks.getFocusedWindow.mockReturnValue(owner)
    mocks.snapshot = exportSnapshot()
    mocks.showSaveDialog.mockResolvedValue({ canceled: true })

    await expect(mocks.handlers.get("design:session-export")!(event, "ds_export")).resolves.toEqual({
      success: false,
      canceled: true
    })
    expect(mocks.showSaveDialog).toHaveBeenCalledWith(owner, expect.anything())
  })

  it("returns a structured error when ZIP writing fails", async () => {
    const { event } = openWindow()
    mocks.snapshot = exportSnapshot()
    mocks.showSaveDialog.mockResolvedValue({
      canceled: false,
      filePath: path.join(mocks.root, "broken.zip")
    })
    const write = vi.spyOn(sessionExport, "writeDesignSessionZip").mockImplementation(() => {
      throw new Error("磁盘不可写")
    })
    try {
      await expect(mocks.handlers.get("design:session-export")!(event, "ds_export")).resolves.toEqual({
        success: false,
        error: "磁盘不可写"
      })
    } finally {
      write.mockRestore()
    }
  })

  it("rejects missing, empty, and running sessions before opening the dialog", async () => {
    const { event } = openWindow()
    const handler = mocks.handlers.get("design:session-export")!
    mocks.snapshot = null
    await expect(handler(event, "missing")).resolves.toMatchObject({ success: false, error: "设计会话不存在" })
    expect(mocks.showSaveDialog).not.toHaveBeenCalled()

    mocks.snapshot = exportSnapshot()
    mocks.snapshot.state.messages = []
    await expect(handler(event, "ds_export")).resolves.toMatchObject({ success: false, error: "暂无可导出的消息" })

    mocks.snapshot = exportSnapshot()
    mocks.snapshot.activeRunId = "run-1"
    await expect(handler(event, "ds_export")).resolves.toMatchObject({ success: false, error: "运行中，无法导出" })
    expect(mocks.showSaveDialog).not.toHaveBeenCalled()

    const statePatches: Array<Partial<DesignSessionSnapshot["state"]>> = [
      { pendingApproval: { operation: "write" } },
      {
        pendingUserInputs: [
          { requestId: "input-1", threadId: "design-main", questions: [], createdAt: "2026-12-30" }
        ]
      },
      { messages: [{ role: "assistant", content: "", isStreaming: true }] }
    ]
    for (const statePatch of statePatches) {
      mocks.snapshot = { ...exportSnapshot(), state: { ...createDesignState(), ...statePatch } }
      await expect(handler(event, "ds_export")).resolves.toMatchObject({
        success: false,
        error: "运行中，无法导出"
      })
    }
  })
})
