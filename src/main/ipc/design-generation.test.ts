import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import sharp from "sharp"
import AdmZip from "adm-zip"
import { DatabaseSync } from "node:sqlite"
import { getDb } from "../db"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { DESIGN_PUSH_GRANTS_SCHEMA } from "../services/design/capabilities/push-grant-repository"
import type { DesignCapabilityService } from "../services/design/capabilities/service"
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CANVAS_API } from "../../shared/design-canvas"
import { CanvasDocumentService } from "../services/design/canvas/document-service"
import { DesignCanvasController } from "./design-canvas"
import { designAssetRegistry } from "../services/design/asset-protocol"
import type { DesignGroupDeleteResult, DesignGroupMeta } from "../../shared/managed-design-session"
import type { DesignRunDependencies, DesignRunManager } from "../services/design/run-manager"
import type {
  DesignRunEvent,
  DesignRunRequest,
  DesignSessionSnapshot,
  TabState
} from "../../shared/managed-design-session"
import { createDesignState } from "../../shared/managed-design-session"
import type { DesignPackageStageResult } from "../../shared/design-package"
import * as storage from "../storage"
import { getModelInstance, type createAgentRuntime } from "../agent/runtime"
import { LocalSandbox } from "../agent/local-sandbox"
import { DesignPatchScopeError } from "../services/design/patch-context"
import { DesignPatchLayoutScopeError, type PatchExecutorOptions } from "../services/design/patch-executor"
import { designModeTelemetry } from "../services/design/design-mode-telemetry"
import { stageDesignAttachment } from "../services/design/design-attachment-store"
import {
  DESIGN_CREATION_SYSTEM_PROMPT,
  DESIGN_ITERATION_SYSTEM_PROMPT
} from "../services/design/generation-prompt"

