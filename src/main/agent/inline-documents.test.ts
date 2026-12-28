import { Worker, type WorkerOptions } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import { LocalSandbox } from "./local-sandbox"
import { SkillLifecycleRegistry } from "./skill-lifecycle/registry"
import { createSkillUseTracker } from "./skill-lifecycle/tracker"
import { resolve } from "node:path"
import { createOpeningReplyReminderMiddleware } from "./opening-reply-reminder"
import { loadAttachmentSkills, type AttachmentSkills } from "./attachment-skills"
import { buildSync } from "esbuild"
import sharp from "sharp"
import AdmZip from "adm-zip"
import { mixedWordDrawings, visualPdf } from "../../../tests/support/document-attachment-fixtures.mjs"
import { HumanMessage } from "@langchain/core/messages"
import { createAgent, tool } from "langchain"
import { z } from "zod"
import { afterEach, expect, it, vi } from "vitest"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import * as chatImages from "../chat-images"
import { createChatImageMiddleware } from "./chat-image-middleware"
import { createInlineDocuments, type InlineDocuments } from "../desktop-reader/inline"
import { attachmentRouteFingerprint } from "../models/attachment-route"
import type { ResolvedModelConfig } from "../models/registry"
import { canProgramReview } from "../desktop-reader/review-pages"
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
function responseFixture(answer: string, ...calls: (Call | Call[] | ((last: unknown) => Call | undefined))[]) {
  const requests: Array<{
    messages: Array<{ role: string; content: unknown }>
    tools: Array<{ function: { name: string; parameters: Record<string, unknown> } }>
  }> = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      const next = calls.shift()
      const call = typeof next === "function" ? next(requests.at(-1)?.messages.at(-1)?.content) : next
      const message = call
        ? {
            role: "assistant",
            content: "",
            tool_calls: (Array.isArray(call) ? call : [call]).map((entry, i) => ({
              type: "function",
              id: "call" + requests.length + (i ? "_" + i : ""),
              function: { name: entry.name, arguments: JSON.stringify(entry.args) }
            }))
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

function graph(fixture: ReturnType<typeof setup>, budget = 16000, skills: AttachmentSkills | string = "", reminder = false) {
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
      ...(reminder ? [createOpeningReplyReminderMiddleware()] : []),
      reader.middleware(budget,
        typeof skills === "string" ? { text: skills, load: async () => {} } : skills)
    ]
  })
}

it.each(["bot", "desktop"] as const)(
  "bounds a 64-batch %s directory and grants only visible positions", async source => {
    const fixture = setup(source)
    fixture.options.attachmentDelivery = undefined
    fixture.config.imageInputLimits = { estimatedTokensPerImage: 128 }
    fixture.documents.routeFingerprint = attachmentRouteFingerprint(fixture.config)
    fixture.documents.files = Array.from({ length: 512 }, (_, i) => ({
      position: i + 1, name: "audit-" + (i + 1) + ".xlsx", imageCount: 0,
      batch: Math.floor(i / 8), reference: String(i).padStart(16, "0"), unscanned: true
    }))
    const requests = mockResponses({ name: viewImage, args: { position: 512, figureId: 1 } })
    await graph(fixture, 3000).invoke({ messages: [new HumanMessage("你好")] })
    const initial = JSON.stringify(requests[0].messages)
    expect(initial).toContain("audit-1.xlsx")
    expect(initial).toContain("未列出")
    expect(initial).not.toContain("audit-512.xlsx")
    expect(fixture.documents.read).not.toHaveBeenCalled()
    const query = mockResponses({ name: viewImage, args: { position: 512, figureId: 1 } })
    await graph(fixture, 3000).invoke({ messages: [new HumanMessage("核对 audit-512.xlsx")] })
    expect(JSON.stringify(query[0].messages)).toContain("audit-512.xlsx")
    expect(fixture.documents.read).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(query[1].messages)).toContain("FIGURE")
  }
)

