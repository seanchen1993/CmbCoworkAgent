import { MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_IMAGE_BYTES, MAX_ATTACHMENT_DOCUMENT_BYTES } from "../../shared/file-attachment"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { createHash, randomBytes } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { transformSync } from "esbuild"
import sharp from "sharp"
import type { FileAttachment } from "../../shared/file-attachment"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { IpcMain } from "electron"
import type { LocalBotHost } from "../bots/host"
import { inputAttachmentHash } from "../bots/input-files"

const groupWorkspace = join("/test-data", "bots", "workspaces", "group-g")
const imWorkspace = join("/test-data", "bots", "workspaces", "mock-im-binding")

const fixture = vi.hoisted(() => ({
  imageBootGate: vi.fn<() => SharedArrayBuffer | undefined>(),
  sendImageGate: vi.fn<() => SharedArrayBuffer | undefined>(),
  dataRoot: vi.fn(() => "/test-data"),
  retainImageSelection: vi.fn(),
  groupMessageImageInputs: vi.fn(),
  desktopMessagePreviewInputs: vi.fn(),
  rememberPreviewSizes: vi.fn(),
  desktopAttachmentPreviewInput: vi.fn(),
  getBot: vi.fn(),
  getGroupMember: vi.fn(),
  getGroup: vi.fn(),
  getWork: vi.fn(),
  workspaceMentionEndpoint: vi.fn(),
  imGateway: { binding: vi.fn() },
  imDeliveredFile: vi.fn(),
  initializeWorkThread: vi.fn(),
  prepare: vi.fn(),
  open: vi.fn(),
  save: vi.fn(),
  scan: vi.fn(),
  page: vi.fn(),
  cancel: vi.fn(),
  resolve: vi.fn(),
  destination: vi.fn(),
  copy: vi.fn(),
  exportCopy: vi.fn(),
  copyBytes: vi.fn(),
  stableOpen: vi.fn(),
  stableRead: vi.fn(),
  stableClose: vi.fn(),
  parse: vi.fn(),
  snapshot: vi.fn(),
  snapshotBatch: vi.fn(),
  stage: vi.fn(),
  publishSnapshot: vi.fn(),
  publishEditable: vi.fn(),
  retainInputFile: vi.fn(),
  retainGroupImage: vi.fn(),
  cancelParser: vi.fn()
}))
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: { showOpenDialog: fixture.open, showSaveDialog: fixture.save }
}))
vi.mock("../bots/runtime-adapter", () => ({ prepareBotThread: fixture.prepare }))
vi.mock("../app-data-root", () => ({ getCmbCoworkAgentDataRoot: fixture.dataRoot }))
vi.mock("../bots/paths", () => ({
  botDirectory: (root: string, kind: string, id: string) => join(root, kind, id)
}))
vi.mock("../bots/workspace-file", () => ({ resolveBotWorkspaceFile: fixture.resolve }))
vi.mock("../bots/file-copy", () => ({
  botImportFilename: (name: string) => name,
  botImportDestination: fixture.destination,
  copyBotFile: fixture.copy,
  exportBotFile: fixture.exportCopy,
  copyBotFileBytes: fixture.copyBytes,
  snapshotBotDeliveryFile: fixture.snapshot,
  withBotDeliverySnapshotBatch: fixture.snapshotBatch,
  publishStagedBotDeliveryFile: fixture.publishSnapshot,
  publishStagedBotImport: fixture.publishEditable,
  MAX_BOT_IMPORT_FILE_BYTES: 100 * 1024 * 1024
}))
vi.mock("../bots/attachment-storage", async load => ({
  ...await load<typeof import("../bots/attachment-storage")>(),
  withStagedWorkAttachments: fixture.stage
}))
vi.mock("../workspace-file-scan/manager", () => ({
  openWorkspaceFileScan: fixture.scan,
  readWorkspaceFileScanPage: fixture.page,
  cancelWorkspaceFileScan: fixture.cancel,
  cancelWorkspaceFileScansForOwner: vi.fn()
}))
// The origin registry has its own stable-handle integration tests. Keep a
// separate, observable boundary here for ownership and digest failures.
vi.mock("../preview-origin", async load => ({
  ...await load<typeof import("../preview-origin")>(),
  botOrigin: (id: string) => "original:" + id,
  canPreviewOriginal: async () => true,
  readPreviewOriginal: (id: string) => fixture.stableRead(id)
}))
vi.mock("../services/stable-file-handle", () => ({
  openStableFileHandle: fixture.stableOpen,
  readStableFileHandleBounded: fixture.stableRead
}))
vi.mock("../file-attachment-parser/client", () => ({
  getFileAttachmentParserClient: () => ({
    parse: fixture.parse,
    cancelLatest: fixture.cancelParser
  })
}))
// Vitest does not run Electron Vite's worker loader. Use the same decoder entry.
vi.mock("../chat-image-worker?nodeWorker", () => ({
  default(options: WorkerOptions) {
    const file = fileURLToPath(new URL("../chat-image-worker.ts", import.meta.url))
    const code = transformSync(readFileSync(file, "utf8"), { loader: "ts", format: "cjs" }).code
    const load = 'require("module").createRequire(' + JSON.stringify(file) + ')'
    const gate = !options.workerData.includeData && fixture.sendImageGate()
    const waitForSend = gate
      ? 'require("node:worker_threads").parentPort.once("message", () => { const gate = new Int32Array(require("node:worker_threads").workerData.gate); if (gate.length > 1) Atomics.add(gate, 1, 1); Atomics.wait(gate, 0, 0, 10000) });'
      : ""
    const boot = fixture.imageBootGate()
    const startup = boot ? `
      const { parentPort, workerData } = require("node:worker_threads")
      const flag = new Int32Array(workerData.boot)
      parentPort.once("message", () => Atomics.store(flag, 2, 1))
      Atomics.store(flag, 1, 1)
      Atomics.wait(flag, 0, 0, 5000);
    ` : ""
    return new Worker(startup + waitForSend + "(function(require) {" + code + "})(" + load + ")", {
      ...options, workerData: { ...options.workerData, gate, boot }, eval: true
    })
  }
}))
import { decodeChatImage } from "../chat-image-decoder"
import { registerBotFileHandlers } from "./bot-files"

async function pngBytes(): Promise<ArrayBuffer> {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } })
    .png().toBuffer()
  return Uint8Array.from(png).buffer
}

function register(source: "desktop" | "subframe" | "secondary" = "desktop") {
  const frame = {}
  const sender = { id: 1, mainFrame: frame, isDestroyed: () => false, once: vi.fn(), removeListener: vi.fn() }
  const mainWindow = { webContents: source === "secondary" ? {} : sender, isDestroyed: () => false }
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  registerBotFileHandlers(
    { handle: (name, handler) => handlers.set(name, handler) } as unknown as IpcMain,
    (id) => {
      if (id !== "local") throw new Error("Wrong host")
      return fixture as unknown as LocalBotHost
    },
    () => mainWindow as unknown as import("electron").BrowserWindow
  )
  const event = { sender, senderFrame: source === "subframe" ? {} : frame }
  return async (operation: string, ...args: unknown[]) =>
    handlers.get(`bots:files:${operation}`)!(event, "local", ...args)
}
const picked = { filePath: "/selected/report.md", identity: { inode: 1n }, rootIdentity: { inode: 2n } }

beforeEach(() => {
  vi.resetAllMocks()
  fixture.dataRoot.mockReturnValue("/test-data")
  fixture.getBot.mockImplementation((id) => ({ id, threadId: `private-${id}`, archived: false }))
  fixture.getGroupMember.mockImplementation((_group, id) => fixture.getBot(id))
  fixture.getGroup.mockImplementation((id) => ({ id, memberIds: [] }))
  fixture.prepare.mockImplementation((bot, task) => (task ? "/group" : `/private/${bot.id}`))
  fixture.scan.mockResolvedValue({ scanId: "scan" })
  fixture.page.mockResolvedValue({
    workspacePath: "/group",
    files: [{ path: "report.md" }],
    done: true
  })
  fixture.resolve.mockImplementation(async (root, id) => `${root}/${id}`)
  fixture.destination.mockImplementation(async (root) => ({
    id: "shared/copy.md",
    path: `${root}/shared/copy.md`
  }))
  fixture.open.mockResolvedValue({ canceled: false, filePaths: ["/selected/report.md"] })
  fixture.save.mockResolvedValue({ canceled: false, filePath: "/saved/report.md" })
  fixture.stableOpen.mockResolvedValue({ ...picked, size: 12, handle: { close: fixture.stableClose } })
  fixture.stableRead.mockResolvedValue(Buffer.from("# synthetic"))
  fixture.snapshot.mockImplementation(async (root, source) => ({ attachmentPath: `${root}/.bot-deliveries/hash/${source.split("/").pop()}`, size: 12 }))
  fixture.stage.mockImplementation((storage, run) => run(storage + "/.staging"))
  fixture.snapshotBatch.mockImplementation((workspace, run) => run({ workspace }))
  fixture.publishSnapshot.mockImplementation(async (batch, staging, source) => source.replace(staging, batch.workspace))
  fixture.publishEditable.mockResolvedValue(async () => undefined)
  fixture.retainInputFile.mockImplementation((_bot, attachment) => ({ ...attachment, botInputId: "input-11111111-1111-1111-1111-111111111111" }))
  fixture.retainImageSelection.mockImplementation((bot, group, work, inputs) =>
    inputs.map(({ attachment, path }: { attachment: FileAttachment; path: string }) =>
      group ? { ...attachment, botInputId: "input-22222222-2222-2222-2222-222222222222" }
        : fixture.retainInputFile(bot, attachment, path, ...(work ? [work] : []))))
  fixture.stableClose.mockResolvedValue(undefined)
  fixture.parse.mockResolvedValue({
    filename: "report.md",
    filePath: "report.md",
    content: "# parsed report",
    mimeType: "text/markdown",
    size: 12,
    truncated: false
  })
})

it("preserves empty previews for authorized text-only files in old mixed messages", async () => {
  fixture.desktopAttachmentPreviewInput.mockReturnValue({ id: "input-a", file: { filename: "a.txt", size: 12 } })
  const read = (id: string) => register()("read-attachment-images", "bot", id, undefined, undefined, "sent")
  expect(await read("input-a")).toEqual([])
  expect(fixture.desktopAttachmentPreviewInput).toHaveBeenCalledWith("bot", "input-a", undefined, undefined, "sent")
  expect(fixture.desktopMessagePreviewInputs).not.toHaveBeenCalled()
  fixture.desktopAttachmentPreviewInput.mockImplementation(() => { throw Error("foreign") })
  await expect(read("foreign")).rejects.toThrow("foreign")
})

it("checks the desktop window and revalidates group ownership before returning message pixels", async () => {
  const bytes = Buffer.from(await pngBytes())
  const digest = createHash("sha256").update(bytes).digest("hex")
  const filename = "sent.png"
  const file = { filename, size: bytes.length, mimeType: "image/png",
    filePath: join(tmpdir(), ".bot-deliveries", digest, filename) }
  const receipt = { id: "input-1", file, attachment: file, blockHash: "selected" }
  fixture.groupMessageImageInputs.mockReturnValue([receipt])
  fixture.stableRead.mockResolvedValue(bytes)
  for (const source of ["subframe", "secondary"] as const) {
    await expect(register(source)("read-group-message-images", "g", "msg")).rejects.toThrow()
    await expect(register(source)("preview-figures", { kind: "group-message", groupId: "g", messageId: "msg" },
      { kind: "manifest" })).rejects.toThrow()
  }
  expect(fixture.groupMessageImageInputs).not.toHaveBeenCalled()
  const invoke = register()
  await expect(invoke("read-group-message-images", "g", "msg")).resolves.toEqual([
    { filename, url: expect.stringMatching(/^data:image\/webp;base64,/) }
  ])
  expect(fixture.groupMessageImageInputs).toHaveBeenCalledWith("g", "msg")
  fixture.groupMessageImageInputs.mockReturnValueOnce([receipt]).mockReturnValueOnce([])
  await expect(invoke("read-group-message-images", "g", "msg")).rejects.toThrow("已变更")
})

