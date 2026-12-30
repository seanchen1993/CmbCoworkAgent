import { afterEach, describe, expect, it, vi } from "vitest"
import type { FileAttachment } from "../../shared/file-attachment"
import { DeferredBotPlans, type DeferredPlan } from "./deferred-plans"
import * as projector from "./deferred-projection"
import * as selections from "./restricted-input"

function plan(key: string, botId = "recipient"): DeferredPlan {
  const file = { filename: "word.docx", mimeType: "application/octet-stream", filePath: "",
    content: "", size: 5, truncated: false, botDocumentVersion: 2 } satisfies FileAttachment
  return {
    key, botId, direct: true, images: 1, endpoint: { modelId: "model", capability: "vision" },
    files: [{ id: "draft", botId, file, attachment: file }],
    choices: new Map([["draft", { entry: "bot-group", text: "none", figures: [1] }]])
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function fixture(bytes: number) {
  const plans = new DeferredBotPlans()
  const release = vi.fn()
  const controller = new AbortController()
  const prepare = (key: string, id?: string) =>
    plans.prepare(plan(key, id), controller.signal, () => controller.signal.throwIfAborted())
  const picture = new ArrayBuffer(bytes)
  vi.spyOn(projector, "prepareBotProjection").mockImplementation(async (file, selection,
    _direct, _signal, _check, capture) => {
    capture?.([{ bytes: picture, index: 0, sourceIndex: 0, extension: ".png" }])
    return { ...file.attachment!, selection, previewImageBytes: [128] }
  })
  const save = vi.spyOn(selections, "prepareRestrictedInput").mockImplementation(async () => ({
    path: "snapshot", release
  }))
  return { plans, save, release, prepare, controller }
}

describe("Bot preflight snapshot lifetime", () => {
  it("drops superseded selections without releasing a different member", async () => {
    vi.useFakeTimers()
    const { plans, prepare, release } = fixture(1024)
    await prepare("peer", "peer")
    for (let i = 0; i < 64; i++) await prepare("request-" + i)
    expect(release).toHaveBeenCalledTimes(63)
    expect(() => plans.resolve(plan("request-62"), false)).toThrow()
    expect(plans.resolve(plan("peer", "peer"), false).size).toBe(1)
    expect(plans.resolve(plan("request-63"), false).size).toBe(1)
    vi.advanceTimersByTime(300_001)
    expect(release).toHaveBeenCalledTimes(65)
  })

  it("charges raw image bytes and headers before writes even with concurrent readers", async () => {
    const { plans, prepare, save, release } = fixture(16 * 1024 * 1024)
    const members = Array.from({ length: 8 }, (_, n) => String(n))
    const accepted = await Promise.allSettled(members.map(id => prepare(id, id)))
    expect(accepted.filter(result => result.status === "fulfilled")).toHaveLength(7)
    expect(save).toHaveBeenCalledTimes(7)
    plans.release(["draft"])
    expect(release).toHaveBeenCalledTimes(7)
    await prepare("next")
    plans.release()
    expect(release).toHaveBeenCalledTimes(8)
  })

  it("returns space on write failure and cancellation", async () => {
    const { plans, prepare, save, controller, release } = fixture(16 * 1024 * 1024)
    for (let i = 0; i < 9; i++) {
      save.mockRejectedValueOnce(new Error("disk full"))
      await expect(prepare(String(i))).rejects.toThrow("disk full")
    }
    save.mockImplementationOnce(async () => {
      controller.abort()
      return { path: "pending", release }
    })
    await expect(prepare("cancelled")).rejects.toThrow()
    expect(release).toHaveBeenCalledTimes(1)
    expect(() => plans.resolve(plan("cancelled"), false)).toThrow()
  })
})
