import { expect, it, vi } from "vitest"
import { resolveCanvasDefaultModel } from "./model-config"

const { fallback } = vi.hoisted(() => ({ fallback: vi.fn() }))
vi.mock("../../models/registry", () => ({
  getAvailableModelConfigOrDefault: fallback,
  getModelConfigByRef: (ref: string) =>
    ref === "builtin:last"
      ? { id: "last", source: "builtin", apiKey: "configured" }
      : { id: "stale", source: "custom" },
  toModelRef: ({ id, source }: { id: string; source: string }) => source + ":" + id
}))

it("prefers an available recent design model, then the registry's available default", () => {
  fallback.mockReturnValue({ id: "default", source: "custom", apiKey: "configured" })
  expect(resolveCanvasDefaultModel("builtin:last")).toBe("builtin:last")
  expect(fallback).not.toHaveBeenCalled()
  expect(resolveCanvasDefaultModel("stale")).toBe("custom:default")
  fallback.mockReturnValue(null)
  expect(resolveCanvasDefaultModel()).toBeNull()
})
