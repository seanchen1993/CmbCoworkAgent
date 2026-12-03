import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { copyFile } from "node:fs/promises"
import { promises as nativeFs } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { transformSync } from "esbuild"
import { HumanMessage } from "@langchain/core/messages"
import sharp from "sharp"
import { buildAttachmentMessageParts } from "../shared/attachment-message-parts"
import { checkpointDesktopImageMessageIds, checkpointHasChatImages,
  mergeCheckpointAuthorityTranscriptMessages } from "../shared/checkpoint-transcript"
import { threadIncarnationKey } from "../shared/thread-incarnation"
import { materializeChatImages } from "./agent/chat-image-middleware"
import { captureThreadIncarnation } from "./services/thread-incarnation"
import {
  abandonOldWorkspaceChatImages,
  approveChatImages,
  beginChatImageSubmission,
  bindBotChatImages,
  bindChatImages,
  boundChatImageReceipt,
  boundChatImages,
  copyBoundChatImages,
  captureDesktopImageAccess,
  getChatImageHistoryProjections,
  getChatImageSubmissionStatus,
  hasReadableDesktopChatImages,
  settleContinuedChatImageSubmission,
  trackContinuedChatImageSubmission,
  discardChatDraftImage,
  pinQueuedChatImages,
  readChatImage,
  readMessageChatImages,
  stageChatImage,
  holdBotImageStage,
  sweepChatImageStorage,
  unpinQueuedChatImages
} from "./chat-images"
import * as db from "./db"
import * as routes from "./thread-storage/routes"
import * as ownerProjection from "./thread-storage/owner-projection"
import { imageDirectoryName } from "./thread-storage/image-scope"
import { scanStorageTree } from "./storage-migration/filesystem"
import { validateDataFiles } from "./storage-migration/validate"
import { captureOrdinaryImageDraft } from "./workspace-chat-image"
import { normalizeGitWorkspacePathKey } from "../shared/workspace-path"
import { runFrozenImageOutbox } from "../renderer/src/lib/image-outbox"
import { readQueuedMessages } from "../renderer/src/lib/queued-message-recovery"
import type { QueuedMessage } from "../renderer/src/types"
import { randomUUID } from "node:crypto"

const state = vi.hoisted(() => ({ path: "" }))
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return { ...fs, copyFile: vi.fn(fs.copyFile) }
})
vi.mock("./storage", async importOriginal => ({
  ...(await importOriginal<typeof import("./storage")>()),
  getDbPath: () => state.path,
  getMemorySessionOptInMigrationState: () => ({ migrated: true }),
  markMemorySessionOptInMigrated: vi.fn()
}))
vi.mock("./chat-image-worker?nodeWorker", () => ({
  default(options: WorkerOptions) {
    const file = fileURLToPath(new URL("./chat-image-worker.ts", import.meta.url))
    const code = transformSync(readFileSync(file, "utf8"), { loader: "ts", format: "cjs" }).code
    const load = 'require("module").createRequire(' + JSON.stringify(file) + ')'
    return new Worker("(function(require) {" + code + "})(" + load + ")", { ...options, eval: true })
  }
}))

let directory = ""
beforeAll(async () => {
  // Windows runners may expose TEMP through an 8.3 alias. The migration verifies physical paths.
  directory = await nativeFs.realpath(await nativeFs.mkdtemp(join(tmpdir(), "chat-image-test-")))
  state.path = join(directory, "threads.sqlite")
  vi.stubEnv("CMB_COWORK_AGENT_HOME", directory)
  await db.initializeDatabase()
  for (const id of ["parent", "child", "other"]) db.createThread(id)
})
afterAll(async () => {
  await db.closeDatabase()
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})