it("reads one exact original in display order, without model parsing or private fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-sent-document-"))
  try {
    const image = Buffer.from(await pngBytes()).toString("base64")
    const bytes = Buffer.from('<p>before</p><img src="data:image/png;base64,' + image + '"><p>after</p>')
    const dir = join(root, ".bot-deliveries", createHash("sha256").update(bytes).digest("hex"))
    await mkdir(dir, { recursive: true })
    const filename = "report.html"
    const file = { filename, filePath: join(dir, filename), size: bytes.length, mimeType: "text/html" }
    await writeFile(file.filePath, bytes)
    const attachment = { ...file, embeddedImageCount: 1, embeddedImageSources: [0], content: "old excerpt",
      botInputId: "hidden", sourceSeal: "secret", truncated: true }
    const receipt = { id: "second", file, attachment, blockHash: inputAttachmentHash(attachment), cardPosition: 1 }
    const files = [{ ...receipt, id: "first", cardPosition: 0 }, receipt]
    fixture.groupMessageImageInputs.mockReturnValue(files)
    fixture.desktopMessagePreviewInputs.mockReturnValue(files)
    fixture.stableRead.mockResolvedValue(bytes)
    const query = { position: 1, filename, parentAttachmentId: "second" }
    const group = { kind: "group-message", groupId: "g", messageId: "msg" }
    const work = { kind: "message", botId: "b", messageId: "msg", workId: "w" }
    for (const source of ["subframe", "secondary"] as const)
      await expect(register(source)("preview-document", group, query)).rejects.toThrow()
    expect(fixture.groupMessageImageInputs).not.toHaveBeenCalled()
    const invoke = register()
    await expect(invoke("preview-document", { kind: "draft", botId: "b", inputId: "first" }, query)).rejects.toThrow()
    await expect(invoke("preview-document", work, { ...query, position: -1 })).rejects.toThrow()
    await expect(invoke("preview-document", group, { ...query, position: 0 })).resolves.toBeNull()
    await expect(invoke("preview-document", group, { ...query, filename: file.filePath })).resolves.toBeNull()
    await expect(invoke("preview-document", group, { ...query, parentAttachmentId: undefined })).resolves.toBeNull()
    expect(fixture.stableOpen).not.toHaveBeenCalled()
    expect(await invoke("preview-figures", group, { kind: "manifest" })).toMatchObject([
      { parentAttachmentId: "first", cardPosition: 0 }, { parentAttachmentId: "second", cardPosition: 1 }
    ])
    fixture.desktopAttachmentPreviewInput.mockReturnValue(receipt)
    const draft = await invoke("preview-figures", { kind: "draft", botId: "b", inputId: "second" },
      { kind: "manifest" }) as unknown[]
    expect(draft[0]).not.toHaveProperty("cardPosition")
    const result = await invoke("preview-document", group, query) as { file: FileAttachment }
    expect(result).toEqual({
      file: { ...file, filePath: "", content: "old excerpt", truncated: true },
      preview: { text: bytes.toString(), truncated: false }
    })
    expect(fixture.stableRead).toHaveBeenCalledWith("original:second")
    expect(fixture.parse).not.toHaveBeenCalled()
    expect(fixture.groupMessageImageInputs).toHaveBeenCalledWith("g", "msg", "document")
    expect(await invoke("preview-document", work, query)).toEqual(result)
    expect(fixture.desktopMessagePreviewInputs).toHaveBeenCalledWith("b", "msg", "w", "document", undefined)
    fixture.desktopMessagePreviewInputs.mockReturnValueOnce(files).mockReturnValueOnce([])
    await expect(invoke("preview-document", work, query)).rejects.toThrow("已变更")
    fixture.stableRead.mockRejectedValueOnce(new Error("private storage path"))
    await expect(invoke("preview-document", work, query)).rejects.toThrow("无法读取消息文档，请稍后重试")
    expect(await invoke("preview-document", work, query)).toEqual(result)
    fixture.stableRead.mockResolvedValueOnce(Buffer.alloc(bytes.length))
    await expect(invoke("preview-document", work, query)).resolves.toBeNull()
    // Model-only image indices have no effect on the independent original.
    attachment.embeddedImageSources = [1]
    expect(await invoke("preview-document", work, query)).toEqual(result)
    receipt.blockHash = "invalid"
    await expect(invoke("preview-document", work, query)).rejects.toThrow("无法读取消息文档")
  } finally { await rm(root, { recursive: true, force: true }) }
})

