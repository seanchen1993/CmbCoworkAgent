import { execFileSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { deserialize } from "node:v8"
import type { Worker } from "node:worker_threads"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { devInclusionEndpoint, InclusionClient } from "./client"
import { cachePath, cleanDevAgentCache, markDevAgentEdit } from "./devagent-cache"
import {
  createInclusionLog,
  diagnosticError,
  diagnosticFile,
  type InclusionLog
} from "./diagnostics"
import { describeEdit } from "./edit"
import { InclusionOutbox } from "./outbox"
import { InclusionProcessor } from "./processor"
import type { CaptureRequest, InclusionEvent, WorkerReply, WorkerRequest } from "./protocol"

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "inclusion-test-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
const range = (a: number, b: number, c: number, d: number) => ({
  start: { line: a, character: b },
  end: { line: c, character: d }
})

describe("edit coordinates and plugin cache", () => {
  it("keeps the full line and only its inserted text at each replaceAll position (UTF-16, CRLF)", () => {
    const { fragments, marker } = describeEdit({
      filePath: "a.py",
      before: "header\r\n🌲abcgh\r\n🌲abcgh",
      after: "header\r\n🌲abcNEWgh\r\n🌲abcNEWgh",
      replacement: "NEW"
    })
    expect(fragments).toEqual([
      { snippet: "🌲abcNEWgh\r\n", changed_text: "NEW", code_range: range(2, 5, 2, 8) },
      { snippet: "🌲abcNEWgh", changed_text: "NEW", code_range: range(3, 5, 3, 8) }
    ])
    expect(marker).toEqual({ change: ["NEW\n"], delete: [] })
  })

  it("keeps an inserted block intact and skips the DevAgent cache for creation or an empty preimage", () => {
    const after = "\r\n写入\r\nend"
    expect(describeEdit({ filePath: "a.ts", before: "", after: Buffer.from(after) })).toEqual({
      fragments: [{ snippet: after, changed_text: after, code_range: range(1, 0, 3, 3) }]
    })
    const large = "abc\r\n".repeat(30_000)
    const { fragments } = describeEdit({ filePath: "a.ts", before: "", after: large })
    expect(fragments.length).toBeGreaterThan(1)
    expect(fragments.map((f) => f.changed_text).join("")).toBe(large)
    expect(fragments.at(-1)?.code_range.end).toEqual({ line: 30_001, character: 0 })
  })

  it("writes pure deletions in the old coordinates without claiming any generated line", () => {
    expect(
      describeEdit({ filePath: "a.ts", before: "a\nb\nc\nd\n", after: "a\nd\n", replacement: "" })
    ).toEqual({ fragments: [], marker: { change: [], delete: [range(2, 0, 4, 0)] } })
    expect(describeEdit({ filePath: "a.ts", before: "same", after: "same" })).toEqual({
      fragments: []
    })
    expect(
      describeEdit({ filePath: "a.ts", before: "abc", after: "ac", replacement: "" }).fragments
    ).toEqual([])
  })

  it("prepends markers, preserves other writers and removes only its own failed edit", async () => {
    const target = join(dir, "目录", "a.ts")
    const folder = join(dir, "edit-tmp")
    const file = cachePath(folder, target)
    await mkdir(folder)
    await writeFile(file, JSON.stringify({ change: ["old\n"], delete: [], extra: "keep" }))
    const undo = await markDevAgentEdit(folder, target, { change: ["ours\n"], delete: [] })
    const state = JSON.parse(await readFile(file, "utf8"))
    expect(state.change).toEqual(["ours\n", "old\n"])
    await writeFile(file, JSON.stringify({ ...state, change: ["peer\n", ...state.change] }))
    await undo()
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      change: ["peer\n", "old\n"],
      delete: [],
      extra: "keep"
    })
    await writeFile(file, "{invalid")
    await expect(
      markDevAgentEdit(folder, target, { change: ["new"], delete: [] })
    ).rejects.toThrow()
    expect(await readFile(file, "utf8")).toBe("{invalid")
  })

  it("prunes expired and older over-quota cache files while preserving active, recent and unrelated files", async () => {
    const age = async (name: string, ms: number) => {
      const file = join(dir, name)
      await writeFile(file, "{}")
      const timestamp = new Date(Date.now() - ms)
      await utimes(file, timestamp, timestamp)
      return file
    }
    const expired = await age("1".repeat(32) + ".json", 900_000)
    const active = await age("2".repeat(32) + ".json", 900_000)
    const older = await age("3".repeat(32) + ".json", 300_000)
    const newer = await age("4".repeat(32) + ".json", 200_000)
    const recent = await age("5".repeat(32) + ".json", 100)
    const other = await age("settings.json", 900_000)
    expect(
      await cleanDevAgentCache(dir, (file) => file === active, {
        maxFiles: 3,
        maxBytes: 1000,
        graceMs: 60_000,
        ttlMs: 600_000
      })
    ).toBe(2)
    for (const file of [expired, older])
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
    for (const file of [active, newer, recent, other])
      expect(await readFile(file, "utf8")).toBe("{}")
  })
})

