import { HumanMessage } from "@langchain/core/messages"
import { describe, expect, it } from "vitest"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import { MAX_MODEL_REQUEST_IMAGES } from "../../shared/chat-image-budget"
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
    const plan = planChatImages(messages, { source: "desktop", messageId: "current" }, (id) => ({
      images: refs(id === "old" ? 1 : 2)
    }))
    expect(plan.map(({ index, action }) => [index, action])).toEqual([
      [1, "send"],
      [2, "omit"],
      [0, "omit"]
    ])
    expect(JSON.stringify(messages)).toBe(before)
  })

  it("selects a bounded newest window from receipts without relying on declarations", () => {
    const messages = Array.from({ length: 100 }, (_, index) => turn(String(index)))
    const plan = planChatImages(messages, { source: "desktop" }, () => ({ images: refs(1) }))
    expect(plan.filter((entry) => entry.action === "send").map((entry) => entry.index)).toEqual([
      99, 98, 97
    ])
    expect(plan.filter((entry) => entry.action === "send")).toHaveLength(MAX_MODEL_REQUEST_IMAGES)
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
      planChatImages([turn("current", 4)], { source: "desktop", messageId: "current" }, () => ({
        images: refs(4)
      }))
    ).toThrow("图片数量超限")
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
