import { afterEach, expect, it, vi } from "vitest"
import { FileModelError } from "../models/model-fetch-error"
import { privateCompletion } from "./transport"
import type { ResolvedModelConfig } from "../models/registry"
vi.mock("../storage", () => ({ getUserInfo: () => ({ sapId: "12345678" }) }))
const model = {
  baseUrl: "https://model.cmbchina.cn/v1",
  model: "test",
  apiKey: "secret"
} as ResolvedModelConfig
const signal = new AbortController().signal
const request = { messages: ["question"], tools: [] }
afterEach(() => vi.unstubAllGlobals())
it.each(["https:", "http:"])("checks actual account headers without streaming or redirects on %s", async protocol => {
  const send = vi.fn(async () => new Response("{}"))
  vi.stubGlobal("fetch", send)
  const check = vi.fn((headers?: Headers) => {
    if (headers) expect(headers.get("x-user-id")).toBe("12345678")
  })
  await privateCompletion({ ...model, baseUrl: model.baseUrl.replace("https:", protocol) }, signal, check)(request)
  expect(send).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({ redirect: "manual", body: expect.stringContaining('"stream":false') })
  )
  expect(check).toHaveBeenCalledTimes(3)
})
it("blocks changed identity, unsupported destinations and oversized requests", async () => {
  const send = vi.fn()
  vi.stubGlobal("fetch", send)
  const complete = privateCompletion(model, signal, (headers) => {
    if (headers) throw Error("account")
  })
  await expect(complete(request)).rejects.toThrow("account")
  await expect(complete({ ...request, messages: ["x".repeat(40000)] })).rejects.toThrow("budget")
  expect(() =>
    privateCompletion({ ...model, baseUrl: "ftp://example.com" }, signal, () => {})
  ).toThrow()
  expect(send).not.toHaveBeenCalled()
})

it("keeps a safe phase, cause and masked trace in file sessions", async () => {
  const response = Response.json({ error: { param: "tools", message: "unsupported PRIVATE" } }, {
    status: 485, headers: { "x-request-id": "0123456789abcdef0123456789abcdef" }
  })
  vi.stubGlobal("fetch", vi.fn(async () => response))
  const complete = privateCompletion(model, signal, () => {})
  const error = await complete({ ...request, messages: [{ role: "tool" }] }).catch(e => e)
  expect(error).toBeInstanceOf(FileModelError)
  expect((error as FileModelError).message).toBe("工具结果回传 · 模型不支持请求参数 tools · HTTP 485 · 请求 ID …89abcdef")
})

it("blocks file-session redirects without leaking the destination or losing the request phase", async () => {
  const send = vi.fn(async () => new Response(null, { status: 307, headers: { location: "http://PRIVATE/" } }))
  vi.stubGlobal("fetch", send)
  await expect(privateCompletion(model, signal, () => {})({ ...request, messages: [{ role: "user" }] }))
    .rejects.toThrow(/^首次请求 · 已阻止模型接口重定向，请核对接口地址 · HTTP 307$/)
  expect(send).toHaveBeenCalledOnce()
})

it("discards an HTTP error before the gateway can clone its contents", async () => {
  const response = new Response("secret", { status: 400 })
  const clone = vi.spyOn(response, "clone")
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response)
  )
  await expect(privateCompletion(model, signal, () => {})(request)).rejects.toThrow("HTTP 400")
  expect(clone).not.toHaveBeenCalled()
  expect(response.bodyUsed).toBe(true)
})
