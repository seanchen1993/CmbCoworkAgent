import { HumanMessage } from "@langchain/core/messages"
import { describe, expect, it } from "vitest"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import { planChatImages } from "./chat-image-plan"

const refs = (count: number) =>
  Array.from({ length: count }, (_, slot) => ({
    id: "image-" + slot,
    filename: "image-" + slot + ".png",
    slot
  }))
const turn = (id: string, count = 1) =>
  new HumanMessage({
    id,
    content: "Document text " + refs(count).map(chatImageMarker).join("\n")
  })

describe("chat image request planning", () => {
  it("reserves the current group before newer history and never changes input messages", () => {
    const messages = [turn("old"), turn("current", 2), turn("newer", 2)]
    const before = JSON.stringify(messages)
    const plan = planChatImages(
      messages,
      { source: "desktop", messageId: "current" },
      (id) => ({
        images: refs(id === "old" ? 1 : 2)
      }),
      { limits: { maxImages: 3 } }
    )
    expect(plan.map(({ index, action }) => [index, action])).toEqual([
      [1, "send"],
      [2, "omit"],
      [0, "omit"]
    ])
    expect(JSON.stringify(messages)).toBe(before)
  })

  it("selects more than three pictures when no model count limit is configured", () => {
    const messages = Array.from({ length: 100 }, (_, index) => turn(String(index)))
    const plan = planChatImages(messages, { source: "desktop" }, () => ({ images: refs(1) }))
    expect(plan.filter((entry) => entry.action === "send").map((entry) => entry.index)).toEqual(
      Array.from({ length: 100 }, (_, index) => 99 - index)
    )
    expect(plan.filter((entry) => entry.action === "send")).toHaveLength(100)
  })

  it("does not count stale declarations with no authorized receipt", () => {
    const old = new HumanMessage({
      id: "old",
      content: "body " + chatImageMarker(refs(1)[0]),
      additional_kwargs: { cmb_chat_images: refs(100) }
    })
    expect(planChatImages([old], { source: "desktop" }, () => undefined)).toEqual([
      { index: 0, refs: [], required: false, action: "unavailable" }
    ])
    expect(() =>
      planChatImages([old], { source: "desktop", messageId: "old" }, () => undefined)
    ).toThrow("无法读取")
  })

  it("degrades marker-only legacy history instead of introducing a new missing-file error", () => {
    expect(planChatImages([turn("legacy")], "desktop", () => undefined)).toEqual([
      { index: 0, refs: [], required: true, action: "unavailable" }
    ])
  })

  it("rejects oversized or markerless current groups rather than partially sending them", () => {
    expect(() =>
      planChatImages(
        [turn("current", 4)],
        { source: "desktop", messageId: "current" },
        () => ({
          images: refs(4)
        }),
        { limits: { maxImages: 3 }, strict: true }
      )
    ).toThrow("当前图片数量超出")
    expect(() =>
      planChatImages(
        [new HumanMessage({ id: "current", content: "missing marker" })],
        { source: "desktop", messageId: "current" },
        () => ({ images: refs(1) })
      )
    ).toThrow("图片消息已改变")
  })

  it("keeps Bot and desktop receipts isolated and restricts Bot to the exact task", () => {
    const messages = [turn("desktop"), turn("bot")]
    const receipts = (id: string) => ({
      images: refs(1),
      ...(id === "bot" ? { source: "bot" as const } : {})
    })
    expect(
      planChatImages(messages, { source: "desktop" }, receipts).map((entry) => entry.action)
    ).toEqual(["unavailable", "send"])
    expect(planChatImages(messages, { source: "bot", messageId: "bot" }, receipts)).toEqual([
      { index: 1, refs: refs(1), required: true, action: "send" }
    ])
    expect(() =>
      planChatImages(messages, { source: "bot", messageId: "desktop" }, receipts)
    ).toThrow("无法读取")
    expect(planChatImages(messages, { source: "bot" }, receipts)).toEqual([])
    expect(planChatImages(messages, undefined, receipts)).toEqual([])
  })
})

describe("image token and byte budgets", () => {
  const scope = { source: "desktop" as const, messageId: "current" }
  const receipts = () => ({ images: refs(2) })

  it("counts the complete current group before compaction and rejects only the final request", () => {
    const messages = [turn("current", 2)]
    const budget = {
      inputBudgetTokens: 1200,
      textTokens: 900,
      limits: { estimatedTokensPerImage: 200 }
    }
    expect(planChatImages(messages, scope, receipts, budget)[0].action).toBe("send")
    expect(() => planChatImages(messages, scope, receipts, { ...budget, strict: true })).toThrow(
      "当前图片轮次超出模型上下文"
    )
    expect(
      planChatImages(messages, scope, receipts, { ...budget, textTokens: 800, strict: true })[0]
        .action
    ).toBe("send")
  })

  it("reserves current pixels and selects complete historical groups from remaining tokens", () => {
    const messages = [turn("old", 2), turn("recent", 2), turn("current", 2)]
    const budget = {
      inputBudgetTokens: 1000,
      textTokens: 200,
      limits: { estimatedTokensPerImage: 200 }
    }
    expect(planChatImages(messages, scope, receipts, budget).map((entry) => entry.action)).toEqual([
      "send",
      "send",
      "omit"
    ])
    expect(
      planChatImages(messages, scope, receipts, { ...budget, textTokens: 201 }).map(
        (entry) => entry.action
      )
    ).toEqual(["send", "omit", "omit"])
  })

  it("includes base64 expansion and request framing in the byte budget", () => {
    const messages = [turn("old", 2), turn("current", 2)]
    const budget = { limits: { maxRequestBytes: 2312 }, requestBytes: 1000, imageSize: () => 300 }
    // Each group costs 2 * (400 encoded bytes + 256 wrapper allowance).
    expect(planChatImages(messages, scope, receipts, budget).map((entry) => entry.action)).toEqual([
      "send",
      "omit"
    ])
    expect(() =>
      planChatImages(messages, scope, receipts, { ...budget, requestBytes: 1001, strict: true })
    ).toThrow("请求大小超出")
  })

  it("enforces the single-image limit independently of the total request limit", () => {
    expect(() =>
      planChatImages([turn("current", 2)], scope, receipts, {
        limits: { maxImageBytes: 299 },
        imageSize: () => 300,
        strict: true
      })
    ).toThrow("请求大小超出")
  })

  it("does not refill historical pixels during the request-local recovery", () => {
    const messages = [turn("old", 2), turn("current", 2)]
    expect(
      planChatImages(messages, scope, receipts, { omitHistoryImages: true }).map(
        (entry) => entry.action
      )
    ).toEqual(["send", "omit"])
    expect(
      planChatImages(messages, scope, receipts).every((entry) => entry.action === "send")
    ).toBe(true)
  })
})
