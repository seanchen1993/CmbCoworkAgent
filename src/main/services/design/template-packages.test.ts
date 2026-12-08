import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import AdmZip from "adm-zip"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DesignTemplatePackages,
  buildTemplatePackageContext,
  templateRelativePath
} from "./template-packages"
import {
  listBuiltinTemplateBundle,
  prepareBuiltinTemplatePreview,
  registerBuiltinTemplateBundle
} from "./builtin-template-bundles"
import { DesignMarketLocalStore, makeMarketTemplateLocalId } from "./market-local-store"
import { DesignTemplatePreview } from "./template-preview"
import { createDesignArtifactZip } from "./artifact-package"

const temporary: string[] = []
const previews: DesignTemplatePreview[] = []
afterEach(() => {
  previews.splice(0).forEach((preview) => preview.close())
  temporary.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})
function fixture(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-template-test-"))
  temporary.push(dir)
  const zip = new AdmZip()
  for (const [file, content] of Object.entries(files)) zip.addFile(file, Buffer.from(content))
  const archive = path.join(dir, "template.zip")
  zip.writeZip(archive)
  return { dir, archive, packages: new DesignTemplatePackages(path.join(dir, "library")) }
}

describe("template packages", () => {
  it("persists association across reopening and changes only metadata when reassigned", () => {
    const { archive, packages } = fixture({ "index.html": "<p>Original bytes</p>" })
    const imported = packages.importSource(archive, "builtin:system-a")
    expect(new DesignTemplatePackages(packages.storageDir).list()[0].designSystemKey).toBe("builtin:system-a")
    const before = fs.readFileSync(path.join(imported.rootDir, "index.html"))
    packages.updateAssociation(imported, "builtin:system-b")
    expect(packages.read(imported).designSystemKey).toBe("builtin:system-b")
    expect(fs.readFileSync(path.join(imported.rootDir, "index.html"))).toEqual(before)
    expect(packages.updateAssociation(imported, null).designSystemKey).toBeNull()
    expect(fs.readdirSync(path.dirname(imported.rootDir))).toEqual(expect.arrayContaining(["files", "manifest.json"]))
  })

  it("treats legacy manifests as public but rejects malformed associations without changing the package", () => {
    const { archive, packages } = fixture({ "index.html": "<p>Legacy</p>" })
    const template = packages.importSource(archive)
    const manifestPath = path.join(path.dirname(template.rootDir), "manifest.json")
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    delete manifest.designSystemKey
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    expect(packages.read(template).designSystemKey).toBeNull()
    expect(() => packages.updateAssociation(template, "../system-a")).toThrow("无效")
    expect(packages.read(template).designSystemKey).toBeNull()
    expect(() => packages.importSource(archive, "")).toThrow("无效")
    expect(packages.list()).toHaveLength(1)
  })

  it("recognizes a non-index React entry, persists it, and materializes independent session resources", () => {
    const { dir, archive, packages } = fixture({
      "list.html":
        '<div id="root"></div><script src="./cdn/react.production.min.js"></script><script src="./cdn/antd5.min.js"></script><script type="text/babel">const view = <p>用户</p></script>',
      "cdn/react.production.min.js": "window.React={}",
      "cdn/antd5.min.js": "window.antd={}",
      "detail.html": "<p>详情</p>"
    })
    const imported = packages.importSource(archive)
    expect(imported.entryPath).toBe("detail.html") // deterministic choice for multiple nonstandard pages
    const template = packages.read({ id: imported.id, entryPath: "list.html" })
    expect(template.framework).toBe("React + Ant Design")
    expect(template.warnings).toEqual([])
    expect(new DesignTemplatePackages(packages.storageDir).list()).toHaveLength(1)
    const output = path.join(dir, "artifact")
    const prepared = packages.materialize(template, output)
    const vendor = path.join(output, "template", template.id, "cdn/react.production.min.js")
    expect(fs.readFileSync(vendor, "utf8")).toBe("window.React={}")
    fs.writeFileSync(vendor, "session edit")
    packages.materialize(template, output)
    expect(fs.readFileSync(vendor, "utf8")).toBe("session edit")
    const context = buildTemplatePackageContext(prepared)
    expect(context).toContain(prepared.referencePath)
    expect(context).toContain(`${prepared.resourcePrefix}cdn/react.production.min.js`)
    expect(context).not.toContain("window.React={}")
    const iterationContext = buildTemplatePackageContext(prepared, true)
    expect(iterationContext).toContain("继续基于本次提供的当前设计源文件修改")
    expect(iterationContext).toContain(prepared.resourcePrefix)
    expect(iterationContext).not.toContain("先读取入口参考文件")
    expect(iterationContext).not.toContain(prepared.referencePath)
    fs.rmSync(archive)
    expect(packages.read(template).html).toContain("text/babel")
    expect(() => packages.read({ id: template.id, entryPath: "../outside.html" })).toThrow()
  })

  it("imports an HTML dependency graph without copying unrelated sibling files", () => {
    const { dir, packages } = fixture({})
    const source = path.join(dir, "source")
    fs.mkdirSync(path.join(source, "assets"), { recursive: true })
    fs.writeFileSync(
      path.join(source, "list.html"),
      '<link rel="stylesheet" href="assets/style.css"><script src="assets/app.js"></script><img src="missing.png">'
    )
    fs.writeFileSync(
      path.join(source, "assets/style.css"),
      '@import "other.css"; .icon{background:url(icon.svg)}'
    )
    fs.writeFileSync(path.join(source, "assets/other.css"), "body{color:red}")
    fs.writeFileSync(path.join(source, "assets/icon.svg"), "<svg/>")
    fs.writeFileSync(path.join(source, "assets/app.js"), 'fetch("data.json")')
    fs.writeFileSync(path.join(source, "data.json"), "{}")
    fs.writeFileSync(path.join(source, "private.txt"), "not a template dependency")
    const template = packages.importSource(path.join(source, "list.html"))
    expect(template.files).toEqual([
      "assets/app.js",
      "assets/icon.svg",
      "assets/other.css",
      "assets/style.css",
      "data.json",
      "list.html"
    ])
    expect(template.warnings).toContain("入口资源不存在：missing.png")
  })

  it("supports nested entries and keeps sibling resource paths within the package root", () => {
    const { dir, archive, packages } = fixture({
      "site/pages/list.html": '<script src="../vendor/app.js"></script>',
      "site/vendor/app.js": "window.ready=true"
    })
    const template = packages.importSource(archive)
    expect(template.warnings).toEqual([])
    const prepared = packages.materialize(template, path.join(dir, "artifact"))
    expect(prepared.resourcePrefix).toBe(`./template/${template.id}/site/pages/`)
    expect(
      fs.existsSync(path.resolve(path.dirname(prepared.referencePath), "../vendor/app.js"))
    ).toBe(true)
  })

  it("rejects invalid archives and cleans up incomplete imports", () => {
    for (const entry of [
      "../escape.html",
      "/absolute.html",
      "C:\\absolute.html",
      "nested/../../escape.html",
      "a\0b.html"
    ])
      expect(() => templateRelativePath(entry)).toThrow()
    const { packages, archive } = fixture({ "assets/app.js": "// assets only" })
    expect(() => packages.importSource(archive)).toThrow("未找到 HTML 入口")
    expect(packages.list()).toEqual([])
    const duplicate = fixture({ "index.html": "a", "INDEX.html": "b" })
    expect(() => duplicate.packages.importSource(duplicate.archive)).toThrow("重复路径")
    const oversized = fixture({ "index.html": "x".repeat(5 * 1024 * 1024 + 1) })
    expect(() => oversized.packages.importSource(oversized.archive)).toThrow("HTML 超过")
  })

  it("exports transitive dependencies and the current entry without temporary source snapshots", () => {
    const { dir, archive, packages } = fixture({
      "list.html": '<script src="cdn/app.js"></script>',
      "cdn/app.js": 'fetch("data/config.json")',
      "data/config.json": '{"label":"Exported"}'
    })
    const template = packages.importSource(archive)
    const output = path.join(dir, "artifact")
    packages.materialize(template, output)
    const entry = path.join(output, "index.html")
    fs.writeFileSync(entry, "old HTML")
    fs.writeFileSync(path.join(output, ".draft-a.html"), "unfinished")
    fs.writeFileSync(path.join(output, ".source-a.html"), "snapshot")
    const exported = new AdmZip(createDesignArtifactZip(output, entry, "current HTML"))
    expect(exported.readAsText("index.html")).toBe("current HTML")
    expect(exported.readAsText(`template/${template.id}/data/config.json`)).toContain("Exported")
    expect(exported.getEntries().some((item) => /\.(?:draft|source)-/.test(item.entryName))).toBe(
      false
    )
  })

  it("rejects directory symlinks and prevents session symlinks from redirecting resource writes", () => {
    const { dir, packages } = fixture({})
    const source = path.join(dir, "source")
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, "index.html"), "<p>Template</p>")
    fs.symlinkSync(path.join(dir, "template.zip"), path.join(source, "link.zip"))
    expect(() => packages.importSource(source)).toThrow("符号链接")
    fs.unlinkSync(path.join(source, "link.zip"))
    const external = path.join(dir, "external")
    fs.mkdirSync(external)
    fs.writeFileSync(path.join(external, "secret.js"), "not part of the selected template")
    fs.symlinkSync(external, path.join(source, "linked"))
    fs.writeFileSync(path.join(source, "index.html"), '<script src="linked/secret.js"></script>')
    expect(() => packages.importSource(path.join(source, "index.html"))).toThrow("目录越界")
    fs.unlinkSync(path.join(source, "linked"))
    fs.writeFileSync(path.join(source, "index.html"), "<p>Template</p>")
    const template = packages.importSource(source)
    const output = path.join(dir, "artifact")
    const outside = path.join(dir, "outside")
    fs.mkdirSync(output)
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(output, "template"))
    expect(() => packages.materialize(template, output)).toThrow("符号链接")
    expect(fs.readdirSync(outside)).toEqual([])
  })

  it("serves only registered package bytes over a token-scoped, read-only preview", async () => {
    const { archive, packages } = fixture({
      "list.html": '<script src="cdn/app.js"></script>',
      "cdn/app.js": "window.ready=true"
    })
    const template = packages.importSource(archive)
    const preview = new DesignTemplatePreview()
    previews.push(preview)
    const url = await preview.url(template)
    const page = await fetch(url)
    expect(await page.text()).toBe(template.html)
    expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts")
    const script = await fetch(new URL("cdn/app.js", url))
    expect(script.headers.get("content-type")).toContain("text/javascript")
    expect(await script.text()).toBe("window.ready=true")
    expect((await fetch(new URL("../manifest.json", url))).status).toBe(404)
    expect((await fetch(new URL("cdn/app.js", url), { method: "POST" })).status).toBe(405)
    expect((await fetch(url.replace(/\/[^/]+\/list.html$/, "/unknown/list.html"))).status).toBe(404)
  })

  it("prepares lazy builtin/market registrations once across updateAssociation, read, and materialize", () => {
    const { dir, archive } = fixture({ "index.html": "<p>Imported</p>" })
    const preImported = new DesignTemplatePackages(path.join(dir, "library")).importSource(archive)
    const builtinDir = path.join(dir, "builtin_demo")
    fs.mkdirSync(path.join(builtinDir, "docs"), { recursive: true })
    fs.writeFileSync(path.join(builtinDir, "index.html"), "<p>Builtin</p>")
    fs.writeFileSync(path.join(builtinDir, "docs/SKILL.md"), "# demo")
    fs.writeFileSync(
      path.join(builtinDir, "templates.json"),
      JSON.stringify({
        designSystemKey: "builtin:demo",
        templates: [
          { name: "Demo", description: "Builtin", entryPath: "index.html", skillPath: "docs/SKILL.md" }
        ]
      })
    )
    const marketDir = path.join(dir, "market_tpl")
    fs.mkdirSync(marketDir, { recursive: true })
    fs.writeFileSync(path.join(marketDir, "index.html"), "<p>Market</p>")

    const onBeforeLookup = vi.fn((pkgs: DesignTemplatePackages) => {
      registerBuiltinTemplateBundle(builtinDir, pkgs)
      pkgs.registerMarket("mkt_demo", marketDir, {
        id: "mkt_demo",
        name: "Market Demo",
        designSystemKey: "market:sys_1",
        entryPath: "index.html",
        pages: ["index.html"],
        files: ["index.html"],
        totalBytes: 13,
        framework: "Static HTML",
        importedAt: new Date().toISOString(),
        source: "market",
        marketTemplateId: "tpl_1",
        marketSystemId: "sys_1",
        marketVersion: "1.0.0",
        marketVersionId: "ver_1",
        marketMinSystemVersion: "1.0.0",
        marketOwnerName: "Owner"
      })
    })
    const lazyPackages = new DesignTemplatePackages(path.join(dir, "library"), onBeforeLookup)
    expect(onBeforeLookup).not.toHaveBeenCalled()

    // First lookup via updateAssociation on an imported package prepares lazy builtins/markets once.
    lazyPackages.updateAssociation(preImported, "builtin:updated")
    expect(onBeforeLookup).toHaveBeenCalledTimes(1)

    // Saved builtin and market packages work immediately via read, materialize, and updateAssociation guard.
    expect(lazyPackages.read({ id: "builtin_builtin_demo", entryPath: "index.html" }).html).toContain("Builtin")
    expect(lazyPackages.read({ id: "mkt_demo", entryPath: "index.html" }).html).toContain("Market")
    lazyPackages.materialize({ id: "builtin_builtin_demo", entryPath: "index.html" }, path.join(dir, "out1"))
    lazyPackages.materialize({ id: "mkt_demo", entryPath: "index.html" }, path.join(dir, "out2"))
    expect(() =>
      lazyPackages.updateAssociation({ id: "builtin_builtin_demo", entryPath: "index.html" }, null)
    ).toThrow("内置模板")
    expect(() => lazyPackages.updateAssociation({ id: "mkt_demo", entryPath: "index.html" }, null)).toThrow(
      "市场下载模板"
    )
    expect(onBeforeLookup).toHaveBeenCalledTimes(1)
  })

  it("isolates corrupt market and builtin template entries without blocking valid siblings", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-isolation-test-"))
    temporary.push(dir)
    const packages = new DesignTemplatePackages(path.join(dir, "packages"))

    const validBundle = path.join(dir, "valid_bundle")
    const brokenBundle = path.join(dir, "broken_bundle")
    fs.mkdirSync(path.join(validBundle, "docs"), { recursive: true })
    fs.mkdirSync(brokenBundle, { recursive: true })
    fs.writeFileSync(path.join(validBundle, "index.html"), "<p>Valid Builtin</p>")
    fs.writeFileSync(path.join(validBundle, "docs/SKILL.md"), "# valid")
    fs.writeFileSync(
      path.join(validBundle, "templates.json"),
      JSON.stringify({
        designSystemKey: null,
        templates: [{ name: "Valid", description: "ok", entryPath: "index.html", skillPath: "docs/SKILL.md" }]
      })
    )
    fs.writeFileSync(path.join(brokenBundle, "templates.json"), "{not-valid-json")

    expect(() => listBuiltinTemplateBundle(brokenBundle, packages)).toThrow()
    expect(listBuiltinTemplateBundle(validBundle, packages)).toHaveLength(1)

    const marketRoot = path.join(dir, "market-store")
    const goodLocalId = makeMarketTemplateLocalId("tpl_good", "ver_good")
    const emptyPagesLocalId = makeMarketTemplateLocalId("tpl_empty_pages", "ver_empty")
    const goodTplDir = path.join(marketRoot, "templates", goodLocalId)
    const emptyPagesTplDir = path.join(marketRoot, "templates", emptyPagesLocalId)
    const badTplDir = path.join(marketRoot, "templates", "bad_entry")
    fs.mkdirSync(goodTplDir, { recursive: true })
    fs.mkdirSync(emptyPagesTplDir, { recursive: true })
    fs.mkdirSync(badTplDir, { recursive: true })
    fs.writeFileSync(path.join(goodTplDir, "index.html"), "<p>Good Market</p>")
    fs.writeFileSync(path.join(emptyPagesTplDir, "index.html"), "<p>Empty Pages Market</p>")
    fs.writeFileSync(path.join(badTplDir, "index.html"), "<p>Bad Market</p>")
    fs.writeFileSync(
      path.join(marketRoot, "index.json"),
      JSON.stringify({
        version: 1,
        systems: {},
        templates: {
          bad: {
            localId: "invalid-market-id",
            templateId: "tpl_bad",
            systemId: "sys_1",
            versionId: "ver_bad",
            version: "1.0.0",
            minSystemVersion: "1.0.0",
            name: "Bad",
            description: "bad",
            scenario: "design",
            ownerName: "Owner",
            rootDir: badTplDir,
            defaultEntryPath: "index.html",
            pages: ["index.html"],
            files: ["index.html"],
            totalBytes: 17,
            framework: "Static HTML",
            downloadedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: 1,
            removedFromPicker: false
          },
          emptyPages: {
            localId: emptyPagesLocalId,
            templateId: "tpl_empty_pages",
            systemId: "sys_1",
            versionId: "ver_empty",
            version: "1.0.0",
            minSystemVersion: "1.0.0",
            name: "EmptyPages",
            description: "empty pages",
            scenario: "design",
            ownerName: "Owner",
            rootDir: emptyPagesTplDir,
            defaultEntryPath: "index.html",
            pages: [],
            files: ["index.html"],
            totalBytes: 24,
            framework: "Static HTML",
            downloadedAt: "2026-01-01T12:00:00.000Z",
            updatedAt: 1,
            removedFromPicker: false
          },
          good: {
            localId: goodLocalId,
            templateId: "tpl_good",
            systemId: "sys_1",
            versionId: "ver_good",
            version: "1.0.0",
            minSystemVersion: "1.0.0",
            name: "Good",
            description: "good",
            scenario: "design",
            ownerName: "Owner",
            rootDir: goodTplDir,
            defaultEntryPath: "index.html",
            pages: ["index.html"],
            files: ["index.html"],
            totalBytes: 18,
            framework: "Static HTML",
            downloadedAt: "2026-01-02T00:00:00.000Z",
            updatedAt: 2,
            removedFromPicker: false
          }
        }
      })
    )

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const preview = new DesignTemplatePreview()
    previews.push(preview)
    try {
      const store = new DesignMarketLocalStore(marketRoot)
      const list = store.listSelectableTemplateInfos(packages)
      expect(packages.read({ id: goodLocalId, entryPath: "index.html" }).html).toContain("Good Market")
      expect(list.map((item) => item.name)).toEqual(["Good"])
      const prepared = await Promise.all(
        list.map((item) => prepareBuiltinTemplatePreview(item, packages, preview))
      )
      expect(prepared).toHaveLength(1)
      expect(prepared[0].previewHtml).toContain("Good Market")
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("retries transient onBeforeLookup failures when callback returns false without blocking local reads", () => {
    const { dir, archive } = fixture({ "index.html": "<p>Imported</p>" })
    const imported = new DesignTemplatePackages(path.join(dir, "library")).importSource(archive)
    let attempts = 0
    const lazyPackages = new DesignTemplatePackages(path.join(dir, "library"), (pkgs) => {
      attempts++
      if (attempts === 1) return false
      const dirMarket = path.join(dir, "mkt_retry")
      fs.mkdirSync(dirMarket, { recursive: true })
      fs.writeFileSync(path.join(dirMarket, "index.html"), "<p>Recovered Market</p>")
      pkgs.registerMarket("mkt_retry", dirMarket, {
        id: "mkt_retry",
        name: "Recovered",
        designSystemKey: "market:sys_1",
        entryPath: "index.html",
        pages: ["index.html"],
        files: ["index.html"],
        totalBytes: 23,
        framework: "Static HTML",
        importedAt: new Date().toISOString(),
        source: "market",
        marketTemplateId: "tpl_r",
        marketSystemId: "sys_1",
        marketVersion: "1.0.0",
        marketVersionId: "ver_r",
        marketMinSystemVersion: "1.0.0",
        marketOwnerName: "Owner"
      })
      return true
    })

    // First read uses local package even though market preparation reported partial failure (false).
    expect(lazyPackages.read(imported).html).toContain("Imported")
    expect(attempts).toBe(1)

    // Subsequent lookup retries onBeforeLookup and registers market package once recovered.
    expect(lazyPackages.read({ id: "mkt_retry", entryPath: "index.html" }).html).toContain("Recovered Market")
    expect(attempts).toBe(2)

    // Now settled: further lookups do not re-run onBeforeLookup.
    expect(lazyPackages.read(imported).html).toContain("Imported")
    expect(attempts).toBe(2)

    // Even after lookupPrepared=true, a missing mkt_* entry recovers on retry if it becomes readable.
    let transientEntryAvailable = false
    let entryAttempts = 0
    const perEntryDir = path.join(dir, "mkt_transient_entry")
    fs.mkdirSync(perEntryDir, { recursive: true })
    fs.writeFileSync(path.join(perEntryDir, "index.html"), "<p>Transient Entry</p>")
    const retryPackages = new DesignTemplatePackages(path.join(dir, "library"), (pkgs, missingId) => {
      entryAttempts++
      if (!missingId || missingId === "mkt_transient_entry") {
        if (transientEntryAvailable) {
          pkgs.registerMarket("mkt_transient_entry", perEntryDir, {
            id: "mkt_transient_entry",
            name: "Transient Entry",
            designSystemKey: "market:sys_1",
            entryPath: "index.html",
            pages: ["index.html"],
            files: ["index.html"],
            totalBytes: 22,
            framework: "Static HTML",
            importedAt: new Date().toISOString(),
            source: "market",
            marketTemplateId: "tpl_t",
            marketSystemId: "sys_1",
            marketVersion: "1.0.0",
            marketVersionId: "ver_t",
            marketMinSystemVersion: "1.0.0",
            marketOwnerName: "Owner"
          })
        }
      }
      return true
    })
    expect(() => retryPackages.read({ id: "mkt_transient_entry", entryPath: "index.html" })).toThrow()
    transientEntryAvailable = true
    expect(retryPackages.read({ id: "mkt_transient_entry", entryPath: "index.html" }).html).toContain(
      "Transient Entry"
    )
    expect(entryAttempts).toBe(2)
    // Subsequent read of already-registered market entry does not re-trigger onBeforeLookup.
    expect(retryPackages.read({ id: "mkt_transient_entry", entryPath: "index.html" }).html).toContain(
      "Transient Entry"
    )
    expect(entryAttempts).toBe(2)
  })
})
