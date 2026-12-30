import { registerTestOriginal } from "../../tests/support/preview-origin"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { rename } from "node:fs/promises"
import { promises as nativeFs } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createServer } from "node:http"
import { EventEmitter } from "node:events"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import { MAX_MODEL_REQUEST_IMAGE_BYTES } from "../shared/chat-image-budget"
import type { FileJobTicket } from "../shared/file-jobs"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { transformSync } from "esbuild"
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages"
import sharp from "sharp"
import { buildAttachmentMessageParts, chatImageMarker } from "../shared/attachment-message-parts"
import { attachmentDisplayBlock, attachmentLabelRanges, compileAttachmentMessageV2 } from "../shared/attachment-message-v2"
import { checkpointDesktopImageMessageIds, checkpointHasChatImages,
  mergeCheckpointAuthorityTranscriptMessages } from "../shared/checkpoint-transcript"
import { threadIncarnationKey } from "../shared/thread-incarnation"
import type { ChatImageRef, FileAttachment } from "../shared/file-attachment"
import {
  createChatImageMiddleware,
  estimateChatImageTokens,
  materializeChatImages
} from "./agent/chat-image-middleware"
import { captureThreadIncarnation } from "./services/thread-incarnation"
import {
  abandonOldWorkspaceChatImages,
  assertImageInputOwner,
  approveChatImages,
  beginChatImageSubmission,
  bindBotChatImages,
  bindChatImages,
  boundChatImageReceipt,
  boundChatImages,
  copyBoundChatImages,
  copyMessageDocuments,
  captureDesktopImageAccess,
  getChatImageHistoryProjections,
  getUnconfirmedDesktopAttachmentMessageIds,
  getChatImageSize,
  getChatImageSubmissionStatus,
  hasReadableDesktopChatImages,
  settleContinuedChatImageSubmission,
  trackContinuedChatImageSubmission,
  continuedChatAttachmentDelivery,
  discardChatDraftImage,
  pinQueuedChatImages,
  readChatImage,
  readMessageChatImages,
  persistMessageDocuments,
  previewMessageDocument,
  previewMessageFigures,
  previewDraftFigures,
  stageChatImage,
  holdBotImageStage,
  sweepChatImageStorage,
  unpinQueuedChatImages
} from "./chat-images"
import * as db from "./db"

