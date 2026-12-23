import { describe, expect, it, vi } from "vitest"
import { documentToolsFor } from "./document-tools"
import { attachmentRouteFingerprint } from "./attachment-route"

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock("./registry", () => ({ getModelConfigByRef: lookup }))
vi.mock("./connection", () => ({ attachmentConnectionIdentity: () => undefined }))

describe("document routes", () => {
  const config = {
    id: "demo", model: "model", ref: "custom:demo", source: "custom" as const,
    baseUrl: "http://127.0.0.1:3210", apiKey: "fixture"
  }
  it("does not infer tool use or tool images from direct input", () => {
    expect(documentToolsFor(undefined)).toBe("none")
    for (const model of [null, config, { ...config, inputModalities: ["image"] },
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

  it("recognizes only the verified route, never overriding an explicit opt-out", () => {
    const deep = { ...config, model: "deepseek-v4-flash", baseUrl: "https://api.deepseek.com" }
    lookup.mockReturnValue(deep)
    expect(documentToolsFor(config.ref)).toBe("text")
    const vision = { ...deep, inputModalities: ["text", "image"] as ("text" | "image")[] }
    lookup.mockReturnValue(vision)
    expect(documentToolsFor(config.ref)).toBe("image")
    expect(attachmentRouteFingerprint(vision)).not.toEqual(attachmentRouteFingerprint(deep))
    for (const override of [{ documentTools: "none" }, { baseUrl: "https://api.deepseek.com.invalid" },
      { baseUrl: "http://api.deepseek.com" }, { model: "deepseek-v4-flash-other" }, { source: "builtin" }]) {
      lookup.mockReturnValue({ ...vision, ...override })
      expect(documentToolsFor(config.ref)).toBe("none")
    }
  })

  it("binds tool changes without modifying fingerprints for legacy models", () => {
    const original = attachmentRouteFingerprint(config)
    expect(attachmentRouteFingerprint({ ...config, inputModalities: ["image"] })).toEqual(original)
    const text = attachmentRouteFingerprint({ ...config, documentTools: "text" })
    expect(text).not.toBe(original)
    expect(attachmentRouteFingerprint({ ...config, documentTools: "image" })).not.toBe(text)
  })
})
