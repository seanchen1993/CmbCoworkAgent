import { assertBotDocumentSubmission, withBotDocumentScope } from "./attachment-qa"
import { resolveSubmissionParts } from "./ordered-submission"
import { getDraftDocumentTicket, releaseDraftDocuments } from "./draft-document-tickets"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FileJobChip } from "../components/chat/FileJobChip"
import { DraftAttachmentCard } from "../components/chat/AttachmentCard"
import { DEFAULT_ATTACHMENT_BUDGET_POLICY } from "../../../shared/attachment-budget-policy"
import { ComposerFileJobs, browserFileBudgetError, canAwaitFiles, waitForComposerFiles, waitForFilePreparation, fileJobId, holdsFileJob, orderedComposerFileRows, readComposerPaste, workspaceCandidateInput } from "./composer-file-jobs"
import { searchWorkspaceMentionFiles } from "../features/mentions/at-file-mention-index"
import { workspaceMentionDraftView } from "../features/mentions/atFileAttachments"
import type { FileInfo } from "../types"
import { MAX_ATTACHMENT_TOTAL_BYTES, type FileAttachment } from "../../../shared/file-attachment"
import type { FileJobItem, FileJobTicket } from "../../../shared/file-jobs"

function deferred<T>() {
  let resolve!: (result: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}
function fixture(context?: () => { modelId?: string; userTextChars: number; usedInputTokens?: number }) {
  const names = new Map<string, string>()
  const api = {
    reserveJobs: vi.fn(async (_scope, items: FileJobItem[]): Promise<FileJobTicket[]> => items.map(item => {
      names.set(item.attachmentId, item.source.kind === "bytes" ? item.source.filename : item.source.filePath)
      return { attachmentId: item.attachmentId, attempt: item.attempt, token: crypto.randomUUID() }
    })),
    activateJob: vi.fn<(ticket: FileJobTicket) => Promise<void>>(async () => {}),
    runJob: vi.fn(async (ticket: FileJobTicket) => {
      const filename = names.get(ticket.attachmentId)!
      return { filename, filePath: filename, content: filename, size: 1, mimeType: "text/plain", truncated: false }
    }),
    cancelJob: vi.fn<(ticket: FileJobTicket) => Promise<void>>(async () => {}),
    acceptJob: vi.fn<(ticket: FileJobTicket) => Promise<void>>(async () => {}),
    clipboardImage: vi.fn(async () => ({ filename: "paste.png", size: 1, token: "bitmap" })),
    readClipboardImage: vi.fn<(token: string, ticket: FileJobTicket) => Promise<ArrayBuffer>>(async () => new ArrayBuffer(1)),
    forgetClipboardImage: vi.fn()
  }
  vi.stubGlobal("window", { api: { file: api } })
  let files: FileAttachment[] = []
  const budget = { count: 0, bytes: 0, chars: 0, images: 0 }
  const jobs = new ComposerFileJobs("current")
  jobs.configure({
    scope: { kind: "thread", threadId: "thread", workspacePath: "W:/work" }, key: "current",
    context, budget: () => budget,
    publish: (_file, insert) => { files = insert(files) },
    retract: id => { files = files.filter(file => fileJobId(file) !== id) }
  })
  return { jobs, api, budget, files: () => files }
}
function upload(name: string) { return { kind: "file" as const, file: new File(["x"], name) } }

it("does not start a file job if the editor rejects replacement of a saving atom", async () => {
  const { jobs, api } = fixture()
  expect(await jobs.add([upload("new.txt")], undefined, () => false)).toEqual([])
  expect(jobs.snapshot()).toEqual([])
  expect(api.reserveJobs).not.toHaveBeenCalled()
})

it("preserves the host attachment id returned by the job and reports async publish failures", async () => {
  const { jobs, api, files, budget } = fixture()
  const errors: Error[] = []
  const retract = vi.fn()
  jobs.configure({
    scope: { kind: "thread", threadId: "thread", workspacePath: "W:/work" },
    key: "current",
    budget: () => budget,
    publish: async () => { throw new Error("设计会话保存失败") },
    retract,
    onError: (_id, error) => errors.push(error)
  })
  api.runJob.mockResolvedValueOnce({
    filename: "host.txt", filePath: "", attachmentId: "host-attachment", content: "host",
    size: 1, mimeType: "text/plain", truncated: false
  } as FileAttachment)
  await jobs.add([upload("host.txt")])
  expect(files()).toEqual([])
  expect(retract).toHaveBeenCalledOnce()
  expect(jobs.snapshot()[0]).toMatchObject({ state: "failed", error: "设计会话保存失败", canRetry: true })
  expect(errors.map(error => error.message)).toEqual(["设计会话保存失败"])
})

it("keeps a staged attachment id when publishing succeeds", async () => {
  const { jobs, api, files } = fixture()
  api.runJob.mockResolvedValueOnce({
    filename: "host.txt", filePath: "", attachmentId: "host-attachment", content: "host",
    size: 1, mimeType: "text/plain", truncated: false
  } as FileAttachment)
  await jobs.add([upload("host.txt")])
  expect(files()[0]).toMatchObject({ attachmentId: "host-attachment" })
  expect(fileJobId(files()[0])).toBe(jobs.snapshot()[0].id)
})

it("allows a new attachment while a failed row remains visible", async () => {
  const { jobs, api, files } = fixture()
  api.reserveJobs.mockRejectedValueOnce(new Error("首次附件失败"))

  await jobs.add([upload("failed.txt")])
  expect(jobs.snapshot()[0]).toMatchObject({ state: "failed", filename: "failed.txt" })

  await jobs.add([upload("next.txt")])
  expect(jobs.snapshot()).toEqual([
    expect.objectContaining({ state: "failed", filename: "failed.txt" }),
    expect.objectContaining({ state: "ready", filename: "next.txt" })
  ])
  expect(files()).toEqual([expect.objectContaining({ filename: "next.txt" })])
})
beforeEach(() => {
  const saved = new Map<string, string>()
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) })
})
afterEach(() => vi.unstubAllGlobals())

