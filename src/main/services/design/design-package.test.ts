import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import AdmZip from "adm-zip"
import { afterEach, describe, expect, it } from "vitest"
import { DesignPackageService, resolveDesignArtifactLayout } from "./design-package"
import { writeZipFromDirectoryStreaming } from "./streaming-zip"

const tempDirs: string[] = []
function makeTempDir(prefix = "cmb-design-pkg-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("DesignPackageService & lifecycle", () => {
  it("copies a staged page only for its owner and workspace, and preserves the stage for retry", async () => {
    const workspace = makeTempDir()
    const elsewhere = makeTempDir()
    const scratch = makeTempDir()
    const input = path.join(workspace, "test.htm")
    fs.writeFileSync(input, '<link rel="stylesheet" href="./style.css"><h1>Selected page</h1>')
    fs.writeFileSync(path.join(workspace, "style.css"), "h1 { color: red }")
    const packages = new DesignPackageService()
    const { stageId } = await packages.stageImport(1, input, workspace)
    const signal = new AbortController().signal
    const copy = (owner: number, root: string, entryPath = "test.htm") =>
      packages.copyStagedEntry(owner, stageId, entryPath, root, scratch, signal)
    await expect(copy(2, workspace)).rejects.toThrow("已过期")
    await expect(copy(1, elsewhere)).rejects.toThrow("工作目录")
    await expect(copy(1, workspace, "../test.htm")).rejects.toThrow("入口")
    const copying = copy(1, workspace)
    await expect(
      packages.commitStage(1, {
        stageId,
        entryPath: "test.htm",
        sessionId: "ds_target",
        workspacePath: workspace
      })
    ).rejects.toThrow("正在读取")
    expect((await copying).files).toEqual(expect.arrayContaining(["test.htm", "style.css"]))
    expect(fs.readFileSync(path.join(scratch, "style.css"), "utf8")).toBe("h1 { color: red }")
    await expect(
      packages.commitStage(1, {
        stageId,
        entryPath: "test.htm",
        sessionId: "ds_target",
        workspacePath: workspace
      })
    ).resolves.toMatchObject({ html: expect.stringContaining("Selected page") })
  })

  it("installs each batch page as an independent package copy", async () => {
    const root = makeTempDir()
    const source = path.join(root, "site.zip")
    const zip = new AdmZip()
    zip.addFile("one.html", Buffer.from('<link rel="stylesheet" href="style.css"><h1>One</h1>'))
    zip.addFile("two.html", Buffer.from('<link rel="stylesheet" href="style.css"><h1>Two</h1>'))
    zip.addFile("style.css", Buffer.from("h1{color:red}"))
    zip.writeZip(source)
    const packages = new DesignPackageService()
    const staged = await packages.stageImport(7, source, root)
    const first = await packages.withBatchStage(7, staged.stageId, async (stage) =>
      packages.installStagedEntry(stage, {
        entryPath: "one.html",
        sessionId: "ds_one",
        workspacePath: root
      })
    )
    const second = await packages.withBatchStage(7, staged.stageId, async (stage) =>
      packages.installStagedEntry(stage, {
        entryPath: "two.html",
        sessionId: "ds_two",
        workspacePath: root
      })
    )
    const firstCss = path.join(first.packageRoot, "style.css")
    const secondCss = path.join(second.packageRoot, "style.css")
    expect(fs.readFileSync(firstCss, "utf8")).toBe(fs.readFileSync(secondCss, "utf8"))
    expect(fs.realpathSync(firstCss)).not.toBe(fs.realpathSync(secondCss))
    expect(fs.lstatSync(firstCss).nlink).toBe(1)
    expect(fs.lstatSync(secondCss).nlink).toBe(1)
    await first.rollback()
    expect(fs.existsSync(secondCss)).toBe(true)
  })

  it("allows only the active batch lease to copy a staged Canvas page", async () => {
    const root = makeTempDir()
    const source = path.join(root, "site.zip")
    const zip = new AdmZip()
    zip.addFile("one.html", Buffer.from("<h1>One</h1>"))
    zip.addFile("two.html", Buffer.from("<h1>Two</h1>"))
    zip.addFile("style.css", Buffer.from("h1{color:red}"))
    zip.writeZip(source)
    const scratch = makeTempDir()
    const packages = new DesignPackageService()
    const staged = await packages.stageImport(8, source, root)
    await packages.withBatchStage(8, staged.stageId, async (stage) => {
      stage.claim()
      const copied = await packages.copyStagedEntry(
        8,
        staged.stageId,
        "one.html",
        root,
        scratch,
        stage.signal,
        stage.signal
      )
      expect(copied.files).toEqual(expect.arrayContaining(["one.html", "style.css"]))
    })
    await expect(
      packages.copyStagedEntry(
        8,
        staged.stageId,
        "one.html",
        root,
        makeTempDir(),
        new AbortController().signal
      )
    ).rejects.toThrow("已用于批量导入")
    await packages.cancelStage(8, staged.stageId)
  })

  it("stages single HTML with transitive local deps and reports missing/out-of-scope assets", async () => {
    const root = makeTempDir()
    const siteDir = path.join(root, "site")
    const workspace = path.join(root, "ws")
    fs.mkdirSync(path.join(siteDir, "css"), { recursive: true })
    fs.mkdirSync(path.join(siteDir, "images"), { recursive: true })
    fs.mkdirSync(path.join(siteDir, "fonts"), { recursive: true })
    fs.mkdirSync(path.join(siteDir, "js"), { recursive: true })
    fs.mkdirSync(workspace, { recursive: true })

    fs.writeFileSync(
      path.join(siteDir, "css/main.css"),
      `@import "./tokens.css"; .hero { background: url('../images/hero.webp'); } @font-face { src: url('../fonts/main.woff2'); }`,
      "utf8"
    )
    fs.writeFileSync(path.join(siteDir, "css/tokens.css"), ":root { --c: #111; }", "utf8")
    fs.writeFileSync(path.join(siteDir, "images/hero.webp"), Buffer.from("webp-1"))
    fs.writeFileSync(path.join(siteDir, "images/hero-2x.webp"), Buffer.from("webp-2"))
    fs.writeFileSync(path.join(siteDir, "fonts/main.woff2"), Buffer.from("woff2"))
    fs.writeFileSync(path.join(siteDir, "js/app.js"), "console.log('ok')", "utf8")

    const htmlPath = path.join(siteDir, "index.html")
    fs.writeFileSync(
      htmlPath,
      `<!DOCTYPE html>
      <html>
        <head><link rel="stylesheet" href="./css/main.css"></head>
        <body>
          <img src="./images/hero.webp" srcset="./images/hero.webp 1x, ./images/hero-2x.webp 2x">
          <img src="./images/missing.png">
          <img src="../outside.png">
          <link rel="stylesheet" href="/root-style.css">
          <script type="module" src="./js/app.js"></script>
        </body>
      </html>`,
      "utf8"
    )

    const svc = new DesignPackageService()
    const staged = await svc.stageImport(1, htmlPath, workspace)
    expect(staged.sourceKind).toBe("html")
    expect(staged.defaultEntryPath).toBe("index.html")
    expect(staged.missingAssets).toContain("images/missing.png")
    expect(staged.outOfScopeAssets).toEqual(
      expect.arrayContaining(["../outside.png", "/root-style.css"])
    )

    const committed = await svc.commitStage(1, {
      stageId: staged.stageId!,
      entryPath: "index.html",
      sessionId: "ds_single",
      workspacePath: workspace
    })
    expect(fs.existsSync(path.join(committed.packageRoot, "images/hero.webp"))).toBe(true)
    expect(fs.existsSync(path.join(committed.packageRoot, "images/hero-2x.webp"))).toBe(true)
    expect(fs.existsSync(path.join(committed.packageRoot, "fonts/main.woff2"))).toBe(true)
    expect(fs.existsSync(path.join(committed.packageRoot, "css/tokens.css"))).toBe(true)
    expect(fs.existsSync(path.join(committed.packageRoot, "js/app.js"))).toBe(true)
    expect(committed.html).toContain("./images/hero.webp")
    expect(committed.html).not.toContain("data:image/")
  })

  it("imports multi-entry ZIP with nested entry, >=8MB asset, keeps HTML size unchanged, and GCs replaced packages after release", async () => {
    const root = makeTempDir()
    const buildDir = path.join(root, "raw-site")
    const workspace = path.join(root, "workspace")
    const workspaceNext = path.join(root, "workspace-next")
    fs.mkdirSync(path.join(buildDir, "pages"), { recursive: true })
    fs.mkdirSync(path.join(buildDir, "images"), { recursive: true })
    fs.mkdirSync(path.join(buildDir, "fonts"), { recursive: true })
    fs.mkdirSync(path.join(buildDir, "data"), { recursive: true })
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(workspaceNext, { recursive: true })

    const entryHtml = `<!DOCTYPE html>
    <html>
      <head>
        <style>
          @font-face { font-family: 'MainFont'; src: url('../fonts/main.woff2'); }
          .bg { background-image: url('../images/海报.png'); }
        </style>
      </head>
      <body>
        <img src="../images/hero.webp" srcset="../images/hero.webp 1x">
        <svg><use href="../images/icons.svg#logo"></use></svg>
        <script type="module">fetch('../data/config.json');</script>
      </body>
    </html>`

    fs.writeFileSync(path.join(buildDir, "pages/home.html"), entryHtml, "utf8")
    fs.writeFileSync(path.join(buildDir, "other.html"), "<html><body>other</body></html>", "utf8")
    fs.writeFileSync(path.join(buildDir, "fonts/main.woff2"), Buffer.from("woff2-bytes"))
    fs.writeFileSync(path.join(buildDir, "images/海报.png"), Buffer.from("cn-png"))
    fs.writeFileSync(path.join(buildDir, "images/icons.svg"), "<svg id='logo'></svg>", "utf8")
    fs.writeFileSync(path.join(buildDir, "data/config.json"), '{"ok":true}', "utf8")
    fs.writeFileSync(path.join(buildDir, "images/hero.webp"), Buffer.alloc(1024 * 1024, 1))

    const zip1 = path.join(root, "site-1mb.zip")
    await writeZipFromDirectoryStreaming(buildDir, zip1)

    fs.writeFileSync(path.join(buildDir, "images/hero.webp"), Buffer.alloc(8 * 1024 * 1024, 2))
    const zip8 = path.join(root, "site-8mb.zip")
    await writeZipFromDirectoryStreaming(buildDir, zip8)

    let inUseRoot: string | null = null
    let exportLockedRoot: string | null = null
    const svc = new DesignPackageService({
      isPackageInUse: (dir) =>
        (inUseRoot !== null && path.resolve(dir).startsWith(inUseRoot)) ||
        (exportLockedRoot !== null && path.resolve(dir).startsWith(exportLockedRoot)),
      isExportInUse: (dir) =>
        exportLockedRoot !== null && path.resolve(dir).startsWith(path.resolve(exportLockedRoot))
    })

    const stage1 = await svc.stageImport(1, zip1, workspace)
    expect(stage1.pages).toEqual(expect.arrayContaining(["pages/home.html", "other.html"]))
    const commit1 = await svc.commitStage(1, {
      stageId: stage1.stageId,
      entryPath: "pages/home.html",
      sessionId: "ds_pkg1",
      workspacePath: workspace
    })

    // Remove original archive and verify package survives on disk.
    fs.rmSync(zip1, { force: true })
    expect(fs.existsSync(commit1.entryFilePath)).toBe(true)
    const metaFile = path.join(
      path.dirname(path.dirname(path.dirname(commit1.packageRoot))),
      "artifact.json"
    )
    fs.writeFileSync(
      metaFile,
      JSON.stringify(
        { artifactPackage: commit1.packageRef, htmlPath: commit1.entryFilePath },
        null,
        2
      )
    )

    const resolvedLayout = resolveDesignArtifactLayout({
      sessionId: "ds_pkg1",
      workspacePath: workspace,
      fallbackRootDir: workspace
    })
    expect(resolvedLayout.isPackage).toBe(true)
    expect(resolvedLayout.entryRelativePath).toBe("pages/home.html")

    // Hold lock on v1, replace with 8MB package, verify v1 stays until released, and HTML length is unchanged.
    inUseRoot = path.resolve(commit1.packageRoot)
    const stage8 = await svc.stageImport(1, zip8, workspace)
    const commit8 = await svc.commitStage(1, {
      stageId: stage8.stageId,
      entryPath: "pages/home.html",
      sessionId: "ds_pkg1",
      workspacePath: workspace
    })
    expect(Buffer.byteLength(commit8.html, "utf8")).toBe(Buffer.byteLength(commit1.html, "utf8"))
    expect(fs.statSync(path.join(commit8.packageRoot, "images/hero.webp")).size).toBe(
      8 * 1024 * 1024
    )

    svc.retirePackageRoot(commit1.packageRoot)
    expect(fs.existsSync(commit1.packageRoot)).toBe(true)
    inUseRoot = null
    await svc.tryCleanupRetired(commit1.packageRoot)
    expect(fs.existsSync(path.dirname(commit1.packageRoot))).toBe(false)

    // Corrupt zip import must leave commit8 intact.
    const corruptZip = path.join(root, "corrupt.zip")
    fs.writeFileSync(corruptZip, "NOT_A_ZIP")
    await expect(svc.stageImport(1, corruptZip, workspace)).rejects.toThrow()
    expect(fs.existsSync(commit8.entryFilePath)).toBe(true)

    // Write v2 metadata & test workspace migration.
    fs.writeFileSync(
      metaFile,
      JSON.stringify(
        { artifactPackage: commit8.packageRef, htmlPath: commit8.entryFilePath },
        null,
        2
      )
    )
    exportLockedRoot = path.dirname(path.dirname(path.dirname(commit8.packageRoot)))
    await expect(
      svc.migrateSessionArtifacts({
        sessionId: "ds_pkg1",
        oldWorkspacePath: workspace,
        newWorkspacePath: workspaceNext,
        artifactPackage: commit8.packageRef,
        artifactPath: commit8.entryFilePath
      })
    ).rejects.toThrow(/正在导出/)

    exportLockedRoot = null
    inUseRoot = path.resolve(commit8.packageRoot) // active preview should NOT block workspace switch
    const migrated = await svc.migrateSessionArtifacts({
      sessionId: "ds_pkg1",
      oldWorkspacePath: workspace,
      newWorkspacePath: workspaceNext,
      artifactPackage: commit8.packageRef,
      artifactPath: commit8.entryFilePath
    })
    expect(() => svc.assertSessionAvailable("ds_pkg1")).toThrow(/迁移/)
    expect(() => svc.lockSession("ds_pkg1", "import")).toThrow(/迁移/)
    await migrated.commitCleanup()
    expect(() => svc.assertSessionAvailable("ds_pkg1")).not.toThrow()
    expect(migrated.newArtifactPath).toBeTruthy()
    expect(fs.existsSync(migrated.newArtifactPath!)).toBe(true)
    const migratedMeta = JSON.parse(
      fs.readFileSync(
        path.join(workspaceNext, ".cmb-design/ds_pkg1_design-main/artifact.json"),
        "utf8"
      )
    )
    expect(migratedMeta.htmlPath).toBe(migrated.newArtifactPath)
  })

  it("moves only one design between a workspace and its nested requirement archive", async () => {
    const parent = fs.realpathSync(makeTempDir())
    const child = path.join(parent, "requirements", "req-child")
    const html = path.join(".cmb-design", "ds_move_design-main", "index.html")
    const context = path.join(".cmb-design", "ds_move", "context", "input.md")
    const sibling = path.join(".cmb-design", "ds_other_design-main", "index.html")
    const write = (root: string, name: string, content: string) => {
      const file = path.join(root, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    }
    write(parent, html, "page")
    write(parent, context, "input")
    write(parent, sibling, "parent design")
    write(child, sibling, "child design")
    write(child, "prd/overview.md", "# PRD")
    const service = new DesignPackageService()
    for (const [from, to] of [
      [parent, child],
      [child, parent]
    ]) {
      const move = await service.migrateSessionArtifacts({
        sessionId: "ds_move",
        oldWorkspacePath: from,
        newWorkspacePath: to,
        artifactPath: path.join(from, html),
        requireVacantDestination: true
      })
      await move.commitCleanup()
      expect(move.newArtifactPath).toBe(path.join(to, html))
      expect(fs.readFileSync(path.join(to, html), "utf8")).toBe("page")
      expect(fs.readFileSync(path.join(to, context), "utf8")).toBe("input")
      expect(fs.existsSync(path.join(from, html))).toBe(false)
      expect(fs.existsSync(path.join(from, context))).toBe(false)
      expect(fs.readFileSync(path.join(parent, sibling), "utf8")).toBe("parent design")
      expect(fs.readFileSync(path.join(child, sibling), "utf8")).toBe("child design")
      expect(fs.readFileSync(path.join(child, "prd/overview.md"), "utf8")).toBe("# PRD")
    }
  })

  it.each([false, true])(
    "rebases mixed workspace aliases without removing files (package: %s)",
    async (packaged) => {
      const workspace = makeTempDir()
      const alias = path.join(makeTempDir(), "workspace-alias")
      fs.symlinkSync(workspace, alias, "junction")
      const oldAlias = path.join(makeTempDir(), "old-alias")
      fs.symlinkSync(workspace, oldAlias, "junction")
      const artifactPackage = packaged
        ? {
            version: "pkg_alias",
            entryPath: "pages/index.html",
            sourceKind: "zip" as const,
            assetCount: 0
          }
        : null
      const relative = path.join(
        ".cmb-design",
        "ds_alias_design-main",
        artifactPackage
          ? path.join("packages", artifactPackage.version, "files", artifactPackage.entryPath)
          : "index.html"
      )
      const source = path.join(workspace, relative)
      fs.mkdirSync(path.dirname(source), { recursive: true })
      fs.writeFileSync(source, "<h1>Alias</h1>")
      const service = new DesignPackageService()
      const migration = await service.migrateSessionArtifacts({
        sessionId: "ds_alias",
        oldWorkspacePath: oldAlias,
        newWorkspacePath: alias,
        artifactPath: source,
        artifactPackage
      })
      expect(migration.newArtifactPath).toBe(path.join(alias, relative))
      await migration.commitCleanup()
      expect(fs.readFileSync(source, "utf8")).toBe("<h1>Alias</h1>")
    }
  )

  it("resolves a historical Pixso screenshot package from its saved metadata", () => {
    const workspace = makeTempDir()
    const artifact = path.join(workspace, ".cmb-design", "ds_pixso_design-main")
    const packageRoot = path.join(artifact, "packages", "pkg_pixso", "files")
    fs.mkdirSync(path.join(packageRoot, "screens"), { recursive: true })
    const html = '<img src="./screens/screen-001.png" alt="历史截图">'
    fs.writeFileSync(path.join(packageRoot, "index.html"), html)
    fs.writeFileSync(path.join(packageRoot, "screens", "screen-001.png"), "saved image")
    const artifactPackage = {
      version: "pkg_pixso",
      entryPath: "index.html",
      assetCount: 1,
      sourceKind: "prototype_zip"
    }
    fs.writeFileSync(path.join(artifact, "artifact.json"), JSON.stringify({ artifactPackage }))
    const resolved = resolveDesignArtifactLayout({
      sessionId: "ds_pixso",
      workspacePath: workspace,
      fallbackRootDir: workspace
    })
    expect(resolved.packageRef).toEqual(artifactPackage)
    expect(fs.readFileSync(resolved.entryFilePath, "utf8")).toBe(html)
    expect(fs.readFileSync(path.join(resolved.packageRoot, "screens/screen-001.png"), "utf8")).toBe(
      "saved image"
    )
  })
})

