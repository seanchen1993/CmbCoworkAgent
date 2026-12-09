import { HumanMessage, SystemMessage } from "@langchain/core/messages"
import { countTokensApproximately, tool } from "langchain"
import { z } from "zod"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import { ESTIMATED_TOKENS_PER_CHAT_IMAGE } from "../../shared/chat-image-budget"
import { estimateChatImageTokens, materializeChatImages } from "./chat-image-middleware"

const mocks = vi.hoisted(() => ({ receipt: vi.fn(), read: vi.fn(), size: vi.fn() }))
vi.mock("../chat-images", () => ({
  boundChatImageReceipt: mocks.receipt,
  readChatImage: mocks.read,
  getChatImageSize: mocks.size
}))

const ref = { id: "image", filename: "chart.png", slot: 0 }
const turn = (id: string) => new HumanMessage({ id, content: "Body/table " + chatImageMarker(ref) })

describe("shared image selection for estimates and requests", () => {
  beforeEach(() => {
    mocks.size.mockReset().mockReturnValue(1)
    mocks.receipt.mockReset().mockReturnValue({ images: [ref] })
    mocks.read
      .mockReset()
      .mockResolvedValue({ type: "image_url", image_url: { url: "data:image/webp;base64,AA==" } })
  })

  it("estimates the same model-selected pictures that are sent, without reading pixels", async () => {
    const messages = Array.from({ length: 40 }, (_, index) => turn(String(index)))
    const before = JSON.stringify(messages)
    const scope = { source: "desktop" as const, messageId: "39" }
    const options = { limits: { maxImages: 6 } }
    const estimates = estimateChatImageTokens("thread", messages, scope, options)
    expect(estimates.slice(0, 34).every((value) => value === 0)).toBe(true)
    expect(estimates.slice(34)).toEqual(Array(6).fill(ESTIMATED_TOKENS_PER_CHAT_IMAGE))
    expect(mocks.read).not.toHaveBeenCalled()
    const result = await materializeChatImages("thread", messages, scope, options)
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

  it("shares full system/tool token costs between selection and materialization", async () => {
    const messages = [turn("old"), turn("recent"), turn("current")]
    const scope = { source: "desktop" as const, messageId: "current" }
    const context = {
      systemMessage: new SystemMessage("system ".repeat(200)),
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            description: "lookup ".repeat(300),
            parameters: { type: "object", properties: { query: { type: "string" } } }
          }
        }
      ]
    }
    const textTokens = countTokensApproximately([context.systemMessage, ...messages], context.tools)
    const options = {
      inputBudgetTokens: textTokens + 200,
      limits: { estimatedTokensPerImage: 100 }
    }
    const before = JSON.stringify(messages)
    const estimates = estimateChatImageTokens("thread", messages, scope, options, context)
    expect(estimates).toEqual([0, 100, 100])
    const result = await materializeChatImages("thread", messages, scope, options, context)
    expect(result.map((message) => (Array.isArray(message.content) ? 100 : 0))).toEqual(estimates)
    expect(JSON.stringify(messages)).toBe(before)
  })

  it("serializes actual structured tools as provider schemas instead of runtime objects", async () => {
    const lookup = tool(async ({ query }) => query, {
      name: "lookup",
      description: "Lookup a document",
      schema: z.object({ query: z.string() })
    })
    // Runtime-only references are allowed to be cyclic and must not enter the request budget.
    Object.assign(lookup, { runtimeOnly: lookup })
    const messages = [turn("current")]
    const scope = { source: "desktop" as const, messageId: "current" }
    const context = { tools: [lookup] }
    expect(estimateChatImageTokens("thread", messages, scope, {}, context)).toEqual([
      ESTIMATED_TOKENS_PER_CHAT_IMAGE
    ])
    await expect(
      materializeChatImages("thread", messages, scope, {}, context)
    ).resolves.toHaveLength(1)
  })

  it("keeps current images in estimates until final post-compaction validation", async () => {
    const messages = [turn("current")]
    const scope = { source: "desktop" as const, messageId: "current" }
    const options = { inputBudgetTokens: 10, limits: { estimatedTokensPerImage: 100 } }
    expect(estimateChatImageTokens("thread", messages, scope, options)).toEqual([100])
    await expect(materializeChatImages("thread", messages, scope, options)).rejects.toThrow(
      "当前图片轮次超出模型上下文"
    )
    await expect(
      materializeChatImages("thread", messages, scope, {
        ...options,
        inputBudgetTokens: 1000
      })
    ).resolves.toHaveLength(1)
  })

  it("keeps recovery omissions request-local and resumes history in a later request", async () => {
    const messages = [turn("old"), turn("current")]
    const scope = { source: "desktop" as const, messageId: "current" }
    const context = { omitHistoryImages: true }
    const estimates = estimateChatImageTokens("thread", messages, scope, {}, context)
    expect(estimates).toEqual([0, ESTIMATED_TOKENS_PER_CHAT_IMAGE])
    const result = await materializeChatImages("thread", messages, scope, {}, context)
    expect(result[0].content).toContain("历史图片未随本次请求发送")
    expect(estimateChatImageTokens("thread", messages, scope)).toEqual([
      ESTIMATED_TOKENS_PER_CHAT_IMAGE,
      ESTIMATED_TOKENS_PER_CHAT_IMAGE
    ])
  })
})
