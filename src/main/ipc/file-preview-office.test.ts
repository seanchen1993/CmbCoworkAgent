import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ToolFilePreviewGrantRequest,
  ToolFilePreviewGrantResult,
  WorkspaceFilePreviewReadRequest,
  WorkspaceFilePreviewReadResult
} from "../../shared/workspace-file-preview"

const mocks = vi.hoisted(() => ({
  readText: vi.fn(),
  workspace: vi.fn(),
  grant: vi.fn(),
  authorizeToolFile: vi.fn(),
  groupWorkspace: vi.fn()
}))
vi.mock("../bots/local-service", () => ({ getBotGroupFileWorkspace: mocks.groupWorkspace }))
vi.mock("../thread-metadata-hydration/client", () => ({
  readThreadWorkspacePathInWorker: mocks.workspace
}))
vi.mock("../services/external-file-read-tokens", () => ({
  resolveExternalFileReadGrant: mocks.grant,
  revokeExternalFileReadGrantsForOwner: vi.fn()
}))
vi.mock("../services/trusted-tool-file-preview", () => ({
  authorizeTrustedToolFilePreview: mocks.authorizeToolFile
}))
vi.mock("../workspace-file-preview/client", () => ({
  getWorkspaceFilePreviewClient: () => ({ readText: mocks.readText, cancelLatest: vi.fn() })
}))
vi.mock("../workspace-file-preview/media-protocol", () => ({
  workspaceFilePreviewMediaRegistry: {
    revokeLane: vi.fn(),
    revokeOwner: vi.fn(),
    revokeUrl: vi.fn()
  }
}))
import { registerWorkspaceFilePreviewHandlers } from "./file-preview"

const event = { sender: { id: 121, isDestroyed: () => false, once: vi.fn() } }
type Handler<Request, Result> = (senderEvent: typeof event, request: Request) => Promise<Result>
const handlers = new Map<string, unknown>()
const canReadThreadHistory = vi.fn<(event: IpcMainInvokeEvent, threadId: string) => boolean>()
registerWorkspaceFilePreviewHandlers({
  handle: (name: string, handler: unknown) => handlers.set(name, handler)
} as unknown as IpcMain, undefined, canReadThreadHistory)
const readHandler = handlers.get("workspace:filePreviewRead") as Handler<
  WorkspaceFilePreviewReadRequest, WorkspaceFilePreviewReadResult
>
const authorizeToolFile = handlers.get("workspace:authorizeToolFilePreview") as Handler<
  ToolFilePreviewGrantRequest, ToolFilePreviewGrantResult
>
const read = (request: WorkspaceFilePreviewReadRequest) =>
  readHandler(event, request)
const request = (): WorkspaceFilePreviewReadRequest => ({
  source: { threadId: "owning-thread", filePath: "result.xlsx", workspacePathKind: "relative" },
  lane: "office-test",
  requestToken: "one-request"
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.workspace.mockResolvedValue("/authoritative/workspace")
  mocks.groupWorkspace.mockReturnValue("/authoritative/group-g")
  mocks.readText.mockResolvedValue({ result: { success: true, content: "existing text" } })
  canReadThreadHistory.mockReturnValue(false)
})

describe("Tool file preview checks history ownership before issuing a grant", () => {
  const source = { threadId: "owning-thread", toolCallId: "file-call" }

  it("denies an untrusted renderer or an unowned thread before looking up the workspace", async () => {
    canReadThreadHistory.mockImplementation((requestEvent, threadId) =>
      requestEvent.sender.id === event.sender.id && threadId === source.threadId
    )
    const untrustedEvent = { sender: { ...event.sender, id: 122 } }
    await expect(authorizeToolFile(untrustedEvent, source)).resolves.toMatchObject({ success: false })
    await expect(authorizeToolFile(event, { ...source, threadId: "unowned-thread" }))
      .resolves.toMatchObject({ success: false })
    expect(mocks.workspace).not.toHaveBeenCalled()
    expect(mocks.authorizeToolFile).not.toHaveBeenCalled()
  })

  it("denies the grant when access is lost while reading the workspace", async () => {
    const workspace = Promise.withResolvers<string>()
    canReadThreadHistory.mockReturnValue(true)
    mocks.workspace.mockReturnValueOnce(workspace.promise)
    const result = authorizeToolFile(event, source)
    expect(mocks.workspace).toHaveBeenCalledWith(source.threadId)
    canReadThreadHistory.mockReturnValue(false)
    workspace.resolve("/authoritative/workspace")
    await expect(result).resolves.toMatchObject({ success: false })
    expect(mocks.authorizeToolFile).not.toHaveBeenCalled()
  })

  it("passes an owned thread to the existing grant issuer", async () => {
    canReadThreadHistory.mockReturnValue(true)
    const grant = {
      success: true, external: true, filePath: "/files/result.txt", grant: "grant", expiresAt: 100
    }
    mocks.authorizeToolFile.mockReturnValueOnce(grant)
    await expect(authorizeToolFile(event, source)).resolves.toEqual(grant)
    expect(canReadThreadHistory).toHaveBeenCalledTimes(2)
    expect(mocks.authorizeToolFile).toHaveBeenCalledWith(
      source.threadId, source.toolCallId, event.sender.id, "/authoritative/workspace"
    )
  })
})

