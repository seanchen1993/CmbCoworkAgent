import { describe, expect, it, vi } from "vitest"
import type { QueuedMessage } from "../types"
import type { ChatImageSubmissionStatus } from "../../../shared/file-attachment"
import { canDismissImageReview, canReplayLegacyImageModel, claimImageComposer, imageComposerSource, imageQueuePresentation, ownsParkedImageComposer, parkImageOutbox, replaceEditableImageOutbox, runFrozenImageOutbox, shouldRetainImageReview } from "./image-outbox"

const ref = { id: "4b48c1c3-066f-43cf-af84-b4050459db25", filename: "chart.png", slot: 0 }
const composer = { draftInput: "请分析图表", draftAttachments: [{
  filename: ref.filename, filePath: "", content: "", size: 12, mimeType: "image/webp", truncated: false,
  image: { id: ref.id, filename: ref.filename, height: 3, width: 3 }
}], draftMentionedWorkspaceFiles: [], draftSkill: null, draftBuiltinBrowser: false }
const source = imageComposerSource(composer)

it("keeps omitted draft text out of the queue identity and separates range changes", () => {
  const item = {
    ...composer.draftAttachments[0], image: undefined, attachmentId: crypto.randomUUID(),
    content: "UNSENT", selection: { entry: "ordinary" as const, text: "none" as const, figures: [12] }
  }
  const selected = imageComposerSource({ ...composer, draftAttachments: [item] })
  expect(selected).not.toContain("UNSENT")
  expect(selected).not.toBe(imageComposerSource({ ...composer, draftAttachments: [
    { ...item, selection: { ...item.selection, figures: [8] } }
  ] }))
})
const frozen = { message: "请分析图表\n<attachment chart>", mode: "normal" as const, modelId: "selected-model" }
const entry: QueuedMessage = {
  id: "1880a326-a5f0-4869-a8cc-89ec9fee814b", text: composer.draftInput, chatImages: [ref],
  created_at: new Date(1), updated_at: new Date(1),
  imageDelivery: { source, workspacePath: "/work", incarnation: "uuid:original", frozen }
}

