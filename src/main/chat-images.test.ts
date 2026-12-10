import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { copyFile } from "node:fs/promises"
import { promises as nativeFs } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { transformSync } from "esbuild"
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages"
import sharp from "sharp"
import { buildAttachmentMessageParts, chatImageMarker } from "../shared/attachment-message-parts"
import { checkpointDesktopImageMessageIds, checkpointHasChatImages,
  mergeCheckpointAuthorityTranscriptMessages } from "../shared/checkpoint-transcript"
import { threadIncarnationKey } from "../shared/thread-incarnation"
import type { ChatImageRef } from "../shared/file-attachment"
import {
  createChatImageMiddleware,
  estimateChatImageTokens,
  materializeChatImages
} from "./agent/chat-image-middleware"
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
  getChatImageSize,
  getChatImageSubmissionStatus,
  hasReadableDesktopChatImages,
  settleContinuedChatImageSubmission,
  trackContinuedChatImageSubmission,
  discardChatDraftImage,
  pinQueuedChatImages,
  readChatImage,
  readMessageChatImages,
  previewMessageFigures,
  previewDraftFigures,
  stageChatImage,
  holdBotImageStage,
  sweepChatImageStorage,
  unpinQueuedChatImages
} from "./chat-images"
import * as db from "./db"

