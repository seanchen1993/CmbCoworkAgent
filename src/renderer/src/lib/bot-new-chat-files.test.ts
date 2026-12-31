import { MAX_ATTACHMENT_PICKER_FILES } from "../../../shared/file-attachment"
import { describe, expect, it, vi } from "vitest"
import type { BotClient } from "../../../shared/bots/contracts"
import type { FileAttachment } from "../../../shared/file-attachment"
import { assertBotDocumentSubmission, withBotDocumentScope } from "./attachment-qa"
import { needsNewChatReview, newChatInfoNotice, addNewChatPaste, BotDraftFileTransfer, isNewChatVisualFile, labelId, validateNewChatFiles, newChatFileLabels,
  newChatFileText, rollbackRecordedNewChatHandoff, type EditNewChatFiles, type NewChatFile } from "./bot-new-chat-files"
import type { FileJobItem, FileJobTicket } from "../../../shared/file-jobs"

const retained = (name: string): FileAttachment => ({
  filename: name,
  filePath: `shared/id/${name}`,
  content: "42",
  size: 2,
  mimeType: "text/plain",
  truncated: false
})

describe("new Bot chat attachment handoff", () => {
  it("keeps paste gesture positions across slower metadata, drag and picker, and releases a closed slot", async () => {
    const forgetClipboardImage = vi.fn()
    vi.stubGlobal("window", { api: { file: { forgetClipboardImage } } })
    let files: NewChatFile[] = []
    const edit: EditNewChatFiles = update => { files = update(files); return true }
    const metadata = (name: string) => ({ filename: name, size: 1, token: name })
    let finish!: (image: ReturnType<typeof metadata>) => void
    const paste = () => addNewChatPaste(Promise.resolve([{ kind: "clipboard-request",
      metadata: new Promise(resolve => { finish = resolve }) }]), edit)
    try {
      const first = paste()
      const resolveFirst = finish
      const second = paste()
      const resolveSecond = finish
      const transfer = new BotDraftFileTransfer()
      expect(transfer.blocked(files)).toBe(true)
      edit(items => [...items, new File(["d"], "drop.md"), new File(["p"], "picker.md")])
      resolveSecond(metadata("b.png"))
      await second
      expect(files.map(file => file.name)).toEqual(["剪贴板附件", "b.png", "drop.md", "picker.md"])
      resolveFirst(metadata("a.png"))
      await first
      expect(files.map(file => file.name)).toEqual(["a.png", "b.png", "drop.md", "picker.md"])
      expect(transfer.blocked(files)).toBe(false)
      await addNewChatPaste(Promise.resolve([{ kind: "clipboard-request", metadata: Promise.reject(new Error("clipboard changed")) }]), edit)
      expect(files.at(-1)).toMatchObject({ kind: "reselect", detail: "clipboard changed" })
      expect(transfer.blocked(files)).toBe(true)
      const late = paste()
      edit(items => items.filter(file => !("kind" in file && file.kind === "paste-pending")))
      finish(metadata("discard.png"))
      await late
      expect(forgetClipboardImage).toHaveBeenCalledExactlyOnceWith("discard.png")
      expect(files.map(file => file.name)).not.toContain("discard.png")
    } finally { vi.unstubAllGlobals() }
  })

  it("restores only labels until the user reselects files for a new recipient", async () => {
    const values = new Map<string,string>()
    vi.stubGlobal("localStorage", { getItem: (k: string) => values.get(k), setItem: (k: string,v: string) => values.set(k,v),
      removeItem: (k: string) => values.delete(k) })
    try {
      newChatFileLabels("local", [
        { kind: "clipboard", name: "p.png", size: 20 * 1024 * 1024, token: "private-token" },
        { kind: "reselect", name: "book.docx", size: 50 * 1024 * 1024 },
        { kind: "reselect", name: "oversized.webp", size: 20 * 1024 * 1024 + 1 }
      ])
      expect([...values.values()].join("")).not.toContain("private-token")
      const files = newChatFileLabels("local")
      expect(files).toEqual([
        { kind: "reselect", name: "p.png", size: 20 * 1024 * 1024 },
        { kind: "reselect", name: "book.docx", size: 50 * 1024 * 1024 }
      ])
      await expect(new BotDraftFileTransfer().retain({ hostId: "local" } as BotClient, "b", undefined, files, [], () => true))
        .rejects.toThrow("重新选择")
      newChatFileLabels("local", [])
      expect(newChatFileLabels("local")).toEqual([])
    } finally { vi.unstubAllGlobals() }
  })

  it("persists the first local attachment question, later edits and removal without a handoff", () => {
    const values = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key)
    })
    try {
      newChatFileText("synthetic", "session only")
      expect(values.size).toBe(0)
      newChatFileText("local", " left\nright ")
      expect(newChatFileText("local")).toBe(" left\nright ")
      newChatFileText("local", "revised")
      expect(newChatFileText("local")).toBe("revised")
      newChatFileText("local", "")
      expect(values.size).toBe(0)
    } finally { vi.unstubAllGlobals() }
  })

  it("opens visual documents for direct first send only with the full local policy", () => {
    const files = [new File(["test"], "report.DOCX. ")]
    const review = (hostId: string, files: NewChatFile[]) => needsNewChatReview(hostId, files, "bot-private")
    const api = { attachmentOnDemand: true, disabledAttachmentD41: false,
      disabledAttachmentV2Writes: "", file: { attachmentQa: {} } }
    vi.stubGlobal("window", { api })
    try {
      expect(review("local", files)).toBe(false)
      expect(review("remote", files)).toBe(true)
      expect(review("local", [...files, new File(["img"], "photo.JPG")])).toBe(true)
      vi.stubGlobal("window", { api: { ...api, disabledAttachmentV2Writes: "bot-group" } })
      expect(needsNewChatReview("local", files, "bot-group")).toBe(true)
      expect(review("local", files)).toBe(false)
      for (const policy of [{ disabledAttachmentD41: true }, { attachmentOnDemand: false },
        { disabledAttachmentV2Writes: "bot-new" }, { disabledAttachmentV2Writes: "bot-private" }, { file: {} }]) {
        vi.stubGlobal("window", { api: { ...api, ...policy } })
        expect(review("local", files)).toBe(true)
      }
    } finally { vi.unstubAllGlobals() }
  })

  it.each([undefined, "group"])("stops the first handoff without discarding the pending input (%s)", async groupId => {
    const file = new File(["x"], "first.docx")
    const active = Promise.withResolvers<void>()
    const api = {
      attachmentQa: {},
      reserveJobs: vi.fn(async (_scope, [item]: FileJobItem[]) =>
        [{ token: crypto.randomUUID(), attachmentId: item.attachmentId, attempt: 1 }]),
      activateJob: vi.fn(() => active.promise),
      runJob: vi.fn(async () => ({ ...retained(file.name), content: "", filePath: "",
        botInputId: "input-" + crypto.randomUUID(), botInlineReader: "owner", fairText: true,
        selectionEntry: "bot-new", botDocumentVersion: 2, deferredDocument: true })),
      acceptJobs: vi.fn(), cancelJob: vi.fn(async () => {})
    }
    vi.stubGlobal("window", { api: { file: api, attachmentOnDemand: true, disabledAttachmentD41: false } })
    try {
      const transfer = new BotDraftFileTransfer()
      const retain = () => transfer.retain({ hostId: "local" } as BotClient, "bot", groupId, [file], [], () => true)
      const first = retain()
      expect(transfer.waitingForFiles).toBe(true)
      transfer.stopWaiting()
      await expect(first).rejects.toThrow("未发送")
      active.resolve()
      await vi.waitFor(() => expect(transfer.state(file)?.phase).toBe("ready"))
      expect(api.acceptJobs).not.toHaveBeenCalled()
      expect(transfer.waitingForFiles).toBe(false)
      const ready = await retain()
      expect(api.reserveJobs).toHaveBeenCalledTimes(1)
      expect(api.reserveJobs.mock.calls[0][0]).toMatchObject({ botId: "bot", groupId, entry: "bot-new" })
      expect(api.reserveJobs).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), [file])
      expect(ready[0].selection).toEqual({ entry: "bot-new", text: "auto", figures: [] })
      expect(() => assertBotDocumentSubmission(ready, "bot-new")).not.toThrow()
      expect(withBotDocumentScope(ready)[0].selection?.inline).toBe(true)
      await transfer.accept()
      expect(api.acceptJobs).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })

  it("waits for a cancelled reservation to return before retrying that file", async () => {
    const firstReply = Promise.withResolvers<void>()
    const active = new Set<string>()
    const api = {
      async reserveJobs(_scope: unknown, [item]: FileJobItem[]) {
        if (active.has(item.attachmentId)) throw new Error("duplicate job")
        active.add(item.attachmentId)
        if (item.attempt === 1) await firstReply.promise
        return [{ attachmentId: item.attachmentId, attempt: item.attempt, token: String(item.attempt) }]
      },
      activateJob: vi.fn().mockResolvedValue(undefined),
      runJob: vi.fn().mockResolvedValue(retained("pending.txt")),
      cancelJob: vi.fn(async (ticket: FileJobTicket) => { active.delete(ticket.attachmentId) })
    }
    vi.stubGlobal("window", { api: { file: api } })
    try {
      const transfer = new BotDraftFileTransfer(), file = new File(["x"], "pending.txt")
      const first = expect(transfer.retain({ hostId: "local" } as BotClient, "bot", undefined,
        [file], [], () => true)).rejects.toThrow("取消")
      transfer.cancel(file)
      const retry = transfer.retry(file)
      expect(api.activateJob).not.toHaveBeenCalled()
      firstReply.resolve()
      await Promise.all([first, retry])
      expect(transfer.state(file)).toMatchObject({ attempt: 2, phase: "ready" })
      expect(api.runJob).toHaveBeenCalledTimes(1)
      transfer.clear()
    } finally { vi.unstubAllGlobals() }
  })

  it.each([undefined, "group"])("preserves file identities and clipboard slots before local import for %s", async groupId => {
    const a = new File(["a"], "a.txt"), b = new File(["b"], "b.txt")
    const clipboard = { kind: "clipboard" as const, name: "paste.png", size: 1, token: "clip" }
    const api = {
      reserveJobs: vi.fn().mockRejectedValue(new Error("无法导入受保护的文件")),
      activateJob: vi.fn(), runJob: vi.fn()
    }
    vi.stubGlobal("window", { api: { file: api } })
    try {
      const transfer = new BotDraftFileTransfer()
      await expect(transfer.retain({ hostId: "local" } as BotClient, "bot", groupId,
        [a, clipboard, b], [], () => true)).rejects.toThrow("受保护")
      const [scope, , , originals] = api.reserveJobs.mock.calls[0]
      expect(scope.groupId).toBe(groupId)
      expect(originals).toHaveLength(3)
      expect(originals[0]).toBe(a)
      expect(originals[1]).toBeNull()
      expect(originals[2]).toBe(b)
      expect(api.activateJob).not.toHaveBeenCalled()
      expect(api.runJob).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it("reserves a new chat batch before reading, shows a later file first and cancels a single slow file", async () => {
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const slow = new File(["1"], "first.txt"), fast = new File(["2"], "second.txt")
    const files = [slow, fast]
    const readSlow = vi.spyOn(slow, "arrayBuffer")
    const tickets: FileJobTicket[] = []
    const api = {
      reserveJobs: vi.fn((_scope, items: FileJobItem[]) => items.map((item, i) => {
        const ticket = { attachmentId: item.attachmentId, attempt: item.attempt, token: String(i) + "-" + item.attempt }
        tickets.push(ticket)
        return ticket
      })),
      activateJob: vi.fn((ticket: FileJobTicket) => ticket.token === "0-1" ? waiting : Promise.resolve()),
      runJob: vi.fn(async (ticket: FileJobTicket) => retained(ticket.token === "1-1" ? fast.name : slow.name)),
      cancelJob: vi.fn(async () => {}), acceptJobs: vi.fn<(batch: FileJobTicket[]) => Promise<void>>().mockResolvedValue(undefined)
    }
    vi.stubGlobal("window", { api: { file: api, disabledAttachmentD41: false } })
    try {
      const transfer = new BotDraftFileTransfer(), client = { hostId: "local" } as BotClient
      const first = transfer.retain(client, "bot", "group", files, [], () => true, 37)
      await vi.waitFor(() => expect(transfer.state(fast)?.phase).toBe("ready"))
      expect(api.reserveJobs).toHaveBeenCalledTimes(1)
      expect(api.reserveJobs.mock.calls[0][0]).toMatchObject({ userTextChars: 37, groupId: "group", fairText: true })
      expect(readSlow).not.toHaveBeenCalled()
      transfer.cancel(slow)
      release()
      await expect(first).rejects.toThrow("取消")
      expect(api.cancelJob).toHaveBeenCalledWith(tickets[0])
      expect(transfer.blocked(files)).toBe(true)
      await expect(transfer.retain(client, "bot", "group", files, [], () => true)).rejects.toThrow("逐项重试")
      await expect(transfer.accept()).rejects.toThrow("无法移交")
      expect(api.reserveJobs).toHaveBeenCalledTimes(1)
      await transfer.retry(slow)
      expect(await transfer.retain(client, "bot", "group", files, [], () => true)).toMatchObject([
        { filename: slow.name }, { filename: fast.name }])
      expect(api.runJob).toHaveBeenCalledTimes(2)
      expect(api.runJob).toHaveBeenLastCalledWith(tickets[2], expect.any(ArrayBuffer), 96_000, expect.anything())
      expect(api.acceptJobs).not.toHaveBeenCalled()
      await transfer.accept()
      expect(api.acceptJobs).toHaveBeenCalledTimes(1)
      expect(api.acceptJobs.mock.calls[0][0]).toEqual([tickets[2], tickets[1]])
    } finally { release(); vi.unstubAllGlobals() }
  })
  it("restores the replaced target and later edits if a recorded new-chat batch did not commit", () => {
    const old = { ...retained("same.txt"), botInputId: "old" }
    const incoming = { ...old, botInputId: "incoming" }
    const later = { ...old, botInputId: "later" }
    const record = {
      scope: { kind: "bot" as const, botId: "bot", groupId: "group" },
      items: [{ inputId: "incoming", label: "label", ticket: { token: "ticket", attachmentId: "row", attempt: 1 } }],
      edit: { sourceText: "question", previousText: "previous", stagedText: "question", replaced: [old] }
    }
    expect(rollbackRecordedNewChatHandoff(record, { text: "question + edit", attachments: [incoming, later] }))
      .toEqual({ text: "previous + edit", attachments: [old, later] })
    const edited = { text: "other", attachments: [later] }
    expect(rollbackRecordedNewChatHandoff(record, edited)).toBe(edited)
  })

  it("reviews the visual filename accepted by the Host and sends plain text directly", () => {
    const file = (name: string) => new File(["input"], name)
    expect(isNewChatVisualFile(file("report.DOCX. "))).toBe(true)
    expect(isNewChatVisualFile(file("photo.JPEG"))).toBe(true)
    expect(isNewChatVisualFile(file("note.txt"))).toBe(false)
  })

  it("retries only failed imports, then reimports for a different recipient", async () => {
    const a = new File(["42"], "a.txt"),
      b = new File(["43"], "b.txt")
    const attachFileBytes = vi
      .fn()
      .mockResolvedValueOnce([retained("a.txt")])
      .mockRejectedValueOnce(new Error("parser unavailable"))
      .mockResolvedValueOnce([retained("b.txt")])
      .mockResolvedValueOnce([retained("a.txt")])
      .mockResolvedValueOnce([retained("b.txt")])
    const client = { hostId: "local", attachFileBytes } as unknown as BotClient
    const transfer = new BotDraftFileTransfer()
    await expect(transfer.retain(client, "a", undefined, [a, b], [], () => true)).rejects.toThrow(
      "parser unavailable"
    )
    await expect(transfer.retain(client, "a", undefined, [a, b], [], () => true)).rejects.toThrow("逐项重试")
    expect(attachFileBytes).toHaveBeenCalledTimes(2)
    await transfer.retry(b)
    const result = await transfer.retain(client, "a", undefined, [a, b], [], () => true)
    expect(result.map((file) => file.filename)).toEqual(["a.txt", "b.txt"])
    expect(attachFileBytes).toHaveBeenCalledTimes(3)
    expect(attachFileBytes.mock.calls[2][2]).toBe(95_998)
    await transfer.retain(client, "b", "group", [a, b], [], () => true)
    expect(attachFileBytes).toHaveBeenCalledTimes(5)
    expect(attachFileBytes.mock.calls[3][0]).toBe("b")
    expect(attachFileBytes.mock.calls[3][3]).toBe("group")
  })

  it("rejects oversized and too many attachments before reading bytes or invoking IPC", async () => {
    const file = new File(["42"], "a.txt")
    const large = { kind: "reselect", name: "large.txt", size: 50 * 1024 * 1024 + 1 } as const
    expect(() => validateNewChatFiles([large])).toThrow("50 MiB")
    expect(() => validateNewChatFiles([{ ...large, name: "large.JPG. " }])).toThrow("20 MiB")
    const attachFileBytes = vi.fn()
    const client = { hostId: "local", attachFileBytes } as unknown as BotClient
    await expect(
      new BotDraftFileTransfer().retain(
        client,
        "a",
        undefined,
        Array(MAX_ATTACHMENT_PICKER_FILES).fill(file),
        [retained("b"), retained("c")],
        () => true
      )
    ).rejects.toThrow(String(MAX_ATTACHMENT_PICKER_FILES))
    expect(attachFileBytes).not.toHaveBeenCalled()
  })

  it("does not give a late upload to a different conversation", async () => {
    let current = true
    const file = new File(["42"], "a.txt")
    const attachFileBytes = vi.fn(async () => {
      current = false
      return [retained("a.txt")]
    })
    const client = { hostId: "local", attachFileBytes } as unknown as BotClient
    await expect(
      new BotDraftFileTransfer().retain(client, "a", undefined, [file], [], () => current)
    ).rejects.toThrow("收件人已切换")
  })

  it("allows a visual selection when existing attachments leave no text budget", async () => {
    const file = new File(["photo"], "photo.png")
    const existing = [{ ...retained("existing.txt"), content: "x".repeat(96_000) }]
    const image = { ...retained(file.name), content: "", mimeType: "image/png" }
    const attachFileBytes = vi.fn().mockResolvedValue([image])
    const client = { hostId: "local", attachFileBytes } as unknown as BotClient
    const transfer = new BotDraftFileTransfer()
    await expect(transfer.retain(client, "a", "group", [file], existing, () => true))
      .resolves.toEqual([{ ...image, attachmentId: labelId(file) }])
    expect(attachFileBytes).toHaveBeenCalledWith("a",
      [{ fileName: file.name, bytes: expect.any(ArrayBuffer) }], 0, "group")
    await expect(transfer.retain(client, "a", "group", [new File(["text"], "note.txt")], existing, () => true))
      .rejects.toThrow("正文字数已达上限")
  })

  it("shares retained files only within the same group and respects existing draft text budgets", async () => {
    const file = new File(["42"], "a.txt")
    const attachFileBytes = vi.fn().mockResolvedValue([retained("a.txt")])
    const client = { hostId: "local", attachFileBytes } as unknown as BotClient
    const transfer = new BotDraftFileTransfer()
    await transfer.retain(client, "a", "group", [file], [], () => true)
    await transfer.retain(client, "b", "group", [file], [], () => true)
    expect(attachFileBytes).toHaveBeenCalledTimes(1)
    await expect(
      transfer.retain(
        client,
        "b",
        "group",
        [file],
        [{ ...retained("existing"), content: "x".repeat(95_999) }],
        () => true
      )
    ).rejects.toThrow("96,000")
    transfer.keep([])
    await transfer.retain(client, "b", "group", [file], [], () => true)
    expect(attachFileBytes).toHaveBeenCalledTimes(2)
  })
})


it("rejects a large complete source selection before reading any File or calling IPC", async () => {
  const arrayBuffer = vi.fn()
  const files = Array.from({ length: 6 }, (_, i) => ({ name: `photo${i}.png`, size: 20 * 1024 * 1024, arrayBuffer }) as unknown as File)
  const attachFileBytes = vi.fn()
  await expect(new BotDraftFileTransfer().retain({ hostId: "local", attachFileBytes } as unknown as BotClient,
    "owner", undefined, files, [], () => true)).rejects.toThrow("100 MiB")
  expect(arrayBuffer).not.toHaveBeenCalled()
  expect(attachFileBytes).not.toHaveBeenCalled()
})

it("requires a first-send notice for private and group metadata receipts, regardless of name", () => {
  const ordinary = retained("same.ts")
  const info = { ...ordinary, fileInfoOnly: true as const, content: "", filePath: "" }
  expect(newChatInfoNotice([ordinary])).toBeUndefined()
  expect(newChatInfoNotice([{ ...ordinary, filename: "deck.PPTX", embeddedImageCount: 1 }])).toContain("裁剪")
  expect(newChatInfoNotice([{ ...ordinary, filename: "deck.pptx" }])).toBeUndefined()
  expect(newChatInfoNotice([ordinary, info])).toContain("仅发送文件名和大小")
  expect(newChatInfoNotice([info, info])?.split("\n").slice(1)).toEqual(["same.ts", "same.ts"])
})
