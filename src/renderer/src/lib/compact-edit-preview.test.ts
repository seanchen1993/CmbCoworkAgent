import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  TurnFileToolReview,
  TurnFileToolReviewResult
} from "../../../shared/turn-file-changes"
import type { ToolFilePreviewGrantResult } from "../../../shared/workspace-file-preview"
import {
  beginOpenResourcePreviewIntent,
  clearLegacyEditReplacements,
  getLegacyEditReplacement,
  invalidateOpenResourcePreviewIntent,
  onOpenResourcePreview,
  openToolFilePreview,
  rememberLegacyEditReplacement,
  SIDE_TAB_PREVIEW_EVENT
} from "@/lib/resource-preview-events"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { toast } from "sonner"
import { CompactEditDetail, openCompactFileForTool, readCompactFileReview } from "../components/chat/compact-edit-detail"
import { matchSavedEditReplacement, savedPatchReviewRows } from "./diff-utils"
import { useAppStore } from "./store"

vi.mock("../components/chat/TurnFileCard", () => ({
  createTurnPatchReader: () => (thread: string, turn: string, id: number) => window.api.turnFiles.patch(thread, turn, id),
  TurnPatchView: () => null
}))

const saved: TurnFileToolReview = {
  turn: "turn",
  file: { id: 2, path: "second/view.ts", currentPath: "/repo/second/view.ts", added: 2, removed: 1 }
}
const rebound: TurnFileToolReview = {
  ...saved,
  file: { ...saved.file, currentPath: null },
  trustedPreviewPath: "/old-repo/second/view.ts"
}
function setup(platform: NodeJS.Platform = "darwin") {
  const reviewForTool = vi.fn(async (): Promise<TurnFileToolReviewResult> => saved)
  const patch = vi.fn()
  const authorize = vi.fn(
    async (): Promise<ToolFilePreviewGrantResult> => ({ success: false, error: "expired" })
  )
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      api: {
        turnFiles: { reviewForTool, patch },
        workspace: { authorizeToolFilePreview: authorize }
      },
      electron: { process: { platform } }
    })
  )
  const opened = vi.fn()
  onOpenResourcePreview(opened)
  return { reviewForTool, patch, authorize, opened }
}

function previewTrigger(surface: "main" | "side" | "bot" = "main"): HTMLButtonElement {
  const ancestor = surface === "main" ? "[data-chat-workspace-read-preview]" :
    surface === "side" ? "[data-btw-pane]" : "[data-chat-surface=bot]"
  return { closest: (selector: string) => selector === ancestor ? {} : null } as HTMLButtonElement
}

