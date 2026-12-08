import { describe, expect, it } from "vitest"
import { inspectImageRequest } from "./image-request"

const body = (count: number) =>
  JSON.stringify({
    messages: [
      {
        role: "user",
        content: Array.from({ length: count }, () => ({
          type: "image_url",
          image_url: { url: "data:image/png;base64,AA==" }
        }))
      }
    ]
  })

describe("image request limits", () => {
  it("requires an explicit image capability and counts all retained images", () => {
    expect(inspectImageRequest(body(1), false)?.rejection?.status).toBe(400)
    expect(inspectImageRequest(body(3), true)).toEqual({ rejection: undefined })
    expect(inspectImageRequest(body(10), true)).toEqual({ rejection: undefined })
    expect(inspectImageRequest(body(4), true, { maxImages: 3 })?.rejection?.status).toBe(400)
  })

  it("rejects a single-image overflow even when the encoded request fits the JSON budget", () => {
    const url = "data:image/webp;base64," + Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64")
    const request = JSON.stringify({
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }]
    })
    expect(Buffer.byteLength(request)).toBeLessThan(12 * 1024 * 1024)
    expect(inspectImageRequest(request, true)?.rejection?.status).toBe(400)
  })

  it("allows ordinary text mentioning image_url", () => {
    expect(
      inspectImageRequest(
        JSON.stringify({ messages: [{ role: "user", content: "image_url" }] }),
        false
      )
    ).toBeUndefined()
  })

  it("applies the image count across historical and current messages", () => {
    const image = { type: "image_url", image_url: { url: "data:image/webp;base64,AA==" } }
    const request = (history: number) =>
      JSON.stringify({
        messages: [
          { role: "user", content: Array(history).fill(image) },
          { role: "assistant", content: "Earlier answer" },
          { role: "user", content: [image] }
        ]
      })
    expect(inspectImageRequest(request(2), true, { maxImages: 3 })).toEqual({
      rejection: undefined
    })
    expect(inspectImageRequest(request(3), true, { maxImages: 3 })?.rejection?.status).toBe(400)
  })

  it("separates the encoded request limit from the image byte limit", () => {
    const url = "data:image/webp;base64," + Buffer.alloc(2 * 1024 * 1024).toString("base64")
    const request = (text: string) =>
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text },
              { type: "image_url", image_url: { url } }
            ]
          }
        ]
      })
    expect(
      inspectImageRequest(request("boundary"), true, { maxRequestBytes: 4 * 1024 * 1024 })
    ).toEqual({ rejection: undefined })
    expect(
      inspectImageRequest(request("x".repeat(4 * 1024 * 1024)), true, {
        maxRequestBytes: 4 * 1024 * 1024
      })?.rejection?.status
    ).toBe(400)
  })
})

describe("configured image request boundaries", () => {
  it("checks exact UTF-8 request bytes including Unicode text and JSON wrapping", () => {
    const request = body(4).replace('"messages":', '"note":"图文🙂","messages":')
    const size = Buffer.byteLength(request)
    expect(inspectImageRequest(request, true, { maxRequestBytes: size })).toEqual({
      rejection: undefined
    })
    expect(
      inspectImageRequest(request, true, { maxRequestBytes: size - 1 })?.rejection?.status
    ).toBe(400)
  })

  it("applies configured per-image bytes independently from aggregate bytes", () => {
    const request = body(10)
    expect(inspectImageRequest(request, true, { maxImageBytes: 1 })).toEqual({
      rejection: undefined
    })
    const larger = request.replace("AA==", "AAAA")
    expect(inspectImageRequest(larger, true, { maxImageBytes: 1 })?.rejection?.status).toBe(400)
  })

  it("bounds cumulative binary data even if a configured request limit is larger", () => {
    const block = {
      type: "image_url",
      image_url: {
        url: "data:image/webp;base64," + Buffer.alloc(2 * 1024 * 1024).toString("base64")
      }
    }
    const request = JSON.stringify({ messages: [{ role: "user", content: Array(13).fill(block) }] })
    expect(
      inspectImageRequest(request, true, { maxRequestBytes: 100 * 1024 * 1024 })?.rejection?.status
    ).toBe(400)
  })
})
