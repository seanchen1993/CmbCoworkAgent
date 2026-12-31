import { execFileSync } from "node:child_process"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { transformSync } from "esbuild"
import sharp from "sharp"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { DesignCapabilityService } from "../services/design/capabilities/service"
import { normalizeGitWorkspacePathKey } from "../../shared/workspace-path"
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

vi.mock("../file-attachment-parser/client", async () => {
  const { parseFileBytes } = await import("../file-parser")
  return { getFileAttachmentParserClient: () => ({
    parse: (source: { fileName: string; bytes: ArrayBuffer }, maxLength: number, _key: string, images: boolean) =>
      parseFileBytes(source.fileName, source.bytes, maxLength, images),
    cancelLatest: () => undefined
  }) }
})

const mocks = vi.hoisted(() => {
  const settingsMap = new Map<string, unknown>()
  const threads = new Map<string, { thread_id: string; created_at: number; metadata: string }>()
  const handlers = new Map<string, Handler>()
  const senderListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const showOpenDialog = vi.fn()
  const startWatching = vi.fn(async () => "started" as const)
  const isWorkspacePinnedForThread = vi.fn(async () => false)
  const onDirectoryGrantPrepared = vi.fn()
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
    designService: vi.fn<() => Pick<DesignCapabilityService, "workspaceTransition" | "commitWorkspaceTransition"> | undefined>(),
    capturePreviewPath: vi.fn<(owner: number, id: string) => string | undefined>(),
    onDirectoryGrantPrepared,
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
    get store() { return Object.fromEntries(mocks.settingsMap) }
    set store(settings: Record<string, unknown>) {
      mocks.settingsMap.clear()
      for (const [key, value] of Object.entries(settings)) mocks.settingsMap.set(key, value)
    }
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
  getRendererReadableThreadWorkspacePaths: () => Array.from(mocks.threads.values(), (row) => {
    const metadata = JSON.parse(row.metadata)
    const proof = metadata.workspacePathProvenance
    return proof?.path === metadata.workspacePath ? proof : undefined
  }).filter(Boolean),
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
    preparePickedDirectoryGrant: async (...args: Parameters<typeof actual.preparePickedDirectoryGrant>) => {
      const grant = await actual.preparePickedDirectoryGrant(...args)
      mocks.onDirectoryGrantPrepared()
      return grant
    }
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
    prewarmForWorkspace: vi.fn(),
    prepareWorkspaceForSelection: async () => ({ ready: true }),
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
      () => mocks.mainWindow as never,
      undefined,
      mocks.designService,
      mocks.capturePreviewPath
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
    mocks.designService.mockReset()
    mocks.capturePreviewPath.mockReset()
    mocks.startWatching.mockReset()
    mocks.startWatching.mockImplementation(async () => "started" as const)
    mocks.isWorkspacePinnedForThread.mockReset()
    mocks.isWorkspacePinnedForThread.mockImplementation(async () => false)
    mocks.onDirectoryGrantPrepared.mockReset()
    mocks.mutateLatestThreadMetadata.mockReset()
    mocks.mutateLatestThreadMetadata.mockImplementation(mocks.defaultMutateLatestThreadMetadata)
    const grantsFile = join(tempHome, ".cmbcoworkagent", "renderer-file-grants.v2.json")
    if (existsSync(grantsFile)) rmSync(grantsFile, { force: true })
    rmSync(join(tempHome, ".cmbcoworkagent", "renderer-file-grants.json"), { force: true })
    for (const listener of mocks.senderListeners.get("did-navigate") ?? []) listener()
  })

  const makeValidEvent = () => ({ sender: mocks.sender, senderFrame: mocks.mainFrame })

  it.each(["default", "custom"])("previews only the active %s design capture's frames and assets", async (kind) => {
    const id = "ds_" + "a".repeat(32)
    const parent = kind === "default" ? join(".cmbcoworkagent", "design-workspaces") : "custom-designs"
    const dir = join(realpathSync(tempHome), parent, id, ".cmb-design", id + "_design-main")
    const entry = join(dir, "index.html")
    const frame = join(dir, "frames", "f_1.html")
    const revision = join(dir, "frames", "f_2-" + "b".repeat(64) + ".html")
    const image = join(dir, "assets", "c".repeat(24) + ".png")
    const jpeg = join(dir, "assets", "e".repeat(24) + ".jpeg")
    const font = join(dir, "assets", "f".repeat(24) + ".woff2")
    const css = join(dir, "assets", "d".repeat(24) + ".css")
    mkdirSync(join(dir, "frames"), { recursive: true })
    mkdirSync(join(dir, "assets"))
    writeFileSync(entry, "root")
    writeFileSync(frame, "<h1>child</h1>")
    writeFileSync(revision, Buffer.alloc(5 * 1024 * 1024 + 1, 65))
    writeFileSync(image, "image")
    writeFileSync(jpeg, "jpeg")
    writeFileSync(font, "font")
    writeFileSync(css, "h1{color:red}")
    const text = (file: string) => mocks.handlers.get("file:read-text")!(makeValidEvent(), file)
    const data = (file: string) => mocks.handlers.get("file:read-data-url")!(makeValidEvent(), file)
    expect(await text(frame)).toMatchObject({ success: false })
    mocks.capturePreviewPath.mockImplementation((owner, session) =>
      owner === mocks.sender.id && session === id ? entry : undefined)
    expect(await text(frame)).toMatchObject({ success: true, content: "<h1>child</h1>" })
    expect(await text(revision)).toMatchObject({ success: true })
    expect(await text(css)).toMatchObject({ success: true, content: "h1{color:red}" })
    expect(await data(image)).toMatchObject({ success: true, dataUrl: "data:image/png;base64,aW1hZ2U=" })
    expect(await data(jpeg)).toMatchObject({ success: true, dataUrl: "data:image/jpeg;base64,anBlZw==" })
    expect(await data(font)).toMatchObject({ success: true, dataUrl: "data:font/woff2;base64,Zm9udA==" })
    expect(await text(entry)).toMatchObject({ success: false })
    const other = join(dir, "frames", "other.html")
    writeFileSync(other, "not a captured frame")
    expect(await text(other)).toMatchObject({ success: false })
    const link = join(dir, "frames", "f_3.html")
    if (process.platform !== "win32") {
      symlinkSync(other, link)
      expect(await text(link)).toMatchObject({ success: false })
    }
    const hardLink = join(dir, "frames", "f_4.html")
    linkSync(other, hardLink)
    expect(await text(hardLink)).toMatchObject({ success: false, errorCode: "ACCESS_DENIED" })
    const missing = await text(join(dir, "frames", "f_5.html"))
    expect(missing).toMatchObject({ success: false })
    expect(missing).not.toHaveProperty("errorCode")
    writeFileSync(frame, Buffer.alloc(15 * 1024 * 1024 + 1))
    expect(await text(frame)).toMatchObject({ success: false, errorCode: "TOO_LARGE" })
    const sharedRoot = join(realpathSync(tempHome), parent)
    mocks.threads.set("thread-overlap", {
      thread_id: "thread-overlap", created_at: 1,
      metadata: JSON.stringify({
        workspacePath: sharedRoot,
        workspacePathProvenance: { path: sharedRoot, canonicalPath: sharedRoot }
      })
    })
    mocks.capturePreviewPath.mockReturnValue(undefined)
    expect(await text(frame)).toMatchObject({ success: false, errorCode: "ACCESS_DENIED" })
    mocks.capturePreviewPath.mockReturnValueOnce(entry).mockReturnValue(undefined)
    expect(await text(css)).toMatchObject({ success: false })
    expect(await data(image)).toMatchObject({ success: false })
  })

  it("preserves design file and selection limits while accepting a larger chat selection", async () => {
    const file = join(realpathSync(tempHome), "large.md")
    writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1, 65))
    const select = mocks.handlers.get("file:select")!
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
    await expect(select(makeValidEvent(), "document")).resolves.toMatchObject({
      files: [], error: expect.stringContaining("5 MiB")
    })
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: Array(4).fill(file) })
    await expect(select(makeValidEvent(), "document")).resolves.toMatchObject({
      files: [], error: expect.stringContaining("3 个")
    })
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
    const picked = await select(makeValidEvent()) as AttachmentFileSelectionResult
    expect(picked.files).toHaveLength(1)
    await expect(mocks.handlers.get("file:parseSelectedDocument")!(makeValidEvent(), picked.files[0]))
      .resolves.toMatchObject({ success: false })
  })

  it("filters native attachments and parses a visual document without a thread", async () => {
    const html = join(realpathSync(tempHome), "visual.HTML")
    const image = join(realpathSync(tempHome), "standalone.png")
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer()
    writeFileSync(html, `<p>需求正文</p><img src="data:image/png;base64,${png.toString("base64")}">`)
    writeFileSync(image, png)
    const select = mocks.handlers.get("file:select")!
    const parse = mocks.handlers.get("file:parseSelectedDocument")!
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [html] })
    const { files: [picked] } = await select(makeValidEvent(), "document") as AttachmentFileSelectionResult
    const documentFilter = mocks.showOpenDialog.mock.lastCall?.[1].filters[0].extensions
    expect(documentFilter).toContain("docx")
    expect(documentFilter).not.toContain("png")
    const result = await parse(makeValidEvent(), picked) as { success: boolean; attachment: Record<string, unknown> }
    expect(result).toMatchObject({ success: true, attachment: {
      embeddedImageCount: 1, content: expect.stringContaining("需求正文")
    } })
    expect(result.attachment).not.toHaveProperty("documentImages")
    expect(result.attachment).not.toHaveProperty("embeddedImages")
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [image] })
    const { files: [pickedImage] } = await select(makeValidEvent(), "image") as AttachmentFileSelectionResult
    expect(mocks.showOpenDialog.mock.lastCall?.[1].filters[0].extensions).toEqual(["png", "jpg", "jpeg", "webp"])
    await expect(parse(makeValidEvent(), pickedImage)).resolves.toMatchObject({
      success: false, error: expect.stringContaining("参考截图")
    })
  })

  it("chooses a coding directory without changing workspace settings", async () => {
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [tempHome] })
    await expect(mocks.handlers.get("file:selectDirectory")!(makeValidEvent(), { title: "选择目标代码目录" }))
      .resolves.toEqual({ canceled: false, filePaths: [realpathSync(tempHome)] })
    expect(mocks.settingsMap.has("workspacePath")).toBe(false)
    expect(mocks.onDirectoryGrantPrepared).not.toHaveBeenCalled()
    expect(mocks.startWatching).not.toHaveBeenCalled()
  })

  it("cancels an active-grant switch when the mock has no modal and supports explicit revoke-only", async () => {
    const source = realpathSync(tempHome)
    const target = join(source, "consent-target")
    mkdirSync(target, { recursive: true })
    const threadId = "with-design"
    mocks.threads.set(threadId, { thread_id: threadId, created_at: 1, metadata: JSON.stringify({ workspacePath: source }) })
    const commitWorkspaceTransition = vi.fn((_plan, _preserve, commit: () => void) => commit())
    mocks.designService.mockReturnValue({
      workspaceTransition: (caller, from, to) => ({ ...caller, from, to, grants: [{ id: "grant", version: 1, mode: "push" }] }),
      commitWorkspaceTransition
    })
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [target] })
    await expect(mocks.handlers.get("workspace:select")!(makeValidEvent(), threadId)).resolves.toBeNull()
    expect(mocks.onDirectoryGrantPrepared).not.toHaveBeenCalled()
    expect(mocks.startWatching).not.toHaveBeenCalled()
    await expect(mocks.handlers.get("workspace:set")!(makeValidEvent(), {
      threadId, path: target, designAttachmentPolicy: "revoke"
    })).resolves.toBe(target)
    expect(commitWorkspaceTransition).toHaveBeenCalledWith(expect.anything(), false, expect.any(Function))
  })

  it("cancels a worktree before Git creates a checkout or branch", async () => {
    const root = realpathSync(tempHome)
    const gitRoot = join(root, "design-worktree-source")
    mkdirSync(gitRoot, { recursive: true })
    execFileSync("git", ["init", "--quiet", gitRoot])
    const threadId = "worktree-with-design"
    mocks.threads.set(threadId, { thread_id: threadId, created_at: 1, metadata: JSON.stringify({ workspacePath: gitRoot }) })
    const commitWorkspaceTransition = vi.fn()
    mocks.designService.mockReturnValue({
      workspaceTransition: (caller, from, to) => ({ ...caller, from, to, grants: [{ id: "grant", version: 1, mode: "push" }] }),
      commitWorkspaceTransition
    })
    const { dialog } = await import("electron")
    const showMessageBox = vi.fn().mockResolvedValue({ response: 2 })
    Object.defineProperty(dialog, "showMessageBox", { value: showMessageBox, configurable: true })
    try {
      await expect(mocks.handlers.get("workspace:createWorktree")!(makeValidEvent(), {
        threadId, gitRoot, branch: "cancelled-design"
      })).resolves.toEqual({ success: false, canceled: true })
      expect(showMessageBox).toHaveBeenCalledOnce()
      expect(existsSync(join(root, "design-worktree-source-wt-cancelled-design"))).toBe(false)
      expect(execFileSync("git", ["-C", gitRoot, "branch", "--list", "cancelled-design"], { encoding: "utf8" })).toBe("")
      expect(commitWorkspaceTransition).not.toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(dialog, "showMessageBox")
    }
  })

  it.each(["none", "revoke", "preserve"] as const)(
    "handles a worktree path collision with the %s design attachment decision",
    async decision => {
      const root = realpathSync(tempHome)
      const repoName = `worktree-collision-${decision}`
      const gitRoot = join(root, repoName)
      const branch = "collision"
      const occupiedPath = join(root, `${repoName}-wt-${branch}`)
      const checkout = occupiedPath + "-2"
      mkdirSync(gitRoot, { recursive: true })
      mkdirSync(occupiedPath, { recursive: true })
      execFileSync("git", ["init", "--quiet", gitRoot])
      execFileSync("git", ["-C", gitRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "commit", "--quiet", "--no-gpg-sign", "--allow-empty", "-m", "initial"])
      const threadId = `worktree-${decision}`
      mocks.threads.set(threadId, { thread_id: threadId, created_at: 1, metadata: JSON.stringify({
        workspacePath: gitRoot,
        ...(decision === "none" ? { workspacePathProvenance: { path: gitRoot, canonicalPath: gitRoot } } : {})
      }) })
      const commitWorkspaceTransition = vi.fn((_plan, _preserve, commit: () => void) => commit())
      mocks.designService.mockReturnValue({
        workspaceTransition: (caller, from, to) => ({
          ...caller, from, to, grants: decision === "none" ? [] : [{ id: "grant", version: 1, mode: "push" }]
        }),
        commitWorkspaceTransition
      })
      const { dialog } = await import("electron")
      const showMessageBox = vi.fn().mockResolvedValue({ response: decision === "preserve" ? 0 : 1 })
      Object.defineProperty(dialog, "showMessageBox", { value: showMessageBox, configurable: true })
      try {
        const result = await mocks.handlers.get("workspace:createWorktree")!(makeValidEvent(), {
          threadId, gitRoot, branch
        })
        if (decision === "preserve") {
          expect(result).toMatchObject({ success: false, error: "工作区已变更，请重新选择" })
          expect(showMessageBox).toHaveBeenCalledOnce()
          expect(existsSync(checkout)).toBe(false)
          expect(mocks.mutateLatestThreadMetadata).not.toHaveBeenCalled()
          expect(execFileSync("git", ["-C", gitRoot, "branch", "--list", branch], { encoding: "utf8" })).toBe("")
          return
        }
        expect(result).toMatchObject({ success: true, path: checkout, branch })
        expect(existsSync(join(checkout, ".git"))).toBe(true)
        const bound = JSON.parse(mocks.threads.get(threadId)!.metadata)
        expect(bound.workspacePath).toBe(checkout)
        const proof = decision === "none" ? { path: checkout, canonicalPath: realpathSync(checkout) } : undefined
        expect(bound.workspacePathProvenance).toEqual(proof)
        expect(mocks.settingsMap.get("workspacePathProvenance")).toEqual(proof)
        expect(existsSync(occupiedPath)).toBe(true)
        if (decision === "none") {
          expect(showMessageBox).not.toHaveBeenCalled()
          expect(commitWorkspaceTransition).not.toHaveBeenCalled()
        } else {
          expect(showMessageBox).toHaveBeenCalledOnce()
          expect(commitWorkspaceTransition).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ to: normalizeGitWorkspacePathKey(checkout) }), false, expect.any(Function)
          )
        }
      } finally {
        Reflect.deleteProperty(dialog, "showMessageBox")
      }
    }
  )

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

  it("uses configured workspace roots and leaves obsolete stores untouched", async () => {
    const validDir = join(tempHome, "ws-stale-store")
    mkdirSync(validDir, { recursive: true })
    const file = join(validDir, "preview.html")
    writeFileSync(file, "<h1>Configured</h1>")
    const dataRoot = join(tempHome, ".cmbcoworkagent")
    mkdirSync(dataRoot, { recursive: true })
    const staleFiles = ["renderer-file-grants.v2.json", "renderer-file-grants.json"]
    const stale = '{"version":2,"directories":[{"device":"-123","inode":"8"}]}'
    for (const file of staleFiles) writeFileSync(join(dataRoot, file), stale)
    mocks.threads.set("thread-configured", { thread_id: "thread-configured", created_at: 1, metadata: "{}" })
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [validDir] })
    const selectWorkspace = mocks.handlers.get("workspace:select")!
    await expect(selectWorkspace(makeValidEvent(), "thread-configured")).resolves.toBe(validDir)
    const proof = { path: validDir, canonicalPath: realpathSync(validDir) }
    expect(JSON.parse(mocks.threads.get("thread-configured")!.metadata).workspacePathProvenance).toEqual(proof)
    expect(mocks.settingsMap.get("workspacePathProvenance")).toEqual(proof)
    const { revokeRendererPickerGrants } = await import("../services/renderer-file-read-auth")
    revokeRendererPickerGrants(mocks.sender.id)
    await expect(mocks.handlers.get("file:read-text")!(makeValidEvent(), file)).resolves.toMatchObject({
      success: true, content: "<h1>Configured</h1>"
    })
    await expect(mocks.handlers.get("file:read-data-url")!(makeValidEvent(), file)).resolves.toMatchObject({
      success: true, size: Buffer.byteLength("<h1>Configured</h1>")
    })
    for (const file of staleFiles) expect(readFileSync(join(dataRoot, file), "utf8")).toBe(stale)
    expect(readdirSync(dataRoot).filter((name) => name.startsWith("renderer-file-grants")).sort()).toEqual(staleFiles.sort())
  })

  it("inherits proven workspace settings and clears provenance when a raw path replaces them", async () => {
    const approvedPath = join(tempHome, "selected-dir")
    const unapprovedPath = join(tempHome, "unselected-dir")
    mkdirSync(approvedPath)
    mkdirSync(unapprovedPath)
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [approvedPath] })
    await mocks.handlers.get("workspace:select")!(makeValidEvent())
    const proof = { path: approvedPath, canonicalPath: realpathSync(approvedPath) }
    expect(mocks.settingsMap.get("workspacePathProvenance")).toEqual(proof)

    const threadId = "thread-inherits"
    mocks.threads.set(threadId, { thread_id: threadId, created_at: 1, metadata: "{}" })
    const setWorkspace = mocks.handlers.get("workspace:set")!
    await setWorkspace(makeValidEvent(), { threadId, path: approvedPath })
    await mocks.handlers.get("workspace:saveWorktreeContext")!(makeValidEvent(), {
      threadId, expectedWorkspacePath: approvedPath, gitRoot: approvedPath, branch: "first"
    })
    expect(JSON.parse(mocks.threads.get(threadId)!.metadata).workspacePathProvenance).toEqual(proof)
    await mocks.handlers.get("workspace:clearWorktreeContext")!(makeValidEvent(), {
      threadId, workspacePath: approvedPath, gitRoot: approvedPath, branch: "first"
    })
    expect(JSON.parse(mocks.threads.get(threadId)!.metadata).workspacePathProvenance).toEqual(proof)

    await setWorkspace(makeValidEvent(), { threadId, path: unapprovedPath })
    expect(mocks.settingsMap.get("workspacePath")).toBe(unapprovedPath)
    expect(mocks.settingsMap.has("workspacePathProvenance")).toBe(false)
    expect(JSON.parse(mocks.threads.get(threadId)!.metadata)).not.toHaveProperty("workspacePathProvenance")
    await setWorkspace(makeValidEvent(), { path: null })
    expect(mocks.settingsMap.has("workspacePath")).toBe(false)
    expect(mocks.settingsMap.has("workspacePathProvenance")).toBe(false)
    const dataRoot = join(tempHome, ".cmbcoworkagent")
    expect(existsSync(dataRoot) ? readdirSync(dataRoot).filter((name) => name.startsWith("renderer-file-grants")) : []).toEqual([])
  })

  it("rejects before thread mutation if the window navigates during switch checks", async () => {
    const validDir = join(tempHome, "ws-nav")
    mkdirSync(validDir, { recursive: true })
    mocks.threads.set("thread-err", { thread_id: "thread-err", created_at: 1, metadata: "{}" })
    const selectWorkspace = mocks.handlers.get("workspace:select")!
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
    let wsEscapeLink = join(wsDir, "escape.html")
    let wsEnvEscapeLink = join(wsDir, "escape-env.txt")
    writeFileSync(extHtml, "<h1>Restored</h1>", "utf8")
    writeFileSync(otherHtml, "<h1>Other</h1>", "utf8")
    writeFileSync(envFile, "TOKEN=secret", "utf8")
    try {
      symlinkSync(extHtml, wsEscapeLink)
      symlinkSync(envFile, wsEnvEscapeLink)
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error
      // A directory junction still exercises real-path escapes on Windows without developer mode.
      const link = join(wsDir, "outside")
      symlinkSync(extDir, link, "junction")
      wsEscapeLink = join(link, "legacy.html")
      wsEnvEscapeLink = join(link, ".env")
    }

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

  it("allows only the file selected by the code picker until the document changes", async () => {
    const selected = join(tempHome, "picker-code.txt")
    const sibling = join(tempHome, "picker-code-sibling.txt")
    writeFileSync(selected, "picked")
    writeFileSync(sibling, "outside")
    const select = mocks.handlers.get("file:select-code")!
    const readDataUrl = mocks.handlers.get("file:read-data-url")!
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [selected] })
    await expect(select(makeValidEvent())).resolves.toEqual({ canceled: false, filePaths: [selected] })
    await expect(readDataUrl(makeValidEvent(), selected)).resolves.toMatchObject({ success: true, size: 6 })
    await expect(readDataUrl(makeValidEvent(), sibling)).resolves.toMatchObject({ errorCode: "ACCESS_DENIED" })
    for (const listener of mocks.senderListeners.get("did-navigate") ?? []) listener()
    await expect(readDataUrl(makeValidEvent(), selected)).resolves.toMatchObject({ errorCode: "ACCESS_DENIED" })
  })

  it("aborts superseded thread and global selections before publishing picker authorization", async () => {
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
    let pendingSetThread: Promise<unknown> | null = null
    mocks.onDirectoryGrantPrepared.mockImplementationOnce(() => {
      pendingSetThread = setWorkspace(makeValidEvent(), { threadId: "thread-sup", path: dirB })
    })
    const resA = await selectWorkspace(makeValidEvent(), "thread-sup")
    await expect(pendingSetThread).resolves.toBe(dirB)
    expect([null, dirB]).toContain(resA)
    expect(JSON.parse(mocks.threads.get("thread-sup")!.metadata).workspacePath).toBe(dirB)
    const readText = mocks.handlers.get("file:read-text")!
    const staleThreadFile = join(dirA, "never-granted.txt")
    writeFileSync(staleThreadFile, "outside")
    expect(await readText(makeValidEvent(), staleThreadFile)).toMatchObject({ errorCode: "ACCESS_DENIED" })

    // 2. Global selection superseded right before durable grant publication.
    mocks.onDirectoryGrantPrepared.mockReset()
    mocks.settingsMap.clear()
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [globalA] })
    let pendingSetGlobal: Promise<unknown> | null = null
    mocks.onDirectoryGrantPrepared.mockImplementationOnce(() => {
      pendingSetGlobal = setWorkspace(makeValidEvent(), { path: globalB })
    })
    const resGlobalA = await selectWorkspace(makeValidEvent())
    await expect(pendingSetGlobal).resolves.toBe(globalB)
    expect([null, globalB]).toContain(resGlobalA)
    expect(mocks.settingsMap.get("workspacePath")).toBe(globalB)
    const staleGlobalFile = join(globalA, "never-granted.txt")
    writeFileSync(staleGlobalFile, "outside")
    expect(await readText(makeValidEvent(), staleGlobalFile)).toMatchObject({ errorCode: "ACCESS_DENIED" })
    expect(mocks.settingsMap.has("workspacePathProvenance")).toBe(false)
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