it("binds the Bot original to its owner and denies obsolete pixel identifiers", async () => {
  const storage = await import("../storage")
  const owner = vi.spyOn(storage, "getUserInfo").mockReturnValue(null)
  const root = await mkdtemp(join(tmpdir(), "sent-bot-private-"))
  try {
    const { botReaderOwner } = await import("../bots/attachment-delivery")
    const bytes = Buffer.from("secret")
    const dir = join(root, ".bot-deliveries", createHash("sha256").update(bytes).digest("hex"))
    await mkdir(dir, { recursive: true })
    const filename = "example.txt", id = "input-11111111-1111-1111-1111-111111111111"
    const file = { filename, filePath: join(dir, filename), size: bytes.length, mimeType: "application/octet-stream" }
    await writeFile(file.filePath, bytes)
    const attachment: FileAttachment = { ...file, filePath: "", content: "", truncated: false,
      onDemand: true, botDocumentVersion: 2, botInlineReader: botReaderOwner()!(id), botInputId: id,
      selectionEntry: "bot-group", selection: { entry: "bot-group", text: "auto", figures: [], inline: true },
      fairText: true }
    const receipt = { id, file, attachment, blockHash: inputAttachmentHash(attachment) }
    fixture.groupMessageImageInputs.mockImplementation((_id, _msg, purpose) =>
      purpose === "document" ? [receipt] : [])
    fixture.stableRead.mockResolvedValue(bytes)
    const scope = { kind: "group-message", groupId: "group", messageId: "message" }
    const invoke = register()
    expect(await invoke("preview-figures", scope, { kind: "manifest" })).toEqual([])
    const doc = await invoke("preview-document", scope, { position: 0, filename }) as
      import("../../shared/attachment-preview").SentDocument
    expect(doc.preview).toEqual({ text: "secret", truncated: false })
    expect(doc.figures).toBeUndefined()
    expect(fixture.parse).not.toHaveBeenCalled()
    const query = { kind: "thumbnail", ids: ["bot-source:0:0"] }
    await expect(invoke("preview-figures", scope, query)).rejects.toThrow("不属于")
    const reads = fixture.stableRead.mock.calls.length
    owner.mockReturnValue({ sapId: "new" })
    await expect(invoke("preview-figures", scope, query)).rejects.toThrow("不属于")
    await expect(invoke("preview-document", scope, { position: 0, filename })).rejects.toThrow("当前用户")
    expect(fixture.stableRead).toHaveBeenCalledTimes(reads)
  } finally {
    owner.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it("rejects excerpt-only and unbound originals and never reads metadata-only files", async () => {
  const invoke = register()
  const scope = { kind: "message", botId: "b", messageId: "m" }
  const filename = "report.bin"
  const file = { filename, filePath: "/private", mimeType: "application/octet-stream", size: 123 }
  const receipt = { id: "opaque", file, attachment: { ...file, fileInfoOnly: true }, blockHash: "hidden" }
  fixture.desktopMessagePreviewInputs.mockReturnValue([{ id: "excerpt-1", file }, receipt])
  await expect(invoke("preview-document", scope, { filename, position: 0 })).resolves.toBeNull()
  await expect(invoke("preview-document", scope, { filename: "仅文件信息 · " + filename, position: 1 }))
    .resolves.toEqual({ file: { ...file, filePath: "", fileInfoOnly: true, content: "", truncated: false } })
  expect(fixture.desktopMessagePreviewInputs).toHaveBeenCalledWith("b", "m", undefined, "document", undefined)
  expect(fixture.stableOpen).not.toHaveBeenCalled()
})

it("keeps full photo detail among 255 tiny document figures and learns the legacy receipt size", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-full-detail-"))
  try {
    const width = 1240
    const png = await sharp(randomBytes(width * width * 3), { raw: { width, height: width, channels: 3 } }).png().toBuffer()
    const dir = join(root, ".bot-deliveries", createHash("sha256").update(png).digest("hex"))
    await mkdir(dir, { recursive: true })
    const path = join(dir, "photo.png")
    await writeFile(path, png)
    const file = { filename: "photo.png", filePath: path, mimeType: "image/png", size: png.length }
    const photo = { id: "photo", file, attachment: file, blockHash: "selected" }
    const doc = { id: "doc", file: { filename: "report.docx", filePath: join(dir, "report.docx"), size: 1000 },
      attachment: { embeddedImageCount: 255, previewImageBytes: Array(255).fill(74) }, blockHash: "selected" }
    fixture.groupMessageImageInputs.mockReturnValue([photo, doc])
    fixture.stableRead.mockResolvedValue(png)
    const [preview] = await register()("preview-figures", { kind: "group-message", groupId: "g", messageId: "msg" },
      { kind: "full", ids: ["photo/0"] }) as { url: string }[]
    const bytes = Buffer.from(preview.url.split(",")[1], "base64")
    const metadata = await sharp(bytes).metadata()
    expect([metadata.width, metadata.height]).toEqual([width, width])
    expect(bytes.length).toBeGreaterThan(1024 * 1024)
    expect(fixture.rememberPreviewSizes).toHaveBeenCalledWith(photo, [bytes.length])
    fixture.desktopAttachmentPreviewInput.mockReturnValue(photo)
    fixture.desktopMessagePreviewInputs.mockReturnValue([photo, doc])
    fixture.stableRead.mockClear()
    const [legacy] = await register()("read-attachment-images", "bot", "photo", undefined, undefined, "sent") as
      { filename: string; url: string }[]
    expect(legacy).toEqual({ filename: "photo.png", url: preview.url })
    expect(fixture.stableRead).toHaveBeenCalledOnce()
    expect(fixture.parse).not.toHaveBeenCalled()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it("waits for the image module to load before terminating an early cancellation", async () => {
  const png = await pngBytes()
  const boot = new Int32Array(new SharedArrayBuffer(12))
  fixture.imageBootGate.mockReturnValueOnce(boot.buffer)
  const controller = new AbortController()
  const terminate = vi.spyOn(Worker.prototype, "terminate")
  try {
    const job = decodeChatImage("cancel.png", png.slice(0), undefined, controller.signal)
    const cancelled = expect(job).rejects.toMatchObject({ name: "AbortError" })
    await vi.waitFor(() => expect(Atomics.load(boot, 1)).toBe(1), { timeout: 3000 })
    controller.abort()
    await new Promise(resolve => setImmediate(resolve))
    expect(terminate).not.toHaveBeenCalled()
    Atomics.store(boot, 0, 1)
    Atomics.notify(boot, 0)
    await cancelled
    expect(terminate).toHaveBeenCalledOnce()
    expect(Atomics.load(boot, 2)).toBe(0)
    await expect(decodeChatImage("next.png", png)).resolves.toHaveProperty("normalizedBytes")
  } finally {
    Atomics.store(boot, 0, 1)
    Atomics.notify(boot, 0)
    terminate.mockRestore()
  }
})

it("cancels queued and running decodes independently and gives the freed slot to the next image", async () => {
  const png = await pngBytes()
  const gate = new Int32Array(new SharedArrayBuffer(8))
  fixture.sendImageGate.mockReturnValue(gate.buffer)
  const running = new AbortController()
  const waiting = new AbortController()
  const jobs: Array<ReturnType<typeof decodeChatImage>> = []
  try {
    for (const signal of [running.signal, undefined, undefined]) {
      jobs.push(decodeChatImage("image.png", png.slice(0), undefined, signal))
      await vi.waitFor(() => expect(fixture.sendImageGate).toHaveBeenCalledTimes(jobs.length))
    }
    const original = png.slice(0)
    const queued = decodeChatImage("removed.png", original, undefined, waiting.signal)
    const next = decodeChatImage("next.png", png.slice(0), undefined, new AbortController().signal)
    waiting.abort()
    await expect(queued).rejects.toMatchObject({ name: "AbortError" })
    expect(original.byteLength).toBe(png.byteLength)
    await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(3), { timeout: 3000 })
    running.abort()
    await expect(jobs[0]).rejects.toMatchObject({ name: "AbortError" })
    await vi.waitFor(() => expect(fixture.sendImageGate).toHaveBeenCalledTimes(4))
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    await expect(next).resolves.toHaveProperty("normalizedBytes")
  } finally {
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    await Promise.allSettled(jobs)
  }
  expect((await Promise.allSettled(jobs)).map(job => job.status)).toEqual(["rejected", "fulfilled", "fulfilled"])
})

it("queues history reads before opening snapshots without taking an image send slot", async () => {
  const png = await pngBytes()
  const bytes = Buffer.from(png)
  const digest = createHash("sha256").update(bytes).digest("hex")
  const file = { filename: "sent.png", size: bytes.length, mimeType: "image/png",
    filePath: join(tmpdir(), ".bot-deliveries", digest, "sent.png") }
  fixture.groupMessageImageInputs.mockReturnValue([{ id: "input-1", file, attachment: file, blockHash: "selected" }])
  const firstRead = Promise.withResolvers<Buffer>()
  fixture.stableRead.mockReturnValueOnce(firstRead.promise).mockResolvedValue(bytes)
  const gate = new Int32Array(new SharedArrayBuffer(4))
  fixture.sendImageGate.mockReturnValue(gate.buffer)
  const invoke = register()
  const previews = Promise.all([1, 2, 3, 4].map(id => invoke("read-group-message-images", "g", "msg" + id)))
  const sends: Array<ReturnType<typeof decodeChatImage>> = []
  try {
    await vi.waitFor(() => expect(fixture.stableRead).toHaveBeenCalledTimes(1))
    for (let i = 0; i < 3; i++) {
      sends.push(decodeChatImage("upload.png", png.slice(0)))
      await vi.waitFor(() => expect(fixture.sendImageGate).toHaveBeenCalledTimes(i + 1))
    }
    await expect(decodeChatImage("fourth.png", png.slice(0))).rejects.toThrow("其他图片正在处理")
    firstRead.resolve(bytes)
    for (const result of await previews)
      expect(result).toEqual([{ filename: file.filename, url: expect.stringMatching(/^data:image\/webp;base64,/) }])
  } finally {
    firstRead.resolve(bytes)
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    await Promise.allSettled([...sends, previews])
  }
  expect(await Promise.all(sends)).toHaveLength(3)
})

it.each(["private", "group"] as const)("issues four ordered image receipts only to their %s owner", async scope => {
  const groupId = scope === "group" ? "g" : undefined
  const bytes = await pngBytes()
  const dir = await mkdtemp(join(tmpdir(), "bot-image-selection-"))
  fixture.dataRoot.mockReturnValue(dir)
  fixture.retainImageSelection.mockImplementation((_bot, _group, _work, inputs) =>
    inputs.map((input: { attachment: object }) => ({ ...input.attachment,
      botInputId: "input-22222222-2222-2222-2222-222222222222" })))
  try {
    const result = await register()("attach-bytes", "a", Array.from({ length: 4 }, (_, index) => ({ fileName: `photo${index}.png`, bytes })), 0, groupId)
    expect(result).toEqual(Array.from({ length: 4 }, (_, index) => expect.objectContaining({ filename: `photo${index}.png`, mimeType: "image/png", filePath: "", content: "" })))
    const call = fixture.retainImageSelection.mock.calls[0]
    expect(call.slice(0, 3)).toEqual(["a", groupId, undefined])
    expect(await readFile(call[3][0].path)).toEqual(Buffer.from(bytes))
    expect(await readdir(dir)).toEqual(["bot-image-inputs"])
    expect(fixture.destination).not.toHaveBeenCalled()
    expect(fixture.copyBytes).not.toHaveBeenCalled()
    expect(fixture.parse).not.toHaveBeenCalled()
    const bad = [{ fileName: "draft.png", bytes }, { fileName: "empty.png", bytes: new ArrayBuffer(0) }]
    await expect(register()("attach-bytes", "a", bad, 500, groupId)).rejects.toThrow()
    expect(await readdir(join(dir, "bot-image-inputs"))).toHaveLength(4)
    expect(fixture.retainImageSelection).toHaveBeenCalledTimes(1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it("normalizes a real PNG above the old 5 MiB limit and retains the private group original", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-large-group-photo-"))
  fixture.dataRoot.mockReturnValue(dir)
  const png = await sharp({ create: { width: 1600, height: 1400, channels: 3, background: "#0077cc" } })
    .png({ compressionLevel: 0 }).toBuffer()
  expect(png.byteLength).toBeGreaterThan(5 * 1024 * 1024)
  try {
    const call = register()
    const [file] = await call("attach-bytes", "a",
      [{ fileName: "large.png", bytes: Uint8Array.from(png).buffer }], 0, "g") as FileAttachment[]
    expect(file).toMatchObject({ filePath: "", mimeType: "image/png", size: png.length })
    expect(file.previewImageBytes![0]).toBeLessThanOrEqual(2 * 1024 * 1024)
    const path = fixture.retainImageSelection.mock.calls[0][3][0].path
    expect(createHash("sha256").update(await readFile(path)).digest("hex"))
      .toBe(createHash("sha256").update(png).digest("hex"))
    expect(fixture.publishEditable).not.toHaveBeenCalled()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it("rejects protected original and resolved attachment paths before staging the batch", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "bot-picker-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  fixture.dataRoot.mockReturnValue(dir)
  const market = join(dir, "market")
  await mkdir(market)
  await writeFile(join(market, ".cmb-market-content.json"), "{}")
  const plain = join(dir, "note.md")
  const invoke = register()
  for (const protectedFile of [join(dir, ".ssh", "note.md"), join(market, "note.md")]) {
    for (const [source, filePath] of [[protectedFile, plain], [plain, protectedFile]]) {
      fixture.open.mockResolvedValueOnce({ canceled: false, filePaths: [source] })
      fixture.stableOpen.mockResolvedValueOnce({ filePath, size: 12, handle: { close: fixture.stableClose } })
      await expect(invoke("attach", "a", 1, 500, "g")).rejects.toThrow("无法导入受保护的文件")
    }
  }
  expect(fixture.stableClose).toHaveBeenCalledTimes(4)
  expect(fixture.copy).not.toHaveBeenCalled()
  expect(fixture.parse).not.toHaveBeenCalled()
})

it.each(["photo.png", "report.md"])("checks the handle actually read for a replaced picker file %s", async name => {
  const { copyBotFile } = await vi.importActual<typeof import("../bots/file-copy")>("../bots/file-copy")
  fixture.copy.mockImplementation(copyBotFile)
  const first = { ...picked, filePath: "/selected/" + name, size: 12, handle: { close: fixture.stableClose } }
  fixture.open.mockResolvedValueOnce({ canceled: false, filePaths: [first.filePath] })
  fixture.stableOpen.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first, identity: { inode: 3n } })
  await expect(register()("attach", "a", 1, 500)).rejects.toThrow("文件已变更")
  expect(fixture.stableClose).toHaveBeenCalledTimes(2)
  expect(fixture.stableRead).not.toHaveBeenCalled()
  expect(fixture.parse).not.toHaveBeenCalled()
  expect(fixture.retainImageSelection).not.toHaveBeenCalled()
})

it("keeps picker, mixed group selection and unreferenced original cleanup in their own scopes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-mixed-image-"))
  fixture.dataRoot.mockReturnValue(dir)
  const photo = { fileName: "photo.png", bytes: await pngBytes() }
  const note = { fileName: "notes.md", bytes: new Uint8Array([35]).buffer }
  const paths: string[] = []
  fixture.retainImageSelection.mockImplementation((_bot, _group, _work, inputs) =>
    inputs.map((input: { path: string; attachment: object }) => {
      paths.push(input.path)
      return { ...input.attachment, botInputId: "input-22222222-2222-2222-2222-222222222222" }
    }))
  try {
    const invoke = register()
    const mixed = await invoke("attach-bytes", "a", [photo, note, photo], 500, "g") as { mimeType: string }[]
    expect(mixed.map(file => file.mimeType)).toEqual(["image/png", "text/markdown", "image/png"])
    expect(fixture.copyBytes).toHaveBeenCalledTimes(1)
    fixture.open.mockResolvedValueOnce({ canceled: false, filePaths: ["/selected/photo.png"] })
    fixture.stableRead.mockResolvedValueOnce(Buffer.from(photo.bytes))
    await invoke("attach", "a", 1, 500, "g")
    expect(fixture.copy).not.toHaveBeenCalled()
    const { sweepBotImageInputs } = await import("../bots/image-import")
    await sweepBotImageInputs(() => [paths[0]])
    await expect(readFile(paths[0])).resolves.toEqual(Buffer.from(photo.bytes))
    await expect(readFile(paths[1])).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readFile(paths[2])).rejects.toMatchObject({ code: "ENOENT" })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it.skipIf(process.platform === "win32")("preserves literal backslashes when checking picked attachment names", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "bot-private-filenames-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  fixture.dataRoot.mockReturnValue(dir)
  fixture.open.mockResolvedValue({ canceled: false, filePaths: ["/selected/报告\\.txt", "/selected/报告.txt\\"] })
  const [text, other] = await register()("attach", "a", 2, 1000, "g") as FileAttachment[]
  expect(fixture.parse).toHaveBeenCalledTimes(2)
  expect(fixture.parse).toHaveBeenCalledWith(
    expect.objectContaining({ fileName: "报告\\.txt" }), expect.any(Number), "bot-attachment:1"
  )
  expect(text.content).toContain("# parsed report")
  expect(other.content).toContain("# parsed report")
})

it("retains group document images outside the shared workspace through the picker and drop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-private-group-document-"))
  fixture.dataRoot.mockReturnValue(dir)
  await useRealFileStorage()
  try {
  const png = await pngBytes()
  const selected = join(dir, "report.docx")
  await writeFile(selected, Buffer.from([1, 2]))
  fixture.open.mockResolvedValue({ canceled: false, filePaths: [selected] })
  fixture.retainImageSelection.mockImplementation((_bot, _group, _work, inputs) =>
    inputs.map(({ attachment }: { attachment: FileAttachment }) => ({
      ...attachment, botInputId: "input-document-test"
    })))
  fixture.parse.mockImplementation(async ({ fileName }: { fileName: string }) =>
    fileName === "report.docx"
      ? { content: "", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          truncated: true, embeddedImageCount: 1,
          documentImages: [{ index: 0, extension: ".png", bytes: png.slice(0) }] }
      : { content: "x".repeat(200), mimeType: "text/plain", truncated: true })
  const call = register()
  const document = { fileName: "report.docx", bytes: Uint8Array.from([1, 2]).buffer }
  const text = { fileName: "report.txt", bytes: Uint8Array.from([35]).buffer }
  for (const promise of [
    () => call("attach", "a", 1, 0, "g"),
    () => call("attach-bytes", "a", [document], 0, "g")
  ]) {
    const result = await promise() as FileAttachment[]
    expect(result[0]).toMatchObject({ embeddedImageCount: 1, content: "", truncated: true, botInputId: "input-document-test" })
    expect(result[0]).not.toHaveProperty("documentImages")
  }
  await expect(call("attach-bytes", "a", [text, document], 60, "g"))
    .resolves.toEqual([expect.anything(), expect.objectContaining({ embeddedImageCount: 1, content: "" })])
  expect(fixture.parse).toHaveBeenLastCalledWith(
    expect.objectContaining({ fileName: "report.docx" }), 1, "bot-attachment:1", true)
  expect(fixture.retainImageSelection).toHaveBeenCalledTimes(3)
  await expect(call("attach-bytes", "a", [text], 0, "g")).rejects.toThrow("正文字数已达上限")
  fixture.parse.mockResolvedValueOnce({ content: "", mimeType: "application/docx", truncated: false })
  await expect(call("attach-bytes", "a", [document], 0, "g")).rejects.toThrow("正文字数已达上限")
  expect(fixture.retainImageSelection).toHaveBeenCalledTimes(3)
  const snapshots = fixture.retainImageSelection.mock.calls.flatMap(([, , , inputs]) =>
    inputs as { path: string; attachment: FileAttachment }[])
  const documents = snapshots.filter(item => item.attachment.embeddedImageCount)
  expect(documents).toHaveLength(3)
  const privateRoot = join(await realpath(dir), "bot-image-inputs") + sep
  for (const item of documents) {
    expect((await realpath(item.path)).startsWith(privateRoot)).toBe(true)
    expect(item.attachment.filePath).toBe("")
    expect(await readFile(item.path)).toEqual(Buffer.from([1, 2]))
  }
  expect(fixture.publishEditable.mock.calls.some(([, , path]) => String(path).endsWith("report.docx"))).toBe(false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it("checks the actual decoder before publishing any group visuals from a bad batch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-invalid-group-image-"))
  const png = await pngBytes()
  const corrupt = Uint8Array.from([1, 2, 3]).buffer
  fixture.dataRoot.mockReturnValue(dir)
  try {
    const call = register()
    await expect(call("attach-bytes", "a", [{ fileName: "corrupt.png", bytes: corrupt }], 0, "g"))
      .rejects.toThrow()
    expect(await readdir(dir)).toEqual([])
    fixture.destination.mockResolvedValueOnce({
      id: "shared/report.docx", path: "/group/shared/report.docx"
    })
    fixture.parse.mockResolvedValueOnce({
      content: "excerpt", mimeType: "application/docx", truncated: false, embeddedImageCount: 1,
      documentImages: [{ index: 0, extension: ".png", bytes: corrupt }]
    })
    await expect(call("attach-bytes", "a", [
      { fileName: "valid.png", bytes: png }, { fileName: "report.docx", bytes: corrupt }
    ], 500, "g")).rejects.toThrow("report.docx 的内嵌图片无法解码")
    expect(fixture.retainImageSelection).not.toHaveBeenCalled()
    expect(await readdir(join(dir, "bot-image-inputs"))).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

async function useRealFileStorage() {
  const actualFiles = await vi.importActual<typeof import("../bots/file-copy")>("../bots/file-copy")
  const actualStorage = await vi.importActual<typeof import("../bots/attachment-storage")>("../bots/attachment-storage")
  const actualHandles = await vi.importActual<typeof import("../services/stable-file-handle")>("../services/stable-file-handle")
  fixture.destination.mockImplementation(actualFiles.botImportDestination)
  fixture.copy.mockImplementation(actualFiles.copyBotFile)
  fixture.copyBytes.mockImplementation(actualFiles.copyBotFileBytes)
  fixture.snapshot.mockImplementation(actualFiles.snapshotBotDeliveryFile)
  fixture.snapshotBatch.mockImplementation(actualFiles.withBotDeliverySnapshotBatch)
  fixture.stage.mockImplementation(actualStorage.withStagedWorkAttachments)
  fixture.publishSnapshot.mockImplementation(actualFiles.publishStagedBotDeliveryFile)
  fixture.publishEditable.mockImplementation(actualFiles.publishStagedBotImport)
  fixture.stableOpen.mockImplementation(actualHandles.openStableFileHandle)
  fixture.stableRead.mockImplementation(actualHandles.readStableFileHandleBounded)
  return actualFiles
}

it.each([
  ["private", "picker", "decode"],
  ["private", "drop", "budget"],
  ["group", "picker", "budget"],
  ["group", "drop", "decode"]
] as const)("leaves a %s workspace unchanged after %s attachment %s failure", async (scope, ingress, failure) => {
  const actualFiles = await useRealFileStorage()
  const dir = await realpath(await mkdtemp(join(tmpdir(), "bot-selection-failure-")))
  try {
    const workspace = join(dir, "workspace")
    await mkdir(workspace)
    await mkdir(join(workspace, "Shared"))
    fixture.prepare.mockReturnValue(workspace)
    fixture.dataRoot.mockReturnValue(dir)
    const validImage = await pngBytes()
    const first = { fileName: "good.docx", bytes: Uint8Array.from([1, 2, 3]).buffer }
    const second = { fileName: "invalid.docx", bytes: Uint8Array.from([4, 5, 6]).buffer }
    const paths = [first, second].map(file => join(dir, file.fileName))
    await Promise.all([first, second].map((file, index) => writeFile(paths[index], Buffer.from(file.bytes))))
    fixture.open.mockResolvedValue({ canceled: false, filePaths: paths })
    const { attachmentPath: existing } = await actualFiles.snapshotBotDeliveryFile(
      workspace, paths[0], new AbortController().signal, dir)
    const before = (await readdir(workspace, { recursive: true })).sort()
    fixture.parse.mockImplementation(async ({ fileName }: { fileName: string }) => {
      const document = { content: "sample", mimeType: "application/docx", truncated: false }
      if (fileName === "note.txt") return { ...document, mimeType: "text/plain" }
      if (fileName === second.fileName && failure === "budget") return document
      return { ...document, embeddedImageCount: 1, documentImages: [{
        index: 0, extension: ".png", bytes: fileName === first.fileName ? validImage.slice(0) : second.bytes.slice(0)
      }] }
    })
    const call = register()
    const groupId = scope === "group" ? "g" : undefined
    const budget = failure === "budget" ? 0 : 500
    const operation = ingress === "picker"
      ? call("attach", "a", 2, budget, groupId)
      : call("attach-bytes", "a", [first, second], budget, groupId)
    await expect(operation).rejects.toThrow(failure === "budget" ? "正文字数已达上限" : "内嵌图片无法解码")
    expect((await readdir(workspace, { recursive: true })).sort()).toEqual(before)
    expect(await readFile(existing)).toEqual(Buffer.from(first.bytes))
    expect(fixture.publishEditable).not.toHaveBeenCalled()
    expect(fixture.publishSnapshot).not.toHaveBeenCalled()
    expect(fixture.retainImageSelection).not.toHaveBeenCalled()

    if (groupId) fixture.retainImageSelection.mockImplementationOnce(() => { throw new Error("Version storage temporarily unavailable") })
    else fixture.publishSnapshot.mockRejectedValueOnce(new Error("Version storage temporarily unavailable"))
    await expect(call("attach-bytes", "a", [first], 0, groupId)).rejects.toThrow("Version storage")
    expect(await readdir(join(workspace, "shared"))).toEqual([])
    expect(await readFile(existing)).toEqual(Buffer.from(first.bytes))
    if (groupId) expect(await readdir(join(dir, "bot-image-inputs"))).toEqual([])
    else expect(fixture.retainImageSelection).not.toHaveBeenCalled()

    const [committed] = await call("attach-bytes", "a", [first], 0, groupId) as FileAttachment[]
    expect(committed).toMatchObject({ filename: first.fileName, embeddedImageCount: 1, content: "" })
    if (groupId) {
      expect(committed.filePath).toBe("")
      expect(await readdir(join(workspace, "shared"))).toEqual([])
    } else {
      const editable = join(workspace, committed.filePath)
      expect(await readFile(editable)).toEqual(Buffer.from(first.bytes))
      await writeFile(editable, "edited after attachment")
    }
    expect(await readFile(existing)).toEqual(Buffer.from(first.bytes))
    if (scope === "group" && ingress === "drop") {
      const selected = [
        first, { fileName: "photo.png", bytes: validImage.slice(0) },
        { fileName: "note.txt", bytes: new TextEncoder().encode("some text").buffer }
      ]
      const ordered = await call("attach-bytes", "a", selected, 500, groupId) as FileAttachment[]
      expect(ordered.map(file => file.filename)).toEqual(selected.map(file => file.fileName))
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 20_000)

it.each(["later publish", "receipt commit"] as const)(
  "removes newly linked versions and keeps existing snapshots after a %s failure",
  async failure => {
    const files = await useRealFileStorage()
    const dir = await realpath(await mkdtemp(join(tmpdir(), "bot-snapshot-rollback-")))
    const release = Promise.withResolvers<void>()
    try {
      const workspace = join(dir, "workspace")
      await mkdir(join(workspace, "shared"), { recursive: true })
      fixture.prepare.mockReturnValue(workspace)
      const selected = ["existing.txt", "fresh.txt", "last.txt"].map(fileName => ({
        fileName, bytes: new TextEncoder().encode(fileName).buffer
      }))
      const [existing, fresh] = selected
      const signal = new AbortController().signal
      const source = join(dir, existing.fileName)
      await writeFile(source, Buffer.from(existing.bytes))
      const { attachmentPath } = await files.snapshotBotDeliveryFile(workspace, source, signal, dir)
      const before = (await readdir(workspace, { recursive: true })).sort()
      const freshDigest = createHash("sha256").update(Buffer.from(fresh.bytes)).digest("hex")
      const newlyLinked = join(workspace, ".bot-deliveries", freshDigest, fresh.fileName)
      const ready = Promise.withResolvers<void>()
      if (failure === "later publish") {
        fixture.publishSnapshot.mockImplementationOnce(files.publishStagedBotDeliveryFile)
          .mockImplementationOnce(files.publishStagedBotDeliveryFile)
          .mockImplementationOnce(async () => {
            expect(await readFile(newlyLinked)).toEqual(Buffer.from(fresh.bytes))
            ready.resolve()
            await release.promise
            throw new Error("Injected later publish failure")
          })
      } else {
        fixture.retainImageSelection.mockImplementationOnce(() => {
          expect(existsSync(newlyLinked)).toBe(true)
          throw new Error("Injected receipt commit failure")
        })
      }
      const result = register()("attach-bytes", "a", selected, 500).catch((error: unknown) => error)
      if (failure === "later publish") {
        await Promise.race([ready.promise, result.then(error => { throw error })])
        const existingDigest = createHash("sha256").update(Buffer.from(existing.bytes)).digest("hex")
        const otherWriter = files.snapshotBotDeliveryFile(workspace, source, signal, dir,
          existing.bytes.byteLength, { digest: existingDigest, size: existing.bytes.byteLength })
        const waited = await Promise.race([otherWriter.then(() => false), delay(100, true)])
        release.resolve()
        expect(await otherWriter).toMatchObject({ attachmentPath })
        expect(waited).toBe(true)
        expect(fixture.retainImageSelection).not.toHaveBeenCalled()
      }
      expect(await result).toMatchObject({ message: `Injected ${failure} failure` })
      expect((await readdir(workspace, { recursive: true })).sort()).toEqual(before)
      expect(await readFile(attachmentPath)).toEqual(Buffer.from(existing.bytes))
    } finally {
      release.resolve()
      await rm(dir, { recursive: true, force: true })
    }
  },
  20_000
)

it.each(["subframe", "secondary"] as const)("rejects image attachments from a %s sender before copying", async source => {
  const files = [{ fileName: "photo.png", bytes: new Uint8Array([1]).buffer }]
  await expect(register(source)("attach-bytes", "a", files, 500, "g")).rejects.toThrow("主窗口")
  expect(fixture.copyBytes).not.toHaveBeenCalled()
  expect(fixture.retainGroupImage).not.toHaveBeenCalled()
})

it.each(["private", "group", "im", "work"])("preserves a result's logical save name without changing %s file ownership", async (scope) => {
  const invoke = register(), path = ".bot-deliveries/hash/report.md"
  fixture.imGateway.binding.mockReturnValue({ binding: { botId: "a", kind: "group" } })
  fixture.getWork.mockReturnValue({ id: "work", botId: "a", threadId: "work-thread" })
  const save = (name: unknown) => scope === "group" ? invoke("export-group", "g", path, name) :
    scope === "im" ? invoke("export-im", "a", "binding", path, undefined, name) :
    invoke("export", "a", path, undefined, scope === "work" ? "work" : undefined, name)
  await expect(save("Report.md")).resolves.toBe(true)
  expect(fixture.save).toHaveBeenLastCalledWith({}, { title: "保存工作成果", defaultPath: "Report.md" })
  expect(fixture.exportCopy.mock.calls[0][1]).toContain(path)
  fixture.save.mockResolvedValueOnce({ canceled: true })
  await expect(save("Report.md")).resolves.toBe(false)
  expect(fixture.exportCopy).toHaveBeenCalledTimes(1)
  for (const invalid of ["../report.md", "dir/report.md", "dir\\report.md", "..", "", "a\0b", 42])
    await expect(save(invalid)).rejects.toThrow("保存文件名无效")
  expect(fixture.save).toHaveBeenCalledTimes(2)
})

it("exports a retained IM group snapshot only through its owning Bot and binding", async () => {
  const invoke = register()
  fixture.imGateway.binding.mockReturnValue({ binding: { botId: "a", kind: "group", state: "revoked" } })
  await expect(invoke("export-im", "a", "im-binding", "report.md")).resolves.toBe(true)
  expect(fixture.resolve).toHaveBeenCalledWith(imWorkspace, "report.md", { allowAbsolute: true })
  expect(fixture.exportCopy).toHaveBeenCalledWith(imWorkspace,
    imWorkspace + "/report.md", "/saved/report.md")
  await expect(invoke("export-im", "other", "im-binding", "report.md")).rejects.toThrow("会话")
  fixture.imGateway.binding.mockReturnValue({ binding: { botId: "a", kind: "dm" } })
  await expect(invoke("export-im", "a", "im-binding", "report.md")).rejects.toThrow("会话")
  expect(fixture.save).toHaveBeenCalledTimes(1)
})

it("rechecks IM ownership after the save dialog and keeps workspace containment", async () => {
  const invoke = register()
  fixture.imGateway.binding.mockReturnValue({ binding: { botId: "a", kind: "group" } })
  fixture.resolve.mockRejectedValueOnce(new Error("outside workspace"))
  await expect(invoke("export-im", "a", "im-binding", "/other/private.txt")).rejects.toThrow("outside workspace")
  expect(fixture.save).not.toHaveBeenCalled()
  fixture.save.mockImplementationOnce(async () => {
    fixture.imGateway.binding.mockReturnValue(null)
    return { canceled: false, filePath: "/saved/report.md" }
  })
  await expect(invoke("export-im", "a", "im-binding", "report.md")).rejects.toThrow("会话")
  expect(fixture.exportCopy).not.toHaveBeenCalled()
})

it("permits real IM work files while preserving the simulated-channel restriction", async () => {
  const invoke = register()
  fixture.getWork.mockReturnValue({ id: "work", botId: "a", threadId: "work-thread", source: { transport: "im" } })
  await expect(invoke("export", "a", "report.md", undefined, "work")).resolves.toBe(true)
  expect(fixture.prepare.mock.calls[0][2].source.transport).toBe("im")
  fixture.getWork.mockReturnValue({ id: "work", botId: "a", threadId: "work-thread", source: { transport: "mock" } })
  await expect(invoke("export", "a", "report.md", undefined, "work")).rejects.toThrow("模拟渠道")
  expect(fixture.save).toHaveBeenCalledTimes(1)
})

describe("Bot file IPC group scope", () => {
  it("lists and pages retained empty-group files without resolving a member or execution thread", async () => {
    const call = register()
    const workspace = groupWorkspace
    fixture.page.mockResolvedValueOnce({
      workspacePath: workspace,
      files: [{ path: "/report.md", is_dir: false }],
      done: false,
      continuation: "next-page"
    })
    const first = (await call("list-group", "g")) as {
      files: Array<{ path: string }>
      cursor: string
    }
    expect(first.files).toEqual([{ path: "/report.md", is_dir: false }])
    expect(JSON.parse(Buffer.from(first.cursor, "base64url").toString("utf8"))).toEqual({
      scanId: "scan",
      continuation: "next-page"
    })
    fixture.page.mockResolvedValueOnce({ workspacePath: workspace, files: [], done: true })
    expect(await call("list-group", "g", first.cursor)).toEqual({ files: [], cursor: null })
    expect(fixture.scan).toHaveBeenCalledExactlyOnceWith(1, workspace)
    expect(fixture.page).toHaveBeenLastCalledWith(1, "scan", "next-page")
    expect(fixture.getGroup).toHaveBeenCalledWith("g")
    expect(fixture.getGroupMember).not.toHaveBeenCalled()
    expect(fixture.getBot).not.toHaveBeenCalled()
    expect(fixture.prepare).not.toHaveBeenCalled()
    expect(fixture.initializeWorkThread).not.toHaveBeenCalled()
  })

  it("rejects invalid or unavailable groups before opening a file scan", async () => {
    const call = register()
    for (const id of [null, "../g", "/private/a", {}, ""])
      await expect(call("list-group", id)).rejects.toThrow()
    fixture.getGroup.mockImplementation(() => {
      throw new Error("Group unavailable")
    })
    await expect(call("list-group", "missing")).rejects.toThrow("Group unavailable")
    expect(fixture.scan).not.toHaveBeenCalled()
    expect(fixture.page).not.toHaveBeenCalled()
  })

  it.each(["/test-data/bots/workspaces/group-other", "/private/a"])(
    "rejects and cancels a group cursor whose scan belongs to %s",
    async (workspacePath) => {
      const call = register()
      const next = Buffer.from(
        JSON.stringify({ scanId: "other-scan", continuation: "next-page" })
      ).toString("base64url")
      fixture.page.mockResolvedValueOnce({
        workspacePath,
        files: [{ path: "/other-secret.md" }],
        done: false
      })
      await expect(call("list-group", "g", next)).rejects.toThrow()
      expect(fixture.scan).not.toHaveBeenCalled()
      expect(fixture.page).toHaveBeenCalledWith(1, "other-scan", "next-page")
      expect(fixture.cancel).toHaveBeenCalledWith(1, "other-scan")
    }
  )

  it.each(["opening the scan", "reading a page"])(
    "rejects and cancels a retained-group scan when the group is deleted while %s",
    async (phase) => {
      const call = register()
      const revoke = () =>
        fixture.getGroup.mockImplementation(() => {
          throw new Error("Group deleted during scan")
        })
      if (phase === "opening the scan")
        fixture.scan.mockImplementationOnce(async () => {
          revoke()
          return { scanId: "scan" }
        })
      else
        fixture.page.mockImplementationOnce(async () => {
          revoke()
          return {
            workspacePath: groupWorkspace,
            files: [{ path: "/report.md" }],
            done: false
          }
        })
      await expect(call("list-group", "g")).rejects.toThrow("Group deleted during scan")
      expect(fixture.cancel).toHaveBeenCalledWith(1, "scan")
    }
  )

  it("does not grant imports, composer attachments or sharing through empty-group read access", async () => {
    const call = register()
    fixture.page.mockResolvedValueOnce({
      workspacePath: groupWorkspace,
      files: [{ path: "/report.md" }],
      done: true
    })
    fixture.getGroupMember.mockImplementation(() => {
      throw new Error("Not a member")
    })
    await expect(call("list-group", "g")).resolves.toMatchObject({ cursor: null })
    const bytes = new TextEncoder().encode("synthetic").buffer
    await expect(call("import", "removed", "g")).rejects.toThrow("Not a member")
    await expect(call("attach", "removed", 1, 500, "g")).rejects.toThrow("Not a member")
    await expect(
      call("attach-bytes", "removed", [{ fileName: "report.md", bytes }], 500, "g")
    ).rejects.toThrow("Not a member")
    await expect(call("share", "removed", "report.md", "target", "g")).rejects.toThrow(
      "Not a member"
    )
    expect(fixture.open).not.toHaveBeenCalled()
    expect(fixture.destination).not.toHaveBeenCalled()
    expect(fixture.copy).not.toHaveBeenCalled()
    expect(fixture.copyBytes).not.toHaveBeenCalled()
  })

  it("retains private and independent-work list scopes without consulting group authority", async () => {
    const call = register()
    const work = { id: "w", botId: "a", threadId: "work-w" }
    fixture.getWork.mockReturnValue(work)
    fixture.prepare.mockImplementation((bot, _task, selectedWork) =>
      selectedWork ? "/independent-work" : `/private/${bot.id}`
    )
    for (const [workspacePath, workId] of [
      ["/private/a", undefined],
      ["/independent-work", "w"]
    ]) {
      fixture.page.mockResolvedValueOnce({ workspacePath, files: [], done: true })
      expect(await call("list", "a", undefined, undefined, workId)).toEqual({
        files: [],
        cursor: null
      })
      expect(fixture.scan).toHaveBeenCalledWith(1, workspacePath)
    }
    expect(fixture.getWork).toHaveBeenCalledWith("a", "w")
    expect(fixture.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a" }),
      { threadId: "work-w", origin: { kind: "user" } },
      work
    )
    expect(fixture.initializeWorkThread).toHaveBeenCalledExactlyOnceWith("a", "w")
    expect(fixture.getGroup).not.toHaveBeenCalled()
    expect(fixture.getGroupMember).not.toHaveBeenCalled()
    await expect(call("list", "a", undefined, "g", "w")).rejects.toThrow("不能混用")
  })

  it("resolves a retained group's root without member or execution-thread access", async () => {
    const call = register()
    expect(await call("group-workspace", "g")).toBe(groupWorkspace)
    expect(fixture.getGroup).toHaveBeenCalledWith("g")
    expect(fixture.getGroupMember).not.toHaveBeenCalled()
    expect(fixture.prepare).not.toHaveBeenCalled()
    await expect(call("group-workspace", "../g")).rejects.toThrow()
    fixture.getGroup.mockImplementation(() => {
      throw new Error("Group unavailable")
    })
    await expect(call("group-workspace", "g")).rejects.toThrow("Group unavailable")
  })
  it("exports retained group history with no remaining members without granting member operations", async () => {
    const call = register()
    fixture.getGroupMember.mockImplementation(() => {
      throw new Error("Not a member")
    })
    expect(await call("export-group", "g", "report.md")).toBe(true)
    expect(fixture.resolve).toHaveBeenCalledWith(
      groupWorkspace,
      "report.md",
      { allowAbsolute: true }
    )
    expect(fixture.exportCopy).toHaveBeenCalledWith(
      groupWorkspace,
      groupWorkspace + "/report.md",
      "/saved/report.md"
    )
    expect(fixture.getGroupMember).not.toHaveBeenCalled()
    expect(fixture.prepare).not.toHaveBeenCalled()
    await expect(call("import", "removed", "g")).rejects.toThrow("Not a member")
  })

  it("refuses group export after group deletion, including while a save dialog is open", async () => {
    const call = register()
    fixture.getGroup.mockImplementationOnce(() => {
      throw new Error("Group unavailable")
    })
    await expect(call("export-group", "g", "report.md")).rejects.toThrow("Group unavailable")
    expect(fixture.save).not.toHaveBeenCalled()
    fixture.save.mockImplementationOnce(async () => {
      fixture.getGroup.mockImplementation(() => {
        throw new Error("Group unavailable")
      })
      return { canceled: false, filePath: "/saved/report.md" }
    })
    await expect(call("export-group", "g", "report.md")).rejects.toThrow("Group unavailable")
    expect(fixture.exportCopy).not.toHaveBeenCalled()
  })

  it("keeps group history exports within the resolver boundary and supports cancelled saves", async () => {
    const call = register()
    fixture.resolve.mockRejectedValueOnce(new Error("Outside workspace"))
    await expect(call("export-group", "g", "/private/b/report.md")).rejects.toThrow(
      "Outside workspace"
    )
    expect(fixture.save).not.toHaveBeenCalled()
    fixture.save.mockResolvedValueOnce({ canceled: true })
    expect(await call("export-group", "g", "report.md")).toBe(false)
    expect(fixture.exportCopy).not.toHaveBeenCalled()
    await expect(call("export-group", "../g", "report.md")).rejects.toThrow()
  })

  it("binds picked and dropped composer attachments to the group and rejects membership changes before copying", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "bot-private-mixed-group-")))
    try {
      await useRealFileStorage()
      const groupRoot = join(dir, "group-workspace")
      await mkdir(groupRoot)
      fixture.prepare.mockReturnValue(groupRoot)
      fixture.dataRoot.mockReturnValue(dir)
      const source = join(dir, "notes.txt")
      await writeFile(source, "Recipient-only notes")
      fixture.open.mockResolvedValue({ canceled: false, filePaths: [source] })
      fixture.parse.mockImplementation(async ({ fileName, bytes }) => {
        expect(await readdir(groupRoot, { recursive: true })).toEqual([])
        return { filename: fileName, content: Buffer.from(bytes).toString(), mimeType: "text/plain",
          truncated: false, textSource: { firstAuthorOffset: 0 } }
      })
      const call = register()
      const picked = await call("attach", "a", 3, 500, "g") as FileAttachment[]
      const bytes = new TextEncoder().encode("Recipient-only table").buffer
      const dropped = await call("attach-bytes", "a", [
        { fileName: "photo.png", bytes: await pngBytes() }, { fileName: "table.docx", bytes },
        { fileName: "notes.txt", bytes }], 500, "g") as FileAttachment[]
      expect([...picked, ...dropped].every(f => f.filePath === "")).toBe(true)
      expect(picked[0].content).toBe("Recipient-only notes")
      expect(dropped.map(f => f.filename)).toEqual(["photo.png", "table.docx", "notes.txt"])
      expect(dropped[1].content).toBe("Recipient-only table")
      expect(await readdir(groupRoot, { recursive: true })).toEqual([])
      for (const [, group, , inputs] of fixture.retainImageSelection.mock.calls) {
        expect(group).toBe("g")
        for (const input of inputs) {
          expect(input.path.startsWith(join(dir, "bot-image-inputs"))).toBe(true)
          expect((await readFile(input.path)).length).toBeGreaterThan(0)
        }
      }
      expect(fixture.publishEditable).not.toHaveBeenCalled()
      const [shared] = await call("import", "a", "g") as string[]
      expect(await readFile(join(groupRoot, shared), "utf8")).toBe("Recipient-only notes")
      fixture.copy.mockClear()
      fixture.getGroupMember.mockImplementation(() => { throw new Error("Not a member") })
      await expect(call("attach", "a", 3, 500, "g")).rejects.toThrow("Not a member")
      expect(fixture.copy).not.toHaveBeenCalled()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it("enforces the composer capacity before copying any selected file", async () => {
    const call = register()
    fixture.open.mockResolvedValue({
      canceled: false,
      filePaths: ["/selected/a.txt", "/selected/b.txt"]
    })
    await expect(call("import", "a", undefined, 1)).rejects.toThrow("最多添加 1 个文件")
    expect(fixture.copy).not.toHaveBeenCalled()
    expect(fixture.open).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ title: "添加工作资料（最多 1 个文件）" })
    )
    fixture.open.mockClear()
    await expect(call("import", "a", undefined, 21)).rejects.toThrow("1 到 20")
    expect(fixture.open).not.toHaveBeenCalled()
  })
  it("retains the source and reuses bounded document extraction for a composer attachment", async () => {
    const call = register()
    const result = (await call("attach", "a", 3, 500)) as Array<{
      filename: string
      filePath: string
      content: string
      size: number
    }>
    expect(fixture.copy).toHaveBeenCalledWith(
      "/selected",
      "/selected/report.md",
      "/private/a/.staging/shared/copy.md",
      undefined,
      MAX_ATTACHMENT_DOCUMENT_BYTES, expect.any(Function)
    )
    expect(fixture.stableOpen).toHaveBeenCalledWith("/private/a/.staging", "/private/a/.staging/.bot-deliveries/hash/copy.md")
    expect(fixture.stableRead).toHaveBeenCalledWith(expect.anything(), MAX_ATTACHMENT_DOCUMENT_BYTES)
    expect(fixture.parse).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "bytes",
        fileName: "report.md",
        bytes: expect.any(ArrayBuffer)
      }),
      expect.any(Number),
      "bot-attachment:1"
    )
    expect(result[0]).toMatchObject({ filename: "report.md", filePath: "shared/copy.md", size: 12,
      botInputId: "input-11111111-1111-1111-1111-111111111111" })
    expect(result[0].content).toContain("# parsed report")
    expect(result[0].content.length).toBeLessThanOrEqual(500)
    expect(fixture.stableClose).toHaveBeenCalledTimes(2)
    expect(fixture.retainInputFile).toHaveBeenCalledWith("a", expect.objectContaining({
      filePath: "shared/copy.md"
    }), "/private/a/.bot-deliveries/hash/copy.md")
  })

  it("does not retain or parse a file rejected by the parser-size copy bound", async () => {
    const call = register()
    fixture.copy.mockImplementationOnce(async (_root, _source, _target, _signal, maxBytes) => {
      if (maxBytes === MAX_ATTACHMENT_DOCUMENT_BYTES) throw new Error("单个文件不能超过 50 MiB")
    })
    await expect(call("attach", "a", 1, 500)).rejects.toThrow("50 MiB")
    expect(fixture.snapshot).not.toHaveBeenCalled()
    expect(fixture.retainInputFile).not.toHaveBeenCalled()
    expect(fixture.parse).not.toHaveBeenCalled()
    await expect(call("import", "a")).resolves.toEqual(["shared/copy.md"])
    fixture.open.mockResolvedValue({ canceled: false, filePaths: ["/selected/archive.zip"] })
    await expect(call("attach", "a", 1, 500)).resolves.toHaveLength(1)
    expect(fixture.copy).toHaveBeenLastCalledWith("/selected", "/selected/archive.zip", "/private/a/.staging/shared/copy.md", undefined, MAX_ATTACHMENT_DOCUMENT_BYTES, expect.any(Function))
    expect(fixture.parse).toHaveBeenCalledWith(expect.objectContaining({ fileName: "archive.zip", chatFile: true }),
      expect.any(Number), "bot-attachment:1")
  })

  it("closes the stable file on parse failure and refuses a revoked Bot before returning attachment text", async () => {
    const call = register()
    fixture.parse.mockRejectedValueOnce(new Error("parse failed"))
    await expect(call("attach", "a", 3, 500)).rejects.toThrow("parse failed")
    expect(fixture.stableClose).toHaveBeenCalledTimes(2)
    fixture.parse.mockImplementationOnce(async () => {
      fixture.getBot.mockReturnValue({ id: "a", threadId: "private-a", archived: true })
      return { content: "text", size: 4, filename: "report.md", truncated: false }
    })
    await expect(call("attach", "a", 3, 500)).rejects.toThrow("归档")
    expect(fixture.stableClose).toHaveBeenCalledTimes(4)
    expect(fixture.retainInputFile).not.toHaveBeenCalled()
  })

  it("does not issue a reference when version retention fails, and leaves explicit library imports unchanged", async () => {
    const call = register()
    fixture.snapshot.mockRejectedValueOnce(new Error("version changed"))
    await expect(call("attach", "a", 1, 500)).rejects.toThrow("version changed")
    expect(fixture.retainInputFile).not.toHaveBeenCalled()
    expect(fixture.parse).not.toHaveBeenCalled()
    fixture.snapshot.mockClear()
    await expect(call("import", "a")).resolves.toEqual(["shared/copy.md"])
    expect(fixture.snapshot).not.toHaveBeenCalled()
    expect(fixture.retainInputFile).not.toHaveBeenCalled()
  })

  it("caps extracted text and rejects invalid character budgets before selecting files", async () => {
    const call = register()
    fixture.parse.mockResolvedValueOnce({
      filename: "report.md",
      filePath: "report.md",
      content: "x".repeat(1000),
      mimeType: "text/markdown",
      size: 1000,
      truncated: false
    })
    const result = (await call("attach", "a", 1, 100)) as Array<{
      content: string
      truncated: boolean
    }>
    expect(result[0].content).toHaveLength(100)
    expect(result[0].truncated).toBe(true)
    fixture.open.mockClear()
    await expect(call("attach", "a", 1, -1)).rejects.toThrow("字符预算")
    expect(fixture.open).not.toHaveBeenCalled()
  })

  it("retains dropped bytes in the Bot workspace without accepting renderer paths", async () => {
    const call = register()
    fixture.destination.mockResolvedValueOnce({
      id: "shared/raw.json",
      path: "/private/a/.staging/shared/raw.json"
    })
    const bytes = new TextEncoder().encode('{"synthetic":true}').buffer
    fixture.stableOpen.mockResolvedValueOnce({ ...picked, size: bytes.byteLength, handle: { close: fixture.stableClose } })
    const result = (await call(
      "attach-bytes",
      "a",
      [{ fileName: "raw.json", bytes }],
      500
    )) as Array<{
      filename: string
      filePath: string
      content: string
      size: number
    }>
    expect(fixture.copyBytes).toHaveBeenCalledWith("/private/a/.staging/shared/raw.json", bytes)
    expect(fixture.parse).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "bytes", fileName: "raw.json" }),
      expect.any(Number), "bot-attachment:1"
    )
    expect(result[0]).toMatchObject({
      filename: "raw.json",
      filePath: "shared/raw.json",
      size: bytes.byteLength
    })
    expect(result[0].content).toContain("shared/raw.json")
    expect(result[0].content).not.toContain(".bot-deliveries")
    await expect(
      call("attach-bytes", "a", [{ fileName: "bad.txt", bytes: "not-bytes" }], 500)
    ).rejects.toThrow("拖入文件")
    expect(fixture.copyBytes).toHaveBeenCalledTimes(1)
    for (const fileName of ["../other.txt", "C:\\other.txt", "bad\0name.txt"])
      await expect(call("attach-bytes", "a", [{ fileName, bytes }], 500)).rejects.toThrow(
        "拖入文件"
      )
    await expect(
      call(
        "attach-bytes",
        "a",
        Array.from({ length: MAX_ATTACHMENT_PICKER_FILES + 1 }, () => ({ fileName: "a.txt", bytes })),
        500
      )
    ).rejects.toThrow(`${MAX_ATTACHMENT_PICKER_FILES} 个文件`)
    expect(fixture.copyBytes).toHaveBeenCalledTimes(1)
  })

  it("keeps the existing sanitized basename for private drag extraction", async () => {
    const call = register()
    fixture.destination.mockResolvedValueOnce({ id: "shared/report.txt", path: "/private/a/.staging/shared/report.txt" })
    const result = await call("attach-bytes", "a", [{ fileName: "report.txt.", bytes: new TextEncoder().encode("text").buffer }], 500)
    expect(fixture.parse).toHaveBeenCalledWith(expect.objectContaining({ fileName: "report.txt" }), expect.any(Number), "bot-attachment:1")
    expect(result).toEqual([expect.objectContaining({ filename: "report.txt", filePath: "shared/report.txt" })])
    expect(fixture.retainInputFile).toHaveBeenCalledWith("a", expect.objectContaining({ filePath: "shared/report.txt" }), "/private/a/.bot-deliveries/hash/report.txt")
  })

  it("reuses bounded text extraction for dropped documents and refuses a Bot revoked during destination creation", async () => {
    const call = register()
    const bytes = new TextEncoder().encode("synthetic").buffer
    const result = (await call(
      "attach-bytes",
      "a",
      [{ fileName: "report.md", bytes }],
      500
    )) as Array<{ content: string; filePath: string }>
    expect(fixture.parse).toHaveBeenCalledWith(
      { kind: "bytes", fileName: "copy.md", bytes: expect.any(ArrayBuffer), chatFile: true },
      expect.any(Number),
      "bot-attachment:1"
    )
    expect(result[0].content).toContain("# parsed report")
    fixture.copyBytes.mockClear()
    fixture.destination.mockImplementationOnce(async () => {
      fixture.getBot.mockReturnValue({ id: "a", threadId: "private-a", archived: true })
      return { id: "shared/copy.md", path: "/private/a/shared/copy.md" }
    })
    await expect(
      call("attach-bytes", "a", [{ fileName: "report.md", bytes }], 500)
    ).rejects.toThrow("归档")
    expect(fixture.copyBytes).not.toHaveBeenCalled()
  })

  it("resolves preview paths through the workspace guard before opening a save dialog", async () => {
    const call = register()
    fixture.resolve.mockResolvedValueOnce("/group/report.md")
    await call("export", "a", "/group/report.md", "team")
    expect(fixture.resolve).toHaveBeenCalledWith("/group", "/group/report.md", {
      allowAbsolute: true
    })
    expect(fixture.exportCopy).toHaveBeenCalledWith("/group", "/group/report.md", "/saved/report.md")
    fixture.save.mockClear()
    fixture.exportCopy.mockClear()
    fixture.resolve.mockRejectedValueOnce(new Error("文件不在此 Bot 工作目录中"))
    await expect(call("export", "a", "/private/b/secret.md", "team")).rejects.toThrow("工作目录")
    expect(fixture.save).not.toHaveBeenCalled()
    expect(fixture.exportCopy).not.toHaveBeenCalled()
  })
  it("uses a validated group workspace for list/import/export and copies explicitly shared files into private storage", async () => {
    const call = register()
    await call("list", "a", undefined, "team")
    expect(fixture.getGroupMember).toHaveBeenCalledWith("team", "a")
    expect(fixture.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a" }),
      {
        threadId: "group-team-a",
        origin: { kind: "group", groupId: "team", messageId: "files" }
      },
      undefined
    )
    expect(fixture.scan).toHaveBeenCalledWith(1, "/group")
    await call("import", "a", "team")
    expect(fixture.copy).toHaveBeenCalledWith(
      "/selected",
      "/selected/report.md",
      "/group/shared/copy.md"
    )
    await call("export", "a", "report.md", "team")
    expect(fixture.exportCopy).toHaveBeenCalledWith("/group", "/group/report.md", "/saved/report.md")
    await call("share", "a", "report.md", "a", "team")
    expect(fixture.copy).toHaveBeenCalledWith(
      "/group",
      "/group/report.md",
      "/private/a/shared/copy.md"
    )
    await expect(call("share", "a", "report.md", "a")).rejects.toThrow("另一个")
  })

  it("rejects malformed group IDs, removed members and cross-workspace pagination", async () => {
    const call = register()
    for (const group of [null, "../team", {}, ""])
      await expect(call("list", "a", undefined, group)).rejects.toThrow()
    expect(fixture.scan).not.toHaveBeenCalled()
    fixture.getGroupMember.mockImplementationOnce(() => {
      throw new Error("成员已离开此群")
    })
    await expect(call("import", "a", "team")).rejects.toThrow("离开")
    expect(fixture.open).not.toHaveBeenCalled()
    fixture.page.mockResolvedValueOnce({ workspacePath: "/private/a", files: [], done: false })
    await expect(call("list", "a", undefined, "team")).rejects.toThrow("不属于")
    expect(fixture.cancel).toHaveBeenCalledWith(1, "scan")
  })

  it("revalidates membership after native dialogs before copying", async () => {
    const call = register()
    const revoke = () =>
      fixture.getGroupMember.mockImplementation(() => {
        throw new Error("群聊正在删除")
      })
    fixture.open.mockImplementationOnce(async () => {
      revoke()
      return { canceled: false, filePaths: ["/selected/report.md"] }
    })
    await expect(call("import", "a", "team")).rejects.toThrow("删除")
    expect(fixture.copy).not.toHaveBeenCalled()
    fixture.getGroupMember.mockImplementation((_group, id) => fixture.getBot(id))
    fixture.save.mockImplementationOnce(async () => {
      revoke()
      return { canceled: false, filePath: "/saved/report.md" }
    })
    await expect(call("export", "a", "report.md", "team")).rejects.toThrow("删除")
    expect(fixture.exportCopy).not.toHaveBeenCalled()
  })

  it("rejects a member removed while preparing the import destination", async () => {
    const call = register()
    fixture.destination.mockImplementationOnce(async () => {
      fixture.getGroupMember.mockImplementation(() => {
        throw new Error("成员已离开此群")
      })
      return { id: "shared/copy.md", path: "/group/shared/copy.md" }
    })
    await expect(call("import", "a", "team")).rejects.toThrow("离开")
    expect(fixture.copy).not.toHaveBeenCalled()
  })
})

