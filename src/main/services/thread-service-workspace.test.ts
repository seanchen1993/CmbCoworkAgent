import { beforeEach, describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  recentPath: process.platform === "win32" ? "C:\\recent" : "/recent",
  approvedGlobal: vi.fn(),
  approvedThreads: vi.fn(() => [] as Array<{ path: string; canonicalPath: string }>),
  validate: vi.fn(async (workspace: string) => workspace),
  stage: vi.fn(),
  context: vi.fn(),
  initialModel: vi.fn(),
  storedDefault: vi.fn(() => "custom:default"),
  create: vi.fn((threadId: string, metadata: Record<string, unknown>) => ({
    thread_id: threadId,
    metadata: JSON.stringify(metadata),
    title: "test",
    created_at: Date.now(),
    updated_at: Date.now()
  }))
}))
vi.mock("electron-store", () => ({
  default: class {
    get() {
      return null
    }
  }
}))
vi.mock("./workspace-validation", () => ({ validateWorkspaceDirectory: mocks.validate }))
vi.mock("../db", () => ({ createThread: mocks.create, getRendererReadableThreadWorkspacePaths: mocks.approvedThreads }))
vi.mock("../storage", () => ({
  getOpenworkDir: () => "/unused",
  getStoredDefaultModelId: mocks.storedDefault,
  readGlobalWorkspacePathProvenance: mocks.approvedGlobal
}))
vi.mock("../ipc/models", () => ({ getDefaultModel: () => null }))
vi.mock("../models/registry", () => ({ getSelectableModelConfigOrDefault: mocks.initialModel }))
vi.mock("../ipc/recent-workspace", () => ({ resolveRecentWorkspacePath: async () => mocks.recentPath }))
vi.mock("../harness-board/service", () => ({
  requireHarnessFeatureWorkspace: mocks.resolve,
  resolveHarnessFeatureCurrentStage: mocks.stage,
  buildHarnessFeatureAgentContext: mocks.context,
  DEFAULT_HARNESS_REQUEST_USER_INPUT_CONFIG: {}
}))
import { createThreadService } from "./thread-service"
import { MAODOU_PRO_MODEL_REF } from "../../shared/model-catalog"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.approvedGlobal.mockReset()
  mocks.approvedThreads.mockReturnValue([])
  mocks.resolve.mockResolvedValue("/feature")
  mocks.stage.mockResolvedValue({ name: "Dev-代码实现", status: "进行中" })
  mocks.context.mockResolvedValue(null)
  mocks.initialModel.mockReset().mockReturnValue(null)
})
describe("new thread workspace policy", () => {
  it("preserves explicit multi mode while ordinary creation follows the plugin mode", async () => {
    mocks.context.mockResolvedValue({ agentConfig: { agentMode: "workflow" } })
    const metadata = { harnessFeature: { projectId: "p", slug: "f" } }
    await createThreadService({ ...metadata, agentMode: "normal", subagentsEnabled: true })
    expect(mocks.create).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ agentMode: "normal", subagentsEnabled: true }),
      { newDurableTranscript: true, inheritWorkspaceProject: true }
    )
    await createThreadService(metadata)
    expect(mocks.create).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ agentMode: "workflow" }),
      { newDurableTranscript: true, inheritWorkspaceProject: true }
    )
  })

  it("uses current feature configuration rather than a stale renderer path", async () => {
    await createThreadService({
      workspacePath: "/old",
      harnessFeature: { projectId: "p", slug: "f" }
    })
    expect(mocks.validate).toHaveBeenCalledWith("/feature")
    expect(mocks.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        workspacePath: "/feature",
        harnessFeature: expect.objectContaining({ launchStageName: "Dev-代码实现" })
      }),
      { newDurableTranscript: true, inheritWorkspaceProject: true }
    )
  })
  it("rejects missing feature configuration before inserting any thread", async () => {
    mocks.resolve.mockRejectedValue(new Error("missing workspace"))
    await expect(
      createThreadService({ harnessFeature: { projectId: "p", slug: "f" } })
    ).rejects.toThrow("missing workspace")
    expect(mocks.create).not.toHaveBeenCalled()
  })
  it("does not allow metadata alone to bypass the creation check", async () => {
    mocks.resolve.mockRejectedValue(new Error("missing workspace"))
    await expect(
      createThreadService({
        workspacePath: "/other",
        harnessFeature: { projectId: "p", slug: "f", runId: "run" }
      })
    ).rejects.toThrow()
  })
  it("preserves an existing managed run's confirmed workspace without requiring current configuration", async () => {
    mocks.resolve.mockRejectedValue(new Error("missing workspace"))
    await createThreadService(
      { workspacePath: "/confirmed", harnessFeature: { projectId: "p", slug: "f", runId: "run" } },
      { managedWorkspace: true }
    )
    expect(mocks.resolve).not.toHaveBeenCalled()
    expect(mocks.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ workspacePath: "/confirmed" }),
      { newDurableTranscript: true, inheritWorkspaceProject: true }
    )
  })
  it("leaves ordinary non-feature session defaults intact", async () => {
    await createThreadService()
    expect(mocks.resolve).not.toHaveBeenCalled()
    expect(mocks.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ workspacePath: mocks.recentPath }),
      { newDurableTranscript: true, inheritWorkspaceProject: true }
    )
  })

  it("copies approval to the new binding for either a default or an explicit workspace", async () => {
    const recent = { path: mocks.recentPath, canonicalPath: mocks.recentPath }
    mocks.approvedGlobal.mockReturnValue(recent)
    await createThreadService()
    expect(mocks.create.mock.lastCall?.[1].workspacePathProvenance).toEqual(recent)

    const canonicalPath = process.platform === "win32" ? "C:\\verified" : "/verified"
    const alias = process.platform === "win32" ? "C:\\alias" : "/alias"
    mocks.approvedThreads.mockReturnValue([{ path: canonicalPath, canonicalPath }])
    mocks.validate.mockResolvedValueOnce(canonicalPath)
    await createThreadService({ workspacePath: alias })
    expect(mocks.create.mock.lastCall?.[1].workspacePathProvenance).toEqual({ path: alias, canonicalPath })
  })

  it("strips user-supplied proof for a path without an approved binding", async () => {
    await createThreadService({
      workspacePath: "/unapproved",
      workspacePathProvenance: { path: "/unapproved", canonicalPath: "/unapproved" }
    })
    expect(mocks.create.mock.lastCall?.[1]).not.toHaveProperty("workspacePathProvenance")
  })

  it("starts a new desktop conversation with the available Maodou preference", async () => {
    mocks.initialModel.mockReturnValue({ ref: MAODOU_PRO_MODEL_REF })
    const thread = await createThreadService(undefined, { modelPriority: "maodou" })
    expect(mocks.initialModel).toHaveBeenCalledExactlyOnceWith(MAODOU_PRO_MODEL_REF)
    expect(thread.metadata).toMatchObject({ model: MAODOU_PRO_MODEL_REF, preferMaodou: true })
  })

  it("only marks the thread when Maodou was selected automatically", async () => {
    mocks.initialModel.mockReturnValue({ ref: "custom:default" })
    const fallback = await createThreadService(undefined, { modelPriority: "maodou" })
    expect(fallback.metadata).toMatchObject({ model: "custom:default" })
    expect(fallback.metadata).not.toHaveProperty("preferMaodou")

    const explicit = await createThreadService(
      { model: MAODOU_PRO_MODEL_REF, preferMaodou: true },
      { modelPriority: "maodou" }
    )
    expect(explicit.metadata).toMatchObject({ model: MAODOU_PRO_MODEL_REF })
    expect(explicit.metadata).not.toHaveProperty("preferMaodou")
    expect(mocks.initialModel).toHaveBeenCalledOnce()
  })

  it.each(["custom:default", MAODOU_PRO_MODEL_REF, "builtin:maodou-ultra"])(
    "keeps the saved default %s on the normal routing path", async ref => {
      mocks.storedDefault.mockReturnValueOnce(ref)
      mocks.initialModel.mockReturnValue({ ref })
      const thread = await createThreadService(undefined, { modelPriority: "default" })
      expect(mocks.initialModel).toHaveBeenCalledExactlyOnceWith(ref)
      expect(thread.metadata?.model).toBe(ref)
      expect(thread.metadata).not.toHaveProperty("preferMaodou")
    }
  )

  it("applies changes only to new desktop conversations without an explicit selection", async () => {
    mocks.initialModel.mockImplementation((ref: string) => ({ ref }))
    const first = await createThreadService(undefined, { modelPriority: "maodou" })
    const second = await createThreadService(undefined, { modelPriority: "default" })
    const explicit = await createThreadService(
      { model: "custom:manual", preferMaodou: true }, { modelPriority: "default" }
    )
    await createThreadService()
    expect(first.metadata).toMatchObject({ model: MAODOU_PRO_MODEL_REF, preferMaodou: true })
    expect(second.metadata?.model).toBe("custom:default")
    expect(explicit.metadata?.model).toBe("custom:manual")
    expect(explicit.metadata).not.toHaveProperty("preferMaodou")
    expect(mocks.initialModel).toHaveBeenCalledTimes(2)
    expect(mocks.storedDefault).toHaveBeenCalledOnce()
  })
})
