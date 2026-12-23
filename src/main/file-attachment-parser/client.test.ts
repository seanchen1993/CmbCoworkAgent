import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import AdmZip from "adm-zip"
import { visualDocx, visualPdf, visualPptx } from "../../../tests/support/document-attachment-fixtures.mjs"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { build } from "esbuild"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { MAX_ATTACHMENT_DOCUMENT_BYTES, MAX_ATTACHMENT_IMAGE_BYTES, MAX_ATTACHMENT_TOTAL_CHARS } from "../../shared/file-attachment"
import { closeFileAttachmentParserWorker, FileAttachmentParserClient, getFileAttachmentParserClient } from "./client"
import { FILE_ATTACHMENT_PARSE_CANCELLED, MAX_DRAFT_PREVIEW_CHARS, type CaptureDraftPreview } from "./protocol"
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
    // The worker is bundled in TEMP. Resolve the native decoder and PDFium WASM from the project.
    define: { "import.meta.url": JSON.stringify(import.meta.url) },
    plugins: [{
      name: "test-native-decoder",
      setup(builder) {
        builder.onResolve({ filter: /^sharp$/ }, () => ({
          path: createRequire(import.meta.url).resolve("sharp"), external: true
        }))
      }
    }],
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
    async () => new Worker(workerBundlePath, {
      name: "file-attachment-parser-test",
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
    })
  )
  clients.push(client)
  return client
}

function textBytes(value: string): ArrayBuffer {
  return Uint8Array.from(Buffer.from(value, "utf8")).buffer
}