afterEach(() => vi.unstubAllGlobals())
describe("compact edit file preview", () => {
  it("keeps other conversations responsive while a stopped edit holds its thread's review queue", async () => {
    const { reviewForTool } = setup()
    const slowStop = Promise.withResolvers<TurnFileToolReviewResult>()
    const recorded = { trustedPreviewPath: "/repo/notes.txt", editCounts: { added: 2, removed: 1 } }
    reviewForTool.mockImplementationOnce(() => slowStop.promise).mockResolvedValue(recorded)
    const leaving = new AbortController()
    const skipped = new AbortController()
    const visible = new AbortController().signal
    const old = readCompactFileReview("A", "old", "first", undefined, leaving.signal)
    await Promise.resolve()
    leaving.abort()
    const cancelled = readCompactFileReview("A", "hidden", "second", undefined, skipped.signal)
    skipped.abort()
    const next = readCompactFileReview("A", "next", "third", undefined, visible)
    const other = readCompactFileReview("B", "visible", "fourth", undefined, visible)
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(reviewForTool.mock.calls).toEqual([["A", "old", "first"], ["B", "visible", "fourth"]])
      await expect(other).resolves.toEqual({ path: recorded.trustedPreviewPath, counts: recorded.editCounts })
    } finally {
      slowStop.resolve(recorded)
      await Promise.all([old, cancelled, next, other])
    }
    expect(await old).toBeNull()
    expect(await cancelled).toBeNull()
    expect(await next).toEqual({ path: recorded.trustedPreviewPath, counts: recorded.editCounts })
    expect(reviewForTool.mock.calls.at(-1)).toEqual(["A", "next", "third"])
    expect(reviewForTool).toHaveBeenCalledTimes(3)
  })

  it("discards the turn patch when a second edit changes ownership during the read", async () => {
    const { patch, reviewForTool } = setup()
    patch.mockImplementation(async () => {
      reviewForTool.mockResolvedValue({ trustedPreviewPath: "/repo/second/view.ts" })
      return "@@ -1 +1 @@\n-old\n+new\n"
    })
    const { createTurnPatchReader } = await vi.importActual<typeof import("../components/chat/TurnFileCard")>(
      "../components/chat/TurnFileCard"
    )
    const readPatch = createTurnPatchReader()
    const signal = new AbortController().signal
    await expect(readPatch("thread", "turn", 2, signal, { messageId: "msg", callId: "call" }))
      .rejects.toThrow("无法将本轮差异归属到这次编辑")
    await expect(readPatch("thread", "turn", 2, signal)).resolves.toContain("+new")
    expect(reviewForTool).toHaveBeenCalledTimes(1)
  })
  it("reads the counts for a closed row and skips canceled or oversized reviews", async () => {
    const { patch, reviewForTool } = setup()
    patch.mockResolvedValue("--- a/alpha.txt\n+++ b/alpha.txt\n@@ -1,2 +1,2 @@\n-alpha original\n+alpha confirmed\n alpha keep\n")
    const signal = new AbortController().signal
    const replacement = { before: "original", after: "confirmed", occurrences: 1 }
    await expect(readCompactFileReview("thread", "msg", "call", replacement, signal))
      .resolves.toEqual({ counts: { added: 1, removed: 1 }, path: saved.file.currentPath })
    expect(patch).toHaveBeenCalledExactlyOnceWith("thread", "turn", 2)
    await expect(readCompactFileReview("thread", "msg", "call", replacement, AbortSignal.abort()))
      .resolves.toBeNull()
    expect(reviewForTool).toHaveBeenCalledTimes(1)
    reviewForTool.mockResolvedValueOnce({ ...saved, file: { ...saved.file, added: 2100, removed: 2100 } })
    await expect(readCompactFileReview("thread", "msg", "call", replacement, signal))
      .resolves.toEqual({ path: saved.file.currentPath })
    expect(patch).toHaveBeenCalledTimes(1)
  })
  it("uses an edit's recorded counts without loading the turn patch", async () => {
    const { patch, reviewForTool } = setup()
    reviewForTool.mockResolvedValueOnce({ ...saved, editCounts: { added: 1, removed: 1 } })
    const signal = new AbortController().signal
    await expect(readCompactFileReview("thread", "msg", "call", undefined, signal))
      .resolves.toEqual({ counts: { added: 1, removed: 1 }, path: saved.file.currentPath })
    await expect(readCompactFileReview("thread", "msg", "call", undefined, signal))
      .resolves.toEqual({ path: saved.file.currentPath })
    expect(patch).not.toHaveBeenCalled()
  })
  it("retains trusted and archived paths independently of line counts or patch contents", async () => {
    const { patch, reviewForTool } = setup()
    const signal = new AbortController().signal
    const replacement = { before: "original", after: "confirmed", occurrences: 1 }
    const review = () => readCompactFileReview("thread", "msg", "call", replacement, signal)
    reviewForTool.mockResolvedValueOnce({ trustedPreviewPath: "/repo/redirected.ts" })
    await expect(review()).resolves.toEqual({ path: "/repo/redirected.ts" })
    reviewForTool.mockResolvedValueOnce({ archivedPath: "/repo/archived.ts" })
    await expect(review()).resolves.toEqual({ path: "/repo/archived.ts" })
    expect(patch).not.toHaveBeenCalled()
    patch.mockRejectedValueOnce(new Error("历史快照已清理"))
    await expect(review()).resolves.toEqual({ path: saved.file.currentPath })
    expect(patch).toHaveBeenCalledExactlyOnceWith("thread", "turn", 2)
  })
  it("includes saved context only when the patch represents the requested replacement", () => {
    const rows = savedPatchReviewRows(
      "--- a/alpha.txt\n+++ b/alpha.txt\n@@ -1,2 +1,2 @@\n-alpha original\n+alpha confirmed\n alpha keep\n"
    )
    const replacement = { before: "original", after: "confirmed", occurrences: 1 }
    expect(matchSavedEditReplacement(rows, replacement)).toEqual({ added: 1, removed: 1, rows })
    expect(rows[2]).toMatchObject({ kind: "context", text: "alpha keep", oldLine: 2, newLine: 2 })
    expect(matchSavedEditReplacement(rows, { ...replacement, after: "other" })).toBeNull()
    expect(matchSavedEditReplacement([...rows, { kind: "add", text: "a separate write" }], replacement)).toBeNull()
  })

  it("rejects a different rewrite without expanding hypothetical replacements", () => {
    const rows = savedPatchReviewRows("@@ -1 +1 @@\n-" + "a".repeat(120_000) + "\n+unrelated\n")
    expect(matchSavedEditReplacement(rows, { before: "a", after: "b".repeat(5_000), occurrences: 1 })).toBeNull()
  })
  it("keeps the exact edit when matching optional neighbors would rescan too much text", () => {
    const nearbyLine = "a".repeat(150_000)
    const rows = savedPatchReviewRows(`@@ -1,3 +1,3 @@\n-${nearbyLine}\n+${"b".repeat(nearbyLine.length)}\n keep\n-before\n+after\n`)
    const match = matchSavedEditReplacement(rows, {
      before: "before", after: "after", occurrences: 1,
      neighbors: [
        { before: "a", after: "b", occurrences: nearbyLine.length, alreadyApplied: true },
        { before: "a", after: "c", occurrences: nearbyLine.length, alreadyApplied: true }
      ]
    })
    expect(match).toMatchObject({ added: 1, removed: 1 })
    expect(match?.rows.map(row => row.text)).toEqual(["keep", "before", "after"])
  })
  it("renders retained edit hunks with their original coordinates", () => {
    expect(savedPatchReviewRows([{
      oldStart: 17, oldLines: 2, newStart: 18, newLines: 2,
      lines: ["-previous revision", "+next revision", " unchanged"]
    }])).toEqual([
      { kind: "del", oldLine: 17, text: "previous revision" },
      { kind: "add", newLine: 18, text: "next revision" },
      { kind: "context", oldLine: 18, newLine: 19, text: "unchanged" }
    ])
  })
  it("separates two edits of the same file and counts an actual 1600-line replacement", () => {
    const rows = savedPatchReviewRows("--- a/test\n+++ b/test\n@@ -1,3 +1,3 @@\n-first=ORANGE\n+first=AMBER\n keep\n-last=PURPLE\n+last=VIOLET\n")
    const first = matchSavedEditReplacement(rows, { before: "ORANGE", after: "AMBER", occurrences: 1 })
    expect(first?.rows.map(row => row.text)).toEqual(["first=ORANGE", "first=AMBER", "keep"])
    const last = matchSavedEditReplacement(rows, { before: "PURPLE", after: "VIOLET", occurrences: 1 })
    expect(last?.rows.map(row => row.text)).toEqual(["keep", "last=PURPLE", "last=VIOLET"])
    const reviewedLast = matchSavedEditReplacement(rows, {
      before: "PURPLE", after: "VIOLET", occurrences: 1,
      neighbors: [{ before: "ORANGE", after: "AMBER", occurrences: 1, alreadyApplied: true }]
    })
    expect(reviewedLast?.rows.map(row => [row.kind, row.text])).toEqual([
      ["context", "first=AMBER"], ["context", "keep"], ["del", "last=PURPLE"], ["add", "last=VIOLET"]
    ])
    const before = Array.from({ length: 1600 }, (_, index) => `-${index} LEGACY\n`).join("")
    const after = Array.from({ length: 1600 }, (_, index) => `+${index} CURRENT\n`).join("")
    const bulk = savedPatchReviewRows("--- a/test\n+++ b/test\n@@ -1,1600 +1,1600 @@\n" + before + after)
    expect(matchSavedEditReplacement(bulk, { before: "LEGACY", after: "CURRENT", occurrences: 1600 }))
      .toMatchObject({ added: 1600, removed: 1600 })
  })
  it("uses only the requested path for a read without a successful tool result", async () => {
    const { opened, authorize } = setup()
    await openCompactFileForTool("thread", "missing-read", undefined, "missing.ts", previewTrigger(), {
      readWorkspacePath: "/repo"
    })
    expect(authorize).not.toHaveBeenCalled()
    expect(opened.mock.calls[0][0]).toMatchObject({ filePath: "missing.ts", workspacePathKind: "relative" })
    expect(opened.mock.calls[0][0].toolCallId).toBeUndefined()
    expect(opened.mock.calls[0][0].turnFileSource).toBeUndefined()
  })

  it.each([
    ["darwin", "/repo", "./src/main.ts", "/repo/src/main.ts", "/repo/README.md"],
    ["darwin", "/repo", "/repo/src/literal\\name.ts", "/repo/src/literal\\name.ts", "/repo/README.md"],
    ["darwin", "/repo", " literal\\name.ts", "/repo/ literal\\name.ts", "/repo/README.md"],
    ["win32", "C:\\Repo", " report.ts", "C:/Repo/ report.ts", "C:/Repo/README.md"],
    ["win32", "C:\\Repo", "src\\main.ts", "C:/Repo/src/main.ts", "C:/Repo/README.md"]
  ] as const)("uses absolute workspace tabs for old and verified reads on %s", async (
    platform, workspace, requested, first, second
  ) => {
    const { opened, authorize, reviewForTool } = setup(platform)
    const trigger = previewTrigger()
    reviewForTool.mockResolvedValueOnce(null).mockResolvedValueOnce({ trustedPreviewPath: second })
    authorize.mockResolvedValueOnce({ success: true, external: false, filePath: second })
    const options = { readWorkspacePath: workspace }

    await openCompactFileForTool("thread", "earlier", "first", requested, trigger, options)
    expect(authorize).not.toHaveBeenCalled()
    await openCompactFileForTool("thread", "latest", "second", "README.md", trigger, options)
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ threadId: "thread", toolCallId: "second" })

    expect(opened.mock.calls.map(([detail]) => [
      detail.filePath, detail.workspacePathKind, detail.turnFileSource?.trigger?.deref()
    ])).toEqual([[first, "absolute", trigger], [second, "absolute", trigger]])
    for (const [detail] of opened.mock.calls) expect(detail.turnFile).toBeUndefined()
  })

  it("keeps a trailing space in an old read even when the ordinary viewer handles its file type", async () => {
    const { opened, reviewForTool } = setup("darwin")
    reviewForTool.mockResolvedValueOnce(null)
    await openCompactFileForTool("thread", "earlier", "first", "report.ts ", previewTrigger(), {
      readWorkspacePath: "/repo"
    })
    expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      filePath: "/repo/report.ts ", workspacePathKind: "absolute"
    }))
    expect(opened.mock.calls[0][0].turnFileSource).toBeUndefined()
  })

  it.each([
    ["report.docx", "/repo"],
    ["report.xlsx", "/repo"],
    ["report.pptx", "/repo"],
    ["report.html", "/repo"],
    ["diagram.drawio", "/repo"],
    ["photo.png", "/repo"],
    ["video.mp4", "/repo"],
    ["/repo-other/file.ts", "/repo"],
    ["../outside.txt", "/repo"],
    ["../repo/file.txt", "/repo"],
    ["local.ts", null]
  ])("keeps an ordinary preview for %s in workspace %s", async (path, workspace) => {
    const { opened, authorize, reviewForTool } = setup()
    reviewForTool.mockResolvedValueOnce(null)
    await openCompactFileForTool("thread", "msg", "call", path, previewTrigger(), {
      readWorkspacePath: workspace
    })
    expect(authorize).not.toHaveBeenCalled()
    expect(opened.mock.calls[0][0].filePath).toBe(path)
    expect(opened.mock.calls[0][0].turnFileSource).toBeUndefined()
  })

  it("opens a workspace text tab in side chat and retains the ordinary Bot and failure routes", async () => {
    const { opened, authorize, reviewForTool } = setup()
    const sideOpened = vi.fn()
    const sideTrigger = previewTrigger("side")
    onOpenResourcePreview(sideOpened, SIDE_TAB_PREVIEW_EVENT)
    reviewForTool
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("ambiguous")
      .mockRejectedValueOnce(Error("access denied"))
    for (const surface of ["bot", "side"] as const) {
      await openCompactFileForTool("thread", surface, "call", surface + ".ts", surface === "side" ? sideTrigger : previewTrigger(surface), {
        readWorkspacePath: "/repo"
      })
    }
    for (const name of ["ambiguous", "denied"]) {
      await openCompactFileForTool("thread", name, "call", name + ".ts", previewTrigger(), {
        readWorkspacePath: "/repo"
      })
    }
    expect(authorize).not.toHaveBeenCalled()
    expect(opened.mock.calls.map(([detail]) => [detail.filePath, detail.turnFileSource]))
      .toEqual([["bot.ts", undefined], ["ambiguous.ts", undefined], ["denied.ts", undefined]])
    expect(sideOpened).toHaveBeenCalledOnce()
    const [sidePreview] = sideOpened.mock.calls[0]
    expect(sidePreview).toMatchObject({ filePath: "/repo/side.ts", workspacePathKind: "absolute" })
    expect(sidePreview.turnFileSource?.trigger?.deref()).toBe(sideTrigger)
  })

  it("keeps the standard tool display on the ordinary preview route", async () => {
    const { opened, authorize } = setup()
    authorize.mockResolvedValueOnce({ success: true, external: false, filePath: "/repo/file.ts" })
    openToolFilePreview("thread", "call", "file.ts")
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce())
    expect(opened.mock.calls[0][0]).toMatchObject({ filePath: "/repo/file.ts", workspacePathKind: "absolute" })
    expect(opened.mock.calls[0][0].turnFileSource).toBeUndefined()
  })

  it.each([
    { platform: "darwin", requested: "folder/file.txt", actual: "/outside/file.txt" },
    { platform: "win32", requested: "folder\\file.txt", actual: "D:\\outside\\file.txt" }
  ] as const)("uses the verified read's exact path and grant only for its own occurrence on $platform", async ({
    platform, requested, actual
  }) => {
    const { opened, authorize, reviewForTool } = setup(platform)
    reviewForTool.mockResolvedValueOnce("ambiguous").mockResolvedValueOnce({ trustedPreviewPath: actual })
    authorize.mockResolvedValue({
      success: true, filePath: actual, external: true, grant: "later-read",
      expiresAt: Date.now() + 60_000
    })
    await openCompactFileForTool("thread", "old-read", "same-id", requested)
    expect(opened.mock.calls[0][0]).toMatchObject({ filePath: requested, workspacePathKind: "relative" })
    expect(opened.mock.calls[0][0].externalPreviewGrant).toBeUndefined()
    expect(authorize).not.toHaveBeenCalled()

    await openCompactFileForTool("thread", "new-read", "same-id", requested)
    expect(reviewForTool.mock.calls).toEqual([
      ["thread", "old-read", "same-id"], ["thread", "new-read", "same-id"]
    ])
    expect(opened.mock.calls[1][0]).toMatchObject({
      filePath: actual, workspacePathKind: "absolute", externalPreviewGrant: "later-read"
    })
  })
  it("opens the current file in the normal preview using the recorded path", async () => {
    const { opened, authorize } = setup()
    await openCompactFileForTool("thread", "msg", "c", "before-hook.ts", undefined, { preferCurrentFile: true })
    expect(opened.mock.calls[0][0]).toMatchObject({ filePath: saved.file.currentPath, workspacePathKind: "absolute" })
    expect(opened.mock.calls[0][0].turnFile).toBeUndefined()
    expect(authorize).not.toHaveBeenCalled()
  })
  it.each([
    { view: "harness", inspectorOpen: true, currentPath: "/repo/source.ts", opensInInspector: true },
    { view: "harness", inspectorOpen: true, currentPath: "/repo/notes.txt", opensInInspector: true },
    { view: "harness", inspectorOpen: true, currentPath: "/repo/sheet.csv", opensInInspector: false },
    { view: "harness", inspectorOpen: true, currentPath: "/other/source.ts", opensInInspector: false },
    { view: "harness", inspectorOpen: false, currentPath: "/repo/source.ts", opensInInspector: false },
    { view: "thread", inspectorOpen: true, currentPath: "/repo/source.ts", opensInInspector: false }
  ] as const)("routes the recorded edit file $currentPath in $view with inspector open $inspectorOpen", async ({
    view, inspectorOpen, currentPath, opensInInspector
  }) => {
    const { opened, authorize, reviewForTool } = setup()
    Object.assign(window, { localStorage: { getItem: () => "true" } })
    const state = useAppStore.getState()
    const focus = { threadId: "thread", runId: "workflow", agentIndex: 1, label: "Agent" }
    const readState = vi.spyOn(useAppStore, "getState").mockReturnValue({
      ...state, mainView: view, currentThreadId: "thread", showCustomizeView: false,
      workflowAgentFocusView: inspectorOpen ? focus : null,
      workflowInspectorTabs: inspectorOpen ? { threadId: "thread", open: [], closed: [], recentContent: { ids: [] } } : null
    })
    reviewForTool.mockResolvedValueOnce({ ...saved, file: { ...saved.file, currentPath } })
    const trigger = previewTrigger()
    try {
      await openCompactFileForTool("thread", "msg", "c", "before-hook.ts", trigger, {
        preferCurrentFile: true, readWorkspacePath: "/repo"
      })
      expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filePath: currentPath, workspacePathKind: "absolute" }))
      const sourceTrigger = opened.mock.calls[0][0].turnFileSource?.trigger?.deref()
      expect(sourceTrigger).toBe(opensInInspector ? trigger : undefined)
      expect(authorize).not.toHaveBeenCalled()
    } finally {
      readState.mockRestore()
    }
  })
  it("opens an exact archived patch for its existing file chip after a workspace change", async () => {
    const { opened, authorize, reviewForTool } = setup()
    const archivedPath = saved.file.currentPath!
    reviewForTool.mockResolvedValue({
      ...saved, file: { ...saved.file, currentPath: null }, archivedPath, hasEditPatch: true
    })
    await openCompactFileForTool("thread", "msg", "c", "before-hook.ts", undefined, { expectedPath: archivedPath })
    expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      filePath: saved.file.path,
      turnFile: expect.objectContaining({ turn: saved.turn, id: saved.file.id })
    }))
    await openCompactFileForTool("thread", "msg", "c", "before-hook.ts", undefined, { expectedPath: "/repo/other.ts" })
    expect(opened).toHaveBeenCalledOnce()
    expect(authorize).not.toHaveBeenCalled()
  })
  it("reports a retained filename without opening another edit or granting live access", async () => {
    const { opened, authorize, reviewForTool } = setup()
    const onResolvedPath = vi.fn()
    const notice = vi.spyOn(toast, "info").mockReturnValue(1)
    reviewForTool.mockResolvedValue({ archivedPath: "/repo/actual.ts" })
    try {
      await openCompactFileForTool("thread", "msg", "c", "requested.ts", undefined, { onResolvedPath })
      expect(onResolvedPath).toHaveBeenCalledWith("/repo/actual.ts")
      expect(notice).toHaveBeenCalledOnce()
      expect(opened).not.toHaveBeenCalled()
      expect(authorize).not.toHaveBeenCalled()
    } finally {
      notice.mockRestore()
    }
  })
  it("explains when a displayed edit has lost its preview receipt", async () => {
    const { opened, authorize, reviewForTool } = setup()
    const onResolvedPath = vi.fn()
    reviewForTool.mockResolvedValue(null)
    const notice = vi.spyOn(toast, "info").mockReturnValue(1)
    try {
      await openCompactFileForTool("thread", "msg", "c", "requested.ts", undefined, {
        expectedPath: "/outside/actual.ts", onResolvedPath
      })
      expect(onResolvedPath).toHaveBeenCalledExactlyOnceWith(undefined)
      expect(notice).toHaveBeenCalledOnce()
      expect(opened).not.toHaveBeenCalled()
      expect(authorize).not.toHaveBeenCalled()
    } finally {
      notice.mockRestore()
    }
  })
  it("opens an exact trusted file after rebind only when the ordinary preview was requested", async () => {
    const { opened, authorize, reviewForTool } = setup()
    reviewForTool.mockResolvedValue(rebound)
    authorize.mockResolvedValue({
      success: true, external: true, grant: "grant", expiresAt: Date.now() + 60_000,
      filePath: rebound.trustedPreviewPath!
    })
    await openCompactFileForTool("thread", "msg", "c", "before-hook.ts")
    expect(authorize).not.toHaveBeenCalled()
    expect(opened.mock.calls[0][0].turnFile).toMatchObject({ turn: "turn", id: 2 })

    await openCompactFileForTool("thread", "msg", "c", "before-hook.ts", undefined, {
      preferCurrentFile: true, previousReview: saved
    })
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ threadId: "thread", toolCallId: "c" })
    expect(opened.mock.calls[1][0]).toMatchObject({
      filePath: rebound.trustedPreviewPath, workspacePathKind: "absolute", externalPreviewGrant: "grant"
    })
    expect(opened.mock.calls[1][0].turnFile).toBeUndefined()
  })
  it.each(["expired", "mismatch"])("keeps the exact diff when historical authorization is %s", async (reason) => {
    const { opened, authorize, reviewForTool } = setup()
    reviewForTool.mockResolvedValue(rebound)
    authorize.mockResolvedValue({
      success: true, external: true, grant: "grant",
      expiresAt: reason === "expired" ? 0 : Date.now() + 60_000,
      filePath: reason === "mismatch" ? "/old-repo/another.ts" : rebound.trustedPreviewPath!
    })
    await openCompactFileForTool("thread", "msg", "c", "before-hook.ts", undefined, { preferCurrentFile: true })
    expect(opened.mock.calls[0][0]).toMatchObject({
      filePath: "second/view.ts", turnFile: { turn: "turn", id: 2 }
    })
    expect(opened.mock.calls[0][0].externalPreviewGrant).toBeUndefined()
  })
  it("keeps the displayed diff when the receipt vanishes before a fresh review", async () => {
    const { opened, authorize, reviewForTool } = setup()
    reviewForTool.mockResolvedValue(null)
    await openCompactFileForTool("thread", "msg", "c", "before-hook.ts", undefined, {
      preferCurrentFile: true,
      previousReview: rebound
    })
    expect(authorize).not.toHaveBeenCalled()
    expect(opened.mock.calls[0][0]).toMatchObject({
      filePath: "second/view.ts", turnFile: { turn: "turn", id: 2 }
    })
  })
  it("reports the receipt path and does not open a different target from a previously resolved chip", async () => {
    const { reviewForTool, authorize, opened } = setup()
    const onResolvedPath = vi.fn()
    const expectedPath = "/outside/first.ts"
    const preview = () => openCompactFileForTool("thread", "msg", "c", "requested.ts", undefined, {
      expectedPath, onResolvedPath
    })

    reviewForTool.mockResolvedValueOnce({ trustedPreviewPath: "/outside/second.ts" })
    await preview()
    expect(onResolvedPath).toHaveBeenCalledExactlyOnceWith("/outside/second.ts")
    expect(authorize).not.toHaveBeenCalled()
    expect(opened).not.toHaveBeenCalled()

    reviewForTool.mockResolvedValueOnce({ trustedPreviewPath: expectedPath })
    await preview()
    expect(onResolvedPath).toHaveBeenLastCalledWith(expectedPath)
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ threadId: "thread", toolCallId: "c" })
    expect(opened).not.toHaveBeenCalled()
  })
  it("opens the on-disk spelling when the review confirms the chip's receipt path", async () => {
    const { reviewForTool, opened } = setup("darwin")
    const expectedPath = "/repo/Report.txt"
    const file = { ...saved.file, path: "report.txt", currentPath: "/repo/report.txt" }
    reviewForTool.mockResolvedValueOnce({ ...saved, file })
    await openCompactFileForTool("thread", "msg", "c", "Report.txt", undefined, { expectedPath })
    expect(opened).not.toHaveBeenCalled()

    reviewForTool.mockResolvedValueOnce({ ...saved, file, trustedPreviewPath: expectedPath })
    await openCompactFileForTool("thread", "msg", "c", "Report.txt", undefined, { expectedPath })
    expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      filePath: "report.txt", turnFile: expect.objectContaining({ id: 2, currentPath: file.currentPath })
    }))
  })
  it("shows each successful replacement's own submitted arguments without opening its turn archive", () => {
    const { reviewForTool, patch, authorize } = setup()
    const render = (before: string, after: string, applied = true, expectedPath?: string) =>
      renderToStaticMarkup(
        createElement(CompactEditDetail, {
          threadId: "thread",
          messageId: "msg",
          callId: "call",
          path: "same.ts",
          successful: true,
          applied,
          expectedPath,
          call: { id: "call", name: "edit_file", args: { old_string: before, new_string: after } }
        })
      )
    const first = render("first version", "middle version")
    const second = render("middle version", "final version")
    expect(first).toContain("first version")
    expect(first).toContain("middle version")
    expect(first).not.toContain("final version")
    expect(second).toContain("final version")
    expect(second).not.toContain("first version")
    expect(render("x".repeat(4097), "y")).toContain("x".repeat(4096) + "…")
    expect(render("old text", "unconfirmed replacement", false)).not.toContain("unconfirmed replacement")
    const pendingDiff = render("first version", "middle version", true, "/repo/same.ts")
    expect(pendingDiff).toContain("正在读取差异")
    expect(pendingDiff).not.toContain("本次替换参数")
    expect(reviewForTool).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
  })

  it("opens the saved turn and exact relative path, including unmounted older pages, without rendering or preloading the patch", async () => {
    const { reviewForTool, authorize, patch, opened } = setup()
    await openCompactFileForTool("thread", "msg", "c", "./second/view.ts")
    expect(reviewForTool).toHaveBeenCalledExactlyOnceWith("thread", "msg", "c")
    expect(authorize).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
    expect(opened).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: "second/view.ts",
        turnFile: expect.objectContaining({
          turn: "turn",
          id: 2,
          currentPath: "/repo/second/view.ts"
        })
      })
    )
  })
  it("uses the saved file selected by main after a hook rewrite or workspace rebind", async () => {
    const { reviewForTool, authorize, opened } = setup()
    reviewForTool.mockResolvedValue({ ...saved, file: { ...saved.file, currentPath: null } })
    await openCompactFileForTool("thread", "msg", "c", "first/view.ts")
    expect(opened.mock.calls[0][0]).toMatchObject({
      filePath: "second/view.ts",
      turnFile: { turn: "turn", id: 2, currentPath: undefined }
    })
    expect(authorize).not.toHaveBeenCalled()
  })
  it.each(["darwin", "win32"] as const)("opens each saved edit when the turn has no net diff (%s)", async (platform) => {
    const { reviewForTool, authorize, opened, patch } = setup(platform)
    const path = platform === "win32" ? "C:\\Repo\\second\\view.ts" : "/repo/second/View.ts"
    const currentPath = platform === "win32" ? "c:\\repo\\second\\view.ts" : "/repo/second/view.ts"
    const editCounts = { added: 1, removed: 1 }
    for (const [messageId, before, after] of [["first", "original", "middle"], ["second", "middle", "original"]]) {
      reviewForTool.mockResolvedValueOnce({ trustedPreviewPath: path, editCounts }).mockResolvedValueOnce({
        ...saved,
        file: { ...saved.file, currentPath, added: 0, removed: 0 },
        ...(platform === "darwin" ? { trustedPreviewPath: path } : {}),
        editCounts,
        editPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-${before}`, `+${after}`] }]
      })
      await openCompactFileForTool("thread", messageId, "edit", path, undefined, { expectedPath: path })
    }
    expect(reviewForTool.mock.calls).toEqual([
      ["thread", "first", "edit"], ["thread", "first", "edit", true],
      ["thread", "second", "edit"], ["thread", "second", "edit", true]
    ])
    expect(opened.mock.calls.map(([detail]) => detail.turnFile)).toMatchObject([
      { turn: "turn", id: 2, currentPath, edit: { messageId: "first", callId: "edit" } },
      { turn: "turn", id: 2, currentPath, edit: { messageId: "second", callId: "edit" } }
    ])
    expect(authorize).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
  })
  it("opens a saved creation by tool occurrence, including in side chat", async () => {
    const { opened, patch } = setup()
    const sideOpened = vi.fn()
    onOpenResourcePreview(sideOpened, SIDE_TAB_PREVIEW_EVENT)
    await openCompactFileForTool("thread", "first", "create", "requested.ts", previewTrigger(), { write: true })
    await openCompactFileForTool("thread", "second", "create", "requested.ts", previewTrigger("side"), { write: true })
    for (const [listener, messageId] of [[opened, "first"], [sideOpened, "second"]] as const) {
      expect(listener).toHaveBeenCalledOnce()
      expect(listener.mock.calls[0][0]).toMatchObject({
        filePath: saved.file.path,
        turnFile: { turn: "turn", id: 2, edit: { messageId, callId: "create" } }
      })
    }
    expect(patch).not.toHaveBeenCalled()
  })
  it("keeps legacy tabs light and bounds their retained replacement text", async () => {
    const thread = "legacy-preview-budget"
    const { opened, reviewForTool } = setup()
    reviewForTool.mockResolvedValue(saved)
    const replacement = { before: "before", after: "after", occurrences: 1 }
    try {
      await openCompactFileForTool(thread, "message", "edit", saved.file.path, previewTrigger(), { replacement })
      const edit = opened.mock.calls[0][0].turnFile?.edit
      expect(edit).toEqual({ messageId: "message", callId: "edit" })
      const source = [thread, "turn", 2, "message", "edit"] as const
      expect(getLegacyEditReplacement(source)).toEqual(replacement)
      expect(getLegacyEditReplacement(["another-thread", "turn", 2, "message", "edit"])).toBeUndefined()

      const large = { before: "片".repeat(256 * 1024), after: "断".repeat(256 * 1024), occurrences: 1 }
      const sources = Array.from({ length: 9 }, (_, file) => [thread, "turn", file, "large", "edit"] as const)
      for (let repeat = 0; repeat < 9; repeat++) rememberLegacyEditReplacement(sources[0], large)
      expect(getLegacyEditReplacement(source)).toEqual(replacement)
      sources.slice(1).forEach(key => rememberLegacyEditReplacement(key, large))
      expect(getLegacyEditReplacement(source)).toBeUndefined()
      expect(getLegacyEditReplacement(sources[0])).toBeUndefined()
      expect(getLegacyEditReplacement(sources[8])).toBe(large)
      clearLegacyEditReplacements(thread)
      expect(getLegacyEditReplacement(sources[8])).toBeUndefined()
    } finally {
      clearLegacyEditReplacements(thread)
    }
  })
  it("carries an external preview grant through only to the actual authorized file", async () => {
    const { reviewForTool, authorize, opened } = setup()
    reviewForTool.mockResolvedValue({ trustedPreviewPath: "/external/view.ts" })
    const expiresAt = Date.now() + 60_000
    authorize.mockResolvedValue({
      success: true,
      external: true,
      grant: "grant",
      expiresAt,
      filePath: "/external/view.ts"
    })
    await openCompactFileForTool("thread", "msg", "c", "second/view.ts", previewTrigger(), {
      readWorkspacePath: "/repo"
    })
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ threadId: "thread", toolCallId: "c" })
    expect(opened.mock.calls[0][0]).toMatchObject({
      externalPreviewGrant: "grant",
      externalPreviewGrantExpiresAt: expiresAt,
      filePath: "/external/view.ts",
      toolCallId: "c"
    })
    expect(opened.mock.calls[0][0].turnFile).toBeUndefined()
    expect(opened.mock.calls[0][0].turnFileSource).toBeUndefined()
  })
  it("opens the ordinary requested path without reusing an old grant if the edit is unverified", async () => {
    const { reviewForTool, authorize, opened } = setup()
    reviewForTool.mockResolvedValue(null)
    authorize.mockResolvedValue({
      success: true, external: true, grant: "old-grant",
      expiresAt: Date.now() + 60_000, filePath: "/old-project/other.ts"
    })
    await openCompactFileForTool("thread", "msg", "c", "second/view.ts")
    expect(authorize).not.toHaveBeenCalled()
    expect(opened.mock.calls[0][0]).toMatchObject({
      filePath: "second/view.ts",
      workspacePathKind: "relative"
    })
    expect(opened.mock.calls[0][0].toolCallId).toBeUndefined()
    expect(opened.mock.calls[0][0].externalPreviewGrant).toBeUndefined()
    expect(opened.mock.calls[0][0].turnFile).toBeUndefined()
  })
  it.each(["denied", "expired", "mismatch"])("falls back to the requested path without a patch when authorization is %s", async (reason) => {
    const { reviewForTool, authorize, opened } = setup()
    reviewForTool.mockResolvedValue({ trustedPreviewPath: "/external/view.ts" })
    if (reason === "denied") authorize.mockRejectedValue(Error("not authorized"))
    else authorize.mockResolvedValue({
      success: true, external: true, grant: "grant",
      expiresAt: reason === "expired" ? 0 : Date.now() + 60_000,
      filePath: reason === "mismatch" ? "/old-project/other.ts" : "/external/view.ts"
    })
    await openCompactFileForTool("thread", "msg", "c", "second/view.ts", previewTrigger(), {
      readWorkspacePath: "/repo"
    })
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ threadId: "thread", toolCallId: "c" })
    expect(opened.mock.calls[0][0]).toMatchObject({
      filePath: "second/view.ts",
      workspacePathKind: "relative"
    })
    expect(opened.mock.calls[0][0].externalPreviewGrant).toBeUndefined()
    expect(opened.mock.calls[0][0].toolCallId).toBeUndefined()
    expect(opened.mock.calls[0][0].turnFileSource).toBeUndefined()
  })
  it("does not authorize by provider ID alone when history is ambiguous or denied", async () => {
    const { reviewForTool, authorize, opened } = setup()
    reviewForTool.mockResolvedValueOnce("ambiguous").mockRejectedValueOnce(Error("access denied"))
    for (const id of ["earlier", "denied"])
      await openCompactFileForTool("thread", id, "same", "one.ts")
    expect(authorize).not.toHaveBeenCalled()
    expect(opened.mock.calls.map(([detail]) => [detail.filePath, detail.toolCallId])).toEqual([
      ["one.ts", undefined],
      ["one.ts", undefined]
    ])
  })
  it("drops delayed lookups after another selection or thread switch", async () => {
    const { opened, reviewForTool, authorize } = setup()
    const pending = openCompactFileForTool("thread", "msg", "c", "second/view.ts")
    beginOpenResourcePreviewIntent("thread")
    await pending
    expect(authorize).not.toHaveBeenCalled()
    let release!: (result: TurnFileToolReview) => void
    reviewForTool.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const delayed = openCompactFileForTool("thread", "msg", "c", "second/view.ts")
    await vi.waitFor(() => expect(release).toBeDefined())
    invalidateOpenResourcePreviewIntent("thread")
    release(saved)
    await delayed
    expect(opened).not.toHaveBeenCalled()
  })

  it("drops delayed external authorization after another selection", async () => {
    const { opened, reviewForTool, authorize } = setup()
    reviewForTool.mockResolvedValue({ trustedPreviewPath: "/external/file" })
    let release!: (grant: ToolFilePreviewGrantResult) => void
    authorize.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const delayed = openCompactFileForTool("thread", "msg", "c", "second/view.ts")
    await vi.waitFor(() => expect(release).toBeDefined())
    beginOpenResourcePreviewIntent("thread")
    release({
      success: true,
      external: true,
      grant: "grant",
      expiresAt: Date.now() + 60_000,
      filePath: "/external/file"
    })
    await delayed
    expect(opened).not.toHaveBeenCalled()
  })
})
