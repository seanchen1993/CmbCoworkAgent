import { describe, expect, it, vi } from "vitest"
import { documentToolsFor } from "./document-tools"
import { attachmentRouteFingerprint } from "./attachment-route"

const { lookup, available } = vi.hoisted(() => ({ lookup: vi.fn(), available: vi.fn(() => true) }))
vi.mock("../file-runtime/availability", () => ({ runtimeAvailable: available }))
vi.mock("./registry", () => ({ getModelConfigByRef: lookup }))
vi.mock("./connection", () => ({ attachmentConnectionIdentity: () => undefined }))

describe("document routes", () => {
  const config = {
    id: "demo", model: "model", ref: "custom:demo", source: "custom" as const,
    baseUrl: "https://proxy.example.test/v1", apiKey: "fixture"
  }
  it("retains model availability and explicit opt-outs", () => {
    expect(documentToolsFor(undefined)).toBe("none")
    for (const model of [null, { ...config, documentTools: "none" }, { ...config, unavailableReason: "closed" },
      { ...config, apiKey: "", documentTools: "image" },
      { ...config, ref: "custom:other", documentTools: "text" }]) {
      lookup.mockReturnValue(model)
      expect(documentToolsFor(config.ref)).toBe("none")
    }
    lookup.mockReturnValue({ ...config, documentTools: "image" })
    expect(documentToolsFor(config.ref)).toBe("text")
    lookup.mockReturnValue({ ...config, documentTools: "image", inputModalities: ["image"] })
    expect(documentToolsFor(config.ref)).toBe("image")
  })

  it.each([
    { source: "custom", ref: "custom:demo" },
    { source: "builtin", ref: "builtin:demo" },
    { source: "builtin", ref: "builtin:demo", transport: "idle-gateway" }
  ])("defaults to text results without a declaration on $ref / $transport", route => {
    for (const inputModalities of [undefined, ["text"], ["text", "image"]]) {
      const model = { ...config, ...route, inputModalities }
      lookup.mockReturnValue(model)
      expect(documentToolsFor(model.ref)).toBe("text")
      lookup.mockReturnValue({ ...model, documentTools: "none" })
      expect(documentToolsFor(model.ref)).toBe("none")
    }
  })

  it.each(["http://127.0.0.1:3210", "http://internal.test", "http://[::1]:8080/v1"])(
    "enables the same program route without expanding image access on %s", baseUrl => {
      const model = { ...config, baseUrl, inputModalities: ["image" as const] }
      lookup.mockReturnValue(model)
      expect(documentToolsFor(model.ref)).toBe("text")
      lookup.mockReturnValue({ ...model, documentTools: "image" })
      expect(documentToolsFor(model.ref)).toBe("image")
      lookup.mockReturnValue({ ...model, documentTools: "none" })
      expect(documentToolsFor(model.ref)).toBe("none")
      expect(attachmentRouteFingerprint(model)).not.toBe(attachmentRouteFingerprint({
        ...model, baseUrl: baseUrl.replace("http:", "https:")
      }))
    })

  it.each(["file:///a", "ftp://host", "http://u:p@host", "http://host/v1?key=x", "bad url", "https://u:p@host",
    "https://host/path?key=x", "https://host/#fragment", "https://host/v1?"])(
    "uses direct delivery on an ineligible connection %s", baseUrl => {
      for (const documentTools of [undefined, "text", "image"]) {
        lookup.mockReturnValue({ ...config, baseUrl, documentTools, inputModalities: ["image"] })
        expect(documentToolsFor(config.ref)).toBe("none")
      }
    })

  it("keeps direct text when the runner is unavailable and checks availability again after recovery", () => {
    lookup.mockReturnValue(config)
    available.mockReturnValueOnce(false)
    expect(documentToolsFor(config.ref)).toBe("none")
    expect(documentToolsFor(config.ref)).toBe("text")
    lookup.mockReturnValue({ ...config, documentTools: "text" })
    available.mockReturnValueOnce(false)
    expect(documentToolsFor(config.ref)).toBe("none")
  })

  it("uses direct text for new uploads while retaining the independent viewer without a runner", () => {
    lookup.mockReturnValue({ ...config, documentTools: "image", inputModalities: ["text", "image"] })
    available.mockReturnValue(false)
    try {
      expect(documentToolsFor(config.ref, "program")).toBe("none")
      expect(documentToolsFor(config.ref)).toBe("image")
    } finally {
      available.mockReturnValue(true)
    }
    expect(documentToolsFor(config.ref, "program")).toBe("image")
  })

  it("preserves verified image capability without giving it to proxies or lookalikes", () => {
    const deep = { ...config, model: "deepseek-v4-flash", baseUrl: "https://api.deepseek.com" }
    lookup.mockReturnValue(deep)
    expect(documentToolsFor(config.ref)).toBe("text")
    const vision = { ...deep, inputModalities: ["text", "image"] as ("text" | "image")[] }
    lookup.mockReturnValue(vision)
    expect(documentToolsFor(config.ref)).toBe("image")
    for (const override of [{ documentTools: "text" }, { baseUrl: "https://api.deepseek.com.invalid" },
      { model: "deepseek-v4-flash-other" }, { source: "builtin" }, { transport: "idle-gateway" }]) {
      lookup.mockReturnValue({ ...vision, ...override })
      expect(documentToolsFor(config.ref)).toBe("text")
    }
    lookup.mockReturnValue({ ...vision, documentTools: "none" })
    expect(documentToolsFor(config.ref)).toBe("none")
  })

  it("binds effective document tools and image capability to pending deliveries", () => {
    const original = attachmentRouteFingerprint(config)
    expect(attachmentRouteFingerprint({ ...config, documentTools: "text" })).toBe(original)
    expect(attachmentRouteFingerprint({ ...config, documentTools: "none" })).not.toBe(original)
    const visual = { ...config, inputModalities: ["image" as const] }
    expect(attachmentRouteFingerprint(visual)).not.toBe(original)
    expect(attachmentRouteFingerprint({ ...visual, documentTools: "image" })).not.toBe(attachmentRouteFingerprint(visual))
  })
})
