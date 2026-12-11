import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ComposerFileJobs, fileJobId, orderedComposerFileRows, readComposerPaste, workspaceCandidateInput } from "./composer-file-jobs"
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
function fixture() {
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
    readClipboardImage: vi.fn(async () => new ArrayBuffer(1)),
    forgetClipboardImage: vi.fn()
  }
  vi.stubGlobal("window", { api: { file: api } })
  let files: FileAttachment[] = []
  const budget = { count: 0, bytes: 0, chars: 0, images: 0 }
  const jobs = new ComposerFileJobs("current")
  jobs.configure({
    scope: { kind: "thread", threadId: "thread", workspacePath: "W:/work" }, key: "current",
    budget: () => budget,
    publish: (_file, insert) => { files = insert(files) },
    retract: id => { files = files.filter(file => fileJobId(file) !== id) }
  })
  return { jobs, api, budget, files: () => files }
}
function upload(name: string) { return { kind: "file" as const, file: new File(["x"], name) } }
beforeEach(() => {
  const saved = new Map<string, string>()
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) })
})
afterEach(() => vi.unstubAllGlobals())

describe("ordered composer file jobs", () => {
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

  it("rejects large selections before reserve or ArrayBuffer", async () => {
    const { jobs, api, budget } = fixture()
    budget.bytes = MAX_ATTACHMENT_TOTAL_BYTES
    const input = upload("extra.txt")
    const read = vi.spyOn(input.file, "arrayBuffer")
    await expect(jobs.add([input])).rejects.toThrow(/32 MiB/)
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
  it("falls back from an unsupported file list to the bitmap once, retaining accompanying text", async () => {
    const { api } = fixture()
    const unknown = upload("shortcut.url").file, picture = upload("shot.png").file
    const data = event([unknown], [{ kind: "file", getAsFile: () => picture }], ["Files", "image/png"], "注释")
    const paste = readComposerPaste(data, true)
    expect(await paste.inputs).toEqual([{ kind: "file", file: picture }])
    expect(paste.text).toBe("注释")
    expect(api.clipboardImage).not.toHaveBeenCalled()
    expect(await readComposerPaste(data, true, true).inputs).toEqual([{ kind: "file", file: unknown }])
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
