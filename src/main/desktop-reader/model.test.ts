import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http"
import sharp from "sharp"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { declaredImageCapability } from "../../shared/model-catalog"
import { READ_TEXT, VIEW_IMAGE, type GrantedDocument } from "../attachment-reader/round"
import type { ReaderReceipt } from "../attachment-reader/transport"
import { attachmentRouteFingerprint } from "../models/attachment-route"
import * as connection from "../models/connection"
import type { ResolvedModelConfig } from "../models/registry"
import { askDesktopModel, resolveReaderModel } from "./model"

let config: ResolvedModelConfig
let user: { sapId: string; ystId: string } | null
vi.mock("../models/registry", () => ({ getModelConfigByRef: () => config }))
vi.mock("../storage", () => ({ getUserInfo: () => user }))

const received: { raw: string; headers: IncomingHttpHeaders; path?: string }[] = []
const receipts: ReaderReceipt[] = []
let reply: (ref: string, response: ServerResponse) => unknown
let server: ReturnType<typeof createServer>
let document: GrantedDocument
let pixels: Buffer[]
let controller: AbortController

function answer(content = "已回答") {
  return { choices: [{ message: { role: "assistant", content } }] }
}
function invoke(args: object, name = READ_TEXT, id = "tool-" + received.length) {
  const call = { id, type: "function", function: { name, arguments: JSON.stringify(args) } }
  return { choices: [{ message: { role: "assistant", tool_calls: [call] } }] }
}
function model() {
  return resolveReaderModel({
    modelId: config.ref,
    capability: declaredImageCapability(config),
    routeFingerprint: attachmentRouteFingerprint(config)
  })
}
function ask(overrides: Partial<Parameters<typeof askDesktopModel>[0]> = {}) {
  return askDesktopModel({
    model: model(),
    documents: [document],
    question: "请按需查询",
    history: [],
    images: true,
    assertCurrent: () => controller.signal.throwIfAborted(),
    signal: controller.signal,
    record: (receipt) => receipts.push(receipt),
    ...overrides
  })
}
function requestAt(i: number) {
  const payload = JSON.parse(received[i].raw)
  return { ...payload, ...JSON.parse(payload.messages[1].content) }
}