it("keeps the active guide in a long conversation when it still fits", async () => {
  const requests = mockResponses()
  const fixture = setup("bot")
  const state = await graph(fixture, 16000, "# ACTIVE_GUIDE").invoke({
    messages: [new HumanMessage("A".repeat(52000)), new HumanMessage("check the file")]
  })
  expect(JSON.stringify(requests[0].messages)).toContain("ACTIVE_GUIDE")
  expect(JSON.stringify(state.messages)).not.toContain("ACTIVE_GUIDE")
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each(["desktop", "bot"] as const)(
  "activates only the requested historical %s format before reading, including parallel calls",
  async (source) => {
    const fixture = setup(source)
    const builtin = resolve("skills")
    const tracker = createSkillUseTracker()
    const backend = new LocalSandbox({
      rootDir: builtin,
      windowsSandbox: "none",
      skillLifecycleRegistry: new SkillLifecycleRegistry([builtin]),
      skillUseTracker: tracker
    })
    const read = vi.spyOn(backend, "read")
    const onActivated = vi.fn()
    const skills = await loadAttachmentSkills([], backend, builtin, [builtin], undefined, onActivated)
    fixture.options.attachmentDelivery = undefined
    fixture.documents.files = [
      { name: "orders.xlsx", position: 1, imageCount: 0, unscanned: true },
      { name: "first.docx", position: 2, imageCount: 1, unscanned: true, batch: 1 }
    ]
    const firstRead = vi.fn(async () => ({ text: tracker.getUsedSkillNames().join() }))
    fixture.documents.read = firstRead
    const requests = responseFixture("done", [
      { name: viewImage, args: { position: 2, figureId: 1 } },
      { name: viewImage, args: { position: 2, figureId: 2 } }
    ])
    await graph(fixture, 16000, skills).invoke({ messages: [new HumanMessage("查看上份文档")] })
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[0])).not.toContain("附件核对")
    expect(JSON.stringify(requests[1])).toContain("# Word 附件核对")
    expect(JSON.stringify(requests[1])).not.toContain("# Excel 和 CSV 附件核对")
    expect(firstRead).toHaveBeenCalledTimes(2)
    for (const result of firstRead.mock.results)
      await expect(result.value).resolves.toEqual({ text: "attachment-documents" })
    expect(read).toHaveBeenCalledTimes(1)
    expect(onActivated).toHaveBeenCalledExactlyOnceWith({
      name: "attachment-documents", path: resolve(builtin, "attachment-documents", "SKILL.md")
    })
  }
)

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

it("keeps Bot attachment context on the user turn after an internal reminder", async () => {
  const f = setup("bot")
  const requests = mockResponses(
    { name: viewImage, args: { position: 2, figureId: 2 } },
    { name: viewImage, args: { position: 2, figureId: 1 } }
  )
  await graph(f, 24000, "# PDF 附件核对", true).invoke({ messages: [new HumanMessage("请查看")] })
  const messages = requests[2].messages
  const user = JSON.stringify(messages[0].content)
  expect(user).toContain("# PDF 附件核对")
  expect(user).toContain(image)
  expect(messages.at(-1)?.content).toContain("<bot_reply_reminder>")
  expect(messages.at(-1)?.content).not.toContain("附件目录")
})

it("can answer counts on text models without reading or registering a pixel tool", async () => {
  const f = setup()
  f.config.inputModalities = ["text"]
  expect(f.bind()).toBeUndefined()
  f.documents.routeFingerprint = attachmentRouteFingerprint(f.config)
  const requests = mockResponses()
  await graph(f).invoke({ messages: [new HumanMessage("how many")] })
  expect(requests[0].tools ?? []).toEqual([])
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

it("distinguishes the Word drawing total from the available image count", async () => {
  const f = setup()
  f.documents.files = [{ name: "mixed.docx", position: 2, imageCount: 2,
    wordDrawingOrder: [null, "EMF", "尺寸超限", null] }]
  const requests = mockResponses()
  await graph(f).invoke({ messages: [new HumanMessage("有几张图，第 2 张是什么？")] })
  const content = requests[0].messages[0].content
  expect(content).toContain('"originalImageCount":4')
  expect(content).toContain('"imageCount":2')
  expect(content).toContain('"figureId":2,"reason":"EMF"')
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
  expect(requests[0].tools ?? []).toEqual([])
})

it("enforces model token limits before projecting pixels", async () => {
  const f = setup()
  const requests = mockResponses({ name: viewImage, args: { position: 2, figureId: 1 } })
  await graph(f, 2500).invoke({ messages: [new HumanMessage("image")] })
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests[1])).not.toContain(image)
  expect(requests[1].messages.at(-1)?.content).toContain("未发送图片")
})

