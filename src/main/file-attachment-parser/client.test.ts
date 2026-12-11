import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { build } from "esbuild"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { MAX_ATTACHMENT_FILE_BYTES } from "../../shared/file-attachment"
import { closeFileAttachmentParserWorker, FileAttachmentParserClient, getFileAttachmentParserClient } from "./client"
import { FILE_ATTACHMENT_PARSE_CANCELLED } from "./protocol"
import { FILE_ATTACHMENT_PARSE_TIMEOUT } from "./protocol"

let workerBuildDirectory = ""
let workerBundlePath = ""
const clients: FileAttachmentParserClient[] = []
const tempDirectories: string[] = []

beforeAll(async () => {
  workerBuildDirectory = mkdtempSync(join(tmpdir(), "cmb-attachment-parser-build-"))
  workerBundlePath = join(workerBuildDirectory, "file-attachment-parser-worker.cjs")
  await build({
    entryPoints: [fileURLToPath(new URL("./worker.ts", import.meta.url))],
    outfile: workerBundlePath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22"
  })
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

afterAll(() => {
  rmSync(workerBuildDirectory, { recursive: true, force: true })
})

function createClient(): FileAttachmentParserClient {
  const client = new FileAttachmentParserClient(
    async () => new Worker(workerBundlePath, { name: "file-attachment-parser-test" })
  )
  clients.push(client)
  return client
}

function textBytes(value: string): ArrayBuffer {
  return Uint8Array.from(Buffer.from(value, "utf8")).buffer
}

describe("file attachment parser worker", () => {
  it("isolates history preview parsing from upload worker cancellations and shutdown", async () => {
    const upload = getFileAttachmentParserClient()
    const preview = getFileAttachmentParserClient("preview")
    expect(preview).not.toBe(upload)
    expect(getFileAttachmentParserClient("preview")).toBe(preview)
    await closeFileAttachmentParserWorker()
    const source = { kind: "bytes" as const, fileName: "a.txt", bytes: textBytes("test") }
    for (const client of [upload, preview])
      await expect(client.parse(source, 100, "same")).rejects.toThrow("closing")
  })

  it("parses picker bytes outside the Electron main thread without reopening a path", async () => {
    const attachment = await createClient().parse(
      {
        kind: "bytes",
        fileName: "selected.txt",
        bytes: textBytes("selected through native picker")
      },
      1_000,
      "sender:1"
    )
    expect(attachment).toMatchObject({
      filename: "selected.txt",
      content: "selected through native picker",
      truncated: false
    })
  })

  it("extracts HTML table cells through the bundled worker", async () => {
    const result = await createClient().parse({
      kind: "bytes", fileName: "report.html",
      bytes: textBytes("<table><tr><td>研发</td><td>42</td></tr></table>")
    }, 1000, "sender:html")
    expect(result.content).toBe("研发\t42")
  })

  it("parses a near-limit dropped CSV while the main-thread ticker advances", async () => {
    const content = "row,value\n".repeat(450_000)
    const payload = textBytes(content)
    expect(payload.byteLength).toBeLessThanOrEqual(MAX_ATTACHMENT_FILE_BYTES)
    let ticks = 0
    const ticker = setInterval(() => {
      ticks += 1
    }, 1)
    try {
      const attachment = await createClient().parse(
        { kind: "bytes", fileName: "dropped.csv", bytes: payload },
        24_000,
        "sender:1"
      )
      expect(attachment.truncated).toBe(true)
      expect(attachment.content.length).toBeLessThan(32_000)
    } finally {
      clearInterval(ticker)
    }
    expect(ticks).toBeGreaterThan(0)
  }, 30_000)

  it("supersedes an older request in the same sender lane", async () => {
    const client = createClient()
    const first = client.parse(
      { kind: "bytes", fileName: "first.txt", bytes: textBytes("first") },
      1_000,
      "sender:1"
    )
    const second = client.parse(
      { kind: "bytes", fileName: "second.txt", bytes: textBytes("second") },
      1_000,
      "sender:1"
    )
    await expect(first).rejects.toMatchObject({ name: FILE_ATTACHMENT_PARSE_CANCELLED })
    await expect(second).resolves.toMatchObject({ content: "second" })
  })

  it("times out only the running parser and runs its queued neighbour on a fresh worker", async () => {
    let workerCount = 0
    const client = new FileAttachmentParserClient(async () => {
      workerCount += 1
      if (workerCount === 1) {
        return new Worker("while (true) {}", {
          eval: true,
          name: "file-attachment-parser-timeout-test",
          resourceLimits: { maxOldGenerationSizeMb: 128 }
        })
      }
      return new Worker(
        `
          const { parentPort } = require("node:worker_threads")
          parentPort.on("message", (request) => {
            if (request.type !== "parse") return
            parentPort.postMessage({
              type: "parse-result",
              requestId: request.requestId,
              ok: true,
              attachment: {
                filename: "recovered.txt",
                filePath: "recovered.txt",
                content: "recovered",
                mimeType: "text/plain",
                size: 9,
                truncated: false
              }
            })
          })
        `,
        { eval: true, name: "file-attachment-parser-recovery-test" }
      )
    }, 250)
    clients.push(client)

    const blocked = client.parse(
        { kind: "bytes", fileName: "blocked.txt", bytes: textBytes("blocked") },
        1_000,
        "sender:1"
      )
    const recovered = client.parse(
        { kind: "bytes", fileName: "recovered.txt", bytes: textBytes("recovered") },
        1_000,
        "sender:2"
      )
    await expect(blocked).rejects.toMatchObject({ name: FILE_ATTACHMENT_PARSE_TIMEOUT })
    await expect(recovered).resolves.toMatchObject({ content: "recovered" })
    expect(workerCount).toBe(2)
  })

  it("cancels queued and stuck running jobs independently and drains the remaining queue", async () => {
    const workers: Worker[] = []
    const client = new FileAttachmentParserClient(async () => {
      const worker = workers.length ? new Worker(workerBundlePath) : new Worker("while (true) {}", { eval: true })
      workers.push(worker)
      return worker
    })
    clients.push(client)
    const running = new AbortController()
    const waiting = new AbortController()
    const source = (name: string) => ({ kind: "bytes" as const, fileName: name, bytes: textBytes(name) })
    const first = source("first.txt")
    const second = source("second.txt")
    const a = client.parse(first, 20, "first", false, running.signal)
    const b = client.parse(second, 20, "second", false, waiting.signal)
    const c = client.parse(source("third.txt"), 20, "third")
    await vi.waitFor(() => expect(first.bytes.byteLength).toBe(0))
    waiting.abort()
    await expect(b).rejects.toMatchObject({ name: FILE_ATTACHMENT_PARSE_CANCELLED })
    expect(second.bytes.byteLength).toBeGreaterThan(0)
    running.abort()
    await expect(a).rejects.toMatchObject({ name: FILE_ATTACHMENT_PARSE_CANCELLED })
    await expect(c).resolves.toMatchObject({ content: "third.txt" })
    expect(workers).toHaveLength(2)
    expect(workers[0].threadId).toBe(-1)
  })

  it("finishes a small text file while the document worker remains inside a long parse", async () => {
    let launched = 0
    const client = new FileAttachmentParserClient(async () => launched++ === 0 ?
      new Worker("while (true) {}", { eval: true }) : new Worker(workerBundlePath), 15_000, true)
    clients.push(client)
    const document = { kind: "bytes" as const, fileName: "slow.docx", bytes: textBytes("document") }
    const abort = new AbortController()
    const slow = client.parse(document, 200, "document", false, abort.signal)
    await vi.waitFor(() => expect(document.bytes.byteLength).toBe(0))
    await expect(client.parse({ kind: "bytes", fileName: "fast.txt", bytes: textBytes("ready") }, 200, "note"))
      .resolves.toMatchObject({ content: "ready" })
    abort.abort()
    await expect(slow).rejects.toMatchObject({ name: FILE_ATTACHMENT_PARSE_CANCELLED })
    expect(launched).toBe(2)
  })

  it("reserves original bytes before transfer and returns a cancelled reservation", async () => {
    const client = new FileAttachmentParserClient(async () => new Worker("while(true) {}", { eval: true }))
    clients.push(client)
    const upload = (id: string) => client.parse({ kind: "bytes", fileName: "large.txt",
      bytes: new ArrayBuffer(MAX_ATTACHMENT_FILE_BYTES) }, 20, id)
    const jobs = Array.from({ length: 6 }, (_, i) => upload(String(i)))
    const settled = Promise.allSettled(jobs)
    const excess = { kind: "bytes" as const, fileName: "too-large.txt", bytes: new ArrayBuffer(MAX_ATTACHMENT_FILE_BYTES) }
    await expect(client.parse(excess, 20, "excess")).rejects.toThrow("队列已满")
    expect(excess.bytes.byteLength).toBe(MAX_ATTACHMENT_FILE_BYTES)
    client.cancelLatest("5")
    const replacement = client.parse(excess, 20, "replacement")
    client.cancelLatest("replacement")
    await expect(replacement).rejects.toMatchObject({ name: FILE_ATTACHMENT_PARSE_CANCELLED })
    await client.close()
    expect((await settled).every(result => result.status === "rejected")).toBe(true)
  })
})