describe("chat image input", () => {
  it("reads retained images and routes new images and GC to the owning library", async () => {
    const id = "selective-images"
    db.createThread(id)
    const source = await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).png().toBuffer()
    const stage = (name: string) => stageChatImage(id, name, Uint8Array.from(source).buffer, { draftWorkspace: directory })
    const ref = (await stage("old.png")).image!.id
    const suffix = join("chat-images", imageDirectoryName(id, db.getThreadCore(id)!))
    const external = join(directory, "image-library")
    const old = join(directory, suffix)
    const dest = join(external, suffix)
    await nativeFs.mkdir(join(external, "chat-images"), { recursive: true })
    await nativeFs.cp(old, dest, { recursive: true })
    const route = vi.spyOn(routes, "threadStorageRoot").mockImplementation((base, owner) => owner === id ? external : base)
    const assigned = vi.spyOn(routes, "threadStorageAssignedRoot").mockImplementation((base, owner) => owner === id ? external : base)
    const online = vi.spyOn(routes, "threadStorageRoots").mockReturnValue([directory, external])
    const validate = vi.spyOn(routes, "validateThreadStorageRoot").mockReturnValue(undefined)
    try {
      const next = (await stage("new.png")).image!.id
      await expect(readChatImage(id, ref)).resolves.toHaveProperty("image_url.url")
      await expect(nativeFs.stat(join(old, next + ".webp"))).rejects.toMatchObject({ code: "ENOENT" })
      const orphan = randomUUID() + ".webp"
      await Promise.all([old, dest].map(folder => nativeFs.writeFile(join(folder, orphan), "orphan")))
      await sweepChatImageStorage()
      await expect(nativeFs.stat(join(dest, orphan))).rejects.toMatchObject({ code: "ENOENT" })
      await expect(nativeFs.readFile(join(old, orphan), "utf8")).resolves.toBe("orphan")
      route.mockImplementation((base, owner) => {
        if (owner === id) throw new Error("offline")
        return base
      })
      online.mockReturnValue([directory])
      await expect(stage("offline.png")).rejects.toThrow("offline")
      await expect(readChatImage(id, ref)).rejects.toThrow("offline")
      await sweepChatImageStorage()
      route.mockImplementation((base, owner) => owner === id ? external : base)
      await expect(readChatImage(id, next)).resolves.toHaveProperty("image_url.url")
    } finally {
      route.mockRestore()
      assigned.mockRestore()
      online.mockRestore()
      validate.mockRestore()
    }
  })

  it("sweeps two volumes with one compact projection and rechecks writes and volume identity before deletion", async () => {
    const library = join(directory, "sweep-library")
    const dbPath = state.path
    const writer = db.getDb()
    const id = randomUUID()
    const future = randomUUID()
    const created = Date.now()
    const metadata = JSON.stringify({ cmb_thread_incarnation: randomUUID() })
    const futureScope = imageDirectoryName(future, { created_at: created, metadata })
    const futureDir = join(library, "chat-images", futureScope)
    const orphanDir = join(directory, "chat-images", "c".repeat(64))
    const pin = randomUUID()
    const unavailable = join(library, "chat-images", "e".repeat(64))
    const livePath = join(futureDir, pin + ".webp")
    const orphanPath = join(orphanDir, "gc-test")
    const unverifiedPath = join(unavailable, "on-replacement-volume")
    for (const folder of [futureDir, orphanDir, unavailable]) await nativeFs.mkdir(folder, { recursive: true })
    for (const file of [livePath, orphanPath, unverifiedPath]) await nativeFs.writeFile(file, "retained")
    db.createThread(id, { llmFileHistory: { entry: "x".repeat(8 * 1024 * 1024) } })
    const read = ownerProjection.readOwnerRows
    const projection = vi.spyOn(ownerProjection, "readOwnerRows")
    const query = vi.spyOn(writer, "exec")
    const online = vi.spyOn(routes, "threadStorageRoots").mockReturnValue([directory, library])
    const assigned = vi.spyOn(routes, "threadStorageAssignedRoot").mockImplementation((primary, thread) =>
      thread === future ? library : primary)
    const validate = vi.spyOn(routes, "validateThreadStorageRoot").mockReturnValue(undefined)
    try {
      // The new row adopts its already-existing directory while the first worker's
      // snapshot is in flight. It must not be removed as an unknown folder.
      let projectedBytes = 0
      projection.mockImplementationOnce(async (path, options) => {
        const rows = await read(path, options)
        projectedBytes = Buffer.byteLength(JSON.stringify(rows))
        writer.run("INSERT INTO threads(thread_id,created_at,updated_at,metadata,status) VALUES(?,?,?,?,'idle')",
          [future, created, created, metadata])
        writer.run("INSERT INTO chat_image_input_owners VALUES(?,?,?,?)", [future, "", pin, directory])
        return rows
      })
      await sweepChatImageStorage()
      expect(projection).toHaveBeenCalledTimes(1)
      expect(projection).toHaveBeenCalledWith(dbPath, { includeTitle: false })
      expect(projectedBytes).toBeLessThan(16 * 1024)
      expect(query.mock.calls.some(([sql]) => /created_at,\s*metadata\s+FROM threads/i.test(sql))).toBe(false)
      expect(await nativeFs.readFile(livePath, "utf8")).toBe("retained")
      expect(await nativeFs.readFile(orphanPath, "utf8")).toBe("retained")

      validate.mockImplementation(() => { throw new Error("volume replaced") })
      await expect(sweepChatImageStorage()).rejects.toThrow("volume replaced")
      expect(await nativeFs.readFile(unverifiedPath, "utf8")).toBe("retained")
      // The library token still matches if the chat-images subdirectory itself is
      // replaced. Never remove a same-named folder from the replacement.
      const imageRoot = join(library, "chat-images")
      const original = join(library, "captured-image-root")
      projection.mockImplementationOnce(async (path, options) => {
        const rows = await read(path, options)
        await nativeFs.rename(imageRoot, original)
        for (const folder of [unavailable, futureDir]) await nativeFs.mkdir(folder, { recursive: true })
        await nativeFs.writeFile(unverifiedPath, "other folder")
        return rows
      })
      validate.mockReturnValue(undefined)
      await expect(sweepChatImageStorage()).rejects.toThrow("图片目录已改变")
      expect(await nativeFs.readFile(unverifiedPath, "utf8")).toBe("other folder")
      await nativeFs.rm(imageRoot, { recursive: true })
      await nativeFs.rename(original, imageRoot)
      await sweepChatImageStorage()
      expect(await nativeFs.readFile(livePath, "utf8")).toBe("retained")
      await expect(nativeFs.stat(orphanPath)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(nativeFs.stat(unverifiedPath)).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      validate.mockRestore()
      assigned.mockRestore()
      online.mockRestore()
      query.mockRestore()
      projection.mockRestore()
      db.deleteThread(id)
      db.deleteThread(future)
    }
  }, 60_000)

  it.skipIf(process.platform !== "win32")(
    "drains a renderer outbox against the moved SQLite receipt and image pin exactly once",
    async () => {
      const source = join(directory, "source"),
        target = join(directory, "moved")
      const workspace = join(source, "project-workspaces", "chat"),
        active = join(target, "project-workspaces", "chat")
      const originalDb = state.path
      const threadId = "moved-outbox"
      const filename = "cmbcoworkagent.sqlite"
      await db.closeDatabase()
      try {
        await nativeFs.mkdir(workspace, { recursive: true })
        vi.stubEnv("CMB_COWORK_AGENT_HOME", source)
        state.path = join(source, filename)
        await db.initializeDatabase()
        db.createThread(threadId, { workspacePath: workspace })
        const incarnation = threadIncarnationKey(
          captureThreadIncarnation(db.getThreadCore(threadId)!)
        )
        const pixels = await sharp({
          create: { width: 3, height: 3, channels: 3, background: "blue" }
        })
          .png()
          .toBuffer()
        const parked: QueuedMessage[] = []
        for (const accepted of [false, true]) {
          const id = randomUUID()
          const image = (
            await stageChatImage(threadId, "chart.png", Uint8Array.from(pixels).buffer, {
              draftWorkspace: normalizeGitWorkspacePathKey(workspace)
            })
          ).image!
          const refs = [{ id: image.id, slot: 0, filename: image.filename }]
          const frozen = {
            message: "User's literal original path: " + workspace,
            mode: "normal" as const,
            modelId: "vision"
          }
          pinQueuedChatImages(threadId, workspace, id, [image.id])
          parked.push({
            id,
            text: frozen.message,
            contextLabel: "requirement-workbench",
            chatImages: refs,
            created_at: new Date(),
            updated_at: new Date(),
            imageDelivery: { workspacePath: workspace, incarnation, source: "", frozen }
          })
          if (accepted) {
            const initial = beginChatImageSubmission({
              threadId,
              userMessageId: id,
              message: frozen.message,
              modelId: frozen.modelId,
              agentMode: frozen.mode,
              chatImages: refs
            })
            if (!initial || !("owner" in initial)) throw new Error("missing original submission")
            initial.owner.accept(frozen.message, refs)
            initial.owner.release()
          }
        }
        const serialized = JSON.stringify(parked)
        await db.closeDatabase()
        const tree = await scanStorageTree(source)
        await nativeFs.cp(source, target, { recursive: true })
        await validateDataFiles(source, target, target, tree)
        await nativeFs.rename(source, source + "-offline")
        vi.stubEnv("CMB_COWORK_AGENT_HOME", target)
        state.path = join(target, filename)
        await db.initializeDatabase()
        let graphStarts = 0
        const recovered = readQueuedMessages(
          serialized,
          [{ source, target }],
          true
        )
        for (const entry of recovered) {
          expect(entry.contextLabel).toBe("requirement-workbench")
          const delivery = entry.imageDelivery!
          expect(delivery.workspacePath).toBe(active)
          expect(() => captureOrdinaryImageDraft(threadId, workspace, () => {})).toThrow()
          const scope = captureOrdinaryImageDraft(threadId, delivery.workspacePath, () => {})
          expect(threadIncarnationKey(scope.identity)).toBe(delivery.incarnation)
          const status = async () => getChatImageSubmissionStatus(threadId, entry.id)
          expect(await status()).toBe(graphStarts === 0 ? "missing" : "accepted")
          const finish = vi.fn()
          const operations = {
            status,
            finish,
            send: async (frozen: NonNullable<typeof delivery.frozen>, id: string) => {
              const input = {
                threadId,
                userMessageId: id,
                message: frozen.message,
                agentMode: frozen.mode,
                modelId: frozen.modelId,
                chatImages: entry.chatImages
              }
              if ((await status()) === "accepted")
                expect(() => beginChatImageSubmission({ ...input, message: "edited" })).toThrow(
                  "不同内容"
                )
              const result = beginChatImageSubmission(input)
              if (!result || !("owner" in result)) throw new Error("missing recovered submission")
              expect(Boolean(result.owner.recovered)).toBe(graphStarts === 1)
              result.owner.accept(frozen.message, entry.chatImages!)
              result.owner.start()
              graphStarts++
              result.owner.finish("success")
              result.owner.release()
            }
          }
          expect(await runFrozenImageOutbox(entry, operations)).toBe("succeeded")
          expect(await runFrozenImageOutbox(entry, operations)).toBe("succeeded")
          expect(await readMessageChatImages(threadId, entry.id, () => {})).toHaveLength(1)
        }
        expect(graphStarts).toBe(2)
      } finally {
        await db.closeDatabase()
        state.path = originalDb
        vi.stubEnv("CMB_COWORK_AGENT_HOME", directory)
        await db.initializeDatabase()
      }
    },
    60_000
  )
  const request = {
    threadId: "parent",
    userMessageId: "deduplicated",
    message: "original attachment prompt",
    modelId: "vision",
    chatImages: [{ id: "2a1f79f4-dbf8-40a0-bc67-59f219b8bfe0", filename: "report.png", slot: 0 }]
  }

  function makeClaim(messageId: string) {
    db.getDb().run("INSERT OR IGNORE INTO chat_image_input_owners VALUES (?, '', ?, '')",
      ["parent", request.chatImages[0].id])
    const input = { ...request, userMessageId: messageId }
    const first = beginChatImageSubmission(input)
    if (!first || !("owner" in first)) throw new Error("missing original claim")
    return { input, owner: first.owner }
  }

  it("previews only approved message images in slot order and rechecks their owner after reading", async () => {
    const threadId = "sent-image-preview"
    db.createThread(threadId)
    const pixels = await sharp({ create: { width: 4, height: 2, channels: 3, background: "blue" } }).png().toBuffer()
    const refs = await Promise.all(["diagram.png", "report.docx 图 1"].map(async (filename, slot) => {
      const file = await stageChatImage(threadId, "input.png", Uint8Array.from(pixels).buffer)
      return { id: file.image!.id, filename, slot }
    }))
    const read = (id: string) => readMessageChatImages(threadId, id, () => {})
    expect(await read("unsubmitted")).toEqual([])
    bindChatImages(threadId, "sent", "original", refs, [...refs].reverse())
    const images = await read("sent")
    expect(images.map(image => image.filename)).toEqual(refs.map(ref => ref.filename))
    expect(images.every(image => image.url.startsWith("data:image/webp;base64,"))).toBe(true)
    expect(await readMessageChatImages("other", "sent", () => {})).toEqual([])
    bindBotChatImages(threadId, "bot-sent", "original", "prepared", refs)
    expect(await read("bot-sent")).toEqual([])
    let checked = false
    await expect(readMessageChatImages(threadId, "sent", () => {
      if (checked) throw new Error("会话已变更")
      checked = true
    })).rejects.toThrow("会话已变更")
  })

  it("retains the sent image hint when a checkpoint races the durable or live user row", () => {
    const message = { id: "image-row", role: "user", content: "Compare both figures" }
    const withImages = { ...message, hasChatImages: true as const }
    expect(mergeCheckpointAuthorityTranscriptMessages([message], [withImages])[0])
      .toMatchObject(withImages)
    expect(mergeCheckpointAuthorityTranscriptMessages([withImages], [message])[0])
      .toMatchObject(withImages)
  })

  it("claims an accepted but unstarted message once and recovers even an empty image manifest", async () => {
    const { input, owner } = makeClaim(request.userMessageId)
    const concurrent = beginChatImageSubmission({ ...input, streamRequestId: "second-listener" })
    if (!concurrent || !("replay" in concurrent)) throw new Error("duplicate admitted")
    expect(() => beginChatImageSubmission({ ...input, modelId: "other" })).toThrow("不同内容")
    owner.beginHook()
    owner.accept("edited text without the attachment", [])
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("pending")
    owner.release() // No graph start or terminal marker before process exit.
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("accepted")
    const expected = { submissionId: input.userMessageId, images: [], preparedText: "edited text without the attachment" }
    expect(await concurrent.replay).toEqual(expected)
    db.upsertThreadMessages("parent", [
      { id: input.userMessageId, role: "user", content: input.message, created_at: new Date(1) }
    ])
    expect(db.replaceThreadMessageId("parent", input.userMessageId, "renamed", "user")).toBe(true)
    const retry = beginChatImageSubmission(input)
    if (!retry || !("owner" in retry)) throw new Error("accepted input was lost")
    expect(retry.owner.recovered).toEqual(expected)
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("pending")
    expect(beginChatImageSubmission(input)).toHaveProperty("replay")
    retry.owner.start()
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("running")
    retry.owner.finish("success")
    retry.owner.release()
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("succeeded")
    expect(beginChatImageSubmission(input)).toHaveProperty("replay")
    expect(() => beginChatImageSubmission({ ...input, chatImages: [] })).toThrow("不同内容")
    await copyBoundChatImages("parent", "child", "renamed")
    expect(getChatImageHistoryProjections("child", ["renamed"]).get("renamed"))
      .toMatchObject({ images: [], preparedText: expected.preparedText })
  })

  it("omits unknown Hook input and rejects replay of rejected and failed messages", async () => {
    const abandoned = makeClaim("hook-crashed")
    abandoned.owner.beginHook()
    expect(getChatImageSubmissionStatus("parent", "hook-crashed")).toBe("pending")
    abandoned.owner.release()
    expect(getChatImageSubmissionStatus("parent", "hook-crashed")).toBe("unknown")
    expect(beginChatImageSubmission(abandoned.input)).toHaveProperty("replay")
    expect(getChatImageHistoryProjections("parent", ["hook-crashed"]).get("hook-crashed")).toBeNull()
    await copyBoundChatImages("parent", "child", "hook-crashed")
    expect(getChatImageHistoryProjections("child", ["hook-crashed"]).get("hook-crashed")).toBeNull()

    const rejected = makeClaim("rejected")
    rejected.owner.beginHook()
    rejected.owner.reject()
    rejected.owner.release()
    expect(boundChatImageReceipt("parent", "rejected")).toBeUndefined()
    expect(getChatImageSubmissionStatus("parent", "rejected")).toBe("rejected")
    expect(beginChatImageSubmission(rejected.input)).toHaveProperty("replay")
    expect(() => beginChatImageSubmission({ ...rejected.input, message: "corrected" })).toThrow("不同内容")

    const failed = makeClaim("failed")
    failed.owner.accept("approved", [])
    failed.owner.start()
    failed.owner.finish("error")
    failed.owner.release()
    expect(getChatImageSubmissionStatus("parent", "failed")).toBe("failed")
    expect(beginChatImageSubmission(failed.input)).toHaveProperty("replay")
  })

  it("requires checkpoint continuation once graph execution may have started", () => {
    const { input, owner } = makeClaim("crashed-running")
    owner.accept("approved", [])
    owner.start()
    owner.finish("unknown")
    owner.release()
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("unknown")
    expect(beginChatImageSubmission(input)).toHaveProperty("replay")
    settleContinuedChatImageSubmission("parent", "another-origin", "success")
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("unknown")
    settleContinuedChatImageSubmission("parent", input.userMessageId, "success")
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("succeeded")
  })

  it("distinguishes a suspended checkpoint from an unknown receipt and tracks its resumed run", () => {
    const { input, owner } = makeClaim("suspended-image")
    owner.accept("approved", input.chatImages)
    owner.start()
    owner.finish("awaiting")
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("running")
    owner.release()
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("awaiting")
    expect(beginChatImageSubmission(input)).toHaveProperty("replay")
    expect(boundChatImages("parent", input.userMessageId)).toEqual(input.chatImages)
    const first = trackContinuedChatImageSubmission("parent", input.userMessageId)!
    const current = trackContinuedChatImageSubmission("parent", input.userMessageId)!
    first()
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("running")
    settleContinuedChatImageSubmission("parent", input.userMessageId, "awaiting")
    current()
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("awaiting")
    settleContinuedChatImageSubmission("parent", input.userMessageId, "success")
    expect(getChatImageSubmissionStatus("parent", input.userMessageId)).toBe("succeeded")
  })

  it("retires an explicitly stopped receipt while preserving already admitted history", () => {
    const pending = makeClaim("8a4fac84-238e-4ae6-9602-2ef9c76dbddf")
    pinQueuedChatImages("parent", null, pending.input.userMessageId, [request.chatImages[0].id])
    pending.owner.beginHook()
    pending.owner.finish("cancelled")
    pending.owner.release()
    expect(getChatImageSubmissionStatus("parent", pending.input.userMessageId)).toBe("cancelled")
    expect(beginChatImageSubmission(pending.input)).toHaveProperty("replay")
    expect(boundChatImageReceipt("parent", pending.input.userMessageId)).toBeUndefined()
    expect(db.getDb().exec("SELECT 1 FROM chat_image_input_owners WHERE thread_id=? AND message_id=?",
      ["parent", pending.input.userMessageId])[0]?.values ?? []).toHaveLength(0)

    const running = makeClaim("stopped-with-approved-images")
    running.owner.accept("approved", request.chatImages)
    running.owner.start()
    running.owner.finish("cancelled")
    running.owner.finish("success")
    running.owner.release()
    expect(getChatImageSubmissionStatus("parent", running.input.userMessageId)).toBe("cancelled")
    expect(boundChatImages("parent", running.input.userMessageId)).toEqual(request.chatImages)
  })

  it("abandons only a stale workspace pin within the same thread incarnation", async () => {
    const threadId = "old-workspace-pin"
    const messageId = "5e536791-5ba3-4aa6-b342-6e50d44729ad"
    const otherId = "ab7fe509-70c7-45a3-a320-87cb76038c1f"
    db.createThread(threadId, { workspacePath: "/first" })
    const incarnation = threadIncarnationKey(captureThreadIncarnation(db.getThreadCore(threadId)!))
    const bytes = await sharp({ create: { width: 3, height: 3, channels: 3, background: "blue" } }).png().toBuffer()
    const staged = await stageChatImage(threadId, "report.png", Uint8Array.from(bytes).buffer, { draftWorkspace: "/first" })
    const assetId = staged.image!.id
    const submission = { ...request, threadId, userMessageId: otherId,
      chatImages: [{ ...request.chatImages[0], id: assetId }] }
    pinQueuedChatImages(threadId, "/first", messageId, [assetId])
    await discardChatDraftImage(threadId, "/first", assetId)
    await expect(abandonOldWorkspaceChatImages(threadId, "/first", incarnation, messageId)).rejects.toThrow("当前工作区")

    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/second" }) })
    db.getDb().run("INSERT INTO chat_image_input_owners VALUES (?, '', ?, ?)", [threadId, assetId, "/second"])
    pinQueuedChatImages(threadId, "/second", otherId, [assetId])
    await discardChatDraftImage(threadId, "/second", assetId)
    await expect(abandonOldWorkspaceChatImages(threadId, "/first", "old-incarnation", messageId))
      .rejects.toThrow("所属会话已变更")
    await abandonOldWorkspaceChatImages(threadId, "/first", incarnation, messageId)
    await abandonOldWorkspaceChatImages(threadId, "/first", incarnation, messageId)
    expect(db.getDb().exec("SELECT message_id FROM chat_image_input_owners WHERE thread_id=? AND message_id<>''",
      [threadId])[0]?.values).toEqual([[otherId]])

    const claimed = beginChatImageSubmission(submission)
    if (!claimed || !("owner" in claimed)) throw new Error("missing image claim")
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/first" }) })
    await expect(abandonOldWorkspaceChatImages(threadId, "/second", incarnation, otherId)).rejects.toThrow("已进入处理")
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/second" }) })
    claimed.owner.accept("accepted before workspace moved", submission.chatImages)
    claimed.owner.release()
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/first" }) })
    await abandonOldWorkspaceChatImages(threadId, "/second", incarnation, otherId)
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/second" }) })
    expect(getChatImageSubmissionStatus(threadId, otherId)).toBe("accepted")
    expect(boundChatImages(threadId, otherId)).toEqual(submission.chatImages)
    await expect(readChatImage(threadId, assetId)).resolves.toHaveProperty("image_url.url")

    const resumed = beginChatImageSubmission(submission)
    if (!resumed || !("owner" in resumed)) throw new Error("missing accepted claim")
    resumed.owner.start()
    resumed.owner.finish("awaiting")
    resumed.owner.release()
    const releaseContinuation = trackContinuedChatImageSubmission(threadId, otherId)
    if (!releaseContinuation) throw new Error("missing active image continuation")
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/first" }) })
    await expect(abandonOldWorkspaceChatImages(threadId, "/second", incarnation, otherId)).rejects.toThrow("已进入处理")
    releaseContinuation()
    await abandonOldWorkspaceChatImages(threadId, "/second", incarnation, otherId)
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/second" }) })
    expect(getChatImageSubmissionStatus(threadId, otherId)).toBe("awaiting")
    expect(boundChatImages(threadId, otherId)).toEqual(submission.chatImages)
    await expect(readChatImage(threadId, assetId)).resolves.toHaveProperty("image_url.url")
  })

  it("binds recovery and graph start to the authoritative workspace and thread incarnation", () => {
    const threadId = "scope-recovery"
    const input = { ...request, threadId, userMessageId: "scope-request" }
    const fileId = input.chatImages[0].id
    db.createThread(threadId, { workspacePath: "/first" })
    db.getDb().run("INSERT INTO chat_image_input_owners VALUES (?, '', ?, ?)", [threadId, fileId, "/first"])
    const claim = beginChatImageSubmission(input)
    if (!claim || !("owner" in claim)) throw new Error("missing claim")
    claim.owner.accept("approved only in first workspace", [])
    claim.owner.release()

    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/another" }) })
    expect(getChatImageSubmissionStatus(threadId, input.userMessageId)).toBe("unknown")
    expect(() => beginChatImageSubmission(input)).toThrow("工作区或会话已变更")
    expect(getChatImageHistoryProjections(threadId, [input.userMessageId]).get(input.userMessageId)).toBeNull()
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/first/" }) })
    const retry = beginChatImageSubmission(input)
    if (!retry || !("owner" in retry)) throw new Error("unable to recover approval")
    const validateHttpAttempt = captureDesktopImageAccess(threadId)
    expect(validateHttpAttempt).not.toThrow()
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/another" }) })
    expect(() => retry.owner.start()).toThrow("工作区或会话已变更")
    expect(validateHttpAttempt).toThrow("工作区或会话已变更")
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/first" }) })
    const saved = db.getDb().exec("SELECT request_digest, images_json FROM chat_image_messages WHERE thread_id=?",
      [threadId])[0].values[0]
    db.deleteThread(threadId)
    db.createThread(threadId, { workspacePath: "/first" })
    expect(() => retry.owner.start()).toThrow("工作区或会话已变更")
    retry.owner.release()
    // Simulate a restored stale receipt in a thread recreated with the same public ID and workspace.
    db.getDb().run("INSERT INTO chat_image_messages VALUES (?, ?, ?, ?)", [threadId, input.userMessageId, ...saved])
    expect(() => beginChatImageSubmission(input)).toThrow("工作区或会话已变更")
    expect(getChatImageSubmissionStatus(threadId, input.userMessageId)).toBe("unknown")
  })

  it("requires review when an older accepted record cannot prove its workspace and incarnation", () => {
    const { input, owner } = makeClaim("unscoped-receipt")
    owner.accept("approved", [])
    owner.release()
    db.getDb().run("UPDATE chat_image_messages SET images_json=json_remove(images_json, '$.scope') WHERE thread_id=? AND message_id=?",
      [input.threadId, input.userMessageId])
    expect(getChatImageSubmissionStatus(input.threadId, input.userMessageId)).toBe("unknown")
    expect(beginChatImageSubmission(input)).toHaveProperty("replay")
  })

  it("reads legacy image receipts and forbids copying Bot grants on fork", async () => {
    const { createHash } = await import("node:crypto")
    const legacyInput = JSON.stringify([request.message, request.chatImages])
    const digest = createHash("sha256").update(legacyInput).digest("hex")
    db.getDb().run("INSERT INTO chat_image_messages VALUES (?, ?, ?, ?)",
      ["parent", "legacy-approval", digest, JSON.stringify(request.chatImages)])
    const legacy = beginChatImageSubmission({ ...request, userMessageId: "legacy-approval" })
    if (!legacy || !("replay" in legacy)) throw new Error("legacy receipt not found")
    expect(await legacy.replay).toEqual({ images: request.chatImages })
    expect(getChatImageSubmissionStatus("parent", "legacy-approval")).toBe("unknown")
    bindBotChatImages("parent", "bot-message", "bot body", "prepared body", request.chatImages)
    await copyBoundChatImages("parent", "child", "bot-message")
    expect(boundChatImageReceipt("child", "bot-message")).toBeUndefined()
  })

  it.each(["png", "jpeg", "webp"] as const)("normalizes %s and sends the approved pixels", async format => {
    const bytes = await sharp({ create: { width: 8, height: 4, channels: 3, background: "red" } })
      .toFormat(format).toBuffer()
    const file = await stageChatImage("parent", "test." + format, Uint8Array.from(bytes).buffer,
      { draftWorkspace: "" })
    const { attachmentModelBlocks } = buildAttachmentMessageParts([file])
    const refs = [{ id: file.image!.id, filename: file.filename, slot: 0 }]
    const approved = await approveChatImages("parent", attachmentModelBlocks, attachmentModelBlocks, refs)
    expect(approved).toEqual(refs)
    await expect(approveChatImages("other", attachmentModelBlocks, attachmentModelBlocks, refs))
      .rejects.toThrow()
    expect(await approveChatImages("parent", attachmentModelBlocks, "removed by hook", refs)).toEqual([])
    expect(await approveChatImages("parent", attachmentModelBlocks, attachmentModelBlocks.repeat(2), refs)).toEqual([])
    bindChatImages("parent", format, attachmentModelBlocks, refs, approved)
    const message = new HumanMessage({ id: format, content: attachmentModelBlocks,
      additional_kwargs: { cmb_chat_images: approved } })
    const [outbound] = await materializeChatImages("parent", [message], "desktop")
    expect((await materializeChatImages("parent", [message]))[0]).toBe(message)
    expect((await materializeChatImages("parent", [message], {}))[0]).toBe(message)
    expect((await materializeChatImages("parent", [message], { messageId: "other" }))[0]).toBe(message)
    expect(message.content).toBe(attachmentModelBlocks)
    const content = outbound.content as Array<{ image_url?: { url: string } }>
    const url = content.find(block => block.image_url)?.image_url?.url
    expect(url).toMatch(/^data:image\/webp;base64,/)
    const metadata = await sharp(Buffer.from(url!.split(",")[1], "base64")).metadata()
    expect(metadata).toMatchObject({ format: "webp", width: 8, height: 4 })
    await copyBoundChatImages("parent", "child", format)
    expect((await materializeChatImages("child", [message], "desktop"))[0].content).toEqual(outbound.content)
    await expect(materializeChatImages("other", [message], "desktop")).rejects.toThrow("无法读取")
    const task = new HumanMessage({ id: "bot-" + format, content: attachmentModelBlocks,
      additional_kwargs: { cmb_chat_images: refs, cmb_chat_images_source: "bot" } })
    bindBotChatImages("parent", task.id!, "original", attachmentModelBlocks, refs)
    expect((await materializeChatImages("parent", [task], "desktop"))[0]).toBe(task)
    const bot = await materializeChatImages("parent", [message, task], { messageId: task.id })
    expect(bot[0]).toBe(message)
    expect(bot[1].content).toEqual(outbound.content)
    expect(checkpointHasChatImages({ channel_values: { messages: [task] } })).toBe(false)
    const botHistory = { channel_values: { messages: [message, task] } }
    expect(checkpointHasChatImages(botHistory, task.id)).toBe(true)
    expect(checkpointHasChatImages(botHistory, "another-task")).toBe(false)
    expect(checkpointHasChatImages({ channel_values: { messages: [task, message],
      _summarizationEvent: { cutoffIndex: 1 } } }, task.id)).toBe(false)
    expect(checkpointHasChatImages({ channel_values: { messages: [message] } })).toBe(true)
    const [forked] = await materializeChatImages("child", [task], "desktop")
    expect(forked.content).toContain(file.filename)
    expect(forked.content).not.toContain("base64")
  })

  it("omits unavailable older desktop pixels while rejecting the same missing current or Bot input", async () => {
    const threadId = "image-history-recovery"
    db.createThread(threadId, { workspacePath: "/first" })
    const bytes = await sharp({ create: { width: 3, height: 3, channels: 3, background: "orange" } }).png().toBuffer()
    const file = await stageChatImage(threadId, "old.png", Uint8Array.from(bytes).buffer, { draftWorkspace: "/first" })
    const refs = [{ id: file.image!.id, filename: file.filename, slot: 0 }]
    const body = "Read this chart" + buildAttachmentMessageParts([file]).attachmentModelBlocks
    const old = new HumanMessage({ id: "old-image", content: body, additional_kwargs: { cmb_chat_images: refs } })
    const current = new HumanMessage({ id: "current-text", content: "What did I ask before?" })
    const pending = beginChatImageSubmission({ threadId, userMessageId: old.id, message: body, chatImages: refs })
    if (!pending || !("owner" in pending)) throw new Error("missing historical image claim")
    pending.owner.accept(body, refs)
    pending.owner.start()
    pending.owner.finish("success")
    pending.owner.release()

    const scope = { source: "desktop" as const }
    const checkpoint = { channel_values: { messages: [old, current] } }
    const ids = checkpointDesktopImageMessageIds(checkpoint)
    expect(ids).toEqual([old.id])
    expect(await hasReadableDesktopChatImages(threadId, ids)).toBe(true)
    expect((await materializeChatImages(threadId, [old, current], scope))[0].content).toEqual([
      { type: "text", text: "Read this chart\n\nold.png" },
      expect.objectContaining({ type: "image_url" })
    ])

    const expectUnavailable = async () => {
      expect(await hasReadableDesktopChatImages(threadId, ids)).toBe(false)
      const [previous, next] = await materializeChatImages(threadId, [old, current], scope)
      expect(previous.content).toBe("Read this chart\n\nold.png（历史图片不可用）")
      expect(next).toBe(current)
      await expect(materializeChatImages(threadId, [old], { source: "desktop", messageId: old.id }))
        .rejects.toThrow("无法读取")
    }
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/second" }) })
    await expectUnavailable()
    db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/first" }) })

    const root = join(directory, "chat-images")
    const relativePath = readdirSync(root, { encoding: "utf8", recursive: true })
      .find(path => path.endsWith(refs[0].id + ".webp"))
    if (!relativePath) throw new Error("missing staged history image")
    const path = join(root, relativePath)
    writeFileSync(path, "truncated file")
    await expectUnavailable()
    rmSync(path)
    await expectUnavailable()

    const task = new HumanMessage({ id: "bot-image", content: body,
      additional_kwargs: { cmb_chat_images: refs, cmb_chat_images_source: "bot" } })
    bindBotChatImages(threadId, task.id!, body, body, refs)
    expect(checkpointDesktopImageMessageIds({ channel_values: { messages: [task] } })).toEqual([])
    await expect(materializeChatImages(threadId, [task], { messageId: task.id })).rejects.toThrow("无法读取")
    const strippedTask = new HumanMessage({ id: task.id, content: "Lost attachment marker" })
    await expect(materializeChatImages(threadId, [strippedTask], { messageId: task.id })).rejects.toThrow("图片消息已改变")
  })

  it("separates grant-free Bot pixels, draft, queue and accepted owners", async () => {
    const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: "blue" } }).png().toBuffer()
    const stage = (options?: Parameters<typeof stageChatImage>[3]) =>
      stageChatImage("parent", "photo.png", Uint8Array.from(png).buffer, options)
    const bot = await stage({ deduplicationKey: "task-only" })
    const draft = await stage({ draftWorkspace: "" })
    const other = await stage({ draftWorkspace: "other" })
    const make = (file: typeof draft, messageId = crypto.randomUUID()) => ({
      threadId: "parent", userMessageId: messageId, message: buildAttachmentMessageParts([file]).attachmentModelBlocks,
      chatImages: [{ id: file.image!.id, slot: 0, filename: file.filename }]
    })
    for (const file of [bot, other]) {
      const req = make(file)
      expect(() => beginChatImageSubmission(req)).toThrow("当前草稿")
      await expect(approveChatImages("parent", req.message, req.message, req.chatImages, req.userMessageId)).rejects.toThrow("当前草稿")
    }
    const req = make(draft), ids = [draft.image!.id]
    pinQueuedChatImages("parent", null, req.userMessageId, ids)
    await discardChatDraftImage("parent", null, ids[0])
    expect(() => beginChatImageSubmission(make(draft))).toThrow("当前草稿")
    expect(await approveChatImages("parent", req.message, req.message, req.chatImages, req.userMessageId)).toEqual(req.chatImages)
    await unpinQueuedChatImages("parent", req.userMessageId, null)
    await expect(readChatImage("parent", ids[0])).rejects.toThrow()
    const acceptedFile = await stage({ draftWorkspace: "" })
    const accepted = make(acceptedFile)
    const claim = beginChatImageSubmission(accepted)
    if (!claim || !("owner" in claim)) throw new Error("expected fresh claim")
    claim.owner.accept(accepted.message, accepted.chatImages)
    await discardChatDraftImage("parent", null, acceptedFile.image!.id)
    await expect(readChatImage("parent", acceptedFile.image!.id)).resolves.toHaveProperty("image_url")
    expect(() => beginChatImageSubmission(make(acceptedFile))).toThrow("当前草稿")
  })

  it("prioritizes the newest message when the conversation exceeds the visual context budget", async () => {
    const png = await sharp({ create: { width: 8, height: 4, channels: 3, background: "blue" } }).png().toBuffer()
    const file = await stageChatImage("parent", "tile.png", Uint8Array.from(png).buffer,
      { draftWorkspace: "" })
    const ref = { id: file.image!.id, filename: file.filename, slot: 0 }
    const { attachmentModelBlocks } = buildAttachmentMessageParts([file])
    const messages = Array.from({ length: 4 }, (_, i) => {
      const id = "recent-" + i
      const body = "Question " + i + attachmentModelBlocks
      bindChatImages("parent", id, body, [ref], [ref])
      return new HumanMessage({ id, content: body })
    })
    const result = await materializeChatImages("parent", messages, "desktop")
    expect(result[0].content).toContain("历史图片未随本次请求发送")
    expect(result.slice(1).every(message => Array.isArray(message.content))).toBe(true)
  })

  it("delivers decodable pixels and the question in the same HTTP completion", async () => {
    const { getModelInstance } = await import("./agent/runtime")
    const recorded: string[] = []
    let simulateRetry = false
    const server = createServer(async (request, response) => {
      let body = ""
      for await (const chunk of request) body += chunk.toString()
      recorded.push(body)
      if (simulateRetry) {
        response.writeHead(503, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "test backoff" } }))
        return
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ model: "sample", choices: [
        { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }
      ] }))
    })
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("unexpected server address")
      const config = { id: "vision", model: "sample", apiKey: "fixture",
        baseUrl: "http://127.0.0.1:" + address.port + "/v1" }
      const png = await sharp({ create: { width: 4, height: 2, channels: 3, background: "blue" } })
        .png().toBuffer()
      const asset = await stageChatImage("parent", "figure.png", Uint8Array.from(png).buffer)
      const marker = buildAttachmentMessageParts([asset]).attachmentModelBlocks
      const body = "图中是什么颜色？" + marker
      const refs = [{ id: asset.image!.id, filename: asset.filename, slot: 0 }]
      bindChatImages("parent", "http", body, refs, refs)
      const messages = await materializeChatImages("parent", [new HumanMessage({ id: "http", content: body })], "desktop")
      await expect(getModelInstance(config, undefined, 1).invoke(messages)).rejects.toThrow("图片输入")
      expect(recorded).toHaveLength(0)
      await getModelInstance({ ...config, inputModalities: ["text", "image"] }, undefined, 1)
        .invoke(messages)
      expect(recorded).toHaveLength(1)
      const content = JSON.parse(recorded[0]).messages[0].content
      expect(content[0].text).toContain("图中是什么颜色")
      const decoded = await sharp(Buffer.from(content[1].image_url.url.split(",")[1], "base64"))
        .raw().toBuffer()
      expect(decoded[2]).toBeGreaterThan(240)
      simulateRetry = true
      const validate = vi.fn(() => {
        if (recorded.length > 1) throw new Error("task grant revoked")
      })
      await expect(getModelInstance({ ...config, inputModalities: ["text", "image"] },
        undefined, 2, "agent", undefined, validate).invoke(messages)).rejects.toThrow("图片读取权限已失效")
      expect(validate).toHaveBeenCalledTimes(2)
      expect(recorded).toHaveLength(2)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 60_000)

  it.each([
    { status: 400, reason: "text only", overflow: false, dataUrl: false, textOnly: true },
    { status: 400, reason: "invalid image", overflow: false, dataUrl: false },
    { status: 485, reason: "任务上下文超过最大限度", overflow: true, dataUrl: true },
    { status: 580, reason: "任务上下文超过最大限度", overflow: true, dataUrl: false },
    { status: 485, reason: "服务暂时不可用", overflow: false, dataUrl: false },
    { status: 400, reason: "maximum context length is 4096 tokens", overflow: true, dataUrl: true }
  ])("keeps overflow recovery and redacts image error details ($status $reason)", async row => {
    const { getModelInstance } = await import("./agent/runtime")
    const { isCmbContextOverflow } = await import("./agent/context-summarization-middleware")
    const { contextWindowFromError } = await import("./agent/context-compaction-recovery")
    const encoded = Buffer.from("private fixture bytes").toString("base64")
    const url = "data:image/png;base64," + encoded
    const server = createServer((_request, response) => {
      response.writeHead(row.status, { "content-type": "application/json", "x-request-id": encoded })
      response.end(JSON.stringify({ error: { message: row.reason + " " + (row.dataUrl ? url : encoded) } }))
    })
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("unexpected server address")
      const onFetchError = vi.fn()
      const model = getModelInstance({ id: "vision", model: "sample", apiKey: "fixture",
        baseUrl: "http://127.0.0.1:" + address.port + "/v1", inputModalities: ["text", "image"]
      }, { onFetchError }, 1)
      const message = row.textOnly ? new HumanMessage("image_url") : new HumanMessage({
        content: [{ type: "image_url", image_url: { url } }]
      })
      const failure = await model.invoke([message]).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      expect(onFetchError).toHaveBeenCalledOnce()
      if (row.textOnly) {
        expect(onFetchError.mock.calls[0][0].requestId).toBe(encoded)
        expect(String(failure)).toContain(row.reason)
        return
      }
      expect(JSON.stringify(onFetchError.mock.calls)).not.toContain(encoded)
      expect(String(failure) + JSON.stringify(failure)).not.toContain(encoded)
      expect(isCmbContextOverflow(failure)).toBe(row.overflow)
      if (row.reason.includes("4096")) expect(contextWindowFromError(failure)).toBe(4096)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
    }
  }, 60_000)

  it("moves an approved binding with a user message alias and rejects conflicting merges", () => {
    const ref = { id: "alias-image", filename: "alias.png", slot: 0 }
    db.upsertThreadMessages("parent", [
      { id: "draft-id", role: "user", content: "first", created_at: new Date(1) },
      { id: "separate-id", role: "user", content: "second", created_at: new Date(2) }
    ])
    bindChatImages("parent", "draft-id", "first", [ref], [ref])
    expect(db.replaceThreadMessageId("parent", "draft-id", "separate-id", "user")).toBe(false)
    expect(db.replaceThreadMessageId("parent", "draft-id", "final-id", "user")).toBe(true)
    expect(boundChatImages("parent", "draft-id")).toEqual([])
    expect(boundChatImages("parent", "final-id")).toEqual([ref])
  })

  it("keeps copied pixels during a sweep before the fork receipt is written", async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "orange" } })
      .png().toBuffer()
    const attachment = await stageChatImage("parent", "fork.png", Uint8Array.from(png).buffer)
    const refs = [{ slot: 0, filename: attachment.filename, id: attachment.image!.id }]
    bindChatImages("parent", "fork-sweep", "caption", refs, refs)
    vi.mocked(copyFile).mockImplementationOnce(async (...args) => {
      await nativeFs.copyFile(...args)
      await sweepChatImageStorage()
    })
    await copyBoundChatImages("parent", "child", "fork-sweep")
    await expect(readChatImage("child", refs[0].id)).resolves.toHaveProperty("image_url.url")
  })

  it("sweeps a deleted parent without removing the child image", async () => {
    db.createThread("removed-parent")
    const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: "green" } })
      .png().toBuffer()
    const attachment = await stageChatImage("removed-parent", "chart.png", Uint8Array.from(png).buffer)
    const refs = [{ slot: 0, filename: attachment.filename, id: attachment.image!.id }]
    bindChatImages("removed-parent", "copied", "chart", refs, refs)
    await copyBoundChatImages("removed-parent", "child", "copied")
    const { readdir } = await import("node:fs/promises")
    const root = join(directory, "chat-images")
    const before = await readdir(root)
    db.deleteThread("removed-parent")
    await sweepChatImageStorage()
    expect(await readdir(root)).toHaveLength(before.length - 1)
    await expect(readChatImage("child", refs[0].id)).resolves.toHaveProperty("image_url.url")
  })

  it("applies orientation, strips metadata and rejects oversize dimensions", async () => {
    const jpeg = await sharp({ create: { width: 9, height: 4, channels: 3, background: "red" } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const asset = await stageChatImage("parent", "oriented.jpg", Uint8Array.from(jpeg).buffer)
    const normalized = await readChatImage("parent", asset.image!.id)
    const meta = await sharp(Buffer.from(normalized.image_url.url.split(",")[1], "base64")).metadata()
    expect(meta).toMatchObject({ width: 4, height: 9 })
    expect(meta.exif).toBeUndefined()
    const wide = await sharp({ create: { width: 8193, height: 1, channels: 3, background: "red" } })
      .png().toBuffer()
    await expect(stageChatImage("parent", "wide.png", Uint8Array.from(wide).buffer)).rejects.toThrow()
  })

  it("reclaims failed Bot stages on release or restart while retaining a second holder", async () => {
    const source = await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).png().toBuffer()
    const stage = (key: string) => stageChatImage("parent", "photo.png", Uint8Array.from(source).buffer,
      { deduplicationKey: key })
    const first = holdBotImageStage("parent", "two holders")
    const second = holdBotImageStage("parent", "two holders")
    const file = await stage("two holders")
    await first()
    await sweepChatImageStorage()
    await expect(readChatImage("parent", file.image!.id)).resolves.toHaveProperty("image_url.url")
    await second()
    await expect(readChatImage("parent", file.image!.id)).rejects.toThrow()
    const interrupted = await stage("prior process exited after decoding")
    await sweepChatImageStorage()
    await expect(readChatImage("parent", interrupted.image!.id)).rejects.toThrow()
  })

  it("rejects mismatched formats", async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } })
      .png().toBuffer()
    await expect(stageChatImage("parent", "wrong.jpg", Uint8Array.from(png).buffer))
      .rejects.toThrow("图片类型")
  })
})
