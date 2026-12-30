import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import AdmZip from "adm-zip"
import { afterEach, describe, expect, it } from "vitest"
import { GroupExportService } from "./group-export"
import { createDesignState, type DesignSessionSnapshot } from "../../../shared/managed-design-session"
import type { DesignGroupRoute } from "../../../shared/design-group-route"
import type { DesignTweaksState } from "../../../shared/design-tweaks"

const roots: string[] = []
const temp = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "design-group-export-")); roots.push(root); return root }
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function fixture(root: string): { session: DesignSessionSnapshot; route: DesignGroupRoute } {
  const sessionId = "ds_export"
  const artifact = path.join(root, ".cmb-design", `${sessionId}_design-main`, "index.html")
  fs.mkdirSync(path.dirname(artifact), { recursive: true })
  fs.writeFileSync(artifact, "<html style=\"--accent:red\"><body>stored</body></html>")
  const session: DesignSessionSnapshot = {
    id: sessionId, seq: 4,
    meta: { id: sessionId, title: "Export", kind: "import_html", groupId: "dg_export", groupPosition: 0, pinned: false, createdAt: 1, updatedAt: 1 },
    state: { ...createDesignState(), html: "<html><body>edited</body></html>", artifactPath: artifact, artifactRevision: 4 },
    workspacePath: root, activeRunId: null, lastSeenSeq: 4
  }
  const route: DesignGroupRoute = {
    groupId: "dg_export", routePath: "home/home.html", sessionId, pageRole: "screen", sourceEntryPath: "index.html", revision: 4, createdAt: 1, updatedAt: 1
  }
  return { session, route }
}