type RuntimeOptions = Parameters<typeof createAgentRuntime>[0]
const referenceImageData = "UklGRhIAAABXRUJQVlA4TAUAAAAvAAAAAAA="
const modelConfig = { id: "test", name: "自定义测试模型", model: "test", apiKey: "test", baseUrl: "http://mock.invalid/v1", maxOutputTokens: 4096 }
const mocks = vi.hoisted(() => ({
  root: "",
  realStore: null as typeof import("../services/design/session-store").DesignSessionStore | null,
  realManager: null as typeof DesignRunManager | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  runtime: vi.fn(),
  patch: vi.fn(),
  validate: vi.fn(),
  fromWebContents: vi.fn(),
  getAllWindows: vi.fn(),
  getFocusedWindow: vi.fn(),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  commitImportedDesign: vi.fn(),
  rename: vi.fn(),
  start: vi.fn(),
  create: vi.fn(),
  setWorkspace: vi.fn(),
  workspaceSetting: null as string | null,
  deps: null as DesignRunDependencies | null,
  snapshot: null as DesignSessionSnapshot | null
}))
vi.mock("electron", () => ({
  ipcMain: {
    on: (name: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(name, handler),
    handle: (name: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(name, handler)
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
      return key === "workspacePath" ? mocks.workspaceSetting : null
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
    getModelInstance: (...args: Parameters<typeof actual.getModelInstance>) =>
      args[0].id === modelConfig.id ? actual.getModelInstance(...args) : {},
    createRetryingFetch: actual.createRetryingFetch,
    getCapturedSystemPromptPreview: vi.fn(),
    setCapturedSystemPromptPreview: vi.fn()
  }
})
vi.mock("../services/design/model-config", () => ({
  resolveCanvasDefaultModel: () => null,
  getCanvasDesignModelConfig: (ref: string) => ({
    ...modelConfig,
    ref,
    inputModalities: ["text", "image"]
  }),
  getDesignModelConfig: (modelId?: string) => ({ ...modelConfig,
    ref: modelId === "custom:vision-alias" ? "custom:vision-id" : modelId,
    inputModalities: modelId === "custom:vision-alias" || modelId === "custom:limited-vision" ? ["text", "image"] : ["text"],
    imageInputLimits: modelId === "custom:limited-vision" ? { maxImageBytes: 1 } : undefined
  })
}))
vi.mock("../agent/approval-decision-broker", () => ({
  approvalDecisionBroker: { subscribePending: vi.fn(), subscribeRemoved: vi.fn() }
}))
vi.mock("../services/design/session-store", () => ({
  get DesignSessionStore() { return mocks.realStore ?? class {
    canvasOutbox() { return [] }
    listHtmlCleanup() { return [] }
    listWorkspaceRelocations() { return [] }
    get(id: string) { return mocks.snapshot?.id === id ? mocks.snapshot : undefined }
    canvasHead() {
      return null
    }
    wasDeleted() {
      return false
    }
    findRequest() {
      return null
    }
    hasGeneration() {
      return false
    }
  } }
}))
vi.mock("../services/design/run-manager", () => ({
  get DesignRunManager() { return mocks.realManager ?? class {
    constructor(_store: unknown, deps: DesignRunDependencies) {
      mocks.deps = deps
    }
    get() {
      return mocks.snapshot
    }
    getActiveRun() {
      return null
    }
    canvasBusy() {
      return false
    }
    syncArtifacts = vi.fn()
    notifyGroupsChanged = vi.fn()
    assertNoPendingEdit = vi.fn()
    commitImportedDesign = mocks.commitImportedDesign
    rename = mocks.rename
    start = mocks.start
    create = mocks.create
    setWorkspace = mocks.setWorkspace
    checkBriefConfirmation = () => mocks.snapshot
  } }
}))
vi.mock("../chat-image-decoder", () => ({
  decodeInlineChatImage: async (_name: string, input: ArrayBuffer) => ({
    data: await sharp(Buffer.from(input)).webp().toBuffer()
  })
}))
vi.mock("./design-url-import", () => ({ registerDesignUrlImportHandlers: vi.fn() }))
vi.mock("./design-system-library", () => ({ registerDesignSystemLibraryHandlers: vi.fn() }))
vi.mock("./design-market", () => ({ registerDesignMarketHandlers: vi.fn() }))
vi.mock("../services/design/patch-executor", async (original) => ({
  ...(await original<typeof import("../services/design/patch-executor")>()),
  executeDesignPatch: mocks.patch
}))
vi.mock("../services/design/browser-validation-runner", async (original) => ({
  ...(await original<typeof import("../services/design/browser-validation-runner")>()),
  validateDesignBrowserWithRetry: mocks.validate
}))

import {
  buildGroupPackageArtifactInstruction,
  copyStagedPackageFiles,
  parseDesignStageMinusOneOutputMode,
  registerDesignHandlers
} from "./design"

const baseline =
  '<!DOCTYPE html><html><head><link rel="stylesheet" href="./assets/app.css"><style>body{font-family:Arial;margin:12px}.sidebar{width:180px}</style></head><body><nav id="sidebar">原导航</nav><main><h1>原页面</h1><button id="export">导出</button></main><script>window.originalBehavior=true</script></body></html>'
const edited = baseline.replace('id="export"', 'id="export" onclick="window.exported=true"')
const temporary: string[] = []
let turns: Array<{ options: RuntimeOptions; message: string; draft: string }>
let onTurn: (turn: (typeof turns)[number]) => Promise<void>
let replyText: string
let turnErrors: unknown[]

let database: NativeSqliteAdapter
let capabilities: DesignCapabilityService

beforeEach(() => {
  vi.clearAllMocks()
  mocks.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "design-iteration-")))
  temporary.push(mocks.root)
  mocks.handlers.clear()
  mocks.fromWebContents.mockReset().mockReturnValue(null)
  mocks.getFocusedWindow.mockReset().mockReturnValue(null)
  mocks.getAllWindows.mockReset().mockReturnValue([])
  mocks.showOpenDialog.mockReset()
  mocks.showSaveDialog.mockReset()
  mocks.workspaceSetting = null
  mocks.snapshot = null
  mocks.validate.mockResolvedValue({ ok: true, issues: [] })
  turns = []
  turnErrors = []
  replyText = "处理已结束"
  onTurn = async () => {}
  mocks.runtime.mockImplementation(async (options: RuntimeOptions) => ({
    stream: async (input: { messages: Array<{ content: string }> }) =>
      (async function* () {
        const message = input.messages[0].content
        const draft = message.match(
          /(?:DESIGN (?:ARTIFACT FILE|CONTINUATION ARTIFACT)|唯一修复目标（文件已存在）：)\n([^\n]+)/
        )?.[1] ?? message.match(/For a single solution page, use this exact entry path:\n([^\n]+)/)?.[1]
        if (!draft) throw new Error("Missing working artifact path")
        const turn = { options, message, draft }
        turns.push(turn)
        try {
          await onTurn(turn)
        } catch (error) {
          turnErrors.push(error)
          throw error
        }
        yield ["values", { messages: [new AIMessage(replyText)] }]
      })()
  }))
  database = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  database.run(DESIGN_PUSH_GRANTS_SCHEMA)
  vi.mocked(getDb).mockReturnValue(database)
  capabilities = registerDesignHandlers().capabilities
})
afterEach(async () => {
  await capabilities?.close()
  database?.close()
  vi.unstubAllGlobals()
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("local design import workspace", () => {
  function openWindow() {
    const sender = { id: 1, isDestroyed: () => false, mainFrame: {}, on: vi.fn(), once: vi.fn(), send: vi.fn() }
    mocks.fromWebContents.mockReturnValue({ webContents: sender, isDestroyed: () => false })
    return { sender, senderFrame: sender.mainFrame }
  }

  // Most generation fixtures stub persistence. Exercise group IPC with the real SQLite/manager pair.
  async function groupedWindow() {
    const { DesignSessionStore } = await vi.importActual<typeof import("../services/design/session-store")>("../services/design/session-store")
    const { DesignRunManager } = await vi.importActual<typeof import("../services/design/run-manager")>("../services/design/run-manager")
    const running = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    let manager!: DesignRunManager
    await capabilities.close()
    mocks.realStore = DesignSessionStore
    mocks.realManager = class extends DesignRunManager {
      constructor(...[store, deps]: ConstructorParameters<typeof DesignRunManager>) {
        super(store, { ...deps, execute: () => running.promise, abort: () => stopped.resolve() })
        manager = this
      }
    }
    try {
      capabilities = registerDesignHandlers().capabilities
    } finally {
      mocks.realStore = null
      mocks.realManager = null
    }
    const event = openWindow()
    const invoke = (channel: string, input?: unknown) => mocks.handlers.get(channel)!(event, input)
    const group = invoke("design:group-create", { title: "目标组" }) as DesignGroupMeta
    const create = (id: string, groupId: string | null = group.id) => invoke("design:session-create", {
      id, groupId, meta: { id, title: id, createdAt: 1, updatedAt: 1 }, state: createDesignState(),
      initialSettings: { memoryEnabled: true }
    }) as Promise<DesignSessionSnapshot>
    const remove = (retryIds?: string[]) => invoke("design:group-delete", {
      mode: "delete-children", requestId: "cascade", id: group.id, retryIds
    }) as Promise<DesignGroupDeleteResult>
    return { manager, group, invoke, event, create, remove, running, stopped }
  }

  it("checks ownership, group defaults and original creation options, and filters reserved patch fields", async () => {
    const { group, create, manager, event, invoke } = await groupedWindow()
    mocks.getAllWindows.mockReturnValue([{ webContents: event.sender, isDestroyed: () => false }])
    const invalid = { ...event, senderFrame: {} }
    expect(() => mocks.handlers.get("design:groups-list")!(invalid)).toThrow("无效窗口")
    await expect(mocks.handlers.get("design:group-delete")!(invalid, { id: group.id })).rejects.toThrow("无效窗口")
    await expect(mocks.handlers.get("design:session-delete")!(invalid, "ds_x")).rejects.toThrow("无效窗口")
    expect(() => invoke("design:group-defaults-set", {
      id: group.id, defaults: { defaultWorkspaceParentPath: "relative" }
    })).toThrow("工作目录")
    expect(invoke("design:group-defaults-set", {
      id: group.id, defaults: { defaultWorkspaceParentPath: mocks.root, defaultOutputMode: "vector" }
    })).toMatchObject({ defaultWorkspaceParentPath: mocks.root, defaultOutputMode: "vector" })
    expect(event.sender.send).toHaveBeenCalledWith("design:groups-changed", {
      revision: 2, groups: [expect.objectContaining({ id: group.id, defaultOutputMode: "vector" })]
    })
    await expect(create("ds_new", "missing")).rejects.toThrow("不存在")
    expect(manager.list()).toEqual([])
    const snapshot = await create("ds_new")
    expect(snapshot).toMatchObject({ settings: { memoryEnabled: true }, meta: { groupId: group.id } })
    await invoke("design:session-patch", { id: snapshot.id, patch: { inputValue: "draft" },
      meta: { groupId: null, groupPosition: 7, pinned: true } })
    expect(manager.get(snapshot.id).meta).toMatchObject({ groupId: group.id, groupPosition: 0, pinned: false })
    await invoke("design:session-group-set", { id: snapshot.id, groupId: null, expectedGroupId: group.id })
    expect((await create(snapshot.id)).meta.groupId).toBeNull()
    await expect(create(snapshot.id, null)).rejects.toThrow("参数不同")
    expect(invoke("design:groups-list")).toMatchObject({ groups: [{ childCount: 0 }] })
  })

  it("shares deletion with a running HTML child, locks membership and retries only remaining failed canvas children", async () => {
    const { group, create, manager, event, invoke, remove, running, stopped } = await groupedWindow()
    const html = await create("ds_a")
    const other = await create("ds_outside", null)
    const canvas = await invoke(CANVAS_API.create, { groupId: group.id, requestId: "child" }) as DesignSessionSnapshot
    const removeSpy = vi.spyOn(manager, "remove")
    const wait = vi.spyOn(manager, "waitForRun")
    const revoke = vi.spyOn(designAssetRegistry, "revokeSession")
    const capabilitiesRevoke = vi.spyOn(capabilities, "revokeSession")
    const close = vi.spyOn(DesignCanvasController.prototype, "closeSession")
      .mockRejectedValueOnce(new Error("另一个窗口正在编辑"))
    let cascade: Promise<DesignGroupDeleteResult> | undefined
    try {
      manager.start({ designSessionId: html.id, requestId: "active", kind: "agent", prompt: "生成" })
      await Promise.resolve()
      cascade = remove()
      const single = invoke("design:session-delete", html.id)
      await stopped.promise
      await vi.waitFor(() => expect(wait).toHaveBeenCalledWith(html.id))
      expect(removeSpy).not.toHaveBeenCalled()
      await expect(create("ds_blocked")).rejects.toThrow("正在删除")
      await expect(invoke(CANVAS_API.create, { groupId: group.id, requestId: "blocked" })).rejects.toThrow("正在删除")
      await expect(invoke("design:session-group-set", { id: other.id, groupId: group.id })).rejects.toThrow("正在删除")
      await expect(invoke("design:session-group-set", { id: canvas.id, groupId: null })).rejects.toThrow("正在删除")
      await expect(invoke("design:group-promote", { id: canvas.id, requestId: "x", title: "升级" })).rejects.toThrow("正在删除")
      expect(await invoke("design:group-delete", { id: group.id, requestId: "other", mode: "dissolve" })).toMatchObject({ busy: true })
      running.resolve()
      await single
      expect(await cascade).toEqual({ deletedIds: [html.id], failures: [{ id: canvas.id, reason: "另一个窗口正在编辑" }],
        remainingIds: [canvas.id], groupDeleted: false })
      expect(removeSpy).toHaveBeenCalledExactlyOnceWith(html.id, undefined, html.workspacePath)
      expect(revoke).toHaveBeenCalledWith(html.id)
      expect(event.sender.send).toHaveBeenCalledWith("design:group-delete-progress", expect.objectContaining({
        requestId: "cascade", sessionId: canvas.id, completed: 2, total: 2, error: "另一个窗口正在编辑"
      }))
      await invoke("design:session-group-set", { id: other.id, groupId: group.id })
      const retry = await remove([html.id, canvas.id])
      expect(retry).toEqual({ deletedIds: [canvas.id], failures: [], remainingIds: [other.id], groupDeleted: false })
      expect(removeSpy).toHaveBeenCalledTimes(2)
      expect(capabilitiesRevoke).toHaveBeenCalledWith(canvas.id, "canvas-deleted", true)
      expect(close).toHaveBeenCalledTimes(2)
      expect(database.exec("SELECT id FROM design_session_tombstones ORDER BY id")[0].values).toEqual([[html.id], [canvas.id]])
      expect(await remove()).toEqual({ groupDeleted: true, failures: [], deletedIds: [other.id], remainingIds: [] })
      expect(manager.listGroups().groups).toEqual([])
      expect(database.exec("SELECT * FROM design_canvas_head")[0].values).toEqual([])
      expect(database.exec("SELECT * FROM design_html_cleanup_outbox")[0].values).toEqual([])
      await invoke("design:session-delete", html.id)
      expect(removeSpy).toHaveBeenCalledTimes(3)
    } finally {
      running.resolve()
      await cascade
      close.mockRestore()
      revoke.mockRestore()
    }
  })

  it("replays resource cleanup after a durable canvas deletion without removing the session twice", async () => {
    const { invoke, group, manager, remove } = await groupedWindow()
    const canvas = await invoke(CANVAS_API.create, { groupId: group.id, requestId: "revoke" }) as DesignSessionSnapshot
    const removeSpy = vi.spyOn(manager, "remove")
    const revoke = vi.spyOn(capabilities, "revokeSession").mockImplementationOnce(() => {
      throw new Error("temporary cleanup failure")
    })
    expect(await remove()).toEqual({ deletedIds: [canvas.id], failures: [], remainingIds: [], groupDeleted: true })
    expect(removeSpy).toHaveBeenCalledOnce()
    expect(revoke).toHaveBeenCalledTimes(2)
    expect(database.exec("SELECT id FROM design_session_tombstones")[0].values).toEqual([[canvas.id]])
  })

  it("emits one deletion telemetry event for a vector canvas session", async () => {
    const { invoke, remove, group } = await groupedWindow()
    await invoke(CANVAS_API.create, { groupId: group.id, requestId: "telemetry-delete" })
    const deleted = vi.spyOn(designModeTelemetry, "sessionDeleted")
    await remove()
    expect(deleted).toHaveBeenCalledOnce()
    deleted.mockRestore()
  })

  it("keeps cascade deletion retryable throughout a direct creation and releases the guard on failure", async () => {
    const { invoke, group, remove } = await groupedWindow()
    const pending = Promise.withResolvers<DesignSessionSnapshot>()
    const create = vi.spyOn(CanvasDocumentService.prototype, "create").mockReturnValueOnce(pending.promise)
    try {
      const commit = invoke(CANVAS_API.create, { groupId: group.id, requestId: "slow" })
      expect(await remove()).toMatchObject({ busy: true, groupDeleted: false })
      pending.reject(new Error("write failed"))
      await expect(commit).rejects.toThrow("write failed")
      expect(await remove()).toMatchObject({ groupDeleted: true })
      await expect(invoke(CANVAS_API.create, { groupId: group.id, requestId: "gone" })).rejects.toThrow("不存在")
      expect(create).toHaveBeenCalledOnce()
    } finally { create.mockRestore() }
  })

  it("checks package creation options before consuming a staged file and never reassigns a replay", async () => {
    const { invoke, group, manager } = await groupedWindow()
    const file = path.join(mocks.root, "input.html")
    fs.writeFileSync(file, "<h1>Grouped package</h1>")
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const stage = await invoke("design:stage-import-package", { requestId: "pkg" }) as DesignPackageStageResult
    const params = { createNew: true, stageId: stage.stageId, entryPath: stage.defaultEntryPath,
      groupId: group.id, initialSettings: { outputStyle: "concise" } }
    const commit = (patch = {}) => invoke("design:commit-import-package", { ...params, ...patch })
    expect(await commit({ groupId: "gone" })).toMatchObject({ success: false, error: expect.stringContaining("不存在") })
    expect(manager.list()).toHaveLength(0)
    const result = await commit() as { snapshot: DesignSessionSnapshot }
    expect(result).toMatchObject({ success: true, snapshot: {
      meta: { groupId: group.id }, settings: { outputStyle: "concise", memoryEnabled: false }
    } })
    manager.setSessionGroup(result.snapshot.id, null)
    expect(await commit()).toEqual(result)
    expect(await commit({ groupId: null })).toMatchObject({ success: false, error: expect.stringContaining("参数不同") })
    expect(await commit({ initialSettings: {} })).toMatchObject({ success: false, error: expect.stringContaining("参数不同") })
    expect(manager.list()).toMatchObject([{ groupId: null }])
  })

  function setSnapshot(workspacePath: string | null) {
    const id = "ds_local_import"
    mocks.snapshot = {
      id, workspacePath: workspacePath === null ? mocks.root : workspacePath,
      workspacePolicyVersion: 1, workspaceRevision: 0, activeRunId: null, seq: 0, lastSeenSeq: 0, state: createDesignState(),
      meta: { id, title: "Local import", createdAt: 1, updatedAt: 1 }
    }
    return id
  }

  function createRequirementWorkspaceFixture() {
    const index = path.join(mocks.root, "requirements")
    const workspacePath = path.join(mocks.root, "selected-requirement")
    fs.mkdirSync(index)
    fs.mkdirSync(workspacePath)
    fs.writeFileSync(path.join(workspacePath, "prd.md"), "# Requirement")
    fs.writeFileSync(path.join(index, "index.json"), JSON.stringify({
      lastWorkDir: workspacePath,
      list: [{ reqId: "req-test", requirementPath: workspacePath, title: "Requirement",
        systemId: "test", source: { type: "text", fileName: "", previewPath: "" } }]
    }))
    return workspacePath
  }

  it("creates requirement designs in a shared nonempty root and preserves it if creation fails", async () => {
    const event = openWindow()
    const workspacePath = createRequirementWorkspaceFixture()
    const sibling = path.join(workspacePath, ".cmb-design", "ds_sibling_design-main")
    fs.mkdirSync(sibling, { recursive: true })
    fs.writeFileSync(path.join(sibling, "index.html"), "<h1>Sibling</h1>")
    mocks.create.mockImplementation((seed) => seed)
    const create = mocks.handlers.get("design:session-create")!
    const seed = (id: string) => ({
      id, state: createDesignState(), meta: { id, title: id, createdAt: 1, updatedAt: 1 }
    })
    const requirementWorkspace = { source: "local", requirementId: "req-test", workspacePath }
    await expect(create(event, {
      ...seed("ds_first_required"),
      requirementWorkspace,
      telemetryContext: {
        entrySurface: "requirement_space",
        requirementId: "req-test",
        requirementAttribution: "requirement_space"
      }
    }))
      .resolves.toMatchObject({ workspacePath, workspacePolicyVersion: 1 })
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      telemetryContext: {
        entrySurface: "requirement_space",
        requirementId: "req-test",
        requirementAttribution: "requirement_space"
      }
    }))
    await expect(create(event, { ...seed("ds_first_required"), requirementWorkspace, workspaceParentPath: mocks.root }))
      .rejects.toThrow("一种")
    await expect(create(event, { ...seed("ds_sibling"), requirementWorkspace }))
      .rejects.toThrow("已存在")
    mocks.create.mockImplementationOnce(() => { throw new Error("数据库写入失败") })
    await expect(create(event, { ...seed("ds_second_required"), requirementWorkspace }))
      .rejects.toThrow("数据库写入失败")
    expect(fs.readFileSync(path.join(workspacePath, "prd.md"), "utf8")).toBe("# Requirement")
    expect(fs.readFileSync(path.join(sibling, "index.html"), "utf8")).toBe("<h1>Sibling</h1>")
    await expect(create(event, { ...seed("ds_standalone"), workspaceParentPath: workspacePath }))
      .resolves.toMatchObject({ workspacePath: path.join(workspacePath, "ds_standalone") })
  })

  it("reuses the requirement directory for an empty prompt but protects a saved draft", async () => {
    const event = openWindow()
    const destination = createRequirementWorkspaceFixture()
    const id = setSnapshot(fs.mkdtempSync(path.join(mocks.root, "empty-")))
    mocks.snapshot!.state.requirementOrigin = { kind: "prompt", generationScope: "full" }
    mocks.handlers.get("design:session-open")!(event, id, { preserveWorkspace: true })
    const bind = mocks.handlers.get("design:session-requirement-workspace")!
    const request = { id, expectedWorkspaceRevision: 0, requirementWorkspace: { source: "last-work-dir" } }
    mocks.snapshot!.state.inputValue = "保留这份草稿"
    await expect(bind(event, request)).resolves.toMatchObject({ status: "confirmation-required" })
    expect(mocks.setWorkspace).not.toHaveBeenCalled()
    mocks.snapshot!.state.inputValue = ""
    mocks.setWorkspace.mockImplementationOnce((_id, workspacePath) =>
      ({ ...mocks.snapshot!, workspacePath, workspaceRevision: 1 }))
    await expect(bind(event, request)).resolves.toMatchObject({
      status: "ready", snapshot: { workspacePath: destination, workspaceRevision: 1 }
    })
    expect(fs.readFileSync(path.join(destination, "prd.md"), "utf8")).toBe("# Requirement")
  })

  it("checks revision and confirmation before moving a requirement design's context", async () => {
    const event = openWindow()
    const destination = createRequirementWorkspaceFixture()
    const source = fs.mkdtempSync(path.join(mocks.root, "prior-"))
    const id = setSnapshot(source)
    const context = path.join(".cmb-design", id, "context")
    fs.mkdirSync(path.join(source, context), { recursive: true })
    fs.writeFileSync(path.join(source, context, "notes.md"), "design context")
    mocks.setWorkspace.mockImplementation((_id, workspacePath, _state, workspacePolicyVersion) =>
      (mocks.snapshot = { ...mocks.snapshot!, workspacePath, workspacePolicyVersion, workspaceRevision: 1 }))
    mocks.handlers.get("design:session-open")!(event, id, { preserveWorkspace: true })
    const bind = mocks.handlers.get("design:session-requirement-workspace")!
    const request = { id, expectedWorkspaceRevision: 0, requirementWorkspace: { source: "last-work-dir" } }
    await expect(bind(event, { ...request, expectedWorkspaceRevision: 99 })).rejects.toThrow("已切换")
    await expect(bind(event, request)).resolves.toEqual({ status: "confirmation-required", destination, seq: 0 })
    expect(mocks.setWorkspace).not.toHaveBeenCalled()
    await expect(bind(event, { ...request, confirmation: { destination, seq: 99 } })).rejects.toThrow("已变更")
    await expect(bind(event, { ...request, confirmation: { destination, seq: 0 } }))
      .resolves.toMatchObject({ status: "ready", snapshot: { workspacePath: destination, workspaceRevision: 1 } })
    expect(fs.readFileSync(path.join(destination, context, "notes.md"), "utf8")).toBe("design context")
    expect(fs.existsSync(path.join(source, context))).toBe(false)
  })

  it("clarifies an open-ended first HTML prompt even if the caller requests direct generation", async () => {
    const event = openWindow()
    const id = setSnapshot(null)
    mocks.start.mockReturnValue(mocks.snapshot)
    mocks.handlers.get("design:session-open")!(event, id)
    await mocks.handlers.get("design:session-start")!(event, {
      designSessionId: id,
      requestId: "open-ended",
      kind: "agent",
      prompt: "制作销售报表"
    })
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "questions" }),
      true,
      expect.objectContaining({ brief: expect.objectContaining({ status: "pending" }) })
    )
  })

  it.each(["request", "draft", "with screenshot", "with references"] as const)(
    "uses the selected skill without a first-turn questionnaire (%s)",
    async (source) => {
      const event = openWindow()
      const id = setSnapshot(null)
      const skill = { name: "销售报表", path: path.join(mocks.root, "sales-report", "SKILL.md"), description: "" }
      const prompt = "制作销售简报"
      const state = mocks.snapshot!.state
      state.outputMode = "html"
      if (source === "draft")
        state.selectedSkill = { ...skill, name: " 销售报表 ", description: "报表", content: "草稿内容" }
      if (source === "with screenshot")
        state.attachedImage = { base64: referenceImageData, mimeType: "image/webp", previewUrl: "" }
      if (source === "with references") {
        state.selectedDesignSystemId = "wealth"
        state.codeContext = [{ filename: "page.ts", content: "export const title = '销售'" }]
        state.selectedSkill = skill
      }
      mocks.start.mockReturnValue(mocks.snapshot)
      mocks.handlers.get("design:session-open")!(event, id)

      await mocks.handlers.get("design:session-start")!(event, {
        designSessionId: id,
        requestId: "first-html-skill",
        kind: "questions",
        firstTurn: true,
        prompt,
        skill: source === "draft" ? undefined : skill
      })

      expect(mocks.start).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "agent", prompt, skill: { name: skill.name, path: skill.path } }),
        true,
        expect.objectContaining({ brief: expect.objectContaining({ status: "confirmed" }) })
      )
      if (state.attachedImage) expect(mocks.start.mock.lastCall![0].imageData).toBe(referenceImageData)
    }
  )

  it("passes stored attachment image ids and resolved image bytes into first-turn HTML generation", async () => {
    const event = openWindow()
    const id = setSnapshot(null)
    const previousHome = process.env.CMB_COWORK_AGENT_HOME
    process.env.CMB_COWORK_AGENT_HOME = mocks.root
    try {
      const imageBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      )
      const stored = await stageDesignAttachment(
        { kind: "design", id },
        "参考.png",
        imageBytes.buffer.slice(imageBytes.byteOffset, imageBytes.byteOffset + imageBytes.byteLength),
        { filename: "参考.png", filePath: "", mimeType: "image/png", content: "", size: imageBytes.length, truncated: false }
      )
      mocks.snapshot!.state.selectedSkill = {
        name: "销售报表", path: path.join(mocks.root, "SKILL.md"), description: "", content: "直接生成"
      }
      mocks.snapshot!.state.attachedFiles = [stored]
      mocks.start.mockReturnValue(mocks.snapshot)
      mocks.handlers.get("design:session-open")!(event, id)
      await mocks.handlers.get("design:session-start")!(event, {
        designSessionId: id, requestId: "first-html-attachment", kind: "agent", firstTurn: true,
        prompt: "制作销售简报", skill: mocks.snapshot!.state.selectedSkill
      })
      const request = mocks.start.mock.lastCall![0]
      expect(request.attachmentImageIds).toEqual([stored.image?.id])
      expect(request.imageDataList).toHaveLength(1)
      expect(request.imageDataList[0].mimeType).toBe("image/png")
      expect(request.imageData).toBe(request.imageDataList[0].base64)
    } finally {
      if (previousHome === undefined) delete process.env.CMB_COWORK_AGENT_HOME
      else process.env.CMB_COWORK_AGENT_HOME = previousHome
    }
  })

  it("respects a cleared skill and empty selections when asking about a text-only prompt", async () => {
    const event = openWindow()
    const id = setSnapshot(null)
    const state = mocks.snapshot!.state
    state.selectedSkill = { name: "旧技能", path: "old/SKILL.md", description: "" }
    state.creationSelection = {
      method: "prompt", workspacePath: mocks.root, designSystemId: null,
      template: { mode: "none", name: null, path: null, html: null },
      requirement: {
        mode: "select", namespaceId: null, pathName: null, requirement: null,
        implementationDetails: [], path: null
      }
    }
    mocks.start.mockReturnValue(mocks.snapshot)
    mocks.handlers.get("design:session-open")!(event, id)
    await mocks.handlers.get("design:session-start")!(event, {
      designSessionId: id, requestId: "cleared", firstTurn: true, kind: "agent",
      prompt: "制作销售简报", skill: null
    })
    expect(mocks.start.mock.lastCall![0]).toMatchObject({ kind: "questions", skill: null })
  })

  async function confirmPending(event: ReturnType<typeof openWindow>, id: string, trigger = "manual") {
    const [request, , { brief }] = mocks.start.mock.lastCall!
    expect(request.kind).toBe("questions")
    expect(brief.status).toBe("pending")
    const state = mocks.snapshot!.state
    state.brief = brief
    state.selectedSkill = null
    state.attachedImage = null
    state.attachedFiles = null
    state.questions = [{ id: "scope", label: "范围", type: "text" }]
    state.answers = { scope: "日报" }
    const command = {
      sessionId: id, requestId: "confirm", expectedBriefId: brief.id,
      expectedBriefRevision: brief.revision, skip: trigger !== "manual"
    }
    if (trigger === "automatic") await mocks.deps!.continueBrief!(command)
    else await mocks.handlers.get("design:session-confirm-brief")!(event, command)
    expect(mocks.start.mock.lastCall![0].prompt).toContain("范围：日报")
  }

  it.each(["design system", "code", "file", "webpage"] as const)(
    "clarifies a first-turn %s reference before using it for generation",
    async (source) => {
      const event = openWindow()
      const id = setSnapshot(null)
      const state = mocks.snapshot!.state
      const text = "制作销售报表"
      const content = source === "code" ? "export const title = '销售'" : "直接生成筛选项"
      if (source === "design system") state.selectedDesignSystemId = "neutral-modern"
      if (source === "code") state.codeContext = [{ filename: "page.ts", content }]
      if (source === "file" || source === "webpage") state.attachedFiles = [{
        filename: "需求.md", filePath: "/reference/需求.md", mimeType: "text/markdown",
        content, size: Buffer.byteLength(content), truncated: false,
        sourceUrl: source === "webpage" ? "https://example.com/report" : undefined
      }]
      mocks.start.mockReturnValue(mocks.snapshot)
      mocks.handlers.get("design:session-open")!(event, id)
      await mocks.handlers.get("design:session-start")!(event, {
        designSessionId: id, requestId: "reference", firstTurn: true, kind: "agent",
        cleanUserMsg: text, prompt: source === "design system" ? text : text + "\n" + content
      })
      if (state.attachedFiles) expect(mocks.start.mock.lastCall![2].brief.files).toEqual(state.attachedFiles)
      await confirmPending(event, id)
      const [request] = mocks.start.mock.lastCall!
      expect(request.kind).toBe("agent")
      expect(request.prompt).toContain(source === "design system" ? "ONE canonical design" : content)
    }
  )

  it("preserves the page template through clarification", async () => {
    const event = openWindow()
    const id = setSnapshot(null)
    const html = "<main>报表模板</main>"
    mocks.snapshot!.state.creationSelection = {
      method: "prompt", workspacePath: null, designSystemId: null,
      template: { mode: "select", name: "报表", path: null, html },
      requirement: {
        mode: "none", namespaceId: null, pathName: null, requirement: null,
        implementationDetails: [], path: null
      }
    }
    mocks.start.mockReturnValue(mocks.snapshot)
    mocks.handlers.get("design:session-open")!(event, id)
    await mocks.handlers.get("design:session-start")!(event, {
      designSessionId: id, requestId: "template", firstTurn: true, kind: "agent",
      prompt: "制作销售简报\n" + html, cleanUserMsg: "制作销售简报"
    })
    expect(mocks.start.mock.lastCall![0].prompt).toContain(html)
    await confirmPending(event, id)
    expect(mocks.start.mock.lastCall![0]).toMatchObject({ kind: "agent", prompt: expect.stringContaining(html) })
  })

  it.each(["manual", "skip", "automatic"])(
    "applies a slash template only after clarification (%s)", async (trigger) => {
      const event = openWindow()
      const id = setSnapshot(null)
      const ref = { name: "报表模板", path: "/templates/report/SKILL.md" }
      const template = { ...ref, source: "template" as const }
      mocks.snapshot!.state.selectedSkill = { ...template, description: "报表" }
      mocks.start.mockReturnValue(mocks.snapshot)
      mocks.handlers.get("design:session-open")!(event, id)
      await mocks.handlers.get("design:session-start")!(event, {
        designSessionId: id, requestId: "slash", firstTurn: true, kind: "agent",
        prompt: "制作报表", skill: trigger === "manual" ? ref : template
      })
      expect(mocks.start.mock.lastCall![0].skill).toBeNull()
      await confirmPending(event, id, trigger)
      expect(mocks.start.mock.lastCall![0]).toMatchObject({ kind: "agent", skill: template })
    }
  )

  it.each(["html", "vector"] as const)(
    "keeps the screenshot and answers through clarification in %s",
    async (outputMode) => {
      const event = openWindow()
      const id = setSnapshot(null)
      const image = await sharp({
        create: { width: 4, height: 3, channels: 3, background: "#fff" }
      })
        .jpeg()
        .toBuffer()
      const state = mocks.snapshot!.state
      state.outputMode = outputMode
      state.attachedImage = {
        base64: image.toString("base64"),
        mimeType: "image/jpeg",
        previewUrl: ""
      }
      mocks.start.mockReturnValue(mocks.snapshot)
      mocks.handlers.get("design:session-open")!(event, id)
      await mocks.handlers.get("design:session-start")!(event, {
        designSessionId: id,
        requestId: "screenshot",
        kind: "image",
        firstTurn: true,
        modelId: "custom:vision-alias",
        prompt: "参考这张图"
      })
      expect(mocks.start.mock.lastCall![0]).toMatchObject({
        kind: "questions", imageData: state.attachedImage.base64, mimeType: "image/jpeg"
      })
      await confirmPending(event, id)
      const [request, , transition] = mocks.start.mock.lastCall!
      if (outputMode === "html") {
        expect(request).toMatchObject({ kind: "image", mimeType: "image/jpeg" })
      } else {
        expect(request).toMatchObject({
          kind: "canvas",
          canvasReferences: { image: { mimeType: "image/webp" } }
        })
        expect(
          await sharp(Buffer.from(request.canvasReferences.image.base64, "base64")).metadata()
        ).toMatchObject({ format: "webp", width: 4, height: 3 })
        expect(transition).toMatchObject({
          workspacePath: fs.realpathSync(mocks.root),
          canvasCommit: { baseRevision: null }
        })
      }
    }
  )

  it.each([
    ["html", "manual"],
    ["vector", "manual"],
    ["html", "automatic"],
    ["vector", "automatic"]
  ] as const)("hands a %s brief off via %s confirmation", async (outputMode, trigger) => {
    const event = openWindow()
    const id = setSnapshot(null)
    const state = mocks.snapshot!.state
    state.outputMode = outputMode
    state.brief = {
      id: "brief",
      revision: 1,
      status: "pending",
      prompt: "创建报表",
      userPrompt: "创建报表",
      files: [
        {
          filename: "需求.md",
          filePath: "/reference/需求.md",
          mimeType: "text/markdown",
          content: "支持导出 CSV",
          size: 20,
          truncated: false
        }
      ]
    }
    state.questions = [{ id: "scope", label: "范围", type: "text" }]
    state.answers = { scope: "日报" }
    mocks.start.mockReturnValue(mocks.snapshot)
    mocks.handlers.get("design:session-open")!(event, id)
    const command = {
      sessionId: id,
      requestId: "confirm",
      expectedBriefId: "brief",
      expectedBriefRevision: 1,
      skip: true
    }
    if (trigger === "manual") {
      const confirm = mocks.handlers.get("design:session-confirm-brief")!
      await Promise.all([confirm(event, command), confirm(event, command)])
    } else {
      await mocks.deps?.continueBrief?.(command)
    }
    expect(mocks.start).toHaveBeenCalledOnce()
    const [request, userInitiated, transition] = mocks.start.mock.lastCall!
    expect(userInitiated).toBe(trigger === "manual")
    expect(request.prompt).toContain("范围：日报")
    expect(transition.confirmation).toEqual(command)
    if (outputMode === "vector") {
      expect(request).toMatchObject({
        kind: "canvas",
        canvasReferences: { documents: [{ filename: "需求.md", text: "支持导出 CSV" }] }
      })
      expect(transition.canvasCommit).toMatchObject({ baseRevision: null, revision: 0 })
    } else {
      expect(request.kind).toBe("agent")
      expect(transition.canvasCommit).toBeUndefined()
    }
  })

  it("snapshots an uploaded requirement once for the vector handoff", async () => {
    const event = openWindow()
    const id = setSnapshot(null)
    const state = mocks.snapshot!.state
    state.outputMode = "vector"
    const attachment = {
      filename: "需求.md",
      filePath: "/reference/需求.md",
      mimeType: "text/markdown",
      content: "保留报表筛选",
      size: 18,
      truncated: false
    }
    state.attachedFiles = [attachment]
    state.creationSelection = {
      method: "prompt",
      workspacePath: null,
      template: { mode: "none", name: null, path: null, html: null },
      requirement: {
        mode: "upload",
        namespaceId: null,
        pathName: null,
        requirement: null,
        implementationDetails: [],
        path: attachment.filePath,
        attachment
      },
      designSystemId: null
    }
    mocks.start.mockReturnValue(mocks.snapshot)
    mocks.handlers.get("design:session-open")!(event, id)
    await mocks.handlers.get("design:session-start")!(event, {
      designSessionId: id,
      requestId: "uploaded-brief",
      kind: "questions",
      firstTurn: true,
      prompt: "制作报表"
    })
    await confirmPending(event, id)
    expect(mocks.start.mock.lastCall?.[0].canvasReferences.documents).toEqual([
      { filename: "需求.md", text: "保留报表筛选" }
    ])
  })

  it.each([null, ""])(
    "uses the design workspace and preserves selected requirement context for vector bypass with %j",
    async (workspace) => {
      const event = openWindow()
      const id = setSnapshot(mocks.root)
      mocks.workspaceSetting = fs.mkdtempSync(path.join(os.tmpdir(), "design-brief-workspace-"))
      temporary.push(mocks.workspaceSetting)
      const state = mocks.snapshot!.state
      state.outputMode = "vector"
      state.creationSelection = {
        method: "prompt",
        outputMode: "vector",
        workspacePath: workspace,
        template: { mode: "none", name: null, path: null, html: null },
        requirement: {
          mode: "select",
          namespaceId: "team",
          pathName: "团队",
          requirement: { code: "R1", title: "报表" },
          implementationDetails: [{ code: "T1", title: "支持筛选" }],
          path: null
        },
        designSystemId: null
      }
      mocks.start.mockReturnValue(mocks.snapshot)
      mocks.handlers.get("design:session-open")!(event, id)
      await mocks.handlers.get("design:session-start")!(event, {
        designSessionId: id,
        requestId: "direct",
        kind: "questions",
        firstTurn: true,
        prompt: "直接生成报表"
      })
      const [request, , transition] = mocks.start.mock.lastCall!
      expect(request.kind).toBe("canvas")
      expect(request.canvasReferences.documents).toEqual([
        { filename: "需求摘要.md", text: expect.stringContaining("支持筛选（T1）") }
      ])
      expect(transition.workspacePath).toBe(fs.realpathSync(mocks.root))
    }
  )

  it("stages and commits to the subscribed design workspace", async () => {
    const event = openWindow()
    const sessionId = setSnapshot(mocks.root)
    mocks.handlers.get("design:session-open")!(event, sessionId)
    mocks.workspaceSetting = mocks.root
    const html = path.join(mocks.root, "local.htm")
    fs.writeFileSync(html, "<h1>Local page</h1>")
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [html] })
    const request = { requestId: "local-pick", workspacePath: mocks.root, sessionId }
    const stage = await mocks.handlers.get("design:stage-import-package")!(event, request) as DesignPackageStageResult
    expect(stage).toMatchObject({ success: true, defaultEntryPath: "local.htm" })
    mocks.commitImportedDesign.mockReturnValue({ ...mocks.snapshot, workspacePath: mocks.root })
    const committed = await mocks.handlers.get("design:commit-import-package")!(event, {
      stageId: stage.stageId, entryPath: "local.htm", sessionId, createNew: false, workspacePath: mocks.root
    })
    expect(committed).toMatchObject({ success: true, snapshot: { id: sessionId, workspacePath: mocks.root } })
    expect(mocks.commitImportedDesign).toHaveBeenCalledWith(sessionId,
      expect.objectContaining({ createNew: false, html: "<h1>Local page</h1>", workspacePath: mocks.root }))
    expect(mocks.showOpenDialog).toHaveBeenCalledOnce()
  })

  it("validates package titles before consuming the stage and replays the same command", async () => {
    const event = openWindow()
    setSnapshot(mocks.root)
    mocks.workspaceSetting = mocks.root
    const file = path.join(mocks.root, "  套件.HTML")
    fs.writeFileSync(file, "<h1>Package</h1>")
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const stage = await mocks.handlers.get("design:stage-import-package")!(event, {
      requestId: "local-package", workspaceParentPath: mocks.root
    }) as DesignPackageStageResult
    expect(stage).toMatchObject({ success: true, defaultTitle: "套件" })
    expect(stage).not.toHaveProperty("fileCount")
    mocks.commitImportedDesign.mockReturnValue({ ...mocks.snapshot, workspacePath: mocks.root })
    const commit = mocks.handlers.get("design:commit-import-package")!
    const params = { stageId: stage.stageId, commandId: "confirm", entryPath: stage.defaultEntryPath,
      createNew: true, workspacePath: stage.workspacePath }
    await expect(commit(event, { ...params, title: " " })).resolves.toMatchObject({ success: false, error: expect.stringContaining("设计稿名称") })
    const [first, replay] = await Promise.all([commit(event, params), commit(event, { ...params, title: " 套件 " })])
    expect(first).toMatchObject({ success: true })
    expect(replay).toEqual(first)
    expect(mocks.commitImportedDesign).toHaveBeenCalledExactlyOnceWith(expect.any(String),
      expect.objectContaining({ titleOverride: "套件", artifactMetadata: expect.objectContaining({ title: "套件" }) }))
    await expect(commit(event, { ...params, title: "其他名称" })).resolves.toMatchObject({ success: false, error: expect.stringContaining("参数不同") })
  })

  it("restricts rename to an attached main-frame subscriber", () => {
    const event = openWindow()
    const id = setSnapshot(mocks.root)
    const rename = mocks.handlers.get("design:session-rename")!
    const payload = { id, title: "新名称", expectedTitle: "Local import" }
    expect(() => rename(event, payload)).toThrow("未打开设计会话")
    mocks.handlers.get("design:session-open")!(event, id)
    expect(() => rename({ ...event, senderFrame: {} }, payload)).toThrow("未打开设计会话")
    rename(event, payload)
    expect(mocks.rename).toHaveBeenCalledExactlyOnceWith(payload)
  })

  it("requires the session subscription and prefers its bound workspace over the global setting", async () => {
    const event = openWindow()
    const boundWorkspace = path.join(mocks.root, "bound")
    fs.mkdirSync(boundWorkspace)
    const sessionId = setSnapshot(boundWorkspace)
    mocks.workspaceSetting = mocks.root
    const request = { requestId: "local-pick", workspacePath: mocks.root, sessionId }
    const stage = mocks.handlers.get("design:stage-import-package")!
    await expect(stage(event, request)).resolves.toMatchObject({ success: false, error: "此窗口未打开设计会话" })
    mocks.handlers.get("design:session-open")!(event, sessionId)
    await expect(stage(event, request)).resolves.toMatchObject({ success: false, error: "导入任务工作目录已切换" })
    expect(mocks.showOpenDialog).not.toHaveBeenCalled()
    mocks.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    await expect(stage(event, { ...request, workspacePath: boundWorkspace })).resolves.toMatchObject({ canceled: true })
  })

  it("keeps auto-mode staging questions skill-owned while group-package keeps host gates", () => {
    const root = path.join(mocks.root, "stage-contract")
    const stage = {
      stageId: "stage",
      root,
      routesRoot: path.join(root, "routes"),
      insightRoot: path.join(root, "insight"),
      guideRoot: path.join(root, "guide"),
      deliverablesRoot: path.join(root, "deliverables"),
      runId: "run",
      sessionId: "session"
    }
    const autoPrompt = buildGroupPackageArtifactInstruction(stage, {
      artifactMode: "auto",
      stageMinusOneOwner: "none",
      stageTwoOwner: "skill"
    })
    expect(autoPrompt).toContain("Stage -1 is skill-owned")
    expect(autoPrompt).toContain("Stage 2 is skill-owned")
    expect(autoPrompt).toContain("request_user_input")
    expect(autoPrompt).not.toContain("The host has completed the Stage -1 output-mode question")
    expect(autoPrompt).not.toContain("The host owns Stage 2 page selection")

    const groupPrompt = buildGroupPackageArtifactInstruction(stage, {
      artifactMode: "group-package",
      stageMinusOneOwner: "host",
      stageMinusOneAnswered: true,
      stageMinusOneMode: "insight-only",
      stageTwoOwner: "host"
    })
    expect(groupPrompt).toContain("The normalized output mode is insight-only")
    expect(groupPrompt).not.toContain("{}")
    expect(groupPrompt).not.toContain("Stage -1 is skill-owned")
    expect(groupPrompt).not.toContain("Stage 2 is skill-owned")
  })

  it("normalizes Stage -1 labels and preserves dynamic assets only for kept pages", () => {
    expect(parseDesignStageMinusOneOutputMode({ output_mode: "Insight Only" })).toBe("insight-only")
    expect(parseDesignStageMinusOneOutputMode("Solution Only")).toBe("solution-only")

    const root = path.join(mocks.root, "dynamic-stage")
    const stage = {
      stageId: "stage",
      root,
      routesRoot: path.join(root, "routes"),
      insightRoot: path.join(root, "insight"),
      guideRoot: path.join(root, "guide"),
      deliverablesRoot: path.join(root, "deliverables"),
      runId: "run",
      sessionId: "session"
    }
    fs.mkdirSync(path.join(root, "routes", "page-a", "assets", "icons"), { recursive: true })
    fs.mkdirSync(path.join(root, "routes", "page-a", "chunks"), { recursive: true })
    fs.mkdirSync(path.join(root, "routes", "page-b", "assets"), { recursive: true })
    fs.writeFileSync(path.join(root, "routes", "page-a", "index.html"), "<main>page a</main>")
    fs.writeFileSync(path.join(root, "routes", "page-a", "assets", "icons", "home.svg"), "<svg />")
    fs.writeFileSync(path.join(root, "routes", "page-a", "chunks", "runtime.js"), "export default 1")
    fs.writeFileSync(path.join(root, "routes", "page-b", "index.html"), "<main>page b</main>")
    fs.writeFileSync(path.join(root, "routes", "page-b", "assets", "only-b.json"), "{}")
    fs.mkdirSync(path.join(root, "routes", "assets"), { recursive: true })
    fs.writeFileSync(path.join(root, "routes", "assets", "shared.json"), "{}")
    fs.writeFileSync(path.join(root, "routes", "page-b", "assets", "orphan.svg"), "<svg />")
    const destination = path.join(mocks.root, "dynamic-output")
    copyStagedPackageFiles(stage, destination, new Set(["routes/page-a/index.html"]))
    expect(fs.existsSync(path.join(destination, "routes/page-a/assets/icons/home.svg"))).toBe(true)
    expect(fs.existsSync(path.join(destination, "routes/page-a/chunks/runtime.js"))).toBe(true)
    expect(fs.existsSync(path.join(destination, "routes/page-b/index.html"))).toBe(false)
    expect(fs.existsSync(path.join(destination, "routes/page-b/assets/only-b.json"))).toBe(false)
    expect(fs.existsSync(path.join(destination, "routes/page-b/assets/orphan.svg"))).toBe(false)
  })

  it("stages a non-skill group request without requiring a Stage -1 gate", async () => {
    onTurn = async (turn) => {
      expect(turn.draft).toMatch(/[\\/]routes[\\/]index\.html$/)
      throw new Error("stop after proving non-skill staging")
    }
    await expect(run({ groupPackage: { enabled: true, requestedBy: "explicit" } }, "")).rejects.toThrow(
      "stop after proving non-skill staging"
    )
    expect(turns).toHaveLength(1)
  })

  it("still requires Stage -1 for an explicit group-package skill", async () => {
    const skillPath = path.join(mocks.root, "group-skill", "SKILL.md")
    fs.mkdirSync(path.dirname(skillPath), { recursive: true })
    fs.writeFileSync(skillPath, "---\nname: group-skill\nartifact_mode: group-package\n---\n生成分组页面")

    const events = await run({
      skill: { name: "group-skill", path: skillPath },
      groupPackage: { enabled: true, requestedBy: "skill" }
    }, "")
    expect(events).toContainEqual(expect.objectContaining({
      type: "error",
      error: expect.stringContaining("请先完成 Stage -1 输出模式选择")
    }))
    expect(turns).toHaveLength(0)
  })
})