vi.mock("../desktop-reader/index-worker?nodeWorker", () => {
  const code = buildSync({
    entryPoints: [fileURLToPath(new URL("../desktop-reader/index-worker.ts", import.meta.url))],
    platform: "node",
    bundle: true,
    format: "cjs",
    packages: "external",
    write: false,
    define: { "import.meta.url": JSON.stringify(import.meta.url) }
  }).outputFiles[0].text
  return { default: (options: WorkerOptions) => new Worker(code, { ...options, eval: true }) }
})

it.each([
  { vision: true, budget: 16000 },
  { vision: false, budget: 16000 },
  { vision: true, budget: 3000 },
  { vision: true, budget: 32000 }
])("projects only the requested figure (vision $vision, window $budget)", async ({ vision, budget }) => {
  const f = setup("bot")
  if (budget === 3000) f.config.imageInputLimits = { estimatedTokensPerImage: 128 }
  if (budget === 32000) f.config.imageInputLimits = { estimatedTokensPerImage: 17000 }
  const png = (background: string) =>
    sharp({ create: { width: 20, height: 20, channels: 3, background } }).png().toBuffer()
  const zip = new AdmZip(mixedWordDrawings(await png("red"), await png("blue"), "small"))
  const doc = "word/document.xml"
  zip.updateFile(doc, Buffer.from(zip.readAsText(doc)
    .replace("Row 1", "PRIVATE_BODY")
    .replace("Row 4", "图 3 CAPTION_ONLY")))
  const bytes = zip.toBuffer()
  const load = vi.fn(async () => bytes)
  f.options.inlineDocuments = createInlineDocuments({
    ...f.documents, vision, routeFingerprint: attachmentRouteFingerprint(f.config),
    files: [{ name: "defe\u202erred.docx", imageCount: 0, size: bytes.length, position: 2, unscanned: true, load }]
  })
  const requests = mockResponses(
    ...(vision ? [{ name: viewImage, args: { position: 2, figureId: 4 } }] : [])
  )
  const response = await graph(f, budget).invoke({ messages: [new HumanMessage("图 3")] })
  expect((requests[0].tools ?? []).map(t => t.function.name)).toEqual(vision ? [viewImage] : [])
  expect(requests[0].messages[0].content).toContain('"imageCount":null')
  expect(requests[0].messages[0].content).toContain('"size":' + bytes.length)
  expect(JSON.stringify(requests[0])).not.toMatch(/PRIVATE_BODY|CAPTION_ONLY|data:image/)
  expect(load).toHaveBeenCalledTimes(vision ? 2 : 0)
  expect(JSON.stringify(response.messages)).not.toMatch(/PRIVATE_BODY|CAPTION_ONLY|data:image/)
  expect(JSON.stringify(requests)).not.toContain("\u202e")
  expect(JSON.stringify(requests[0])).toContain("deferred.docx")
  if (vision) {
    const url = /data:image\/webp;base64,([a-zA-Z0-9+/=]+)/.exec(JSON.stringify(requests[1]))
    const pixel = await sharp(Buffer.from(url![1], "base64")).raw().toBuffer()
    expect(pixel[2]).toBeGreaterThan(pixel[0])
  }
}, 15000)