const endpoint = "http://127.0.0.1/integration"
const actor = { user_id: "123", user_name: "Dev", session_id: "thread", model: "test-model" }
const makeEvent = (id: number): InclusionEvent => ({
  ...actor,
  time: String(Date.now()),
  report_id: String(id),
  snippet: "sample",
  changed_text: "sample",
  code_range: range(1, 0, 1, 6),
  type: "ai",
  source: "devclaw",
  ide_type: "desktop",
  ext_version: "1",
  repo_name: "repo",
  branch: "branch",
  git_email: "",
  git_user_name: "",
  git_remote: "",
  file_name: "repo/a.ts",
  language: "typescript"
})
const ack = () => Response.json({ returnCode: "SUC0000", body: null })

it("reports why Git skipped a file, and enqueues a valid edit even when the DevAgent marker failed", async () => {
  const repo = join(dir, "repo")
  const cache = join(dir, "edit-tmp")
  await mkdir(repo)
  await mkdir(cache)
  execFileSync("git", ["init", "-q", repo])
  const filePath = join(repo, "inside.ts")
  await writeFile(cachePath(cache, filePath), "{malformed private cache content")
  const reply = vi.fn<(message: WorkerReply) => void>()
  const worker = new InclusionProcessor(
    { endpoint, dataDir: dir, devAgentCacheDir: cache, version: "1" },
    reply,
    async () => ack()
  )
  const edit = {
    ...actor,
    filePath,
    before: "old",
    after: "private generated contents",
    time: String(Date.now())
  }
  try {
    worker.receive({
      kind: "capture",
      id: 1,
      tool: "write_file",
      edit: { ...edit, filePath: join(dir, "outside.ts"), before: "" }
    })
    worker.receive({ kind: "capture", id: 2, tool: "edit_file", edit })
    worker.receive({ kind: "settle", id: 2, success: true })
    worker.receive({
      kind: "capture",
      id: 3,
      tool: "execute",
      edit: { ...edit, filePath: join(repo, "deletion.ts"), after: "" }
    })
    await vi.waitFor(() =>
      expect(reply.mock.calls.filter(([m]) => m.kind === "done")).toHaveLength(3)
    )
    for (const [event, fields] of [
      [
        "capture_skipped",
        { file: "outside.ts", reason: "repository", code: "not_a_git_repository" }
      ],
      ["cache_failed", { file: "inside.ts", reason: "write", code: "invalid_json" }],
      ["capture_queued", { file: "inside.ts", cache: "failed", count: 1 }],
      ["capture_skipped", { file: "deletion.ts", reason: "no_added_text", cache: "written" }]
    ] as const) {
      expect(reply).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "diagnostic",
          event,
          fields: expect.objectContaining(fields)
        })
      )
    }
    for (const value of ["malformed private cache content", edit.after, dir])
      expect(JSON.stringify(reply.mock.calls)).not.toContain(value)
  } finally {
    worker.receive({ kind: "stop" })
    await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ kind: "stopped" }))
  }
})