const state = vi.hoisted(() => ({ path: "", linkedLeaf: "", decodeGate: undefined as SharedArrayBuffer | undefined }))
vi.mock("./workspace-file-preview/client", () => ({
  getWorkspaceFilePreviewClient: () => ({
    readOfficeBytes: async (name: string, bytes: ArrayBuffer) =>
      (await import("./workspace-file-preview/office-preview")).parseOfficeFilePreview(Buffer.from(bytes), name, () => {})
  })
}))

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...fs,
    rename: vi.fn(fs.rename),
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
    const gate = !options.workerData.tempPath && state.decodeGate
    const pause = gate ? 'require("node:worker_threads").parentPort.once("message", () => { const latch = new Int32Array(require("node:worker_threads").workerData.gate); if(latch.length > 1) Atomics.store(latch, 1, 1); Atomics.wait(latch, 0, 0, 15000); });' : ""
    return new Worker(pause + "(function(require) {" + code + "})(" + load + ")", {
      ...options, workerData: { ...options.workerData, gate }, eval: true
    })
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
  it.each(["unknown", "rejected", "confirmed"] as const)(
    "keeps selected plain text out of later and forked prompts until confirmed (%s)", async status => {
      const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
      const { captureOrdinaryImageDraft } = await import("./workspace-chat-image")
      const { freezePlainAttachmentSubmission, verifyOrdinaryAttachmentDispatch } =
        await import("./ordinary-attachment-delivery")
      const { providerAttachmentHistory } = await import("./agent/chat-image-middleware")
      const candidates = await import("./models/image-candidates")
      const routeFingerprint = "b".repeat(64)
      const endpoint = vi.spyOn(candidates, "resolveAttachmentEndpoint")
        .mockReturnValue({ modelId: "custom:plain", capability: "text", routeFingerprint })
      const threadId = crypto.randomUUID(), fork = crypto.randomUUID(), messageId = crypto.randomUUID()
      db.createThread(threadId)
      db.createThread(fork)
      try {
        const scope = captureOrdinaryImageDraft(threadId, null, () => {})
        const file: FileAttachment = {
          filename: "selection.txt", filePath: "", attachmentId: "one", content: "PRIVATE_TEXT_BODY",
          size: 200, mimeType: "text/plain", truncated: true, textSource: { firstAuthorOffset: 0 },
          fairText: true, selectionEntry: "ordinary", selectionLocation: "末段",
          selection: { entry: "ordinary", text: "tail", figures: [] }
        }
        file.sourceSeal = ordinaryDocumentSeal(threadId, scope, file)
        const partsV2 = [{ type: "attachment" as const, attachmentId: "one" },
          { type: "text" as const, text: "D42_QUESTION" }]
        const inputs = { files: [file], userText: "D42_QUESTION", allowTextOnly: false, partsV2, routeFingerprint }
        const { message } = compileAttachmentMessageV2(partsV2, [file])
        const original = { threadId, userMessageId: messageId, message, attachmentPresentationV2: inputs }
        const freeze = (input: Parameters<typeof freezePlainAttachmentSubmission>[0]) =>
          freezePlainAttachmentSubmission(input, undefined, () => {})
        await expect(freeze({ ...original, userMessageId: "" })).rejects.toThrow()
        await expect(freeze({ ...original, attachmentPresentationV2: { ...inputs,
          routeFingerprint: "a".repeat(64) } })).rejects.toThrow()
        const structured = await freeze(original)
        expect(structured).not.toHaveProperty("attachmentPresentationV2")
        expect(structured).toMatchObject({ modelId: "custom:plain", attachmentInputs: inputs,
          attachmentDelivery: { routeFingerprint, mode: "text", omittedImages: 0 } })
        const claim = beginChatImageSubmission(structured)
        if (!claim || !("owner" in claim)) throw new Error("missing text admission")
        try {
          const validate = await verifyOrdinaryAttachmentDispatch(structured, undefined, () => {})
          validate!()
          if (status === "confirmed") {
            const { plainAttachmentPresentation } = await import("./ordinary-attachment-delivery")
            const { BUILTIN_BROWSER_PROMPT_PREFIX, BUILTIN_BROWSER_NO_SCREENSHOT_PROMPT_PREFIX } =
              await import("../shared/user-input-transport")
            const { formatSkillUseBlock } = await import("../shared/skill-use-block")
            const { appendBtwReferences } = await import("../shared/btw-references")
            const check = (body: string) => verifyOrdinaryAttachmentDispatch(
              { ...structured, message: body }, undefined, () => {})
            const quote = "引用原消息\n> PRIVATE_HEAD\n\n"
            for (const body of [
              quote + message,
              BUILTIN_BROWSER_PROMPT_PREFIX + quote + message,
              appendBtwReferences(message.trim(), [{ text: "PRIVATE_HEAD" }])
            ]) {
              expect(() => plainAttachmentPresentation(body, inputs)).toThrow(/额外引用/)
              await expect(check(body)).rejects.toThrow(/额外引用/)
            }
            for (const prefix of [BUILTIN_BROWSER_PROMPT_PREFIX, BUILTIN_BROWSER_NO_SCREENSHOT_PROMPT_PREFIX])
              expect(await check(prefix + message)).toBeTypeOf("function")
            const skill = { name: "demo", path: "/demo/SKILL.md" }
            vi.doMock("./ipc/skills", () => ({
              listAllSkills: async () => [], listPluginSkills: async () => [skill]
            }))
            try {
              const block = formatSkillUseBlock(skill)
              expect(await check(message.trim() + "\n\n" + block)).toBeTypeOf("function")
              const stale = formatSkillUseBlock({ ...skill, description: "PRIVATE_HEAD" })
              await expect(check(message.trim() + "\n\n" + stale)).rejects.toThrow(/技能信息/)
              await expect(check(message.trim() + quote + block)).rejects.toThrow(/额外引用/)
            } finally {
              vi.doUnmock("./ipc/skills")
            }
          }
          claim.owner.accept(message, [])
          claim.owner.start()
          claim.owner.dispatching()
          if (status === "confirmed") claim.owner.confirmed()
          if (status === "rejected") claim.owner.deliveryRejected()
          claim.owner.finish(status === "confirmed" ? "success" : "error")
        } finally { claim.owner.release() }
        expect(beginChatImageSubmission(structured)).toHaveProperty("replay")
        expect(() => continuedChatAttachmentDelivery(threadId, crypto.randomUUID(), true)).toThrow("原始投递记录")
        if (status !== "confirmed") expect(() => continuedChatAttachmentDelivery(threadId, messageId, true)).toThrow()
        else expect(continuedChatAttachmentDelivery(threadId, messageId, true)).toEqual({
          attachmentDelivery: structured.attachmentDelivery, attachmentDeliveryPreviouslyConfirmed: true
        })
        await copyBoundChatImages(threadId, fork, messageId)
        expect(boundChatImageReceipt(fork, messageId)?.preparedText)
          .toBe(status === "confirmed" ? message : undefined)
        for (const id of [threadId, fork]) {
          expect(getChatImageHistoryProjections(id, [messageId]).get(messageId)?.deliveryStatus).toBe(status)
          const follow = new HumanMessage({ id: "follow", content: "independent question" })
          const previous = new HumanMessage({ id: messageId, content: message })
          const history = providerAttachmentHistory(id, [previous, follow], { desktopHistory: {} })
          expect(history).toEqual(status === "confirmed" ? [previous, follow] : [follow])
        }
      } finally {
        endpoint.mockRestore()
        db.deleteThread(threadId)
        db.deleteThread(fork)
      }
    })

  it("binds deferred delivery to the active session, route, entry and tool capability", async () => {
    const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
    const { captureOrdinaryImageDraft } = await import("./workspace-chat-image")
    const { preflightOrdinaryAttachmentDelivery } = await import("./ordinary-attachment-delivery")
    const { invalidateSidebarSession } = await import("./services/sidebar-session")
    const candidates = await import("./models/image-candidates")
    const tools = await import("./models/document-tools")
    const routeFingerprint = "a".repeat(64)
    const endpoint = vi.spyOn(candidates, "resolveAttachmentEndpoint").mockReturnValue({
      modelId: "vision", capability: "vision", routeFingerprint
    })
    const ability = vi.spyOn(tools, "documentToolsFor").mockReturnValue("text")
    const previous = process.env.CMB_ATTACHMENT_ON_DEMAND
    const disabled = process.env.CMB_ATTACHMENT_V2_DISABLED
    vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
    const threadId = crypto.randomUUID()
    db.createThread(threadId)
    try {
      const scope = captureOrdinaryImageDraft(threadId, null, () => {})
      const file: FileAttachment = {
        filename: "long.docx", filePath: "", attachmentId: "one", content: "", size: 50000,
        mimeType: "application/octet-stream", truncated: false, textSource: { firstAuthorOffset: null },
        selectionEntry: "ordinary", deferredDelivery: crypto.randomUUID(), onDemand: true,
        inlineKey: crypto.randomUUID(), deferredRoute: routeFingerprint,
        selectionLocation: "按需读取",
        selection: { entry: "ordinary", text: "auto", inline: true, figures: [] }
      }
      file.sourceSeal = ordinaryDocumentSeal(threadId, scope, file)
      const check = (input = file) => preflightOrdinaryAttachmentDelivery({
        threadId, workspacePath: null, modelId: "vision", files: [input],
        userText: input.fileInfoOnly ? "name?" : "", allowTextOnly: false, partsV2: [
          { type: "attachment", attachmentId: "one" },
          ...(input.fileInfoOnly ? [{ type: "text" as const, text: "name?" }] : [])
        ]
      }, () => {})
      const accepted = await check()
      expect(accepted.compiledV2?.message).toContain("long.docx")
      expect(accepted.compiledV2?.message).not.toContain(file.inlineKey!)
      await expect(check({ ...file, content: "leak" })).rejects.toThrow()
      await expect(check({ ...file, inlineKey: crypto.randomUUID() })).rejects.toThrow()
      await expect(check({ ...file, deferredRoute: "b".repeat(64) })).rejects.toThrow()
      await expect(check({ ...file, deferredDelivery: undefined })).rejects.toThrow()
      await expect(check({ ...file, deferredDelivery: crypto.randomUUID() })).rejects.toThrow()
      vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", "ordinary")
      await expect(check()).rejects.toThrow()
      vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", "")
      ability.mockReturnValue("none")
      await expect(check()).rejects.toThrow()
      ability.mockReturnValue("image")
      const info: FileAttachment = {
        ...file, fileInfoOnly: true, onDemand: undefined, inlineKey: undefined,
        selectionLocation: "仅文件名和大小", selection: { entry: "ordinary", text: "none", figures: [] }
      }
      info.sourceSeal = ordinaryDocumentSeal(threadId, scope, info)
      const separate = { ...info, attachmentId: "two", deferredDelivery: crypto.randomUUID() }
      separate.sourceSeal = ordinaryDocumentSeal(threadId, scope, separate)
      const { validateOrdinaryAttachmentInputs } = await import("../shared/ordinary-attachment-delivery")
      expect(() => validateOrdinaryAttachmentInputs({
        files: [info, separate], userText: "names?", allowTextOnly: false
      })).toThrow("不同批次")
      expect((await check(info)).compiledV2?.message).toContain("long.docx")
      await expect(check({ ...info, fileInfoOnly: undefined })).rejects.toThrow()
      for (const text of ["auto", "head"] as const) {
        const direct: FileAttachment = {
          ...info, fileInfoOnly: undefined, content: "DIRECT_ONLY", size: 18000,
          mimeType: "text/plain", textSource: { firstAuthorOffset: 0 },
          selectionLocation: "正文", selection: { entry: "ordinary", text, figures: [] }
        }
        direct.sourceSeal = ordinaryDocumentSeal(threadId, scope, direct)
        expect((await check(direct)).compiledV2?.message).toContain("DIRECT_ONLY")
        endpoint.mockReturnValue({ modelId: "vision", capability: "vision", routeFingerprint: "b".repeat(64) })
        await expect(check(direct)).rejects.toThrow("接收端")
        await expect(check(info)).rejects.toThrow("接收端")
        await expect(check({ ...direct, deferredRoute: "b".repeat(64) })).rejects.toThrow()
        await expect(check({ ...direct, deferredRoute: undefined })).rejects.toThrow()
        endpoint.mockReturnValue({ modelId: "vision", capability: "vision", routeFingerprint })
      }
      invalidateSidebarSession()
      await expect(check(info)).rejects.toThrow()
      await expect(check()).rejects.toThrow()
    } finally {
      endpoint.mockRestore()
      ability.mockRestore()
      vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", previous)
      vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", disabled)
      db.deleteThread(threadId)
    }
  })

  it("rejects an old detached reply on a narrowed request with an actual image", async () => {
    const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
    const { captureOrdinaryImageDraft } = await import("./workspace-chat-image")
    const { preflightOrdinaryAttachmentDelivery, verifyOrdinaryAttachmentDispatch } =
      await import("./ordinary-attachment-delivery")
    const candidates = await import("./models/image-candidates")
    const endpoint = vi.spyOn(candidates, "resolveAttachmentEndpoint").mockReturnValue({
      modelId: "vision", capability: "vision", routeFingerprint: "a".repeat(64)
    })
    const threadId = crypto.randomUUID()
    db.createThread(threadId)
    try {
      const png = await sharp({ create: { width: 7, height: 4, channels: 3, background: "blue" } }).png().toBuffer()
      const image = { ...await stageChatImage(threadId, "file.png", Uint8Array.from(png).buffer,
        { draftWorkspace: "" }), attachmentId: "figure" }
      const file: FileAttachment = {
        filename: "report.txt", filePath: "", attachmentId: "one", content: "SENT_TAIL",
        size: 200, mimeType: "text/plain", truncated: true, textSource: { firstAuthorOffset: 0 },
        fairText: true, selectionEntry: "ordinary", selectionLocation: "末段",
        selection: { entry: "ordinary", text: "tail", figures: [] }
      }
      file.sourceSeal = ordinaryDocumentSeal(threadId, captureOrdinaryImageDraft(threadId, null, () => {}), file)
      const inputs = { files: [file, image], userText: "QUESTION", allowTextOnly: false, partsV2: [
        { type: "text" as const, text: "QUESTION" }, { type: "attachment" as const, attachmentId: "one" },
        { type: "attachment" as const, attachmentId: "figure" }
      ] }
      const { compiledV2, fileSummaries, ...scope } = await preflightOrdinaryAttachmentDelivery({
        ...inputs, threadId, workspacePath: null, modelId: "vision"
      }, () => {})
      expect(fileSummaries).toHaveLength(2)
      const check = (message: string) => verifyOrdinaryAttachmentDispatch({
        message, threadId, userMessageId: crypto.randomUUID(), modelId: "vision",
        chatImages: compiledV2!.chatImages, attachmentInputs: inputs, attachmentDelivery: scope
      }, undefined, () => {})
      await expect(check("引用原消息\n> PRIVATE_HEAD\n\n" + compiledV2!.message)).rejects.toThrow(/额外引用/)
      expect(await check(compiledV2!.message)).toBeTypeOf("function")
    } finally {
      endpoint.mockRestore()
      db.deleteThread(threadId)
    }
  })

  it("seals the selected range and rejects changing or widening it after allocation", async () => {
    const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
    const { captureOrdinaryImageDraft } = await import("./workspace-chat-image")
    const { DraftTextCandidates } = await import("./draft-text-candidates")
    const threadId = crypto.randomUUID()
    db.createThread(threadId)
    try {
      const scope = captureOrdinaryImageDraft(threadId, null, () => {})
      const seal = (file: FileAttachment) => ordinaryDocumentSeal(threadId, scope, file)
      const jobs = new DraftTextCandidates()
      const draft = jobs.preview(1, threadId, { filename: "same.txt", filePath: "private",
        content: "SECRETshownSECRET", attachmentId: "doc", size: 100, mimeType: "text/plain",
        selectionEntry: "ordinary", truncated: false, textSource: { firstAuthorOffset: 0 } }, 30, seal)
      const selection = { entry: "ordinary" as const, text: { start: 6, end: 11 }, figures: [] }
      const [file] = jobs.allocate(1, threadId, [{ ...draft, selection }], 5, seal)
      expect(file.content).toBe("shown")
      const { displayFile } = await import("./sent-document")
      expect(displayFile(file)).toMatchObject({ selectionLocation: "第 7–11 个字符" })
      expect(displayFile(file)).not.toHaveProperty("selection")
      expect(displayFile(file)).not.toHaveProperty("sourceSeal")
      expect(file.sourceSeal).toBe(seal(file))
      expect(file.sourceSeal).not.toBe(seal({ ...file, content: draft.content }))
      expect(file.sourceSeal).not.toBe(seal({ ...file, selection: { ...selection, text: "all" } }))
      expect(() => jobs.allocate(1, threadId, [{ ...draft, selection, content: "changed" }], 30, seal)).toThrow()
      expect(() => jobs.allocate(1, threadId, [file], 30, seal)).toThrow()
    } finally { db.deleteThread(threadId) }
  })
  it("binds an unopened document to its signed empty draft and blocks raw submission", async () => {
    const { captureOrdinaryImageDraft } = await import("./workspace-chat-image")
    const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
    const { validateOrdinaryAttachmentInputs } = await import("../shared/ordinary-attachment-delivery")
    const { preflightOrdinaryAttachmentDelivery } = await import("./ordinary-attachment-delivery")
    const threadId = crypto.randomUUID()
    db.createThread(threadId)
    try {
      const scope = captureOrdinaryImageDraft(threadId, null, () => {})
      const file: FileAttachment = {
        filename: "report.docx", filePath: "", mimeType: "application/octet-stream", size: 922,
        content: "", truncated: false, textSource: { firstAuthorOffset: null },
        selectionEntry: "ordinary", selection: { entry: "ordinary", text: "auto", figures: [] },
        attachmentId: "doc", draftTextToken: crypto.randomUUID(), deferredDocument: true
      }
      file.sourceSeal = ordinaryDocumentSeal(threadId, scope, file)
      expect(ordinaryDocumentSeal(threadId, scope, { ...file, deferredDocument: undefined }))
        .not.toBe(file.sourceSeal)
      const request = { files: [file], threadId, workspacePath: null, userText: "read", allowTextOnly: false }
      validateOrdinaryAttachmentInputs(request)
      for (const override of [{ content: "forged" }, { filePath: "other" }, { inlineKey: "old" },
        { draftTextToken: undefined }, { sourceSeal: undefined }, { image: {} }]) {
        expect(() => validateOrdinaryAttachmentInputs({
          ...request, files: [{ ...file, ...override } as FileAttachment]
        })).toThrow()
      }
      await expect(preflightOrdinaryAttachmentDelivery(request, () => {})).rejects.toThrow("还未准备好发送")
    } finally {
      db.deleteThread(threadId)
    }
  })

  it.each([24_000, 48_000])("retains local figures for automatic %i text delivery without granting model pixels", async budget => {
    const { captureOrdinaryImageDraft, stageOrdinaryDocument } = await import("./workspace-chat-image")
    const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
    const { DraftTextCandidates } = await import("./draft-text-candidates")
    const { pendingDocumentPreviews } = await import("./sent-document")
    const threadId = crypto.randomUUID(), messageId = crypto.randomUUID(), owner = 232
    db.createThread(threadId)
    const scope = captureOrdinaryImageDraft(threadId, null, () => {})
    const seal = (file: FileAttachment) => ordinaryDocumentSeal(threadId, scope, file)
    const content = "文".repeat(24_000) + "【图 1】ending"
    const figureAnchors = [{ index: 0, start: 24_000, end: 24_005 }]
    const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: "blue" } }).png().toBuffer()
    const file = await stageOrdinaryDocument(threadId, { filename: "report.docx", filePath: "",
      size: 91_000, mimeType: "application/test", content, truncated: false, figureAnchors,
      embeddedImageCount: 1, textSource: { firstAuthorOffset: 0 },
      documentImages: [{ index: 0, sourceIndex: 0, extension: ".png", bytes: Uint8Array.from(png).buffer }]
    }, scope)
    expect(seal({ ...file, wordDrawingOrder: ["EMF", null] })).not.toBe(file.sourceSeal)
    expect(seal({ ...file, documentFigureNumbers: [2] })).not.toBe(file.sourceSeal)
    const jobs = new DraftTextCandidates()
    const { persistPlainAttachmentInput } = await import("./bots/fork-input-projection")
    const { visualDocx } = await import("../../tests/support/document-attachment-fixtures.mjs")
    const source = { ...file, attachmentId: "doc", selectionEntry: "ordinary" as const }
    await registerTestOriginal(directory, threadId, source, visualDocx([png]))
    const draft = jobs.preview(owner, "draft", source, budget, seal)
    const files = jobs.allocate(owner, "draft", [{ ...draft,
      selection: { entry: "ordinary", text: "auto", figures: [] }
    }], budget, seal, false, true, pendingDocumentPreviews, undefined,
      { threadId, check: assertImageInputOwner })
    const partsV2 = [{ type: "attachment" as const, attachmentId: "doc" }]
    const inputs = { files, partsV2, userText: "", allowTextOnly: false }
    const { message, displayMessage, chatImages } = compileAttachmentMessageV2(partsV2, files)
    const fork = crypto.randomUUID()
    const row = { id: messageId, role: "user" as const, created_at: new Date(),
      content: [attachmentDisplayBlock(displayMessage, attachmentLabelRanges(displayMessage, inputs))] }
    try {
      db.createThread(fork)
      expect(chatImages).toHaveLength(0)
      expect(message).not.toContain("【图 1】")
      for (const thread of [threadId, fork]) {
        db.upsertThreadMessages(thread, [row])
        persistPlainAttachmentInput(thread, messageId, displayMessage, message)
      }
      const id = file.embeddedImages![0].id
      // Queued sends consume the draft before admission. A held file grants no send rights.
      await discardChatDraftImage(threadId, null, id)
      expect(pendingDocumentPreviews.holds(threadId, id)).toBe(true)
      expect(pendingDocumentPreviews.holds(fork, id)).toBe(false)
      expect(() => assertImageInputOwner(threadId, id)).toThrow()
      const { PendingDocumentPreviews } = await import("./sent-document")
      const expired = new PendingDocumentPreviews(100_000, 0)
      expired.remember(owner, files[0], file, { threadId, check: () => {} })
      expect(expired.holds(threadId, id)).toBe(false)
      expect(expired.take(owner, files[0], seal)).toBeUndefined()
      const revoked = new PendingDocumentPreviews()
      revoked.remember(owner, files[0], file, { threadId, check: assertImageInputOwner })
      expect(revoked.holds(threadId, id)).toBe(false)
      const fallback = revoked.take(owner, files[0], seal)
      expect(fallback?.content).toBe(content)
      expect(fallback?.embeddedImages).toBeUndefined()
      await sweepChatImageStorage()
      persistMessageDocuments(threadId, messageId, displayMessage, inputs, false, owner)
      expect(pendingDocumentPreviews.holds(threadId, id)).toBe(false)
      await copyMessageDocuments(threadId, fork, [messageId])
      await sweepChatImageStorage()
      for (const thread of [threadId, fork]) {
        const document = await previewMessageDocument(thread, messageId, {
          position: 0, filename: file.filename
        }, () => {})
        expect(document?.file).toMatchObject({ content, figureAnchors })
        expect(document?.preview?.office?.images).toHaveLength(1)
        expect(document?.preview?.office).toMatchObject({ kind: "docx", html: expect.stringContaining("Row 1") })
        // An old scoped image request still works, but FileViewer uses the verified original only.
        expect(document?.figures).toBeUndefined()
        const read = () => previewMessageFigures(thread, messageId,
          { kind: "full", ids: ["local:" + id] }, () => {})
        expect((await read())[0].url).toMatch(/^data:image/)
        expect(await previewMessageFigures(thread, messageId, { kind: "manifest" }, () => {})).toEqual([])
        expect(boundChatImageReceipt(thread, messageId)).toBeFalsy()
        db.getDb().run("UPDATE thread_messages SET content_json='[]' WHERE thread_id=?", [thread])
        await expect(read()).rejects.toThrow()
      }
    } finally {
      pendingDocumentPreviews.expire(Date.now(), owner)
      db.deleteThread(threadId)
      db.deleteThread(fork)
      await sweepChatImageStorage()
    }
  })
  it.each([24_000, 48_000])("keeps the same signed text and figure beyond a %i model budget", async budget => {
    const { captureOrdinaryImageDraft, stageOrdinaryDocument } = await import("./workspace-chat-image")
    const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
    const { DraftTextCandidates } = await import("./draft-text-candidates")
    const { pendingDocumentPreviews } = await import("./sent-document")
    const threadId = crypto.randomUUID(), messageId = crypto.randomUUID(), owner = 232
    db.createThread(threadId)
    const scope = captureOrdinaryImageDraft(threadId, null, () => {})
    const seal = (file: FileAttachment) => ordinaryDocumentSeal(threadId, scope, file)
    const content = "文".repeat(24_000) + "【图 1】ending"
    const figureAnchors = [{ index: 0, start: 24_000, end: 24_005 }]
    const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: "blue" } }).png().toBuffer()
    const file = await stageOrdinaryDocument(threadId, { filename: "report.docx", filePath: "",
      size: 91_000, mimeType: "application/test", content, truncated: false, figureAnchors,
      embeddedImageCount: 1, textSource: { firstAuthorOffset: 0 },
      documentImages: [{ index: 0, sourceIndex: 0, extension: ".png", bytes: Uint8Array.from(png).buffer }]
    }, scope)
    const jobs = new DraftTextCandidates()
    const source = { ...file, attachmentId: "doc" }
    await registerTestOriginal(directory, threadId, source)
    const draft = jobs.preview(owner, "draft", source, budget, seal)
    const files = jobs.allocate(owner, "draft", [draft], budget, seal, false, true, pendingDocumentPreviews)
    jobs.release(owner, draft.draftTextToken)
    const partsV2 = [{ type: "attachment" as const, attachmentId: "doc" }]
    const inputs = { files, partsV2, userText: "", allowTextOnly: true }
    const { message, displayMessage, chatImages } = compileAttachmentMessageV2(partsV2, files, true)
    expect(message.includes("ending")).toBe(budget === 48_000)
    expect(message).not.toContain("【图 1】")
    if (budget === 24_000) expect(JSON.stringify(inputs)).not.toContain("ending")
    const claim = beginChatImageSubmission({ threadId, userMessageId: messageId, message, chatImages,
      modelId: "test", attachmentInputs: inputs, attachmentDelivery: {
        modelId: "test", version: 1, mode: "text", capability: "text", omittedImages: 1 } })
    if (!claim || !("owner" in claim)) throw new Error("missing claim")
    try {
      db.upsertThreadMessages(threadId, [{ id: messageId, role: "user", created_at: new Date(),
        content: [attachmentDisplayBlock(displayMessage, attachmentLabelRanges(displayMessage, inputs))] }])
      claim.owner.accept(message, [])
      persistMessageDocuments(threadId, messageId, displayMessage, inputs, true, owner)
      const result = await previewMessageDocument(threadId, messageId, {
        position: 0, filename: file.filename, parentAttachmentId: chatImages[0].parentAttachmentId
      }, () => {})
      expect(result?.file).toMatchObject({ content, figureAnchors, truncated: false, filePath: "" })
      expect(result?.file).not.toHaveProperty("previewTextKey")
      expect(boundChatImageReceipt(threadId, messageId)?.preparedText).toBe(message)
    } finally {
      claim.owner.release()
      pendingDocumentPreviews.expire(Date.now(), owner)
      db.deleteThread(threadId)
      await sweepChatImageStorage()
    }
  })

  it("requires the original owner and current signed allocation even for plain V2 previews", async () => {
    const { persistPlainAttachmentInput } = await import("./bots/fork-input-projection")
    const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
    const { captureOrdinaryImageDraft } = await import("./workspace-chat-image")
    const { DraftTextCandidates } = await import("./draft-text-candidates")
    const { pendingDocumentPreviews } = await import("./sent-document")
    const threadId = crypto.randomUUID(), other = crypto.randomUUID(), owner = 233
    db.createThread(threadId)
    db.createThread(other)
    const scope = captureOrdinaryImageDraft(threadId, null, () => {})
    const seal = (file: FileAttachment) => ordinaryDocumentSeal(threadId, scope, file)
    const jobs = new DraftTextCandidates()
    const allocate = async (suffix: string) => {
      const original = { filename: "same.txt", filePath: "private", content: "body" + suffix,
        attachmentId: "doc", size: 100, mimeType: "text/plain", truncated: false }
      await registerTestOriginal(directory, threadId, original)
      const draft = jobs.preview(owner, "draft", original, 4, seal)
      return jobs.allocate(owner, "draft", [draft], 4, seal, false, false, pendingDocumentPreviews)[0]
    }
    const send = async (file: FileAttachment, thread = threadId, caller = owner) => {
      const id = crypto.randomUUID(), partsV2 = [{ type: "attachment" as const, attachmentId: "doc" }]
      const inputs = { files: [file], partsV2, userText: "", allowTextOnly: false }
      const { message, displayMessage } = compileAttachmentMessageV2(partsV2, [file])
      db.upsertThreadMessages(thread, [{ id, role: "user", created_at: new Date(),
        content: [attachmentDisplayBlock(displayMessage, attachmentLabelRanges(displayMessage, inputs))] }])
      persistPlainAttachmentInput(thread, id, displayMessage, message)
      persistMessageDocuments(thread, id, displayMessage, inputs, false, caller)
      return (await previewMessageDocument(thread, id, { position: 0, filename: file.filename }, () => {}))?.file
    }
    try {
      const a = await allocate("A")
      expect(await send(a, other)).toBeUndefined()
      expect(await send({ ...a, sourceSeal: undefined, previewTextKey: undefined })).toBeUndefined()
      expect(await send({ ...a, content: "fake" })).toBeUndefined()
      expect(await send(a, threadId, owner + 1)).toMatchObject({ content: "body", truncated: true })
      expect(await send(a)).toMatchObject({ content: "bodyA", truncated: false })
      expect(await send(a)).toMatchObject({ content: "body", truncated: true })
      // Same name, card id and prefix. A queued allocation cannot adopt B's original.
      const b = await allocate("B")
      expect(a.sourceSeal).not.toBe(b.sourceSeal)
      expect(await send(a)).toBeUndefined()
      expect(await send({ ...a, previewOrigin: b.previewOrigin })).toBeUndefined()
      expect(await send({ ...b, previewTextKey: a.previewTextKey })).toBeUndefined()
      expect(await send(b)).toMatchObject({ content: "bodyB", truncated: false })
      const narrow: FileAttachment = { ...b, selectionEntry: "ordinary",
        selection: { entry: "ordinary", text: "head", figures: [] }, selectionLocation: "开头" }
      narrow.sourceSeal = seal(narrow)
      expect(await send(narrow)).toMatchObject({ content: "body" })
      const { originalDraftMatches } = await import("./preview-origin")
      expect(originalDraftMatches(b.previewOrigin!, b, false)).toBe(false)
      expect(await send(b)).toBeUndefined()
      const expired = await allocate("C")
      pendingDocumentPreviews.expire(Date.now() + 31 * 60_000)
      expect(await send(expired)).toMatchObject({ content: "body", truncated: true })
      const changed = await allocate("D")
      db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/other" }) })
      expect(await send(changed)).toBeUndefined()
      db.deleteThread(threadId)
      db.createThread(threadId)
      expect(await send(changed)).toBeUndefined()
    } finally {
      pendingDocumentPreviews.expire(Date.now(), owner)
      db.deleteThread(threadId)
      db.deleteThread(other)
    }
  })

  it.each(["images", "text"] as const)("previews the original V2 document, never the %s model prompt", async mode => {
    const { captureOrdinaryImageDraft, stageOrdinaryDocument } = await import("./workspace-chat-image")
    const threadId = "sent-" + mode, fork = threadId + "-fork", messageId = crypto.randomUUID()
    const metadata = { harnessProjectSession: { projectId: "p", kind: "chat" } }
    db.createThread(threadId, metadata)
    db.createThread(fork, metadata)
    const check = () => {}
    const count = mode === "images" ? 18 : 20
    const pixels = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer()
    const figureAnchors: { index: number; start: number; end: number }[] = []
    let content = "开头"
    const documentImages = Array.from({ length: count }, (_, index) => {
      const start = content.length
      content += "【图 " + (index + 1) + "】"
      figureAnchors.push({ index, start, end: content.length })
      content += "段落"
      return { index, sourceIndex: index, extension: ".png", bytes: Uint8Array.from(pixels).buffer }
    })
    content += "结尾"
    const scope = captureOrdinaryImageDraft(threadId, null, check)
    const original = { ...await stageOrdinaryDocument(threadId, {
      filename: "报告.docx", filePath: "private/source.docx", content, textSource: { firstAuthorOffset: 0 },
      size: pixels.length * count, mimeType: "application/test", truncated: false, embeddedImageCount: count,
      documentImages, figureAnchors
    }, scope), attachmentId: "doc" }
    const { ordinaryDocumentSeal } = await import("./ordinary-attachment-provenance")
    const { DraftTextCandidates } = await import("./draft-text-candidates")
    const seal = (file: FileAttachment) => ordinaryDocumentSeal(threadId, scope, file)
    const candidates = new DraftTextCandidates()
    const draft = candidates.preview(1, "draft", original, 30, seal)
    const [file] = candidates.allocate(1, "draft", [draft], 96000, seal, false, mode === "text")
    if (mode === "text") {
      expect(file.previewFigureOffsets).toHaveLength(count)
      expect(file.content).not.toContain("【图")
      expect(file.figureAnchors).toEqual([])
      expect(seal({ ...file, previewFigureOffsets: undefined })).not.toBe(file.sourceSeal)
    } else {
      expect(file.previewFigureOffsets).toBeUndefined()
      expect(file.sourceSeal).toEqual(original.sourceSeal)
    }
    const userText = "能看到结尾是什么文字吗"
    const partsV2 = [{ type: "attachment" as const, attachmentId: "doc" }, { type: "text" as const, text: userText }]
    const inputs = { files: [file], userText, partsV2, allowTextOnly: mode === "text" }
    if (mode === "text") {
      inputs.files.push({ filename: file.filename, filePath: "", content: "同名无图", size: 100,
        mimeType: file.mimeType, truncated: false, attachmentId: "other" })
      partsV2.unshift({ type: "attachment", attachmentId: "other" })
    }
    const { message, displayMessage, chatImages } = compileAttachmentMessageV2(partsV2, inputs.files, mode === "text")
    const claim = beginChatImageSubmission({ threadId, userMessageId: messageId, message, chatImages,
      modelId: "test", attachmentInputs: inputs, attachmentDelivery: {
        modelId: "test", version: 1, mode, capability: mode === "text" ? "text" : "vision",
        omittedImages: mode === "text" ? count : 0 } })
    if (!claim || !("owner" in claim)) throw new Error("missing claim")
    const row = { id: messageId, role: "user" as const, created_at: new Date(),
      content: [attachmentDisplayBlock(displayMessage, attachmentLabelRanges(displayMessage, inputs))] }
    db.upsertThreadMessages(threadId, [row])
    const prepared = message.replace("段落", "hook-private")
    const query = { position: mode === "text" ? 1 : 0, filename: file.filename,
      parentAttachmentId: chatImages[0].parentAttachmentId }
    try {
      claim.owner.accept(prepared, mode === "images" ? chatImages : [])
      claim.owner.start()
      claim.owner.dispatching()
      claim.owner.confirmed()
      claim.owner.finish("success")
      // Pre-snapshot receipts have all 18 markers, but no reliable boundary for hook additions.
      expect(await previewMessageDocument(threadId, messageId, query, check)).toBeNull()
      const manifest = await previewMessageFigures(threadId, messageId, { kind: "manifest" }, check)
      expect(manifest).toHaveLength(count)
      expect(manifest.every(ref => ref.cardPosition === query.position)).toBe(true)
      for (const doc of inputs.files) await registerTestOriginal(directory, threadId, doc)
      persistMessageDocuments(threadId, messageId, displayMessage, inputs, true)
      const preview = await previewMessageDocument(threadId, messageId, query, check)
      expect(preview?.file).toEqual({ filename: file.filename, filePath: "", content, figureAnchors,
        mimeType: file.mimeType, size: file.size, truncated: false })
      expect(boundChatImageReceipt(threadId, messageId)?.preparedText).toBe(prepared)
      expect(await previewMessageDocument(threadId, messageId, { ...query, parentAttachmentId: "other" }, check)).toBeNull()
      expect(await previewMessageDocument(threadId, messageId, { ...query, position: 1 - query.position }, check)).toBeNull()
      if (mode === "text") {
        const other = await previewMessageDocument(threadId, messageId, { position: 0, filename: file.filename }, check)
        expect(other?.file.content).toBe("同名无图")
      }
      db.upsertThreadMessages(fork, [row])
      await copyMessageDocuments(threadId, fork, [messageId])
      expect(await previewMessageDocument(fork, messageId, query, check)).toBeNull()
      await copyBoundChatImages(threadId, fork, messageId)
      expect(await previewMessageDocument(fork, messageId, query, check)).toEqual(preview)
      const renamed = crypto.randomUUID()
      expect(db.replaceThreadMessageId(threadId, messageId, renamed, "user")).toBe(true)
      expect(await previewMessageDocument(threadId, messageId, query, check)).toBeNull()
      expect(await previewMessageDocument(threadId, renamed, query, check)).toEqual(preview)
      db.updateThread(threadId, { metadata: JSON.stringify({ workspacePath: "/changed" }) })
      expect(await previewMessageDocument(threadId, renamed, query, check)).toBeNull()
      db.deleteThread(fork)
      expect(await previewMessageDocument(fork, messageId, query, check)).toBeNull()
    } finally {
      claim.owner.release()
      db.deleteThread(threadId)
      db.deleteThread(fork)
      await sweepChatImageStorage()
    }
  })

  it("previews plain V2 duplicate filenames by position without reading the private model input", async () => {
    const { persistPlainAttachmentInput, copyForkInputProjections } = await import("./bots/fork-input-projection")
    const threadId = "plain-previews", messageId = crypto.randomUUID(), fork = threadId + "-fork"
    db.createThread(threadId)
    db.createThread(fork)
    const files = ["first", "second"].map(content => ({ filename: "same.txt", filePath: "private",
      size: content.length, mimeType: "text/plain", content, truncated: false, attachmentId: content }))
    const partsV2 = files.map(file => ({ type: "attachment" as const, attachmentId: file.attachmentId })).reverse()
    const inputs = { files, userText: "", partsV2, allowTextOnly: false }
    const { displayMessage } = compileAttachmentMessageV2(partsV2, files)
    const row = { id: messageId, role: "user" as const, created_at: new Date(),
      content: [attachmentDisplayBlock(displayMessage, attachmentLabelRanges(displayMessage, inputs))] }
    const check = () => {}
    const query = { position: 0, filename: "same.txt" }
    try {
      db.upsertThreadMessages(threadId, [row])
      persistPlainAttachmentInput(threadId, messageId, displayMessage, "hook-private")
      expect(await previewMessageDocument(threadId, messageId, query, check)).toBeNull()
      for (const doc of inputs.files) await registerTestOriginal(directory, threadId, doc)
      persistMessageDocuments(threadId, messageId, displayMessage, inputs, false)
      expect((await previewMessageDocument(threadId, messageId, query, check))?.file.content).toBe("second")
      expect((await previewMessageDocument(threadId, messageId, { ...query, position: 1 }, check))?.file.content).toBe("first")
      expect(await previewMessageDocument(threadId, messageId, { ...query, filename: "other" }, check)).toBeNull()
      db.upsertThreadMessages(fork, [row])
      await copyMessageDocuments(threadId, fork, [messageId])
      copyForkInputProjections({ sourceThreadId: threadId, targetThreadId: fork, persistedMessages: [row],
        messages: [row], prepared: [] })
      expect((await previewMessageDocument(fork, messageId, query, check))?.file.content).toBe("second")
      const alias = crypto.randomUUID(), different = crypto.randomUUID()
      db.upsertThreadMessages(fork, [{ ...row, id: alias }, { ...row, id: different }])
      persistPlainAttachmentInput(fork, different, displayMessage, "other-private")
      expect(db.replaceThreadMessageId(fork, messageId, different, "user")).toBe(false)
      expect(db.replaceThreadMessageId(fork, messageId, alias, "user")).toBe(true)
      expect((await previewMessageDocument(fork, alias, query, check))?.file.content).toBe("second")
      const opening = previewMessageDocument(threadId, messageId, query, check)
      db.getDb().run("UPDATE thread_messages SET content_json='[]' WHERE thread_id=?", [threadId])
      expect(await opening).toBeNull()
      expect(await previewMessageDocument(threadId, messageId, query, check)).toBeNull()
    } finally {
      db.deleteThread(threadId)
      db.deleteThread(fork)
    }
  })

  it("copies fork previews one message at a time and skips missing or invalid bindings", async () => {
    const { persistPlainAttachmentInput } = await import("./bots/fork-input-projection")
    const source = "preview-page", target = "preview-page-fork"
    db.createThread(source)
    db.createThread(target)
    try {
      const ids = ["first", "changed", "last"]
      for (const id of ids) {
        const filename = "same.txt"
        const inputs = {
          files: [{ filename, attachmentId: id, filePath: "", content: id, truncated: false,
            size: id.length, mimeType: "text/plain" }],
          partsV2: [{ type: "attachment" as const, attachmentId: id }],
          userText: "", allowTextOnly: false
        }
        const { displayMessage } = compileAttachmentMessageV2(inputs.partsV2, inputs.files)
        const row = { id, role: "user" as const, created_at: new Date(),
          content: [attachmentDisplayBlock(displayMessage, attachmentLabelRanges(displayMessage, inputs))] }
        for (const thread of [source, target]) {
          db.upsertThreadMessages(thread, [row])
          persistPlainAttachmentInput(thread, id, displayMessage, "private-" + id)
        }
        for (const doc of inputs.files) await registerTestOriginal(directory, source, doc)
        persistMessageDocuments(source, id, displayMessage, inputs, false)
      }
      db.getDb().run("UPDATE thread_messages SET content_json='[]' WHERE thread_id=? AND message_id='changed'", [source])
      const bulkRead = vi.spyOn(db.getDb(), "exec")
      try {
        await copyMessageDocuments(source, target, ["missing", ...ids, "first"])
        expect(bulkRead.mock.calls.some(([sql]) => sql.includes("desktop_attachment_preview"))).toBe(false)
      } finally {
        bulkRead.mockRestore()
      }
      const read = (id: string) => previewMessageDocument(target, id, { position: 0, filename: "same.txt" }, () => {})
      expect((await read("first"))?.file.content).toBe("first")
      expect(await read("changed")).toBeNull()
      expect((await read("last"))?.file.content).toBe("last")
    } finally {
      db.deleteThread(source)
      db.deleteThread(target)
    }
  })

  it("counts standalone images when locating a file-info-only snapshot", async () => {
    const { snapshotDocuments, readDocumentSnapshot } = await import("./sent-document")
    const image = { filename: "image.png", filePath: "private", content: "", mimeType: "image/png",
      size: 10, truncated: false, image: { id: crypto.randomUUID(), filename: "image.png", width: 1, height: 1 } }
    const info = { filename: "old.doc", filePath: "private", content: "", mimeType: "application/octet-stream",
      size: 20, truncated: false, fileInfoOnly: true as const }
    const snapshots = snapshotDocuments({ files: [image, info], userText: "", allowTextOnly: false })
    expect(readDocumentSnapshot(snapshots, { position: 0, filename: image.filename })).toBeNull()
    expect(readDocumentSnapshot(snapshots, { position: 1, filename: "仅文件信息 · old.doc" }))
      .toEqual({ file: { ...info, filePath: "" } })
  })

  it("reclaims only unfinished direct and embedded image assets after reopening SQLite", async () => {
    const { beginPendingFileJob, registerPendingChatAsset, hasPendingFileJob } = await import("./db/file-job-receipts")
    const { acceptFileJobs, beginFileJob, recoverPendingFileJobs, rollbackPendingFileJob } = await import("./file-job-recovery")
    const { captureOrdinaryImageDraft, stageOrdinaryDocument } = await import("./workspace-chat-image")
    const threadId = "interrupted-image-jobs"
    const row = db.createThread(threadId)
    const owner = { threadId, workspacePath: null, incarnation: captureThreadIncarnation(row) }
    const scope = { kind: "thread" as const, threadId, workspacePath: null }
    const newJob = () => ({ token: crypto.randomUUID(), owner, scope })
    const lost = newJob(), accepted = newJob(), live = newJob()
    // Install one abandoned intent as if another Electron main process had staged it before dying.
    beginPendingFileJob(db.getDb(), lost)
    beginFileJob(accepted)
    beginFileJob(live)
    const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: "blue" } }).png().toBuffer()
    const stage = (token: string) => stageChatImage(threadId, "direct.png", Uint8Array.from(png).buffer,
      { draftWorkspace: "", fileJobToken: token })
    const abandoned = (await stage(lost.token)).image!.id
    const doc = await stageOrdinaryDocument(threadId, { filename: "chart.docx", filePath: "", content: "rows",
      size: 123, mimeType: "application/docx", truncated: false, embeddedImageCount: 2,
      documentImages: [0, 1].map(index => ({ index, sourceIndex: index, extension: ".png", bytes: Uint8Array.from(png).buffer })) },
      captureOrdinaryImageDraft(threadId, null, () => undefined), 1000, undefined, lost.token)
    const [orphan, pinned] = doc.embeddedImages!.map(image => image.id)
    db.getDb().run("INSERT INTO chat_image_input_owners VALUES (?,'message-pin',?,'')", [threadId, pinned])
    const delivered = (await stage(accepted.token)).image!.id
    const ongoing = (await stage(live.token)).image!.id
    acceptFileJobs(accepted, [{ token: accepted.token, attachmentId: "delivery", attempt: 1 }], false)
    const started = crypto.randomUUID()
    registerPendingChatAsset(db.getDb(), lost.token, started)
    const imageRoot = join(directory, "chat-images")
    const pathname = readdirSync(imageRoot, { recursive: true, encoding: "utf8" }).find(path => path.endsWith(abandoned + ".webp"))!
    const partial = join(imageRoot, dirname(pathname), started + ".tmp")
    writeFileSync(partial, "interrupted decoder")
    await db.closeDatabase()
    await db.initializeDatabase()
    // The private cache path can be replaced while the application is offline. Both
    // sweepers must leave externally linked directories and retryable evidence intact.
    const originalFolder = dirname(partial)
    const previousFolder = originalFolder + "-saved"
    const external = join(directory, "linked-image-cache")
    await nativeFs.mkdir(external)
    await nativeFs.writeFile(join(external, started + ".tmp"), "external")
    await nativeFs.rename(originalFolder, previousFolder)
    try {
      await nativeFs.symlink(external, originalFolder, process.platform === "win32" ? "junction" : "dir")
      await recoverPendingFileJobs()
      await sweepChatImageStorage()
      expect(hasPendingFileJob(db.getDb(), lost.token)).toBe(true)
      expect(await nativeFs.readFile(join(external, started + ".tmp"), "utf8")).toBe("external")
      await nativeFs.unlink(originalFolder)
    } finally {
      await nativeFs.rename(previousFolder, originalFolder)
    }
    await Promise.all([recoverPendingFileJobs(), recoverPendingFileJobs()])
    expect(hasPendingFileJob(db.getDb(), lost.token)).toBe(false)
    expect(hasPendingFileJob(db.getDb(), accepted.token)).toBe(false)
    expect(hasPendingFileJob(db.getDb(), live.token)).toBe(true)
    await expect(nativeFs.stat(partial)).rejects.toMatchObject({ code: "ENOENT" })
    for (const id of [abandoned, orphan]) expect(getChatImageSize(threadId, id)).toBeUndefined()
    for (const id of [pinned, delivered, ongoing]) expect(getChatImageSize(threadId, id)).toBeGreaterThan(0)
    expect(db.getDb().exec("SELECT message_id FROM chat_image_input_owners WHERE thread_id=? AND asset_id=?",
      [threadId, pinned])[0].values).toEqual([["message-pin"]])
    await rollbackPendingFileJob(live.token)
    expect(getChatImageSize(threadId, ongoing)).toBeUndefined()
  })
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

  it.each([
    { name: "ordinary", metadata: {}, count: 20 },
    { name: "legacy-near-limit", metadata: {}, count: 16 },
    { name: "project-chat", metadata: { harnessProjectSession: { projectId: "p", kind: "chat" } }, count: 1 },
    { name: "project-feature", metadata: { harnessFeature: { projectId: "p", slug: "feature" } }, count: 1 }
  ])("persists zero delivered pixels and authorized previews through replay and fork ($name)", async ({ name, metadata, count }) => {
    const { preflightOrdinaryAttachmentDelivery, verifyOrdinaryAttachmentDispatch } = await import("./ordinary-attachment-delivery")
    const { captureOrdinaryImageDraft, captureMessageImageHistory, stageOrdinaryDocument } = await import("./workspace-chat-image")
    const { submittedAttachmentImages } = await import("../shared/file-attachment")
    const candidates = await import("./models/image-candidates")
    const endpoint = vi.spyOn(candidates, "resolveAttachmentEndpoint")
      .mockReturnValue({ modelId: "custom:plain", capability: "text" })
    const threadId = "a2-" + name, fork = threadId + "-fork", messageId = crypto.randomUUID()
    db.createThread(threadId, metadata)
    db.createThread(fork, metadata)
    const assertSender = () => {}
    try {
      const scope = captureOrdinaryImageDraft(threadId, null, assertSender)
      const pixels = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer()
      const file = await stageOrdinaryDocument(threadId, {
        filename: "report.docx", filePath: "", content: "正文 【图 1】", textSource: { firstAuthorOffset: 0 },
        size: pixels.length * count, mimeType: "application/test", truncated: false, embeddedImageCount: count,
        documentImages: Array.from({ length: count }, (_, i) => ({ index: i, sourceIndex: i,
          extension: ".png", bytes: Uint8Array.from(pixels).buffer }))
      }, scope)
      if (name === "legacy-near-limit") {
        delete file.previewImageBytes
        const ids = submittedAttachmentImages([file]).map(ref => ref.id)
        const root = join(directory, "chat-images")
        const leaves = readdirSync(root, { encoding: "utf8", recursive: true })
        // Add a legal, ignorable RIFF chunk. Pixels stay decodable and the same file
        // sizes are measured by quota admission and by the authorized history gallery.
        const targetSize = (MAX_MODEL_REQUEST_IMAGE_BYTES - 32) / ids.length
        for (const id of ids) {
          const path = join(root, leaves.find(leaf => leaf.endsWith(id + ".webp"))!)
          const original = readFileSync(path)
          const padded = Buffer.alloc(targetSize)
          original.copy(padded)
          padded.writeUInt32LE(targetSize - 8, 4)
          padded.write("JUNK", original.length)
          padded.writeUInt32LE(targetSize - original.length - 8, original.length + 4)
          writeFileSync(path, padded)
        }
        expect(ids.reduce((sum, id) => sum + getChatImageSize(threadId, id)!, 0)).toBe(MAX_MODEL_REQUEST_IMAGE_BYTES - 32)
        const { registerFileJobs } = await import("./file-jobs")
        const frame = { url: "file:///app/index.html" }
        const sender = Object.assign(new EventEmitter(), { id: 57, mainFrame: frame, isDestroyed: () => false })
        const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
        const win = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow
        const handlers = new Map<string, (...args: unknown[]) => unknown>()
        const ipc = { handle: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn) }
        const stop = registerFileJobs(ipc as unknown as IpcMain, () => win)
        const call = async (name: string, ...args: unknown[]) => handlers.get("file-jobs:" + name)!(event, ...args)
        try {
          const budget = { count: 1, bytes: file.size, chars: file.content.length, images: count, imageBytes: 0, imageRefs: ids, jobIds: [] }
          const [ticket] = await call("reserve", { kind: "thread", threadId, workspacePath: null }, [{
            attachmentId: crypto.randomUUID(), attempt: 1, source: { kind: "bytes", filename: "extra.png", size: pixels.length }
          }], budget) as FileJobTicket[]
          await call("activate", ticket)
          await expect(call("run", ticket, Uint8Array.from(pixels).buffer, 0, budget)).rejects.toThrow(/24 MiB|上限|额度/)
          expect(readdirSync(root, { encoding: "utf8", recursive: true }).sort()).toEqual(leaves.sort())
        } finally { stop() }
      }
      const inputs = { files: [file], userText: "", allowTextOnly: false }
      const preflight = { ...inputs, threadId, workspacePath: null, modelId: "custom:plain" }
      const checked = await preflightOrdinaryAttachmentDelivery(preflight, assertSender)
      const { textAttachmentBlocks, fileSummaries, ...attachmentDelivery } = checked
      expect(fileSummaries).toEqual([expect.objectContaining({ filename: "report.docx", imageCount: count })])
      expect(attachmentDelivery).toMatchObject({ mode: "text", omittedImages: count })
      expect(textAttachmentBlocks).toContain("正文 【图 1】")
      expect(textAttachmentBlocks).not.toContain('media="image"')
      await expect(preflightOrdinaryAttachmentDelivery({ ...preflight, files: [{ ...file,
        content: "替换正文" }] }, assertSender)).rejects.toThrow()
      await expect(preflightOrdinaryAttachmentDelivery({ ...preflight, threadId: fork }, assertSender)).rejects.toThrow()
      const chatImages = submittedAttachmentImages([file])
      const request = { threadId, userMessageId: messageId, modelId: checked.modelId, message: textAttachmentBlocks!,
        chatImages, attachmentInputs: inputs, attachmentDelivery }
      await expect(verifyOrdinaryAttachmentDispatch({ ...request, attachmentInputs: { ...inputs, userText: "正文" } },
        undefined, assertSender)).rejects.toThrow()
      await expect(verifyOrdinaryAttachmentDispatch({ ...request, chatImages: [] }, undefined, assertSender)).rejects.toThrow()
      pinQueuedChatImages(threadId, null, messageId, chatImages.map(x => x.id))
      for (const ref of chatImages) await discardChatDraftImage(threadId, null, ref.id)
      const admission = beginChatImageSubmission(request)
      if (!admission || !("owner" in admission)) throw new Error("missing claim")
      const authorize = await verifyOrdinaryAttachmentDispatch(request, undefined, assertSender)
      authorize!()
      admission.owner.accept(request.message, [])
      admission.owner.start()
      const bodies: string[] = []
      const server = createServer(async (request, response) => {
        let body = ""
        for await (const chunk of request) body += chunk.toString()
        bodies.push(body)
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ model: "sample", choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }
        ] }))
      })
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      try {
        const address = server.address()
        if (!address || typeof address === "string") throw new Error("unexpected loopback address")
        const { getModelInstance } = await import("./agent/runtime")
        const model = getModelInstance({ id: "plain", model: "sample", apiKey: "fixture",
          baseUrl: "http://127.0.0.1:" + address.port + "/v1", inputModalities: ["text"] }, undefined, 2,
        "agent", undefined, assertSender, { mode: "text", attempt: () => {
          admission.owner.dispatching()
          expect(boundChatImageReceipt(threadId, messageId)?.deliveryStatus).toBe("pending")
          expect(() => admission.owner.dispatching()).toThrow()
        }, confirmed: admission.owner.confirmed })
        await model.invoke(await materializeChatImages(threadId,
          [new HumanMessage({ id: messageId, content: request.message })], "desktop", { textOnly: true }))
        expect(bodies).toHaveLength(1)
        expect(bodies[0]).toContain("正文 【图 1】")
        expect(bodies[0]).toContain(count + " 张图片未发送")
        expect(bodies[0]).not.toMatch(/image_url|data:image|media=\\"image/)
      } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
      // Simulate losing the final acknowledgement after confirmed HTTP and before the graph reports success.
      if (name !== "ordinary") admission.owner.finish("success")
      admission.owner.release()
      if (name === "ordinary") {
        await db.closeDatabase()
        await db.initializeDatabase()
      }
      await sweepChatImageStorage()
      expect(getChatImageSubmissionStatus(threadId, messageId)).toBe("succeeded")
      expect(continuedChatAttachmentDelivery(threadId, messageId)).toEqual({ attachmentDelivery,
        attachmentDeliveryPreviouslyConfirmed: true })
      expect(boundChatImages(threadId, messageId)).toEqual([])
      expect(await hasReadableDesktopChatImages(threadId, [messageId])).toBe(false)
      const replay = beginChatImageSubmission(request)
      expect(replay && "replay" in replay).toBe(true)
      expect(() => beginChatImageSubmission({ ...request, attachmentDelivery: { ...attachmentDelivery, mode: "images" } })).toThrow()
      expect(() => beginChatImageSubmission({ ...request, attachmentInputs: undefined, attachmentDelivery: undefined })).toThrow()
      const preview = captureMessageImageHistory(threadId, null, assertSender)
      const manifest = await previewMessageFigures(threadId, messageId, { kind: "manifest" }, preview.assertCurrent)
      expect(manifest).toHaveLength(count)
      expect(manifest.every(ref => ref.available)).toBe(true)
      expect(await previewMessageFigures(threadId, messageId, { kind: "thumbnail", ids: [manifest[0].id] },
        preview.assertCurrent)).toEqual([expect.objectContaining({ url: expect.stringMatching(/^data:image/) })])
      if (name === "legacy-near-limit") {
        const [last] = await previewMessageFigures(threadId, messageId, { kind: "full", ids: [manifest[count - 1].id] },
          preview.assertCurrent)
        expect(last?.url).toMatch(/^data:image\/webp;base64,/)
        expect(await sharp(Buffer.from(last.url!.split(",")[1], "base64")).metadata()).toMatchObject({ width: 2, height: 2 })
      }
      await copyBoundChatImages(threadId, fork, messageId)
      db.deleteThread(threadId)
      await sweepChatImageStorage()
      await expect(previewMessageFigures(threadId, messageId, { kind: "manifest" }, preview.assertCurrent)).rejects.toThrow()
      expect((await previewMessageFigures(fork, messageId, { kind: "manifest" }, assertSender)).every(ref => ref.available)).toBe(true)
      expect(boundChatImageReceipt(fork, messageId)).toMatchObject({ attachmentDelivery, images: [], deliveryStatus: "confirmed" })
    } finally {
      endpoint.mockRestore()
      db.deleteThread(threadId)
      db.deleteThread(fork)
    }
  }, 90_000)

  it.each([1, 4])("restores %i legacy candidates only from matching authorized workspace bytes", async count => {
    const { parseFileBytes } = await import("./file-parser")
    const { getFileAttachmentParserClient } = await import("./file-attachment-parser/client")
    const { preflightOrdinaryAttachmentDelivery } = await import("./ordinary-attachment-delivery")
    const { captureOrdinaryImageDraft, stageOrdinaryDocument } = await import("./workspace-chat-image")
    const candidates = await import("./models/image-candidates")
    const endpoint = vi.spyOn(candidates, "resolveAttachmentEndpoint").mockReturnValue({ modelId: "custom:plain", capability: "text" })
    const parser = vi.spyOn(getFileAttachmentParserClient(), "parse").mockImplementation(async (source, maxLength) =>
      parseFileBytes(source.fileName, source.bytes, maxLength, false, source.allowHtmlSource, undefined, source))
    const threadId = "legacy-evidence-" + count, workspace = join(directory, threadId)
    await nativeFs.mkdir(workspace)
    db.createThread(threadId, { workspacePath: workspace })
    try {
      const pixels = await sharp({ create: { width: 2, height: 2, channels: 3, background: "cyan" } }).png().toBuffer()
      const tag = '<img src="data:image/png;base64,' + pixels.toString("base64") + '">'
      const html = Buffer.from(tag.repeat(count) + "<figcaption>原图注</figcaption>")
      const filePath = join(workspace, "figure.html")
      await nativeFs.writeFile(filePath, html)
      const parsed = await parseFileBytes("figure.html", Uint8Array.from(html).buffer,
        undefined, true, false, undefined, { legacyImageLimit: 3 })
      const file = await stageOrdinaryDocument(threadId, { ...parsed, filePath },
        captureOrdinaryImageDraft(threadId, workspace, () => {}))
      const legacy = { ...file, textSource: undefined, sourceSeal: undefined, embeddedImageSources: undefined }
      expect(legacy.embeddedImages).toHaveLength(Math.min(3, count))
      const request = { threadId, workspacePath: workspace, modelId: "custom:plain", files: [legacy], userText: "", allowTextOnly: false }
      expect((await preflightOrdinaryAttachmentDelivery(request, () => {})).textAttachmentBlocks).toContain("原图注")
      expect(parser).toHaveBeenCalledTimes(1)
      await expect(preflightOrdinaryAttachmentDelivery({ ...request, files: [{ ...legacy, filePath: join(directory, "figure.html") }] },
        () => {})).rejects.toThrow("重新选择")
      expect(parser).toHaveBeenCalledTimes(1)
      await nativeFs.writeFile(filePath, Buffer.from(html.toString().replace("原图注", "新图注")))
      await expect(preflightOrdinaryAttachmentDelivery(request, () => {})).rejects.toThrow("重新选择")
      expect(parser).toHaveBeenCalledTimes(2)
    } finally {
      parser.mockRestore()
      endpoint.mockRestore()
      db.deleteThread(threadId)
    }
  }, 30_000)

  it.each(["unknown", "rejected"] as const)("retains a distinct provider result after %s and refuses replay", async result => {
    const pixels = await sharp({ create: { width: 1, height: 1, channels: 3, background: "blue" } }).png().toBuffer()
    const file = await stageChatImage(request.threadId, "report.png", Uint8Array.from(pixels).buffer, { draftWorkspace: "" })
    const input = { ...request, chatImages: [{ ...file.image!, slot: 0 }], userMessageId: crypto.randomUUID(), attachmentInputs: {
      files: [file], userText: "question", allowTextOnly: true }, attachmentDelivery: {
      version: 1 as const, mode: "text" as const, modelId: "plain", capability: "text" as const, omittedImages: 1 } }
    const claim = beginChatImageSubmission(input)
    if (!claim || !("owner" in claim)) throw new Error("missing claim")
    claim.owner.accept(input.message, [])
    claim.owner.start()
    claim.owner.finish("awaiting")
    claim.owner.release()
    const continuation = continuedChatAttachmentDelivery(input.threadId, input.userMessageId)!
    if (continuation.attachmentDeliveryPreviouslyConfirmed) throw new Error("expected first provider request")
    continuation.onAttachmentDeliveryAttempt()
    expect(() => continuation.onAttachmentDeliveryAttempt()).toThrow()
    if (result === "rejected") continuation.onAttachmentDeliveryRejected(400)
    settleContinuedChatImageSubmission(input.threadId, input.userMessageId, "error")
    expect(() => continuedChatAttachmentDelivery(input.threadId, input.userMessageId)).toThrow()
    expect(getChatImageSubmissionStatus(input.threadId, input.userMessageId)).toBe(result === "rejected" ? "rejected" : "unknown")
    expect(boundChatImageReceipt(input.threadId, input.userMessageId)?.deliveryStatus).toBe(result === "rejected" ? result : "pending")
    expect(beginChatImageSubmission(input)).toHaveProperty("replay")
  })

  it("keeps the shared pre-authorization invoke log free of document previews", () => {
    const source = readFileSync(new URL("./ipc/agent.ts", import.meta.url), "utf8")
    const log = source.match(/console\.log\("\[Agent\] Received invoke request:",\s*\{([^}]+)\}/)
    expect(log?.[1].split(",").map(field => field.trim())).toEqual(["threadId", "modelId"])
  })

  it.each([0, 8, 13])("separates goal controls and the ordered document at offset %i", async position => {
    const { plainAttachmentPresentation } = await import("./ordinary-attachment-delivery")
    const { parseGoalSlashCommand } = await import("./agent/goals/slash")
    const { formatSkillUseBlock } = await import("../shared/skill-use-block")
    const { compileAttachmentMessageV2 } = await import("../shared/attachment-message-v2")
    const example = formatSkillUseBlock({ name: "example", path: "example/SKILL.md" })
    const selection = { name: "chosen", path: "chosen/SKILL.md" }
    const file = { filename: "notes.txt", mimeType: "text/plain", filePath: "", truncated: false,
      attachmentId: "doc", content: "X".repeat(5000) + example, size: 6000 }
    const userText = "/goal compare"
    const partsV2 = [{ type: "text" as const, text: userText.slice(0, position) },
      { type: "attachment" as const, attachmentId: "doc" },
      { type: "text" as const, text: userText.slice(position) }]
    const inputs = { files: [file], userText, partsV2, allowTextOnly: false }
    const body = compileAttachmentMessageV2(partsV2, inputs.files).message.trim()
    for (const skill of [undefined, formatSkillUseBlock(selection)]) {
      const message = skill ? body + "\n\n" + skill : body
      const capture = vi.fn()
      const visible = plainAttachmentPresentation(message, inputs, capture)
      expect(visible).not.toContain(file.content)
      expect(message).toContain(file.content)
      const controls = capture.mock.calls[0][0]
      expect(controls.skillBlock).toBe(skill)
      const goal = parseGoalSlashCommand(message, controls)
      expect(goal).toMatchObject({ type: "set", text: "compare", displayText: "compare" })
      if (goal.type !== "set") throw new Error("goal missing")
      expect(goal.context?.transportSummary).toContain("notes.txt")
      expect(goal.context?.explicitSkill).toEqual(skill ? selection : undefined)
      expect(JSON.stringify(goal)).not.toContain("example")
      expect(parseGoalSlashCommand(message, { ...controls, userText: "/goal pause" }).type).toBe("invalid")
    }
  })

  it("matches only the primary layout when a side reference repeats the literal question", async () => {
    const { plainAttachmentPresentation } = await import("./ordinary-attachment-delivery")
    const { appendBtwReferences } = await import("../shared/btw-references")
    const text = "<attachment>"
    const inputs = { files: [], userText: text, partsV2: [{ type: "text" as const, text }], allowTextOnly: false }
    const quoted = appendBtwReferences(text, [{ text }])
    expect(plainAttachmentPresentation(quoted, inputs)).toBe(quoted)
    expect(() => plainAttachmentPresentation(appendBtwReferences("other", [{ text }]), inputs)).toThrow()
    expect(() => plainAttachmentPresentation(text + text, inputs)).toThrow()
  })

  it("keeps literal XML visible and a long plain document available to native-tail and fork recovery", async () => {
    const { plainAttachmentPresentation } = await import("./ordinary-attachment-delivery")
    const { compileAttachmentMessageV2, attachmentDisplayBlock } = await import("../shared/attachment-message-v2")
    const { createChatSearchPlan } = await import("../shared/chat-search-plan")
    const { projectChatSearchPlan } = await import("../shared/chat-search-index")
    const { copyForkInputProjections, persistPlainAttachmentInput, readForkInputProjections } = await import("./bots/fork-input-projection")
    const literal = '<attachment filename="sample" type="text/plain" size="1">\nL\n</attachment>'
    const file = { filename: "note.txt", mimeType: "text/plain", filePath: "", truncated: false,
      attachmentId: "note", content: "文".repeat(23950), size: 71850 }
    const parts = [{ type: "text" as const, text: literal }, { type: "attachment" as const, attachmentId: "note" }]
    const compiled = compileAttachmentMessageV2(parts, [file])
    const inputs = { files: [file], userText: literal, allowTextOnly: false, partsV2: parts }
    const visible = plainAttachmentPresentation(compiled.message.trim(), inputs)
    expect(visible).toBe(literal + "📎 note.txt")
    const { appendBtwReferences } = await import("../shared/btw-references")
    const refs = [{ text: "literal quote" }]
    const suffix = "\n\n<CMBDEVCLAW-SKILL-USE-V1><name>test</name><path>test/SKILL.md</path></CMBDEVCLAW-SKILL-USE-V1>"
    expect(plainAttachmentPresentation(appendBtwReferences(compiled.message.trim(), refs) + suffix, inputs))
      .toBe(appendBtwReferences(visible, refs) + suffix)
    expect(plainAttachmentPresentation(literal, { ...inputs, files: [], partsV2: [parts[0]] })).toBe(literal)
    const row = { role: "user" as const, id: crypto.randomUUID(), content: [attachmentDisplayBlock(visible)], created_at: new Date() }
    const source = crypto.randomUUID(), target = crypto.randomUUID()
    db.createThread(source)
    db.createThread(target)
    try {
      db.upsertThreadMessages(source, [row])
      const stored = db.getThreadMessagesByIds(source, [row.id])[0]
      const segments = projectChatSearchPlan(createChatSearchPlan("user", stored.content))
      expect(segments.map(s => s.text).join("")).toContain(literal)
      persistPlainAttachmentInput(source, row.id, visible, compiled.message)
      expect(readForkInputProjections(source, [row.id]).get(row.id)).toBe(compiled.message)
      expect(() => persistPlainAttachmentInput(source, row.id, "wrong", "new")).toThrow()
      expect(() => persistPlainAttachmentInput(source, row.id, visible, "replaced")).toThrow()
      db.upsertThreadMessages(target, [stored])
      copyForkInputProjections({ sourceThreadId: source, targetThreadId: target,
        messages: [stored], persistedMessages: [stored], prepared: [] })
      expect(readForkInputProjections(target, [row.id]).get(row.id)).toBe(compiled.message)
    } finally {
      db.deleteThread(source)
      db.deleteThread(target)
    }
  })

  it("sends confirmed desktop history alongside plain TXT only on its authorized vision endpoint", async () => {
    const { preflightOrdinaryAttachmentDelivery, verifyOrdinaryAttachmentDispatch } = await import("./ordinary-attachment-delivery")
    const { attachmentRequestImageMode } = await import("./agent/chat-image-plan")
    const { getModelInstance } = await import("./agent/runtime")
    const registry = await import("./models/registry")
    const storage = await import("./storage")
    const threadId = crypto.randomUUID(), previous = crypto.randomUUID(), current = crypto.randomUUID()
    db.createThread(threadId)
    const plain: import("./models/registry").ResolvedModelConfig = {
      id: "plain", name: "plain", model: "plain", source: "custom", ref: "custom:plain",
      apiKey: "fixture", baseUrl: "https://example.test/v1", inputModalities: ["text"] }
    const vision: typeof plain = { ...plain, id: "vision", model: "vision", ref: "custom:vision",
      inputModalities: ["text", "image"] }
    const catalog = vi.spyOn(registry, "getModelConfigs").mockReturnValue([plain, vision])
    const routing = vi.spyOn(storage, "getGlobalRoutingMode").mockReturnValue("auto")
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      model: "vision", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
    }))
    try {
      const png = await sharp({ create: { width: 7, height: 4, channels: 3, background: "blue" } }).png().toBuffer()
      const file = await stageChatImage(threadId, "prior.png", Uint8Array.from(png).buffer, { draftWorkspace: "" })
      const prior = { files: [file], userText: "Inspect", allowTextOnly: false }
      const priorText = prior.userText + buildAttachmentMessageParts([file]).attachmentModelBlocks
      const preflight = (modelId: string, inputs: typeof prior) => preflightOrdinaryAttachmentDelivery({
        ...inputs, threadId, workspacePath: null, modelId
      }, () => {})
      const { fileSummaries: priorSummary, ...priorScope } = await preflight(plain.ref, prior)
      expect(priorSummary?.[0].mode).toBe("images")
      expect(priorScope.modelId).toBe(vision.ref)
      const images = [{ id: file.image!.id, filename: file.filename, slot: 0 }]
      const claim = beginChatImageSubmission({ threadId, userMessageId: previous, modelId: vision.ref,
        message: priorText, chatImages: images, attachmentInputs: prior, attachmentDelivery: priorScope })
      if (!claim || !("owner" in claim)) throw new Error("missing admission")
      try {
        claim.owner.accept(priorText, images)
        claim.owner.start()
        claim.owner.dispatching()
        claim.owner.confirmed()
        claim.owner.finish("success")
      } finally { claim.owner.release() }
      const inputs = { files: [{ filename: "plain.txt", filePath: "", mimeType: "text/plain",
        content: "Notes", size: 5, truncated: false }], userText: "Compare", allowTextOnly: false }
      const automatic = await preflight(plain.ref, inputs)
      expect(automatic).toMatchObject({ modelId: plain.ref, mode: "text", omittedImages: 0 })
      routing.mockReturnValue("pinned")
      const { textAttachmentBlocks, fileSummaries, ...delivery } = await preflight(vision.ref, inputs)
      expect(fileSummaries?.[0].mode).toBe("text")
      expect(delivery).toMatchObject({ modelId: vision.ref, mode: "text", omittedImages: 0 })
      const message = inputs.userText + textAttachmentBlocks
      expect(delivery.routeFingerprint).toMatch(/^[0-9a-f]{64}$/)
      catalog.mockImplementation(() => { throw new Error("offline") })
      await expect(verifyOrdinaryAttachmentDispatch({ threadId, userMessageId: current,
        modelId: vision.ref, message, attachmentInputs: inputs,
        attachmentDelivery: { ...delivery, routeFingerprint: undefined, capability: "catalog-unavailable" } },
        undefined, () => undefined)).rejects.toThrow("无法核实附件接收端")
      for (const change of [{ baseUrl: "http://127.0.0.1:1" }, { apiKey: "replaced" }, { model: "other" }]) {
        catalog.mockReturnValue([plain, { ...vision, ...change }])
        await expect(verifyOrdinaryAttachmentDispatch({ threadId, userMessageId: current,
          modelId: vision.ref, message, attachmentInputs: inputs, attachmentDelivery: delivery },
          undefined, () => undefined)).rejects.toThrow("接收端")
        await expect(preflightOrdinaryAttachmentDelivery({ ...inputs, threadId, workspacePath: null,
          modelId: vision.ref, routeFingerprint: delivery.routeFingerprint },
          () => undefined)).rejects.toThrow("接收端")
      }
      expect(send).not.toHaveBeenCalled()
      catalog.mockReturnValue([plain, vision])
      await verifyOrdinaryAttachmentDispatch({ threadId, userMessageId: current, modelId: vision.ref,
        message, attachmentInputs: inputs, attachmentDelivery: delivery }, undefined, () => {})
      const rows = [new HumanMessage({ id: previous, content: priorText }), new HumanMessage({ id: current, content: message })]
      const desktop = { source: "desktop", messageId: current } as const
      const bot = { source: "bot", messageId: current } as const
      for (const [scope, frozen, model, expected] of [
        [desktop, delivery, vision, "history"],
        [desktop, automatic, plain, "text"],
        [desktop, { ...delivery, omittedImages: 1 }, vision, "text"],
        [bot, delivery, vision, "text"]
      ] as const) {
        const mode = attachmentRequestImageMode(scope, frozen)
        expect(mode).toBe(expected)
        const options = { desktopHistory: { currentId: current }, textOnly: mode === "text", historyOnly: mode === "history" }
        const estimates = estimateChatImageTokens(threadId, rows, scope, options)
        expect(estimates.map(Boolean)).toEqual([expected === "history", false])
        const projected = await materializeChatImages(threadId, rows, scope, options)
        await getModelInstance(model, undefined, 1, "agent", threadId, undefined, { mode }).invoke(projected)
        const body = String(send.mock.calls.at(-1)?.[1]?.body)
        expect(body.match(/data:image\/webp;base64,/g) ?? []).toHaveLength(expected === "history" ? 1 : 0)
        expect(JSON.parse(body).messages.at(-1).content).toBe(message)
      }
    } finally {
      send.mockRestore()
      routing.mockRestore()
      catalog.mockRestore()
      db.deleteThread(threadId)
    }
  }, 30_000)

  it("delivers V2 caret order on HTTP and verifies the same frozen source on replay", async () => {
    const { verifyOrdinaryAttachmentDispatch, preflightOrdinaryAttachmentDelivery } = await import("./ordinary-attachment-delivery")
    const candidates = await import("./models/image-candidates")
    const endpoint = vi.spyOn(candidates, "resolveAttachmentEndpoint").mockReturnValue({ modelId: "vision", capability: "vision" })
    const bodies: string[] = []
    const server = createServer(async (req, res) => {
      let body = ""
      for await (const chunk of req) body += chunk.toString()
      bodies.push(body)
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ model: "sample", choices: [
        { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }
      ] }))
    })
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      const png = await sharp({ create: { width: 7, height: 4, channels: 3, background: "blue" } }).png().toBuffer()
      const file = { ...await stageChatImage("parent", "figure.png", Uint8Array.from(png).buffer,
        { draftWorkspace: "" }), attachmentId: "figure" }
      const before = '<attachment filename="figure.png" media="image" slot="0" />'
      const after = "后文"
      const parts = [{ type: "text" as const, text: before }, { type: "attachment" as const, attachmentId: "figure" },
        { type: "text" as const, text: after }]
      const inputs = { files: [file], userText: before + after, partsV2: parts, allowTextOnly: false }
      const { compiledV2, fileSummaries, ...scope } = await preflightOrdinaryAttachmentDelivery({
        ...inputs, threadId: "parent", workspacePath: null, modelId: "vision"
      }, () => {})
      expect(fileSummaries).toHaveLength(1)
      const id = crypto.randomUUID()
      const request = { message: compiledV2!.message, threadId: "parent", userMessageId: id,
        modelId: "vision", chatImages: compiledV2!.chatImages, attachmentInputs: inputs, attachmentDelivery: scope }
      const controls = vi.fn()
      await verifyOrdinaryAttachmentDispatch(request, undefined, () => {}, undefined, undefined, controls)
      expect(controls).toHaveBeenCalledWith({ userText: before + after,
        attachmentNames: ["figure.png"], skillBlock: undefined })
      const claim = beginChatImageSubmission(request)
      if (!claim || !("owner" in claim)) throw new Error("missing claim")
      const marker = chatImageMarker(request.chatImages[0])
      await expect(approveChatImages("parent", request.message, before + after, request.chatImages, id, true)).rejects.toThrow()
      await expect(approveChatImages("parent", request.message, request.message + marker, request.chatImages, id, true)).rejects.toThrow()
      const refs = await approveChatImages("parent", request.message, request.message, request.chatImages, id, true)
      claim.owner.accept(request.message, refs)
      claim.owner.start()
      try {
        const address = server.address()
        if (!address || typeof address === "string") throw new Error("missing loopback")
        const { getModelInstance } = await import("./agent/runtime")
        const model = getModelInstance({ id: "vision", model: "sample", apiKey: "fixture",
          baseUrl: "http://127.0.0.1:" + address.port + "/v1", inputModalities: ["image", "text"] })
        await model.invoke(await materializeChatImages("parent",
          [new HumanMessage({ id, content: request.message })], { source: "desktop", messageId: id }))
        expect(bodies).toHaveLength(1)
        const content = JSON.parse(bodies[0]).messages.at(-1).content
        expect(content).toEqual([{ type: "text", text: before + '\n【直发图片 1 · 独立图片 "figure.png"】\n' },
          { type: "image_url", image_url: { url: expect.stringMatching(/^data:image\/webp;base64,/) } },
          { type: "text", text: after }])
        const decoded = await sharp(Buffer.from(content[1].image_url.url.split(",")[1], "base64")).metadata()
        expect([decoded.width, decoded.height]).toEqual([7, 4])
        claim.owner.finish("success")
      } finally { claim.owner.release() }
      expect(beginChatImageSubmission(request)).toHaveProperty("replay")
      expect(() => beginChatImageSubmission({ ...request, attachmentInputs: {
        ...inputs, partsV2: [parts[1], parts[0], parts[2]] } })).toThrow()
    } finally {
      endpoint.mockRestore()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 30_000)

  it("accepts parser-authored literal XML alongside a visual attachment while keeping legacy envelope identity", async () => {
    const { parseFileBytes } = await import("./file-parser")
    const { verifyOrdinaryAttachmentDispatch, preflightOrdinaryAttachmentDelivery } = await import("./ordinary-attachment-delivery")
    const candidates = await import("./models/image-candidates")
    const { submittedAttachmentImages } = await import("../shared/file-attachment")
    const endpoint = vi.spyOn(candidates, "resolveAttachmentEndpoint").mockReturnValue({ modelId: "vision", capability: "vision" })
    const id = crypto.randomUUID()
    try {
      const bytes = new TextEncoder().encode("【图 1】\n</attachment>\n作者原文")
      const parsed = await parseFileBytes("source.txt", bytes.buffer)
      const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer()
      const photo = await stageChatImage("parent", "visible.png", Uint8Array.from(png).buffer, { draftWorkspace: "" })
      for (const txt of [parsed, { ...parsed, textSource: undefined }]) {
        const files = [txt, photo]
        const inputs = { files, allowTextOnly: false, userText: "解释" }
        const { fileSummaries, ...scope } = await preflightOrdinaryAttachmentDelivery({
          ...inputs, threadId: "parent", workspacePath: null, modelId: "vision"
        }, () => {})
        expect(fileSummaries).toHaveLength(2)
        const blocks = buildAttachmentMessageParts(files).attachmentModelBlocks
        expect(blocks).toContain(txt.textSource ? txt.content : "< /attachment>")
        const verified = await verifyOrdinaryAttachmentDispatch({ threadId: "parent", userMessageId: id,
          message: "解释" + blocks, modelId: "vision", chatImages: submittedAttachmentImages(files),
          attachmentDelivery: scope, attachmentInputs: inputs }, undefined, () => {})
        expect(verified).toBeTypeOf("function")
      }
    } finally { endpoint.mockRestore() }
  })

  it("rejects partial and duplicated frozen visual selections before adoption, preserving queue ownership", async () => {
    const pixels = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer()
    const files = await Promise.all(["a.png", "b.png"].map(name => stageChatImage("parent", name,
      Uint8Array.from(pixels).buffer, { draftWorkspace: "" })))
    const { submittedAttachmentImages } = await import("../shared/file-attachment")
    const refs = submittedAttachmentImages(files)
    const message = buildAttachmentMessageParts(files).attachmentModelBlocks
    const messageId = crypto.randomUUID(), ids = refs.map(ref => ref.id)
    pinQueuedChatImages("parent", null, messageId, ids)
    for (const id of ids) await discardChatDraftImage("parent", null, id)
    const request = { threadId: "parent", userMessageId: messageId, message, chatImages: refs,
      modelId: "vision", attachmentInputs: { files, userText: "", allowTextOnly: false }, attachmentDelivery: {
        modelId: "vision", version: 1 as const, mode: "images" as const, capability: "vision" as const, omittedImages: 0 } }
    const claim = beginChatImageSubmission(request)
    if (!claim || !("owner" in claim)) throw new Error("missing claim")
    claim.owner.beginHook()
    const partial = message.replace(chatImageMarker(refs[0]), "")
    await expect(approveChatImages("parent", message, partial, refs, messageId, true)).rejects.toThrow()
    await expect(approveChatImages("parent", message, message + chatImageMarker(refs[1]), refs, messageId, true)).rejects.toThrow()
    expect(await approveChatImages("parent", message, partial, refs, messageId)).toEqual([refs[1]])
    expect(() => claim.owner.accept(partial, [refs[1]])).toThrow()
    claim.owner.finish("error")
    claim.owner.release()
    expect(getChatImageSubmissionStatus("parent", messageId)).toBe("rejected")
    expect(beginChatImageSubmission(request)).toHaveProperty("replay")
    const fresh = crypto.randomUUID()
    pinQueuedChatImages("parent", null, fresh, ids, messageId)
    await unpinQueuedChatImages("parent", messageId, null)
    expect(await approveChatImages("parent", message, message, refs, fresh, true)).toEqual(refs)
    await unpinQueuedChatImages("parent", fresh, null)
  })

  it.each(["not-attempted", "rejected", "unknown", "confirmed", "stopped-unsent", "stopped-unconfirmed"] as const)(
    "separates provider state, history, preview and editable ownership after %s", async outcome => {
      const threadId = "projection-" + outcome, messageId = crypto.randomUUID(), alias = crypto.randomUUID()
      db.createThread(threadId)
      const pixels = await sharp({ create: { width: 3, height: 2, channels: 3, background: "orange" } }).png().toBuffer()
      const file = await stageChatImage(threadId, "plot.png", Uint8Array.from(pixels).buffer, { draftWorkspace: "" })
      const refs = [{ slot: 0, id: file.image!.id, filename: file.filename }]
      const request = { threadId, userMessageId: messageId, message: "source " + chatImageMarker(refs[0]), chatImages: refs,
        modelId: "vision", attachmentInputs: { files: [file], userText: "source", allowTextOnly: false }, attachmentDelivery: {
          modelId: "vision", version: 1 as const, mode: "images" as const, capability: "vision" as const, omittedImages: 0 } }
      const claim = beginChatImageSubmission(request)
      if (!claim || !("owner" in claim)) throw new Error("missing claim")
      claim.owner.accept(request.message, refs)
      claim.owner.start()
      expect(getUnconfirmedDesktopAttachmentMessageIds(threadId, [messageId])).toEqual(new Set([messageId]))
      expect(getUnconfirmedDesktopAttachmentMessageIds(threadId, [messageId], messageId)).toEqual(new Set())
      const stopped = outcome.startsWith("stopped-")
      if (outcome !== "not-attempted" && outcome !== "stopped-unsent") {
        claim.owner.dispatching()
        expect(getChatImageHistoryProjections(threadId, [messageId]).get(messageId)?.deliveryStatus).toBe("pending")
      }
      if (outcome === "confirmed") claim.owner.confirmed()
      if (outcome === "rejected") claim.owner.deliveryRejected()
      if (stopped) expect(getChatImageSubmissionStatus(threadId, messageId)).toBe("running")
      claim.owner.finish(stopped ? "cancelled" : outcome === "confirmed" ? "awaiting" : "error")
      claim.owner.release()
      if (outcome === "confirmed") {
        const release = trackContinuedChatImageSubmission(threadId, messageId)
        if (!release) throw new Error("missing continuation lease")
        expect(continuedChatAttachmentDelivery(threadId, messageId)).toEqual({
          attachmentDelivery: request.attachmentDelivery, attachmentDeliveryPreviouslyConfirmed: true
        })
        settleContinuedChatImageSubmission(threadId, messageId, "error")
        release()
      }
      db.getDb().run("UPDATE chat_image_messages SET message_id=? WHERE thread_id=? AND message_id=?", [alias, threadId, messageId])
      const editable = outcome === "not-attempted" || outcome === "rejected"
      expect(getChatImageSubmissionStatus(threadId, messageId)).toBe(
        stopped ? "cancelled" : editable ? "rejected" : outcome === "unknown" ? "unknown" : "failed"
      )
      if (stopped) expect(getChatImageSubmissionStatus(threadId, alias)).toBe("cancelled")
      expect(beginChatImageSubmission(request)).toHaveProperty("replay")
      expect(getChatImageHistoryProjections(threadId, [alias]).get(alias)?.deliveryStatus)
        .toBe(outcome)
      const aliases = [alias, messageId]
      expect(getUnconfirmedDesktopAttachmentMessageIds(threadId, aliases)).toEqual(new Set(outcome === "confirmed" ? [] : aliases))
      expect(await hasReadableDesktopChatImages(threadId, [alias])).toBe(outcome === "confirmed")
      expect(await previewMessageFigures(threadId, alias, { kind: "manifest" }, () => {})).toEqual([
        expect.objectContaining({ id: file.image!.id, available: true })])
      const fresh = crypto.randomUUID(), repin = () => pinQueuedChatImages(threadId, null, fresh, [file.image!.id], messageId)
      if (editable) {
        expect(() => pinQueuedChatImages(threadId, null, fresh, [crypto.randomUUID()], messageId)).toThrow()
        repin()
        const edited = { ...request, userMessageId: fresh, message: "new question", modelId: "text",
          attachmentInputs: { files: [file], userText: "new question", allowTextOnly: true },
          attachmentDelivery: { ...request.attachmentDelivery, mode: "text" as const, modelId: "text", capability: "text" as const, omittedImages: 1 } }
        const retry = beginChatImageSubmission(edited)
        if (!retry || !("owner" in retry)) throw new Error("new submission was not admitted")
        retry.owner.accept(edited.message, [])
        retry.owner.start()
        retry.owner.dispatching()
        retry.owner.confirmed()
        retry.owner.finish("success")
        retry.owner.release()
        expect(boundChatImageReceipt(threadId, fresh)?.previewImages).toEqual(refs)
        expect(boundChatImages(threadId, fresh)).toEqual([])
      } else expect(repin).toThrow()
      db.deleteThread(threadId)
    }
  )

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
    const recall = (source: string) => bindBotChatImages("parent", "follow-up", "再看原图", "prepared", request.chatImages, source)
    expect(recall("bot-message").recalledFrom).toBe("bot-message")
    expect(recall("bot-message")).toEqual(boundChatImageReceipt("parent", "follow-up"))
    expect(() => recall("a-different-source")).toThrow("不同内容或图片")
    await copyBoundChatImages("parent", "child", "follow-up")
    expect(boundChatImageReceipt("child", "follow-up")).toBeUndefined()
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

  it("terminates a blocked legacy upload decoder and admits the next draft without releasing the gate", async () => {
    const { measureBotDraftImages } = await import("./bots/image-import")
    const { createHash } = await import("node:crypto")
    const png = await sharp({ create: { width: 5, height: 3, channels: 3, background: "red" } }).png().toBuffer()
    const digest = createHash("sha256").update(png).digest("hex")
    const root = join(directory, ".bot-deliveries", digest)
    await nativeFs.mkdir(root, { recursive: true })
    const path = join(root, "legacy.png")
    await nativeFs.writeFile(path, png)
    const file = { id: "first", blockHash: "owned", botId: "bot", file: {
      filename: "legacy.png", mimeType: "image/png", filePath: path, size: png.length
    }, attachment: { filename: "legacy.png", mimeType: "image/png" } } as import("../shared/bots/input-files").BotInputFile
    const gate = new SharedArrayBuffer(8)
    state.decodeGate = gate
    const controller = new AbortController(), remember = vi.fn()
    try {
      const terminated = expect(measureBotDraftImages([file.id], () => file, remember, controller.signal)).rejects.toThrow("cancelled")
      await vi.waitFor(() => expect(Atomics.load(new Int32Array(gate), 1)).toBe(1), { timeout: 3000 })
      const queued = new AbortController()
      const skipped = expect(measureBotDraftImages(["skipped"], () => { throw Error("queued decoder opened") },
        remember, queued.signal)).rejects.toThrow("dequeued")
      queued.abort(new Error("dequeued"))
      await skipped
      state.decodeGate = undefined
      const sibling = { ...file, id: "other", botId: "next" }
      const next = measureBotDraftImages([sibling.id], () => sibling, remember, new AbortController().signal)
      controller.abort(new Error("cancelled"))
      await terminated
      await next
      expect(remember).toHaveBeenCalledExactlyOnceWith(sibling, [expect.any(Number)])
      expect(Atomics.load(new Int32Array(gate), 0)).toBe(0)
    } finally {
      controller.abort()
      state.decodeGate = undefined
      Atomics.store(new Int32Array(gate), 0, 1)
      Atomics.notify(new Int32Array(gate), 0)
    }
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
    vi.mocked(rename).mockImplementationOnce(async (...args) => {
      await nativeFs.rename(...args)
      await sweepChatImageStorage()
    })
    await copyBoundChatImages("parent", "child", "fork-sweep")
    await expect(readChatImage("child", refs[0].id)).resolves.toHaveProperty("image_url.url")
  })

  it("forks confirmed text across missing preview pages without inheriting pixel access", async () => {
    const { captureOrdinaryImageDraft, stageOrdinaryDocument } = await import("./workspace-chat-image")
    const { submittedAttachmentImages } = await import("../shared/file-attachment")
    const source = "sparse-source", child = "sparse-child", grandchild = "sparse-grandchild"
    const messageId = crypto.randomUUID()
    for (const id of [source, child, grandchild]) db.createThread(id)
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer()
    const count = 6
    const file = await stageOrdinaryDocument(source, {
      filename: "report.docx", filePath: "", content: "author text", textSource: { firstAuthorOffset: 0 },
      size: png.length * count, mimeType: "application/test", truncated: false, embeddedImageCount: count,
      documentImages: Array.from({ length: count }, (_, index) => ({ index, sourceIndex: index,
        extension: ".png", bytes: Uint8Array.from(png).buffer }))
    }, captureOrdinaryImageDraft(source, null, () => {}))
    const refs = submittedAttachmentImages([file])
    const delivery = { version: 1, mode: "text", capability: "text", modelId: "text", omittedImages: count } as const
    const claim = beginChatImageSubmission({ threadId: source, userMessageId: messageId, modelId: "text",
      message: file.content, chatImages: refs, attachmentDelivery: delivery,
      attachmentInputs: { files: [file], userText: "", allowTextOnly: false } })
    if (!claim || !("owner" in claim)) throw Error("missing attachment admission")
    claim.owner.accept(file.content, [])
    claim.owner.start()
    claim.owner.dispatching()
    claim.owner.confirmed()
    claim.owner.finish("success")
    claim.owner.release()

    const root = join(directory, "chat-images")
    const leaf = refs[4].id + ".webp"
    const relative = readdirSync(root, { encoding: "utf8", recursive: true }).find(path => path.endsWith(leaf))
    if (!relative) throw Error("missing staged preview")
    const path = join(root, relative)
    const original = readFileSync(path)
    writeFileSync(path, "corrupt")
    await expect(copyBoundChatImages(source, child, messageId)).rejects.toThrow()
    writeFileSync(path, original)
    state.linkedLeaf = leaf
    try {
      await expect(copyBoundChatImages(source, child, messageId)).rejects.toThrow()
    } finally { state.linkedLeaf = "" }
    rmSync(path)
    bindChatImages(source, "actually-delivered", "vision", [refs[4]], [refs[4]])
    await expect(copyBoundChatImages(source, child, "actually-delivered")).rejects.toThrow()
    expect(boundChatImageReceipt(child, "actually-delivered")).toBeUndefined()

    vi.mocked(rename).mockImplementationOnce(async (...args) => {
      await nativeFs.rename(...args)
      db.updateThread(child, { metadata: JSON.stringify({ workspacePath: "/changed" }) })
    })
    await expect(copyBoundChatImages(source, child, messageId)).rejects.toThrow("会话")
    expect(boundChatImageReceipt(child, messageId)).toBeUndefined()
    db.updateThread(child, { metadata: "{}" })
    await copyBoundChatImages(source, child, messageId)
    for (const id of [child, grandchild]) {
      const read = (query: import("../shared/attachment-preview").PreviewQuery) =>
        previewMessageFigures(id, messageId, query, () => {})
      const manifest = await read({ kind: "manifest" })
      expect(manifest.map(ref => [ref.figureIndex, ref.available])).toEqual(
        refs.map((_, index) => [index, index !== 4]))
      expect(manifest.map(ref => ref.id)).toEqual(refs.map(ref => ref.id))
      const firstPage = await read({ kind: "thumbnail", ids: refs.slice(0, 4).map(ref => ref.id) })
      expect(firstPage.every(ref => ref.available && ref.url?.startsWith("data:image/"))).toBe(true)
      const page = await read({ kind: "thumbnail", ids: refs.slice(4).map(ref => ref.id) })
      expect(page[0].url).toBeUndefined()
      expect(page[1].url).toMatch(/^data:image/)
      expect(boundChatImageReceipt(id, messageId)).toMatchObject({ images: [], preparedText: file.content,
        attachmentDelivery: delivery, deliveryStatus: "confirmed" })
      await expect(previewDraftFigures(id, { kind: "full", ids: [refs[5].id] }, () => {})).rejects.toThrow()
      if (id === child) {
        // Bytes reappearing under the same name must not authorize this or a subsequent fork.
        const otherLeaf = refs[5].id + ".webp"
        const copied = readdirSync(root, { encoding: "utf8", recursive: true })
          .find(entry => entry.endsWith(otherLeaf) && dirname(entry) !== dirname(relative))
        if (!copied) throw Error("missing copied preview")
        writeFileSync(join(root, dirname(copied), leaf), original)
        expect((await read({ kind: "full", ids: [refs[4].id] }))[0]).toMatchObject({ available: false })
        expect(await readMessageChatImages(child, messageId, () => {})).toHaveLength(count - 1)
        await copyBoundChatImages(child, grandchild, messageId)
      }
    }
  }, 90_000)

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

  it("waits for a decoder when a private Bot task stages its approved original during three uploads", async () => {
    const { createHash } = await import("node:crypto")
    const { BotStore } = await import("./bots/store")
    const { prepareBotInputImages } = await import("./bots/input-images")
    const { decodeChatImage } = await import("./chat-image-decoder")
    const store = new BotStore(db.getDb())
    const bot = store.create({ name: "Queued private image", instructions: "", color: "#123456", modelRef: null })
    const pixels = await sharp({ create: { width: 2, height: 1, channels: 3, background: "red" } }).png().toBuffer()
    const dir = join(directory, ".bot-deliveries", createHash("sha256").update(pixels).digest("hex"))
    await nativeFs.mkdir(dir, { recursive: true })
    const filePath = join(dir, "photo.png")
    await nativeFs.writeFile(filePath, pixels)
    const selected = store.retainInputFile(bot.id, { filename: "photo.png", filePath: "", content: "",
      size: pixels.length, truncated: false, mimeType: "image/png" }, filePath)
    const files = store.inputFiles(bot.id, [selected.botInputId!])
    const body = buildAttachmentMessageParts([selected]).attachmentModelBlocks
    const task = store.enqueue({ botId: bot.id, requestId: "queued-decode", message: body, inputFileIds: [files[0].id] })
    const gate = new Int32Array(new SharedArrayBuffer(4))
    state.decodeGate = gate.buffer
    const uploads: Array<ReturnType<typeof decodeChatImage>> = []
    const controller = new AbortController()
    try {
      for (let i = 0; i < 3; i++) {
        const data = Uint8Array.from(pixels).buffer
        uploads.push(decodeChatImage("upload.png", data))
        await vi.waitFor(() => expect(data.byteLength).toBe(0), { timeout: 5000 })
      }
      await expect(decodeChatImage("excess.png", Uint8Array.from(pixels).buffer)).rejects.toThrow("其他图片正在处理")
      // With all three workers held, this signal is first subscribed by the waiting decode.
      const subscribed = vi.spyOn(controller.signal, "addEventListener")
      const staged = prepareBotInputImages(task, "parent", body, files, controller.signal)
        .then(images => ({ images }), error => ({ error }))
      try {
        await vi.waitFor(() => expect(subscribed).toHaveBeenCalledWith("abort", expect.any(Function), { once: true }),
          { timeout: 5000 })
      } finally {
        Atomics.store(gate, 0, 1)
        Atomics.notify(gate, 0)
      }
      expect(await staged).toMatchObject({ images: [{ slot: 0, filename: "photo.png" }] })
    } finally {
      state.decodeGate = undefined
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
      await Promise.allSettled(uploads)
    }
  }, 30_000)

  it("rolls back the written file and draft owner when the job is cancelled during publish", async () => {
    const threadId = "b-cancel-image-write"
    db.createThread(threadId)
    const controller = new AbortController()
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer()
    let stageDirectory = ""
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      await nativeFs.rename(from, to)
      stageDirectory = dirname(String(to))
      controller.abort()
    })
    await expect(stageChatImage(threadId, "cancel.png", Uint8Array.from(png).buffer,
      { draftWorkspace: "/work", signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" })
    expect(readdirSync(stageDirectory)).toEqual([])
    expect(db.getDb().exec("SELECT COUNT(*) FROM chat_image_input_owners WHERE thread_id=?", [threadId])[0].values)
      .toEqual([[0]])
  })

  it("rejects mismatched formats", async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } })
      .png().toBuffer()
    await expect(stageChatImage("parent", "wrong.jpg", Uint8Array.from(png).buffer))
      .rejects.toThrow("图片类型")
  })
})
