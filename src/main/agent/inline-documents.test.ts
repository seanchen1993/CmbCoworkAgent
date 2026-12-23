import { HumanMessage } from "@langchain/core/messages"
import { createAgent } from "langchain"
import { afterEach, expect, it, vi } from "vitest"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import * as chatImages from "../chat-images"
import { createChatImageMiddleware } from "./chat-image-middleware"
import type { InlineDocuments } from "../desktop-reader/inline"
import { attachmentRouteFingerprint } from "../models/attachment-route"
import type { ResolvedModelConfig } from "../models/registry"
import { bindInlineDocuments } from "./inline-documents"
import { getModelInstance, type CreateAgentRuntimeOptions } from "./runtime"
import { prepareStandardThreadRuntimeFactory } from "./standard-thread-turn"

const image = "data:image/webp;base64,UklGRgAAAABXRUJQ"
const readText = "read_attachment_text"
const viewImage = "view_attachment_image"

function setup(source: "bot" | "desktop" = "desktop") {
  const config: ResolvedModelConfig = {
    ref: "custom:fixture",
    id: "fixture",
    name: "fixture",
    source: "custom",
    model: "deepseek-fixture",
    apiKey: "synthetic",
    baseUrl: "https://fixture.test/v1",
    inputModalities: ["text", "image"]
  }
  const documents: InlineDocuments = {
    threadId: "t",
    source,
    modelId: config.ref,
    vision: true,
    routeFingerprint: attachmentRouteFingerprint(config),
    files: [{ name: "report.docx", position: 2, imageCount: 7 }],
    assertCurrent: vi.fn(),
    read: vi.fn(async (args) =>
      args.op === "image" ? { text: "FIGURE", image } : { text: "PRIVATE EXCERPT" }
    )
  }
  const options: CreateAgentRuntimeOptions = {
    threadId: "t",
    workspacePath: "/fixture",
    inlineDocuments: documents,
    attachmentDelivery: {
      version: 1,
      modelId: config.ref,
      capability: "vision",
      mode: "text",
      omittedImages: 0
    }
  }
  const bind = () => bindInlineDocuments(options, config, () => config)
  return { config, documents, options, bind }
}

type Call = { name: string; args: Record<string, unknown> }
function mockResponses(...calls: Call[]) {
  return responseFixture("done", ...calls)
}
function responseFixture(answer: string, ...calls: Call[]) {
  const requests: Array<{
    messages: Array<{ role: string; content: unknown }>
    tools: Array<{ function: { name: string; parameters: Record<string, unknown> } }>
  }> = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      const call = calls.shift()
      const message = call
        ? {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                type: "function",
                id: "call" + requests.length,
                function: { name: call.name, arguments: JSON.stringify(call.args) }
              }
            ]
          }
        : { role: "assistant", content: answer }
      return Response.json({
        id: "fixture" + requests.length,
        object: "chat.completion",
        created: 1,
        model: "deepseek-fixture",
        choices: [{ index: 0, message, finish_reason: call ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      })
    })
  )
  return requests
}

