import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CanvasPluginPackageStore } from "./plugin-package-store"
import {
  deriveCanvasPluginPermissions,
  normalizeCanvasPluginDomains
} from "../../../../shared/design-canvas-plugin"
import { CanvasPluginRegistry } from "./plugin-registry"
import AdmZip from "adm-zip"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function packageBuffer(): Buffer {
  const zip = new AdmZip()
  zip.addFile(
    "manifest.json",
    Buffer.from(
      JSON.stringify({
        id: "com.example.registry",
        name: "Registry",
        version: "1.0.0",
        api: "1.0.0",
        main: "main.js",
        ui: "ui.html",
        editorType: ["figma"],
        permissions: ["storage", "network"],
        networkAccess: { mode: "allowlist", domains: ["example.com"] }
      })
    )
  )
  zip.addFile("main.js", Buffer.from("module.exports = {}"))
  zip.addFile("ui.html", Buffer.from("<html></html>"))
  return zip.toBuffer()
}

describe("CanvasPluginRegistry", () => {
  it("installs the Pixso pixso-to-html manifest with derived permissions", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-registry-pixso-"))
    roots.push(root)
    const zip = new AdmZip()
    zip.addFile("manifest.json", Buffer.from(JSON.stringify({
      id: "pixso-plugin-id",
      name: "pixso-to-html",
      editorType: ["pixso", "dev", "historyDev", "singleFrame"],
      main: "dist/main.js",
      ui: "dist/ui.html"
    })))
    zip.addFile("dist/main.js", Buffer.from("module.exports = {}"))
    zip.addFile("dist/ui.html", Buffer.from("<html></html>"))
    const registry = new CanvasPluginRegistry(root, new CanvasPluginPackageStore(root))
    const plugin = registry.installZip(zip.toBuffer())
    expect(plugin.manifest.api).toBe("1.0.0")
    expect(deriveCanvasPluginPermissions(plugin.manifest)).toEqual(expect.arrayContaining(["document:read", "document:write", "export", "ui"]))
  })

  it("derives standard canvas permissions for omitted Pixso permissions while preserving granular declarations", () => {
    expect(
      deriveCanvasPluginPermissions({
        permissions: [],
        ui: "dist/ui.html",
        networkAccess: { mode: "allowlist", domains: ["api.example.com"] }
      })
    ).toEqual(
      expect.arrayContaining([
        "document:read",
        "document:write",
        "selection:read",
        "selection:write",
        "viewport:read",
        "viewport:write",
        "storage",
        "export",
        "images",
        "fonts",
        "ui",
        "network"
      ])
    )
    expect(
      deriveCanvasPluginPermissions({
        permissions: ["storage", "network"],
        networkAccess: { mode: "none", domains: [] }
      })
    ).toEqual(["storage", "network"])
    expect(
      normalizeCanvasPluginDomains([
        "https://api.example.com/v1",
        "API.EXAMPLE.COM.",
        "*.example.com"
      ])
    ).toEqual(["api.example.com", "*.example.com"])
  })
  it("persists state, permission changes, and retained storage", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-registry-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const registry = new CanvasPluginRegistry(root, store)
    const plugin = registry.installZip(packageBuffer(), { grantedPermissions: ["storage", "network"] })
    registry.setStorage(plugin.id, "k", "v")
    registry.revokePermission(plugin.id, "network")
    expect(registry.get(plugin.id)?.grantedPermissions).not.toContain("network")
    registry.uninstall(plugin.id)
    expect(registry.getStorage(plugin.id, "k")).toBe("v")
  })

  it("routes mixed-case IDs through the case-insensitive key without changing the manifest ID", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-registry-case-"))
    roots.push(root)
    const zip = new AdmZip()
    zip.addFile("manifest.json", Buffer.from(JSON.stringify({
      id: "Com.Example.Mixed",
      name: "Mixed",
      version: "1.0.0",
      api: "1.0.0",
      main: "main.js",
      editorType: ["figma"],
      permissions: ["storage"]
    })))
    zip.addFile("main.js", Buffer.from("module.exports = {}"))
    const registry = new CanvasPluginRegistry(root, new CanvasPluginPackageStore(root))
    const plugin = registry.installZip(zip.toBuffer(), { grantedPermissions: ["storage"] })
    expect(plugin.id).toBe("Com.Example.Mixed")
    expect(registry.get("com.example.mixed")?.id).toBe("Com.Example.Mixed")
    registry.setStorage("COM.EXAMPLE.MIXED", "value", { nested: true })
    expect(registry.getStorage("com.example.mixed", "value")).toEqual({ nested: true })
  })

  it("rejects partial network wildcards", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-registry-wildcard-"))
    roots.push(root)
    const registry = new CanvasPluginRegistry(root, new CanvasPluginPackageStore(root))
    const plugin = registry.installZip(packageBuffer(), { grantedPermissions: ["network"] })
    expect(() => registry.setNetworkDomains(plugin.id, ["*.example.com"])).toThrow("NETWORK_BLOCKED")
  })
})