describe("Office opt-in uses the existing preview trust boundary", () => {
  it("reads retained group history from its authoritative workspace without an execution thread", async () => {
    expect(
      await read({
        ...request(),
        source: {
          threadId: "group-files-g",
          botGroupId: "g",
          filePath: "report.md",
          workspacePathKind: "relative"
        }
      })
    ).toMatchObject({ success: true })
    expect(mocks.groupWorkspace).toHaveBeenCalledWith("g")
    expect(mocks.workspace).not.toHaveBeenCalled()
    expect(mocks.readText).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "group-files-g", filePath: "report.md" }),
      "/authoritative/group-g",
      0,
      expect.any(String),
      undefined
    )
  })

  it("rejects deleted groups, malformed group IDs and mixed external grants before reading", async () => {
    mocks.groupWorkspace.mockImplementationOnce(() => {
      throw new Error("Group unavailable")
    })
    expect(
      await read({
        ...request(),
        source: { ...request().source, botGroupId: "g" }
      } as WorkspaceFilePreviewReadRequest)
    ).toMatchObject({ success: false })
    for (const source of [
      { threadId: "group-files-g", botGroupId: "../g", filePath: "report.md" },
      { externalGrant: "grant", botGroupId: "g", filePath: "/private/report.md" }
    ]) {
      expect(await read({ ...request(), source } as WorkspaceFilePreviewReadRequest)).toMatchObject(
        { success: false, errorCode: "invalid-request" }
      )
    }
    expect(mocks.workspace).not.toHaveBeenCalled()
    expect(mocks.readText).not.toHaveBeenCalled()
    expect(mocks.grant).not.toHaveBeenCalled()
  })

  it("passes explicit opt-in only after resolving the authoritative workspace", async () => {
    const office = { kind: "spreadsheet", sheets: [], truncated: false }
    mocks.readText.mockResolvedValue({ result: { success: true, content: "", office } })
    expect(await read({ ...request(), officePreview: true })).toMatchObject({
      success: true,
      office
    })
    expect(mocks.workspace).toHaveBeenCalledWith("owning-thread")
    expect(mocks.readText).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "owning-thread", filePath: "result.xlsx" }),
      "/authoritative/workspace",
      0,
      expect.any(String),
      true
    )
  })

  it("leaves ordinary callers on their original text route", async () => {
    expect(await read(request())).toEqual({ success: true, content: "existing text" })
    expect(mocks.readText.mock.calls[0][4]).toBeUndefined()
  })

  it("rejects malformed opt-in values before resolving or reading a source", async () => {
    for (const officePreview of [false, "true", {}, 1]) {
      expect(
        await read({ ...request(), officePreview } as unknown as WorkspaceFilePreviewReadRequest)
      ).toMatchObject({
        success: false,
        errorCode: "invalid-request",
        error: "Invalid workspace file preview request: offset or Office option"
      })
    }
    expect(mocks.workspace).not.toHaveBeenCalled()
    expect(mocks.readText).not.toHaveBeenCalled()
  })

  it("does not let the display flag bypass an invalid external grant", async () => {
    mocks.grant.mockResolvedValue({ error: "Access denied: invalid grant" })
    expect(
      await read({
        ...request(),
        source: { externalGrant: "expired", filePath: "/other/result.docx" },
        officePreview: true
      })
    ).toMatchObject({ success: false })
    expect(mocks.readText).not.toHaveBeenCalled()
  })

  it("fails closed on unknown workspace rather than treating the filename as local authority", async () => {
    mocks.workspace.mockResolvedValue(undefined)
    expect(await read({ ...request(), officePreview: true })).toMatchObject({ success: false })
    expect(mocks.readText).not.toHaveBeenCalled()
  })
})
