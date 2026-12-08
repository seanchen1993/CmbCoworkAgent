import { HumanMessage } from "@langchain/core/messages"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import { ESTIMATED_TOKENS_PER_CHAT_IMAGE } from "../../shared/chat-image-budget"
import { estimateChatImageTokens, materializeChatImages } from "./chat-image-middleware"

const mocks = vi.hoisted(() => ({ receipt: vi.fn(), read: vi.fn() }))
vi.mock("../chat-images", () => ({
  boundChatImageReceipt: mocks.receipt,
  readChatImage: mocks.read
}))

const ref = { id: "image", filename: "chart.png", slot: 0 }
const turn = (id: string) => new HumanMessage({ id, content: "Body/table " + chatImageMarker(ref) })

describe("shared image selection for estimates and requests", () => {
  beforeEach(() => {
    mocks.receipt.mockReset().mockReturnValue({ images: [ref] })
    mocks.read
      .mockReset()
      .mockResolvedValue({ type: "image_url", image_url: { url: "data:image/webp;base64,AA==" } })
  })

  it("estimates only the same three historical pictures that are sent, without reading pixels", async () => {
    const messages = Array.from({ length: 40 }, (_, index) => turn(String(index)))
    const before = JSON.stringify(messages)
    const scope = { source: "desktop" as const, messageId: "39" }
    const estimates = estimateChatImageTokens("thread", messages, scope)
    expect(estimates.slice(0, 37).every((value) => value === 0)).toBe(true)
    expect(estimates.slice(37)).toEqual(Array(3).fill(ESTIMATED_TOKENS_PER_CHAT_IMAGE))
    expect(mocks.read).not.toHaveBeenCalled()
    const result = await materializeChatImages("thread", messages, scope)
    expect(
      result.map((message) =>
        Array.isArray(message.content) ? ESTIMATED_TOKENS_PER_CHAT_IMAGE : 0
      )
    ).toEqual(estimates)
    expect(result[0].content).toContain("Body/table chart.png（历史图片未随本次请求发送）")
    expect(JSON.stringify(messages)).toBe(before)
  })

  it("recovers current pictures without metadata and excludes stale history receipts", async () => {
    mocks.receipt.mockImplementation((_thread, id) =>
      id === "current" ? { images: [ref] } : undefined
    )
    const messages = [
      new HumanMessage({
        id: "old",
        content: "table " + chatImageMarker(ref),
        additional_kwargs: { cmb_chat_images: [ref] }
      }),
      turn("current")
    ]
    const scope = { source: "desktop" as const, messageId: "current" }
    expect(estimateChatImageTokens("thread", messages, scope)).toEqual([
      0,
      ESTIMATED_TOKENS_PER_CHAT_IMAGE
    ])
    const result = await materializeChatImages("thread", messages, scope)
    expect(result[0].content).toContain("table chart.png（历史图片不可用）")
    expect(Array.isArray(result[1].content)).toBe(true)
  })

  it("degrades missing historical pixels without reallocating the planned budget", async () => {
    mocks.read.mockRejectedValue(new Error("missing file"))
    const messages = [turn("old")]
    const result = await materializeChatImages("thread", messages, { source: "desktop" })
    expect(result[0].content).toContain("历史图片不可用")
    await expect(
      materializeChatImages("thread", messages, { source: "desktop", messageId: "old" })
    ).rejects.toThrow("无法读取")
  })
})