describe("durable peer delivery", () => {
  it("backs up an unreadable peer queue and resumes sending new edits", async () => {
    const post = vi.fn<typeof fetch>(async () => ack())
    const queue = new InclusionOutbox(endpoint, dir, post)
    await queue.close()
    const folder = join(dir, "inclusion-rate")
    const file = join(folder, (await readdir(folder)).find((name) => name.endsWith(".sqlite"))!)
    const broken = Buffer.alloc(512, 0x7f)
    await writeFile(file, broken)
    const log = vi.fn<InclusionLog>()
    const repaired = new InclusionOutbox(endpoint, dir, post, log)
    try {
      expect(await readFile(file + ".corrupt")).toEqual(broken)
      expect(log).toHaveBeenCalledWith("warn", "queue_recovered", { code: "SQLITE_NOTADB" })
      repaired.enqueue([makeEvent(1)])
      await repaired.flush()
      expect(post).toHaveBeenCalledOnce()
    } finally {
      await repaired.close()
    }
  })

  it("lets valid events through after repeated business rejections while keeping the rejected event", async () => {
    const acknowledged: string[] = []
    const attempted: string[][] = []
    const post = vi.fn<typeof fetch>(async (_url, options) => {
      const ids = (JSON.parse(String(options!.body)).inclusion_events as InclusionEvent[]).map(
        (e) => e.report_id
      )
      attempted.push(ids)
      if (ids.includes("1")) return Response.json({ returnCode: "rejected" })
      acknowledged.push(...ids)
      return ack()
    })
    const log = vi.fn<InclusionLog>()
    const outbox = new InclusionOutbox(endpoint, dir, post, log)
    try {
      outbox.enqueue([makeEvent(1), makeEvent(2), makeEvent(3)])
      for (let i = 0; i < 8; i++) await outbox.flush()
      expect(acknowledged).toEqual(["2", "3"])
      expect(attempted).toContainEqual(["1"])
      expect(log).toHaveBeenCalledWith(
        "warn",
        "record_deferred",
        expect.objectContaining({
          reason: "business",
          httpStatus: 200,
          returnCode: "rejected",
          queueIds: [1],
          retryInMs: 300_000
        })
      )
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000)
      try {
        await outbox.flush()
        expect(attempted.at(-1)).toEqual(["1"])
      } finally {
        clock.mockRestore()
      }
    } finally {
      await outbox.close()
    }
  })

  it("retries HTTP and business failures across restart with identical records, IDs, and no concurrent sends", async () => {
    const events = [makeEvent(1), makeEvent(2)]
    const post = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ returnCode: "RETRY" }))
      .mockResolvedValueOnce(ack())
    const log = vi.fn<InclusionLog>()
    let queue = new InclusionOutbox(endpoint, dir, post, log)
    expect(queue.enqueue(events)).toEqual({
      firstQueueId: 1,
      lastQueueId: 2,
      count: 2,
      firstReportId: "1"
    })
    await Promise.all([queue.flush(), queue.flush()])
    await queue.close()
    queue = new InclusionOutbox(endpoint, dir, post, log)
    try {
      await queue.flush()
      await queue.flush()
      await queue.flush()
      expect(post).toHaveBeenCalledTimes(3)
      expect(
        log.mock.calls.map(([, event, fields]) => [
          event,
          fields?.reason,
          fields?.httpStatus,
          fields?.returnCode,
          fields?.queueIds
        ])
      ).toEqual([
        ["batch_retry", "network", undefined, undefined, [1, 2]],
        ["batch_retry", "business", 200, "RETRY", [1, 2]],
        ["batch_ack", undefined, 200, "SUC0000", [1, 2]]
      ])
      for (const [url, request] of post.mock.calls) {
        expect(url).toBe(endpoint)
        expect(JSON.parse(String(request!.body))).toEqual({ inclusion_events: events })
        expect(request!.redirect).toBe("error")
      }
    } finally {
      await queue.close()
    }
  })

  it("limits batches by count and bytes, isolates rejected records and never sends them to another destination", async () => {
    const batches: string[][] = []
    const post = vi.fn<typeof fetch>(async (_url, options) => {
      const batch = JSON.parse(String(options!.body)).inclusion_events as InclusionEvent[]
      expect(Buffer.byteLength(String(options!.body))).toBeLessThanOrEqual(256 * 1024)
      batches.push(batch.map((event) => event.report_id))
      return batch.some((event) => event.report_id === "2")
        ? new Response("", { status: 422 })
        : ack()
    })
    const log = vi.fn<InclusionLog>()
    const q = new InclusionOutbox(endpoint, dir, post, log)
    const other = new InclusionOutbox(endpoint + "/different", dir, post)
    try {
      q.enqueue(Array.from({ length: 36 }, (_, i) => makeEvent(i)))
      await other.flush()
      expect(post).not.toHaveBeenCalled()
      for (let i = 0; i < 18; i++) await q.flush()
      expect(batches[0]).toHaveLength(32)
      expect(batches).toContainEqual(["2"])
      expect(batches.flat()).toContain("35")
      expect(log).toHaveBeenCalledWith(
        "warn",
        "batch_split",
        expect.objectContaining({ httpStatus: 422, nextLimit: 16 })
      )
      expect(log).toHaveBeenCalledWith(
        "warn",
        "record_rejected",
        expect.objectContaining({ httpStatus: 422, queueIds: [3] })
      )
      expect(
        log.mock.calls
          .filter(([, event]) => event === "batch_ack")
          .flatMap(([, , fields]) => fields?.queueIds)
      ).not.toContain(3)
      const size = batches.length
      q.enqueue([
        { ...makeEvent(40), snippet: "x".repeat(220_000) },
        { ...makeEvent(41), snippet: "x".repeat(90_000) }
      ])
      await q.flush()
      await q.flush()
      expect(batches.slice(size)).toEqual([["40"], ["41"]])
    } finally {
      await other.close()
      await q.close()
    }
  })

  it("does not send an oversized legacy row and continues delivering the entries behind it", async () => {
    const post = vi.fn<typeof fetch>(async () => ack())
    const log = vi.fn<InclusionLog>()
    const q = new InclusionOutbox(endpoint, dir, post, log)
    await q.close()
    const folder = join(dir, "inclusion-rate")
    const file = (await readdir(folder)).find((name) => name.endsWith(".sqlite"))!
    const oversized = { ...makeEvent(0), snippet: "😀".repeat(150_000) }
    const db = new DatabaseSync(join(folder, file))
    db.prepare("INSERT INTO pending(created,payload) VALUES (?,?)").run(
      Date.now(),
      JSON.stringify(oversized)
    )
    db.close()
    const reopened = new InclusionOutbox(endpoint, dir, post, log)
    try {
      reopened.enqueue([makeEvent(1)])
      await reopened.flush()
      expect(post).not.toHaveBeenCalled()
      expect(log).toHaveBeenCalledWith("warn", "record_rejected", {
        reason: "payload_too_large",
        queueIds: [1]
      })
      await reopened.flush()
      expect(post).toHaveBeenCalledOnce()
      expect(JSON.parse(String(post.mock.calls[0][1]?.body)).inclusion_events[0].report_id).toBe(
        "1"
      )
    } finally {
      await reopened.close()
    }
  })

  it("distinguishes rate limiting, timeouts and malformed acknowledgments without logging request or response text", async () => {
    const privateBody = "secret response https://user:password@internal.invalid/private"
    const log = vi.fn<InclusionLog>()
    const post = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "60" } }))
      .mockImplementationOnce(async (_url, init) => {
        throw init!.signal!.reason
      })
      .mockResolvedValueOnce(new Response(privateBody))
      .mockResolvedValueOnce(Response.json({ returnCode: privateBody, returnMsg: privateBody }))
      .mockResolvedValueOnce(ack())
    const queue = new InclusionOutbox(endpoint, dir, post, log)
    queue.enqueue([{ ...makeEvent(0), snippet: "private original source" }])
    try {
      await queue.flush()
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(AbortSignal.abort(new DOMException(privateBody, "TimeoutError")))
      try {
        await queue.flush()
      } finally {
        timeout.mockRestore()
      }
      await queue.flush()
      await queue.flush()
      expect(log.mock.calls.map(([, event, fields]) => [event, fields?.reason])).toEqual([
        ["batch_retry", "http"],
        ["batch_retry", "timeout"],
        ["batch_retry", "invalid_json"],
        ["batch_retry", "business"]
      ])
      expect(log.mock.calls[0][2]?.retryInMs).toBeGreaterThan(59_000)
      expect(log.mock.calls[3][2]?.returnCode).toBe("invalid")
      await queue.flush()
      expect(log).toHaveBeenCalledWith("info", "batch_ack", expect.objectContaining({ count: 1 }))
      const output = JSON.stringify(log.mock.calls)
      for (const value of [privateBody, "private original source", endpoint])
        expect(output).not.toContain(value)
    } finally {
      await queue.close()
    }
  })
})

