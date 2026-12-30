import type { FileAttachment, FileInfo } from "@/types"
import { afterEach, describe, expect, it, vi } from "vitest"
import { buildAttachmentMessageParts } from "../../../../shared/attachment-message-parts"
import { formatTransferredBotReplyEdit } from "../../../../shared/bots/message-reply"
import { searchWorkspaceMentionFiles } from "./at-file-mention-index"
import {
  inspectDraftWorkspaceMentions,
  workspaceMentionDraftView,
  isMentionedWorkspaceFileForWorkspace,
  readBoundedWorkspaceMentionFile,
  retainMentionedWorkspaceFilesForWorkspace,
  resolveAtFileAttachments,
  toMentionedWorkspaceFile
} from "./atFileAttachments"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("bounded @file attachment reads", () => {
  it("keeps deferred text and Office metadata even before author text or images are known", async () => {
    const pending = await inspectDraftWorkspaceMentions([], ["notes.txt", "report.docx"], false,
      async filename => ({
        filename, size: 1024, chars: 0, imageCount: 0, firstAuthorOffset: null, deferredDocument: true,
        mimeType: "application/octet-stream", endpoint: { modelId: "model", capability: "text" }
      }), true)
    expect(pending.map(file => file.filename)).toEqual(["notes.txt", "report.docx"])
    expect(pending.every(file => file.deferredDocument)).toBe(true)
  })

  it("does not admit hidden image jobs for typed text-only workspace references", async () => {
    const workspace = "/work"
    const files = ["x.png", "source.html", "notes.txt"].map(path => ({ path, is_dir: false, size: 11 })) as FileInfo[]
    const rawMessage = "看看 @x.png"
    const read = vi.fn()
    expect(workspaceMentionDraftView(rawMessage, [], [], workspace, files, [], false).paths).toEqual([])
    expect(workspaceMentionDraftView(rawMessage, [], [], workspace, files, [], true).paths).toEqual(["x.png"])
    const mixed = rawMessage + " @source.html @notes.txt"
    expect(workspaceMentionDraftView(mixed, [], [], workspace, files, [], false).paths).toEqual(["notes.txt"])
    const resolved = await resolveAtFileAttachments({ rawMessage, attachments: [], mentionedFiles: [],
      workspacePath: workspace, workspaceFiles: files, maxAttachments: 256, maxTotalChars: 24000,
      readWorkspaceFile: read })
    expect(resolved).toMatchObject({ cleanedMessage: rawMessage, attachments: [], textEdits: [] })
    expect(read).not.toHaveBeenCalled()
  })

  it("consumes an exact typed reference to an already prepared workspace job without fetching a second original", async () => {
    const prepared = { filename: "report.docx", filePath: "bot-input:opaque", draftWorkspaceJob: "/work/report.docx",
      botInputId: "current-input", size: 20, content: "Row 2", mimeType: "application/octet-stream", truncated: false }
    const files = [{ path: "report.docx", is_dir: false, size: 20 }] as FileInfo[]
    const rawMessage = "compare @report.docx"
    expect(workspaceMentionDraftView(rawMessage, [], [], "/work", files, [prepared]).paths).toEqual([])
    const read = vi.fn()
    const resolved = await resolveAtFileAttachments({ rawMessage, attachments: [prepared], mentionedFiles: [], workspacePath: "/work",
      workspaceFiles: files, maxAttachments: 256, maxTotalChars: 24_000, readWorkspaceAttachment: read, readWorkspaceFile: read })
    expect(resolved.cleanedMessage).toBe("compare report.docx")
    expect(resolved.attachments).toEqual([prepared])
    expect(read).not.toHaveBeenCalled()
  })
  it.each([true, false])("inspects every @file before sizing the final excerpts (bot=%s)", async bot => {
    const file = { filename: "already.txt", mimeType: "text/plain", filePath: "/already.txt",
      truncated: false, content: "A".repeat(96_000), size: 96_000 }
    const inspect = vi.fn(async (filename: string, chars: number) => ({
      filename, chars, size: 96_000, firstAuthorOffset: 0, imageCount: 0, mimeType: "text/plain",
      endpoint: { modelId: "model", capability: "text" as const }
    }))
    const results = await inspectDraftWorkspaceMentions([file], ["one", "two"], bot, inspect, true)
    expect(results.map(result => result.chars)).toEqual([96_000, 96_000])
    expect(inspect.mock.calls).toEqual([["one", 96_000, 96_000], ["two", 96_000, 192_000]])
  })

  it("plans workspace references alone and mixed with a dropped photo across model changes", async () => {
    const { attachmentVisualCount, mentionForDisplay, planAttachmentDelivery, summarizeAttachmentFiles } =
      await import("../../../../shared/attachment-delivery")
    const workspace = "C:/reports"
    const index = ["report.docx", "other.xlsx", "note.html"].map(path => ({ path, is_dir: false } as FileInfo))
    const suggestions = await searchWorkspaceMentionFiles(index, "report", { allowImages: true })
    const chip = toMentionedWorkspaceFile(suggestions[0], workspace)
    const raw = "@report.docx @other.xlsx @note.html question"
    const start = raw.indexOf("@note.html")
    expect(workspaceMentionDraftView("", [], [chip], workspace, index, []).paths).toEqual(["/report.docx"])
    const view = workspaceMentionDraftView(raw, [{ start, end: start + 10 }], [chip], workspace, index, [])
    expect(view.paths.map(path => path.replace(/^\//, ""))).toEqual(["report.docx", "other.xlsx"])
    expect(view.textEdits).toHaveLength(2)
    const photo = { filename: "photo.png", filePath: "", size: 1, content: "", mimeType: "image/png",
      truncated: false, image: { filename: "photo.png", id: "draft", width: 1, height: 1 } }
    const inspect = vi.fn(async (path: string) => ({ filename: path.replace(/^\//, ""), mimeType: "application/octet-stream",
      size: 1, chars: 20, firstAuthorOffset: 0, imageCount: 2, endpoint: { modelId: "text", capability: "text" as const } }))
    const inspected = await inspectDraftWorkspaceMentions([photo], view.paths, false, inspect)
    expect(inspect.mock.calls).toHaveLength(2)
    const files = [photo, ...inspected.map(mentionForDisplay)]
    const text = planAttachmentDelivery(files, "question", { modelId: "text", capability: "text" }, true)
    expect(summarizeAttachmentFiles(files, text).map(file => [file.filename, file.mode, file.imageCount]))
      .toEqual([["photo.png", "omitted", 1], ["report.docx", "text", 2], ["other.xlsx", "text", 2]])
    const vision = planAttachmentDelivery(files, "question", { modelId: "vision", capability: "vision" })
    expect(summarizeAttachmentFiles(files, vision).every(file => file.mode === "images")).toBe(true)
    expect(attachmentVisualCount({ ...photo, imageCount: 0 } as typeof photo)).toBe(1)
  })

  it("offers images only in the ordinary composer, reads them outside the text budget, and retains failures", async () => {
    const workspaceFiles = ["chart.PNG", "report.md", "other.gif"].map(path =>
      ({ path, name: path, is_dir: false } as FileInfo))
    const names = async (allowImages: boolean) => (await searchWorkspaceMentionFiles(
      workspaceFiles, "", { allowImages }
    )).map(file => file.filename)
    expect(await names(false)).toEqual(["report.md"])
    expect(await names(true)).toEqual(expect.arrayContaining(["chart.PNG", "report.md"]))
    expect(await names(true)).toContain("other.gif")

    const readWorkspaceFile = vi.fn()
    const readWorkspaceImage = vi.fn(async () => ({
      image: { id: "original", width: 1, height: 1, filename: "chart.PNG" },
      filename: "chart.PNG", filePath: "", size: 10, truncated: false,
      content: "", mimeType: "image/webp"
    }))
    const params = {
      rawMessage: "review @chart.PNG", attachments: [], mentionedFiles: [], workspacePath: "/workspace",
      workspaceFiles, maxAttachments: 3, maxTotalChars: 0, readWorkspaceFile
    }
    expect((await resolveAtFileAttachments(params)).attachments).toEqual([])
    const result = await resolveAtFileAttachments({ ...params, readWorkspaceImage })
    expect(result.attachments[0].image?.id).toBe("original")
    expect(result.cleanedMessage).toBe("review chart.PNG")
    expect(readWorkspaceImage).toHaveBeenCalledWith("/chart.PNG", 0)
    expect(readWorkspaceFile).not.toHaveBeenCalled()
    readWorkspaceImage.mockRejectedValueOnce(new Error("image failed"))
    await expect(resolveAtFileAttachments({ ...params, readWorkspaceImage })).rejects.toThrow("image failed")
  })

  it.each(["docx", "xlsx", "pdf", "pptx", "html"])("keeps @file %s preview diagnostics off the send path", async ext => {
    const filename = "report." + ext
    const path = "/" + filename
    const visualNotice = "部分文档视觉内容未读取"
    const readWorkspaceImage = vi.fn(async () => ({
      filename, filePath: path, content: "text", size: 10, mimeType: "application/octet-stream",
      truncated: false, visualNotice
    }))
    const result = await resolveAtFileAttachments({
      rawMessage: "review @" + filename, attachments: [], mentionedFiles: [], workspacePath: "/workspace",
      workspaceFiles: [{ path, name: filename, is_dir: false } as FileInfo],
      maxAttachments: 3, maxTotalChars: 100, readWorkspaceFile: vi.fn(), readWorkspaceImage
    })
    expect(readWorkspaceImage).toHaveBeenCalledWith(path, 100)
    expect(result.attachments[0].visualNotice).toBe(visualNotice)
    expect(result.warningMessage).toBeUndefined()
  })

  it("counts only new @files against an already full attachment list", async () => {
    const workspaceFiles = ["a.txt", "b.txt", "c.txt", "d.txt"].map(path => ({ path, name: path, is_dir: false } as FileInfo))
    const attachments = workspaceFiles.slice(0, 3).map(file => ({
      filename: file.path, filePath: "/workspace/" + file.path, content: "a", mimeType: "text/plain", size: 1, truncated: false
    }))
    const input = { attachments, mentionedFiles: [], workspacePath: "/workspace", workspaceFiles,
      maxAttachments: 3, maxTotalChars: 24000, readWorkspaceFile: vi.fn() }
    const duplicate = await resolveAtFileAttachments({ ...input, rawMessage: "检查 @a.txt" })
    expect(duplicate.mentionCountLimitHit).toBe(false)
    expect(duplicate.attachments).toEqual(attachments)
    const fourth = await resolveAtFileAttachments({ ...input, rawMessage: "检查 @d.txt" })
    expect(fourth.mentionCountLimitHit).toBe(true)
    vi.stubGlobal("window", { electron: { process: { platform: "win32" } } })
    try {
      const windowsDuplicate = await resolveAtFileAttachments({
        ...input, workspacePath: "C:/Project", rawMessage: "检查 @a.txt",
        attachments: attachments.map(file => ({ ...file, filePath: "c:\\PROJECT\\" + file.filename }))
      })
      expect(windowsDuplicate.mentionCountLimitHit).toBe(false)
      expect(windowsDuplicate.attachments).toHaveLength(3)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(input.readWorkspaceFile).not.toHaveBeenCalled()
  })

  it("keeps imported quote mentions literal while retaining authored file choices and editor attachment cleanup", async () => {
    const quote = { id: "source", ordinal: 1, role: "assistant" as const,
      text: 'Read @notes.md and @"config.json".\n@notes.md is reference data.' }
    const edited = formatTransferredBotReplyEdit("📎 old.csv\n\nCheck @current.md", quote)
    // The ordinary edit path removes display-only paperclip rows, never restores their attachments.
    const rawMessage = edited.replace(/^(?:📎[^\n]*\n)+(?:\n)?/u, "").trim()
    expect(rawMessage).not.toContain("old.csv")
    expect(rawMessage).toContain("\\@notes.md")
    expect(rawMessage).toContain("@current.md")
    const reads: string[] = []
    const resolved = await resolveAtFileAttachments({
      rawMessage, attachments: [], mentionedFiles: [], workspacePath: "/workspace",
      workspaceFiles: ["notes.md", "config.json", "current.md"].map(path => ({ path, name: path, is_dir: false } as FileInfo)),
      maxAttachments: 5, maxTotalChars: 24000,
      readWorkspaceFile: async path => { reads.push(path); return { success: true, content: "Selected current file" } }
    })
    expect(reads).toEqual(["/current.md"])
    expect(resolved.attachments).toHaveLength(1)
    expect(resolved.cleanedMessage).toContain("\\@notes.md")
    expect(resolved.cleanedMessage).not.toContain("old.csv")
  })

  it("reads a retained chip through the current conversation's attachment capability", async () => {
    const selected = toMentionedWorkspaceFile({
      id: "/notes.md", displayPath: "notes.md", workspaceFilePath: "/notes.md", filename: "notes.md"
    }, "/workspace")
    const readWorkspaceFile = vi.fn(async () => ({ success: true, content: "workspace preview" }))
    const readWorkspaceAttachment = vi.fn(async () => ({
      filename: "notes.md", filePath: "/retained/notes.md", content: "retained bytes",
      size: 14, mimeType: "text/plain", truncated: false,
      botInputId: "input-00000000-0000-0000-0000-000000000000"
    }))
    const input = {
      rawMessage: "Review this file", attachments: [], mentionedFiles: [selected],
      workspacePath: "/workspace", workspaceFiles: [], maxAttachments: 3, maxTotalChars: 24000,
      readWorkspaceFile
    }

    const managed = await resolveAtFileAttachments({ ...input, readWorkspaceAttachment })
    expect(readWorkspaceFile).not.toHaveBeenCalled()
    expect(readWorkspaceAttachment).toHaveBeenCalledWith("/notes.md", 24000)
    expect(managed.attachments).toEqual([expect.objectContaining({
      filePath: "/retained/notes.md", botInputId: expect.any(String)
    })])

    const ordinary = await resolveAtFileAttachments(input)
    expect(readWorkspaceFile).toHaveBeenCalledWith("/notes.md", 24000)
    expect(ordinary.attachments).toEqual([expect.objectContaining({
      filePath: "/workspace/notes.md", content: "workspace preview"
    })])
    expect(ordinary.attachments[0]).not.toHaveProperty("botInputId")
  })

  it.each(["denied", "missing receipt"])("keeps the managed composer on a retained-input failure (%s)", async reason => {
    const readWorkspaceFile = vi.fn()
    const readWorkspaceAttachment = vi.fn(async () => {
      if (reason === "denied") throw new Error("source changed")
      return { filename: "notes.md", filePath: "/workspace/notes.md", content: "preview", size: 7,
        mimeType: "text/plain", truncated: false }
    })
    await expect(resolveAtFileAttachments({
      rawMessage: "Use @notes.md", attachments: [], mentionedFiles: [], workspacePath: "/workspace",
      workspaceFiles: [{ path: "notes.md", is_dir: false }], maxAttachments: 3, maxTotalChars: 24000,
      readWorkspaceFile, readWorkspaceAttachment
    })).rejects.toThrow()
    expect(readWorkspaceFile).not.toHaveBeenCalled()
  })

  it("reserves a receipt for each selected Bot file when the first excerpt is large", async () => {
    const filenames = ["large.txt", "required.csv"]
    const mentionedFiles = filenames.map(filename => toMentionedWorkspaceFile({
      id: `/${filename}`, displayPath: filename, workspaceFilePath: `/${filename}`, filename
    }, "/workspace"))
    const ids = ["input-00000000-0000-0000-0000-000000000001", "input-00000000-0000-0000-0000-000000000002"]
    const readWorkspaceAttachment = vi.fn(async (path: string, maxChars: number) => {
      const filename = path.slice(1)
      const large = filename === "large.txt"
      return {
        filename, filePath: `/retained/${filename}`, content: large ? "a".repeat(maxChars) : "amount\n10",
        size: large ? 32_000 : 9, mimeType: "text/plain", truncated: large,
        botInputId: ids[large ? 0 : 1]
      }
    })
    const input = {
      rawMessage: "Review both files", attachments: [], mentionedFiles,
      workspacePath: "/workspace", workspaceFiles: [], maxAttachments: 3, maxTotalChars: 24_000,
      readWorkspaceFile: vi.fn(), readWorkspaceAttachment
    }
    const result = await resolveAtFileAttachments(input)
    expect(readWorkspaceAttachment.mock.calls).toEqual([["/large.txt", 12_000], ["/required.csv", 12_000]])
    expect(result.mentionAttachmentLimitHit).toBe(false)
    const { attachmentModelBlocks } = buildAttachmentMessageParts(result.attachments)
    expect(attachmentModelBlocks).toContain(`filename="large.txt" input_id="${ids[0]}"`)
    expect(attachmentModelBlocks).toContain(`filename="required.csv" input_id="${ids[1]}"`)
    expect(attachmentModelBlocks).toContain("amount\n10")

    readWorkspaceAttachment.mockClear()
    await expect(resolveAtFileAttachments({ ...input, maxTotalChars: 1 })).rejects.toThrow("附件内容已达上限")
    await expect(resolveAtFileAttachments({ ...input, maxAttachments: 1 })).rejects.toThrow("最多只能发送 1 个附件")
    expect(readWorkspaceAttachment).not.toHaveBeenCalled()
  })

  it.each([
    { names: ["photo.png", "report.docx"], remaining: 0, expected: [0, 0] },
    { names: ["report.docx", "photo.png", "note.txt"], remaining: 1, expected: [0, 0, 1] },
    { names: ["note.txt", "report.docx", "photo.png"], remaining: 1, expected: [1, 0, 0] },
    { names: ["photo.png", "note.txt"], remaining: 100, expected: [0, 100] }
  ])("uses the same per-file budget for Bot preflight and submission: $names, $remaining characters", async ({
    names, remaining, expected
  }) => {
    const existing: FileAttachment = { filename: "previous.txt", filePath: "", mimeType: "text/plain",
      size: 96_000, content: "x".repeat(96_000 - remaining), truncated: false }
    const paths = names.map(name => "/" + name)
    const endpoint = { modelId: "text", capability: "text" as const }
    const inspect = vi.fn(async (path: string, chars: number) => ({
      filename: path.slice(1), mimeType: path.endsWith(".png") ? "image/png" : "text/plain",
      size: 80, chars, firstAuthorOffset: chars ? 0 : null, imageCount: path.endsWith(".txt") ? 0 : 1, endpoint
    }))
    const staged = vi.fn(async (path: string, chars: number): Promise<FileAttachment> => ({
      filename: path.slice(1), filePath: path, botInputId: "input-" + paths.indexOf(path), truncated: false, size: 80,
      mimeType: path.endsWith(".png") ? "image/png" : "text/plain", content: "q".repeat(chars),
      textSource: { firstAuthorOffset: chars ? 0 : null }, embeddedImageCount: path.endsWith(".docx") ? 1 : 0
    }))
    const previews = await inspectDraftWorkspaceMentions([existing], paths, true, inspect)
    const result = await resolveAtFileAttachments({
      rawMessage: names.map(name => "@" + name).join(" "), attachments: [existing], mentionedFiles: [],
      workspacePath: "C:/w", workspaceFiles: names.map(path => ({ path, is_dir: false } as FileInfo)),
      maxAttachments: 256, maxTotalChars: 96_000, readWorkspaceFile: vi.fn(), readWorkspaceAttachment: staged
    })
    const calls = paths.map((path, i) => [path, expected[i]])
    expect(inspect.mock.calls).toEqual(calls.map((call, i) => [...call, existing.size + i * 80]))
    expect(staged.mock.calls).toEqual(calls)
    expect(result.attachments.map(file => file.filename)).toEqual(["previous.txt", ...names])
    expect(result.attachments.reduce((sum, file) => sum + file.content.length, 0)).toBe(96_000)
    const { planAttachmentDelivery, summarizeAttachmentFiles, mentionForDisplay } = await import("../../../../shared/attachment-delivery")
    const text = planAttachmentDelivery(result.attachments, "", endpoint, true)
    const vision = planAttachmentDelivery(result.attachments, "", { modelId: "visual", capability: "vision" })
    expect(text.omittedImages).toBe(names.filter(name => !name.endsWith(".txt")).length)
    expect(vision.mode).toBe("images")
    expect(summarizeAttachmentFiles([existing, ...previews.map(mentionForDisplay)], text))
      .toEqual(summarizeAttachmentFiles(result.attachments, text))
  })

  it("retains the draft if a zero-budget workspace document has no images or its grant was revoked", async () => {
    const file = { filename: "previous.txt", filePath: "", content: "x".repeat(96_000),
      size: 96_000, mimeType: "text/plain", truncated: false }
    const inspect = vi.fn(async () => ({ filename: "empty.docx", mimeType: "application/docx",
      size: 80, chars: 0, firstAuthorOffset: null, imageCount: 0, endpoint: { modelId: "text", capability: "text" as const } }))
    await expect(inspectDraftWorkspaceMentions([file], ["/empty.docx"], true, inspect)).rejects.toThrow("上限")
    expect(inspect).toHaveBeenCalledWith("/empty.docx", 0, file.size)
    inspect.mockClear()
    await expect(inspectDraftWorkspaceMentions([file], ["/photo.png", "/note.txt"], true, inspect)).rejects.toThrow("上限")
    expect(inspect).not.toHaveBeenCalled()
    const staged = vi.fn(async () => { throw new Error("文件授权已撤销") })
    await expect(resolveAtFileAttachments({ rawMessage: "@photo.png", attachments: [file], mentionedFiles: [],
      workspacePath: "C:/w", workspaceFiles: [{ path: "photo.png", is_dir: false } as FileInfo],
      maxAttachments: 256, maxTotalChars: 96_000, readWorkspaceFile: vi.fn(), readWorkspaceAttachment: staged
    })).rejects.toThrow("授权已撤销")
    expect(staged).toHaveBeenCalledWith("/photo.png", 0)
  })

  it("stops a legacy workspace read before adding the preview of an oversized source", async () => {
    const size = 50 * 1024 * 1024 + 1
    const readPage = vi.fn(async () => ({
      success: true as const, content: "prefix", contentBytes: 6, size, modified_at: "2026-08-25T00:00:00.000Z",
      offset: 0, nextOffset: 6, hasMore: true, hasPrevious: false, truncated: true, lineCount: 1
    }))
    await expect(resolveAtFileAttachments({
      rawMessage: "@big.txt", attachments: [], mentionedFiles: [], workspacePath: "C:/w",
      workspaceFiles: [{ path: "big.txt", is_dir: false, size } as FileInfo],
      maxAttachments: 256, maxTotalChars: 24_000,
      readWorkspaceFile: (_, maxChars) => readBoundedWorkspaceMentionFile({ maxChars, readPage })
    })).rejects.toThrow("50 MiB")
    expect(readPage).toHaveBeenCalledOnce()
  })

  it("stops paging as soon as the remaining character budget is filled", async () => {
    const offsets: number[] = []
    const result = await readBoundedWorkspaceMentionFile({
      maxChars: 7,
      readPage: async (offset) => {
        offsets.push(offset)
        return offset === 0
          ? {
              success: true,
              content: "abcd",
              contentBytes: 4,
              size: 100,
              modified_at: "2026-08-25T00:00:00.000Z",
              offset: 0,
              nextOffset: 4,
              hasMore: true,
              hasPrevious: false,
              truncated: true,
              lineCount: 1
            }
          : {
              success: true,
              content: "efgh",
              contentBytes: 4,
              size: 100,
              modified_at: "2026-08-25T00:00:00.000Z",
              offset: 4,
              nextOffset: 8,
              hasMore: true,
              hasPrevious: true,
              truncated: true,
              lineCount: 1
            }
      }
    })

    expect(offsets).toEqual([0, 4])
    expect(result).toEqual({ success: true, content: "abcdefg", size: 100, truncated: true })
  })

  it("rejects a non-advancing preview cursor", async () => {
    await expect(
      readBoundedWorkspaceMentionFile({
        maxChars: 100,
        readPage: async () => ({
          success: true,
          content: "x",
          contentBytes: 1,
          size: 10,
          modified_at: "2026-08-25T00:00:00.000Z",
          offset: 0,
          nextOffset: 0,
          hasMore: true,
          hasPrevious: false,
          truncated: true,
          lineCount: 1
        })
      })
    ).resolves.toEqual({ success: false })
  })

  it("cancels the underlying worker when the 3-second enhancement timeout expires", async () => {
    vi.useFakeTimers()
    const cancel = vi.fn()
    const mentionedFile = toMentionedWorkspaceFile(
      {
        id: "/notes.md",
        displayPath: "notes.md",
        workspaceFilePath: "/notes.md",
        filename: "notes.md",
        size: 20
      },
      "C:/workspace"
    )
    const pending = resolveAtFileAttachments({
      rawMessage: "",
      attachments: [],
      mentionedFiles: [mentionedFile],
      workspacePath: "C:/workspace",
      workspaceFiles: [],
      maxAttachments: 3,
      maxTotalChars: 24_000,
      readWorkspaceFile: () => new Promise(() => undefined),
      cancelWorkspaceFileReads: cancel
    })

    await vi.advanceTimersByTimeAsync(3_001)
    await expect(pending).resolves.toMatchObject({
      attachments: [],
      warningMessage: "@文件部分处理失败，已按普通消息继续发送。"
    })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("binds a selected chip to its normalized workspace and removes it after A -> B", () => {
    vi.stubGlobal("window", { electron: { process: { platform: "win32" } } })
    const selectedInA = toMentionedWorkspaceFile(
      {
        id: "/same.md",
        displayPath: "same.md",
        workspaceFilePath: "/same.md",
        filename: "same.md"
      },
      "C:\\Workspace-A\\"
    )

    expect(isMentionedWorkspaceFileForWorkspace(selectedInA, "c:/workspace-a")).toBe(true)
    expect(isMentionedWorkspaceFileForWorkspace(selectedInA, "C:/workspace-b")).toBe(false)
    expect(retainMentionedWorkspaceFilesForWorkspace([selectedInA], "C:/workspace-b")).toEqual([])
  })

  it("never reads B/same.md or labels it as A/same.md when an A chip is stale", async () => {
    const selectedInA = toMentionedWorkspaceFile(
      {
        id: "/same.md",
        displayPath: "same.md",
        workspaceFilePath: "/same.md",
        filename: "same.md"
      },
      "C:/workspace-a"
    )
    const readWorkspaceFile = vi.fn().mockResolvedValue({
      success: true,
      content: "content from workspace B"
    })

    const result = await resolveAtFileAttachments({
      rawMessage: "",
      attachments: [],
      mentionedFiles: [selectedInA],
      workspacePath: "C:/workspace-b",
      workspaceFiles: [{ path: "/same.md", is_dir: false }],
      maxAttachments: 3,
      maxTotalChars: 24_000,
      readWorkspaceFile
    })

    expect(readWorkspaceFile).not.toHaveBeenCalled()
    expect(result.attachments).toEqual([])
    expect(result.warningMessage).toBe("@文件所属工作区已变更，旧工作区引用未被发送。")
  })
})


it("keeps explicit Bot identities while resolving same-named and surrounding real file references", async () => {
  const rawMessage = "@a.csv @b.csv @a.csv @c.csv @b.csv"
  const protectedRanges = [{ start: 7, end: 13 }, { start: 14, end: 20 }]
  const reads: string[] = []
  const result = await resolveAtFileAttachments({
    rawMessage, protectedRanges, attachments: [], mentionedFiles: [], workspacePath: "/workspace",
    workspaceFiles: ["a.csv", "b.csv", "c.csv"].map(path => ({ path, name: path, is_dir: false } as FileInfo)),
    maxAttachments: 5, maxTotalChars: 1000,
    readWorkspaceFile: async path => { reads.push(path); return { success: true, content: "id,amount\n1,3" } }
  })
  expect(reads).toEqual(["/a.csv", "/c.csv", "/b.csv"])
  expect(result.cleanedMessage).toBe("a.csv @b.csv @a.csv c.csv b.csv")
  expect(result.attachments).toHaveLength(3)
  const onlyBot = await resolveAtFileAttachments({
    rawMessage: "@b.csv", protectedRanges: [{ start: 0, end: 6 }], attachments: [], mentionedFiles: [], workspacePath: "/workspace",
    workspaceFiles: [{ path: "b.csv", name: "b.csv", is_dir: false } as FileInfo], maxAttachments: 5, maxTotalChars: 1000,
    readWorkspaceFile: async () => { throw new Error("Selected Bot is not a file") }
  })
  expect(onlyBot.attachments).toEqual([])
  expect(onlyBot.cleanedMessage).toBe("@b.csv")
  expect(onlyBot.textEdits).toEqual([])
})
