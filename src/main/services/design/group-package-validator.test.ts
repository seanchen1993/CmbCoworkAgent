import { describe, expect, it } from "vitest"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateNoExternalResources, validateRelativeLinks } from "./group-package-validator"

const route = (routePath: string) => ({ groupId: "g", routePath, sessionId: routePath, pageRole: "screen" as const, sourceEntryPath: routePath, revision: 0, createdAt: 0, updatedAt: 0 })

describe("group package validator", () => {
  it("rejects broken local links and external dependencies", () => {
    const root = mkdtempSync(join(tmpdir(), "group-validator-"))
    try {
      writeFileSync(join(root, "a.html"), '<a href="missing.html">x</a><script src="https://cdn.invalid/x.js"></script>')
      expect(validateRelativeLinks(root, [route("a.html")]).valid).toBe(false)
      expect(validateNoExternalResources(root, [route("a.html")]).valid).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