async function edit(turn: (typeof turns)[number], before: string, after: string) {
  const sandbox = new LocalSandbox({
    rootDir: mocks.root,
    runId: "iteration-test",
    validateFileRead: turn.options.validateFileRead,
    validateFileWrite: turn.options.validateFileWrite,
    onFileMutation: turn.options.onFileMutation
  })
  await sandbox.read(turn.draft, 0, 10)
  expect((await sandbox.edit(turn.draft, before, after)).error).toBeUndefined()
}

async function run(
  overrides: Partial<DesignRunRequest> = {},
  html = baseline,
  state: Partial<TabState> = {}
) {
  mocks.snapshot = {
    id: "ds_iteration",
    workspacePath: mocks.root,
    workspacePolicyVersion: 1,
    state: { html, tweaks: null, artifactRevision: 0, ...state }
  } as DesignSessionSnapshot
  const events: DesignRunEvent[] = []
  await mocks.deps!.execute(
    {
      requestId: "request",
      designSessionId: mocks.snapshot.id,
      kind: "agent",
      isIteration: !!html,
      prompt: "User follow-up instruction: 在原页面上新增导出功能，不要整体重构",
      ...overrides
    },
    "iteration-run",
    (event) => events.push(event),
    mocks.snapshot
  )
  // The IPC handler reports runtime failures as events; fixture assertions must still fail the test.
  if (turnErrors.length) throw turnErrors[0]
  return events
}

