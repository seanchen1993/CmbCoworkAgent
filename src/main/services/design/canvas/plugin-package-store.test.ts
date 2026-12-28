import AdmZip from "adm-zip"
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CanvasPluginPackageStore } from "./plugin-package-store"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function zip(id = "com.example.demo", version = "1.0.0", extra?: (zip: AdmZip) => void): Buffer {
  const value = new AdmZip()
  value.addFile(
    "manifest.json",
    Buffer.from(
      JSON.stringify({
        id,
        name: "Demo",
        version,
        api: "1.0.0",
        main: "main.js",
        ui: "ui.html",
        editorType: ["figma"],
        permissions: ["document:read"]
      })
    )
  )
  value.addFile("main.js", Buffer.from("module.exports = {}"))
  value.addFile("ui.html", Buffer.from("<!doctype html>"))
  extra?.(value)
  return value.toBuffer()
}

describe("CanvasPluginPackageStore", () => {
  it("accepts a Pixso manifest with omitted version, headless UI, and object relaunch buttons", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-pixso-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const value = new AdmZip()
    value.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify({
          id: "pixso-demo-1001",
          name: "Pixso Demo",
          api: "1.0.0",
          main: "code.js",
          editorType: ["pixso"],
          permissions: ["currentpage"],
          networkAccess: { allowedDomains: ["example.com"] },
          relaunchButtons: { open: "打开" }
        })
      )
    )
    value.addFile("code.js", Buffer.from("pixso.notify('ready')"))
    const inspected = store.inspectZip(value.toBuffer())
    expect(inspected.manifest.version).toBe("0.0.0")
    expect(inspected.manifest.ui).toBeUndefined()
    expect(inspected.manifest.relaunchButtons).toEqual([{ command: "open", name: "打开" }])
    expect(inspected.manifest.networkAccess.domains).toEqual(["example.com"])
    const none = new AdmZip()
    none.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify({
          id: "pixso-none-1001",
          name: "None",
          api: "1.0.0",
          main: "code.js",
          editorType: ["pixso"],
          permissions: [],
          networkAccess: { allowedDomains: ["none"] }
        })
      )
    )
    none.addFile("code.js", Buffer.from(""))
    expect(store.inspectZip(none.toBuffer()).manifest.networkAccess).toEqual({
      mode: "none",
      domains: []
    })
  })

  it("accepts the Pixso manifest shape and ignores macOS archive metadata", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-pixso-real-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const value = new AdmZip()
    value.addFile("__MACOSX/._manifest.json", Buffer.from("metadata"))
    value.addFile(".DS_Store", Buffer.from("metadata"))
    value.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify({
          id: "pixso-plugin-id",
          name: "pixso-to-html",
          editorType: ["pixso", "dev", "historyDev", "singleFrame"],
          main: "dist/main.js",
          ui: "dist/ui.html"
        })
      )
    )
    value.addFile("dist/main.js", Buffer.from("module.exports = {}"))
    value.addFile("dist/ui.html", Buffer.from("<!doctype html>"))
    const inspected = store.inspectZip(value.toBuffer())
    expect(inspected.manifest).toMatchObject({
      id: "pixso-plugin-id",
      api: "1.0.0",
      version: "0.0.0",
      main: "dist/main.js",
      ui: "dist/ui.html",
      editorType: ["pixso", "dev", "historyDev", "singleFrame"]
    })
    expect(store.installZip(value.toBuffer()).rootDir).toContain("packages")
  })

  it("normalizes API fallbacks and rejects invalid API values", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-api-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const make = (manifest: Record<string, unknown>) => {
      const value = new AdmZip()
      value.addFile(
        "manifest.json",
        Buffer.from(
          JSON.stringify({
            id: "com.example.api",
            name: "API",
            main: "main.js",
            editorType: ["pixso"],
            ...manifest
          })
        )
      )
      value.addFile("main.js", Buffer.from(""))
      return value.toBuffer()
    }
    expect(store.inspectZip(make({ pixso: { api: "1.0" } })).manifest.api).toBe("1.0.0")
    expect(store.inspectZip(make({ api: "1" })).manifest.api).toBe("1.0.0")
    expect(store.inspectZip(make({ api: 1 })).manifest.api).toBe("1.0.0")
    expect(() => store.inspectZip(make({ api: "wat" }))).toThrow("manifest.api 必须是 semver")
    expect(() => store.inspectZip(make({ api: "" }))).toThrow("manifest.api 无效")
  })

  it("normalizes leading paths and HTTPS network domains", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-paths-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const value = new AdmZip()
    value.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify({
          id: "com.example.paths",
          name: "Paths",
          main: "./main.js",
          ui: "./ui.html",
          editorType: ["pixso"],
          networkAccess: {
            mode: "allowlist",
            allowedDomains: ["https://api.example.com/v1", "api.example.com."]
          }
        })
      )
    )
    value.addFile("main.js", Buffer.from(""))
    value.addFile("ui.html", Buffer.from("<html>"))
    expect(store.inspectZip(value.toBuffer()).manifest).toMatchObject({
      main: "main.js",
      ui: "ui.html",
      networkAccess: { mode: "allowlist", domains: ["api.example.com"] }
    })
  })

  it("preserves manifest ID casing while accepting leading ./ ZIP entries", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-case-path-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const value = new AdmZip()
    value.addFile("./manifest.json", Buffer.from(JSON.stringify({
      id: "Com.Example.Mixed",
      name: "Mixed",
      api: "1.0.0",
      main: "./main.js",
      ui: null,
      editorType: ["figma"]
    })))
    value.addFile("./main.js", Buffer.from("module.exports = {}"))
    const inspected = store.inspectZip(value.toBuffer())
    expect(inspected.manifest.id).toBe("Com.Example.Mixed")
    expect(inspected.manifest.ui).toBeUndefined()
    expect(store.installZip(value.toBuffer()).manifest.id).toBe("Com.Example.Mixed")
  })

  it("inspects and atomically installs a valid package", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-store-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const installed = store.installZip(zip())
    expect(installed.rootDir).toContain("packages")
    expect(store.inspectZip(zip()).signature).toBe("unsigned")
  })
  it("rejects traversal, reserved IDs, and downgrade", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-store-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    expect(() => store.inspectZip(zip("open-pencil"))).toThrow()
    expect(() =>
      store.inspectZip(
        zip("com.example.demo", "1.0.0", (value) =>
          value.addFile(
            "manifest.json",
            Buffer.from(
              JSON.stringify({
                id: "com.example.demo",
                name: "Demo",
                version: "1.0.0",
                api: "1.0.0",
                main: "../main.js",
                ui: "ui.html",
                editorType: ["figma"],
                permissions: []
              })
            )
          )
        )
      )
    ).toThrow()
    const first = store.installZip(zip("com.example.demo", "2.0.0"))
    expect(() =>
      store.installZip(zip("com.example.demo", "1.0.0"), {
        ...first,
        id: first.manifest.id,
        version: first.manifest.version
      } as any)
    ).toThrow("DOWNGRADE_BLOCKED")
  })
  it("links a dev directory without copying it", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-dev-"))
    roots.push(root)
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        id: "com.example.dev",
        name: "Dev",
        version: "1.0.0",
        api: "1.0.0",
        main: "main.js",
        ui: "ui.html",
        editorType: ["figma"],
        permissions: []
      })
    )
    writeFileSync(join(root, "main.js"), "module.exports = {}")
    writeFileSync(join(root, "ui.html"), "<html></html>")
    const store = new CanvasPluginPackageStore(join(root, "state"))
    expect(store.linkDev(root).rootDir).toBe(require("node:fs").realpathSync(root))
  })
  it("keeps an upgrade rollback and restores the previous version", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-rollback-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const first = store.installZip(zip("com.example.rollback", "1.0.0"))
    const second = store.installZip(zip("com.example.rollback", "2.0.0"), {
      id: first.manifest.id,
      version: first.manifest.version,
      source: "local_zip",
      rootDir: first.rootDir
    } as any)
    expect(second.previousRootDir).toBeTruthy()
    expect(existsSync(second.previousRootDir!)).toBe(true)
    const restored = store.rollback({ ...second, previousRootDir: second.previousRootDir } as any)
    const manifest = JSON.parse(readFileSync(join(restored.rootDir, "manifest.json"), "utf8")) as {
      version: string
    }
    expect(manifest.version).toBe("1.0.0")
  })
  it("checks actual inflated bytes instead of trusting ZIP headers", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-zipbomb-"))
    roots.push(root)
    const store = new CanvasPluginPackageStore(root)
    const huge = new AdmZip()
    huge.addFile("manifest.json", Buffer.alloc(128 * 1024 * 1024 + 1))
    expect(() => store.inspectZip(huge.toBuffer())).toThrow("插件解压后大小超过限制")
  })
  it("rejects a Dev Link symlink that escapes its root", () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-symlink-"))
    roots.push(root)
    const outside = mkdtempSync(join(tmpdir(), "canvas-plugin-outside-"))
    roots.push(outside)
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        id: "com.example.symlink",
        name: "Link",
        version: "1.0.0",
        api: "1.0.0",
        main: "main.js",
        ui: "ui.html",
        editorType: ["figma"],
        permissions: []
      })
    )
    symlinkSync(join(outside, "main.js"), join(root, "main.js"))
    writeFileSync(join(root, "ui.html"), "<html></html>")
    expect(() => new CanvasPluginPackageStore(join(root, "state")).linkDev(root)).toThrow()
  })
})
