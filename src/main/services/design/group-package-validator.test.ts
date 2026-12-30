import { describe, expect, it } from "vitest"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateNoExternalResources, validateRelativeLinks, validateScreenPurity } from "./group-package-validator"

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

  it("keeps guide role separate without scanning ordinary product copy", () => {
    const root = mkdtempSync(join(tmpdir(), "group-validator-role-"))
    try {
      writeFileSync(join(root, "screen.html"), '<h1>帮助中心</h1><p>操作说明文字也可以是产品内容</p>')
      writeFileSync(join(root, "guide.html"), '<main data-design-page-role="guide">点击保存</main>')
      expect(validateScreenPurity(root, [route("screen.html")]).valid).toBe(true)
      expect(validateScreenPurity(root, [{ ...route("guide.html"), pageRole: "guide" }]).valid).toBe(true)
      writeFileSync(join(root, "leak.html"), '<section data-design-operation-guide="true">点击保存</section>')
      expect(validateScreenPurity(root, [route("leak.html")]).valid).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

