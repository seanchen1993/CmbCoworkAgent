import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { transformSync } from "esbuild"
import sharp from "sharp"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { AttachmentFileSelectionResult } from "../../shared/file-attachment"

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>

vi.mock("../chat-image-worker?nodeWorker", () => ({
  default(options: WorkerOptions) {
    const file = fileURLToPath(new URL("../chat-image-worker.ts", import.meta.url))
    const code = transformSync(readFileSync(file, "utf8"), { loader: "ts", format: "cjs" }).code
    const load = `require("module").createRequire(${JSON.stringify(file)})`
    return new Worker(`(function(require) {${code}})(${load})`, { ...options, eval: true })
  }
}))

const mocks = vi.hoisted(() => {
  const settingsMap = new Map<string, unknown>()
  const threads = new Map<string, { thread_id: string; created_at: number; metadata: string }>()
  const handlers = new Map<string, Handler>()
  const senderListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const showOpenDialog = vi.fn()
  const startWatching = vi.fn(async () => "started" as const)
  const isWorkspacePinnedForThread = vi.fn(async () => false)
  const onDirectoryGrantCommitCheck = vi.fn()
  const defaultMutateLatestThreadMetadata = (
    id: string,
    fn: (current: Record<string, unknown>) => void
  ) => {
    const row = threads.get(id)
    if (!row) return
    const next = row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : {}
    fn(next)
    row.metadata = JSON.stringify(next)
  }
  const mutateLatestThreadMetadata = vi.fn(defaultMutateLatestThreadMetadata)
  let homeDir = ""
  const mainFrame = { url: "file:///app/index.html" }
  const sender = {
    id: 777,
    isDestroyed: () => false,
    mainFrame,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = senderListeners.get(event) ?? []
      list.push(listener)
      senderListeners.set(event, list)
    },
    once: () => undefined,
    getURL: () => "file:///app/index.html"
  }
  const mainWindow = {
    isDestroyed: () => false,
    webContents: sender
  }
  return {
    settingsMap,
    threads,
    handlers,
    senderListeners,
    showOpenDialog,
    startWatching,
    isWorkspacePinnedForThread,
    onDirectoryGrantCommitCheck,
    mutateLatestThreadMetadata,
    defaultMutateLatestThreadMetadata,
    mainFrame,
    sender,
    mainWindow,
    setHomeDir: (dir: string) => {
      homeDir = dir
    },
    getHomeDir: () => homeDir
  }
})

vi.mock("electron", () => ({
  app: {
    getPath: () => join(mocks.getHomeDir() || tmpdir(), "userData"),
    getName: () => "cmb-test",
    getVersion: () => "0.0.0"
  },
  BrowserWindow: {
    getAllWindows: () => [mocks.mainWindow],
    fromWebContents: () => mocks.mainWindow
  },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  ipcMain: { handle: () => undefined, on: () => undefined }
}))

vi.mock("electron-store", () => ({
  default: class MockStore {
    get(key: string, fallback?: unknown) {
      return mocks.settingsMap.has(key) ? mocks.settingsMap.get(key) : fallback
    }
    set(key: string, value: unknown) {
      mocks.settingsMap.set(key, value)
    }
    delete(key: string) {
      mocks.settingsMap.delete(key)
    }
  }
}))

vi.mock("../storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage")>()),
  getOpenworkDir: () => join(mocks.getHomeDir() || tmpdir(), ".cmbcoworkagent"),
  getWindowsSandboxMode: () => "none",
  getCustomModelPublicConfigById: () => null,
  getCustomModelPublicConfigs: () => [],
  getGoalSettings: () => ({}),
  setCustomModelConfig: () => undefined,
  setGoalSettings: () => undefined,
  upsertCustomModelConfig: () => undefined,
  deleteCustomModelConfig: () => undefined,
  upsertUserInfoConfig: () => undefined,
  getUserInfo: () => ({}),
  getStoredDefaultModelId: () => "",
  getGlobalRoutingMode: () => "auto"
}))