describe("file attachment parser worker", () => {
  const excerptOptions = { kind: "bytes", chatFile: true, fairText: true, localExcerpt: true } as const
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")

  it("finds each same-name Word tail beyond both old limits without leaking it into the result", async () => {
    const client = createClient()
    const read = vi.fn<CaptureDraftPreview>()
    for (const [i, marker] of ["甲版末尾", "乙版末尾"].entries()) {
      const source = new AdmZip(visualDocx(Array(18).fill(pixel)))
      const path = "word/document.xml"
      const xml = source.readAsText(path).replace("</w:body>",
        "<w:p><w:r><w:t>" + "字".repeat(MAX_DRAFT_PREVIEW_CHARS + 5) + "</w:t></w:r></w:p>" +
        "<w:p><w:r><w:t>" + marker + "</w:t><w:br/><w:t>【图 12】🙂</w:t></w:r></w:p></w:body>")
      source.updateFile(path, Buffer.from(xml))
      const buffer = source.toBuffer()
      const file = await client.parse({ ...excerptOptions, fileName: "同名.docx",
        bytes: Uint8Array.from(buffer).buffer }, 96_000, "word-" + i, true, undefined, read)
      expect(file.documentImages).toHaveLength(18)
      expect(file.truncated).toBe(true)
      expect(file.content).not.toContain(marker)
      expect(file).not.toHaveProperty("excerpt")
      const snapshot = read.mock.calls[i][0]
      expect(snapshot.content).not.toContain(marker)
      expect(snapshot.excerpt).toEqual({
        parserVersion: 1, sha256: createHash("sha256").update(buffer).digest("hex"),
        search: {
          text: expect.stringContaining(marker + "\n【图 12】🙂"),
          marks: expect.arrayContaining([[expect.any(Number), "第 20 段"]]),
          partial: false
        },
        head: { location: "第 1 段", text: "Row 1" },
        tail: { location: "第 20 段", text: marker + "\n【图 12】🙂" }
      })
    }
  }, 20_000)

  it("keeps complete text and physical CSV lines, excluding generated anchors and scripted HTML", async () => {
    const client = createClient()
    const read = vi.fn<CaptureDraftPreview>()
    const samples = [
      ["code", "first\r\n" + "a".repeat(32760) + "\r\nend🙂\r\n   ", "end🙂", "第 3 行"],
      ["x.csv", "column,value\r\n1,\"a\"\"b\r\nc\"\r\n", "1,\"a\"\"b\r\nc\"", "第 2–3 行"],
      ["x.html", "<p>ok</p><p>【图 1】<img src='data:image/png;base64,AAAA'>end</p>" +
        "<script>secret</script>", "【图 1】end", "第 3 行"]
    ]
    for (const [i, [fileName, text, tail, location]] of samples.entries()) {
      await client.parse({ ...excerptOptions, fileName, bytes: textBytes(text) }, 2, fileName,
        true, undefined, read)
      expect(read.mock.calls[i][0].excerpt?.tail).toEqual({ text: tail, location })
    }
  })

  it("does not mistake an earlier line or page for the end when a limit is exceeded", async () => {
    const client = createClient()
    const read = vi.fn<CaptureDraftPreview>()
    for (const [i, [fileName, bytes, reason]] of ([
      ["long.txt", textBytes("first\n" + "😀".repeat(3073)), "过长"],
      ["broken.csv", textBytes("first\n1,\"never closed\nlast"), "引号"],
      ["encoding.txt", Uint8Array.of(97, 10, 98, 255).buffer, "编码"],
      ["long.pptx", Uint8Array.from(visualPptx(pixel, 501)).buffer, "500 页"]
    ] as const).entries()) {
      await client.parse({ ...excerptOptions, fileName, bytes }, 20, fileName, false, undefined, read)
      expect(read.mock.calls[i][0].excerpt?.tail).toBeUndefined()
      expect(read.mock.calls[i][0].excerpt?.unavailable).toContain(reason)
    }
  }, 15_000)

  it("records the source page and distinguishes scanned PDF pages", async () => {
    const client = createClient()
    const read = vi.fn<CaptureDraftPreview>()
    for (const [fileName, source] of [
      ["slide.pptx", visualPptx(pixel, 3)],
      ["a.pdf", visualPdf(2)],
      ["scan.pdf", visualPdf(2, true)]
    ] as const) {
      await client.parse({ ...excerptOptions, fileName, bytes: Uint8Array.from(source).buffer },
        2, fileName, true, undefined, read)
    }
    expect(read.mock.calls[0][0].excerpt?.tail).toMatchObject({
      text: "D3_SLIDE_3", location: expect.stringContaining("第 3 张幻灯片")
    })
    expect(read.mock.calls[1][0].excerpt?.tail).toMatchObject({
      text: "D3_PAGE_2", location: expect.stringContaining("第 2 页文字层")
    })
    expect(read.mock.calls[1][0].visualNotice).toContain("不可见")
    expect(read.mock.calls[2][0].excerpt?.tail).toBeUndefined()
    expect(read.mock.calls[2][0].excerpt?.unavailable).toContain("文字")
  })

  it("keeps the event loop alive only while a parse is running", async () => {
    const ports = () => process.getActiveResourcesInfo().filter(name => name === "MessagePort").length
    const before = ports()
    const worker = new Worker(workerBundlePath)
    const client = new FileAttachmentParserClient(async () => worker)
    clients.push(client)
    const active = new Promise<number>(resolve => worker.once("online", () => resolve(ports())))
    const result = client.parse(
      { kind: "bytes", fileName: "note.txt", bytes: textBytes("ok") }, 100, "note"
    )
    expect(await active).toBeGreaterThan(before)
    expect((await result).content).toBe("ok")
    expect(ports()).toBe(before)
  })

  it("retires both upload lanes only when idle and reopens them for the next files", async () => {
    const workers: Worker[] = []
    const client = new FileAttachmentParserClient(async () => {
      const worker = new Worker(workerBundlePath)
      workers.push(worker)
      return worker
    }, 120_000, true)
    clients.push(client)
    const parseBoth = () => Promise.all(["note.txt", "page.html"].map(fileName =>
      client.parse({ kind: "bytes", fileName, bytes: textBytes("hello") }, 100, fileName)
    ))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      await parseBoth()
      expect(workers).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(workers.every(worker => worker.threadId !== -1)).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      const results = await parseBoth()
      expect(workers).toHaveLength(4)
      expect(workers.slice(0, 2).every(worker => worker.threadId === -1)).toBe(true)
      expect(results.map(result => result.content)).toEqual(["hello", "hello"])
      await client.close()
      expect(workers.every(worker => worker.threadId === -1)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("returns only an independent, bounded reading copy beside an unchanged model excerpt", async () => {
    const client = createClient()
    const read = vi.fn<CaptureDraftPreview>()
    const long = "长".repeat(120_000) + "TAIL"
    const source = () => ({ kind: "bytes" as const, fileName: "log.txt", bytes: textBytes(long),
      chatFile: true as const, fairText: true as const })
    const model = await client.parse(source(), 2, "plain")
    const actual = await client.parse(source(), 2, "preview", false, undefined, read)
    expect(actual).toEqual(model)
    expect(actual.content).toBe("长长")
    expect(read.mock.calls[0][0]).toEqual({ content: long, truncated: false })
    const oversized = "x".repeat(MAX_DRAFT_PREVIEW_CHARS - 1) + "🙂"
    await client.parse({ ...source(), bytes: textBytes(oversized) }, 2, "large", false, undefined, read)
    expect(read.mock.calls[1][0].content.length).toBe(MAX_DRAFT_PREVIEW_CHARS - 1)
    expect(read.mock.calls[1][0].truncated).toBe(true)
    const binary = await client.parse({ kind: "bytes", chatFile: true, bytes: textBytes("binary"), fileName: "old.doc" }, 2, "info", false, undefined, read)
    expect(binary.fileInfoOnly).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("retains parser-owned inline anchors after an authored lookalike and a tiny model excerpt", async () => {
    const client = createClient()
    const read = vi.fn<CaptureDraftPreview>()
    const result = await client.parse({
      kind: "bytes", fileName: "body.html", chatFile: true,
      bytes: textBytes("<p>【图 1】before<img src='data:image/png;base64,AAAA'>after</p>")
    }, 2, "html", true, undefined, read)
    expect(result.content.length).toBeLessThanOrEqual(2)
    const draft = read.mock.calls[0][0]
    expect(draft.figureAnchors).toHaveLength(1)
    const first = draft.figureAnchors![0]
    expect(draft.content.slice(0, first.start)).toContain("【图 1】before")
    expect(draft.content.slice(first.end)).toContain("after")
    expect(draft.truncated).toBe(false)
  })

  it("transfers the accepted PDF only to a requested preview and never for metadata-only inputs", async () => {
    const client = createClient()
    const read = vi.fn<CaptureDraftPreview>()
    const pdf = visualPdf(2)
    const source = () => ({ kind: "bytes" as const, chatFile: true as const, fileName: "report.pdf",
      bytes: Uint8Array.from(pdf).buffer })
    const ordinary = await client.parse(source(), 9, "pdf-model", true)
    const visual = await client.parse(source(), 9, "pdf-preview", true, undefined, read)
    expect(ordinary).toEqual(visual)
    expect(ordinary).not.toHaveProperty("pdf")
    expect(read.mock.calls[0][0].content).toContain("D3_PAGE_2")
    expect(Buffer.from(read.mock.calls[0][1]!)).toEqual(pdf)
    const invalid = await client.parse({ ...source(), bytes: textBytes("not a pdf") }, 9, "fake", true, undefined, read)
    expect(invalid.fileInfoOnly).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
  })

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
    const payload = new ArrayBuffer(MAX_ATTACHMENT_DOCUMENT_BYTES)
    new Uint8Array(payload).fill(65)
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

  it("fits a 50 MiB HTML text node and large inline image in the production heap", async () => {
    const client = createClient()
    const bytes = new ArrayBuffer(MAX_ATTACHMENT_DOCUMENT_BYTES)
    const text = Buffer.from(bytes)
    text.fill("x")
    text.write("<p>Start &amp; ")
    text.write("</p>", text.length - 4)
    const read = vi.fn<CaptureDraftPreview>()
    const file = await client.parse({ kind: "bytes", fileName: "text.html", bytes },
      MAX_ATTACHMENT_TOTAL_CHARS, "large-html", false, undefined, read)
    expect(read.mock.calls[0][0].truncated).toBe(true)
    expect(read.mock.calls[0][0].content.length).toBeLessThanOrEqual(MAX_DRAFT_PREVIEW_CHARS)
    expect(file.content.startsWith("Start & x")).toBe(true)
    expect(file.content).toHaveLength(MAX_ATTACHMENT_TOTAL_CHARS)
    expect(file.truncated).toBe(true)

    const image = Buffer.alloc(6 * 1024 * 1024, 65)
    const html = "<p>left<img alt='中文' src='data:image/png;base64," + image.toString("base64") + "'>right</p>"
    const visual = await client.parse({ kind: "bytes", fileName: "image.html", bytes: textBytes(html) },
      MAX_ATTACHMENT_TOTAL_CHARS, "large-inline", true)
    expect(visual.content).toBe("left【图 1】 中文right")
    expect(visual.documentImages?.[0].bytes.byteLength).toBe(image.length)
    expect(Buffer.from(visual.documentImages![0].bytes).equals(image)).toBe(true)
  }, 30_000)

  it("allows the maximum escaped metadata and rejects oversized worker images", async () => {
    const { isBoundedParseResponse } = await import("./protocol")
    const base = { filename: "x.txt", filePath: "", mimeType: "text/plain", size: 1, truncated: false,
      content: "\u0000".repeat(MAX_ATTACHMENT_TOTAL_CHARS) }
    expect(isBoundedParseResponse(base)).toBe(true)
    expect(isBoundedParseResponse({ ...base, content: base.content + "x" })).toBe(false)
    const image = { index: 0, sourceIndex: 0, extension: ".png", bytes: new ArrayBuffer(MAX_ATTACHMENT_IMAGE_BYTES + 1) }
    expect(isBoundedParseResponse({ ...base, documentImages: [image] })).toBe(false)
  })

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

  it.each(["timeout", "exit", "oom"])("recovers a queued neighbour after worker %s", async mode => {
    let workerCount = 0
    const client = new FileAttachmentParserClient(async () => {
      workerCount += 1
      if (workerCount === 1) {
        const script = mode === "timeout" ? "while (true) {}" : mode === "exit"
          ? "process.exit(42)"
          : 'throw Object.assign(new Error("oom"), { code: "ERR_WORKER_OUT_OF_MEMORY" })'
        return new Worker(script, {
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
    }, mode === "timeout" ? 500 : 5000)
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
    if (mode === "timeout") await expect(blocked).rejects.toMatchObject({ name: FILE_ATTACHMENT_PARSE_TIMEOUT })
    else if (mode === "oom") await expect(blocked).rejects.toThrow("附件解析超过内存上限")
    else await expect(blocked).rejects.toThrow()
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
      bytes: new ArrayBuffer(MAX_ATTACHMENT_DOCUMENT_BYTES) }, 20, id)
    const jobs = Array.from({ length: 2 }, (_, i) => upload(String(i)))
    const settled = Promise.allSettled(jobs)
    const excess = { kind: "bytes" as const, fileName: "too-large.txt", bytes: new ArrayBuffer(1) }
    await expect(client.parse(excess, 20, "excess")).rejects.toThrow("队列已满")
    expect(excess.bytes.byteLength).toBe(1)
    client.cancelLatest("1")
    const replacement = client.parse(excess, 20, "replacement")
    client.cancelLatest("replacement")
    await expect(replacement).rejects.toMatchObject({ name: FILE_ATTACHMENT_PARSE_CANCELLED })
    await client.close()
    expect((await settled).every(result => result.status === "rejected")).toBe(true)
  })
})
