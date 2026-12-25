import { Worker, type WorkerOptions } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import { LocalSandbox } from "./local-sandbox"
import { SkillLifecycleRegistry } from "./skill-lifecycle/registry"
import { createSkillUseTracker } from "./skill-lifecycle/tracker"
import { resolve } from "node:path"
import * as XLSX from "xlsx"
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
      reader.middleware(budget, undefined,
        typeof skills === "string" ? { text: skills, load: async () => {} } : skills)
    ]
  })
}

it.each(["bot", "desktop"] as const)(
  "bounds a 64-batch %s directory and grants only visible positions", async source => {
    const fixture = setup(source)
    fixture.options.attachmentDelivery = undefined
    fixture.documents.files = Array.from({ length: 512 }, (_, i) => ({
      position: i + 1, name: "audit-" + (i + 1) + ".xlsx", imageCount: 0,
      batch: Math.floor(i / 8), reference: String(i).padStart(16, "0"), unscanned: true
    }))
    const requests = mockResponses({ name: readText, args: { position: 512, op: "tail" } })
    await graph(fixture, 3000).invoke({ messages: [new HumanMessage("你好")] })
    const initial = JSON.stringify(requests[0].messages)
    expect(initial).toContain("audit-1.xlsx")
    expect(initial).toContain("未列出")
    expect(initial).not.toContain("audit-512.xlsx")
    expect(fixture.documents.read).not.toHaveBeenCalled()
    const query = mockResponses({ name: readText, args: { position: 512, op: "tail" } })
    await graph(fixture, 3000).invoke({ messages: [new HumanMessage("核对 audit-512.xlsx")] })
    expect(JSON.stringify(query[0].messages)).toContain("audit-512.xlsx")
    expect(fixture.documents.read).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(query[1].messages)).toContain("PRIVATE EXCERPT")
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
      { name: readText, args: { position: 2, op: "structure" } },
      { name: readText, args: { position: 2, op: "tail" } }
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
  "reads all visible %s rows and uses a general column projection in a follow-up",
  async (source) => {
    const fixture = setup(source)
    const book = XLSX.utils.book_new()
    const rows = Array.from({ length: 144 }, (_, n) => [
      String(n),
      "01**",
      "*12*",
      "***3",
      null,
      "right"
    ])
    XLSX.utils.book_append_sheet(
      book,
      XLSX.utils.aoa_to_sheet([["id", "a", "b", "c", null, "name"], ...rows]),
      "Data"
    )
    const load = vi.fn(async () => XLSX.write(book, { type: "buffer", bookType: "xlsx" }))
    const files = [
      { name: "test.xlsx", position: 1, imageCount: 0, unscanned: true as const, load }
    ]
    const builtin = resolve("skills")
    const guide = await loadAttachmentSkills(
      files,
      new LocalSandbox({
        rootDir: builtin,
        windowsSandbox: "none",
        skillLifecycleRegistry: new SkillLifecycleRegistry([builtin])
      }),
      builtin,
      [builtin]
    )
    const op = { position: 1, op: "table" }
    const columns = ["B", "C", "D"]
    const table = { startRow: 2, columns, fields: [{ key: "code", columns, separator: "/" }] }
    const requests = responseFixture("done", { name: readText, args: op }, () => undefined, {
      name: readText,
      args: { ...op, table }
    })
    const turn = () => {
      fixture.options.inlineDocuments = createInlineDocuments({ ...fixture.documents, files })
      return graph(fixture, 16000, guide)
    }
    const state = await turn().invoke({ messages: [new HumanMessage("表格转 JSON")] })
    expect(requests).toHaveLength(2)
    const auto = JSON.parse(String(requests[1].messages.at(-1)?.content))
    expect(auto.rowFormat).toEqual(["原行号", "A", "B", "C", "D", "E", "F"])
    expect(auto.end).toBe(true)
    expect(auto.rows.at(-1)).toEqual([145, "143", "01**", "*12*", "***3", "", "right"])
    const result = await turn().invoke({
      messages: [...state.messages, new HumanMessage("用斜线拼接三列")]
    })
    expect(requests).toHaveLength(4)
    const projected = JSON.parse(String(requests[3].messages.at(-1)?.content))
    expect(projected.rows).toHaveLength(144)
    expect(projected.rows.at(-1)).toEqual({ row: 145, values: { code: "01**/*12*/***3" } })
    expect(load).toHaveBeenCalledTimes(2)
    for (const request of [requests[0], requests[2]]) {
      const body = JSON.stringify(request.messages)
      expect(body).toContain("# Excel 和 CSV 附件核对")
      expect(JSON.stringify(request.tools)).not.toContain("mask")
      expect(body).not.toContain("先用 range 核对开头几段")
      expect(JSON.stringify(request.tools)).toContain("allSheets=true")
      expect(body).not.toContain("01**")
    }
    expect(JSON.stringify(result.messages)).not.toMatch(/附件核对|01\*\*|0123/)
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
  expect(JSON.stringify(tools)).toContain("figureId")
  expect(JSON.stringify(messages)).not.toMatch(/PRIVATE EXCERPT|data:image/)
  expect(requests[1].messages.at(-1)).toMatchObject({ role: "tool", content: "PRIVATE EXCERPT" })
  expect(requests[2].messages[0].content).toContainEqual({
    type: "image_url",
    image_url: { url: image }
  })
  expect(JSON.stringify(requests[3])).toContain(image)
  expect(JSON.stringify(result.messages)).not.toMatch(
    /PRIVATE EXCERPT|FIGURE|data:image|imageCount/
  )
  expect(f.documents.read).toHaveBeenCalledTimes(4)
  const replay = setup("bot")
  await graph(replay).invoke({ messages: [...result.messages, new HumanMessage("again")] })
  expect(JSON.stringify(requests[5])).not.toMatch(/PRIVATE EXCERPT|FIGURE|data:image/)
  expect(replay.documents.read).not.toHaveBeenCalled()
})

