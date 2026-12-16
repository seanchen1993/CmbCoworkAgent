import { afterEach, expect, it, vi } from "vitest"
import { fairTextEnabled } from "./attachment-write-rollout"
import { releaseDraftText } from "./draft-text"

afterEach(() => vi.unstubAllGlobals())

it("negotiates fair text per V2 entry and keeps old preload clients on the old protocol", () => {
  vi.stubGlobal("window", { api: {} })
  expect(fairTextEnabled("ordinary")).toBe(false)
  vi.stubGlobal("window", { api: { disabledAttachmentD41: false, disabledAttachmentV2Writes: "bot-new" } })
  expect(fairTextEnabled("bot-new")).toBe(false)
  expect(fairTextEnabled("project")).toBe(true)
  vi.stubGlobal("window", { api: { disabledAttachmentD41: true } })
  expect(fairTextEnabled("ordinary")).toBe(false)
})

it("releases only the retired candidates, preserving the visible undo version", () => {
  const release = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal("window", { api: { file: { releaseDraftText: release } } })
  const file = { filename: "a.txt", mimeType: "text/plain", truncated: false, content: "A",
    filePath: "a.txt", size: 1, draftTextToken: crypto.randomUUID() }
  const later = { ...file, draftTextToken: crypto.randomUUID() }
  releaseDraftText([file, later], [later])
  expect(release).toHaveBeenCalledExactlyOnceWith([file.draftTextToken])
})

it("deduplicates expired undo candidates and releases them in bounded IPC batches", () => {
  const release = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal("window", { api: { file: { releaseDraftText: release } } })
  const files = Array.from({ length: 513 }, () => ({ filename: "a.txt", mimeType: "text/plain",
    truncated: false, content: "A", filePath: "", size: 1, draftTextToken: crypto.randomUUID() }))
  releaseDraftText([...files, ...files], [files[512]])
  expect(release.mock.calls.map(([batch]) => batch.length)).toEqual([256, 256])
  expect(release.mock.calls.flat(2)).toEqual(files.slice(0, 512).map(file => file.draftTextToken))
})
