import { describe, expect, it } from "vitest"
import { normalizeCodegenPath, validateCodegenPaths } from "./design-codegen-paths"

describe("Design baseline output paths", () => {
  it.each([
    "C:code.ts",
    "//host/x",
    "src/a/../b",
    "src/NUL.png",
    "src/a.",
    "src/a:b",
    "src/.git/config"
  ])("rejects the nonportable path %s", (path) =>
    expect(() => normalizeCodegenPath(path)).toThrow()
  )

  it("rejects file, directory, and casing collisions", () => {
    expect(() => validateCodegenPaths(["src/a", "src/a/b"])).toThrow()
    expect(() => validateCodegenPaths(["src/a", "SRC/b"])).toThrow()
    expect(() => validateCodegenPaths(["src/a", "src/A"])).toThrow()
  })
})