vi.mock("../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db")>()),
  getDb: () => ({ exec: () => [] }),
  getPersistedThreadWorkspaceBindings: () => [],
  getThreadCore: (id: string) => mocks.threads.get(id) ?? null
}))

vi.mock("../services/thread-metadata", () => ({
  parseThreadMetadata: (raw?: string | null) => {
    try {
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  },
  mutateLatestThreadMetadata: mocks.mutateLatestThreadMetadata
}))

vi.mock("../services/renderer-file-read-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/renderer-file-read-auth")>()
  return {
    ...actual,
    recordDurableRendererApprovedDirectory: (
      dirPath: string,
      options?: { grantStorePath?: string; subpath?: string; assertBeforeCommit?: () => void }
    ) =>
      actual.recordDurableRendererApprovedDirectory(dirPath, {
        ...options,
        assertBeforeCommit: () => {
          mocks.onDirectoryGrantCommitCheck()
          options?.assertBeforeCommit?.()
        }
      })
  }
})

vi.mock("../services/workspace-watcher", () => ({
  recordWorkspaceDirectorySnapshotSet: () => undefined,
  setActiveWatchedThread: () => undefined,
  startWatching: mocks.startWatching,
  stopWatching: () => undefined
}))

vi.mock("../agent/workflow/run-manager", () => ({
  workflowRunManager: {
    isActive: () => false,
    isWorkspacePinnedForThread: mocks.isWorkspacePinnedForThread,
    findPendingNotificationAsync: async () => null,
    withThreadTransitionLease: async (_id: string, fn: () => Promise<void>) => fn()
  }
}))

vi.mock("./thread-run-mutation-lock", () => ({
  withThreadRunMutationLock: async (_id: string, fn: () => Promise<void>) => fn()
}))

vi.mock("../services/thread-conversation-presence", () => ({
  readThreadConversationPresenceForMutation: async () => "empty"
}))

vi.mock("./agent", () => ({
  forgetCoordinatorThreadState: () => undefined,
  getActiveAgentRunSettlement: () => undefined,
  hasActiveAgentRun: () => false
}))

vi.mock("../agent/coordinator-worker-manager", () => ({
  coordinatorWorkerManager: {
    hasUnsettledWorkersForThread: () => false,
    setWorkerApprovalProbe: () => undefined,
    restoreWorkersForThread: async () => undefined,
    readWorkers: () => [],
    waitForWorkerCleanup: async () => undefined,
    forgetThreadAndDeleteArtifacts: async () => undefined
  },
  deleteCoordinatorWorkerArtifacts: async () => undefined
}))

vi.mock("../agent/local-sandbox", () => ({
  LocalSandbox: {
    hasActiveBackgroundTasks: () => false
  }
}))

let tempHome = ""
const prevHome = process.env.HOME
const prevCmbHome = process.env.CMB_COWORK_AGENT_HOME