async function executeRealPatch(options: PatchExecutorOptions) {
  const actual = await vi.importActual<typeof import("../services/design/patch-executor")>(
    "../services/design/patch-executor"
  )
  return actual.executeDesignPatch(options)
}

function captureModelRequests(questions = false) {
  const bodies: Array<{
    max_tokens?: number
    max_completion_tokens?: number
    messages: Array<{ role: string; content: unknown }>
  }> = []
  vi.stubGlobal("fetch", vi.fn(async (_input, init?: RequestInit) => {
    const body: (typeof bodies)[number] = JSON.parse(String(init?.body))
    bodies.push(body)
    for (const { content } of body.messages) {
      if (!Array.isArray(content) || !content.some((block) => block.type === "image_url")) continue
      if (
        content[0]?.type !== "text" || !content[0]?.text ||
        content.some((block) => block.type === "image_url" && "detail" in block.image_url) ||
        (!questions && (body.max_completion_tokens ?? body.max_tokens) !== modelConfig.maxOutputTokens)
      ) {
        return Response.json({ error: { message: "Unsupported vision request shape" } }, { status: 400 })
      }
    }
    const content = questions
      ? '<question-form>{"questions":[{"id":"scope","type":"text","label":"页面范围"}]}</question-form>'
      : baseline.replace("原页面", "测试".repeat(1400))
    const chunk = { id: "test", object: "chat.completion.chunk", model: "test", created: 1,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }]
    }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" }
    })
  }))
  const images = () => (bodies.at(-1)?.messages ?? []).flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "image_url") : []
  )
  return { bodies, images }
}