beforeEach(async () => {
  received.length = receipts.length = 0
  controller = new AbortController()
  user = { sapId: "12345678", ystId: "654321" }
  pixels = await Promise.all(
    ["red", "green", "blue", "yellow"].map((background) =>
      sharp({ create: { width: 2, height: 2, channels: 3, background } })
        .webp()
        .toBuffer()
    )
  )
  document = {
    name: "资料.docx",
    assertCurrent: () => controller.signal.throwIfAborted(),
    sha256: "a".repeat(64),
    revision: randomUUID(),
    completeTail: true,
    passages: ["不得发送的邻段", "代号甲", "😃乙，合成秘密", "最后一行"].map((value, i) => ({
      number: i + 1,
      location: ["第一行", "第二行，字符 1–3", "第二行，字符 4–11", "第三行"][i],
      read: async () => value
    })),
    figures: pixels.map((image, i) => ({
      number: i + 1,
      size: image.byteLength,
      readWebp: async () => image
    }))
  }
  reply = () => answer()
  server = createServer(async (req, res) => {
    req.setEncoding("utf8")
    let raw = ""
    for await (const chunk of req) raw += chunk
    received.push({ raw, headers: req.headers, path: req.url })
    const result = reply(requestAt(received.length - 1).directory[0].ref, res)
    if (result)
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("loopback")
  config = {
    ref: "custom:fixture",
    id: "fixture",
    source: "custom",
    model: "test",
    name: "本机模拟",
    baseUrl: "http://127.0.0.1:" + address.port + "/private/v1/",
    apiKey: "fixture-credential",
    inputModalities: ["text", "image"],
    maxTokens: 64000,
    maxOutputTokens: 2048
  }
})
afterEach(async () => {
  controller.abort()
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  vi.restoreAllMocks()
})

describe("desktop attachment reader loopback", () => {
  it("sends only the directory, requested text hit and requested WebP, in sequence", async () => {
    reply = (ref) => {
      switch (received.length) {
        case 1:
          return invoke({ ref, op: "directory" })
        case 2:
          return invoke({ ref, op: "search", query: "甲😃乙" })
        case 3:
          return invoke({ ref, figureId: 2 }, VIEW_IMAGE)
        default:
          return answer("分析完毕 " + ref)
      }
    }
    await expect(ask()).resolves.toBe("分析完毕 [引用]")
    expect(received).toHaveLength(4)
    expect(received[0].path).toBe("/private/v1/chat/completions")
    expect(received[0].headers.authorization).toBe("Bearer fixture-credential")
    expect(received[0].headers["x-user-id"]).toBeUndefined()
    expect(received[0].raw + received[1].raw).not.toMatch(/邻段|甲|秘密|最后|base64/)
    expect(received[2].raw).toContain("合成秘密")
    expect(received[2].raw).not.toContain("base64")
    expect(received[3].raw).not.toMatch(/邻段|最后|fixture-credential|12345678|private/)
    expect(received[3].raw).not.toContain(document.revision)
    expect(requestAt(3).messages.slice(-2)).toEqual([
      {
        role: "tool",
        tool_call_id: "tool-3",
        content: JSON.stringify({ ref: requestAt(0).directory[0].ref, figureId: 2 })
      },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "data:image/webp;base64," + pixels[1].toString("base64") }
          }
        ]
      }
    ])
    expect(receipts.filter((r) => r.status === "confirmed")).toMatchObject([
      { sequence: 1, kind: "directory", positions: [] },
      { sequence: 2, kind: "directory", positions: [1, 2, 3, 4] },
      { sequence: 3, kind: "text", positions: [2, 3], partial: true, revision: document.revision },
      { sequence: 4, kind: "figure", positions: [2], revision: document.revision }
    ])
  })

  it("renews aliases and gateway sessions across three turns, never replays tools", async () => {
    config.transport = "idle-gateway"
    config.model = "pro"
    reply = (ref) => {
      if (received.length === 1) return invoke({ ref, figureId: 2 }, VIEW_IMAGE)
      if (received.length === 4) return invoke({ ref, op: "tail" })
      return answer("回答" + received.length)
    }
    const first = { question: "图中有什么", answer: await ask({ question: "图中有什么" }) }
    const second = { question: "它呢", answer: await ask({ question: "它呢", history: [first] }) }
    await ask({ question: "末尾呢", history: [first, second] })
    expect(requestAt(2).history).toEqual([first])
    expect(requestAt(3).history).toEqual([first, second])
    expect(received[4].raw).toContain("最后一行")
    expect(
      received
        .slice(2)
        .map((r) => r.raw)
        .join("")
    ).not.toContain("base64")
    expect(new Set([0, 2, 3].map((i) => requestAt(i).directory[0].ref)).size).toBe(3)
    expect(new Set(received.map((r) => r.headers["x-session-id"])).size).toBe(3)
    expect(new Set(received.map((r) => r.headers["x-request-id"])).size).toBe(5)
    expect(received[0].headers).toMatchObject({
      "x-spaid": "12345678",
      "x-gateway-key": config.apiKey
    })
    expect(received[0].headers.authorization).toBeUndefined()
    config.apiKey = "new"
    await ask()
    expect(received[5].raw).not.toMatch(/回答|图中有什么|最后一行|base64/)
  })

  it("bounds history, strips extra fields and marks long answers", async () => {
    const history = Array.from({ length: 5 }, (_, i) => ({
      question: "Q" + i,
      answer: "A",
      extra: "old-tool-output"
    }))
    reply = () => answer("😃".repeat(10000))
    const result = await ask({ history })
    expect(result.length).toBeLessThanOrEqual(16384)
    expect(result).toMatch(/😃\n（回答过长，已截断）$/)
    expect(requestAt(0).history).toHaveLength(4)
    expect(received[0].raw).not.toMatch(/Q0|old-tool-output/)
    history[3].answer = "x".repeat(16384)
    await ask({ history })
    expect(requestAt(1).history).toEqual([{ question: "Q4", answer: "A" }])
  })

  it.each(["text", "undeclared", "denied"])(
    "never advertises or reads images for %s",
    async (mode) => {
      if (mode !== "denied") config.inputModalities = mode === "text" ? ["text"] : undefined
      reply = (ref) => invoke({ ref, figureId: 1 }, VIEW_IMAGE)
      await expect(ask({ images: false })).rejects.toThrow()
      expect(received).toHaveLength(1)
      expect(received[0].raw).not.toMatch(/figures|view_attachment_image|base64/)
      if (mode !== "denied") await expect(ask()).rejects.toThrow()
      expect(received).toHaveLength(1)
    }
  )

  it.each([
    [{ estimatedTokensPerImage: 1 }, 4],
    [{ estimatedTokensPerImage: 8200 }, 2],
    [{ estimatedTokensPerImage: 16384 }, 0],
    [{ maxImages: 1 }, 2],
    [{ maxRequestBytes: 100 }, 0],
    [{ maxImageBytes: 20 }, 0]
  ] as const)("enforces image and wire limits %j", async (limits, count) => {
    config.imageInputLimits = limits
    reply = (ref) => invoke({ ref, figureId: received.length }, VIEW_IMAGE)
    await expect(ask()).rejects.toThrow()
    expect(received).toHaveLength(count)
  })

  it.each(["abort", "change key", "account", "revoke", "record failed"])(
    "stops before tool result on %s",
    async (mode) => {
      reply = (ref) => invoke({ ref, op: "tail" })
      let revoked = false
      await expect(
        ask({
          assertCurrent() {
            if (revoked) throw new Error("revoked")
          },
          record(receipt) {
            if (receipt.status !== "attempted" || receipt.sequence !== 2) return
            if (mode === "abort") controller.abort()
            if (mode === "change key") config = { ...config, apiKey: "replacement" }
            if (mode === "account") user = null
            if (mode === "revoke") revoked = true
            if (mode === "record failed") throw new Error("full")
          }
        })
      ).rejects.toThrow()
      expect(received).toHaveLength(1)
      expect(received[0].raw).not.toContain("最后一行")
    }
  )

  it.each([
    "redirect",
    "disconnect",
    "oversize",
    "unsupported",
    "gateway",
    "stop",
    "malformed",
    "truncated"
  ])("does not retry or echo %s", async (mode) => {
    if (mode === "gateway") Object.assign(config, { transport: "idle-gateway", model: "pro" })
    reply = (_, res) => {
      if (mode === "redirect") res.writeHead(307, { location: config.baseUrl }).end()
      if (mode === "disconnect") res.destroy()
      if (mode === "oversize")
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(answer("x".repeat(4 * 1024 * 1024))))
      if (mode === "unsupported" || mode === "gateway")
        res.writeHead(400).end("private-server-error")
      if (mode === "stop") controller.abort()
      if (mode === "malformed") return { error: "private-server-error", ...answer() }
      if (mode === "truncated")
        return { choices: [{ ...answer().choices[0], finish_reason: "length" }] }
      return undefined
    }
    await expect(ask()).rejects.toThrow(
      /^(已停止附件问答|附件问答失败，请检查授权、额度和模型工具支持，或选择直接发送)$/
    )
    expect(received).toHaveLength(1)
    expect(receipts.at(-1)?.status).toBe(
      mode === "unsupported" || mode === "gateway"
        ? "rejected"
        : mode === "truncated"
          ? "confirmed"
          : "unknown"
    )
  })

  it.each(["name", "path", "cursor", "repeat", "id", "parallel", "range", "budget"])(
    "rejects invalid or excessive calls: %s",
    async (mode) => {
      reply = (ref) => {
        const tail = { ref, op: "tail" }
        if (mode === "name") return invoke(tail, "shell")
        if (mode === "path") return invoke({ ...tail, path: "credentials" })
        if (mode === "cursor")
          return invoke({ ref, op: "search", query: "a", cursor: randomUUID() })
        if (mode === "repeat") return invoke(tail)
        if (mode === "id")
          return invoke(
            received.length === 1 ? tail : { ref, op: "directory" },
            READ_TEXT,
            "reused"
          )
        if (mode === "parallel") {
          const response = invoke(tail)
          const calls = response.choices[0].message.tool_calls
          calls.push({ ...calls[0], id: "parallel" })
          return response
        }
        if (mode === "range") return invoke({ ref, op: "range", range: [1, 9] })
        return invoke({ ref, op: "search", query: "not present " + received.length })
      }
      await expect(ask()).rejects.toThrow()
      expect(received).toHaveLength(mode === "budget" ? 9 : ["id", "repeat"].includes(mode) ? 2 : 1)
    }
  )

  it("binds local accounts, the key, route and budgets without exposing them", () => {
    const initial = model()
    expect(initial.origin).toBe(new URL(config.baseUrl).origin)
    expect(JSON.stringify(initial)).not.toMatch(/fixture-credential|12345678|654321|private/)
    const fingerprints = new Set([initial.fingerprint])
    user!.ystId = "changed"
    fingerprints.add(model().fingerprint)
    user = null
    fingerprints.add(model().fingerprint)
    config.apiKey = "replacement"
    fingerprints.add(model().fingerprint)
    config.baseUrl += "other"
    fingerprints.add(model().fingerprint)
    config.maxTokens = 32000
    fingerprints.add(model().fingerprint)
    config.imageInputLimits = { maxImages: 1 }
    fingerprints.add(model().fingerprint)
    expect(fingerprints.size).toBe(7)
    expect(() => resolveReaderModel(initial.endpoint)).toThrow()
  })

  it("checks the actual gateway headers after connection setup", async () => {
    config.transport = "idle-gateway"
    config.model = "pro"
    const original = connection.getModelConnection
    vi.spyOn(connection, "getModelConnection").mockImplementation((config, options) =>
      original(config, {
        ...options,
        fetch: (input, init) => {
          const headers = new Headers(init?.headers)
          headers.set("x-spaid", "87654321")
          return options!.fetch!(input, { ...init, headers })
        }
      })
    )
    await expect(ask()).rejects.toThrow()
    expect(received).toHaveLength(0)
  })

  it("yields during a continuous search and cancels without a second request", async () => {
    let reads = 0
    document.passages = Array.from({ length: 10000 }, (_, i) => ({
      number: i + 1,
      location: "段 " + i,
      read: async () => {
        if (++reads === 1) setImmediate(() => controller.abort())
        return "x".repeat(440)
      }
    }))
    reply = (ref) => invoke({ ref, op: "search", query: "absent" })
    await expect(ask()).rejects.toThrow("已停止")
    expect(reads).toBe(128)
    expect(received).toHaveLength(1)
  })

  it("rejects context overflow after encoding the actual tool request", async () => {
    config.maxTokens = 12000
    reply = (ref) => {
      const result = invoke({ ref, op: "tail" })
      return {
        choices: [{ message: { ...result.choices[0].message, content: "长".repeat(4000) } }]
      }
    }
    await expect(ask({ images: false })).rejects.toThrow()
    expect(received).toHaveLength(1)
    expect(receipts.at(-1)).toMatchObject({ sequence: 1, status: "confirmed" })
  })

  it("refuses non-service hours, missing gateway identity and unsupported endpoints", () => {
    for (const baseUrl of [
      "http://example.test",
      "https://user:key@example.test",
      "https://example.test/?token=a",
      "https://example.test/responses",
      "https://example.test/messages",
      "not-a-url"
    ]) {
      config.baseUrl = baseUrl
      expect(model).toThrow()
    }
    config.baseUrl = "https://example.test/v1"
    config.transport = "idle-gateway"
    config.model = "ultra"
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-21T12:00:00+08:00"))
    expect(model).toThrow("非服务时段")
    config.model = "pro"
    user = null
    expect(model).toThrow()
    expect(received).toHaveLength(0)
  })
})