it("enables the DEV receiver from configuration and explains disabled or invalid settings", () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {})
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    expect(devInclusionEndpoint("true", endpoint)).toBe(endpoint)
    for (const disabled of [undefined, "", "false"])
      expect(devInclusionEndpoint(disabled, endpoint)).toBeUndefined()
    expect(devInclusionEndpoint("true", "")).toBeUndefined()
    expect(devInclusionEndpoint("true", "https://user:password@private.invalid")).toBeUndefined()
    expect(info.mock.calls).toEqual(
      Array(3).fill(["[InclusionRate]", "disabled", { reason: "config_disabled" }])
    )
    expect(warn.mock.calls).toEqual([
      ["[InclusionRate]", "disabled", { reason: "endpoint_missing" }],
      ["[InclusionRate]", "disabled", { reason: "endpoint_invalid" }]
    ])
  } finally {
    info.mockRestore()
    warn.mockRestore()
  }
})

it("holds a burst behind the worker byte limit, preserves disk overflow and does not wait on edits behind it", async () => {
  const worker = Object.assign(new EventEmitter(), {
    postMessage: vi.fn<(message: WorkerRequest) => void>(),
    terminate: vi.fn(async () => 0),
    unref: vi.fn()
  })
  const client = new InclusionClient(
    { endpoint, dataDir: dir, devAgentCacheDir: dir, version: "1" },
    () => actor,
    async () => worker as unknown as Worker
  )
  const images = { filePath: "a.ts", before: "old", after: "x".repeat(1_000_000) }
  expect(
    client.capture("thread", { ...images, after: "x".repeat(2_100_000) }, "write_file")
  ).toBeUndefined()
  const receipt = client.capture("thread", images, "edit_file")!
  await receipt.ready
  receipt.finish(true)
  const captures = () =>
    worker.postMessage.mock.calls.map(([m]) => m).filter((message) => message.kind === "capture")
  try {
    for (let i = 0; i < 20; i++)
      expect(client.capture("thread", images, "write_file")).toBeDefined()
    const editBehindBurst = client.capture("thread", images, "edit_file")!
    // The queued edit must proceed without waiting for a worker slot.
    const continued = vi.fn()
    void editBehindBurst.ready.then(continued)
    await Promise.resolve()
    expect(continued).toHaveBeenCalledOnce()
    editBehindBurst.finish(true)
    await vi.waitFor(() => expect(captures()).toHaveLength(8))
    const received: CaptureRequest[] = []
    while (received.length < 22) {
      await vi.waitFor(() => expect(captures().length).toBeGreaterThan(received.length))
      for (const message of captures().slice(received.length)) {
        if ("spoolPath" in message)
          expect(deserialize(await readFile(message.spoolPath)).after).toBe(images.after)
        received.push(message)
        worker.emit("message", { kind: "done", id: message.id })
      }
    }
    expect(received.map((message) => message.id)).toEqual(
      Array.from({ length: 22 }, (_, i) => i + 1)
    )
    expect(received.some((message) => "spoolPath" in message)).toBe(true)
    expect(worker.postMessage).toHaveBeenCalledWith({ kind: "settle", id: 22, success: true })
  } finally {
    const closing = client.close()
    worker.emit("message", { kind: "stopped" })
    await closing
  }
})

