import { afterEach, describe, expect, it, vi } from "vitest"
import { onOpenResourcePanelOverlay } from "./resource-panel-overlay-events"
import {
  beginOpenResourcePreviewIntent,
  SIDE_TAB_PREVIEW_EVENT,
  emitOpenResourcePreview,
  emitReloadResourcePreview,
  invalidateOpenResourcePreviewIntent,
  isCurrentOpenResourcePreviewIntent,
  onOpenResourcePreview,
  openToolFilePreview,
  onReloadResourcePreview,
  type OpenResourcePreviewDetail
} from "./resource-preview-events"

function installWindow(platform: NodeJS.Platform): void {
  const fakeWindow = Object.assign(new EventTarget(), {
    electron: { process: { platform } }
  })
  vi.stubGlobal("window", fakeWindow)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("resource preview events", () => {
  it.each([
    ["/tmp/./child.txt", "/tmp/child.txt", true],
    ["/tmp/child.txt", "/tmp/parent.txt", false],
    ["/tmp/child.txt ", "/tmp/child.txt", false],
    ["../shared/child.txt", "/repo/shared/child.txt", true],
    ["../shared/child.txt", "/repo/other/child.txt", false]
  ] as const)("checks the recorded child path %s against %s", async (recorded, authorized, sameFile) => {
    installWindow("darwin")
    Object.assign(window, { api: { workspace: { authorizeToolFilePreview: async () => ({
      success: true, external: true, grant: "grant", filePath: authorized
    }) } } })
    const preview = new Promise<OpenResourcePreviewDetail>(resolve => onOpenResourcePreview(resolve))
    openToolFilePreview("parent", "reused-call", recorded, { requireRecordedPath: true, workspacePath: "/repo/project" })
    const detail = await preview
    expect(detail.filePath).toBe(sameFile ? authorized : recorded)
    expect(detail.externalPreviewGrant).toBe(sameFile ? "grant" : undefined)
    expect(detail.toolCallId).toBe(sameFile ? "reused-call" : undefined)
  })

  it("uses one browser request for an ordinary HTML click, but preserves explicit diff, external grants and unsupported hosts", async () => {
    installWindow("darwin")
    const get = vi.fn(async () => "/repo")
    Object.assign(window, { api: { workspace: { get } } })
    const preview = vi.fn()
    const browser = vi.fn(() => true)
    const stop = onOpenResourcePanelOverlay(browser)
    onOpenResourcePreview(preview)
    emitOpenResourcePreview({ threadId: "html-click", filePath: "/pages/demo.html", workspacePathKind: "relative" })
    await vi.waitFor(() => expect(browser).toHaveBeenCalledExactlyOnceWith({
      mode: "browser", ownerThreadId: "html-click", browserUrl: "file:///repo/pages/demo.html"
    }))
    expect(preview).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledWith("html-click")
    expect(get).toHaveBeenCalledOnce()
    emitOpenResourcePreview({ threadId: "html-click", filePath: "demo.html", turnFile: { turn: "t", id: 1 } })
    emitOpenResourcePreview({ threadId: "html-click", filePath: "/external.html", externalPreviewGrant: "grant" })
    expect(preview).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenCalledOnce()
    stop()
    emitOpenResourcePreview({ threadId: "html-click", filePath: "demo.html" })
    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(3))
  })

  it("opens explicit absolute HTML outside the workspace without any workspace lookup", () => {
    installWindow("darwin")
    const get = vi.fn(async () => "/repo")
    Object.assign(window, { api: { workspace: { get } } })
    const browser = vi.fn(() => true)
    const preview = vi.fn()
    onOpenResourcePanelOverlay(browser)
    onOpenResourcePreview(preview)
    emitOpenResourcePreview({ threadId: "external", filePath: "/tmp/report #.html", workspacePathKind: "absolute" })
    expect(browser).toHaveBeenCalledOnce()
    expect(browser).toHaveBeenCalledWith({ mode: "browser", ownerThreadId: "external", browserUrl: "file:///tmp/report%20%23.html" })
    expect(get).not.toHaveBeenCalled()
    expect(preview).not.toHaveBeenCalled()
  })

  it("uses the original preview for BTW, explicit side tabs, and non-HTML files without checking browser eligibility", () => {
    installWindow("darwin")
    const get = vi.fn(async () => "/repo")
    Object.assign(window, { api: { workspace: { get } } })
    const browser = vi.fn(() => true)
    const preview = vi.fn()
    const sidePreview = vi.fn()
    onOpenResourcePanelOverlay(browser)
    onOpenResourcePreview(preview)
    onOpenResourcePreview(sidePreview, SIDE_TAB_PREVIEW_EVENT)
    emitOpenResourcePreview({ threadId: "btw-12345678-1234-1234-1234-123456789abc-abcdefab-abcd-abcd-abcd-abcdefabcdef", filePath: "page.html" })
    emitOpenResourcePreview({ threadId: "thread", filePath: "page.html" }, SIDE_TAB_PREVIEW_EVENT)
    emitOpenResourcePreview({ threadId: "thread", filePath: "notes.md" })
    expect(preview).toHaveBeenCalledTimes(2)
    expect(sidePreview).toHaveBeenCalledOnce()
    expect(get).not.toHaveBeenCalled()
    expect(browser).not.toHaveBeenCalled()
  })

  it("discards an unresolved HTML click when its preview intent is cancelled", async () => {
    installWindow("darwin")
    let resolve!: (url: string) => void
    Object.assign(window, { api: { workspace: { get: () => new Promise<string>(done => { resolve = done }) } } })
    const browser = vi.fn(() => true)
    const preview = vi.fn()
    onOpenResourcePanelOverlay(browser)
    onOpenResourcePreview(preview)
    emitOpenResourcePreview({ threadId: "closed", filePath: "page.html" })
    invalidateOpenResourcePreviewIntent("closed")
    resolve("/repo")
    await Promise.resolve()
    expect(browser).not.toHaveBeenCalled()
    expect(preview).not.toHaveBeenCalled()
  })

  it("uses the previous preview when a relative HTML path has no workspace", async () => {
    installWindow("darwin")
    const get = vi.fn(async () => null)
    Object.assign(window, { api: { workspace: { get } } })
    const browser = vi.fn(() => true)
    const preview = vi.fn()
    onOpenResourcePanelOverlay(browser)
    onOpenResourcePreview(preview)
    emitOpenResourcePreview({ threadId: "denied", filePath: "outside.html" })
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce())
    expect(browser).not.toHaveBeenCalled()
  })

  it("drops an older HTML lookup when the user clicks another file first", async () => {
    installWindow("darwin")
    let resolveWorkspace!: (path: string) => void
    Object.assign(window, { api: { workspace: { get: () => new Promise<string>(resolve => { resolveWorkspace = resolve }) } } })
    const browser = vi.fn(() => true)
    const preview = vi.fn()
    onOpenResourcePanelOverlay(browser)
    onOpenResourcePreview(preview)
    emitOpenResourcePreview({ threadId: "latest-file", filePath: "first.html" })
    emitOpenResourcePreview({ threadId: "latest-file", filePath: "second.md" })
    resolveWorkspace("/repo")
    await Promise.resolve()
    expect(browser).not.toHaveBeenCalled()
    expect(preview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filePath: "second.md" }))
  })

  it("publishes file reloads independently of open intents", () => {
    installWindow("linux")
    const open = vi.fn()
    const reload = vi.fn()
    const stopOpening = onOpenResourcePreview(open)
    const stopReloading = onReloadResourcePreview(reload)
    const intent = beginOpenResourcePreviewIntent("thread-1")
    const change = { workspacePath: "/workspace", paths: ["src/index.ts"] }

    emitReloadResourcePreview(change)
    expect(reload).toHaveBeenCalledExactlyOnceWith(change)
    expect(open).not.toHaveBeenCalled()
    expect(isCurrentOpenResourcePreviewIntent("thread-1", intent, 0)).toBe(true)

    stopReloading()
    emitReloadResourcePreview(change)
    expect(reload).toHaveBeenCalledTimes(1)
    stopOpening()
  })

  it("carries POSIX tool absolute intent through the event", () => {
    installWindow("linux")
    let received: OpenResourcePreviewDetail | null = null
    const cleanup = onOpenResourcePreview((detail) => {
      received = detail
    })

    emitOpenResourcePreview({
      threadId: "thread-1",
      filePath: "/tmp/report.md",
      toolCallId: "call-1"
    })

    expect(received).toMatchObject({
      filePath: "/tmp/report.md",
      intentId: expect.any(Number),
      toolCallId: "call-1",
      workspacePathKind: "absolute"
    })
    cleanup()
  })

  it("preserves an intent reserved before asynchronous authorization", () => {
    installWindow("linux")
    const received: OpenResourcePreviewDetail[] = []
    const cleanup = onOpenResourcePreview((detail) => received.push(detail))
    const earlierIntent = beginOpenResourcePreviewIntent("thread-1")
    const laterIntent = beginOpenResourcePreviewIntent("thread-1")

    emitOpenResourcePreview({
      threadId: "thread-1",
      filePath: "/tmp/later.md",
      intentId: laterIntent
    })
    emitOpenResourcePreview({
      threadId: "thread-1",
      filePath: "/tmp/earlier.md",
      intentId: earlierIntent
    })

    expect(received.map((detail) => detail.intentId)).toEqual([laterIntent, earlierIntent])
    expect(isCurrentOpenResourcePreviewIntent("thread-1", laterIntent, 0)).toBe(true)
    expect(isCurrentOpenResourcePreviewIntent("thread-1", earlierIntent, 0)).toBe(false)
    invalidateOpenResourcePreviewIntent("thread-1")
    expect(isCurrentOpenResourcePreviewIntent("thread-1", laterIntent, 0)).toBe(false)
    expect(beginOpenResourcePreviewIntent("thread-1")).toBeGreaterThan(laterIntent)
    expect(isCurrentOpenResourcePreviewIntent("thread-1", laterIntent, 0)).toBe(false)
    cleanup()
  })

  it("preserves explicit file-tree-relative intent", () => {
    installWindow("linux")
    let received: OpenResourcePreviewDetail | null = null
    const cleanup = onOpenResourcePreview((detail) => {
      received = detail
    })

    emitOpenResourcePreview({
      threadId: "thread-1",
      filePath: "/src/index.ts",
      workspacePathKind: "relative"
    })

    expect(received).toMatchObject({
      filePath: "/src/index.ts",
      workspacePathKind: "relative"
    })
    cleanup()
  })

  it("keeps sent content and the original Markdown image base as separate workspace paths", () => {
    installWindow("darwin")
    const received: OpenResourcePreviewDetail[] = []
    const cleanup = onOpenResourcePreview((detail) => received.push(detail))
    emitOpenResourcePreview({
      threadId: "bot-thread",
      filePath: "/workspace/.bot-deliveries/hash/report.md",
      markdownBasePath: "/workspace/reports/report.md",
      workspacePathKind: "absolute"
    })
    expect(received[0]).toMatchObject({
      filePath: "/workspace/.bot-deliveries/hash/report.md",
      markdownBasePath: "/workspace/reports/report.md",
      workspacePathKind: "absolute"
    })
    expect(received[0].externalPreviewGrant).toBeUndefined()
    cleanup()
  })

  it("does not let an unissued numeric intent poison later preview ordering", () => {
    installWindow("linux")
    let received: OpenResourcePreviewDetail | null = null
    const cleanup = onOpenResourcePreview((detail) => {
      received = detail
    })

    emitOpenResourcePreview({
      threadId: "thread-poison",
      filePath: "/tmp/report.md",
      intentId: Number.MAX_SAFE_INTEGER
    })

    expect(received).not.toBeNull()
    expect((received as OpenResourcePreviewDetail | null)?.intentId).not.toBe(
      Number.MAX_SAFE_INTEGER
    )
    cleanup()
  })
})