it.each(["too-small", "no-room", "direct-limit", "byte-limit", "image-limit"] as const)(
  "withholds unscanned image tools before an unfulfillable call and denies spoofed IDs (%s)",
  async reason => {
    const f = setup()
    const direct = reason === "direct-limit"
    if (direct) {
      f.options.attachmentDelivery!.mode = "images"
      f.config.imageInputLimits = { maxImages: 1 }
    }
    if (reason === "byte-limit") f.config.imageInputLimits = { maxRequestBytes: 2048 }
    if (reason === "image-limit") f.config.imageInputLimits = { maxImageBytes: 10 }
    const load = vi.fn(async () => Buffer.from("never load"))
    f.options.inlineDocuments = createInlineDocuments({
      ...f.documents, routeFingerprint: attachmentRouteFingerprint(f.config),
      files: [{ name: "report.docx", position: 2, unscanned: true, imageCount: 0, load }]
    })
    const requests = mockResponses({ name: viewImage, args: { position: 2, figureId: 1 } })
    const message = direct ? new HumanMessage({ content: [
      { type: "text", text: "image" }, { type: "image_url", image_url: { url: image } }
    ] }) : new HumanMessage("image")
    const budget = reason === "too-small" ? 2500 : reason === "no-room" ? 4100 : 16000
    await graph(f, budget).invoke({ messages: [message] })
    expect(requests[0].tools ?? []).toEqual([])
    expect(JSON.stringify(requests[0].messages)).not.toContain(viewImage)
    expect(JSON.stringify(requests[0].messages)).not.toContain("structure")
    expect(load).not.toHaveBeenCalled()
    // With zero registered tools LangChain ends immediately, even on a forged call.
    expect(requests).toHaveLength(reason === "too-small" ? 1 : 2)
    for (const request of requests) {
      expect(request.tools ?? []).toEqual([])
      expect(JSON.stringify(request.messages)).not.toContain("never load")
    }
  }
)

it("reports insufficient room for parallel figures without invalidating the grant", async () => {
  const f = setup()
  const requests = responseFixture("done", [
    { name: viewImage, args: { position: 2, figureId: 1 } },
    { name: viewImage, args: { position: 2, figureId: 2 } }
  ], { name: viewImage, args: { position: 2, figureId: 1 } })
  await graph(f, 7000).invoke({ messages: [new HumanMessage("image")] })
  expect(JSON.stringify(requests[1].messages)).toContain("请单独读取一张图片")
  expect(f.documents.read).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(requests[2].messages)).toContain(image)
})

it.each([
  ["desktop", true, "能看到这个pdf的内容"],
  ["bot", true, "请核对 PDF 最后一页"],
  ["desktop", false, "PDF 第 7 页写了什么？"],
  ["bot", true, "不要读取 PDF 最后一页"],
  ["desktop", true, "PDF 第 2 页和第 3 页"]
] as const)("never speculatively reads %s PDF pages from question text (vision %s, %s)", async (route, vision, question) => {
  const f = setup(route)
  const bytes = visualPdf(17)
  const load = vi.fn(async () => bytes)
  const docs = createInlineDocuments({ ...f.documents, vision, files: [
    { name: "sample.pdf", position: 2, imageCount: 0, unscanned: true, load }
  ] })
  f.options.inlineDocuments = docs
  const requests = mockResponses()
  const state = await graph(f, 24000, "\n# PDF 附件核对").invoke({ messages: [new HumanMessage(question)] })
  const raw = JSON.stringify(requests[0].messages)
  expect(load).not.toHaveBeenCalled()
  expect(raw).toContain("# PDF 附件核对")
  expect(raw).not.toMatch(/D3_PAGE_|data:image|pageCount/)
  expect(JSON.stringify(state.messages)).not.toMatch(/D3_PAGE_|data:image|pageCount/)
}, 15000)

it.each(["disabled", "incomplete", "budget", "revoke"] as const)(
  "keeps the PDF skill within the current grant (%s)", async reason => {
    const f = setup()
    const question = "能看到这个pdf的内容"
    const cancelled = new AbortController()
    f.options.abortSignal = cancelled.signal
    const read = vi.fn(async () => {
      if (reason === "revoke") cancelled.abort(new Error("revoked"))
      return { text: '{"page":1,"records":[{"number":1,"text":"PRIVATE"}]}' }
    })
    f.options.inlineDocuments = {
      ...f.documents, read, incompleteBatch: reason === "incomplete",
      files: [{ position: 1, name: "read.pdf", unscanned: true, imageCount: 0 }]
    }
    const requests = reason === "revoke"
      ? mockResponses({ name: viewImage, args: { position: 1, page: 1 } })
      : mockResponses()
    const run = graph(f, reason === "budget" ? 3200 : 20000, reason === "disabled" ? "" : "# PDF 附件核对")
      .invoke({ messages: [new HumanMessage(question)] })
    if (reason === "revoke") {
      await expect(run).rejects.toThrow()
      expect(read).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests)).not.toContain("PRIVATE")
    } else {
      await run
      expect(read).not.toHaveBeenCalled()
      expect(JSON.stringify(requests)).not.toContain("PRIVATE")
    }
  }
)

