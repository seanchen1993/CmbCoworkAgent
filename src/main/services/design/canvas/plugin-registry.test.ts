import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CanvasPluginPackageStore } from "./plugin-package-store"
import { CanvasPluginRegistry } from "./plugin-registry"
import AdmZip from "adm-zip"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function packageBuffer(): Buffer {
  const zip = new AdmZip()
  zip.addFile("manifest.json", Buffer.from(JSON.stringify({ id: "com.example.registry", name: "Registry", version: "1.0.0", api: "1.0.0", main: "main.js", ui: "ui.html", editorType: ["figma"], permissions: ["storage", "network"], networkAccess: { mode: "allowlist", domains: ["example.com"] } })))
  zip.addFile("main.js", Buffer.from("module.exports = {}")); zip.addFile("ui.html", Buffer.from("<html></html>"))
  return zip.toBuffer()
}

describe("CanvasPluginRegistry", () => {
  it("persists state, permission changes, and retained storage", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-registry-")); roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const registry = new CanvasPluginRegistry(root, store)
    const plugin = registry.installZip(packageBuffer())
    registry.setStorage(plugin.id, "k", "v")
    registry.revokePermission(plugin.id, "network")
    expect(registry.get(plugin.id)?.grantedPermissions).not.toContain("network")
    registry.uninstall(plugin.id)
    expect(registry.getStorage(plugin.id, "k")).toBe("v")
  })
})

