import { describe, expect, it } from "vitest"
import { CanvasPluginRuntime } from "./plugin-runtime"
import { CanvasPluginRegistry } from "./plugin-registry"
import { CanvasPluginPackageStore } from "./plugin-package-store"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CanvasPluginRecord } from "../../../../shared/design-canvas-plugin"

describe("CanvasPluginRuntime", () => {
  it("enforces request limits before a worker is started", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-runtime-"))
    try {
      const registry = new CanvasPluginRegistry(root, new CanvasPluginPackageStore(root))
      const runtime = new CanvasPluginRuntime(registry)
      const plugin = { id: "com.example.runtime" } as CanvasPluginRecord
      return expect(runtime.request(plugin, "figma", "createRectangle", [])).rejects.toThrow("PLUGIN_NOT_FOUND")
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