describe("GroupExportService", () => {
  it("materializes latest HTML, validates routes, writes folder and zip, and cleans staging", async () => {
    const root = temp(); const { session, route } = fixture(root); const routes = [route]
    const service = new GroupExportService({ listRoutes: () => routes, listSessions: () => [session], fallbackRoot: root })
    const folder = path.join(root, "out-folder")
    const result = await service.export({ groupId: "dg_export", format: "folder", destinationPath: folder })
    expect(result.success).toBe(true)
    expect(await fsp.readFile(path.join(folder, route.routePath), "utf8")).toContain("edited")
    const zip = path.join(root, "out.zip")
    const zipped = await service.export({ groupId: "dg_export", format: "zip", destinationPath: zip })
    expect(zipped.success).toBe(true)
    expect(new AdmZip(zip).getEntry(route.routePath)).toBeTruthy()
  })

  it("synthesizes deterministic routes for grouped sessions without route rows", async () => {
    const root = temp()
    const first = fixture(root).session
    const second = { ...first, id: "ds_export_second", meta: { ...first.meta, id: "ds_export_second" } }
    const secondArtifact = path.join(root, ".cmb-design", "ds_export_second_design-main", "index.html")
    fs.mkdirSync(path.dirname(secondArtifact), { recursive: true })
    fs.writeFileSync(secondArtifact, "<html><body>second</body></html>")
    second.state = { ...second.state, artifactPath: secondArtifact, html: "<html><body>second</body></html>" }
    const service = new GroupExportService({ listRoutes: () => [], listSessions: () => [second, first], fallbackRoot: root })
    const destination = path.join(root, "synthesized")
    const result = await service.export({ groupId: "dg_export", format: "folder", destinationPath: destination })
    expect(result.success).toBe(true)
    expect(result.manifest?.routes).toHaveLength(2)
    expect(result.manifest?.routes.map((route) => route.sessionId)).toEqual(["ds_export", "ds_export_second"])
    expect(fs.existsSync(path.join(destination, "index.html"))).toBe(true)
    expect(fs.existsSync(path.join(destination, "pages", "ds_export_second", "index.html"))).toBe(true)
  })

  it("accepts root-relative asset links during route validation", async () => {
    const root = temp()
    const { session, route } = fixture(root)
    session.state = { ...session.state, html: '<html><head><link rel="icon" href="/favicon.ico"></head><body>ok</body></html>' }
    const service = new GroupExportService({ listRoutes: () => [route], listSessions: () => [session], fallbackRoot: root })
    const result = await service.export({ groupId: "dg_export", format: "folder", destinationPath: path.join(root, "root-link") })
    expect(result.success).toBe(true)
  })

  it("preserves the guide role in folder and ZIP manifests", async () => {
    const root = temp()
    const { session } = fixture(root)
    const guideId = "ds_guide"
    const guideArtifact = path.join(root, ".cmb-design", `${guideId}_design-main`, "index.html")
    fs.mkdirSync(path.dirname(guideArtifact), { recursive: true })
    fs.writeFileSync(guideArtifact, "<html><body>guide</body></html>")
    const guide: DesignSessionSnapshot = {
      ...session,
      id: guideId,
      meta: { ...session.meta, id: guideId, title: "操作说明" },
      state: { ...createDesignState(), html: "<html><body>guide</body></html>", artifactPath: guideArtifact }
    }
    const route: DesignGroupRoute = {
      groupId: "dg_export", routePath: "guide/help.html", sessionId: guideId,
      pageRole: "guide", sourceEntryPath: "index.html", revision: 1, createdAt: 1, updatedAt: 1
    }
    const service = new GroupExportService({ listRoutes: () => [route], listSessions: () => [guide], fallbackRoot: root })
    const folder = path.join(root, "guide-folder")
    const result = await service.export({ groupId: "dg_export", format: "folder", destinationPath: folder })
    expect(result.success).toBe(true)
    expect(result.manifest?.routes[0]?.pageRole).toBe("guide")
    const zip = path.join(root, "guide.zip")
    const zipped = await service.export({ groupId: "dg_export", format: "zip", destinationPath: zip })
    expect(zipped.manifest?.routes[0]?.pageRole).toBe("guide")
  })

  it("fails clearly when a group revision changes during materialization", async () => {
    const root = temp(); const { session, route } = fixture(root); let calls = 0
    const service = new GroupExportService({
      listRoutes: () => [{ ...route, revision: 10 + ++calls }], listSessions: () => [session], fallbackRoot: root
    })
    const destination = path.join(root, "drift")
    const result = await service.export({ groupId: "dg_export", format: "folder", destinationPath: destination })
    expect(result.success).toBe(false)
    expect(result.error).toContain("发生变化")
    expect(fs.existsSync(destination)).toBe(false)
  })

  it("rejects destinations inside source .cmb-design directories", async () => {
    const root = temp(); const { session, route } = fixture(root)
    const service = new GroupExportService({ listRoutes: () => [route], listSessions: () => [session], fallbackRoot: root })
    const destination = path.join(root, ".cmb-design", "blocked.zip")
    const result = await service.export({ groupId: "dg_export", format: "zip", destinationPath: destination })
    expect(result.success).toBe(false)
    expect(result.error).toContain("设计源文件")
    expect(fs.existsSync(destination)).toBe(false)
  })

  it("exports two sibling package sessions without copying sibling HTML or conflicting shared assets", async () => {
    const root = temp()
    const packageSession = (
      id: string,
      entryPath: string,
      html: string,
      tweaks?: DesignTweaksState
    ): DesignSessionSnapshot => {
      const version = `pkg_${id}`
      const packageRoot = path.join(root, ".cmb-design", `${id}_design-main`, "packages", version, "files")
      fs.mkdirSync(path.join(packageRoot, path.dirname(entryPath)), { recursive: true })
      fs.mkdirSync(path.join(packageRoot, "pages/list"), { recursive: true })
      fs.mkdirSync(path.join(packageRoot, "pages/detail"), { recursive: true })
      fs.mkdirSync(path.join(packageRoot, "assets"), { recursive: true })
      fs.writeFileSync(path.join(packageRoot, "pages/list/list.html"), '<a href="../detail/detail.html?open=1">detail</a>')
      fs.writeFileSync(path.join(packageRoot, "pages/detail/detail.html"), "<html style=\"--accent:red\"><body>detail</body></html>")
      fs.writeFileSync(path.join(packageRoot, "assets/app.js"), "window.shared=true")
      fs.writeFileSync(path.join(packageRoot, "mermaid.min.js"), "window.mermaid=true")
      const artifactPath = path.join(packageRoot, entryPath)
      fs.writeFileSync(artifactPath, html)
      return {
        id, seq: 2,
        meta: { id, title: id, kind: "import_html", groupId: "dg_package", groupPosition: 0, pinned: false, createdAt: 1, updatedAt: 1 },
        state: {
          ...createDesignState(), html, tweaks: tweaks ?? null, artifactPath,
          artifactPackage: { version, entryPath, assetCount: 2, sourceKind: "zip" }, artifactRevision: 2
        },
        workspacePath: root, activeRunId: null, lastSeenSeq: 2
      }
    }
    const detailTweaks = {
      declaration: {
        defaults: { accent: "red" },
        schema: { accent: { type: "color", label: "Accent" } },
        bindings: { accent: [{ type: "css-var", name: "--accent" }] }
      },
      overrides: { accent: "blue" }, orphaned: {}, revision: 1, past: [], future: []
    } as unknown as DesignTweaksState
    const list = packageSession("ds_list", "pages/list/list.html", '<a href="../detail/detail.html?open=1">detail</a>')
    const detail = packageSession("ds_detail", "pages/detail/detail.html", '<html style="--accent:red"><body>detail</body></html>', detailTweaks)
    const routes: DesignGroupRoute[] = [
      { groupId: "dg_package", routePath: "pages/list/list.html", sessionId: list.id, pageRole: "screen", sourceEntryPath: "pages/list/list.html", revision: 1, createdAt: 1, updatedAt: 1 },
      { groupId: "dg_package", routePath: "pages/detail/detail.html", sessionId: detail.id, pageRole: "screen", sourceEntryPath: "pages/detail/detail.html", revision: 1, createdAt: 1, updatedAt: 1 }
    ]
    const service = new GroupExportService({ listRoutes: () => routes, listSessions: () => [list, detail], fallbackRoot: root })
    const folder = path.join(root, "package-folder")
    const folderResult = await service.export({ groupId: "dg_package", format: "folder", destinationPath: folder })
    expect(folderResult.success).toBe(true)
    expect(await fsp.readFile(path.join(folder, "pages/detail/detail.html"), "utf8")).toContain("blue")
    expect(await fsp.readFile(path.join(folder, "assets/app.js"), "utf8")).toContain("shared")
    expect(await fsp.readFile(path.join(folder, "mermaid.min.js"), "utf8")).toContain("mermaid")
    const zip = path.join(root, "package.zip")
    const zipResult = await service.export({ groupId: "dg_package", format: "zip", destinationPath: zip })
    expect(zipResult.success).toBe(true)
    const archive = new AdmZip(zip)
    expect(archive.getEntry("pages/list/list.html")).toBeTruthy()
    expect(archive.getEntry("pages/detail/detail.html")?.getData().toString()).toContain("blue")
    expect(archive.getEntry("assets/app.js")).toBeTruthy()
    expect(archive.getEntry("mermaid.min.js")).toBeTruthy()
  })

  it("materializes persisted Markdown deliverables into folder and ZIP exports", async () => {
    const root = temp(); const { session, route } = fixture(root)
    const deliverable = {
      relativePath: "docs/summary.md",
      mimeType: "text/markdown",
      contentHash: "hash-summary",
      content: "# persisted summary\n"
    }
    const service = new GroupExportService({
      listRoutes: () => [route],
      listSessions: () => [session],
      fallbackRoot: root,
      listDeliverables: () => [deliverable]
    })
    const folder = path.join(root, "deliverables-folder")
    const folderResult = await service.export({ groupId: "dg_export", format: "folder", destinationPath: folder })
    expect(folderResult.success).toBe(true)
    expect(await fsp.readFile(path.join(folder, deliverable.relativePath), "utf8")).toBe(deliverable.content)
    expect(folderResult.manifest?.deliverables).toEqual([
      { relativePath: deliverable.relativePath, mimeType: deliverable.mimeType, contentHash: deliverable.contentHash }
    ])

    const zip = path.join(root, "deliverables.zip")
    const zipResult = await service.export({ groupId: "dg_export", format: "zip", destinationPath: zip })
    expect(zipResult.success).toBe(true)
    expect(new AdmZip(zip).getEntry(deliverable.relativePath)?.getData().toString()).toBe(deliverable.content)
  })

  it("rejects a persisted deliverable that escapes the export stage root", async () => {
    const root = temp(); const { session, route } = fixture(root)
    const service = new GroupExportService({
      listRoutes: () => [route],
      listSessions: () => [session],
      fallbackRoot: root,
      listDeliverables: () => [{ relativePath: "../outside.md", mimeType: "text/markdown", content: "nope" }]
    })
    const result = await service.export({ groupId: "dg_export", format: "folder", destinationPath: path.join(root, "escape") })
    expect(result.success).toBe(false)
    expect(result.error).toBeTruthy()
    expect(fs.existsSync(path.join(root, "outside.md"))).toBe(false)
  })
})
