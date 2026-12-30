import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { countTokensApproximately, tool } from "langchain"
import { z } from "zod"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import { chatImageLabelTokens } from "./chat-image-plan"
import { ESTIMATED_TOKENS_PER_CHAT_IMAGE } from "../../shared/chat-image-budget"
import { attachmentArchiveHistory, estimateChatImageTokens, materializeChatImages, providerAttachmentHistory, textOnlyHistory } from "./chat-image-middleware"
import { buildSummaryMessage, createCmbSummarizationMiddleware, type SummarizationEvent } from "./context-summarization-middleware"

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
  it("excludes earlier user input, summaries and derived answers when narrowing a selection", async () => {
    const previous = [
      new HumanMessage({ id: "old", content: "OUT_OF_RANGE" }),
      new AIMessage("previous answer OUT_OF_RANGE"),
      new SystemMessage("summary OUT_OF_RANGE")
    ]
    const current = new HumanMessage({ id: "new", content: "selected passage" })
    const options = { selectedTurnId: "new", textOnly: true }
    expect(providerAttachmentHistory("t", previous, options)).toEqual([])
    const projected = await materializeChatImages("t", [...previous, current], "desktop", options)
    expect(projected).toEqual([current])
    await expect(materializeChatImages("t", previous, "desktop", options)).rejects.toThrow("选段")
    expect(providerAttachmentHistory("t", previous)).toEqual(previous)
  })

  it("never sends a prior anchor to compaction, including after a checkpoint resume", async () => {
    const invoke = vi.fn(), write = vi.fn(), archive = vi.fn()
    const selected = new HumanMessage({ id: "current", content: "SELECTED" })
    const old = new HumanMessage({ id: "older", content: "OUT_OF_SCOPE" })
    const middleware = createCmbSummarizationMiddleware({
      selectedTurnId: selected.id,
      projectArchiveHistory: archive,
      model: { profile: { maxInputTokens: 32000 }, invoke } as never,
      backend: { write } as never,
      trigger: { type: "messages", value: 2 }, keep: { type: "messages", value: 1 }
    }).wrapModelCall as unknown as (request: { messages: BaseMessage[]; state: Record<string, unknown>; tools: [] },
      handler: (next: { messages: BaseMessage[] }) => Promise<AIMessage>) => Promise<unknown>
    const saved = { _summarizationEvent: { cutoffIndex: 1, summaryMessage: new AIMessage("OUT_OF_SCOPE") } }
    for (const state of [{}, saved]) {
      const next = vi.fn(async () => new AIMessage("ok"))
      await middleware({ messages: [old, new AIMessage("prior"), selected], state, tools: [] }, next)
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ messages: [selected] }))
      await expect(middleware({ messages: [old], state, tools: [] }, next)).rejects.toThrow("选段")
      expect(next).toHaveBeenCalledOnce()
    }
    expect(invoke).not.toHaveBeenCalled()
    expect(archive).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    mocks.size.mockReset().mockReturnValue(1)
    mocks.receipt.mockReset().mockReturnValue({ images: [ref] })
    mocks.read
      .mockReset()
      .mockResolvedValue({ type: "image_url", image_url: { url: "data:image/webp;base64,AA==" } })
  })

  it.each(["desktop", "bot"] as const)("labels %s direct pixels by receipt, preserving original figure ordinals", async source => {
    const photo = { ...ref, layoutVersion: 2 as const, filename: 'A "B" C.png' }
    const figure = { ...photo, id: "doc", slot: 1, filename: "report.docx · 图 7" +
      (source === "bot" ? "（input-secret）" : ""), group: source === "desktop" ? "report.docx" : undefined }
    mocks.receipt.mockReturnValue({ images: [photo, figure], source: source === "bot" ? source : undefined })
    const scope = { source, messageId: "current" }
    const human = new HumanMessage({ id: "current", content: chatImageMarker(figure) + chatImageMarker(photo) })
    const [sent] = await materializeChatImages("thread", [human], scope)
    expect(sent.content).toMatchObject([
      { type: "text", text: '\n【直发图片 2 · 文档内嵌图 "report.docx · 图 7"】\n' },
      { type: "image_url" },
      { type: "text", text: '\n【直发图片 1 · 独立图片 ' + JSON.stringify(photo.filename) + '】\n' },
      { type: "image_url" }
    ])
    expect(mocks.read.mock.calls).toEqual([["thread", "doc"], ["thread", "image"]])
    expect(human.text).not.toContain("直发图片")
  })

  it("reserves V2 labels in both compaction and final request budgets", async () => {
    const visual = { ...ref, layoutVersion: 2 as const, filename: "表".repeat(300) + ".png" }
    mocks.receipt.mockReturnValue({ images: [visual] })
    const messages = [new HumanMessage({ id: "current", content: chatImageMarker(visual) })]
    const scope = { source: "desktop" as const, messageId: "current" }
    const [cost] = estimateChatImageTokens("thread", messages, scope)
    expect(cost).toBeGreaterThan(ESTIMATED_TOKENS_PER_CHAT_IMAGE)
    const inputBudgetTokens = countTokensApproximately(messages) + cost
    await expect(materializeChatImages("thread", messages, scope, {
      inputBudgetTokens: inputBudgetTokens - 1
    })).rejects.toThrow("超出模型上下文")
    expect(mocks.read).not.toHaveBeenCalled()
    await expect(materializeChatImages("thread", messages, scope, { inputBudgetTokens })).resolves.toHaveLength(1)
  })

  it("only projects requested work images for this question, within the same budget and live grant", async () => {
    const current = new HumanMessage({ id: "question", content: "请解释一下" })
    const history = [turn("original"), current]
    const validateAccess = vi.fn()
    const requestedImages = vi.fn(() => [] as typeof ref[])
    const scope = { messageId: current.id, viewer: { requestedImages, createTool: vi.fn(), requestPrevious: vi.fn() }, validateAccess }
    mocks.receipt.mockReturnValue({ source: "bot", images: [ref] })
    expect(estimateChatImageTokens("thread", history, scope)).toEqual([0, 0])
    await materializeChatImages("thread", history, scope)
    expect(mocks.read).not.toHaveBeenCalled()
    requestedImages.mockReturnValue([ref])
    expect(estimateChatImageTokens("thread", history, scope)).toEqual([0, ESTIMATED_TOKENS_PER_CHAT_IMAGE])
    await expect(materializeChatImages("thread", history, scope, { inputBudgetTokens: 1 })).rejects.toThrow("超出")
    await materializeChatImages("thread", history, scope, { textOnly: true })
    expect(mocks.read).not.toHaveBeenCalled()
    const sent = await materializeChatImages("thread", history, scope)
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith("thread", ref.id)
    expect(sent[1].content).toContainEqual(expect.objectContaining({ type: "image_url" }))
    expect(current.content).toBe("请解释一下")
    expect(validateAccess).toHaveBeenCalledTimes(2)
    validateAccess.mockImplementation(() => { throw new Error("revoked") })
    await expect(materializeChatImages("thread", history, scope)).rejects.toThrow("revoked")
    expect(mocks.read).toHaveBeenCalledTimes(1)
  })

  it("sends ordered V2 text/pixels and replays only its recorded slots as text", async () => {
    const visual = { ...ref, layoutVersion: 2 as const }
    mocks.receipt.mockReturnValue({ images: [visual] })
    const literal = chatImageMarker(ref)
    const human = new HumanMessage({ id: "current", content: literal + chatImageMarker(visual) + "后" })
    const sent = await materializeChatImages("thread", [human], { source: "desktop", messageId: "current" })
    expect(sent[0].content).toEqual([{ type: "text", text: literal + '\n【直发图片 1 · 独立图片 "chart.png"】\n' },
      { type: "image_url", image_url: { url: "data:image/webp;base64,AA==" } }, { type: "text", text: "后" }])
    expect(textOnlyHistory("thread", [human])[0].content).toBe(literal + "chart.png（历史图片未随本次请求发送）后")
    await expect(materializeChatImages("thread", [new HumanMessage({ id: "current",
      content: human.text + chatImageMarker(visual) })], { source: "desktop", messageId: "current" })).rejects.toThrow("已改变")
  })

  it("keeps the current Bot attachment when viewing another image and never persists the extra pixels", async () => {
    const extra = { ...ref, id: "workspace", layoutVersion: 2 as const }
    const viewer = { createTool: vi.fn(), requestPrevious: vi.fn(), requestedImages: vi.fn(() => [extra]) }
    const scope = { messageId: "current", submitted: true, viewer }
    const original = turn("current")
    mocks.receipt.mockReturnValue({ source: "bot", images: [ref] })
    expect(estimateChatImageTokens("thread", [original], scope)).toEqual([
      2 * ESTIMATED_TOKENS_PER_CHAT_IMAGE + chatImageLabelTokens(extra, false)
    ])
    await expect(materializeChatImages("thread", [original], scope, { limits: { maxImages: 1 } })).rejects.toThrow("数量")
    expect(mocks.read).not.toHaveBeenCalled()
    await materializeChatImages("thread", [original], scope)
    expect(mocks.read.mock.calls).toEqual([["thread", ref.id], ["thread", extra.id]])
    expect(original.content).toEqual(turn("current").content)
    mocks.receipt.mockReturnValue(undefined)
    await expect(materializeChatImages("thread", [original], scope)).rejects.toThrow("授权")
    expect(mocks.read).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])("labels approved chat images once without sending pixels or rewriting history (v2=%s)", async v2 => {
    const images = [0, 1].map(slot => ({ ...ref, slot, ...(v2 ? { layoutVersion: 2 as const } : {}) }))
    const content = images.map(chatImageMarker).join("\n")
    const old = new HumanMessage({ id: "original", content,
      additional_kwargs: { cmb_chat_images_source: "bot", cmb_chat_images: images } })
    const viewer = { createTool: vi.fn(), requestPrevious: vi.fn(), requestedImages: () => [] }
    const scope = { messageId: "next", viewer }
    mocks.receipt.mockReturnValue({ source: "bot", images })
    const [label] = await materializeChatImages("thread", [old], scope)
    expect(label.text.match(/view_image/g)).toHaveLength(1)
    expect(old.content).toBe(content)
    expect(viewer.requestPrevious).not.toHaveBeenCalled()
    expect(mocks.read).not.toHaveBeenCalled()
    expect((await materializeChatImages("thread", [old], scope, { textOnly: true }))[0].text).not.toContain("view_image")
    mocks.receipt.mockReturnValue(undefined)
    expect((await materializeChatImages("thread", [old], scope))[0].text).not.toContain("view_image")
  })

  it.each([
    ["a Bot follow-up", undefined],
    ["a Bot without an image grant", { source: "bot" as const }],
    ["a switch to desktop", { source: "desktop" as const }]
  ] as const)("projects only recorded V2 markers on %s without reading historical Bot pixels", async (_, scope) => {
    const visual = { ...ref, layoutVersion: 2 as const }
    const marker = chatImageMarker(visual)
    const literal = chatImageMarker({ ...visual, id: "user-text" }) + chatImageMarker(ref)
    const old = new HumanMessage({ id: "old", content: "前" + marker + "后" + literal,
      additional_kwargs: { cmb_chat_images_source: "bot", cmb_chat_images: [visual],
        cmb_visible_user_message: "visible " + marker, cmb_bot_prepared_user_request: "prepared " + marker } })
    const tool = new ToolMessage({ tool_call_id: "call", content: [
      { type: "image_url", image_url: { url: "data:image/webp;base64,AA==" } }
    ] })
    const next = new HumanMessage({ id: "next", content: marker })
    const messages = [old, tool, next]
    const before = JSON.stringify(messages)
    const botHistory = { projections: () => new Map([["old", "approved"]]) }
    mocks.receipt.mockImplementation((_thread, id) => id === "old"
      ? { source: "bot", images: [visual] } : undefined)
    expect(estimateChatImageTokens("thread", messages, scope, { botHistory })).toEqual([0, 0, 0])
    const result = await materializeChatImages("thread", messages, scope, { botHistory })
    const label = "chart.png（历史图片未随本次请求发送）"
    expect(result[0].content).toBe("前" + label + "后" + literal)
    expect(result[0].additional_kwargs).toEqual({ cmb_bot_attachment_input: true,
      cmb_visible_user_message: "visible " + label, cmb_bot_prepared_user_request: "prepared " + label })
    expect(result[1]).toBe(tool)
    expect(result[2].content).toBe(marker)
    expect(mocks.size).not.toHaveBeenCalled()
    expect(mocks.read).not.toHaveBeenCalled()
    expect(JSON.stringify(messages)).toBe(before)
  })

  it("projects other V2 turns while sending only the current Bot image", async () => {
    const visual = { ...ref, layoutVersion: 2 as const }
    const messages = ["desktop", "stale-bot", "current"].map(id => new HumanMessage({
      id, content: chatImageMarker({ ...visual, id }), additional_kwargs: id === "desktop" ? {} :
        { cmb_chat_images_source: "bot", cmb_chat_images: [{ ...visual, id }] }
    }))
    mocks.receipt.mockImplementation((_thread, id) => id === "stale-bot" ? undefined :
      { images: [{ ...visual, id }], source: id === "desktop" ? undefined : "bot" })
    const scope = { source: "bot" as const, messageId: "current" }
    expect(estimateChatImageTokens("thread", messages, scope)).toEqual([0, 0, ESTIMATED_TOKENS_PER_CHAT_IMAGE + 3])
    const result = await materializeChatImages("thread", messages, scope)
    expect(result[0].content).toBe("chart.png（历史图片未随本次请求发送）")
    expect(result[1].content).toBe("chart.png（历史图片不可用）")
    expect(result[2].content).toMatchObject([
      { type: "text", text: expect.stringContaining('独立图片 "chart.png"') }, { type: "image_url" }
    ])
    expect(mocks.read.mock.calls).toEqual([["thread", "current"]])
  })

  it("uses a Bot receipt only for text when desktop history has lost its source metadata", async () => {
    const visual = { ...ref, layoutVersion: 2 as const }
    const messages = ["bot", "desktop"].map(id =>
      new HumanMessage({ id, content: chatImageMarker({ ...visual, id }) })
    )
    mocks.receipt.mockImplementation((_thread, id) => ({
      images: [{ ...visual, id }], source: id === "bot" ? "bot" : undefined
    }))
    const scope = { source: "desktop" as const }
    expect(estimateChatImageTokens("thread", messages, scope)).toEqual([0, ESTIMATED_TOKENS_PER_CHAT_IMAGE + 3])
    const result = await materializeChatImages("thread", messages, scope)
    expect(result[0].content).toBe("chart.png（历史图片未随本次请求发送）")
    expect(result[1].content).toMatchObject([
      { type: "text", text: expect.stringContaining('独立图片 "chart.png"') }, { type: "image_url" }
    ])
    expect(mocks.read.mock.calls).toEqual([["thread", "desktop"]])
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

  it.each(["desktop", "bot"] as const)("enforces both receipt owners during a %s turn on a re-associated thread", async surface => {
    const messages = ["confirmed", "blocked-desktop", "refused-bot-task", "current"].map(id => new HumanMessage({ id, content: id }))
    const botHistory = { currentId: surface === "bot" ? "current" : undefined, projections: (ids: readonly string[]) =>
      new Map(ids.filter(id => id === "refused-bot-task").map(id => [id, null])) }
    const retained = await materializeChatImages("linked", messages, undefined, { textOnly: true, botHistory,
      desktopHistory: { currentId: surface === "desktop" ? "current" : undefined } })
    expect(retained.map(message => message.id)).toEqual(["confirmed", "current"])
  })

  it("checks the exact checkpoint source identity without treating a physical task ID as an input", () => {
    const alias = new HumanMessage({ id: "render-id", content: "unsent", additional_kwargs: {
      cmb_internal_provider_source_id: "request-id", cmb_internal_provider_occurrence: 1 } })
    const physical = new HumanMessage({ id: "physical-task-id", content: "separate input" })
    const project = (ids: readonly string[]) => new Map(ids.filter(id => id === "request-id").map(id => [id, null]))
    expect(providerAttachmentHistory("thread", [alias, physical], { botHistory: { projections: project } })).toEqual([physical])
  })

  it("does not use the active surface exemption to override a denial by the other owner", () => {
    const messages = [turn("blocked-current-bot"), turn("blocked-current-desktop"), turn("confirmed")]
    const bot = (ids: readonly string[]) => new Map(ids.map(id => [id, id === "blocked-current-desktop" ? null : "prepared"]))
    const options = { botHistory: { currentId: "blocked-current-bot", projections: bot },
      desktopHistory: { currentId: "blocked-current-desktop" } }
    expect(providerAttachmentHistory("thread", messages, options).map(row => row.id)).toEqual(["confirmed"])
    expect(attachmentArchiveHistory("thread", messages, bot).map(row => row.id)).toEqual(["confirmed"])
    expect(estimateChatImageTokens("thread", messages, { source: "desktop" }, options))
      .toEqual([0, 0, ESTIMATED_TOKENS_PER_CHAT_IMAGE])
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

  it.each(["desktop", "bot"] as const)("uses the %s provider history for both compaction anchors and the handoff", async source => {
    const marker = chatImageMarker(ref)
    const literal = '<attachment filename="example.png" media="image" slot="8" />'
    const approved = new HumanMessage({ id: "accepted", content: "effective " + marker,
      additional_kwargs: { cmb_chat_images: [ref], cmb_visible_user_message: "visible " + marker,
        cmb_bot_prepared_user_request: "prepared " + marker + " " + literal } })
    const messages = [new HumanMessage({ id: "blocked-first", content: "REJECTED_FIRST" }),
      approved, new HumanMessage({ id: "blocked-last", content: "REJECTED_LAST" }), new AIMessage("tail")]
    const before = JSON.stringify(messages)
    const options = source === "desktop" ? { desktopHistory: {} } : {
      botHistory: { projections: (ids: readonly string[]) => new Map(ids.filter(id => id.startsWith("blocked")).map(id => [id, null])) }
    }
    const project = (items: BaseMessage[]) => textOnlyHistory("thread", providerAttachmentHistory("thread", items, options))
    const archive = new Map<string, string>()
    const summaryCalls: string[] = [], outerCalls: string[] = []
    const make = (trigger: number) => createCmbSummarizationMiddleware({
      projectSummaryHistory: project,
      projectArchiveHistory: items => attachmentArchiveHistory("thread", items, options.botHistory?.projections),
      model: { profile: { maxInputTokens: 32000 }, invoke: async (items: BaseMessage[]) => {
        summaryCalls.push(items.map(item => item.content).join("\n"))
        return new AIMessage("## Goal\nReview the report.\n## Current State\nThe report has been reviewed.\n## Next Step\nContinue the review.")
      } } as never,
      backend: {
        writeInternalArtifact: async (path: string, body: string) => { archive.set(path, body); return {} },
        appendInternalArtifact: async (path: string, body: string) => { archive.set(path, (archive.get(path) ?? "") + body); return {} }
      } as never,
      trigger: { type: "messages", value: trigger }, keep: { type: "messages", value: 1 }
    }).wrapModelCall as unknown as (request: { messages: BaseMessage[]; state: { _summarizationEvent?: SummarizationEvent; _summarizationSessionId?: string }; tools: [] },
      handler: (next: { messages: BaseMessage[] }) => Promise<AIMessage>) =>
      Promise<{ update: { _summarizationEvent: SummarizationEvent } }>
    const handler = async ({ messages }: { messages: BaseMessage[] }) => {
      const outbound = await materializeChatImages("thread", messages, undefined, { ...options, textOnly: true })
      outerCalls.push(outbound.map(item => item.content).join("\n"))
      return new AIMessage("ok")
    }

    const result = await make(2)({ messages, state: {}, tools: [] }, handler)
    const event = result.update._summarizationEvent
    const anchor = "prepared chart.png（历史图片未随本次请求发送） " + literal
    expect(summaryCalls[0]).toContain("<initial-user-request>\n" + anchor)
    expect(summaryCalls[0]).toContain("<latest-user-request>\n" + anchor)
    expect(outerCalls[0]).toContain("<initial-user-request>\n" + anchor)
    expect(event.summaryMessage.additional_kwargs.cmb_initial_user_request).toBe(anchor)
    expect(event.cutoffIndex).toBe(3)

    // The accepted handoff is reusable without the old image or excluded inputs. An older
    // handoff may contain their text inside its generated summary as well as its visible anchor.
    await make(100)({ messages, state: { _summarizationEvent: event }, tools: [] }, handler)
    expect(outerCalls[1]).toContain("<initial-user-request>\n" + anchor)
    const oldPath = "/conversation_history/session_old.md"
    archive.set(oldPath, "REJECTED_LAST stale archive")
    const inherited = { cutoffIndex: 3, usageStartIndex: messages.length, filePath: oldPath,
      summaryMessage: buildSummaryMessage("REJECTED_LAST paraphrase", null, "REJECTED_FIRST") }
    await make(100)({ messages, state: { _summarizationEvent: inherited, _summarizationSessionId: "session_old" }, tools: [] }, handler)
    expect(outerCalls[2]).toContain("effective chart.png")
    expect(summaryCalls).toHaveLength(1)
    expect(archive.get(oldPath)).toContain("effective chart.png")
    expect(archive.get(event.filePath!)).toContain("effective chart.png")
    for (const sent of [...summaryCalls, ...outerCalls, ...archive.values()]) {
      expect(sent).not.toMatch(/REJECTED_FIRST|REJECTED_LAST/)
      expect(sent).not.toContain(marker)
    }
    expect(project([approved])[0].additional_kwargs.cmb_visible_user_message).toBe("visible chart.png（历史图片未随本次请求发送）")
    expect(JSON.stringify(messages)).toBe(before)
  })

  it("preserves a pending zero-image submission for its own endpoint and excludes it from readable archives", async () => {
    const active = new HumanMessage({ id: "blocked-current", content: "PENDING_DOCUMENT_BODY" })
    const earlier = new HumanMessage({ id: "earlier", content: "earlier question" })
    const archived: string[] = [], summaries: string[] = []
    const middleware = createCmbSummarizationMiddleware({
      chatImageMessageScope: { source: "desktop", messageId: active.id },
      projectSummaryHistory: items => providerAttachmentHistory("thread", items, { desktopHistory: { currentId: active.id } }),
      projectArchiveHistory: items => attachmentArchiveHistory("thread", items),
      model: { profile: { maxInputTokens: 32000 }, invoke: async (items: BaseMessage[]) => {
        summaries.push(items.map(item => item.content).join("\n"))
        return new AIMessage("## Goal\nReview.\n## Current State\nThe report was reviewed.\n## Next Step\nContinue.")
      } } as never,
      backend: { write: async (path: string, body: string) => { archived.push(body); return { path } } } as never,
      trigger: { type: "messages", value: 2 }, keep: { type: "messages", value: 1 }
    }).wrapModelCall as unknown as (request: { messages: BaseMessage[]; state: Record<string, unknown>; tools: [] },
      handler: (next: { messages: BaseMessage[] }) => Promise<AIMessage>) => Promise<unknown>
    let sent: BaseMessage[] = []
    await middleware({ messages: [earlier, active, new AIMessage("tail")], state: {}, tools: [] },
      async next => { sent = next.messages; return new AIMessage("ok") })
    expect(summaries).toHaveLength(1)
    expect(archived).toHaveLength(1)
    expect(summaries[0]).not.toContain("PENDING_DOCUMENT_BODY")
    expect(archived[0]).not.toContain("PENDING_DOCUMENT_BODY")
    expect(sent).toContain(active)
    expect(attachmentArchiveHistory("thread", [earlier, active], () => new Map(), active.id)).toEqual([earlier])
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
