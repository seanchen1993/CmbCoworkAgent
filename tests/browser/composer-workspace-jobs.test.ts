import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FileJobManager } from "../../src/main/file-job-manager"
import type { FileJobScope, FileJobsApi } from "../../src/shared/file-jobs"
import { DEFAULT_ATTACHMENT_TOTAL_CHARS, MAX_ATTACHMENT_TOTAL_CHARS, type FileAttachment } from "../../src/shared/file-attachment"
import { ComposerFileJobs, fileJobId, workspaceCandidateInput } from "../../src/renderer/src/lib/composer-file-jobs"
import { toMentionedWorkspaceFile, workspaceMentionDraftView } from "../../src/renderer/src/features/mentions/atFileAttachments"
import type { FileInfo } from "../../src/renderer/src/types"

const workspace = "W:/fixture"
const thread = { kind: "thread", threadId: "thread", workspacePath: workspace } as const

function setup(scope: FileJobScope, sizes: number[], restored: boolean, textLimit = DEFAULT_ATTACHMENT_TOTAL_CHARS) {
  const owner = 1
  const manager = new FileJobManager()
  const files = sizes.map((size, i) => ({ path: `/file${i}.txt`, size, is_dir: false } as FileInfo))
  let mentions = restored ? files.map(file => ({
    ...toMentionedWorkspaceFile({ id: file.path, workspaceFilePath: file.path, displayPath: file.path.slice(1),
      filename: file.path.slice(1), size: file.size }, workspace),
    contentChars: Math.min(file.size ?? 0, textLimit)
  })) : []
  let ready: FileAttachment[] = []
  const reads = vi.fn<(filename: string, cap: number) => void>()
  const recordHandoff = vi.fn()
  const rollback = vi.fn(async () => undefined)
  const api: Pick<FileJobsApi, "reserveJobs" | "activateJob" | "cancelJob" | "runJob" | "acceptJob"> = {
    reserveJobs: vi.fn(async (_scope, items, budget) => manager.reserve(owner, "draft", items.map(item => {
      if (item.source.kind !== "workspace") throw new Error("unexpected source")
      const filename = item.source.filePath.replace(/^\//, "")
      const size = files.find(file => file.path === "/" + filename)!.size ?? 0
      return {
        item, handoffScope: "draft", size, assertCurrent: vi.fn(), recordHandoff, rollback,
        textBudget: () => textLimit,
        async run(_bytes, cap) {
          reads(filename, cap)
          return { filename, filePath: "", mimeType: "text/plain", content: "x".repeat(Math.min(size, cap)),
            size, truncated: size > cap }
        }
      }
    }), budget)),
    activateJob: ticket => manager.activate(owner, ticket),
    cancelJob: ticket => manager.cancel(owner, ticket),
    runJob: (ticket, bytes, cap, budget) => manager.run(owner, ticket, bytes, cap, budget),
    acceptJob: ticket => manager.accept(owner, ticket)
  }
  vi.stubGlobal("window", { api: { file: api } })
  const jobs = new ComposerFileJobs("draft")
  jobs.configure({
    scope, key: "draft", workspacePath: workspace,
    budget: () => ({
      count: ready.length + mentions.length,
      bytes: ready.reduce((n, file) => n + file.size, 0),
      chars: ready.reduce((n, file) => n + file.content.length, 0) + mentions.reduce((n, file) => n + file.contentChars, 0),
      images: 0, jobIds: ready.flatMap(file => fileJobId(file) ?? [])
    }),
    retract: id => { ready = ready.filter(file => fileJobId(file) !== id) },
    publish: (_file, insert) => { ready = insert(ready) }
  })
  const submit = () => {
    const raw = restored ? "Read the saved references" : files.map(file => "@" + file.path.slice(1)).join(" ")
    const { paths, replacing } = workspaceMentionDraftView(raw, [], mentions, workspace, files, ready)
    return jobs.add(paths.map(path => workspaceCandidateInput(path, scope)), {
      replacedCount: replacing.length,
      claim: () => { mentions = mentions.filter(file => !replacing.includes(file)) }
    })
  }
  return { jobs, reads, submit, api, recordHandoff, rollback, ready: () => ready, mentions: () => mentions }
}

beforeEach(() => {
  const store = new Map<string, string>()
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) })
})
afterEach(() => vi.unstubAllGlobals())