describe("ordered composer file jobs", () => {
  it("releases a typed @file submission before the original workspace job settles", async () => {
    const { jobs, api, files } = fixture()
    const ack = deferred<void>()
    api.acceptJob.mockImplementationOnce(async () => ack.promise)
    const pending = jobs.add([workspaceCandidateInput("/note.txt", { kind: "bot", botId: "b" })])
    const controller = new AbortController()
    const waiting = waitForFilePreparation(pending, controller.signal)
    controller.abort()
    expect(await waiting).toBeUndefined()
    expect(jobs.hasUnresolved()).toBe(true)
    ack.resolve()
    const ids = await pending
    expect(ids).toEqual(files().map(fileJobId))
    expect(api.cancelJob).not.toHaveBeenCalled()
    expect(await waitForFilePreparation(pending, new AbortController().signal)).toEqual(ids)
  })

  it("waits for every accepted upload and consumes the original send gesture only once", async () => {
    const { jobs, api, files } = fixture()
    const ack = deferred<void>()
    const handoff = deferred<void>()
    api.acceptJob.mockImplementationOnce(async () => {
      handoff.resolve()
      await ack.promise
    })
    const loading = jobs.add([upload("a.txt"), upload("b.txt")])
    const start = jobs.snapshot()
    const pending = waitForComposerFiles(start, files(), "version")
    await handoff.promise
    expect(canAwaitFiles(jobs.snapshot())).toBe(true)
    expect(pending.check(jobs.snapshot(), files(), "version")).toBe("waiting")
    ack.resolve()
    await loading
    expect(canAwaitFiles(jobs.snapshot())).toBe(false)
    expect(pending.check(jobs.snapshot(), files(), "version")).toBe("send")
    expect(pending.check(jobs.snapshot(), files(), "version")).toBe("cancel")
  })

  it("cancels a pending submit on edit, removal, retry, failure or explicit stop", () => {
    const item = { id: "a", attempt: 1, filename: "a.docx", state: "reading" as const }
    const ready = { ...item, state: "ready" as const }
    const file = { filename: item.filename, filePath: "", content: "", size: 2,
      mimeType: "application/docx", truncated: false, draftJobId: "a", draftJobAttempt: 1 }
    const old = { ...file, draftJobId: "old" }
    const invalid = [
      [], [{ ...item, attempt: 2 }], [{ ...item, id: "other" }],
      [{ ...item, state: "failed" as const }], [{ ...item, state: "cancelled" as const }]
    ]
    for (const rows of invalid) {
      const intent = waitForComposerFiles([item], [old], "v")
      expect(intent.check(rows, [old], "v")).toBe("cancel")
      expect(intent.check([ready], [old, file], "v")).toBe("cancel")
    }
    const create = () => waitForComposerFiles([item], [old], "v")
    expect(create().check([ready], [old, file], "new workspace, model or text")).toBe("cancel")
    expect(create().check([ready], [file], "v")).toBe("cancel")
    expect(create().check([ready], [old], "v")).toBe("cancel")
    expect(create().check([ready], [{ ...old }, file], "v")).toBe("cancel")
    const stopped = create()
    stopped.cancel()
    expect(stopped.check([ready], [old, file], "v")).toBe("cancel")
  })

  it("publishes a previewable empty document card without fetching its content or figures", async () => {
    const { jobs, api, budget } = fixture()
    const previewOriginal = vi.fn()
    const readDraftFigures = vi.fn()
    Object.assign(api, { previewOriginal, readDraftFigures })
    api.runJob.mockResolvedValueOnce({
      filename: "local.docx", filePath: "", content: "", size: 1, mimeType: "application/docx",
      truncated: false, deferredDocument: true, fairText: true, selectionEntry: "ordinary",
      draftTextToken: crypto.randomUUID(), sourceSeal: "a".repeat(64), textSource: { firstAuthorOffset: null }
    } as FileAttachment)
    const files: FileAttachment[] = []
    jobs.configure({
      key: "current", budget: () => budget, retract: vi.fn(), publish: file => { files.push(file) },
      scope: { kind: "thread", workspacePath: null, threadId: "thread", fairText: true, entry: "ordinary" }
    })
    await jobs.add([upload("local.docx")])
    const [file] = files
    expect(file).toMatchObject({ selection: { entry: "ordinary", text: "auto", figures: [] } })
    expect(getDraftDocumentTicket(file)).toEqual(api.acceptJob.mock.calls[0][0])
    const read = vi.fn()
    const html = renderToStaticMarkup(createElement(DraftAttachmentCard, { file, read, onRemove: vi.fn() }))
    expect(html).toContain('aria-label="预览文档 local.docx"')
    expect(html).not.toMatch(/仅发送|未发送|data-attachment-preview/)
    expect(previewOriginal).not.toHaveBeenCalled()
    expect(readDraftFigures).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    releaseDraftDocuments(files, [])
  })

  it.each(["bot-private", "bot-group"] as const)(
    "publishes live %s cards without preloading and preserves an older restricted draft without granting it inline access", async entry => {
      const { jobs, api, budget } = fixture()
      const scope = { kind: "bot" as const, botId: "b", entry, fairText: true as const,
        ...(entry === "bot-group" ? { groupId: "g" } : {}) }
      const files: FileAttachment[] = []
      const previewOriginal = vi.fn(), readDraftFigures = vi.fn(), releaseDraftDocument = vi.fn(async () => {})
      Object.assign(api, { previewOriginal, readDraftFigures, releaseDraftDocument, attachmentQa: {} })
      vi.stubGlobal("window", { api: { file: api, attachmentOnDemand: true, disabledAttachmentD41: false } })
      const receipt: FileAttachment = { filename: "mixed.docx", mimeType: "application/docx",
        filePath: "", content: "", truncated: false, size: 12, botInputId: "input-" + crypto.randomUUID(),
        botInlineReader: "test-owner", fairText: true, selectionEntry: entry, botDocumentVersion: 2,
        deferredDocument: true, textSource: { firstAuthorOffset: null },
        selection: { entry, text: "auto", figures: [] } }
      api.runJob.mockResolvedValueOnce(receipt)
      jobs.configure({ scope, key: "current", budget: () => budget, retract: vi.fn(), workspacePath: "/workspace",
        publish: file => { files.push(file) } })
      const add = jobs.add([entry === "bot-private"
        ? workspaceCandidateInput("/mixed.docx", scope) : upload("mixed.docx")])
      const waiting = waitForComposerFiles(jobs.snapshot(), files.slice(), "frozen")
      expect(waiting.check(jobs.snapshot(), files, "frozen")).toBe("waiting")
      await add
      expect(waiting.check(jobs.snapshot(), files, "frozen")).toBe("send")
      expect(api.reserveJobs.mock.calls[0][0]).toEqual(scope)
      const ticket = api.acceptJob.mock.calls[0][0]
      const [file] = files
      expect(getDraftDocumentTicket(file)).toBe(ticket)
      if (entry === "bot-private") expect(file).toMatchObject({ draftWorkspaceJob: "/workspace/mixed.docx" })
      expect(() => assertBotDocumentSubmission(files, entry)).not.toThrow()
      expect(withBotDocumentScope(files)[0].selection?.inline).toBe(true)
      expect(file.selection).toEqual({ entry, text: "auto", figures: [] })
      const html = renderToStaticMarkup(createElement(DraftAttachmentCard, { file, read: vi.fn(), onRemove: vi.fn() }))
      expect(html).toContain("预览文档 mixed.docx")
      expect(html).not.toMatch(/仅发送|未发送|0 张图|test-owner/)
      expect(previewOriginal).not.toHaveBeenCalled()
      expect(readDraftFigures).not.toHaveBeenCalled()
      const selected: FileAttachment = { ...file, selection: { entry, text: "none", figures: [2] } }
      expect(getDraftDocumentTicket(selected)).toBe(ticket)
      expect(() => assertBotDocumentSubmission([selected], entry)).toThrow("重新添加")
      expect(withBotDocumentScope([selected])[0].selection).toEqual({ entry, text: "none", figures: [2] })
      releaseDraftDocuments([selected], [])
      expect(releaseDraftDocument).toHaveBeenCalledExactlyOnceWith(ticket)
    })

  it("keeps actionable preparation errors without an IPC channel or stack", async () => {
    const { jobs, api } = fixture()
    api.runJob.mockRejectedValueOnce(new Error(
      "Error invoking remote method 'file-jobs:run': Error: 文件已更改，请重新选择。\n    at test (/internal/path)"
    ))
    await jobs.add([upload("report.docx")])
    expect(jobs.snapshot()[0]).toMatchObject({ state: "failed", error: "文件已更改，请重新选择。" })
  })

  it("shows a named card on admission but keeps preview and sending gated by acceptance", async () => {
    const { jobs, api, files } = fixture()
    const bytes = deferred<ArrayBuffer>()
    const accepted = deferred<void>()
    const input = upload("report.docx")
    vi.spyOn(input.file, "arrayBuffer").mockImplementation(() => bytes.promise)
    api.acceptJob.mockImplementationOnce(() => accepted.promise)

    const pending = (state: string, status: string) => {
      const [row] = orderedComposerFileRows(files(), jobs.snapshot())
      if (!("job" in row)) throw new Error("Published an unacknowledged attachment")
      const html = renderToStaticMarkup(createElement(FileJobChip, {
        job: row.job, controller: jobs, onReselect: vi.fn()
      }))
      expect(html).toContain(`data-file-job-state="${state}"`)
      expect(html).toContain("data-draft-attachment")
      expect(html).toContain(">report.docx</span>")
      expect(html).toContain(status)
      expect(html).not.toContain("data-file-card")
      expect(html.includes("取消读取 report.docx")).toBe(state !== "saving")
      expect(jobs.hasUnresolved()).toBe(true)
    }

    const batch = jobs.add([input])
    pending("waiting", "等待处理")
    await vi.waitFor(() => expect(jobs.snapshot()[0].state).toBe("reading"))
    pending("reading", "读取或解析中")
    bytes.resolve(new ArrayBuffer(1))
    await vi.waitFor(() => expect(api.acceptJob).toHaveBeenCalledOnce())
    pending("saving", "正在保存到草稿")
    accepted.resolve()
    await batch
    expect(jobs.hasUnresolved()).toBe(false)
    expect(orderedComposerFileRows(files(), jobs.snapshot())).toEqual([{ file: files()[0], index: 0 }])
  })

  it.each(["ok", "removed", "cancelled", "failed", "removed-at-accept"])(
    "replaces a detached card in place only while it is still current (%s)", async scenario => {
      const { jobs, api, budget } = fixture()
      const scope = { kind: "bot" as const, botId: "bot", entry: "bot-private" as const, fairText: true as const }
      const publish = vi.fn()
      jobs.configure({ key: "current", scope, budget: () => budget, publish, retract: vi.fn() })
      const old: FileAttachment = { filename: "report.txt", filePath: "", content: "old", size: 3,
        originalUnavailable: true, attachmentId: crypto.randomUUID(), mimeType: "text/plain", truncated: false }
      let current = true
      Object.assign(api, {
        select: async () => ({ canceled: scenario === "cancelled", files: [{ filePath: "report.txt", grant: "new" }] }),
        previewOriginal: vi.fn()
      })
      api.runJob.mockImplementation(async () => {
        if (scenario === "removed") current = false
        return { ...old, content: "new", originalUnavailable: undefined, botInputId: "fresh",
          fairText: true, botDocumentVersion: 1, selectionEntry: "bot-private" }
      })
      api.acceptJob.mockImplementation(async () => {
        if (scenario === "failed") throw new Error("not saved")
        if (scenario === "removed-at-accept") current = false
      })
      const result = jobs.pickBotReplacement(old, 100, () => current)
      if (scenario === "failed") await expect(result).rejects.toThrow("not saved")
      else if (scenario !== "ok") expect(await result).toEqual([])
      else {
        const [picked] = await result
        expect(picked).toMatchObject({ attachmentId: old.attachmentId, botInputId: "fresh", content: "new" })
        expect(getDraftDocumentTicket(picked)).toEqual(api.acceptJob.mock.calls[0][0])
        expect(getDraftDocumentTicket(old)).toBeUndefined()
        const parts = [{ type: "text" as const, text: "前" },
          { type: "attachment" as const, attachmentId: old.attachmentId! }, { type: "text" as const, text: "后" }]
        expect(resolveSubmissionParts(parts, [picked], "前后", [])).toEqual(parts)
      }
      expect(api.cancelJob).toHaveBeenCalledTimes(["failed", "removed"].includes(scenario) ? 1 : 0)
      expect(publish).not.toHaveBeenCalled()
      expect(old.content).toBe("old")
    })


  it("keeps private selection on every Bot picker batch", async () => {
    const { jobs, api, budget } = fixture()
    const options = { key: "current", budget: () => budget, publish: vi.fn(), retract: vi.fn() }
    const scope = { kind: "bot" as const, botId: "bot", entry: "bot-private" as const, fairText: true as const }
    const picked = { kind: "selected" as const, filePath: "/file", grant: "one" }
    jobs.configure({ ...options, scope })
    await jobs.add([picked])
    expect(api.reserveJobs.mock.calls[0][0]).toEqual(scope)
    await jobs.add([{ ...picked, grant: "two" }])
    expect(api.reserveJobs.mock.calls[1][0]).toEqual(scope)
    expect(api.reserveJobs).toHaveBeenCalledTimes(2)
  })

  it("keeps all Bot @file candidates when earlier previews used the entire excerpt budget", async () => {
    const { jobs, api, budget } = fixture()
    budget.chars = 96_000
    jobs.configure({
      scope: { kind: "bot", botId: "bot", fairText: true }, key: "current",
      budget: () => budget, publish: vi.fn(), retract: vi.fn()
    })
    await jobs.add(["long.txt", "short.txt"].map(filePath => ({ kind: "workspace", filePath })),
      { replacedCount: 0, claim: vi.fn() })
    expect(api.reserveJobs.mock.calls[0][0]).toMatchObject({ fairText: true })
    expect(api.runJob).toHaveBeenCalledTimes(2)
    expect(api.runJob).toHaveBeenNthCalledWith(1, expect.anything(), undefined, 96_000, budget)
    expect(api.runJob).toHaveBeenNthCalledWith(2, expect.anything(), undefined, 96_000, budget)
  })
  it.each([false, true])("sends private/work Bot workspace IDs from suggestions and typed paths (work=%s)", async work => {
    const scope = { kind: "bot" as const, botId: "bot", ...(work ? { workId: "work" } : {}) }
    const index = [{ path: "/nested/report.txt", is_dir: false } as FileInfo]
    const selected = (await searchWorkspaceMentionFiles(index, "report", { allowImages: true }))[0]
    const typed = workspaceMentionDraftView("@nested/report.txt explain", [], [], "/host", index, [])
    expect(selected.workspaceFilePath).toBe("/nested/report.txt")
    for (const path of [selected.workspaceFilePath, ...typed.paths]) {
      expect(workspaceCandidateInput(path, scope)).toEqual({ kind: "workspace", filePath: "nested/report.txt" })
      expect(workspaceCandidateInput(path, { kind: "thread", threadId: "t", workspacePath: "/host" }))
        .toEqual({ kind: "workspace", filePath: "/nested/report.txt" })
    }
    expect(typed.paths).toHaveLength(1)
    expect(workspaceCandidateInput("//remote/path", scope)).toEqual({ kind: "workspace", filePath: "//remote/path" })
  })
  it.each(["cancel", "dispose"] as const)("aborts an in-flight native read before revoking its host permit on %s", async action => {
    const { api, jobs } = fixture()
    const events: string[] = []
    vi.stubGlobal("FileReader", class {
      readAsArrayBuffer() { events.push("read") }
      abort() { events.push("abort") }
    })
    api.cancelJob.mockImplementation(async () => { events.push("revoke") })
    const running = jobs.add([upload("reader.txt")])
    await vi.waitFor(() => expect(events).toEqual(["read"]))
    if (action === "cancel") jobs.cancel(jobs.snapshot()[0].id)
    else jobs.dispose()
    await running
    expect(events).toEqual(["read", "abort", "revoke"])
    expect(api.runJob).not.toHaveBeenCalled()
  })
  it("publishes a fast item independently while keeping the selected order across duplicate labels", async () => {
    const { jobs, api, files } = fixture()
    const held = deferred<ArrayBuffer>()
    const first = upload("same.txt")
    vi.spyOn(first.file, "arrayBuffer").mockImplementation(() => held.promise)
    const batch = jobs.add([first, upload("same.txt")])
    expect(jobs.snapshot().map(row => row.state)).toEqual(["waiting", "waiting"])
    await vi.waitFor(() => expect(jobs.snapshot().map(row => row.state)).toEqual(["reading", "ready"]))
    expect(orderedComposerFileRows(files(), jobs.snapshot()).map(row => "job" in row ? "pending" : "ready")).toEqual(["pending", "ready"])
    const ids = jobs.snapshot().map(row => row.id)
    expect(files().map(fileJobId)).toEqual([ids[1]])
    expect(jobs.hasUnresolved()).toBe(true)
    held.resolve(new ArrayBuffer(1))
    await batch
    expect(files().map(fileJobId)).toEqual(ids)
    expect(jobs.hasUnresolved()).toBe(false)
    expect(api.acceptJob).toHaveBeenCalledTimes(2)
  })

  it("cancels before allocation and fences a late activation from the next attempt", async () => {
    const { jobs, api, files } = fixture()
    const gate = deferred<void>()
    api.activateJob.mockImplementationOnce(() => gate.promise)
    const input = upload("keep.txt")
    const read = vi.spyOn(input.file, "arrayBuffer")
    const old = jobs.add([input])
    await vi.waitFor(() => expect(api.activateJob).toHaveBeenCalledTimes(1))
    const id = jobs.snapshot()[0].id
    jobs.cancel(id)
    expect(read).not.toHaveBeenCalled()
    await jobs.retry(id)
    gate.resolve()
    await old
    expect(read).toHaveBeenCalledTimes(1)
    expect(files()).toHaveLength(1)
    expect(jobs.snapshot()[0]).toMatchObject({ id, state: "ready", attempt: 2 })
  })

  it("keeps a moved job's identity and attempt across reselection and a stale rejection", async () => {
    const { jobs, api, files } = fixture()
    const oldRun = deferred<Awaited<ReturnType<typeof api.runJob>>>()
    const ack = deferred<void>()
    api.runJob.mockRejectedValueOnce(new Error("first failure")).mockReturnValueOnce(oldRun.promise)
    api.acceptJob.mockReturnValueOnce(ack.promise)
    await jobs.add([upload("before.txt")])
    const id = jobs.snapshot()[0].id
    const retry = jobs.retry(id)
    await vi.waitFor(() => expect(api.runJob).toHaveBeenCalledTimes(2))
    const pending = jobs.snapshot()[0]
    jobs.remove(id)
    jobs.restoreUnready(id, pending.filename, pending.attempt)
    expect(jobs.snapshot()[0]).toMatchObject({ id, attempt: 2, state: "failed" })
    expect(jobs.hasUnresolved()).toBe(true)
    const replacement = jobs.reselect(id, upload("after.txt"))
    await vi.waitFor(() => expect(jobs.snapshot()[0]).toMatchObject({ id, attempt: 3, state: "saving" }))
    oldRun.reject(new Error("late previous failure"))
    await retry
    expect(files().map(file => file.filename)).toEqual(["after.txt"])
    ack.resolve()
    await replacement
    expect(jobs.snapshot()[0]).toMatchObject({ id, attempt: 3, state: "ready" })
    expect(jobs.hasUnresolved()).toBe(false)
  })

  it("waits for a stale reservation and its cancellation only for the retried row", async () => {
    const { jobs, api, files } = fixture()
    const held = deferred<FileJobTicket[]>()
    const revocation = deferred<void>()
    api.reserveJobs.mockImplementationOnce(() => held.promise)
    api.cancelJob.mockImplementationOnce(() => revocation.promise)
    const old = jobs.add([upload("first.txt")])
    const id = jobs.snapshot()[0].id
    jobs.cancel(id)
    const retry = jobs.retry(id)
    await jobs.add([upload("neighbor.txt")])
    expect(files().map(file => file.filename)).toEqual(["neighbor.txt"])
    expect(api.reserveJobs).toHaveBeenCalledTimes(2)
    held.resolve([{ attachmentId: id, attempt: 1, token: "stale" }])
    await vi.waitFor(() => expect(api.cancelJob).toHaveBeenCalledTimes(1))
    expect(api.reserveJobs).toHaveBeenCalledTimes(2)
    revocation.resolve()
    await Promise.all([old, retry])
    expect(files().map(file => file.filename)).toEqual(["first.txt", "neighbor.txt"])
    expect(api.acceptJob).toHaveBeenCalledTimes(2)
    expect(jobs.hasUnresolved()).toBe(false)
  })

  it.each([[true, true], [true, false], [false, true]])("recovers a cold handoff only with a host receipt (%s) and its restored descriptor (%s)", async (accepted, held) => {
    const { api } = fixture()
    const scope = { kind: "bot", botId: "original-member", groupId: "group" } as const
    const ticket = { attachmentId: "one", attempt: 2, token: "host-proof" }
    const { FILE_JOB_DRAFT_PREFIX } = await import("./bot-draft-storage")
    localStorage.setItem(FILE_JOB_DRAFT_PREFIX + "cold", JSON.stringify([{ id: ticket.attachmentId,
      attempt: ticket.attempt, state: "saving", receiptScope: scope, filename: "one.txt", receiptToken: ticket.token }]))
    const lookup = vi.fn(async () => accepted ? ["one"] : [])
    const forget = vi.fn(async () => undefined)
    Object.assign(api, { acceptedJobIds: lookup, forgetAcceptedJobs: forget })
    const jobs = ComposerFileJobs.forDraft("cold")
    const retract = vi.fn()
    const saved = { filename: "one.txt", filePath: "", content: "x", truncated: false, size: 1, mimeType: "text/plain",
      draftJobId: ticket.attachmentId, draftJobAttempt: held ? ticket.attempt : ticket.attempt - 1 }
    jobs.configure({ scope: { ...scope, botId: "new-member" }, key: "cold", holds: proof => holdsFileJob([saved], proof),
      budget: () => ({ count: 1, bytes: 1, chars: 1, images: 0 }), retract, publish: vi.fn() })
    expect(jobs.hasUnresolved()).toBe(true)
    await jobs.recoverHandoffs()
    expect(lookup).toHaveBeenCalledWith(scope, [ticket])
    expect(jobs.hasUnresolved()).toBe(!(accepted && held))
    expect(retract).toHaveBeenCalledTimes(accepted && held ? 0 : 1)
    expect(forget).toHaveBeenCalledWith(scope, [ticket])
    expect(api.reserveJobs).not.toHaveBeenCalled()
  })
  it.each([true, false])("only opts into a durable receipt when a draft can recover its descriptor (%s)", async durable => {
    const { api, jobs } = fixture()
    Object.assign(api, { acceptedJobIds: vi.fn(), forgetAcceptedJobs: vi.fn(async () => undefined) })
    jobs.configure({ scope: { kind: "thread", threadId: "thread", workspacePath: "W:/work" }, key: "current",
      holds: durable ? () => true : undefined, budget: () => ({ count: 0, bytes: 0, chars: 0, images: 0 }),
      retract: vi.fn(), publish: vi.fn() })
    await jobs.add([upload("one.txt")])
    expect(api.acceptJob).toHaveBeenCalledWith(expect.anything(), durable)
  })
  it.each([true, false])("allows local removal after the original group member disappears, with a replacement member %s", async hasMember => {
    const { api } = fixture()
    const ticket = { token: "host-proof", attachmentId: "same-id", attempt: 1 }
    const original = { kind: "bot", groupId: "g", botId: "departed" } as const
    const { FILE_JOB_DRAFT_PREFIX } = await import("./bot-draft-storage")
    localStorage.setItem(FILE_JOB_DRAFT_PREFIX + "cold-group", JSON.stringify([{ id: ticket.attachmentId,
      filename: "file.txt", state: "saving", attempt: 1, receiptToken: ticket.token, receiptScope: original }]))
    const lookup = vi.fn(async () => { throw new Error("原群成员已退出") })
    const forget = vi.fn()
    Object.assign(api, { acceptedJobIds: lookup, forgetAcceptedJobs: forget })
    const jobs = ComposerFileJobs.forDraft("cold-group")
    let files = [1, 2, 3].map(attempt => ({ filename: "file.txt", filePath: "", mimeType: "text/plain", size: 1,
      content: "x", truncated: false, draftJobId: attempt === 3 ? "other" : "same-id", draftJobAttempt: attempt }))
    const { matchesDraftJob } = await import("./composer-file-jobs")
    jobs.configure({ scope: hasMember ? { ...original, botId: "current" } : null, key: "cold-group",
      budget: () => ({ count: 3, chars: 3, bytes: 3, images: 0 }), holds: proof => holdsFileJob(files, proof),
      retract: (id, attempt) => { files = files.filter(file => !matchesDraftJob(file, id, attempt)) }, publish: vi.fn() })
    jobs.remove(ticket.attachmentId)
    expect(files).toHaveLength(3)
    await jobs.recoverHandoffs()
    expect(lookup).toHaveBeenCalledWith(original, [ticket])
    expect(jobs.hasUnresolved()).toBe(true)
    jobs.remove(ticket.attachmentId)
    expect(jobs.hasUnresolved()).toBe(false)
    expect(files.map(file => file.draftJobAttempt)).toEqual([2, 3])
    expect(api.acceptJob).not.toHaveBeenCalled()
    expect(forget).not.toHaveBeenCalled()
    expect(api.cancelJob).toHaveBeenCalledWith(ticket)
    expect(ComposerFileJobs.forDraft("cold-group").snapshot()).toHaveLength(0)
  })
  it("keeps receipt proof if local storage becomes unreadable after commit", async () => {
    const { api, jobs } = fixture()
    jobs.configure({ scope: { kind: "thread", threadId: "thread", workspacePath: "W:/work" }, key: "current",
      holds: () => true, budget: () => ({ count: 0, bytes: 0, chars: 0, images: 0 }), retract: vi.fn(), publish: vi.fn() })
    const saved = localStorage
    const unavailable = () => { throw new Error("storage unavailable") }
    const forget = vi.fn(async () => undefined)
    Object.assign(api, { acceptedJobIds: vi.fn(), forgetAcceptedJobs: forget })
    api.acceptJob.mockImplementationOnce(async () => {
      vi.stubGlobal("localStorage", { getItem: unavailable, setItem: unavailable, removeItem: unavailable })
    })
    await jobs.add([upload("one.txt")])
    expect(forget).not.toHaveBeenCalled()
    vi.stubGlobal("localStorage", saved)
    expect(new ComposerFileJobs("current").snapshot()[0].state).toBe("saving")
  })
  it("keeps a committed descriptor after a lost ACK without importing it twice", async () => {
    const { api, jobs, files } = fixture()
    const committed = new Set<string>()
    api.acceptJob.mockImplementation(async ticket => {
      committed.add(ticket.token)
      throw new Error("ACK transport closed")
    })
    Object.assign(api, { acceptedJobIds: async (_scope: unknown, tickets: FileJobTicket[]) =>
      tickets.filter(ticket => committed.has(ticket.token)).map(ticket => ticket.attachmentId) })
    await jobs.add([upload("one.txt")])
    expect(jobs.snapshot()[0].state).toBe("ready")
    expect(files()).toHaveLength(1)
    expect(api.cancelJob).not.toHaveBeenCalled()
    expect(api.runJob).toHaveBeenCalledTimes(1)
  })
  it("leaves a durable recovery marker when a host rejection arrives after the draft unmounts", async () => {
    const { api, jobs, files } = fixture()
    const gate = deferred<void>()
    api.acceptJob.mockImplementation(() => gate.promise)
    const pending = jobs.add([upload("one.txt")])
    await vi.waitFor(() => expect(api.acceptJob).toHaveBeenCalled())
    jobs.dispose()
    gate.reject(new Error("权限已变更"))
    await pending
    expect(files()).toHaveLength(0)
    const next = ComposerFileJobs.forDraft("current")
    expect(next.snapshot()[0].state).toBe("saving")
    const retractSavedDescriptor = vi.fn()
    next.configure({ scope: { kind: "thread", threadId: "thread", workspacePath: "W:/work" }, key: "current",
      budget: () => ({ count: 1, chars: 2, bytes: 3, images: 0 }), retract: retractSavedDescriptor, publish: vi.fn() })
    Object.assign(api, { acceptedJobIds: async () => [] })
    await next.recoverHandoffs()
    expect(retractSavedDescriptor).toHaveBeenCalledWith(next.snapshot()[0].id, next.snapshot()[0].attempt)
    expect(next.snapshot()[0]).toMatchObject({ state: "failed", canRetry: false })
  })
  it("retracts an unaccepted handoff, blocks send, and requires re-selection of a consumed grant", async () => {
    const { jobs, api, files } = fixture()
    const gate = deferred<void>()
    api.acceptJob.mockImplementationOnce(() => gate.promise)
    const transfer = jobs.add([{ kind: "selected", filePath: "/one/name.txt", grant: "opaque" }])
    await vi.waitFor(() => expect(files()).toHaveLength(1))
    expect(jobs.hasUnresolved()).toBe(true)
    gate.reject(new Error("文件权限变更"))
    await transfer
    expect(jobs.snapshot()[0]).toMatchObject({ state: "failed", canRetry: false, error: "文件权限变更" })
    expect(files()).toHaveLength(0)
    expect(api.cancelJob).toHaveBeenCalledTimes(1)
    expect(jobs.hasUnresolved()).toBe(true)
    await jobs.reselect(jobs.snapshot()[0].id, upload("replacement.txt"))
    expect(files()[0].filename).toBe("replacement.txt")
  })

  it.each(["报告\\.txt", "报告.txt\\"])("restores only the POSIX picker basename %s", async filename => {
    const { jobs, api } = fixture()
    api.reserveJobs.mockRejectedValueOnce(new Error("cancelled"))
    await jobs.add([{ kind: "selected", filePath: "/private/" + filename, grant: "secret" }])
    expect(jobs.snapshot()[0].filename).toBe(filename)
    jobs.dispose()
    const restored = new ComposerFileJobs("current")
    expect(restored.snapshot()[0].filename).toBe(filename)
    expect(localStorage.getItem("attachment-jobs:v1:current")).not.toMatch(/private|secret/)
    restored.dispose()
  })

  it("releases late tickets after owner change and restores only a reselectable label", async () => {
    const { jobs, api } = fixture()
    const wait = deferred<FileJobTicket[]>()
    api.reserveJobs.mockImplementationOnce(() => wait.promise)
    const batch = jobs.add([{ kind: "selected", filePath: "/private/hidden/name.txt", grant: "sensitive" }])
    const id = jobs.snapshot()[0].id
    jobs.dispose()
    const restored = new ComposerFileJobs("current")
    expect(restored.snapshot()[0]).toMatchObject({ id, state: "failed", filename: "name.txt" })
    expect(JSON.stringify(restored.snapshot())).not.toMatch(/sensitive|private/)
    wait.resolve([{ attachmentId: id, attempt: 1, token: "late" }])
    await batch
    expect(api.activateJob).not.toHaveBeenCalled()
    expect(api.cancelJob).toHaveBeenCalledTimes(1)
    restored.remove(id)
    expect(localStorage.getItem("attachment-jobs:v1:current")).toBeNull()
  })

  it.each([["folder.txt", 50], ["large.docx", 50], ["photo.JPEG", 20], ["photo.PNG. ", 20]] as const)(
    "checks the %s source limit before asking for a read permit",
    async (name, mib) => {
      const { jobs, api } = fixture()
      const input = upload(name)
      const read = vi.spyOn(input.file, "arrayBuffer")
      Object.defineProperty(input.file, "size", { value: mib * 1024 * 1024 + 1 })
      await expect(jobs.add([input])).rejects.toThrow(new RegExp(`${mib} MiB.*100 MiB.*文件编程.*1024 MiB`))
      expect(api.reserveJobs).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
    }
  )

  it("honors a stricter custom image budget after the shared attachment checks", () => {
    const maxImageBytes = 1024 * 1024
    const policy = { ...DEFAULT_ATTACHMENT_BUDGET_POLICY, maxImageBytes }
    const name = "image.png. "
    expect(browserFileBudgetError([{ name, size: maxImageBytes }], 0, policy)).toBeUndefined()
    expect(browserFileBudgetError([{ name, size: maxImageBytes + 1 }], 0, policy)).toContain("单张图片不能超过 1 MiB")
  })

  it("applies the image budget to the retained filename even when a stricter policy is active", () => {
    const mib = 1024 * 1024
    const policy = { ...DEFAULT_ATTACHMENT_BUDGET_POLICY, maxImageBytes: 5 * mib }
    const check = (name: string, size: number) => browserFileBudgetError([{ name, size }], 0, policy)
    expect(check("scan.JpG. ", 5 * mib)).toBeUndefined()
    expect(check("scan.JpG. ", 5 * mib + 1)).toContain("单张图片不能超过 5 MiB")
    expect(check("scan.JpG. ", 51 * mib)).toContain("单张图片不能超过 5 MiB")
    expect(check("scan.jpg.txt. ", 50 * mib)).toBeUndefined()
    expect(check("scan.jpg.txt. ", 50 * mib + 1)).toContain("单个文档不能超过 50 MiB")
  })

  it("reserves exactly 100 MiB, reading current context without changing the draft identity", async () => {
    let modelId = "long"
    const { jobs, api } = fixture(() => ({ modelId, userTextChars: 16, usedInputTokens: 91 }))
    const pair = [upload("left.docx"), upload("right.txt")]
    for (const input of pair) Object.defineProperty(input.file, "size", { value: 50 * 1024 * 1024 })
    await jobs.add(pair)
    expect(api.reserveJobs.mock.calls[0][0]).toMatchObject({ modelId, usedInputTokens: 91, userTextChars: 16 })
    modelId = "short"
    await jobs.add([upload("small.txt")])
    expect(api.reserveJobs.mock.calls[1][0]).toMatchObject({ modelId })
    expect(jobs.snapshot().every(row => row.state === "ready")).toBe(true)
  })

  it("rejects large selections before reserve or ArrayBuffer", async () => {
    const { jobs, api, budget } = fixture()
    budget.bytes = MAX_ATTACHMENT_TOTAL_BYTES
    const input = upload("extra.txt")
    const read = vi.spyOn(input.file, "arrayBuffer")
    await expect(jobs.add([input])).rejects.toThrow(/100 MiB/)
    expect(api.reserveJobs).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })
})

