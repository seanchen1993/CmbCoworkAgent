import { describe, expect, it } from "vitest"
import { getDesignSlashMode } from "./design-slash-picker"

describe("Design slash picker mode", () => {
  it.each([
    ["/", false, "html", "html"],
    ["/brief", false, undefined, "html"],
    ["/", true, "html", "vector"],
    ["/brief", false, "vector", "vector"],
    ["brief", false, "html", "none"],
    ["/ brief", false, "html", "none"]
  ] as const)("classifies %j", (input, canvas, outputMode, expected) => {
    expect(getDesignSlashMode(input, canvas, outputMode)).toBe(expected)
  })
})
