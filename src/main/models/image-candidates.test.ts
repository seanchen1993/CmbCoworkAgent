import { beforeEach, expect, it, vi } from "vitest"
import { resolveAttachmentEndpoint } from "./image-candidates"

const catalog = vi.hoisted(() => vi.fn())
vi.mock("./registry", () => ({
  getModelConfigs: catalog,
  resolveModelConfigFromList: (models: { id: string }[], id: string) => models.find(model => model.id === id),
  toModelRef: (model: { id: string }) => "custom:" + model.id
}))

const text = { id: "text", apiKey: "fixture", inputModalities: ["text"], inputModalitiesDeclared: true }
const legacy = { ...text, inputModalitiesDeclared: false }
const vision = { ...text, id: "vision", inputModalities: ["text", "image"] }
beforeEach(() => catalog.mockReset())

it("distinguishes unavailability from undeclared capabilities and re-queries both", () => {
  catalog.mockImplementation(() => { throw new Error("catalog offline") })
  expect(resolveAttachmentEndpoint("text", true, true)).toEqual({ modelId: "text", capability: "catalog-unavailable" })
  expect(catalog).toHaveBeenCalledTimes(2)
  catalog.mockReset().mockReturnValue([legacy])
  expect(resolveAttachmentEndpoint("text", true, true).capability).toBe("undeclared")
  expect(catalog).toHaveBeenCalledTimes(2)
  catalog.mockReset().mockReturnValueOnce([legacy]).mockReturnValue([text])
  expect(resolveAttachmentEndpoint("text", true, true).capability).toBe("text")
})

it("honors explicit pins and only selects an available visual candidate on automatic routing", () => {
  catalog.mockReturnValue([text, vision])
  expect(resolveAttachmentEndpoint("text", true, true).modelId).toBe("custom:text")
  expect(resolveAttachmentEndpoint("text", false, true)).toEqual({ modelId: "custom:vision", capability: "vision", routeFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) })
  expect(() => resolveAttachmentEndpoint("missing", true, true)).toThrow("不可用")
})

it("keeps the available selection for plain files and never substitutes an unavailable pin", () => {
  catalog.mockReturnValue([text, vision])
  expect(resolveAttachmentEndpoint(undefined, false, false).modelId).toBe("custom:text")
  expect(resolveAttachmentEndpoint("vision", true, false).modelId).toBe("custom:vision")
  expect(resolveAttachmentEndpoint("missing", false, false).modelId).toBe("custom:text")
  expect(() => resolveAttachmentEndpoint("missing", true, false)).toThrow("不可用")
})