async function sendAgentFixture(options: RuntimeOptions, checkpoint: BaseMessage[], allowImages: boolean) {
  const middleware = options.mainMiddleware?.find((entry) => entry.name === "designReferenceImage")
  if (!middleware?.wrapModelCall) throw new Error("Missing screenshot middleware")
  const client = getModelInstance({ ...modelConfig, inputModalities: allowImages ? ["text", "image"] : ["text"] }, undefined, 1)
  await middleware.wrapModelCall({
    model: client,
    messages: checkpoint,
    systemPrompt: "",
    systemMessage: new SystemMessage(""),
    tools: [],
    state: { messages: checkpoint },
    runtime: { writer: vi.fn(), interrupt: vi.fn(), signal: new AbortController().signal }
  }, async ({ messages }) => {
    for await (const chunk of await client.stream(messages)) expect(chunk).toBeDefined()
    return new AIMessage("")
  })
}

it.each(["initial", "stream"] as const)("honors zero HTTP retries on a %s design failure", async phase => {
  const settings = vi.spyOn(storage, "getStoredModelRetrySettings").mockReturnValue({
    maxRetries: 0, statusOverrides: {}, unlimitedTimeoutMinutes: null
  })
  const send = vi.fn(async () => Response.json({ error: { message: "rate limit" } }, { status: 429 }))
  vi.stubGlobal("fetch", send)
  mocks.runtime.mockImplementation(async (options: RuntimeOptions) => ({
    stream: async () => {
      const invoke = () => getModelInstance(modelConfig, options.retryHooks).invoke("hello")
      if (phase === "initial") await invoke()
      return (async function* () {
        await invoke()
        yield ["values", { messages: [new AIMessage("done")] }]
      })()
    }
  }))
  try {
    expect(await run()).toContainEqual(expect.objectContaining({ type: "error" }))
    expect(send).toHaveBeenCalledOnce()
  } finally {
    settings.mockRestore()
  }
})