describe("workspace references through the composer and host quota manager", () => {
  it.each([thread, { kind: "bot", botId: "private" }, { kind: "bot", botId: "member", groupId: "g" },
    { kind: "bot", botId: "owner", workId: "work" }] as const)("retains a committed file until its delayed ACK after navigation on %o", async scope => {
    const f = setup(scope, [20], false)
    let acknowledge!: () => void
    const response = new Promise<void>(resolve => { acknowledge = resolve })
    const committed = vi.fn()
    const hostAccept = f.api.acceptJob
    f.api.acceptJob = async ticket => {
      await hostAccept(ticket)
      committed(ticket)
      await response
    }
    const pending = f.submit()
    await vi.waitFor(() => expect(committed).toHaveBeenCalledTimes(1))
    const [row] = f.jobs.snapshot()
    expect(row.state).toBe("saving")
    expect(f.jobs.hasUnresolved()).toBe(true)
    f.jobs.cancel(row.id)
    f.jobs.remove(row.id)
    await f.jobs.reselect(row.id, { kind: "workspace", filePath: "other.txt" })
    f.jobs.dispose()
    expect(ComposerFileJobs.forDraft("draft")).toBe(f.jobs)
    expect(ComposerFileJobs.forDraft("other").snapshot()).toEqual([])
    f.jobs.mount()
    expect(f.ready().map(fileJobId)).toEqual([row.id])
    acknowledge()
    await pending
    expect(f.jobs.hasUnresolved()).toBe(false)
    expect(f.jobs.snapshot()[0].state).toBe("ready")
    expect(await f.submit()).toEqual([])
    expect(committed).toHaveBeenCalledTimes(1)
    expect(f.reads).toHaveBeenCalledTimes(1)
  })
  it("detaches an unverified committed group file locally without rolling it back or removing its neighbor", async () => {
    const f = setup({ kind: "bot", groupId: "group", botId: "departed-member" }, [19, 29], false)
    const accept = f.api.acceptJob
    let loseReply = true
    f.api.acceptJob = async ticket => {
      await accept(ticket)
      if (loseReply) { loseReply = false; throw new Error("ACK lost") }
    }
    Object.assign(f.api, { acceptedJobIds: async () => { throw new Error("member left group") } })
    await f.submit()
    expect(f.ready()).toHaveLength(2)
    const failed = f.jobs.snapshot().find(row => row.receiptToken && row.state === "failed")!
    f.jobs.remove(failed.id)
    expect(f.jobs.hasUnresolved()).toBe(false)
    expect(f.ready().map(file => file.filename)).toEqual(["file1.txt"])
    expect(f.rollback).not.toHaveBeenCalled()
    expect(f.recordHandoff).toHaveBeenCalledTimes(2)
  })
  it("releases a prepared host result after both recording and initial verification failed, before retrying the same id", async () => {
    const f = setup(thread, [28], false)
    f.recordHandoff.mockImplementationOnce(() => { throw new Error("SQLite busy") })
    const lookup = vi.fn().mockRejectedValueOnce(new Error("IPC unavailable")).mockResolvedValue([])
    Object.assign(f.api, { acceptedJobIds: lookup })
    await f.submit()
    const [row] = f.jobs.snapshot()
    expect(row).toMatchObject({ state: "failed", canRetry: true, attempt: 1 })
    expect(f.ready()).toHaveLength(1)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const cancel = f.api.cancelJob
    f.api.cancelJob = async ticket => { await gate; await cancel(ticket) }
    const verifying = f.jobs.retry(row.id)
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2))
    expect(f.jobs.snapshot()[0].state).toBe("saving")
    await f.jobs.reselect(row.id, { kind: "workspace", filePath: "/file0.txt" })
    expect(f.reads).toHaveBeenCalledTimes(1)
    release()
    await verifying
    expect(f.rollback).toHaveBeenCalledTimes(1)
    expect(f.ready()).toEqual([])
    await f.jobs.reselect(row.id, { kind: "workspace", filePath: "/file0.txt" })
    expect(f.jobs.snapshot()[0]).toMatchObject({ state: "ready", attempt: 2, id: row.id })
    expect(f.ready()).toHaveLength(1)
  })
  it.each([129, 256])("replaces %s restored selections without charging their slots twice", async n => {
    const f = setup(thread, Array(n).fill(1), true)
    await f.submit()
    expect(f.jobs.hasUnresolved()).toBe(false)
    expect(f.ready()).toHaveLength(n)
    expect(f.mentions()).toHaveLength(0)
    expect(await f.submit()).toEqual([])
  })
  it("keeps all old chips if the batch cannot fit, before starting any host work", async () => {
    const f = setup(thread, Array(257).fill(1), true)
    await expect(f.submit()).rejects.toThrow("上限")
    expect(f.api.reserveJobs).not.toHaveBeenCalled()
    expect(f.mentions()).toHaveLength(257)
  })
  it("retains a retryable original after reservation fails at the full 24k restored boundary", async () => {
    const f = setup(thread, [24_000], true)
    vi.mocked(f.api.reserveJobs).mockRejectedValueOnce(new Error("source was busy"))
    await f.submit()
    const [row] = f.jobs.snapshot()
    expect(row).toMatchObject({ state: "failed", canRetry: true, filename: "file0.txt" })
    await f.jobs.retry(row.id)
    expect(f.jobs.hasUnresolved()).toBe(false)
    expect(f.ready().map(file => [file.filename, file.content.length])).toEqual([["file0.txt", 24_000]])
    expect(await f.submit()).toEqual([])
  })
  it.each([46_713, MAX_ATTACHMENT_TOTAL_CHARS])("applies the host model budget of %i to workspace jobs", async limit => {
    const f = setup({ kind: "bot", botId: "private" }, [64_000, 64_000], false, limit)
    await f.submit()
    const first = Math.floor(limit / 2)
    expect(f.ready().map(file => file.content.length)).toEqual([first, limit - first])
    expect(f.jobs.hasUnresolved()).toBe(false)
    expect(await f.submit()).toEqual([])
  })
  it("keeps one copy of the successful excerpt while retrying a failed neighbor", async () => {
    const f = setup({ kind: "bot", botId: "private" }, [32_000, 31_000], false)
    let failedOnce = false
    f.reads.mockImplementation(name => {
      if (name === "file1.txt" && !failedOnce) {
        failedOnce = true
        throw new Error("temporarily unavailable")
      }
    })
    await f.submit()
    expect(f.ready().map(file => file.filename)).toEqual(["file0.txt"])
    const failed = f.jobs.snapshot().find(row => row.state === "failed")!
    expect(failed).toMatchObject({ filename: "file1.txt", canRetry: true })
    await f.jobs.retry(failed.id)
    expect(f.ready().map(file => [file.filename, file.content.length])).toEqual([
      ["file0.txt", 12_000], ["file1.txt", 12_000]
    ])
    expect(await f.submit()).toEqual([])
    expect(f.reads).toHaveBeenCalledTimes(3)
  })
  it.each([{ kind: "bot", botId: "private" }, { kind: "bot", botId: "linked", workId: "work" }] as const)(
    "shares text-only @files using the A2 inspected budget for $botId", async scope => {
      for (const [sizes, caps] of [[[32_000, 30_000], [12_000, 12_000]], [[9, 30_000], [12_000, 23_991]]]) {
        const f = setup(scope, sizes, false)
        await f.submit()
        expect(f.reads.mock.calls.map(([, cap]) => cap)).toEqual(caps)
        expect(f.jobs.hasUnresolved()).toBe(false)
        expect(f.ready().map(file => file.content.length)).toEqual(sizes.map((n, i) => Math.min(n, caps[i])))
        expect(await f.submit()).toEqual([])
      }
    }
  )
})