describe("workspace:select races and file:reauthorize-path IPC", () => {
  beforeAll(async () => {
    tempHome = mkdtempSync(join(tmpdir(), "cmb-ws-race-"))
    mocks.setHomeDir(tempHome)
    process.env.HOME = tempHome
    process.env.CMB_COWORK_AGENT_HOME = join(tempHome, ".cmbcoworkagent")
    const { trackChatDocumentNavigation } = await import("./chat-attachment-window")
    trackChatDocumentNavigation(mocks.sender as never)
    const { registerModelHandlers } = await import("./models")
    registerModelHandlers(
      {
        handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler),
        on: () => undefined
      } as never,
      () => mocks.mainWindow as never
    )
  })

  afterAll(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevCmbHome === undefined) delete process.env.CMB_COWORK_AGENT_HOME
    else process.env.CMB_COWORK_AGENT_HOME = prevCmbHome
    if (tempHome && existsSync(tempHome)) {
      rmSync(tempHome, { recursive: true, force: true })
    }
  })

  beforeEach(() => {
    mocks.settingsMap.clear()
    mocks.threads.clear()
    mocks.showOpenDialog.mockReset()
    mocks.startWatching.mockReset()
    mocks.startWatching.mockImplementation(async () => "started" as const)
    mocks.isWorkspacePinnedForThread.mockReset()
    mocks.isWorkspacePinnedForThread.mockImplementation(async () => false)
    mocks.onDirectoryGrantCommitCheck.mockReset()
    mocks.mutateLatestThreadMetadata.mockReset()
    mocks.mutateLatestThreadMetadata.mockImplementation(mocks.defaultMutateLatestThreadMetadata)
    const grantsFile = join(tempHome, ".cmbcoworkagent", "renderer-file-grants.v2.json")
    if (existsSync(grantsFile)) rmSync(grantsFile, { force: true })
  })

  const makeValidEvent = () => ({ sender: mocks.sender, senderFrame: mocks.mainFrame })

  it("normalizes picker-selected PNG and JPEG to inline WebP without a chat thread", async () => {
    const fixtureRoot = realpathSync(tempHome)
    const fixtures = [join(fixtureRoot, "reference.png"), join(fixtureRoot, "reference.jpg")]
    const pixels = sharp({ create: { width: 9, height: 4, channels: 3, background: "blue" } })
    await pixels.clone().png().toFile(fixtures[0])
    await pixels.clone().jpeg().toFile(fixtures[1])
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: fixtures })
    const selection = await mocks.handlers.get("file:select")!(makeValidEvent()) as AttachmentFileSelectionResult
    expect(selection.files).toHaveLength(2)
    for (const file of selection.files) {
      const response = await mocks.handlers.get("file:parseSelectedImage")!(makeValidEvent(), file) as {
        success: boolean
        image: { base64: string; mimeType: string; previewUrl: string; width: number; height: number }
      }
      expect(response.success).toBe(true)
      expect(response.image).toMatchObject({ mimeType: "image/webp", width: 9, height: 4 })
      expect(response.image.previewUrl).toBe(`data:image/webp;base64,${response.image.base64}`)
      expect(await sharp(Buffer.from(response.image.base64, "base64")).metadata()).toMatchObject({ format: "webp", width: 9, height: 4 })
    }
  })

  it("rejects out-of-scope image reads, unsupported files, and non-main-frame callers", async () => {
    const { issueExternalFileReadGrant } = await import("../services/external-file-read-tokens")
    const fixtureRoot = realpathSync(tempHome)
    const frames = await Promise.all(["red", "blue"].map((background) =>
      sharp({ create: { width: 2, height: 2, channels: 3, background } }).png().toBuffer()
    ))
    const animated = await sharp(frames, { join: { animated: true } }).webp({ delay: 100 }).toBuffer()
    expect((await sharp(animated).metadata()).pages).toBe(2)
    const fixtures = {
      "corrupt.png": Buffer.from("not an image"),
      "oversized.png": Buffer.alloc(20 * 1024 * 1024 + 1),
      "document.txt": Buffer.from("document"),
      "animated.webp": animated
    }
    for (const [name, content] of Object.entries(fixtures)) writeFileSync(join(fixtureRoot, name), content)
    const parse = mocks.handlers.get("file:parseSelectedImage")!
    const request = (name: string, scope = "attachment-picker:test", senderId = mocks.sender.id) => {
      const issued = issueExternalFileReadGrant(fixtureRoot, senderId, [name], scope)
      if (!("grant" in issued)) throw new Error(issued.error)
      return { filePath: join(fixtureRoot, name), grant: issued.grant }
    }
    await expect(parse(makeValidEvent(), request("corrupt.png", "knowledge-preview:test")))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining("scope mismatch") })
    await expect(parse(makeValidEvent(), request("corrupt.png", "attachment-picker:test", 999)))
      .resolves.toMatchObject({ success: false, error: "Sender mismatch" })
    await expect(parse({ sender: mocks.sender, senderFrame: { url: mocks.mainFrame.url } }, request("corrupt.png")))
      .resolves.toMatchObject({ success: false })
    await expect(parse(makeValidEvent(), request("document.txt")))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining("不支持的图片类型") })
    await expect(parse(makeValidEvent(), request("oversized.png")))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining("文件过大") })
    await expect(parse(makeValidEvent(), request("corrupt.png"))).resolves.toMatchObject({ success: false })
    await expect(parse(makeValidEvent(), request("animated.webp")))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining("帧数") })
  })

  it("prevents stale thread selection from clobbering a newer thread selection's recent workspacePath", async () => {
    const dirA = join(tempHome, "ws-a")
    const dirB = join(tempHome, "ws-b")
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })

    mocks.threads.set("thread-a", { thread_id: "thread-a", created_at: 1, metadata: "{}" })
    mocks.threads.set("thread-b", { thread_id: "thread-b", created_at: 2, metadata: "{}" })

    const watcherAEntered = Promise.withResolvers<void>()
    const watcherA = Promise.withResolvers<"started">()
    mocks.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [dirA] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [dirB] })
    mocks.startWatching
      .mockImplementationOnce(() => {
        watcherAEntered.resolve()
        return watcherA.promise
      })
      .mockImplementationOnce(async () => "started" as const)

    const selectWorkspace = mocks.handlers.get("workspace:select")!

    const pendingA = selectWorkspace(makeValidEvent(), "thread-a")
    await watcherAEntered.promise

    // Concurrent thread-b selects dirB and finishes first.
    await expect(selectWorkspace(makeValidEvent(), "thread-b")).resolves.toBe(dirB)
    expect(mocks.settingsMap.get("workspacePath")).toBe(dirB)

    // Now thread-a's watcher finishes: thread-a binds dirA and returns dirA,
    // without overwriting the newer global recent workspacePath (dirB).
    watcherA.resolve("started")
    await expect(pendingA).resolves.toBe(dirA)
    expect(JSON.parse(mocks.threads.get("thread-a")!.metadata).workspacePath).toBe(dirA)
    expect(mocks.settingsMap.get("workspacePath")).toBe(dirB)
  })

  it("does not let a failed concurrent selection suppress a valid selection's recent workspacePath", async () => {
    const dirA = join(tempHome, "ws-valid-a")
    const dirB = join(tempHome, "ws-fail-b")
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })

    mocks.threads.set("thread-a", { thread_id: "thread-a", created_at: 1, metadata: "{}" })
    mocks.threads.set("thread-b", { thread_id: "thread-b", created_at: 2, metadata: "{}" })

    const watcherAEntered = Promise.withResolvers<void>()
    const watcherA = Promise.withResolvers<"started">()
    mocks.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [dirA] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [dirB] })
    mocks.startWatching.mockImplementationOnce(() => {
      watcherAEntered.resolve()
      return watcherA.promise
    })

    const selectWorkspace = mocks.handlers.get("workspace:select")!
    const pendingA = selectWorkspace(makeValidEvent(), "thread-a")
    await watcherAEntered.promise

    // While thread-a is awaiting its watcher, thread-b attempts a selection that fails switch guard.
    mocks.isWorkspacePinnedForThread.mockImplementationOnce(async () => true)
    await expect(selectWorkspace(makeValidEvent(), "thread-b")).rejects.toThrow(/worktree|动态工作流/)
    expect(JSON.parse(mocks.threads.get("thread-b")!.metadata)).toEqual({})

    watcherA.resolve("started")
    await expect(pendingA).resolves.toBe(dirA)
    expect(mocks.settingsMap.get("workspacePath")).toBe(dirA)
  })

  it("rejects before thread mutation when durable grant persistence fails or main window navigates during switch checks", async () => {
    const validDir = join(tempHome, "ws-blocked-store")
    mkdirSync(validDir, { recursive: true })
    mocks.threads.set("thread-err", { thread_id: "thread-err", created_at: 1, metadata: "{}" })

    // Corrupt v2 store must refuse clobbering and fail before thread metadata changes.
    mkdirSync(join(tempHome, ".cmbcoworkagent"), { recursive: true })
    writeFileSync(join(tempHome, ".cmbcoworkagent", "renderer-file-grants.v2.json"), "{broken", "utf8")
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [validDir] })

    const selectWorkspace = mocks.handlers.get("workspace:select")!
    await expect(selectWorkspace(makeValidEvent(), "thread-err")).rejects.toThrow(/损坏|拒绝/)
    expect(JSON.parse(mocks.threads.get("thread-err")!.metadata)).toEqual({})
    expect(mocks.startWatching).not.toHaveBeenCalled()

    // Reset valid v2 store and simulate main-frame navigation while inside withThreadRunMutationLock check.
    rmSync(join(tempHome, ".cmbcoworkagent", "renderer-file-grants.v2.json"), { force: true })
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [validDir] })
    mocks.isWorkspacePinnedForThread
      .mockImplementationOnce(async () => false)
      .mockImplementationOnce(async () => {
        for (const listener of mocks.senderListeners.get("did-start-navigation") ?? []) {
          listener({ isMainFrame: true, isSameDocument: false })
        }
        return false
      })
    await expect(selectWorkspace(makeValidEvent(), "thread-err")).rejects.toThrow(/主窗口/)
    expect(JSON.parse(mocks.threads.get("thread-err")!.metadata)).toEqual({})
    expect(mocks.startWatching).not.toHaveBeenCalled()
  })

  it("returns ACCESS_DENIED / PROTECTED errorCode on file:read-text (including fixed-root symlink escapes) and restores access via file:reauthorize-path", async () => {
    const extDir = join(tempHome, "pre-upgrade-ext")
    const wsDir = join(tempHome, "authorized-ws")
    mkdirSync(extDir, { recursive: true })
    mkdirSync(wsDir, { recursive: true })
    const extHtml = join(extDir, "legacy.html")
    const otherHtml = join(extDir, "other.html")
    const envFile = join(extDir, ".env")
    const wsEscapeLink = join(wsDir, "escape.html")
    const wsEnvEscapeLink = join(wsDir, "escape-env.txt")
    writeFileSync(extHtml, "<h1>Restored</h1>", "utf8")
    writeFileSync(otherHtml, "<h1>Other</h1>", "utf8")
    writeFileSync(envFile, "TOKEN=secret", "utf8")
    symlinkSync(extHtml, wsEscapeLink)
    symlinkSync(envFile, wsEnvEscapeLink)

    const readText = mocks.handlers.get("file:read-text")!
    const reauthorizePath = mocks.handlers.get("file:reauthorize-path")!
    const setWorkspace = mocks.handlers.get("workspace:set")!
    await setWorkspace(makeValidEvent(), { path: wsDir })

    expect(await readText(makeValidEvent(), extHtml)).toMatchObject({
      success: false,
      errorCode: "ACCESS_DENIED"
    })
    expect(await readText(makeValidEvent(), envFile)).toMatchObject({
      success: false,
      errorCode: "PROTECTED"
    })
    expect(await readText(makeValidEvent(), wsEscapeLink)).toMatchObject({
      success: false,
      errorCode: "ACCESS_DENIED"
    })
    expect(await readText(makeValidEvent(), wsEnvEscapeLink)).toMatchObject({
      success: false,
      errorCode: "PROTECTED"
    })

    // Picking a non-covering file is rejected without granting access.
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [otherHtml] })
    const wrongPick = (await reauthorizePath(makeValidEvent(), {
      targetPath: extHtml,
      kind: "file"
    })) as { success: boolean; error?: string }
    expect(wrongPick.success).toBe(false)
    expect(await readText(makeValidEvent(), extHtml)).toMatchObject({
      success: false,
      errorCode: "ACCESS_DENIED"
    })

    // Picking the matching original file restores read access.
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [extHtml] })
    const goodPick = (await reauthorizePath(makeValidEvent(), {
      targetPath: extHtml,
      kind: "file"
    })) as { success: boolean; grantedPath?: string }
    expect(goodPick).toEqual({ success: true, grantedPath: realpathSync(extHtml) })
    expect(await readText(makeValidEvent(), extHtml)).toMatchObject({
      success: true,
      filename: "legacy.html",
      content: "<h1>Restored</h1>"
    })
  })

  it("aborts superseded thread and global selections before persisting durable grants", async () => {
    const { getDurableRendererFileGrants } = await import("../services/renderer-file-read-auth")
    const dirA = join(tempHome, "ws-sup-a")
    const dirB = join(tempHome, "ws-sup-b")
    const globalA = join(tempHome, "ws-sup-global-a")
    const globalB = join(tempHome, "ws-sup-global-b")
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    mkdirSync(globalA, { recursive: true })
    mkdirSync(globalB, { recursive: true })

    mocks.threads.set("thread-sup", { thread_id: "thread-sup", created_at: 1, metadata: "{}" })
    const selectWorkspace = mocks.handlers.get("workspace:select")!
    const setWorkspace = mocks.handlers.get("workspace:set")!

    // 1. Thread selection superseded right before durable grant publication.
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dirA] })
    let threadChecks = 0
    let pendingSetThread: Promise<unknown> | null = null
    mocks.onDirectoryGrantCommitCheck.mockImplementation(() => {
      threadChecks++
      if (threadChecks === 2) {
        pendingSetThread = setWorkspace(makeValidEvent(), { threadId: "thread-sup", path: dirB })
      }
    })
    const resA = await selectWorkspace(makeValidEvent(), "thread-sup")
    await expect(pendingSetThread).resolves.toBe(dirB)
    expect([null, dirB]).toContain(resA)
    expect(JSON.parse(mocks.threads.get("thread-sup")!.metadata).workspacePath).toBe(dirB)
    const afterThreadGrants = await getDurableRendererFileGrants()
    expect(afterThreadGrants.directories.some((d) => d.path === realpathSync(dirA))).toBe(false)

    // 2. Global selection superseded right before durable grant publication.
    mocks.onDirectoryGrantCommitCheck.mockReset()
    mocks.settingsMap.clear()
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [globalA] })
    let globalChecks = 0
    let pendingSetGlobal: Promise<unknown> | null = null
    mocks.onDirectoryGrantCommitCheck.mockImplementation(() => {
      globalChecks++
      if (globalChecks === 2) {
        pendingSetGlobal = setWorkspace(makeValidEvent(), { path: globalB })
      }
    })
    const resGlobalA = await selectWorkspace(makeValidEvent())
    await expect(pendingSetGlobal).resolves.toBe(globalB)
    expect([null, globalB]).toContain(resGlobalA)
    expect(mocks.settingsMap.get("workspacePath")).toBe(globalB)
    const afterGlobalGrants = await getDurableRendererFileGrants()
    expect(afterGlobalGrants.directories.some((d) => d.path === realpathSync(globalA))).toBe(false)
  })

  it("does not advance recentWorkspaceSelectionEpoch if metadata mutation fails", async () => {
    const dirA = join(tempHome, "ws-epoch-a")
    const dirB = join(tempHome, "ws-epoch-b")
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })

    mocks.threads.set("thread-epoch-a", { thread_id: "thread-epoch-a", created_at: 1, metadata: "{}" })
    mocks.threads.set("thread-epoch-b", { thread_id: "thread-epoch-b", created_at: 2, metadata: "{}" })

    const watcherAEntered = Promise.withResolvers<void>()
    const watcherA = Promise.withResolvers<"started">()
    mocks.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [dirA] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [dirB] })
    mocks.startWatching.mockImplementationOnce(() => {
      watcherAEntered.resolve()
      return watcherA.promise
    })

    const selectWorkspace = mocks.handlers.get("workspace:select")!
    const pendingA = selectWorkspace(makeValidEvent(), "thread-epoch-a")
    await watcherAEntered.promise

    mocks.mutateLatestThreadMetadata.mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY: database is locked")
    })
    await expect(selectWorkspace(makeValidEvent(), "thread-epoch-b")).rejects.toThrow(/SQLITE_BUSY/)

    watcherA.resolve("started")
    await expect(pendingA).resolves.toBe(dirA)
    expect(mocks.settingsMap.get("workspacePath")).toBe(dirA)
  })
})