it("keeps the actual PDF image tool available when a whole-file request has no text", async () => {
  const f = setup()
  const docs = createInlineDocuments({
    ...f.documents, files: [
      { position: 1, name: "scan.pdf", unscanned: true, imageCount: 0, load: async () => visualPdf(3, true) }
    ]
  })
  f.options.inlineDocuments = { ...docs, fullReview: true }
  const requests = mockResponses({ name: viewImage, args: { position: 1, page: 3 } })
  const result = await graph(f).invoke({ messages: [new HumanMessage("请完整阅读这份 PDF")] })
  expect(JSON.stringify(requests[0])).not.toMatch(/索引前|read_attachment_text/)
  expect(JSON.stringify(requests[1].messages)).toContain("data:image/webp")
  expect(JSON.stringify(result.messages)).not.toContain("data:image/")
}, 15000)

it("describes an actual PDF page render without claiming an embedded picture count", async () => {
  const f = setup("bot")
  const bytes = visualPdf(2)
  f.options.inlineDocuments = createInlineDocuments({
    ...f.documents,
    files: [{ name: "pages.pdf", imageCount: 0, size: bytes.length, position: 2, unscanned: true, load: async () => bytes }]
  })
  const requests = mockResponses(
    { name: viewImage, args: { position: 2, figureId: 2 } }
  )
  await graph(f).invoke({ messages: [new HumanMessage("PDF 第二页")] })
  expect(requests[0].messages[0].content).toContain("整页渲染候选")
  const final = JSON.stringify(requests[1].messages)
  expect(final).toContain("PDF 整页渲染候选 2")
  expect(final).toContain("第 2 页（整页渲染）")
  expect(final).not.toContain("按需读取的文档内嵌图")
}, 15000)

it.each(["budget", "textOnly"] as const)("does not suggest unavailable PDF page images (%s)", async reason => {
  const f = setup()
  if (reason === "budget") f.config.imageInputLimits = { estimatedTokensPerImage: 17000 }
  f.options.inlineDocuments = {
    ...f.documents, routeFingerprint: attachmentRouteFingerprint(f.config),
    files: [{ position: 1, name: "scan.pdf", unscanned: true, imageCount: 0,
      ...(reason === "textOnly" ? { textOnly: true as const } : {}) }]
  }
  const requests = mockResponses()
  await graph(f, 12000).invoke({ messages: [new HumanMessage("分析扫描件")] })
  expect(requests[0].tools ?? []).toEqual([])
  const raw = JSON.stringify(requests[0].messages)
  expect(raw).toContain("scan.pdf")
  expect(raw).not.toContain(viewImage)
})

for (const source of ["desktop", "bot"] as const) it.each(["docx", "xlsx", "csv", "pdf", "pptx", "svg", "txt", "zip", "bin"])(
  "offers the " + source + " original directly without text tools or a hidden sweep (%s)", async ext => {
    const f = setup(source)
    const review = vi.fn()
    f.options.inlineDocuments = {
      ...f.documents, fullReview: true, review, authorizedOriginal: async () => Buffer.from("ok"),
      files: [{name: "sample." + ext, unscanned: true, imageCount: 0, position: 2, size: 2}]
    }
    const reader = f.bind()!
    const requests = mockResponses({ name: "run_file_program", args: {} })
    const model = getModelInstance(f.config, undefined, 1, "agent", "fixture", reader.check)
    const program = tool(async () => "program done", {name:"run_file_program", description:"test", schema:z.strictObject({})})
    await createAgent({model, tools:[program], middleware:[reader.middleware(16000)]})
      .invoke({messages:[new HumanMessage("完整阅读这份文件")]})
    expect(review).not.toHaveBeenCalled()
    expect(f.documents.read).not.toHaveBeenCalled()
    expect(JSON.stringify(requests)).not.toMatch(/read_attachment_text|operations|op=review/)
    expect(requests[0].messages[0].content).toContain('"original":true')
    expect(requests[0].messages[0].content).toContain("实际覆盖范围")
    expect(JSON.stringify(requests[1].messages)).toContain("program done")
  }
)