describe("design screenshot delivery", () => {
  it("sends the screenshot during clarification only within the selected model's image limits", async () => {
    const { images, bodies } = captureModelRequests(true)
    const request = {
      requestId: "visual-brief", designSessionId: "ds_iteration", kind: "questions" as const,
      prompt: "参考这张图", imageData: referenceImageData, mimeType: "image/webp"
    }
    expect(() => mocks.deps!.validateRequest!({ ...request, modelId: "custom:text" }))
      .toThrow("当前模型不支持图片输入")
    const rejected = await run({ ...request, modelId: "custom:text" }, "")
    expect(rejected).toContainEqual(expect.objectContaining({
      type: "error", error: expect.stringContaining("当前模型不支持图片输入")
    }))
    const limited = await run({ ...request, modelId: "custom:limited-vision" }, "")
    expect(limited).toContainEqual(expect.objectContaining({
      type: "error", error: expect.stringContaining("单张图片大小超过")
    }))
    const invalid = await run({ ...request, modelId: "custom:vision-alias", mimeType: "text/html" }, "")
    expect(invalid).toContainEqual(expect.objectContaining({
      type: "error", error: expect.stringContaining("PNG、JPEG 或 WebP")
    }))
    expect(bodies).toHaveLength(0)

    const events = await run({ ...request, modelId: "custom:vision-alias" }, "")
    expect(events).toContainEqual(expect.objectContaining({
      type: "question", question: expect.objectContaining({ id: "scope" })
    }))
    expect(bodies).toHaveLength(1)
    expect(images()).toEqual([{ type: "image_url", image_url: {
      url: `data:image/webp;base64,${referenceImageData}`
    } }])
  })

  it("identifies the selected endpoint after an upstream 400 without retrying or disclosing the response", async () => {
    const fetch = vi.fn(async () => Response.json({
      error: { type: "invalid_request_error", message: `invalid param, echoed image: ${referenceImageData}` }
    }, { status: 400 }))
    vi.stubGlobal("fetch", fetch)

    const events = await run({ kind: "image", imageData: referenceImageData, mimeType: "image/webp",
      prompt: "参照截图", modelId: "custom:vision-alias" }, "")

    const error = events.find((event) => event.type === "error")?.error
    expect(error).toContain("自定义测试模型（test）")
    expect(error).toContain("接口拒绝了图片请求（HTTP 400）")
    expect(error).toContain("点「重试」")
    expect(error).not.toContain(referenceImageData)
    expect(error).not.toContain("invalid param")
    expect(fetch).toHaveBeenCalledOnce()
  })

  it("passes the real direct OpenAI image gate only for an image-capable model", async () => {
    const { bodies, images } = captureModelRequests()
    const request = { kind: "image" as const, imageData: referenceImageData, mimeType: "image/webp", prompt: "参照截图" }
    expect(() => mocks.deps!.validateRequest!({ ...request, requestId: "image", designSessionId: "ds_iteration", modelId: "custom:text" }))
      .toThrow("当前模型不支持图片输入")
    const rejected = await run({ ...request, modelId: "custom:text" }, "")
    expect(rejected).toContainEqual(expect.objectContaining({ type: "error", error: expect.stringContaining("当前模型不支持图片输入") }))
    expect(bodies).toHaveLength(0)

    const accepted = await run({ ...request, modelId: "custom:vision-alias" }, "")
    expect(accepted).toContainEqual(expect.objectContaining({ type: "done" }))
    expect(bodies).toHaveLength(1)
    expect(images()).toEqual([{ type: "image_url", image_url: {
      url: `data:image/webp;base64,${referenceImageData}`
    } }])
    const abort = vi.spyOn(AbortController.prototype, "abort")
    try {
      mocks.handlers.get("design:cancel")!(undefined, "iteration-run")
      expect(abort).not.toHaveBeenCalled()
    } finally {
      abort.mockRestore()
    }
  })

  it("sends only the current agent screenshot and keeps checkpoint messages text-only", async () => {
    const { bodies, images } = captureModelRequests()
    const oldImage = { type: "image_url", image_url: { url: "data:image/png;base64,b2xk" } }
    const history: BaseMessage[] = [new HumanMessage([oldImage]), new HumanMessage([
      { type: "text", text: "保留旧要求" }, oldImage
    ])]
    onTurn = async (turn) => {
      expect(turn.options.modelId).toBe("custom:vision-id")
      const current = new HumanMessage(turn.message)
      for (const checkpoint of [[...history, current], [current]]) {
        await sendAgentFixture(turn.options, checkpoint, true)
        expect(images()).toHaveLength(1)
        expect(images()[0].image_url.url).toMatch(/^data:image\/webp;base64,/)
      }
      expect(bodies[0].messages).toContainEqual(expect.objectContaining({ content: "[历史参考截图已省略]" }))
      expect(bodies[0].messages).toContainEqual(expect.objectContaining({ content: "保留旧要求" }))
      expect(history[0].content).toEqual([oldImage])
      expect(typeof current.content).toBe("string")
      history.push(current)
      await edit(turn, "原页面", "新页面")
    }
    for (let turn = 0; turn < 4; turn++) {
      const result = await run({ modelId: "custom:vision-alias", imageData: referenceImageData, mimeType: "image/webp" })
      expect(result).toContainEqual(expect.objectContaining({ type: "done" }))
    }
    onTurn = async (turn) => {
      expect(turn.options.modelId).toBe("custom:text")
      await sendAgentFixture(turn.options, [...history, new HumanMessage(turn.message)], false)
      expect(images()).toHaveLength(0)
      await edit(turn, "原页面", "仅修改文字")
    }
    expect(await run({ modelId: "custom:text" })).toContainEqual(expect.objectContaining({ type: "done" }))
  })

  it("keeps the current screenshot in fresh artifact recovery but omits it for browser validation repair", async () => {
    const { images } = captureModelRequests()
    mocks.validate.mockResolvedValueOnce({ ok: false, issues: [{ type: "interaction", message: "测试按钮需要修复" }] })
    const imageCounts: number[] = []
    onTurn = async (turn) => {
      await sendAgentFixture(turn.options, [new HumanMessage(turn.message)], true)
      imageCounts.push(images().length)
      if (turn.options.threadId.endsWith("_artifact_recovery_1")) await edit(turn, "原页面", "恢复页面")
      if (turn.options.threadId.endsWith("_repair_1")) await edit(turn, "恢复页面", "已修复页面")
    }
    const result = await run({ modelId: "custom:vision-alias", imageData: referenceImageData, mimeType: "image/webp" })
    expect(result).toContainEqual(expect.objectContaining({ type: "done", html: expect.stringContaining("已修复页面") }))
    expect(imageCounts.slice(0, -1).every((count) => count === 1)).toBe(true)
    expect(turns.some(({ options }) => options.threadId.includes("_artifact_recovery_"))).toBe(true)
    expect(turns.at(-1)?.options.threadId).toMatch(/_repair_\d+$/)
    expect(imageCounts.at(-1)).toBe(0)
  })
})

