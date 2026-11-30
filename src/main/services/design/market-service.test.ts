import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import AdmZip from "adm-zip"
import { afterEach, describe, expect, it, vi } from "vitest"
import { normalizeMarketAccountId, type DesignMarketActor } from "../../../shared/design-market"
import { MARKETPLACE_API_PATH, marketplaceEndpoints } from "../../../shared/marketplace-api"
import { DesignMarketHttpClient, createDesignMarketHttpServer } from "./market-http"
import { DesignMarketService } from "./market-service"
import { buildFallbackTemplateCoverSvg, validateAndPackTemplateSource, validateTemplateZipBuffer } from "./market-validation"

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeZipBuffer(files: Record<string, string>): Buffer {
  const zip = new AdmZip()
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content, "utf8"))
  }
  return zip.toBuffer()
}

describe("DesignMarketService & HTTP authorization", () => {
  it("publishes the staged ZIP bytes even when editing and publishing happen at different times", () => {
    const service = new DesignMarketService(makeTempDir("market-delayed-publish-"), { seedDemo: false })
    const owner = { userId: "100001", userName: "发布者" }
    const systemDraft = service.createSystemDraft({ name: "系统", category: "通用基础", markdown: "# 规范" }, owner)
    const systemId = systemDraft.system.systemId
    service.publishSystem({ systemId, expectedRevision: systemDraft.draft!.revision }, owner)
    const zip = makeZipBuffer({ "index.html": "<!doctype html><html><body>示例</body></html>" })

    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date("2026-11-27T08:00:00Z"))
      const staged = service.stageTemplateBlob(zip, owner)
      const draft = service.createTemplateDraft({
        systemId, name: "模板", description: "示例", scenario: "列表", minSystemVersion: "1.0.0",
        defaultEntryPath: staged.defaultEntryPath, pages: staged.pages, filesCount: staged.filesCount,
        totalBytes: staged.totalBytes, framework: staged.framework, stagedBlobSha256: staged.sha256,
        coverDataUrl: buildFallbackTemplateCoverSvg("模板", "HTML", "index.html")
      }, owner)
      vi.setSystemTime(new Date("2026-11-27T08:01:00Z"))
      const published = service.publishTemplate(
        { templateId: draft.template.templateId, expectedRevision: draft.draft!.revision },
        owner
      )
      const { blob } = service.resolveDownloadBlob("template", draft.template.templateId, published.versions[0].versionId, owner)
      expect(blob.sha256).toBe(staged.sha256)
      expect(fs.statSync(blob.filePath).size).toBe(staged.bytes)
    } finally {
      vi.useRealTimers()
    }
  })

  it("normalizes 6-digit and 80-prefixed 8-digit account aliases", () => {
    expect(normalizeMarketAccountId("123456")).toBe("123456")
    expect(normalizeMarketAccountId("80123456")).toBe("123456")
    expect(normalizeMarketAccountId("80123456 / 陈璐 / 研发部")).toBe("123456")
  })

  it("rejects a template HTML file whose declared size exceeds the import limit", () => {
    const zip = new AdmZip()
    zip.addFile("index.html", Buffer.alloc(5 * 1024 * 1024 + 1, 0x20))
    expect(() => validateTemplateZipBuffer(zip.toBuffer())).toThrow("超过 5 MB 限制")
  })

  it("enforces multi-account permissions, HTTP 401/403/409, governance, and selective restore", async () => {
    const storeDir = makeTempDir("market-service-")
    const service = new DesignMarketService(storeDir, { seedDemo: false })

    const actors = new Map<string, DesignMarketActor>([
      ["linan", { userId: "100001", userName: "林安" }],
      ["chenlu-yst", { userId: "654321", userName: "陈璐" }],
      ["chenlu-sap", { userId: "80654321", userName: "陈璐" }],
      ["admin", { userId: "999000", userName: "管理员", isAdmin: true }]
    ])

    const server = createDesignMarketHttpServer(service, (credential) => actors.get(credential) ?? null)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const client = new DesignMarketHttpClient(baseUrl, (actor) =>
        [...actors].find(([, candidate]) => candidate === actor)?.[0] ?? null
      )
      const linan = actors.get("linan")!
      const chenluYst = actors.get("chenlu-yst")!
      const chenluSap = actors.get("chenlu-sap")!
      const admin = actors.get("admin")!

      // 1. Unauthenticated access rejected with 401
      const unauthRes = await fetch(`${baseUrl}${MARKETPLACE_API_PATH}${marketplaceEndpoints.list("design-system")}`)
      expect(unauthRes.status).toBe(401)
      const invalidCredential = await fetch(
        `${baseUrl}${MARKETPLACE_API_PATH}${marketplaceEndpoints.list("design-system")}`,
        { headers: { Authorization: "expired-test-session" } }
      )
      expect(invalidCredential.status).toBe(401)

      // 2. LinAn creates and publishes 企业工作台 v1.0.0 and v1.2.0
      const createdSys = await client.createSystemDraft(
        {
          name: "企业工作台",
          category: "中后台系统",
          markdown: "# 企业工作台\n\n```css\n:root{--accent:#3B6BE0;--primary:#7E9EF0;--surface:#DAE5FA;--fg:#182B59}\n```",
          version: "1.0.0"
        },
        linan
      )
      const sysId = createdSys.system.systemId
      const pub1 = await client.publishSystem(
        { systemId: sysId, expectedRevision: createdSys.draft!.revision },
        linan
      )
      expect(pub1.system.latestVersion).toBe("1.0.0")

      const savedV12 = await client.saveSystemDraft(
        {
          systemId: sysId,
          expectedRevision: pub1.draft!.revision,
          name: "企业工作台",
          description: "企业级后台规范",
          category: "中后台系统",
          markdown: `${pub1.markdown}\n补充筛选表格规范`,
          palette: pub1.system.palette,
          version: "1.2.0",
          changelog: "新增筛选表格规范"
        },
        linan
      )
      // Stale revision conflict returns 409 and preserves draft
      await expect(
        client.saveSystemDraft(
          {
            systemId: sysId,
            expectedRevision: pub1.draft!.revision,
            name: "冲突覆盖",
            description: "冲突",
            category: "中后台系统",
            markdown: "# 冲突",
            palette: pub1.system.palette,
            version: "1.2.1",
            changelog: "冲突"
          },
          linan
        )
      ).rejects.toMatchObject({ statusCode: 409 })

      const pub2 = await client.publishSystem(
        { systemId: sysId, expectedRevision: savedV12.draft!.revision },
        linan
      )
      expect(pub2.system.latestVersion).toBe("1.2.0")

      // 3. ChenLu uploads & publishes 筛选表格 under LinAn's system (using sapId alias later matches ystId owner)
      const validZip = makeZipBuffer({
        "filter-table.html":
          '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body><a href="https://docs.example.com">帮助</a><div class="box">表格</div></body></html>',
        "app.css": ".box{color:#111}",
        "template/tpl_dep/lib.js": "window.__ok = true;",
        ".draft-temp.html": "<p>ignore</p>"
      })
      const staged = await client.stageTemplateBlob(validZip, chenluYst, "filter-table.html")
      expect(staged.pages).toEqual(["filter-table.html"])

      const tplDraft = await client.createTemplateDraft(
        {
          systemId: sysId,
          name: "筛选表格",
          description: "企业级筛选列表",
          scenario: "列表",
          minSystemVersion: "1.2.0",
          defaultEntryPath: "filter-table.html",
          pages: staged.pages,
          filesCount: staged.filesCount,
          totalBytes: staged.totalBytes,
          framework: staged.framework,
          stagedBlobSha256: staged.sha256,
          coverDataUrl: buildFallbackTemplateCoverSvg("筛选表格", "HTML", "filter-table.html"),
          version: "1.1.0"
        },
        chenluYst
      )
      const tplId = tplDraft.template.templateId
      const tplPub = await client.publishTemplate(
        { templateId: tplId, expectedRevision: tplDraft.draft!.revision },
        chenluSap
      )
      expect(tplPub.template.canEdit).toBe(true)

      // ChenLu also creates an unpublished template draft to test selective restore
      const draftOnlyTpl = await client.createTemplateDraft(
        {
          systemId: sysId,
          name: "草稿未发布模板",
          description: "草稿",
          scenario: "表单",
          minSystemVersion: "1.0.0",
          defaultEntryPath: "filter-table.html",
          pages: staged.pages,
          filesCount: staged.filesCount,
          totalBytes: staged.totalBytes,
          framework: staged.framework,
          stagedBlobSha256: staged.sha256,
          coverDataUrl: buildFallbackTemplateCoverSvg("草稿未发布模板", "HTML", "filter-table.html")
        },
        chenluYst
      )

      // 4. Cross-account HTTP 403 protection
      const forbiddenDraft = await fetch(`${baseUrl}${MARKETPLACE_API_PATH}/design/systems/${sysId}/draft`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          Authorization: "chenlu-yst"
        },
        body: JSON.stringify({
          expectedRevision: pub2.draft!.revision,
          name: "篡改",
          description: "x",
          category: "中后台系统",
          markdown: "# x",
          palette: pub2.system.palette,
          version: "1.3.0",
          changelog: ""
        })
      })
      expect(forbiddenDraft.status).toBe(403)

      const forbiddenTplEdit = await fetch(`${baseUrl}${MARKETPLACE_API_PATH}/design/templates/${tplId}/publish`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "linan"
        },
        body: JSON.stringify({ expectedRevision: tplPub.draft!.revision })
      })
      expect(forbiddenTplEdit.status).toBe(403)

      // 5. Search matching template returns parent system with matchedTemplates
      const searchRes = await client.listCatalog({ query: "筛选表格" }, linan)
      expect(searchRes.systems).toHaveLength(1)
      expect(searchRes.systems[0].matchedTemplates?.map((t) => t.name)).toEqual(["筛选表格"])

      // 6. System owner hides ChenLu's template with reason; stops public download while ChenLu keeps draft
      await client.setTemplateVisibilityBySystemOwner(
        tplId,
        "hidden_by_system_owner",
        "页面风格不符合规范",
        linan
      )
      const afterHideCatalog = await client.listCatalog({}, linan)
      expect(afterHideCatalog.systems[0].templateCount).toBe(0)
      await expect(
        client.openDownloadStream("template", tplId, undefined, linan, new AbortController().signal)
      ).rejects.toMatchObject({ statusCode: 403 })

      const chenluDetail = await client.getTemplateDetail(tplId, chenluSap)
      expect(chenluDetail.template.visibility).toBe("hidden_by_system_owner")
      expect(chenluDetail.notices.some((n) => n.reason.includes("不符合规范"))).toBe(true)

      // Restore visibility
      await client.setTemplateVisibilityBySystemOwner(tplId, "visible", "已修改合规", linan)

      // 7. System unpublish -> parent_unpublished; republish selectively restores only published & visible
      const unpubRes = await client.setSystemStatus(sysId, "unpublished", linan)
      expect(unpubRes.affectedTemplateCount).toBe(1)
      const chenluDuringUnpub = await client.getTemplateDetail(tplId, chenluYst)
      expect(chenluDuringUnpub.template.effectiveStatus).toBe("parent_unpublished")

      await expect(
        client.publishTemplate(
          { templateId: draftOnlyTpl.template.templateId, expectedRevision: draftOnlyTpl.draft!.revision },
          chenluYst
        )
      ).rejects.toMatchObject({ statusCode: 422 })

      await client.setSystemStatus(sysId, "published", linan)
      const afterRepublish = await client.getSystemDetail(sysId, linan)
      expect(afterRepublish.templates.map((t) => t.name)).toEqual(["筛选表格"])

      // 8. Admin takedown & owner cannot self-republish
      await expect(client.adminTakedown("template", tplId, "违规", linan)).rejects.toMatchObject({
        statusCode: 403
      })
      await client.adminTakedown("template", tplId, "含敏感示例数据", admin)
      await expect(client.setTemplateStatus(tplId, "published", chenluYst)).rejects.toMatchObject({
        statusCode: 403
      })
      expect(service.getAuditRecords().some((a) => a.action === "admin_takedown")).toBe(true)
      await client.adminRestore("template", tplId, "已清理", admin)
      const restored = await client.getTemplateDetail(tplId, linan)
      expect(restored.template.effectiveStatus).toBe("published")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("rejects missing relative assets, root paths, and external runtime resources while keeping HTTP hyperlinks", () => {
    const dir = makeTempDir("market-pack-")

    // Missing relative script
    const missingDir = path.join(dir, "missing")
    fs.mkdirSync(missingDir, { recursive: true })
    fs.writeFileSync(path.join(missingDir, "index.html"), '<script src="./not-found.js"></script>')
    expect(() => validateAndPackTemplateSource(missingDir)).toThrow(/not-found\.js/)

    // Site root path
    const rootRefDir = path.join(dir, "root-ref")
    fs.mkdirSync(rootRefDir, { recursive: true })
    fs.writeFileSync(path.join(rootRefDir, "index.html"), '<img src="/assets/logo.png">')
    expect(() => validateAndPackTemplateSource(rootRefDir)).toThrow(/站点根路径/)

    // External CDN script
    const cdnDir = path.join(dir, "cdn")
    fs.mkdirSync(cdnDir, { recursive: true })
    fs.writeFileSync(
      path.join(cdnDir, "index.html"),
      '<script src="https://cdn.example.com/react.js"></script>'
    )
    expect(() => validateAndPackTemplateSource(cdnDir)).toThrow(/需要联网加载的外部资源/)

    // Valid package with HTTP hyperlink and template/<id>/ dependency + transient file stripped
    const okDir = path.join(dir, "ok")
    fs.mkdirSync(path.join(okDir, "template/tpl_abc/cdn"), { recursive: true })
    fs.writeFileSync(path.join(okDir, "template/tpl_abc/cdn/app.js"), "console.log(1)")
    fs.writeFileSync(path.join(okDir, ".draft-old.html"), "<p>temp</p>")
    fs.writeFileSync(
      path.join(okDir, "index.html"),
      '<!doctype html><html><body><a href="https://example.com/help">帮助</a><script src="./template/tpl_abc/cdn/app.js"></script></body></html>'
    )
    const packed = validateAndPackTemplateSource(okDir)
    expect(packed.fileList).toEqual(["index.html", "template/tpl_abc/cdn/app.js"])
  })

  it("defaults omitted categories to 中后台系统, normalizes legacy input, and rejects invalid categories", () => {
    const service = new DesignMarketService(makeTempDir("market-cat-validation-"), { seedDemo: false })
    const owner: DesignMarketActor = { userId: "100001", userName: "林安" }

    const defaultSys = service.createSystemDraft({ name: "默认分类系统", markdown: "# 默认" }, owner)
    expect(defaultSys.system.category).toBe("中后台系统")
    expect(defaultSys.draft?.category).toBe("中后台系统")

    const legacySys = service.createSystemDraft(
      { name: "旧别名系统", category: "数据展示", markdown: "# 看板" },
      owner
    )
    expect(legacySys.system.category).toBe("数据可视化")
    expect(legacySys.draft?.category).toBe("数据可视化")

    expect(() =>
      service.createSystemDraft(
        { name: "非法分类", category: "不存在分类" as never, markdown: "# 非法" },
        owner
      )
    ).toThrow(/分类无效/)
  })

  it("migrates legacy state.json in memory without blocking startup, persists on next save, and sanitizes malformed categories including drafts", () => {
    const dir = makeTempDir("market-cat-migration-")
    const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
    const shaA = "a".repeat(64)
    const shaB = "b".repeat(64)
    const statePath = path.join(dir, "state.json")

    const initialState = {
      version: 1,
      systems: {
        msys_legacy: {
          systemId: "msys_legacy",
          name: "旧版系统",
          description: "发布版为企业应用，草稿为数据展示",
          category: "企业应用",
          ownerId: owner.userId,
          ownerName: owner.userName,
          palette: ["#111111", "#222222", "#333333", "#444444"],
          status: "published",
          latestVersionId: "msv_100",
          highestPublishedVersion: "1.0.0",
          versions: [
            {
              versionId: "msv_100",
              version: "1.0.0",
              changelog: "init",
              createdAt: "2026-11-01T00:00:00.000Z",
              createdById: owner.userId,
              createdByName: owner.userName,
              bytes: 12,
              sha256: shaA,
              markdown: "# 旧版系统",
              palette: ["#111111", "#222222", "#333333", "#444444"]
            }
          ],
          draftRevision: 7,
          draft: {
            name: "旧版系统",
            description: "发布版为企业应用，草稿为数据展示",
            category: "数据展示",
            markdown: "# 旧版系统草稿",
            palette: ["#111111", "#222222", "#333333", "#444444"],
            version: "1.1.0",
            changelog: "改分类",
            revision: 7,
            updatedAt: "2026-11-02T00:00:00.000Z",
            dirty: true
          },
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-02T00:00:00.000Z"
        },
        msys_obj: {
          systemId: "msys_obj",
          name: "对象分类系统",
          description: "异常对象分类",
          category: { bad: true },
          ownerId: owner.userId,
          ownerName: owner.userName,
          palette: ["#111111", "#222222", "#333333", "#444444"],
          status: "published",
          latestVersionId: "msv_obj",
          highestPublishedVersion: "1.0.0",
          versions: [
            {
              versionId: "msv_obj",
              version: "1.0.0",
              changelog: "init",
              createdAt: "2026-11-01T00:00:00.000Z",
              createdById: owner.userId,
              createdByName: owner.userName,
              bytes: 10,
              sha256: shaB,
              markdown: "# 对象",
              palette: ["#111111", "#222222", "#333333", "#444444"]
            }
          ],
          draftRevision: 2,
          draft: {
            name: "对象分类系统",
            description: "异常对象草稿分类",
            category: { badDraft: true },
            markdown: "# 对象草稿",
            palette: ["#111111", "#222222", "#333333", "#444444"],
            version: "1.0.1",
            changelog: "draft",
            revision: 2,
            updatedAt: "2026-11-02T00:00:00.000Z",
            dirty: true
          },
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-01T00:00:00.000Z"
        },
        msys_unknown: {
          systemId: "msys_unknown",
          name: "未知分类系统",
          description: "未映射字符串分类",
          category: "自定义旧分类",
          ownerId: owner.userId,
          ownerName: owner.userName,
          palette: ["#111111", "#222222", "#333333", "#444444"],
          status: "published",
          latestVersionId: "msv_unk",
          highestPublishedVersion: "1.0.0",
          versions: [
            {
              versionId: "msv_unk",
              version: "1.0.0",
              changelog: "init",
              createdAt: "2026-11-01T00:00:00.000Z",
              createdById: owner.userId,
              createdByName: owner.userName,
              bytes: 10,
              sha256: shaB,
              markdown: "# 未知",
              palette: ["#111111", "#222222", "#333333", "#444444"]
            }
          ],
          draftRevision: 1,
          draft: null,
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-01T00:00:00.000Z"
        }
      },
      templates: {},
      notices: [],
      audits: []
    }
    fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2), "utf8")

    // Startup must NOT block on disk rewrites while immediately normalizing in memory
    let migrated: DesignMarketService
    const renameCheck = vi.spyOn(fs, "renameSync")
    try {
      migrated = new DesignMarketService(dir, { seedDemo: false })
      expect(renameCheck).not.toHaveBeenCalled()
    } finally {
      renameCheck.mockRestore()
    }

    const detail = migrated.getSystemDetail("msys_legacy", owner)
    expect(detail.system.category).toBe("中后台系统")
    expect(detail.draft?.category).toBe("数据可视化")
    expect(detail.draft?.revision).toBe(7)
    expect(detail.draft?.dirty).toBe(true)
    expect(detail.versions[0]).toMatchObject({ versionId: "msv_100", sha256: shaA })

    // Malformed draft category is sanitized on detail reads without mutating raw disk state
    const objDetail = migrated.getSystemDetail("msys_obj", owner)
    expect(objDetail.system.category).toBe("未分类")
    expect(objDetail.draft?.category).toBe("未分类")

    // Subsequent save persists the migrated categories while preserving unknown/malformed raw values
    migrated.createSystemDraft({ name: "触发持久化", markdown: "# 持久化" }, owner)
    const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"))
    expect(persisted.systems.msys_legacy.category).toBe("中后台系统")
    expect(persisted.systems.msys_legacy.draft.category).toBe("数据可视化")
    expect(persisted.systems.msys_obj.category).toEqual({ bad: true })
    expect(persisted.systems.msys_obj.draft.category).toEqual({ badDraft: true })
    expect(persisted.systems.msys_unknown.category).toBe("自定义旧分类")

    // Catalog search, counts, and legacy filter work safely with malformed/unknown entries
    const allCatalog = migrated.listCatalog({ query: "旧" }, owner)
    expect(allCatalog.systems.map((s) => s.systemId).sort()).toEqual(["msys_legacy", "msys_unknown"])
    expect(Object.keys(allCatalog.categoryCounts)).toEqual([
      "全部",
      "中后台系统",
      "移动端应用",
      "数据可视化",
      "AI 与智能体",
      "官网与内容",
      "通用基础"
    ])
    expect(allCatalog.categoryCounts["全部"]).toBe(2)
    expect(allCatalog.categoryCounts["中后台系统"]).toBe(1)

    const fullCatalog = migrated.listCatalog({}, owner)
    const objSummary = fullCatalog.systems.find((s) => s.systemId === "msys_obj")!
    const unkSummary = fullCatalog.systems.find((s) => s.systemId === "msys_unknown")!
    expect(objSummary.category).toBe("未分类")
    expect(unkSummary.category).toBe("自定义旧分类")

    const legacyFilterCatalog = migrated.listCatalog({ category: "企业应用" }, owner)
    expect(legacyFilterCatalog.systems.map((s) => s.systemId)).toEqual(["msys_legacy"])
  })
})