it.each(["desktop", "bot"] as const)("shares %s reads across model requests without a fixed allowance", async source => {
  const f = setup(source)
  f.documents.files = [{ name: "data.xlsx", position: 2, imageCount: 0, unscanned: true }]
  const sizes: number[] = []
  f.documents.read = vi.fn(async (args, _, room) => {
    sizes.push(room!)
    return { text: "BODY_" + args.range![0] + "x".repeat(3000) }
  })
  const requests = mockResponses(...Array.from({ length: 12 }, (_, i) => ({
    name: readText, args: { position: 2, op: "range", range: [i + 1, i + 1] }
  })))
  const output = await graph(f, 66000).invoke({ messages: [new HumanMessage("read")] }, { recursionLimit: 48 })
  expect(requests).toHaveLength(13)
  expect(sizes[0]).toBeGreaterThan(16384)
  expect(sizes.at(-1)).toBeLessThan(sizes[0])
  expect(JSON.stringify(requests[0].tools)).toContain("summaryOnly")
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain("BODY_12")
  expect(JSON.stringify(output.messages)).not.toContain("BODY_")
})

it("divides remaining space across sibling calls and retires only previously seen payloads", async () => {
  const f = setup()
  const rooms: number[] = []
  f.documents.read = vi.fn(async (args, _, room) => {
    rooms.push(room!)
    return { text: "READ_" + args.range![0] + "_" + "x".repeat(Math.max(0, room! - 256)) }
  })
  const page = (n: number) => ({ name: readText, args: { position: 2, op: "range", range: [n, n] } })
  const requests = responseFixture("done", [page(1), page(2)], ...Array.from({ length: 11 }, (_, i) => page(i + 3)))
  const output = await graph(f, 12000).invoke({ messages: [new HumanMessage("read")] }, { recursionLimit: 48 })
  expect(rooms[0]).toBe(rooms[1])
  expect(rooms[0]).toBeLessThan(6000)
  expect(rooms[2]).toBeGreaterThan(rooms[0])
  for (const n of [1, 2]) expect(JSON.stringify(requests[1])).toContain("READ_" + n + "_")
  const final = JSON.stringify(requests.at(-1))
  expect(final).toContain("READ_13_")
  expect(final).not.toContain("READ_1_")
  expect(JSON.stringify(output.messages)).not.toContain("READ_")
})