it("exports only the receipt-selected snapshot from a private workspace and revalidates its bytes and source", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "im-shared-delivery-")))
  try {
    const bytes = "verified report", digest = createHash("sha256").update(bytes).digest("hex")
    const workspace = join(root, "private"), dir = join(workspace, ".bot-deliveries", digest)
    await mkdir(dir, { recursive: true })
    const path = join(dir, "report.md"), destination = join(root, "download.md")
    await writeFile(path, bytes)
    fixture.imDeliveredFile.mockImplementation((bot, group, receipt, source) => {
      if (bot !== "a" || group !== "group" || receipt !== "receipt" || source !== path) throw new Error("没有此交付记录")
      return { name: "report.md", size: bytes.length, filePath: join(workspace, "report.md"), attachmentPath: path }
    })
    const { openStableFileHandle } = await vi.importActual<typeof import("../services/stable-file-handle")>("../services/stable-file-handle")
    const { exportBotFile } = await vi.importActual<typeof import("../bots/file-copy")>("../bots/file-copy")
    fixture.stableOpen.mockImplementation(openStableFileHandle)
    fixture.exportCopy.mockImplementation(exportBotFile)
    fixture.save.mockResolvedValue({ canceled: false, filePath: destination })
    const invoke = register()
    await expect(invoke("export-im-delivery", "a", "group", "receipt", path)).resolves.toBe(true)
    expect(await readFile(destination, "utf8")).toBe(bytes)
    expect(fixture.imDeliveredFile).toHaveBeenCalledTimes(3)
    await expect(invoke("export-im-delivery", "a", "elsewhere", "receipt", path)).rejects.toThrow(/交付记录/)
    await expect(invoke("export-im-delivery", "a", "group", "receipt", join(workspace, "secret"))).rejects.toThrow(/交付记录/)
    await expect(register("subframe")("export-im-delivery", "a", "group", "receipt", path)).rejects.toThrow(/本机桌面/)
    await writeFile(path, "x".repeat(bytes.length))
    await expect(invoke("export-im-delivery", "a", "group", "receipt", path)).rejects.toThrow(/字节已变化/)
    expect(await readFile(destination, "utf8")).toBe(bytes)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it.each([
  ["large.docx", MAX_ATTACHMENT_DOCUMENT_BYTES, "50 MiB"],
  ["large.PNG", MAX_ATTACHMENT_IMAGE_BYTES, "20 MiB"]
] as const)("bounds %s at both picker and drop before staging", async (fileName, limit, message) => {
  const call = register()
  fixture.open.mockResolvedValue({ canceled: false, filePaths: ["/selected/" + fileName] })
  fixture.stableOpen.mockResolvedValue({ ...picked, size: limit + 1, handle: { close: fixture.stableClose } })
  await expect(call("attach", "a", 1, 96_000)).rejects.toThrow(message)
  await expect(call("attach-bytes", "a", [{ fileName, bytes: new ArrayBuffer(limit + 1) }], 96_000))
    .rejects.toThrow(message)
  expect(fixture.stableClose).toHaveBeenCalledOnce()
  expect(fixture.stableRead).not.toHaveBeenCalled()
  expect(fixture.copy).not.toHaveBeenCalled()
  expect(fixture.copyBytes).not.toHaveBeenCalled()
  expect(fixture.retainImageSelection).not.toHaveBeenCalled()
})

it("keeps the 50 MiB boundary and permits larger excerpts without changing library import limits", async () => {
  const call = register()
  const size = MAX_ATTACHMENT_DOCUMENT_BYTES
  fixture.stableOpen.mockResolvedValue({ ...picked, size, handle: { close: fixture.stableClose } })
  fixture.parse.mockResolvedValue({ truncated: true, content: "文".repeat(40_000), mimeType: "text/markdown" })
  const [file] = await call("attach", "a", 1, 96_000) as FileAttachment[]
  expect(file.content).toContain("文".repeat(40_000))
  expect(fixture.copy).toHaveBeenLastCalledWith("/selected", "/selected/report.md",
    "/private/a/.staging/shared/copy.md", undefined, size, expect.any(Function))
  await expect(call("attach", "a", 1, 96_001)).rejects.toThrow("预算")
  await call("import", "a")
  expect(fixture.copy).toHaveBeenLastCalledWith("/selected", "/selected/report.md", "/private/a/shared/copy.md")
})

it("rolls back a picker batch whose staged size grows beyond 100 MiB", async () => {
  fixture.open.mockResolvedValue({ canceled: false, filePaths: ["/selected/a.txt", "/selected/b.txt", "/selected/c.txt"] })
  const handle = { close: fixture.stableClose }
  fixture.stableOpen.mockResolvedValueOnce({ ...picked, size: 1, handle })
    .mockResolvedValueOnce({ ...picked, size: MAX_ATTACHMENT_DOCUMENT_BYTES, handle })
    .mockResolvedValueOnce({ ...picked, size: MAX_ATTACHMENT_DOCUMENT_BYTES - 1, handle })
    .mockResolvedValueOnce({ ...picked, size: 2, handle })
  await expect(register()("attach", "a", 3, 96_000)).rejects.toThrow("100 MiB")
  expect(fixture.publishEditable).not.toHaveBeenCalled()
  expect(fixture.publishSnapshot).not.toHaveBeenCalled()
  expect(fixture.retainImageSelection).not.toHaveBeenCalled()
})

it("rejects aggregate dropped source bytes before decoding, parsing or retaining any file", async () => {
  const bytes = new ArrayBuffer(MAX_ATTACHMENT_IMAGE_BYTES)
  await expect(register()("attach-bytes", "a", Array.from({ length: 7 }, (_, i) => ({
    fileName: `photo${i}.png`, bytes
  })), 0)).rejects.toThrow("100 MiB")
  expect(fixture.parse).not.toHaveBeenCalled()
  expect(fixture.copyBytes).not.toHaveBeenCalled()
  expect(fixture.retainImageSelection).not.toHaveBeenCalled()
})

it("checks selected source sizes before copying a batch and accepts the expanded attachment picker limit", async () => {
  fixture.open.mockResolvedValue({ canceled: false, filePaths: Array.from({ length: 7 }, (_, i) => `/selected/photo${i}.png`) })
  fixture.stableOpen.mockResolvedValue({ ...picked, size: MAX_ATTACHMENT_IMAGE_BYTES, handle: { close: fixture.stableClose } })
  await expect(register()("attach", "a", MAX_ATTACHMENT_PICKER_FILES, 0)).rejects.toThrow("100 MiB")
  expect(fixture.stableClose).toHaveBeenCalledTimes(6)
  expect(fixture.stableRead).not.toHaveBeenCalled()
  expect(fixture.copy).not.toHaveBeenCalled()
  expect(fixture.retainImageSelection).not.toHaveBeenCalled()
})

it.each(["bot-private", "bot-group", "bot-new"] as const)(
  "registers %s as a private deferred input without a parser, workspace copy or preflight", async entry => {
    const leases = await import("./thread-run-mutation-lock")
    const jobs = await import("../file-jobs")
    const recovery = await import("../bots/file-job-recovery")
    const storage = await import("../storage")
    const { botReaderOwner } = await import("../bots/attachment-delivery")
    const root = await mkdtemp(join(tmpdir(), "bot-deferred-job-"))
    const old = process.env.CMB_ATTACHMENT_ON_DEMAND
    const acquire = vi.spyOn(leases, "requireThreadMutationLease")
      .mockReturnValue({ threadId: "private-b" } as import("./thread-run-mutation-lock").ThreadMutationLease)
    const current = vi.spyOn(leases, "isThreadMutationLeaseCurrent").mockReturnValue(true)
    const user = vi.spyOn(storage, "getUserInfo").mockReturnValue(null)
    const capture = vi.spyOn(jobs, "registerBotFileJobAdapter")
    const inputId = "input-11111111-1111-1111-1111-111111111111"
    const prepare = vi.spyOn(recovery, "prepareBotFileJob")
      .mockImplementation(async (_token, storage, name, bytes) => ({
        inputId, size: bytes.byteLength, path: name, editableId: "", snapshot: join(storage, name),
        staging: "", publish: async check => check()
      }))
    try {
      process.env.CMB_ATTACHMENT_ON_DEMAND = "1"
      fixture.dataRoot.mockReturnValue(root)
      fixture.retainImageSelection.mockImplementation((_bot, _group, _work, inputs) =>
        inputs.map((input: { attachment: FileAttachment }) => ({ ...input.attachment, botInputId: inputId })))
      const invoke = register()
      const groupId = entry === "bot-group" ? "g" : undefined
      const threadId = groupId ? "group-g-b" : "private-b"
      const frame = {}
      const adapter = capture.mock.calls[0][0]({ kind: "bot", botId: "b", entry, fairText: true, groupId, threadId },
        { sender: { mainFrame: frame }, senderFrame: frame } as unknown as import("electron").IpcMainInvokeEvent)
      expect(adapter.deferDocuments).toBe(true)
      const add = async (filename: string, content: string) => {
        const bytes = new TextEncoder().encode(content)
        return adapter.run({ filename, bytes: bytes.buffer, maxLength: 100, jobToken: "job",
          fairText: true, selectionEntry: entry, assertCurrent: adapter.assertCurrent,
          signal: new AbortController().signal, item: { attachmentId: filename, attempt: 1,
            source: { kind: "bytes", filename, size: bytes.length } } })
      }
      for (const filename of ["a.txt", "b.docx", "c.pptx", "d.pdf", "e.xlsx", "noext"]) {
        const card = await add(filename, "PRIVATE")
        const readerId = filename === "b.docx" ? inputId + "\0word-images-3" : inputId
        expect(card).toMatchObject({ filename, size: 7, content: "", filePath: "", botDocumentVersion: 2,
          deferredDocument: true, botInlineReader: botReaderOwner()!(readerId), selectionEntry: entry,
          selection: { entry, text: "auto", figures: [] }, botInputId: inputId })
        expect(card.embeddedImageCount).toBeUndefined()
        expect(fixture.retainImageSelection.mock.calls.at(-1)![3][0].attachment.selection).toBeUndefined()
      }
      const info = await add("dump.bin", "PRIVATE")
      expect(info).toMatchObject({ fileInfoOnly: true, size: 7, filePath: "" })
      expect(info).not.toHaveProperty("deferredDocument")
      expect(prepare.mock.calls.at(-1)![3].byteLength).toBe(0)
      for (const [, storage, , , options] of prepare.mock.calls) {
        expect(storage).toBe(join(await realpath(root), "bot-image-inputs"))
        expect(options).toEqual({ privateInput: true, editable: false })
      }
      if (entry === "bot-private") {
        await expect(invoke("attach-workspace", "b", threadId, "dir/note.txt", 0, undefined, true))
          .resolves.toMatchObject({ deferredDocument: true, chars: 0, size: 12 })
        expect(fixture.stableRead).not.toHaveBeenCalled()
      }
      expect(fixture.parse).not.toHaveBeenCalled()
      expect(fixture.copy).not.toHaveBeenCalled()
      process.env.CMB_ATTACHMENT_ON_DEMAND = "0"
      expect(() => adapter.assertCurrent()).toThrow("授权已变化")
    } finally {
      if (old === undefined) delete process.env.CMB_ATTACHMENT_ON_DEMAND
      else process.env.CMB_ATTACHMENT_ON_DEMAND = old
      acquire.mockRestore()
      current.mockRestore()
      user.mockRestore()
      capture.mockRestore()
      prepare.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  }
)

it.each([true, false])("checks protected Bot workspace sources at the actual read (inspect=%s)", async inspect => {
  const leases = await import("./thread-run-mutation-lock")
  const acquire = vi.spyOn(leases, "requireThreadMutationLease")
    .mockReturnValue({ threadId: "private-b" } as import("./thread-run-mutation-lock").ThreadMutationLease)
  const current = vi.spyOn(leases, "isThreadMutationLeaseCurrent").mockReturnValue(true)
  const lock = vi.spyOn(leases, "withThreadMutationLeaseLock")
    .mockImplementation(async (_lease, operation) => operation({} as Parameters<typeof operation>[0]))
  try {
    const invoke = register()
    for (const name of [".ssh/avatar.png", "avatar.png"]) {
      fixture.stableOpen.mockResolvedValueOnce({ ...picked, size: 12, handle: { close: fixture.stableClose },
        filePath: name.startsWith(".") ? "/private/b/avatar.png" : "/private/b/.aws/avatar.png" })
      await expect(invoke("attach-workspace", "b", "private-b", name, 24_000, undefined, inspect))
        .rejects.toThrow("受保护")
    }
    expect(fixture.stableRead).not.toHaveBeenCalled()
    expect(fixture.parse).not.toHaveBeenCalled()
  } finally {
    acquire.mockRestore()
    current.mockRestore()
    lock.mockRestore()
  }
})

it("refuses an over-budget Bot workspace mention before reading any document bytes", async () => {
  const leases = await import("./thread-run-mutation-lock")
  const acquire = vi.spyOn(leases, "requireThreadMutationLease")
    .mockReturnValue({ threadId: "private-b" } as import("./thread-run-mutation-lock").ThreadMutationLease)
  const current = vi.spyOn(leases, "isThreadMutationLeaseCurrent").mockReturnValue(true)
  try {
    await expect(register()("attach-workspace", "b", "private-b", "extra.docx", 24_000, undefined,
      true, 100 * 1024 * 1024 - 11)).rejects.toThrow("100 MiB")
  } finally {
    acquire.mockRestore()
    current.mockRestore()
  }
  expect(fixture.stableRead).not.toHaveBeenCalled()
  expect(fixture.stableClose).toHaveBeenCalledOnce()
})

it("classifies desktop replacement picks before publishing a workspace copy or issuing a tool path", async () => {
  await useRealFileStorage()
  const dir = await realpath(await mkdtemp(join(tmpdir(), "bot-chat-replacement-")))
  try {
    const workspace = join(dir, "workspace")
    await mkdir(workspace)
    fixture.prepare.mockReturnValue(workspace)
    fixture.dataRoot.mockReturnValue(dir)
    const { parseFileBytes } = await import("../file-parser")
    fixture.parse.mockImplementation(async (source, limit, _key, images) =>
      parseFileBytes(source.fileName, source.bytes, limit, images, false, undefined, source))
    const pick = async (name: string, body: string | Buffer) => {
      const path = join(dir, name)
      await writeFile(path, body)
      fixture.open.mockResolvedValue({ canceled: false, filePaths: [path] })
      return await register()("attach", "a", 1, 500) as FileAttachment[]
    }
    const [pdf] = await pick("archive.pdf", "%PDF-1.7 SECRET")
    expect(pdf).toMatchObject({ fileInfoOnly: true, content: "", filePath: "" })
    expect(fixture.retainImageSelection.mock.calls.at(-1)?.[3][0].path).toContain("bot-image-inputs")
    expect(fixture.publishEditable).not.toHaveBeenCalled()
    const { visualPdf } = await import("../../../tests/support/document-attachment-fixtures.mjs")
    const [readable] = await pick("archive.pdf", visualPdf())
    expect(readable).toMatchObject({ filePath: "", embeddedImageCount: 1, embeddedImageSources: [0] })
    expect(readable.content).toContain("D3_PAGE_1")
    expect(readable.content).not.toContain(dir)
    expect(fixture.retainImageSelection.mock.calls.at(-1)?.[3][0].path).toContain("bot-image-inputs")
    for (const name of ["bad.html", "bad.xls"]) {
      await expect(pick(name, "%PDF-1.7 SECRET")).rejects.toThrow("扩展名")
    }
    expect(fixture.publishEditable).not.toHaveBeenCalled()
    const [code] = await pick("source.ts", "const test = 3")
    expect(code.content).toContain("const test = 3")
  } finally { await rm(dir, { recursive: true, force: true }) }
})