describe("one paste gesture", () => {
  const event = (files: File[], items: Partial<DataTransferItem>[], types: string[], text: string) =>
    ({ files, items, types, getData: () => text }) as unknown as DataTransfer
  it("prefers the file list to a second representation and keeps accompanying text", async () => {
    const { api } = fixture()
    const image = upload("same.png").file
    const item = { kind: "file", getAsFile: () => image }
    const paste = readComposerPaste(event([image], [item], ["Files", "image/png", "text/plain"], "作者正文"), true)
    expect(paste.text).toBe("作者正文")
    expect(await paste.inputs).toEqual([{ kind: "file", file: image }])
    expect(api.clipboardImage).not.toHaveBeenCalled()
  })
  it.each([true, false])("retains arbitrary files in a mixed paste (file list=%s)", async listed => {
    const { api, jobs } = fixture()
    const files = [upload("first.txt").file, upload("legacy.doc").file, upload("last.png").file]
    const items = files.map(file => ({ kind: "file", getAsFile: () => file }))
    const paste = readComposerPaste(event(listed ? files : [], items, ["Files", "image/png"], "read all"), true)
    expect(paste.text).toBe("read all")
    expect(await paste.inputs).toEqual(files.map(file => ({ kind: "file", file })))
    expect(api.clipboardImage).not.toHaveBeenCalled()
    const read = vi.spyOn(files[1], "arrayBuffer")
    const ids = await jobs.add(await paste.inputs)
    expect(jobs.snapshot().map(row => row.state)).toEqual(["ready", "ready", "ready"])
    expect(read).toHaveBeenCalledOnce()
    expect(api.reserveJobs.mock.calls[0][1].map(item => item.attachmentId)).toEqual(ids)
    expect(jobs.hasUnresolved()).toBe(false)
    expect(jobs.snapshot().map(row => row.id)).toEqual(ids)
  })
  it("prefers an arbitrary file list over another bitmap, retaining accompanying text", async () => {
    const { api } = fixture()
    const unknown = upload("shortcut.url").file, picture = upload("shot.png").file
    const data = event([unknown], [{ kind: "file", getAsFile: () => picture }], ["Files", "image/png"], "注释")
    const paste = readComposerPaste(data, true)
    expect(await paste.inputs).toEqual([{ kind: "file", file: unknown }])
    expect(paste.text).toBe("注释")
    expect(api.clipboardImage).not.toHaveBeenCalled()
  })
  it("blocks send while a system bitmap is being claimed and releases an abandoned claim", async () => {
    const { api, jobs } = fixture()
    const gate = deferred<{ filename: string; token: string; size: number }>()
    api.clipboardImage.mockImplementationOnce(() => gate.promise)
    const paste = readComposerPaste(event([], [], ["image/png"], ""), true)
    const batch = jobs.add(await paste.inputs)
    expect(jobs.hasUnresolved()).toBe(true)
    jobs.remove(jobs.snapshot()[0].id)
    gate.resolve({ filename: "shot.png", token: "delayed-token", size: 7 })
    await batch
    expect(api.forgetClipboardImage).toHaveBeenCalledWith("delayed-token")
    expect(api.reserveJobs).not.toHaveBeenCalled()
  })
  it("keeps an empty or rejected claim reselectable alongside a normal file", async () => {
    const { api, jobs, files } = fixture()
    const normal = jobs.add([upload("normal.txt")])
    for (const empty of [true, false]) {
      const unavailable = empty ? Promise.resolve(null) : Promise.reject(new Error("native read failed"))
      const admitted: string[] = []
      await jobs.add([{ kind: "clipboard-request", metadata: unavailable }], undefined, ids => admitted.push(...ids))
      expect(admitted).toHaveLength(1)
      const id = admitted[0]
      expect(jobs.snapshot().find(row => row.id === id)).toMatchObject({ state: "failed", canRetry: false })
      expect(jobs.hasUnresolved()).toBe(true)
      jobs.remove(id)
    }
    await normal
    expect(files().map(file => file.filename)).toEqual(["normal.txt"])
    expect(jobs.hasUnresolved()).toBe(false)
    expect(api.readClipboardImage).not.toHaveBeenCalled()
  })

  it("binds duplicate bitmap gestures independently and releases metadata arriving after unmount", async () => {
    const { api, jobs, files } = fixture()
    type Bitmap = { filename: string; token: string; size: number }
    const first = deferred<Bitmap>(), second = deferred<Bitmap>(), abandoned = deferred<Bitmap>()
    const admitted: string[] = []
    const start = (metadata: Promise<Bitmap>) => jobs.add([{ kind: "clipboard-request", metadata }], undefined, ids => admitted.push(...ids))
    const a = start(first.promise), b = start(second.promise), c = start(abandoned.promise)
    expect(new Set(admitted).size).toEqual(3)
    second.resolve({ filename: "same.png", size: 1, token: "second" })
    await b
    first.resolve({ filename: "same.png", size: 1, token: "first" })
    await a
    expect(files().map(file => file.attachmentId)).toEqual(admitted.slice(0, 2))
    jobs.dispose()
    abandoned.resolve({ filename: "same.png", size: 1, token: "other-scope" })
    await c
    expect(api.forgetClipboardImage).toHaveBeenCalledWith("other-scope")
    expect(api.readClipboardImage.mock.calls.map(call => call[0])).toEqual(["second", "first"])
  })

  it("only reserves metadata for a trusted bitmap and never fetches text or HTML links", async () => {
    const { api, jobs } = fixture()
    for (const [types, text] of [[["text/plain"], "abc"], [["text/html"], ""]] as const) {
      expect(readComposerPaste(event([], [], [...types], text), true).handled).toBe(false)
    }
    expect(readComposerPaste(event([], [], ["image/png"], ""), false).handled).toBe(false)
    expect(api.clipboardImage).not.toHaveBeenCalled()
    const paste = readComposerPaste(event([], [], ["image/png"], ""), true)
    const inputs = await paste.inputs
    expect(api.readClipboardImage).not.toHaveBeenCalled()
    await jobs.add(inputs)
    expect(api.readClipboardImage).toHaveBeenCalledWith("bitmap", expect.objectContaining({ attempt: 1 }))
    expect(api.reserveJobs.mock.invocationCallOrder[0]).toBeLessThan(api.readClipboardImage.mock.invocationCallOrder[0])
  })
})