it("distinguishes a missing model from an edit whose worker stopped before confirming it", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const worker = Object.assign(new EventEmitter(), {
    postMessage: vi.fn(),
    unref: vi.fn(),
    terminate: vi.fn(async () => 0)
  })
  const client = new InclusionClient(
    { endpoint, dataDir: dir, devAgentCacheDir: dir, version: "1" },
    (thread) => (thread === "no-model" ? { ...actor, model: "" } : actor),
    async () => worker as unknown as Worker
  )
  try {
    const images = { filePath: join(dir, "a.ts"), before: "old", after: "private edit" }
    expect(client.capture("no-model", images, "write_file")).toBeUndefined()
    const receipt = client.capture("thread", images, "edit_file")!
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalled())
    worker.emit("error", Object.assign(new Error("private failure detail"), { code: "EIO" }))
    await receipt.ready
    expect(warn).toHaveBeenCalledWith(
      "[InclusionRate]",
      "capture_skipped",
      expect.objectContaining({ reason: "missing_model", file: "a.ts" })
    )
    expect(warn).toHaveBeenCalledWith("[InclusionRate]", "capture_unconfirmed", {
      reason: "worker_interrupted",
      editId: 1,
      tool: "edit_file",
      file: "a.ts"
    })
    expect(warn).toHaveBeenCalledWith("[InclusionRate]", "worker_unavailable", {
      reason: "worker_error",
      code: "EIO",
      count: 1,
      retryInMs: 30_000
    })
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private")
  } finally {
    await client.close()
    warn.mockRestore()
  }
})

it("limits repeated skips by reason and safely classifies errors without exposing paths or exception messages", () => {
  const sink = vi.fn().mockImplementation(() => {
    throw new Error("log unavailable")
  })
  const log = createInclusionLog(sink)
  for (let i = 0; i < 10; i++) log("warn", "capture_skipped", { reason: "repository" })
  log("warn", "capture_skipped", { reason: "missing_identity" })
  expect(sink).toHaveBeenCalledTimes(6)
  expect(sink).toHaveBeenLastCalledWith(
    expect.objectContaining({ fields: { reason: "missing_identity" } })
  )
  expect(diagnosticFile("C:\\private\\repo\\a.ts")).toBe("a.ts")
  expect(
    diagnosticError({
      code: 128,
      stderr: "fatal: not a git repository (or any of the parent directories): .git"
    })
  ).toBe("not_a_git_repository")
  expect(diagnosticError({ code: 128, stderr: "fatal: confidential detail" })).toBe("exit_128")
  expect(diagnosticError({ cause: { code: "ECONNREFUSED" } })).toBe("ECONNREFUSED")
  expect(diagnosticError({ errcode: 13 })).toBe("SQLITE_FULL")
  expect(diagnosticError(new Error("private original source"))).toBeUndefined()
})