describe("DesignMarketService deleteSystem / deleteTemplate / orphan retention", () => {
  it("deletes drafts, blocks system deletion with children, deletes children then system via HTTP, and enforces ownership", async () => {
    const dir = makeTempDir("design-market-delete-")
    const service = new DesignMarketService(dir, { seedDemo: false })
    const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
    const other: DesignMarketActor = { userId: "654321", userName: "陈璐" }

    // Draft deletion works without any published versions
    const draftOnly = service.createSystemDraft(
      {
        name: "草稿系统",
        description: "未发布草稿",
        category: "通用基础",
        markdown: "# 草稿系统",
        version: "1.0.0"
      },
      owner
    )
    expect(service.listMyUploads(owner).systems.map((s) => s.systemId)).toContain(draftOnly.system.systemId)
    service.deleteSystem(draftOnly.system.systemId, owner)
    expect(service.listMyUploads(owner).systems).toHaveLength(0)

    // Published system with a child template cannot be deleted directly
    const sysDraft = service.createSystemDraft(
      {
        name: "可删规范",
        description: "desc",
        category: "中后台系统",
        markdown: "# 可删规范",
        version: "1.0.0"
      },
      owner
    )
    const sysPub = service.publishSystem(
      { systemId: sysDraft.system.systemId, expectedRevision: sysDraft.draft!.revision },
      owner
    )
    const staged = service.stageTemplateBlob(
      makeZipBuffer({ "index.html": "<!doctype html><html><body><h1>Hi</h1></body></html>" }),
      owner,
      "index.html"
    )
    const tplDraft = service.createTemplateDraft(
      {
        systemId: sysPub.system.systemId,
        name: "子模板",
        description: "child",
        scenario: "通用",
        minSystemVersion: "1.0.0",
        defaultEntryPath: "index.html",
        pages: staged.pages,
        filesCount: staged.filesCount,
        totalBytes: staged.totalBytes,
        framework: staged.framework,
        stagedBlobSha256: staged.sha256,
        coverDataUrl: buildFallbackTemplateCoverSvg("子模板", "HTML", "index.html"),
        version: "1.0.0"
      },
      owner
    )
    const tplPub = service.publishTemplate(
      { templateId: tplDraft.template.templateId, expectedRevision: tplDraft.draft!.revision },
      owner
    )

    const server = createDesignMarketHttpServer(service, (token) =>
      token === "owner" ? owner : token === "other" ? other : null
    )
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const addr = server.address() as AddressInfo
      const baseUrl = `http://127.0.0.1:${addr.port}`
      const ownerClient = new DesignMarketHttpClient(baseUrl, () => "owner")
      const otherClient = new DesignMarketHttpClient(baseUrl, () => "other")

      await expect(otherClient.deleteTemplate(tplPub.template.templateId, other)).rejects.toMatchObject({
        code: "FORBIDDEN"
      })
      await expect(otherClient.deleteSystem(sysPub.system.systemId, other)).rejects.toMatchObject({
        code: "FORBIDDEN"
      })

      await expect(ownerClient.deleteSystem(sysPub.system.systemId, owner)).rejects.toMatchObject({
        code: "VALIDATION"
      })

      await ownerClient.deleteTemplate(tplPub.template.templateId, owner)
      expect((await ownerClient.listMyUploads(owner)).templates).toHaveLength(0)

      await ownerClient.deleteSystem(sysPub.system.systemId, owner)
      expect((await ownerClient.listMyUploads(owner)).systems).toHaveLength(0)
      expect((await ownerClient.listCatalog({}, owner)).systems).toHaveLength(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("retains orphan templates in listMyUploads with parentMissing and protects admin_removed and pendingDeletes during sync", () => {
    const dir = makeTempDir("design-market-orphan-sync-")
    const service = new DesignMarketService(dir, { seedDemo: false })
    const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
    const other: DesignMarketActor = { userId: "654321", userName: "陈璐" }

    const sysDraft = service.createSystemDraft(
      {
        name: "将被删系统",
        description: "desc",
        category: "通用基础",
        markdown: "# Sys",
        version: "1.0.0"
      },
      owner
    )
    const sysPub = service.publishSystem(
      { systemId: sysDraft.system.systemId, expectedRevision: sysDraft.draft!.revision },
      owner
    )
    const staged = service.stageTemplateBlob(
      makeZipBuffer({ "index.html": "<!doctype html><html><body><h1>Orphan</h1></body></html>" }),
      other,
      "index.html"
    )
    const orphanDraft = service.createTemplateDraft(
      {
        systemId: sysPub.system.systemId,
        name: "孤立模板",
        description: "orphan",
        scenario: "通用",
        minSystemVersion: "1.0.0",
        defaultEntryPath: "index.html",
        pages: staged.pages,
        filesCount: staged.filesCount,
        totalBytes: staged.totalBytes,
        framework: staged.framework,
        stagedBlobSha256: staged.sha256,
        coverDataUrl: buildFallbackTemplateCoverSvg("孤立模板", "HTML", "index.html"),
        version: "1.0.0"
      },
      other
    )
    const orphanPub = service.publishTemplate(
      { templateId: orphanDraft.template.templateId, expectedRevision: orphanDraft.draft!.revision },
      other
    )

    // Admin takes down sysPub and we test orphan template state by omitting parent from persisted state.json
    const statePath = path.join(dir, "state.json")
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"))
    delete raw.systems[sysPub.system.systemId]
    fs.writeFileSync(statePath, JSON.stringify(raw, null, 2), "utf8")

    const reloaded = new DesignMarketService(dir, { seedDemo: false })
    const uploads = reloaded.listMyUploads(other)
    expect(uploads.templates).toHaveLength(1)
    expect(uploads.templates[0]).toMatchObject({
      templateId: orphanPub.template.templateId,
      parentMissing: true,
      parentStatus: "unpublished",
      effectiveStatus: "parent_unpublished"
    })

    // Protect admin_removed and pendingDeletes during synchronizeMarketplace
    const modDraft = reloaded.createSystemDraft(
      {
        name: "审核下架系统",
        description: "mod",
        category: "通用基础",
        markdown: "# Mod",
        version: "1.0.0"
      },
      owner
    )
    const modPub = reloaded.publishSystem(
      { systemId: modDraft.system.systemId, expectedRevision: modDraft.draft!.revision },
      owner
    )
    reloaded.adminTakedown("system", modPub.system.systemId, "违规测试", {
      userId: "999999",
      userName: "管理员",
      isAdmin: true
    })

    const delDraft = reloaded.createSystemDraft(
      {
        name: "待删同步系统",
        description: "pending delete",
        category: "通用基础",
        markdown: "# Del",
        version: "1.0.0"
      },
      owner
    )
    const delPub = reloaded.publishSystem(
      { systemId: delDraft.system.systemId, expectedRevision: delDraft.draft!.revision },
      owner
    )
    reloaded.markPendingDelete("system", delPub.system.systemId)

    const modRec = modPub.versions[0]
    const delRec = delPub.versions[0]
    reloaded.synchronizeMarketplace(
      [
        {
          systemId: modPub.system.systemId,
          name: modPub.system.name,
          description: modPub.system.description,
          category: "通用基础",
          ownerId: modPub.system.ownerId,
          ownerName: modPub.system.ownerName,
          palette: modPub.system.palette,
          record: modRec
        },
        {
          systemId: delPub.system.systemId,
          name: delPub.system.name,
          description: delPub.system.description,
          category: "通用基础",
          ownerId: delPub.system.ownerId,
          ownerName: delPub.system.ownerName,
          palette: delPub.system.palette,
          record: delRec
        }
      ],
      []
    )

    expect(reloaded.getSystemDetail(modPub.system.systemId, owner).system.status).toBe("admin_removed")
    reloaded.deleteSystem(delPub.system.systemId, owner)
    expect(reloaded.hasSystemEntity(delPub.system.systemId)).toBe(false)
    expect(reloaded.hasPendingDelete("system", delPub.system.systemId)).toBe(false)
  })
})