const state = vi.hoisted(() => ({ path: "", linkedLeaf: "" }))
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...fs,
    copyFile: vi.fn(fs.copyFile),
    async lstat(...args: Parameters<typeof fs.lstat>) {
      const info = await fs.lstat(...args)
      if (state.linkedLeaf && String(args[0]).endsWith(state.linkedLeaf))
        Object.defineProperty(info, "isSymbolicLink", { value: () => true })
      return info
    }
  }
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
  directory = mkdtempSync(join(tmpdir(), "chat-image-test-"))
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

  it("sends and restores four images through queue, admission, receipt, preview and model planning", async () => {
    const threadId = "four-image-lifecycle"
    db.createThread(threadId)
    const pixels = await sharp({ create: { width: 6, height: 4, channels: 3, background: "red" } }).png().toBuffer()
    const refs: Array<{ id: string; filename: string; slot: number }> = []
    for (let slot = 0; slot < 4; slot++) {
      const file = await stageChatImage(threadId, "sample.png", Uint8Array.from(pixels).buffer,
        { draftWorkspace: "" })
      refs.push({ id: file.image!.id, filename: file.filename, slot })
    }
    const messageId = crypto.randomUUID()
    const text = "Compare all four: " + refs.map(chatImageMarker).join("\n")
    pinQueuedChatImages(threadId, null, messageId, refs.map(ref => ref.id))
    for (const ref of refs) await discardChatDraftImage(threadId, null, ref.id)
    const request = { threadId, userMessageId: messageId, message: text, chatImages: refs }
    const claim = beginChatImageSubmission(request)
    if (!claim || !("owner" in claim)) throw new Error("expected owner")
    const approved = await approveChatImages(threadId, text, text, refs, messageId)
    expect(approved).toEqual(refs)
    claim.owner.accept(text, approved)
    claim.owner.start()
    claim.owner.finish("success")
    claim.owner.release()
    expect(boundChatImageReceipt(threadId, messageId)?.images).toEqual(refs)
    expect(await readMessageChatImages(threadId, messageId, () => {})).toHaveLength(4)
    for (const ref of refs) expect(getChatImageSize(threadId, ref.id)).toBeGreaterThan(0)
    const scope = { source: "desktop" as const, messageId }
    const messages = [new HumanMessage({ id: messageId, content: text })]
    const before = JSON.stringify(messages)
    const outbound = await materializeChatImages(threadId, messages, scope, { inputBudgetTokens: 100_000 })
    expect(JSON.stringify(outbound).match(/"type":"image_url"/g)).toHaveLength(4)
    expect(estimateChatImageTokens(threadId, messages, scope, { inputBudgetTokens: 100_000 })).toEqual([16384])
    await expect(materializeChatImages(threadId, messages, scope, { limits: { maxImages: 3 } }))
      .rejects.toThrow()
    expect(JSON.stringify(messages)).toBe(before)
    expect(boundChatImageReceipt(threadId, messageId)?.images).toEqual(refs)
    const replay = beginChatImageSubmission(request)
    expect(replay && "replay" in replay).toBe(true)
  })

  it("preserves the document group through approval and preview, and tolerates legacy receipts", async () => {
    const threadId = "document-group-roundtrip"
    db.createThread(threadId)
    const pixels = await sharp({ create: { width: 6, height: 4, channels: 3, background: "red" } }).png().toBuffer()
    const refs: Array<{ id: string; filename: string; slot: number; group?: string }> = []
    for (let slot = 0; slot < 2; slot++) {
      const file = await stageChatImage(threadId, "sample.png", Uint8Array.from(pixels).buffer,
        { draftWorkspace: "" })
      refs.push({ id: file.image!.id, filename: "report.docx · 图 " + (slot + 1), slot, group: "report.docx" })
    }
    const messageId = crypto.randomUUID()
    const text = "Compare: " + refs.map(chatImageMarker).join("\n")
    pinQueuedChatImages(threadId, null, messageId, refs.map(ref => ref.id))
    for (const ref of refs) await discardChatDraftImage(threadId, null, ref.id)
    const claim = beginChatImageSubmission({ threadId, userMessageId: messageId, message: text, chatImages: refs })
    if (!claim || !("owner" in claim)) throw new Error("expected owner")
    const approved = await approveChatImages(threadId, text, text, refs, messageId)
    expect(approved.map(image => image.group)).toEqual(["report.docx", "report.docx"])
    claim.owner.accept(text, approved)
    claim.owner.start()
    claim.owner.finish("success")
    claim.owner.release()
    const preview = await readMessageChatImages(threadId, messageId, () => {})
    expect(preview.map(image => image.group)).toEqual(["report.docx", "report.docx"])

    bindChatImages(threadId, "legacy-no-group", "original", refs,
      refs.map(({ id, filename, slot }) => ({ id, filename, slot })))
    const legacy = await readMessageChatImages(threadId, "legacy-no-group", () => {})
    expect(legacy.map(image => image.filename)).toEqual(refs.map(ref => ref.filename))
    expect(legacy.every(image => image.group === undefined)).toBe(true)
  })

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

  it("keeps pixels and model blocks scoped while display grouping survives missing figures", async () => {
    const thread = "page-authorization"
    db.createThread(thread)
    const png = await sharp({ create: { width: 640, height: 320, channels: 3, background: "red" } }).png().toBuffer()
    const files: ChatImageRef[] = []
    for (let i = 0; i < 3; i++) {
      const file = await stageChatImage(thread, "figure.png", Uint8Array.from(png).buffer, { draftWorkspace: "" })
      files.push(file.image!)
    }
    const refs = files.map((file, slot) => ({ id: file.id, slot, filename: file.filename,
      group: "report.docx", parentAttachmentId: files[slot < 2 ? 0 : 2].id, figureIndex: slot === 1 ? 1 : 0 }))
    const text = refs.map(chatImageMarker).join("\n")
    const approved = await approveChatImages(thread, text, text, refs)
    bindChatImages(thread, "grouped", text, refs, approved)
    const legacy = refs.map(({ id, slot, filename, group }) => ({ id, slot, filename, group }))
    bindChatImages(thread, "legacy", text, legacy, legacy)
    const blocks = async (messageId: string) => (await materializeChatImages(thread,
      [new HumanMessage({ id: messageId, content: text })], { source: "desktop", messageId },
      { inputBudgetTokens: 100_000 }))[0].content
    expect(await blocks("grouped")).toEqual(await blocks("legacy"))
    const read = (query: import("../shared/attachment-preview").PreviewQuery) =>
      previewMessageFigures(thread, "grouped", query, () => {})
    const manifest = await read({ kind: "manifest" })
    expect(manifest.map(item => item.parentAttachmentId)).toEqual(refs.map(ref => ref.parentAttachmentId))
    expect(manifest.every(item => item.available && !item.url)).toBe(true)
    const ids = [refs[1].id]
    await expect(previewDraftFigures(thread, { kind: "full", ids: [...ids, ...ids] }, () => {})).rejects.toThrow()
    await expect(previewDraftFigures("other", { kind: "full", ids }, () => {})).rejects.toThrow()
    for (const [kind, width] of [["thumbnail", 256], ["full", 640]] as const) {
      const [item] = await read({ kind, ids })
      expect(item.id).toBe(ids[0])
      expect((await sharp(Buffer.from(item.url!.split(",")[1], "base64")).metadata()).width).toBe(width)
    }
    // Change the leaf type after enumerating the manifest, including on Windows without symlink privileges.
    state.linkedLeaf = ids[0] + ".webp"
    try {
      for (const kind of ["thumbnail", "full"] as const) {
        const [changed] = await read({ kind, ids })
        expect(changed.available).toBe(false)
        expect(changed.url).toBeUndefined()
      }
    } finally { state.linkedLeaf = "" }
    await expect(read({ kind: "full", ids: [crypto.randomUUID()] })).rejects.toThrow("不属于")
    await expect(previewMessageFigures("other", "grouped", { kind: "full", ids }, () => {})).rejects.toThrow()
    const check = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw Error("revoked") })
    await expect(previewMessageFigures(thread, "grouped", { kind: "full", ids }, check)).rejects.toThrow("revoked")
    const missing = { ...refs[0], id: crypto.randomUUID() }
    bindChatImages(thread, "partial", text, refs, [missing, refs[1]])
    const partial = await previewMessageFigures(thread, "partial", { kind: "manifest" }, () => {})
    expect(partial.map(item => [item.figureIndex, item.available])).toEqual([[0, false], [1, true]])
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
    const result = await materializeChatImages("parent", messages, "desktop", { limits: { maxImages: 3 } })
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
      await expect(getModelInstance({ ...config, inputModalities: ["text", "image"],
        imageInputLimits: { maxImages: 3 } }, undefined, 1)
        .invoke([...messages, ...messages, ...messages, ...messages])).rejects.toThrow("3 张")
      await expect(getModelInstance({ ...config, inputModalities: ["text", "image"],
        imageInputLimits: { maxImageBytes: 1 } }, undefined, 1)
        .invoke(messages)).rejects.toThrow("单张图片")
      expect(recorded).toHaveLength(1)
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

  it.each([4, 10])(
    "keeps %i image turns intact at 100k of 896k context through the real middleware chain",
    async (imageTurns) => {
      const { getModelInstance } = await import("./agent/runtime")
      const { createCmbSummarizationMiddleware } =
        await import("./agent/context-summarization-middleware")
      const threadId = "image-context-chain-" + imageTurns
      db.createThread(threadId)
      const received: Array<{ messages: Array<{ content: unknown }> }> = []
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
        response.writeHead(200, { "content-type": "application/json" })
        response.end(
          JSON.stringify({
            id: "image-context-reply",
            object: "chat.completion",
            created: 1,
            model: "fixture",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "received" },
                finish_reason: "stop"
              }
            ]
          })
        )
      })
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
      try {
        const pixels = await sharp({
          create: { width: 8, height: 4, channels: 3, background: "blue" }
        })
          .png()
          .toBuffer()
        const asset = await stageChatImage(threadId, "history.png", Uint8Array.from(pixels).buffer)
        const refs = [{ id: asset.image!.id, filename: asset.filename, slot: 0 }]
        const marker = buildAttachmentMessageParts([asset]).attachmentModelBlocks
        const messages: BaseMessage[] = []
        for (let index = 0; index < imageTurns; index++) {
          const id = "turn-" + index
          const body = "Keep question " + index + marker
          bindChatImages(threadId, id, body, refs, refs)
          messages.push(
            new HumanMessage({
              id,
              content: body,
              // Legacy checkpoints can omit metadata; the durable receipt remains authoritative.
              additional_kwargs: index % 2 ? { cmb_chat_images: refs } : {}
            })
          )
          if (index < imageTurns - 1)
            messages.push(
              new AIMessage({
                content: "Keep answer " + index,
                usage_metadata: {
                  input_tokens: 99_000,
                  output_tokens: 1_000,
                  total_tokens: 100_000
                }
              })
            )
        }
        const original = JSON.stringify(messages)
        const scope = { source: "desktop" as const, messageId: "turn-" + (imageTurns - 1) }
        const summarize = vi.fn(async () => {
          throw new Error("unexpected conversation compaction")
        })
        const archive = vi.fn(async (path: string) => ({ path }))
        const diagnostic = vi.fn()
        const summary = createCmbSummarizationMiddleware({
          model: { profile: { maxInputTokens: 896_000 }, invoke: summarize } as never,
          backend: { write: archive } as never,
          chatImageMessageScope: scope,
          getImageTokenEstimates: (input) => estimateChatImageTokens(threadId, input, scope),
          maxInputTokens: 896_000,
          trigger: { type: "tokens", value: 800_000 },
          keep: { type: "tokens", value: 80_000 },
          onDiagnostic: diagnostic
        })
        type Request = { messages: BaseMessage[]; state: Record<string, unknown>; tools: never[] }
        type Wrap = (
          request: Request,
          handler: (request: Request) => Promise<AIMessage>
        ) => Promise<unknown>
        const wrapSummary = summary.wrapModelCall as unknown as Wrap
        const wrapImages = createChatImageMiddleware(threadId, scope)
          .wrapModelCall as unknown as Wrap
        const address = server.address()
        if (!address || typeof address === "string") throw new Error("unexpected server address")
        const model = getModelInstance(
          {
            id: threadId,
            model: "fixture",
            apiKey: "fixture",
            baseUrl: "http://127.0.0.1:" + address.port + "/v1",
            inputModalities: ["text", "image"]
          },
          undefined,
          1
        )
        await wrapSummary(
          { messages, state: {}, tools: [] },
          (request) =>
            wrapImages(request, (request) => model.invoke(request.messages)) as Promise<AIMessage>
        )
        expect(summarize).not.toHaveBeenCalled()
        expect(archive).not.toHaveBeenCalled()
        expect(diagnostic).not.toHaveBeenCalled()
        expect(received).toHaveLength(1)
        expect(received[0].messages).toHaveLength(messages.length)
        const content = JSON.stringify(received[0].messages)
        expect(content.match(/"type":"image_url"/g)).toHaveLength(imageTurns)
        for (let index = 0; index < imageTurns; index++) {
          expect(content).toContain("Keep question " + index)
          if (index < imageTurns - 1) expect(content).toContain("Keep answer " + index)
        }
        expect(content).not.toContain("历史图片未随本次请求发送")
        expect(JSON.stringify(messages)).toBe(original)
        expect(original).not.toContain("base64")
        expect(boundChatImageReceipt(threadId, "turn-0")?.images).toEqual(refs)
      } finally {
        server.closeAllConnections()
        await new Promise<void>((done) => server.close(() => done()))
      }
    },
    60_000
  )

  it.each([
    { status: 400, reason: "text only", overflow: false, dataUrl: false, textOnly: true },
    { status: 400, reason: "invalid image", overflow: false, dataUrl: false },
    { status: 400, reason: "Input image exceeds pixel limit", overflow: false, dataUrl: true },
    { status: 413, reason: "Request Entity Too Large", overflow: false, dataUrl: true },
    { status: 413, reason: "image payload too large", overflow: false, dataUrl: false },
    { status: 413, reason: "maximum context length is 4096 tokens", overflow: true, dataUrl: true },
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

  it("normalizes a 2300 by 2800 photo independently of the conversation context", async () => {
    const pixels = await sharp({
      create: {
        width: 2300,
        height: 2800,
        channels: 3,
        background: "blue"
      }
    })
      .png()
      .toBuffer()
    const asset = await stageChatImage("parent", "large-photo.png", Uint8Array.from(pixels).buffer)
    const normalized = await readChatImage("parent", asset.image!.id)
    const output = Buffer.from(normalized.image_url.url.split(",")[1], "base64")
    const metadata = await sharp(output).metadata()
    expect(metadata).toMatchObject({ format: "webp", width: 1682, height: 2048 })
    expect(output.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024)
  }, 30_000)

  it("explains the safe pixel limit before decoding a photo larger than 16 megapixels", async () => {
    const pixels = await sharp({
      create: {
        width: 4001,
        height: 4000,
        channels: 3,
        background: "blue"
      }
    })
      .png()
      .toBuffer()
    await expect(
      stageChatImage("parent", "unsafe-photo.png", Uint8Array.from(pixels).buffer)
    ).rejects.toThrow(/1600 万像素/)
  }, 30_000)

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