it("requires a complete original grant before choosing full review by program", () => {
  const { documents } = setup()
  const docs = { ...documents, authorizedOriginal: async () => Buffer.from("x"),
    files: [{ name: "report.pdf", position: 1, imageCount: 0, unscanned: true as const }] }
  expect(canProgramReview(docs)).toBe(true)
  expect(canProgramReview({ ...docs, source: "bot" })).toBe(true)
  expect(canProgramReview({ ...docs, incompleteBatch: true })).toBe(false)
  expect(canProgramReview({ ...docs, files: [...docs.files, ...documents.files] })).toBe(false)
  expect(canProgramReview({ ...docs, files: [{ ...docs.files[0], textOnly: true }] })).toBe(true)
})

it.each(["desktop", "bot"] as const)("does not grant a stale %s text call or sweep when programming is unavailable", async source => {
  const f = setup(source)
  const review = vi.fn()
  f.documents.fullReview = true
  f.documents.review = review
  const requests = mockResponses({name: readText, args: {op:"review", position:2}})
  await graph(f).invoke({messages:[new HumanMessage("核对全文")]})
  expect(requests[0].tools.map(t => t.function.name)).toEqual([viewImage])
  expect(JSON.stringify(requests[0].messages)).toContain("请重新添加文件")
  expect(review).not.toHaveBeenCalled()
  expect(f.documents.read).not.toHaveBeenCalled()
})

it.each([0,30])("keeps verified previews and reports private even at quota (prior runs %i)",async(runs)=>{
  const f=setup()
  f.documents.files=[{position:2,name:"file.csv",imageCount:0,unscanned:true}]
  f.documents.authorizedOriginal=async()=>Buffer.from("ok")
  const reader=f.bind()!
  expect(reader.preview).toBeDefined()
  const ipc=await import("../file-runtime/ipc")
  const {fileProgramMiddleware}=await import("../file-runtime/graph")
  const name="run_file_program"
  const script={title:"inspect",positions:[2],source:"pass"}
  const requests=responseFixture("done",[
    {name:viewImage,args:{figureId:1,position:2}},
    {name,args:{...script,outputs:[{key:"page",format:"png"}]}}
  ],{name,args:script})
  vi.spyOn(ipc,"runtimeAvailable").mockReturnValue(true)
  let count=0
  vi.spyOn(ipc,"executeTask").mockImplementation(async (_w,_r,_v,task)=>{
    task!.direct.report("PRIVATE_"+(++count))
    task!.direct.preview?.([image])
    return "ok"
  })
  const model=getModelInstance(f.config,undefined,1,"agent","fixture",reader.check,{previouslyConfirmed:true,mode:"text",projectingImage:reader.projectingImage})
  const program=fileProgramMiddleware({
    model:f.config,check:reader.check,scope:reader.programScope,preview:reader.preview,docs:f.documents,
    turn:{runs,owner:{webContents:{id:42},isDestroyed:()=>false} as never,threadId:"t",modelId:f.config.ref,question:"inspect",source:"desktop",hasInputs:true,check:vi.fn()},
    approve:vi.fn()
  })
  const result=await createAgent({model,tools:[],middleware:[program,reader.middleware(16000)]}).invoke({messages:[new HumanMessage("inspect")]})
  expect(count).toBe(2)
  const final=JSON.stringify(requests.at(-1)?.messages)
  if(runs === 30) expect(JSON.stringify(requests.at(-1)?.tools)).not.toContain("run_file_program")
  for(const evidence of [image,"PRIVATE_1","PRIVATE_2"])expect(final).toContain(evidence)
  expect(JSON.stringify(result.messages)).not.toMatch(/PRIVATE_|data:image/)
  f.documents.files[0].textOnly=true
  expect(f.bind()?.preview).toBeUndefined()
  f.documents.files[0].textOnly=false
  f.options.attachmentDelivery!.omittedImages=1
  expect(f.bind()?.preview).toBeUndefined()
})
