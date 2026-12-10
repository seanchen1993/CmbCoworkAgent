import { HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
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
  getChatImageSize: mocks.size,
  getUnconfirmedDesktopAttachmentMessageIds: (_thread: string, ids: string[], active?: string) =>
    new Set(ids.filter(id => id.startsWith("blocked") && id !== active))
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

  it("drops the rejected checkpoint input on a recipient retry without changing the recorded history", async () => {
    const before = [new HumanMessage({ id: "rejected", content: "table" }),
      new HumanMessage({ id: "current-attempt", content: "table" })]
    const result = await materializeChatImages("thread", before, undefined, { textOnly: true,
      botHistory: { currentId: "current-attempt", projections: ids => new Map(ids.map(id => [id, null])) } })
    expect(result.map(message => message.id)).toEqual(["current-attempt"])
    expect(before).toHaveLength(2)
  })

  it("excludes entire unconfirmed desktop turns from requests and estimates while preserving the checkpoint", async () => {
    const messages = [turn("blocked-old"), new HumanMessage({ id: "blocked-text", content: "unsent body" }),
      turn("accepted"), turn("blocked-current")]
    const original = JSON.stringify(messages)
    const scope = { source: "desktop" as const, messageId: "blocked-current" }
    const options = { desktopHistory: { currentId: scope.messageId } }
    expect(estimateChatImageTokens("thread", messages, scope, options)).toEqual([
      0, 0, ESTIMATED_TOKENS_PER_CHAT_IMAGE, ESTIMATED_TOKENS_PER_CHAT_IMAGE
    ])
    for (const textOnly of [true, false]) {
      const result = await materializeChatImages("thread", messages, scope, { ...options, textOnly })
      expect(result.map(item => item.id)).toEqual(["accepted", "blocked-current"])
    }
    expect(JSON.stringify(messages)).toBe(original)
  })

  it("projects only recorded markers and structured pixels out of text requests", async () => {
    const literal = '<attachment filename="example.png" media="image" slot="8" />'
    mocks.receipt.mockImplementation((_thread, id) => id === "sent" ? { images: [ref] } : undefined)
    const messages = [new HumanMessage({ id: "sent", content: literal + chatImageMarker(ref),
      additional_kwargs: { cmb_chat_images: [ref] } }), new HumanMessage({ id: "literal", content: literal }),
      new HumanMessage({ content: [{ type: "text", text: "table 317" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] })]
    const before = JSON.stringify(messages)
    const result = await materializeChatImages("thread", messages, undefined, { textOnly: true })
    expect(result.map(item => item.content)).toEqual([literal + "chart.png（历史图片未随本次请求发送）", literal, "table 317"])
    expect(result[0].additional_kwargs.cmb_chat_images).toBeUndefined()
    expect(JSON.stringify(messages)).toBe(before)
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.size).not.toHaveBeenCalled()
    const vision = await materializeChatImages("thread", [messages[1]], { source: "desktop" })
    expect(vision[0].content).toBe(literal)
  })

  it("keeps the tool reply and its call ID when projecting MCP image results for a text endpoint", async () => {
    const tool = new ToolMessage({ id: "tool", tool_call_id: "call-1", content: [
      { type: "text", text: "表格 101" }, { type: "image", source_type: "base64", data: "aW1n", mime_type: "image/png" }
    ] })
    const [historical] = await materializeChatImages("thread", [tool], undefined, { textOnly: true })
    expect(historical).toMatchObject({ tool_call_id: "call-1", content: [
      { type: "text", text: "表格 101" }, { type: "text", text: "（历史图片未随本次请求发送）" }
    ] })
    expect(ToolMessage.isInstance(historical)).toBe(true)
    expect(tool.content).toHaveLength(2)
    expect(JSON.stringify(tool.content)).toContain("aW1n")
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
