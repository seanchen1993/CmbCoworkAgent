import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES } from "../../../shared/workspace-file-preview"
import {
  invalidateWorkspaceFilePreviewCache,
  readWorkspaceFilePreviewCache,
  resetWorkspaceFilePreviewCacheForTests,
  workspaceFilePreviewCacheStatsForTests,
  writeWorkspaceFilePreviewCache
} from "./workspace-file-preview-cache"

beforeEach(resetWorkspaceFilePreviewCacheForTests)
afterEach(vi.unstubAllGlobals)

function cachedText(canonicalWorkspaceRoot: string, canonicalWorkspacePath: string) {
  return {
    success: true as const,
    content: "before rewind",
    contentBytes: 13,
    size: 13,
    modified_at: "2026-08-24T00:00:00.000Z",
    offset: 0,
    nextOffset: null,
    hasMore: false,
    hasPrevious: false,
    truncated: false,
    lineCount: 1,
    canonicalWorkspacePath,
    canonicalWorkspaceRoot
  }
}

describe("workspace file preview renderer cache", () => {
  it("invalidates the restored paths across sessions, including unopened viewers and resolved aliases", () => {
    const result = cachedText("/repo", "src/main.ts")
    writeWorkspaceFilePreviewCache("main-file-tab", result, "/repo")
    writeWorkspaceFilePreviewCache("main-file-tab-next-page", result, "/repo")
    writeWorkspaceFilePreviewCache("side-preview-via-link", result, "/repo")
    writeWorkspaceFilePreviewCache("workspace-via-link", result, "/alias-to-repo")
    const otherRepoResult = { ...result, canonicalWorkspaceRoot: "/other" }
    writeWorkspaceFilePreviewCache("other-repo-same-file", otherRepoResult, "/other")
    writeWorkspaceFilePreviewCache("external-same-file", result)
    writeWorkspaceFilePreviewCache("same-repo-other-file", { ...result, canonicalWorkspacePath: "src/other.ts" }, "/repo")

    invalidateWorkspaceFilePreviewCache("/repo-alias-rewinding", ["src/main.ts"], "/repo/")

    expect(readWorkspaceFilePreviewCache("main-file-tab")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("main-file-tab-next-page")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("side-preview-via-link")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("workspace-via-link")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("other-repo-same-file")).toEqual(otherRepoResult)
    expect(readWorkspaceFilePreviewCache("external-same-file")).toEqual(result)
    expect(readWorkspaceFilePreviewCache("same-repo-other-file")?.canonicalWorkspacePath).toBe("src/other.ts")
  })

  it("invalidates a physical file across nested workspace roots while keeping other paths cached", () => {
    vi.stubGlobal("window", { electron: { process: { platform: "darwin" } } })
    writeWorkspaceFilePreviewCache("parent", cachedText("/repo", "src/main.ts"), "/repo")
    writeWorkspaceFilePreviewCache("nested", cachedText("/repo/src", "main.ts"), "/repo/src")
    writeWorkspaceFilePreviewCache("sibling", cachedText("/repo/docs", "main.ts"), "/repo/docs")
    writeWorkspaceFilePreviewCache("other-case", cachedText("/repo/src", "Main.ts"), "/repo/src")
    writeWorkspaceFilePreviewCache("literal", cachedText("/repo", "src\\main.ts"), "/repo")
    writeWorkspaceFilePreviewCache("directory-name", cachedText("/repo", "src/main.ts/other"), "/repo")

    invalidateWorkspaceFilePreviewCache("/repo", ["src/main.ts"])

    expect(readWorkspaceFilePreviewCache("parent")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("nested")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("sibling")?.canonicalWorkspaceRoot).toBe("/repo/docs")
    expect(readWorkspaceFilePreviewCache("other-case")?.canonicalWorkspacePath).toBe("Main.ts")
    expect(readWorkspaceFilePreviewCache("literal")?.canonicalWorkspacePath).toBe("src\\main.ts")
    expect(readWorkspaceFilePreviewCache("directory-name")?.canonicalWorkspacePath).toBe("src/main.ts/other")
  })

  it("matches Windows drive and path casing across root-relative and nested previews", () => {
    vi.stubGlobal("window", { electron: { process: { platform: "win32" } } })
    writeWorkspaceFilePreviewCache("drive", cachedText("C:\\", "Repo\\Src\\Main.ts"), "c:")
    writeWorkspaceFilePreviewCache("drive-sibling", cachedText("C:\\", "Repo\\Tests\\Main.ts"), "c:")
    writeWorkspaceFilePreviewCache("nested", cachedText("C:\\Repo\\src", "main.TS"), "c:/repo/src")
    writeWorkspaceFilePreviewCache("other-drive", cachedText("D:\\Repo\\src", "main.TS"), "d:/repo/src")

    invalidateWorkspaceFilePreviewCache("c:/repo/src", ["MAIN.ts"])

    expect(readWorkspaceFilePreviewCache("drive")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("nested")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("drive-sibling")?.canonicalWorkspacePath).toBe("Repo\\Tests\\Main.ts")
    expect(readWorkspaceFilePreviewCache("other-drive")?.canonicalWorkspaceRoot).toBe("D:\\Repo\\src")
  })

  it("uses a total-byte LRU instead of retaining every opened file", () => {
    for (let index = 0; index < 100; index += 1) {
      const content = String(index).padEnd(WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES, "x")
      writeWorkspaceFilePreviewCache(`file-${index}`, {
        success: true,
        content,
        contentBytes: Buffer.byteLength(content),
        size: content.length,
        modified_at: "2026-08-24T00:00:00.000Z",
        offset: 0,
        nextOffset: null,
        hasMore: false,
        hasPrevious: false,
        truncated: false,
        lineCount: 1
      })
    }

    const stats = workspaceFilePreviewCacheStatsForTests()
    expect(stats.bytes).toBeLessThanOrEqual(stats.maxBytes)
    expect(stats.entries).toBeLessThan(100)
    expect(readWorkspaceFilePreviewCache("file-0")).toBeUndefined()
    expect(readWorkspaceFilePreviewCache("file-99")?.content.startsWith("99")).toBe(true)
  })
})