describe("ordinary image outbox", () => {
  it("distinguishes identical display text with different attachment anchors in an outbox claim", () => {
    const left = imageComposerSource(composer, [{ type: "attachment", attachmentId: "a" }, { type: "text", text: "正文" }])
    const right = imageComposerSource(composer, [{ type: "text", text: "正文" }, { type: "attachment", attachmentId: "a" }])
    expect(left).not.toBe(right)
    expect(left).not.toBe(imageComposerSource(composer))
  })

  it("uses expanded content for claims and still recovers parked folded display strings", () => {
    const text = "abc".repeat(400)
    const folded = { ...composer, draftInput: "[粘贴文本 · 1200 字符]" }
    const expanded = { ...composer, draftInput: text }
    const words = { type: "text" as const, text }
    const parts = [words, { type: "attachment" as const, attachmentId: "a" }]
    const key = imageComposerSource(folded, parts)
    expect(key).toBe(imageComposerSource(expanded, parts))
    expect(key).not.toBe(imageComposerSource(folded, [{ ...words, text: "def".repeat(400) }, parts[1]]))
    expect(imageComposerSource(folded, [words])).toBe(imageComposerSource(expanded))
    const legacy = JSON.stringify([...JSON.parse(imageComposerSource(folded)), parts])
    const queue = [{ ...entry, imageDelivery: { ...entry.imageDelivery!, source: legacy } }]
    expect(ownsParkedImageComposer(folded, queue, "/work", "uuid:original", parts)).toBe(true)
    expect(ownsParkedImageComposer(folded, queue, "/work", "uuid:original", [...parts].reverse())).toBe(false)
  })

  it("writes the full recovery record before pin; Enter while the pin is delayed cannot park the same composer again", async () => {
    const release = claimImageComposer("thread", "/work", source)!
    const queue: QueuedMessage[] = []
    let finishPin!: () => void
    const consume = vi.fn()
    const parked = parkImageOutbox({ persist: () => { queue.push(structuredClone(entry)); return null },
      pin: () => new Promise<void>(resolve => { finishPin = resolve }), isCurrent: () => true,
      rollback: () => { queue.pop() }, unpin: async () => {}, consume })
    expect(queue).toEqual([entry])
    expect(consume).not.toHaveBeenCalled()
    expect(claimImageComposer("thread", "/work", source)).toBeUndefined()
    expect(ownsParkedImageComposer(composer, queue, "/work", "uuid:original")).toBe(true)
    expect(ownsParkedImageComposer({ ...composer, draftInput: "new text" }, queue, "/work", "uuid:original")).toBe(false)
    expect(ownsParkedImageComposer(composer, queue, "/work", "uuid:new")).toBe(false)
    finishPin()
    expect(await parked).toBe(true)
    expect(consume).toHaveBeenCalledTimes(1)
    release()
    const newClaim = claimImageComposer("thread", "/work", source)
    expect(newClaim).toBeTypeOf("function")
    newClaim?.()
  })

  it("leaves the composer editable when storage fails or the draft changes during pin", async () => {
    const operations = { persist: () => "storage full", pin: vi.fn(async () => {}),
      rollback: vi.fn(), unpin: vi.fn(async () => {}), isCurrent: () => false, consume: vi.fn() }
    await expect(parkImageOutbox(operations)).rejects.toThrow("storage full")
    expect(operations.pin).not.toHaveBeenCalled()
    expect(await parkImageOutbox({ ...operations, persist: () => null })).toBe(false)
    expect(operations.unpin).toHaveBeenCalledOnce()
    expect(operations.rollback).toHaveBeenCalledOnce()
    expect(operations.consume).not.toHaveBeenCalled()
  })

  it("presents an idle image as sending and reserves the queue label for a waiting draft", () => {
    const immediate = { ...entry, imageDelivery: { ...entry.imageDelivery!, immediate: true as const } }
    expect(imageQueuePresentation(immediate, undefined, true)).toBe("preparing")
    expect(imageQueuePresentation(immediate, "submitted", false)).toBe("sending")
    expect(imageQueuePresentation(immediate, "accepted", false)).toBe("hidden")
    expect(imageQueuePresentation(entry, undefined, false)).toBe("queued")
    expect(imageQueuePresentation(immediate, undefined, false)).toBe("queued")
    expect(imageQueuePresentation(entry, "preparing", true)).toBe("preparing")
  })

  it("does not hand off an image removed while submission status is being read", async () => {
    let resolveStatus!: (status: ChatImageSubmissionStatus) => void
    const send = vi.fn(), finish = vi.fn()
    let present = true
    const submission = runFrozenImageOutbox(entry, {
      status: () => new Promise(resolve => { resolveStatus = resolve }),
      canSend: () => present,
      send,
      finish
    })
    present = false
    resolveStatus("missing")
    expect(await submission).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    expect(finish).not.toHaveBeenCalled()
  })

  it("recovers a lost ACK from the persisted outcome and never sends a completed request again", async () => {
    let state: ChatImageSubmissionStatus = "missing"
    const finish = vi.fn(), send = vi.fn(async () => {
      state = "succeeded"
      throw new Error("renderer lost the acknowledgement")
    })
    const operations = { status: async () => state, send, finish }
    expect(await runFrozenImageOutbox(entry, operations)).toBe("succeeded")
    expect(send).toHaveBeenCalledWith(frozen, entry.id)
    expect(finish).toHaveBeenCalledWith(false)
    await runFrozenImageOutbox(JSON.parse(JSON.stringify(entry)), operations)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it("reconciles text-only scope without detaching local preview after a lost ACK", async () => {
    const scope = { version: 1, mode: "text", capability: "text", modelId: "text", omittedImages: 1 } as const
    const request = { ...frozen, modelId: "text", message: "作者正文（1 张图片未发送）", attachmentDelivery: scope }
    const pending = { ...entry, imageDelivery: { ...entry.imageDelivery!, frozen: request },
      attachmentInputs: { files: composer.draftAttachments, userText: "作者正文", allowTextOnly: true } }
    let status: ChatImageSubmissionStatus = "missing"
    const send = vi.fn(async () => { status = "succeeded"; throw Error("lost ACK") })
    const finish = vi.fn()
    const operations = { status: async () => status, send, finish }
    await runFrozenImageOutbox(pending, operations)
    const reopened: QueuedMessage = JSON.parse(JSON.stringify(pending))
    await runFrozenImageOutbox(reopened, operations)
    expect(send).toHaveBeenCalledExactlyOnceWith(request, pending.id)
    expect(reopened.chatImages).toEqual([ref])
    expect(finish).toHaveBeenCalledWith(false)
  })

  const scoped: QueuedMessage = { ...entry, attachmentInputs: { files: composer.draftAttachments,
    userText: entry.text, allowTextOnly: false }, imageDelivery: { ...entry.imageDelivery!, frozen: { ...frozen,
    attachmentDelivery: { version: 1, modelId: "old-vision", mode: "images", capability: "vision", omittedImages: 0 } } } }

  function recovery(status: ChatImageSubmissionStatus) {
    return { status: vi.fn(async () => status), current: vi.fn(() => true), pin: vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined),
      unpin: vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined),
      replace: vi.fn<(entry: QueuedMessage) => string | null>().mockReturnValue(null) }
  }

  it.each(["missing", "rejected"] as const)("retains all local images and uses a fresh ID when editing a frozen %s turn", async status => {
    const io = recovery(status)
    const updated = { ...scoped, modelId: "new-model", text: "edited",
      attachmentInputs: { ...scoped.attachmentInputs!, userText: "edited" } }
    expect(await replaceEditableImageOutbox(scoped, updated, false, io)).toBe(true)
    const saved = io.replace.mock.calls[0][0]
    expect(saved.id).not.toBe(scoped.id)
    expect(saved).toMatchObject({ modelId: "new-model", text: "edited", attachmentInputs: updated.attachmentInputs,
      chatImages: [ref], imageDelivery: { ...scoped.imageDelivery, frozen: undefined } })
    expect(io.pin).toHaveBeenCalledWith(saved.id)
    expect(io.unpin).toHaveBeenCalledWith(scoped.id)
  })

  it.each(["unknown", "pending", "running", "failed", "succeeded"] as const)(
    "keeps the ID, the draft and its image owner intact for %s", async status => {
      const io = recovery(status)
      await expect(replaceEditableImageOutbox(scoped, scoped, true, io)).rejects.toThrow("核对")
      expect(io.pin).not.toHaveBeenCalled()
      expect(io.replace).not.toHaveBeenCalled()
      expect(io.unpin).not.toHaveBeenCalled()
    })

  it("rolls back only the new owner after stale edits or persistence errors", async () => {
    for (const stale of [true, false]) {
      const io = recovery("rejected")
      io.current.mockReturnValueOnce(true).mockReturnValue(!stale)
      io.replace.mockReturnValue("storage full")
      const pending = replaceEditableImageOutbox(scoped, scoped, true, io)
      if (stale) expect(await pending).toBe(false)
      else await expect(pending).rejects.toThrow("storage full")
      const id = io.pin.mock.calls[0][0]
      expect(id).not.toBe(scoped.id)
      expect(io.unpin).toHaveBeenCalledExactlyOnceWith(id)
    }
  })

  it("uses the saved legacy model only, even when another vision model is selected", async () => {
    const available = { id: frozen.modelId, available: true, inputModalities: ["image"] }
    const replacement = { ...available, id: "replacement" }
    const io = { status: vi.fn<() => Promise<ChatImageSubmissionStatus>>().mockResolvedValueOnce("missing").mockResolvedValue("succeeded"),
      send: vi.fn(async () => {}), finish: vi.fn() }
    expect(canReplayLegacyImageModel(frozen.modelId, false, [replacement, available])).toBe(true)
    await runFrozenImageOutbox(entry, io)
    await runFrozenImageOutbox(structuredClone(entry), io)
    expect(io.send).toHaveBeenCalledExactlyOnceWith(frozen, entry.id)
    expect(canReplayLegacyImageModel(frozen.modelId, false, [replacement])).toBe(false)
    expect(canReplayLegacyImageModel(frozen.modelId, false, [replacement, { ...available, available: false }])).toBe(false)
    expect(canReplayLegacyImageModel(frozen.modelId, false, [replacement, { ...available, inputModalities: ["text"] }])).toBe(false)
    expect(canReplayLegacyImageModel(undefined, false, [replacement])).toBe(false)
    expect(canReplayLegacyImageModel("", true, [replacement])).toBe(false)
    expect(canReplayLegacyImageModel(frozen.modelId, true, [replacement])).toBe(true)
  })

  it("explicitly replaces a missing frozen legacy request under a new ID after checking its holder", async () => {
    const io = recovery("missing")
    expect(await replaceEditableImageOutbox(entry, { ...entry, modelId: "replacement" }, false, io)).toBe(true)
    const next = io.replace.mock.calls[0][0]
    expect(next).toMatchObject({ modelId: "replacement", chatImages: entry.chatImages, text: entry.text,
      imageDelivery: { frozen: undefined } })
    expect(next.id).not.toBe(entry.id)
    expect(io.pin).toHaveBeenCalledWith(next.id)
    expect(io.unpin).toHaveBeenCalledWith(entry.id)
    const uncertain = recovery("unknown")
    await expect(replaceEditableImageOutbox(entry, entry, false, uncertain)).rejects.toThrow("待核对")
    expect(uncertain.pin).not.toHaveBeenCalled()
  })

  it("allows an unsubmitted editable legacy draft to retain its ID", async () => {
    const io = recovery("missing")
    const original = { ...entry, imageDelivery: { ...entry.imageDelivery!, frozen: undefined } }
    expect(await replaceEditableImageOutbox(original, original, false, io)).toBe(true)
    expect(io.replace.mock.calls[0][0].id).toBe(entry.id)
    expect(io.pin).not.toHaveBeenCalled()
    expect(io.unpin).not.toHaveBeenCalled()
  })

  it("preserves only a matching frozen submission without a terminal receipt when the transcript is restored", () => {
    const row = { role: "user", id: scoped.id, attachmentDeliveryStatus: "unknown" } as const
    expect(shouldRetainImageReview(scoped, [row])).toBe(true)
    expect(shouldRetainImageReview(entry, [row])).toBe(false)
    expect(shouldRetainImageReview({ ...scoped, imageDelivery: undefined }, [row])).toBe(false)
    expect(shouldRetainImageReview(scoped, [{ ...row, id: "other" }])).toBe(false)
    expect(shouldRetainImageReview(scoped, [{ ...row, role: "assistant" }])).toBe(false)
    for (const status of ["pending", undefined] as const) {
      expect(shouldRetainImageReview(scoped, [{ ...row, attachmentDeliveryStatus: status }])).toBe(true)
    }
    for (const status of ["confirmed", "rejected", "stopped-unconfirmed", "not-attempted", "stopped-unsent"] as const) {
      expect(shouldRetainImageReview(scoped, [{ ...row, attachmentDeliveryStatus: status }])).toBe(false)
    }
  })

  it("shows unconfirmed receipts separately from pending sends and ordinary drafts", () => {
    expect(imageQueuePresentation(scoped, undefined, true, "checking")).toBe("checking")
    expect(imageQueuePresentation(scoped, "accepted", false, "checking")).toBe("hidden")
    expect(imageQueuePresentation(scoped, "submitted", false, "checking")).toBe("sending")
    expect(imageQueuePresentation(scoped, undefined, true, "review")).toBe("review")
    expect(imageQueuePresentation(scoped, undefined, false, "review")).toBe("review")
    expect(imageQueuePresentation({ ...scoped, imageDelivery: undefined }, undefined, false, "review"))
      .toBe("queued")
    expect(imageQueuePresentation(scoped, undefined, false)).toBe("queued")
  })

  it("keeps late receipts in reconciliation when acknowledging an unconfirmed delivery", () => {
    expect(canDismissImageReview("unknown")).toBe(true)
    expect(canDismissImageReview("missing")).toBe(true)
    for (const status of ["pending", "running", "awaiting", "accepted", "failed", "succeeded",
      "cancelled", "rejected"] as const) {
      expect(canDismissImageReview(status)).toBe(false)
    }
  })

  it.each(["unknown", "rejected", "failed"] as const)(
    "uses the durable %s outcome after a provider exception and never automatically reissues it", async status => {
      const after = vi.fn<() => Promise<ChatImageSubmissionStatus>>().mockResolvedValueOnce("missing").mockResolvedValue(status)
      const io = { status: after, send: vi.fn(async () => { throw Error("transport failed") }), finish: vi.fn() }
      expect(await runFrozenImageOutbox(scoped, io)).toBe(status)
      expect(await runFrozenImageOutbox(structuredClone(scoped), io)).toBe(status)
      expect(io.send).toHaveBeenCalledOnce()
      if (status === "failed") expect(io.finish).toHaveBeenCalledWith(true)
      else expect(io.finish).not.toHaveBeenCalled()
    })

  it("continues to reconcile a known running receipt after the submitting stream is lost", async () => {
    const status = vi.fn<() => Promise<ChatImageSubmissionStatus>>()
      .mockResolvedValueOnce("missing")
      .mockResolvedValueOnce("running")
      .mockResolvedValueOnce("awaiting")
      .mockResolvedValueOnce("cancelled")
    const send = vi.fn().mockRejectedValue(new Error("stream disconnected"))
    const finish = vi.fn()
    const operations = { status, send, finish }
    expect(await runFrozenImageOutbox(entry, operations)).toBe("running")
    expect(await runFrozenImageOutbox(entry, operations)).toBe("awaiting")
    expect(await runFrozenImageOutbox(entry, operations)).toBe("cancelled")
    expect(send).toHaveBeenCalledOnce()
    expect(finish).toHaveBeenCalledExactlyOnceWith(false)
  })

  it("reopens a cold accepted request with exactly the parked model, text, mode and id; uncertain work stays parked", async () => {
    let state: ChatImageSubmissionStatus = "accepted"
    const send = vi.fn(async () => { state = "running" })
    const finish = vi.fn()
    const operations = { status: async () => state, send, finish }
    const recovered: QueuedMessage = JSON.parse(JSON.stringify(entry))
    expect(await runFrozenImageOutbox(recovered, operations)).toBe("running")
    expect(send).toHaveBeenCalledWith(frozen, entry.id)
    for (const savedState of ["running", "pending", "unknown", "rejected"] as const) {
      state = savedState
      expect(await runFrozenImageOutbox(recovered, operations)).toBe(state)
    }
    expect(send).toHaveBeenCalledTimes(1)
    expect(finish).not.toHaveBeenCalled()
  })
})