it.each(["desktop", "bot"] as const)("uses only available operations for %s legacy spreadsheets", async source => {
  const f = setup(source)
  f.documents.files = [{ name: "old.xls", position: 2, imageCount: 0, unscanned: true }]
  const requests = mockResponses({ name: readText, args: { position: 2, op: "search", query: "value" } })
  await graph(f).invoke({ messages: [new HumanMessage("查询旧表")] })
  expect(JSON.stringify(requests[0].tools)).not.toContain('"table"')
  expect(JSON.stringify(requests[0].messages)).not.toContain("table")
  expect(requests[1].messages.at(-1)?.content).toBe("PRIVATE EXCERPT")
})

it("keeps Bot attachment context on the user turn after an internal reminder", async () => {
  const f = setup("bot")
  const requests = mockResponses(
    { name: readText, args: { position: 2, op: "tail" } },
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

it("charges every projected Chinese page without reserving space for links before admitting another call", async () => {
  const f = setup()
  const rooms: number[] = []
  f.documents.read = vi.fn(async (args, _, room) => {
    rooms.push(room!)
    const text = "请核对交易日期、币种与预算金额。".repeat(Math.floor((room! - 180) / 48))
    return { text: JSON.stringify({ records: [{ number: args.range![0], text }] }) }
  })
  const requests = mockResponses(...Array.from({ length: 12 }, (_, i) => ({
    name: readText, args: { position: 2, op: "range", range: [i + 1, i + 1] }
  })))
  await graph(f, 12000).invoke({ messages: [new HumanMessage("连续读取")] }, { recursionLimit: 48 })
  expect(rooms).toHaveLength(12)
  expect(rooms[0]).toBeGreaterThan(6000)
  for (const request of requests.slice(1)) {
    const bodies = request.messages.filter(m => m.role === "tool").map(m => String(m.content))
    expect(bodies.at(-1)).toContain("交易日期")
    expect(bodies.at(-1)).not.toContain("#doc-")
    expect(Buffer.byteLength(bodies.join(""))).toBeLessThan(12000)
  }
})

it.each([12000, 16000])("resumes fixed-size Chinese passages with real cursors in a %i window", async budget => {
  const f = setup()
  f.config.inputModalities = ["text"]
  const lines = Array.from({ length: 80 }, (_, i) => "汉".repeat(430) + i)
  const load = vi.fn(async () => Buffer.from(lines.join("\n")))
  f.options.inlineDocuments = createInlineDocuments({
    ...f.documents, vision: false, routeFingerprint: attachmentRouteFingerprint(f.config),
    files: [{ name: "long.txt", imageCount: 0, position: 1, unscanned: true, load }]
  })
  const page = (cursor?: string) => ({
    name: readText, args: { position: 1, op: "range", range: [1, lines.length], cursor }
  })
  const seen: string[] = []
  const continuation = (last: unknown) => {
    const data = JSON.parse(String(last))
    for (const record of data.records) {
      seen.push(record.text)
      expect(record).not.toHaveProperty("cite")
    }
    return data.cursor ? page(data.cursor) : undefined
  }
  const requests = responseFixture("done", page(), ...Array(lines.length).fill(continuation))
  await graph(f, budget).invoke({ messages: [new HumanMessage("分批核对明细")] }, { recursionLimit: 170 })
  expect(requests.length).toBeGreaterThan(9)
  expect(seen).toEqual(lines)
  expect(load).toHaveBeenCalledTimes(1)
})

it("breaks an identical no-progress loop but still allows a different request", async () => {
  const f = setup()
  const tail = { name: readText, args: { position: 2, op: "tail" } }
  const requests = mockResponses(tail, tail, tail, tail,
    { name: readText, args: { position: 2, op: "directory" } })
  await graph(f).invoke({ messages: [new HumanMessage("read")] })
  expect(requests[4].messages.at(-1)?.content).toContain("重复请求")
  expect(requests[5].messages.at(-1)?.content).toContain("PRIVATE EXCERPT")
  expect(f.documents.read).toHaveBeenCalledTimes(4)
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

it.each(["desktop","bot"] as const)("preserves %s answers without attaching citations or persisting a raw passage", async source => {
  const f = setup(source)
  f.documents.read = vi.fn(async () => ({
    text: JSON.stringify({ records: [{ number: 42, text: "PRIVATE-EXCERPT" }] })
  }))
  const requests = mockResponses({ name: readText, args: { position: 2, op: "tail" } })
  const result = await graph(f).invoke({ messages: [new HumanMessage("tail")] })
  expect(JSON.stringify(requests)).not.toMatch(/#doc-|\[原文\]|附件出处/)
  expect(requests[1].messages.at(-1)?.content).toBe('{"records":[{"number":42,"text":"PRIVATE-EXCERPT"}]}')
  expect(result.messages.at(-1)?.content).toBe("done")
  expect(JSON.stringify(result.messages)).not.toContain("PRIVATE-EXCERPT")
})

it.each(["[1,2]", "[]", "[false]", '{"answer":1}', "123"])("keeps structured evidence answers intact (%s)", async answer => {
  const f = setup()
  f.documents.read = async () => ({ text: '{"records":[{"number":1,"text":"data"}]}' })
  responseFixture(answer, { name: readText, args: { position: 2, op: "tail" } })
  const result = await graph(f).invoke({ messages: [new HumanMessage("tail")] })
  expect(result.messages.at(-1)?.content).toBe(answer)
})

it("does not attach evidence for an empty result", async () => {
  const f = setup()
  f.documents.read = async () => ({ text: '{"records":[]}' })
  mockResponses({ name: readText, args: { position: 2, op: "search", query: "unknown" } })
  const result = await graph(f).invoke({ messages: [new HumanMessage("search")] })
  expect(result.messages.at(-1)?.content).toBe("done")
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
])("projects only the requested structure and figure (vision $vision, window $budget)", async ({ vision, budget }) => {
  const f = setup()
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
    { name: readText, args: { position: 2, op: "structure", query: "图 3" } },
    ...(vision ? [{ name: viewImage, args: { position: 2, figureId: 4 } }] : [])
  )
  const response = await graph(f, budget).invoke({ messages: [new HumanMessage("图 3")] })
  expect(requests[0].tools.map(t => t.function.name)).toEqual(vision ? [readText, viewImage] : [readText])
  expect(requests[0].messages[0].content).toContain('"imageCount":null')
  expect(requests[0].messages[0].content).toContain('"size":' + bytes.length)
  expect(JSON.stringify(requests[0])).not.toMatch(/PRIVATE_BODY|CAPTION_ONLY|data:image/)
  const result = requests[1].messages.find(message => message.role === "tool")
  expect(JSON.parse(String(result?.content))).toMatchObject({
    position: 2, matchCount: 1, originalImageCount: 4, records: [{ caption: "图 3 CAPTION_ONLY", figureId: 4 }]
  })
  expect(JSON.stringify(requests[1])).not.toMatch(/PRIVATE_BODY|data:image/)
  expect(load).toHaveBeenCalledTimes(vision ? 2 : 1)
  expect(JSON.stringify(response.messages)).not.toMatch(/PRIVATE_BODY|CAPTION_ONLY|data:image/)
  expect(JSON.stringify(requests)).not.toContain("\u202e")
  expect(JSON.stringify(requests[0])).toContain("deferred.docx")
  if (vision) {
    const url = /data:image\/webp;base64,([a-zA-Z0-9+/=]+)/.exec(JSON.stringify(requests[2]))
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
    expect(requests[0].tools.map(t => t.function.name)).toEqual([readText])
    expect(JSON.stringify(requests[0].messages)).not.toContain(viewImage)
    expect(JSON.stringify(requests[0].messages)).toContain("structure")
    expect(load).not.toHaveBeenCalled()
    expect(requests[1].tools.map(t => t.function.name)).toEqual([readText])
    expect(JSON.stringify(requests[1].messages)).not.toContain("never load")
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
      ? mockResponses({ name: readText, args: { position: 1, op: "page", page: 1 } })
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
  expect(JSON.stringify(requests[0].messages)).toContain("索引前 3 页未提取到正文")
  expect(JSON.stringify(requests[1].messages)).toContain("data:image/webp")
  expect(JSON.stringify(result.messages)).not.toContain("data:image/")
}, 15000)

it("reports the actual text scope of a mixed-page review", async () => {
  const f = setup()
  const requests = mockResponses()
  f.documents.fullReview = true
  f.documents.review = async () => [{
    position: 2, first: 1, last: 1, total: 1, text: "PRIVATE", continuation: false,
    coverage: { pageCount: 17, indexedPageCount: 17, pagesWithText: 16 }
  }]
  const result = await graph(f).invoke({ messages: [new HumanMessage("请核对全文")] })
  expect(JSON.stringify(requests[0].messages)).toContain("共 17 页，已索引 17 页，其中 16 页提取到文字")
  expect(JSON.stringify(result.messages)).not.toMatch(/PRIVATE|提取到文字/)
})

it("lets the model request the physical last page of a text-only PDF with no graphic candidates", async () => {
  const f = setup()
  const bytes = Buffer.from(visualPdf(2).toString("latin1")
    .replaceAll("1 0 0 rg 20 20 100 100 re f", value => " ".repeat(value.length)), "latin1")
  f.options.inlineDocuments = createInlineDocuments({
    ...f.documents,
    files: [{ name: "text.pdf", position: 1, imageCount: 0, unscanned: true, load: async () => bytes }]
  })
  const requests = mockResponses(
    { name: readText, args: { position: 1, op: "page", page: 0 } },
    { name: viewImage, args: { position: 1, page: 0 } }
  )
  const state = await graph(f).invoke({ messages: [new HumanMessage("请核对末页布局")] })
  expect(JSON.parse(String(requests[1].messages.at(-1)?.content))).toMatchObject({
    page: 2, pageCount: 2, records: [{ text: "D3_PAGE_2" }]
  })
  const raw = JSON.stringify(requests[2].messages)
  expect(raw).toContain("PDF 文件第 2 页")
  expect(raw).toContain("data:image/webp")
  expect(raw).not.toContain("D3_PAGE_1")
  expect(JSON.stringify(state.messages)).not.toMatch(/D3_PAGE_|data:image/)
}, 15000)

it("describes an actual PDF page render without claiming an embedded picture count", async () => {
  const f = setup()
  const bytes = visualPdf(2)
  f.options.inlineDocuments = createInlineDocuments({
    ...f.documents,
    files: [{ name: "pages.pdf", imageCount: 0, size: bytes.length, position: 2, unscanned: true, load: async () => bytes }]
  })
  const requests = mockResponses(
    { name: readText, args: { position: 2, op: "structure" } },
    { name: viewImage, args: { position: 2, figureId: 2 } }
  )
  await graph(f).invoke({ messages: [new HumanMessage("PDF 第二页")] })
  expect(requests[0].messages[0].content).toContain("整页渲染候选")
  expect(JSON.parse(String(requests[1].messages.at(-1)?.content))).toMatchObject({
    originalImageCount: null, indexedRenderablePageCount: 2
  })
  const final = JSON.stringify(requests[2].messages)
  expect(final).toContain("PDF 整页渲染候选 2")
  expect(final).toContain("第 2 页（整页渲染）")
  expect(final).not.toContain("按需读取的文档内嵌图")
}, 15000)

it("routes a listed projection to Python, exposing the report only to the current model", async () => {
  const f = setup()
  const reader = f.bind()!
  const ipc = await import("../file-runtime/ipc")
  const { fileProgramMiddleware } = await import("../file-runtime/graph")
  const name = "run_file_program"
  const sent = mockResponses(
    { name: readText, args: { position: 2, op: "structure" } },
    { name, args: {title:"count", positions: [2], source:"pass" } }
  )
  const allowed = vi.spyOn(ipc, "runtimeAvailable").mockReturnValue(true)
  const execute = vi.spyOn(ipc, "executeTask").mockImplementation(async (_win, _req, _valid, task) => {
    if (!await task!.confirm("allow", task!.scope, task!.signal)) throw Error()
    const [input] = await task!.inputs(task!.signal)
    expect(input.format).toBe("json")
    expect(Buffer.from(input.bytes).toString()).toContain("PRIVATE EXCERPT")
    task!.direct.report("PRIVATE_REPORT")
    return "fixture-receipt"
  })
  try {
    const model = getModelInstance(f.config, undefined, 1, "agent", "fixture", reader.check)
    const program = fileProgramMiddleware({
      model: f.config, check: reader.check, scope: reader.programScope, docs: f.documents,
      turn: { owner: {webContents:{id:42},isDestroyed:()=>false} as never, threadId:"t",
        modelId:f.config.ref, question:"count", source:"desktop", hasInputs:true, check:vi.fn() },
      approve: async (req, _abort, owner) => {
        expect(owner).toBe(42)
        return {type:"approve", tool_call_id:req.id}
      }
    })
    const state = await createAgent({ model, tools: [], middleware: [program, reader.middleware(16000)] })
      .invoke({ messages: [new HumanMessage("count")] })
    expect(execute).toHaveBeenCalledOnce()
    expect(JSON.stringify(state.messages)).toContain("fixture-receipt")
    expect(JSON.stringify(state.messages)).not.toContain("PRIVATE EXCERPT")
    expect(sent.map(r => r.tools.some(t => t.function.name === name))).toEqual([true, true, true])
    expect(JSON.stringify(sent[2].messages)).toContain("PRIVATE_REPORT")
    expect(JSON.stringify(state.messages)).not.toContain("PRIVATE_REPORT")
  } finally {
    execute.mockRestore()
    allowed.mockRestore()
  }
})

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
  if (reason === "budget") expect(requests[0].tools.map(t => t.function.name)).not.toContain(viewImage)
  const raw = JSON.stringify(requests[0].messages)
  expect(raw).toContain("scan.pdf")
  expect(raw).not.toContain(viewImage)
})

it.each(["direct", "review", "unavailable"])("leaves full-document method to the primary model (%s)",async method=>{
 const sweep=method!=="direct"
 const f=setup()
 const review=vi.fn(async()=>[{position:2,first:1,last:1,total:1,text:"SCOPE_TEXT",continuation:false}])
 if(method==="unavailable")review.mockRejectedValue(new Error("private detail"))
 f.options.inlineDocuments={...f.documents,fullReview:true,review,authorizedOriginal:async()=>Buffer.from("ok"),
   files:[{name:"report.docx",unscanned:true,imageCount:0,position:2,size:2}]}
 const reader=f.bind()!
 const requests=mockResponses(sweep ? {name:readText,args:{op:"review",position:2}} : {name:"run_file_program",args:{}})
 const model=getModelInstance(f.config,undefined,1,"agent","fixture",reader.check)
 const program=tool(async()=>"program done",{name:"run_file_program",description:"test",schema:z.strictObject({})})
 const result=await createAgent({model,tools:[program],middleware:[reader.middleware(16000)]})
   .invoke({messages:[new HumanMessage("完整阅读这份文件")]})
 expect(review).toHaveBeenCalledTimes(sweep?1:0)
 expect(JSON.stringify(requests[0].messages)).not.toContain("SCOPE_TEXT")
 expect(JSON.stringify(requests[1].messages)).toContain(method==="unavailable"?"全文读取未完成":sweep?"SCOPE_TEXT":"program done")
 expect(JSON.stringify(requests)).not.toContain("private detail")
 expect(JSON.stringify(result.messages)).not.toContain("SCOPE_TEXT")
})

it("requires a complete desktop original grant before choosing full review by program", () => {
  const { documents } = setup()
  const docs = { ...documents, authorizedOriginal: async () => Buffer.from("x"),
    files: [{ name: "report.pdf", position: 1, imageCount: 0, unscanned: true as const }] }
  expect(canProgramReview(docs)).toBe(true)
  expect(canProgramReview({ ...docs, source: "bot" })).toBe(false)
  expect(canProgramReview({ ...docs, incompleteBatch: true })).toBe(false)
  expect(canProgramReview({ ...docs, files: [...docs.files, ...documents.files] })).toBe(false)
  expect(canProgramReview({ ...docs, files: [{ ...docs.files[0], textOnly: true }] })).toBe(false)
})

it("reuses an automatic review if the programming tool is unavailable", async () => {
  const f = setup()
  const review = vi.fn(async () => [{position: 2, first: 1, last: 1, total: 1, text: "AUTO_SCOPE", continuation: false}])
  f.options.inlineDocuments = {
    ...f.documents, fullReview: true, review, authorizedOriginal: async () => Buffer.from("ok"),
    files: [{name: "report.docx", unscanned: true, imageCount: 0, position: 2, size: 2}]
  }
  const requests = mockResponses({ name: readText, args: { op: "review", position: 2 } })
  const state = await graph(f).invoke({messages: [new HumanMessage("完整阅读这份文件")]})
  expect(review).toHaveBeenCalledOnce()
  expect(JSON.stringify(requests[0].messages)).toContain("AUTO_SCOPE")
  expect(JSON.stringify(requests[1].messages)).toContain("本轮已提供全文核对结果")
  expect(JSON.stringify(state.messages)).not.toContain("AUTO_SCOPE")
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
    {name:readText,args:{op:"structure",position:2}},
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