function graph(fixture: ReturnType<typeof setup>, budget = 16000) {
  const reader = fixture.bind()!
  const model = getModelInstance(fixture.config, undefined, 1, "agent", "fixture", reader.check, {
    previouslyConfirmed: true,
    mode: fixture.options.attachmentDelivery?.mode,
    projectingImage: reader.projectingImage
  })
  const scope = fixture.options.chatImageMessageScope
  return createAgent({
    model,
    tools: [],
    middleware: [
      createChatImageMiddleware("t", scope, { hasPendingImage: reader.hasPendingImage }),
      reader.middleware(budget)
    ]
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each(["desktop", "bot"] as const)(
  "keeps %s grants on their originating root and thread",
  (source) => {
    const { options, documents } = setup(source)
    const resolve = (transport: "desktop" | "bot" | "im" | "scheduler" | "heartbeat") =>
      prepareStandardThreadRuntimeFactory({
        source: transport,
        runLease: { owner: "desktop", runId: "run" },
        baseOptions: options
      }).optionsForModel().inlineDocuments
    expect(resolve(source)).toBe(documents)
    for (const other of ["desktop", "bot", "im", "scheduler", "heartbeat"] as const)
      if (source !== other) expect(resolve(other)).toBeUndefined()
    options.threadId = "other"
    expect(resolve(source)).toBeUndefined()
    options.threadId = "t"
    options.selectedTurnId = "selected"
    expect(resolve(source)).toBeUndefined()
  }
)

it("uses plain schemas and projects only current tool receipts into the regular model request", async () => {
  const f = setup("bot")
  const requests = mockResponses(
    { name: readText, args: { position: 2, op: "search", query: "item" } },
    { name: viewImage, args: { position: 2, figureId: 4 } },
    { name: readText, args: { position: 2, op: "range", range: [1, 2] } },
    { name: readText, args: { position: 2, op: "tail" } }
  )
  const result = await graph(f).invoke({ messages: [new HumanMessage("read")] })
  expect(requests).toHaveLength(5)
  const { tools, messages } = requests[0]
  expect(tools.map((tool) => tool.function.name)).toEqual([readText, viewImage])
  for (const tool of tools) {
    expect(tool.function.parameters.type).toBe("object")
    expect(JSON.stringify(tool.function.parameters)).not.toMatch(/anyOf|oneOf|prefixItems/)
  }
  expect(messages[0].content).toContain('"imageCount":7')
  expect(messages[0].content).toContain("figureId 取 N")
  expect(JSON.stringify(messages)).not.toMatch(/PRIVATE EXCERPT|data:image/)
  expect(requests[1].messages.at(-1)).toMatchObject({ role: "tool", content: "PRIVATE EXCERPT" })
  expect(requests[2].messages[0].content).toContainEqual({
    type: "image_url",
    image_url: { url: image }
  })
  expect(JSON.stringify(requests[3])).not.toContain(image)
  expect(JSON.stringify(result.messages)).not.toMatch(
    /PRIVATE EXCERPT|FIGURE|data:image|imageCount/
  )
  expect(f.documents.read).toHaveBeenCalledTimes(4)
  const replay = setup("bot")
  await graph(replay).invoke({ messages: [...result.messages, new HumanMessage("again")] })
  expect(JSON.stringify(requests[5])).not.toMatch(/PRIVATE EXCERPT|FIGURE|data:image/)
  expect(replay.documents.read).not.toHaveBeenCalled()
})

it("can answer counts on text models without reading or registering a pixel tool", async () => {
  const f = setup()
  f.config.inputModalities = ["text"]
  const requests = mockResponses()
  await graph(f).invoke({ messages: [new HumanMessage("how many")] })
  expect(requests[0].tools.map((t) => t.function.name)).toEqual([readText])
  expect(requests[0].messages[0].content).toContain('"imageCount":7')
  expect(requests[0].messages[0].content).not.toContain("view_attachment_image")
  expect(f.documents.read).not.toHaveBeenCalled()
})

it("rejects changed routes, revoked grants and excluded execution contexts", () => {
  const f = setup()
  const bound = f.bind()!
  for (const option of [
    { selectedTurnId: "n" },
    { botSkillDispatch: true },
    { botResultReport: true },
    { agentId: "leaf" },
    { canvasContext: {} }
  ]) {
    expect(
      bindInlineDocuments({ ...f.options, ...option }, f.config, () => f.config)
    ).toBeUndefined()
  }
  f.config.baseUrl = "https://changed.test/v1"
  expect(f.bind()).toBeUndefined()
  expect(() => bound.check(new Headers())).toThrow("接收端")
  f.documents.assertCurrent = () => {
    throw new Error("revoked")
  }
  expect(() => bound.check()).toThrow("revoked")
})

it.each(["desktop", "bot"] as const)("distinguishes %s document figures from a separate PNG", async source => {
  const f = setup(source)
  f.documents.files = [{ name: "report.docx", position: 1, imageCount: 14 }]
  f.options.attachmentDelivery!.mode = "images"
  const requests = mockResponses({ name: viewImage, args: { position: 1, figureId: 1 } })
  const direct = "data:image/png;base64,YWJj"
  const ref = { id: "image", filename: "chart.png", slot: 0, layoutVersion: 2 as const }
  f.options.chatImageMessageScope = { source, messageId: "mixed" }
  vi.spyOn(chatImages, "boundChatImageReceipt").mockReturnValue({
    images: [ref], source: source === "bot" ? source : undefined
  })
  vi.spyOn(chatImages, "getChatImageSize").mockReturnValue(3)
  vi.spyOn(chatImages, "readChatImage").mockResolvedValue({ type: "image_url", image_url: { url: direct } })
  const input = [
    { type: "text" as const, text: '统计文档图片数，读出 PNG 中 A B C。\n【直发图片 1 · 独立图片 "chart.png"】\n' },
    { type: "image_url" as const, image_url: { url: direct } }
  ]
  const result = await graph(f).invoke({
    messages: [new HumanMessage({ id: "mixed", content: "统计文档图片数，读出 PNG 中 A B C。" + chatImageMarker(ref) })]
  })
  const directory = { type: "text", text: expect.stringContaining("独立图片不计入文档图数") }
  expect(requests[0].messages[0].content).toEqual([...input, directory])
  expect(JSON.stringify(requests[0].messages)).toContain('imageCount\\":14')
  expect(requests[1].messages[0].content).toEqual([
    ...input, directory,
    { type: "text", text: expect.stringContaining('按需读取的文档内嵌图 1（"report.docx"，position=1）') },
    { type: "image_url", image_url: { url: image } }
  ])
  expect(JSON.stringify(result.messages)).not.toMatch(/直发图片|按需读取的文档内嵌图|data:image/)
})

it("preserves direct images and reports when there is no space for another figure", async () => {
  const f = setup()
  f.options.attachmentDelivery!.mode = "images"
  f.config.imageInputLimits = { maxImages: 1 }
  const requests = mockResponses({ name: viewImage, args: { position: 2, figureId: 1 } })
  const direct = "data:image/png;base64,YWJj"
  await graph(f).invoke({
    messages: [
      new HumanMessage({
        content: [
          { type: "text", text: "read" },
          { type: "image_url", image_url: { url: direct } }
        ]
      })
    ]
  })
  expect(JSON.stringify(requests[1])).toContain(direct)
  expect(JSON.stringify(requests[1])).not.toContain(image)
  expect(requests[1].messages.at(-1)?.content).toContain("未发送图片")
})

it("does not grant images omitted at admission", async () => {
  const f = setup()
  f.options.attachmentDelivery!.omittedImages = 1
  const requests = mockResponses()
  await graph(f).invoke({ messages: [new HumanMessage("read")] })
  expect(requests[0].tools.map((tool) => tool.function.name)).toEqual([readText])
})

it("enforces model token limits before projecting pixels", async () => {
  const f = setup()
  const requests = mockResponses({ name: viewImage, args: { position: 2, figureId: 1 } })
  await graph(f, 2500).invoke({ messages: [new HumanMessage("image")] })
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests[1])).not.toContain(image)
  expect(requests[1].messages.at(-1)?.content).toContain("未发送图片")
})

it.each(["desktop", "bot"] as const)("verifies %s full text before projection and keeps raw pages out of history", async source => {
  const f = setup(source)
  const requests = mockResponses()
  f.documents.fullReview = true
  f.documents.review = vi.fn(async () => [
    { position: 2, first: 1, last: 1, total: 2, continuation: false, text: "PRIVATE-FULL-" },
    { position: 2, first: 2, last: 2, total: 2, continuation: true, text: "CODE" }
  ])
  const result = await graph(f).invoke({ messages: [new HumanMessage("逐段核对全文")] })
  expect(requests).toHaveLength(1)
  expect(JSON.stringify(requests[0])).toContain("PRIVATE-FULL-CODE")
  expect(JSON.stringify(result.messages)).not.toContain("PRIVATE-FULL")
})

it.each(["gap", "over-budget", "missing"] as const)("never sends an unverified sweep (%s)", async mode => {
  const f = setup()
  const requests = mockResponses()
  f.documents.fullReview = true
  f.documents.review = async () => mode === "missing" ? [] : [
    { position: 2, first: 1, last: 1, total: mode === "gap" ? 2 : 1, continuation: false, text: "文".repeat(30000) }
  ]
  await expect(graph(f, 1000).invoke({ messages: [new HumanMessage("核对全文")] })).rejects.toThrow("未能核对")
  expect(requests).toHaveLength(0)
})

it.each(["desktop","bot"] as const)("links %s tool evidence without persisting a raw passage", async source => {
  const f = setup(source)
  f.documents.reopen = async () => f.documents
  f.documents.read = vi.fn(async () => ({
    text: JSON.stringify({ records: [{ number: 42, text: "PRIVATE-EXCERPT" }] })
  }))
  const requests = mockResponses({ name: readText, args: { position: 2, op: "tail" } })
  const result = await graph(f).invoke({ messages: [new HumanMessage("tail")] })
  expect(JSON.stringify(requests[1].messages)).toMatch(/#doc-[a-f0-9]{20}-2-42/)
  expect(result.messages.at(-1)?.content).toMatch(/#doc-[a-f0-9]{20}-2-42/)
  expect(JSON.stringify(result.messages)).not.toContain("PRIVATE-EXCERPT")
})

it.each(["[1,2]", "[]", "[false]", '{"answer":1}', "123"])("keeps structured evidence answers intact (%s)", async answer => {
  const f = setup()
  f.documents.reopen = async () => f.documents
  f.documents.read = async () => ({ text: '{"records":[{"number":1,"text":"data"}]}' })
  responseFixture(answer, { name: readText, args: { position: 2, op: "tail" } })
  const result = await graph(f).invoke({ messages: [new HumanMessage("tail")] })
  expect(result.messages.at(-1)?.content).toBe(answer)
})

it("does not attach evidence for an empty result", async () => {
  const f = setup()
  f.documents.reopen = async () => f.documents
  f.documents.read = async () => ({ text: '{"records":[]}' })
  mockResponses({ name: readText, args: { position: 2, op: "search", query: "unknown" } })
  const result = await graph(f).invoke({ messages: [new HumanMessage("search")] })
  expect(result.messages.at(-1)?.content).toBe("done")
})
