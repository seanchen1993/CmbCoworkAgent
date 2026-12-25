import { afterEach, expect, it, vi } from "vitest"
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
it("checks actual account headers at the final boundary without enabling SDK streaming or redirects", async () => {
  const send = vi.fn(async () => new Response("{}"))
  vi.stubGlobal("fetch", send)
  const check = vi.fn((headers?: Headers) => {
    if (headers) expect(headers.get("x-user-id")).toBe("12345678")
  })
  await privateCompletion(model, signal, check)(request)
  expect(send).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({ redirect: "error", body: expect.stringContaining('"stream":false') })
  )
  expect(check).toHaveBeenCalledTimes(3)
})
it("blocks changed identity, unencrypted destinations and oversized requests", async () => {
  const send = vi.fn()
  vi.stubGlobal("fetch", send)
  const complete = privateCompletion(model, signal, (headers) => {
    if (headers) throw Error("account")
  })
  await expect(complete(request)).rejects.toThrow("account")
  await expect(complete({ ...request, messages: ["x".repeat(40000)] })).rejects.toThrow("budget")
  expect(() =>
    privateCompletion({ ...model, baseUrl: "http://example.com" }, signal, () => {})
  ).toThrow()
  expect(send).not.toHaveBeenCalled()
})

it("discards an HTTP error before the gateway can clone its contents", async () => {
  const response = new Response("secret", { status: 400 })
  const clone = vi.spyOn(response, "clone")
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response)
  )
  await expect(privateCompletion(model, signal, () => {})(request)).rejects.toThrow("model")
  expect(clone).not.toHaveBeenCalled()
  expect(response.bodyUsed).toBe(true)
})