it("archives only the flat entry dependency closure for both ZIP writers", async () => {
  const { collectDesignEntryDependencies } = await import("./package-dependencies")
  const { createDesignArtifactZip, writeDesignArtifactZipToFile } =
    await import("./artifact-package")
  const root = makeTempDir()
  const entry = path.join(root, "index.html")
  for (const name of [
    ".host/page-assets/flat.json",
    "versions/copy.html",
    "drafts/draft.html",
    "artifact.json",
    "assets/user/unbound.png",
    "assets/user/bound.png",
    "css/site.css",
    "index.html"
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(
      path.join(root, name),
      name === "css/site.css" ? "body{background:url(../assets/user/bound.png)}" : name
    )
  }
  const html =
    '<link rel="stylesheet" href="css/site.css"><script src=".host/page-assets/flat.json"></script><img src="./versions/copy.html"><img src="./drafts/draft.html"><img src="./artifact.json">'
  const allowed = collectDesignEntryDependencies(root, "index.html", html)
  const expected = ["assets/user/bound.png", "css/site.css", "index.html"]
  expect([...allowed].sort()).toEqual(expected)
  const output = path.join(makeTempDir(), "design.zip")
  await writeDesignArtifactZipToFile(root, entry, output, html, allowed)
  for (const zip of [
    new AdmZip(createDesignArtifactZip(root, entry, html, allowed)),
    new AdmZip(output)
  ]) {
    expect(
      zip
        .getEntries()
        .filter((item) => !item.isDirectory)
        .map((item) => item.entryName)
        .sort()
    ).toEqual(expected)
    expect(zip.readAsText("index.html")).toBe(html)
  }
})