describe("existing page generation", () => {
  it("shows the model's candidate summary before local patch validation", async () => {
    mocks.patch.mockImplementationOnce(async (options: PatchExecutorOptions) => {
      options.onProposal!("将标题字号调整为 24px")
      options.status({ phase: "validating", message: "正在校验局部修改与页面交互" })
      return { candidate: { html: baseline, patch: { summary: "将标题字号调整为 24px" } } }
    })
    const events = await run({
      kind: "patch",
      patch: { targets: [], variationId: null, artifactRevision: 0 }
    })
    const responseIndex = events.findIndex((event) => event.type === "token")
    expect(events[responseIndex]).toMatchObject({ token: "候选修改：将标题字号调整为 24px\n" })
    expect(events[responseIndex].displayText).not.toBe(false)
    expect(responseIndex).toBeLessThan(events.findIndex((event) => event.patchStatus?.phase === "validating"))
    expect(events.some((event) => event.type === "done")).toBe(true)
  })

  it("edits a restored page through the sandbox without loading creation guidance", async () => {
    onTurn = async (turn) => {
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
      expect(turn.options.baseSystemPrompt).toContain("editing the user's existing")
      expect(turn.options.blockedToolNames).toEqual(
        expect.arrayContaining(["write_file", "execute", "code_exec"])
      )
      expect(
        turn.options.validateFileWrite!(path.join(mocks.root, "other.html"), edited)
      ).toContain("仅修改当前页面草稿")
      expect(turn.message).not.toContain("small closed scaffold")
      await edit(
        turn,
        '<button id="export">',
        '<button id="export" onclick="window.exported=true">'
      )
    }
    const events = await run({}, baseline, {
      sourceInfo: { kind: "import_url", label: "原页面", detail: "https://example.com/original" }
    })
    expect(turns).toHaveLength(1)
    expect(events.find((event) => event.type === "done")?.html).toBe(edited)
    expect(
      fs.readFileSync(
        path.join(mocks.root, ".cmb-design/ds_iteration_design-main/index.html"),
        "utf8"
      )
    ).toContain("window.originalBehavior=true")
  })

  it("keeps the same editing contract when a local patch needs new behavior", async () => {
    mocks.patch.mockRejectedValue(new DesignPatchScopeError("需要新增业务行为"))
    onTurn = (turn) => edit(turn, "导出</button>", "导出报表</button>")
    const events = await run({
      kind: "patch",
      patch: { targets: [], variationId: null, artifactRevision: 0 }
    })
    expect(events.some((event) => event.patchStatus?.phase === "expanding")).toBe(true)
    expect(turns[0].options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
    expect(events.some((event) => event.type === "done")).toBe(true)
  })

  it("falls back to full editing for runtime-only annotation targets while retaining the notes", async () => {
    mocks.patch.mockImplementationOnce(executeRealPatch)
    const html = baseline.replace(
      "window.originalBehavior=true",
      `window.originalBehavior=true;document.querySelector("main").insertAdjacentHTML("beforeend", '<button class="example-question">联动代发是什么？</button>')`
    )
    const prompt = "用户通过 Comment 模式标注：[1] 元素 button.example-question（联动代发是什么？；坐标 x:1250,y:700）：示例问改成 popup"
    onTurn = async (turn) => {
      expect(turn.message).toContain(prompt)
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(html)
      await edit(turn, "导出</button>", "导出报表</button>")
    }
    const events = await run({
      kind: "patch",
      prompt,
      patch: {
        targets: [{ artifactRevision: 0, selector: "button.example-question", tagName: "button", text: "联动代发是什么？", instruction: "示例问改成 popup" }],
        variationId: null,
        artifactRevision: 0
      }
    }, html)
    expect(turns).toHaveLength(1)
    expect(events.some((event) => event.patchStatus?.phase === "expanding")).toBe(true)
    expect(events.find((event) => event.type === "patch_metrics")?.patchMetrics).toMatchObject({ modelCalls: 0 })
    expect(events.some((event) => event.type === "error")).toBe(false)
    expect(events.find((event) => event.type === "done")?.html).toBe(
      html.replace("导出</button>", "导出报表</button>")
    )
  })

  it.each<{
    name: string
    patch: NonNullable<DesignRunRequest["patch"]>
    html?: string
    message: string
  }>([
    { name: "stale requests", patch: { artifactRevision: 1, variationId: null, targets: [] }, message: "设计版本已更新" },
    { name: "stale annotations", patch: { artifactRevision: 0, variationId: null, targets: [{ artifactRevision: 1, selector: "#export" }] }, message: "标记属于旧版本" },
    { name: "wrong variations", patch: { artifactRevision: 0, variationId: "a", targets: [{ selector: "#export" }] }, message: "目标" },
    { name: "ambiguous targets", patch: { artifactRevision: 0, variationId: null, targets: [{ tagName: "button", text: "导出" }] }, html: baseline.replace("</main>", "<button>导出</button></main>"), message: "目标不唯一" },
    { name: "missing anchors", patch: { artifactRevision: 0, variationId: null, targets: [{}] }, message: "无法定位该标记" }
  ])("does not fall back to full editing for $name", async ({ patch, html, message }) => {
    mocks.patch.mockImplementationOnce(executeRealPatch)
    await expect(run({ kind: "patch", patch }, html)).rejects.toThrow(message)
    mocks.patch.mockImplementationOnce(executeRealPatch)
    await expect(run({
      kind: "patch",
      patch: { ...patch, targets: [{ tagName: "button", text: "运行时示例问" }, ...patch.targets] }
    }, html)).rejects.toThrow(message)
    expect(mocks.runtime).not.toHaveBeenCalled()
  })

  it("continues exhausted layout repairs with the original feature request and responsive guidance", async () => {
    const issue = "修改产生横向溢出：parent:controls（视口 390px；父容器 module 宽 82px）"
    mocks.patch.mockRejectedValue(new DesignPatchLayoutScopeError([issue]))
    onTurn = async (turn) => {
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      expect(turn.message).toContain("在原页面上新增导出功能，不要整体重构")
      expect(turn.message).toContain(issue)
      expect(turn.message).toContain("自动换行、扩大可用宽度并让高度随内容增长")
      expect(turn.message).toContain("仅调整相关模块及必要的父容器布局")
      await edit(turn, "导出</button>", "导出报表</button>")
    }
    const events = await run({
      kind: "patch",
      patch: { targets: [], variationId: null, artifactRevision: 0 }
    })
    expect(turns).toHaveLength(1)
    expect(turns[0].options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
    expect(events.some((event) => event.patchStatus?.phase === "expanding")).toBe(true)
    expect(events.some((event) => event.type === "error")).toBe(false)
    expect(events.find((event) => event.type === "done")?.html).toBe(
      baseline.replace("导出</button>", "导出报表</button>")
    )
  })

  it("never accepts a seeded but unedited page and preserves the editing contract on recovery", async () => {
    // Returning replacement HTML in chat must not bypass edits to the working file.
    replyText = baseline.replace("原页面", "聊天中重新生成的页面")
    const events = await run()
    expect(events.some((event) => event.type === "done")).toBe(false)
    expect(mocks.validate).not.toHaveBeenCalled()
    const recovery = turns.filter((turn) => turn.message.includes("[Artifact edit recovery]"))
    expect(recovery).toHaveLength(2)
    expect(new Set(recovery.map((turn) => turn.draft)).size).toBe(2)
    for (const turn of turns) {
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      expect(turn.message).not.toContain("Create it with write_file")
    }
  })

  it("seeds from a source file when no inline HTML is supplied", async () => {
    const source = path.join(mocks.root, "imported.html")
    fs.writeFileSync(source, baseline)
    onTurn = async (turn) => {
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      await edit(turn, "导出</button>", "导出报表</button>")
    }
    const events = await run({ isIteration: true, sourceArtifactPath: source }, "")
    expect(events.find((event) => event.type === "done")?.html).toBe(
      baseline.replace("导出</button>", "导出报表</button>")
    )
    expect(fs.readFileSync(source, "utf8")).toBe(baseline)
  })

  it("rejects tracked writes that leave a file-only source unchanged", async () => {
    const source = path.join(mocks.root, "imported.html")
    fs.writeFileSync(source, baseline)
    onTurn = (turn) => edit(turn, "</html>", "</html>\n")
    const events = await run({ isIteration: true, sourceArtifactPath: source }, "")
    expect(events.some((event) => event.type === "done")).toBe(false)
    expect(mocks.validate).not.toHaveBeenCalled()
    expect(events.some((event) => event.type === "error")).toBe(true)
  })

  it("finishes an interrupted edit in the same draft while retaining the latest changes", async () => {
    const partial = baseline.replace("<body>", '<body data-design-build="building">')
    onTurn = async (turn) => {
      if (turns.length === 1) await edit(turn, "<body>", '<body data-design-build="building">')
      else {
        expect(fs.readFileSync(turn.draft, "utf8")).toBe(partial)
        expect(turn.draft).toBe(turns[0].draft)
        expect(turn.message).toContain("Edit this file in place")
        await edit(turn, ' data-design-build="building"', ' data-export-enabled="true"')
      }
    }
    const events = await run()
    expect(turns).toHaveLength(2)
    expect(events.some((event) => event.type === "done")).toBe(true)
  })

  it("permits an explicitly requested redesign through the existing working file", async () => {
    onTurn = (turn) => edit(turn, "margin:12px", "margin:32px")
    const events = await run({ prompt: "请重新设计整体布局，加大页面留白" })
    expect(turns[0].options.extraSystemPrompt).toContain(
      "only when the user explicitly requests it"
    )
    expect(events.find((event) => event.type === "done")?.html).toContain("margin:32px")
  })

  it("retains scaffold creation for a new page", async () => {
    onTurn = async (turn) => {
      expect(fs.existsSync(turn.draft)).toBe(false)
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_CREATION_SYSTEM_PROMPT)
      expect(turn.options.blockedToolNames).not.toContain("write_file")
      expect(turn.options.validateFileWrite!(turn.draft, baseline)).toBeUndefined()
      fs.writeFileSync(turn.draft, baseline)
      turn.options.onFileMutation!(turn.draft, "write")
    }
    expect((await run({ prompt: "创建一个页面" }, "")).some((event) => event.type === "done")).toBe(
      true
    )
  })

  it("instructs the design agent to use the selected skill's interactive questions", async () => {
    const skill = { name: "销售报表", path: path.join(mocks.root, "SKILL.md") }
    fs.writeFileSync(skill.path, "先询问页面布局，默认双栏。")
    onTurn = async (turn) => {
      expect(turn.options.allowedSkillNames).toEqual([skill.name])
      expect(turn.options.extraSystemPrompt).toContain("call request_user_input")
      expect(turn.message).toContain(skill.path)
      fs.writeFileSync(turn.draft, baseline)
      turn.options.onFileMutation!(turn.draft, "write")
    }
    const events = await run({ prompt: "设计销售看板", skill }, "")
    expect(turns).toHaveLength(1)
    expect(events).toContainEqual(expect.objectContaining({ type: "done" }))
  })

  it("creates a new design from reference inputs without seeding or freezing the reference page", async () => {
    const referenceFile = path.join(mocks.root, "reference.html")
    fs.writeFileSync(referenceFile, baseline)
    const generated = baseline.replace("margin:12px", "margin:48px").replace("原页面", "新产品设计")
    onTurn = async (turn) => {
      expect(fs.existsSync(turn.draft)).toBe(false)
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_CREATION_SYSTEM_PROMPT)
      expect(turn.options.extraSystemPrompt).toContain("not an existing canvas to edit or preserve")
      expect(turn.options.blockedToolNames).not.toContain("write_file")
      expect(turn.options.validateFileWrite!(turn.draft, generated)).toBeUndefined()
      fs.writeFileSync(turn.draft, generated)
      turn.options.onFileMutation!(turn.draft, "write")
    }
    const events = await run(
      {
        prompt: `参考此页面制作新的产品介绍，可以调整布局和风格。\n参考页面：${referenceFile}\n${baseline}`
      },
      "",
      {
        attachedFiles: [
          {
            filename: "reference.html",
            filePath: referenceFile,
            sourceUrl: "https://example.com/reference",
            content: baseline,
            mimeType: "text/html",
            size: Buffer.byteLength(baseline),
            truncated: false
          }
        ]
      }
    )
    expect(events.find((event) => event.type === "done")?.html).toBe(generated)
    expect(fs.readFileSync(referenceFile, "utf8")).toBe(baseline)
  })

  it("uses the user's own canvas as the baseline when adding a page reference to an existing design", async () => {
    const reference = baseline.replace("原页面", "参考页面").replace("margin:12px", "margin:64px")
    const referenceFile = path.join(mocks.root, "reference.html")
    fs.writeFileSync(referenceFile, reference)
    onTurn = async (turn) => {
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
      expect(turn.options.extraSystemPrompt).toContain(
        "Attached reference pages are read-only guidance"
      )
      expect(turn.message).toContain(reference)
      expect(turn.options.validateFileWrite!(referenceFile, edited)).toContain("仅修改当前页面草稿")
      await edit(turn, "导出</button>", "导出报表</button>")
    }
    const events = await run(
      { prompt: `参考页面的导出入口，给我的当前页面添加导出功能，保留当前风格。\n${reference}` },
      baseline,
      {
        attachedFiles: [
          {
            filename: "reference.html",
            filePath: referenceFile,
            sourceUrl: "https://example.com/reference",
            content: reference,
            mimeType: "text/html",
            size: Buffer.byteLength(reference),
            truncated: false
          }
        ]
      }
    )
    expect(events.find((event) => event.type === "done")?.html).toBe(
      baseline.replace("导出</button>", "导出报表</button>")
    )
    expect(fs.readFileSync(referenceFile, "utf8")).toBe(reference)
  })
})

it("sends only host metadata on a text model through patch, fallback and validation repair", async () => {
  const { importDesignPageAssets } = await import("../services/design/page-assets")
  const { resolveDesignArtifactLayout } = await import("../services/design/design-package")
  const { default: sharp } = await import("sharp")
  const layout = resolveDesignArtifactLayout({ sessionId: "ds_iteration", fallbackRootDir: mocks.root })
  fs.mkdirSync(layout.artifactDir, { recursive: true })
  fs.writeFileSync(layout.entryFilePath, baseline)
  const file = path.join(mocks.root, "品牌图.png")
  const bytes = await sharp({ create: { width: 4, height: 3, channels: 3, background: "blue" } }).png().toBuffer()
  fs.writeFileSync(file, bytes)
  const [asset] = await importDesignPageAssets(layout, [file])
  const raster = path.resolve(layout.packageRoot, asset.relativeSrc)
  const wire = captureModelRequests()
  mocks.patch.mockImplementationOnce(async (options: PatchExecutorOptions) => {
    expect(options.pageAssets).toEqual([expect.objectContaining({ filename: "品牌图.png", relativeSrc: asset.relativeSrc, role: "brand-logo", bytes: bytes.length })])
    await options.complete([{ role: "user", content: JSON.stringify(options.pageAssets) }], options.signal)
    throw new DesignPatchScopeError("需要完整改稿")
  })
  mocks.validate.mockResolvedValueOnce({ ok: false, issues: [{ type: "structure", message: "fixture repair" }] })
  const placement = `<img src="${asset.relativeSrc}" alt="标志">`
  onTurn = async (turn) => {
    expect(turn.options.allowedToolNames).toEqual(["read_file", "edit_file"])
    expect(turn.options.disableMcpTools).toBe(true)
    expect(turn.options.disableSubagents).toBe(true)
    expect(turn.options.extraSystemPrompt).toContain(asset.relativeSrc)
    const sandbox = new LocalSandbox({ rootDir: mocks.root, runId: "page-asset-runtime", validateFileRead: turn.options.validateFileRead })
    expect(await sandbox.read(raster)).toContain("Access denied")
    await sendAgentFixture(turn.options, [new HumanMessage(turn.options.extraSystemPrompt + "\n" + turn.message)], false)
    if (turn.options.threadId.includes("_repair_")) {
      await edit(turn, '<h1>原页面</h1>', '<h1>已修复页面</h1>')
    } else {
      await edit(turn, '<h1>原页面</h1>', `<h1>原页面</h1>${placement}`)
    }
  }
  const events = await run({ kind: "patch", modelId: "text-model", pageAssetIds: [asset.assetId],
    pageAssetNotes: { [asset.assetId]: { role: "brand-logo" } },
    patch: { targets: [{ selector: "#export" }], variationId: null, artifactRevision: 0 } }, baseline, { artifactPath: layout.entryFilePath })
  expect(events).toContainEqual(expect.objectContaining({ type: "done", html: expect.stringContaining(placement),
    patchResult: expect.objectContaining({ assetBackedPreview: true, fullEdit: true }) }))
  expect(turns.some(({ options }) => options.threadId.includes("_repair_"))).toBe(true)
  expect(wire.bodies.length).toBeGreaterThanOrEqual(3)
  for (const body of wire.bodies) {
    expect(JSON.stringify(body)).toContain(asset.relativeSrc)
    expect(JSON.stringify(body)).not.toContain(bytes.toString("base64"))
    expect(JSON.stringify(body)).not.toContain('"image_url"')
  }
  expect(fs.readFileSync(layout.entryFilePath, "utf8")).toBe(baseline)
})

describe("design session export", () => {
  function openExportWindow() {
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

  it("writes a design conversation ZIP and uses the save dialog contract", async () => {
    const { event } = openExportWindow()
    const output = path.join(mocks.root, "conversation.zip")
    mocks.snapshot = exportSnapshot("ds_export", "首页:销售")
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output })
    const handler = mocks.handlers.get("design:session-export")!

    await expect(handler(event, "ds_export")).resolves.toEqual({ success: true, filePath: output })
    expect(mocks.showSaveDialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: "导出会话",
        defaultPath: expect.stringContaining("首页-销售-session-"),
        filters: [{ name: "Zip Archive", extensions: ["zip"] }]
      })
    )
    const zip = new AdmZip(output)
    expect(zip.getEntries().map((entry) => entry.entryName).sort()).toEqual([
      "raw_api_call.json",
      "session.json",
      "session.md"
    ])
    expect(JSON.parse(zip.readAsText(zip.getEntry("session.json")!))).toMatchObject({
      mode: "design",
      thread: { threadId: "ds_export", title: "首页:销售" }
    })
  })

  it("silently returns canceled when the native save dialog is canceled", async () => {
    const { event } = openExportWindow()
    mocks.snapshot = exportSnapshot()
    mocks.showSaveDialog.mockResolvedValue({ canceled: true })
    await expect(mocks.handlers.get("design:session-export")!(event, "ds_export")).resolves.toEqual({
      success: false,
      canceled: true
    })
  })

  it("returns explicit errors for missing and empty sessions", async () => {
    const { event } = openExportWindow()
    mocks.snapshot = null
    await expect(mocks.handlers.get("design:session-export")!(event, "missing")).resolves.toMatchObject({
      success: false,
      error: "设计会话不存在"
    })

    mocks.snapshot = exportSnapshot()
    mocks.snapshot.state.messages = []
    await expect(mocks.handlers.get("design:session-export")!(event, "ds_export")).resolves.toMatchObject({
      success: false,
      error: "暂无可导出的消息"
    })
    expect(mocks.showSaveDialog).not.toHaveBeenCalled()
  })

  it("uses a focused window when the sender window disappears before the dialog", async () => {
    const { event, owner } = openExportWindow()
    mocks.fromWebContents.mockReset().mockReturnValueOnce(owner).mockReturnValueOnce(null).mockReturnValue(owner)
    mocks.getFocusedWindow.mockReturnValue(owner)
    mocks.snapshot = exportSnapshot()
    mocks.showSaveDialog.mockResolvedValue({ canceled: true })
    await expect(mocks.handlers.get("design:session-export")!(event, "ds_export")).resolves.toEqual({
      success: false,
      canceled: true
    })
    expect(mocks.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ webContents: event.sender }), expect.anything())
  })

  it.each([
    ["active run", { activeRunId: "run-1" }],
    ["generating", { state: { ...createDesignState(), generationState: "generating" } }],
    ["asking", { state: { ...createDesignState(), generationState: "asking" } }],
    ["approval", { meta: { id: "ds_export", title: "设计会话", createdAt: 1, updatedAt: 2, generationState: "waiting_approval" } }],
    ["user input", { state: { ...createDesignState(), pendingUserInput: { requestId: "r" } } }],
    ["streaming message", { state: { ...createDesignState(), messages: [{ role: "assistant", content: "", isStreaming: true }] } }],
    ["active goal", { goal: { state: { status: "active" } } }]
  ] as const)("rejects %s sessions before opening the save dialog", async (_label, patch) => {
    const { event } = openExportWindow()
    const base = exportSnapshot()
    mocks.snapshot = { ...base, ...patch } as DesignSessionSnapshot
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.join(mocks.root, "blocked.zip") })
    await expect(mocks.handlers.get("design:session-export")!(event, "ds_export")).resolves.toMatchObject({
      success: false,
      error: "运行中，无法导出"
    })
    expect(mocks.showSaveDialog).not.toHaveBeenCalled()
  })

  it("allows questions_ready and rechecks after the save dialog", async () => {
    const { event } = openExportWindow()
    const ready = exportSnapshot()
    ready.state.generationState = "questions_ready"
    mocks.snapshot = ready
    const output = path.join(mocks.root, "race.zip")
    mocks.showSaveDialog.mockImplementation(async () => {
      mocks.snapshot = { ...ready, activeRunId: "run-started-after-dialog" }
      return { canceled: false, filePath: output }
    })
    await expect(mocks.handlers.get("design:session-export")!(event, "ds_export")).resolves.toMatchObject({
      success: false,
      error: "运行中，无法导出"
    })
    expect(fs.existsSync(output)).toBe(false)
  })
})
