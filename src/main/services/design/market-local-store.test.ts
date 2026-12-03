import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { PassThrough, Readable } from "node:stream"
import AdmZip from "adm-zip"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DesignMarketActor, DesignMarketDownloadProgress } from "../../../shared/design-market"
import { checkTemplateSystemCompatibility } from "../../../shared/design-template"
import { createDesignMarketHttpServer, DesignMarketHttpClient } from "./market-http"
import {
  DesignMarketLocalStore,
  makeMarketSystemLocalId,
  makeMarketTemplateLocalId
} from "./market-local-store"
import { DesignMarketService } from "./market-service"
import { buildFallbackTemplateCoverSvg } from "./market-validation"
import { DesignSystemLibrary } from "./system-library"
import { DesignTemplatePackages } from "./template-packages"
import { DesignTemplatePreview } from "./template-preview"

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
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

describe("DesignMarketLocalStore streaming, compatibility, soft removal & offline lifecycle", () => {
  it("streams downloads over HTTP, verifies SHA-256, coalesces duplicates, cleans stale temp files, and rolls back atomic dual-installs on failure", async () => {
    const serverDir = makeTempDir("mkt-srv-")
    const clientDir = makeTempDir("mkt-cli-")
    const service = new DesignMarketService(serverDir, { seedDemo: false })
    const linan: DesignMarketActor = { userId: "100001", userName: "林安" }

    // Seed system v1.2.1 & v2.0.0 and template requiring v1.2.0
    const sysDraft = service.createSystemDraft(
      { name: "企业工作台", category: "中后台系统", markdown: "# 企业工作台\n\n规范正文", version: "1.2.1" },
      linan
    )
    const sysPub1 = service.publishSystem(
      { systemId: sysDraft.system.systemId, expectedRevision: sysDraft.draft!.revision },
      linan
    )
    const sysV121 = sysPub1.versions[0].versionId

    const sysDraft2 = service.saveSystemDraft(
      {
        systemId: sysDraft.system.systemId,
        expectedRevision: sysPub1.draft!.revision,
        name: "企业工作台",
        description: "v2",
        category: "中后台系统",
        markdown: "# 企业工作台 v2\n\n破坏性更新",
        palette: sysPub1.system.palette,
        version: "2.0.0",
        changelog: "大版本升级"
      },
      linan
    )
    const sysPub2 = service.publishSystem(
      { systemId: sysDraft.system.systemId, expectedRevision: sysDraft2.draft!.revision },
      linan
    )
    const sysV200 = sysPub2.versions.find((v) => v.version === "2.0.0")!.versionId

    const zipBuf = makeZipBuffer({
      "index.html": '<!doctype html><html><head><link rel="stylesheet" href="./s.css"></head><body><h1>列表页</h1></body></html>',
      "s.css": "body{color:#111}"
    })
    const staged = service.stageTemplateBlob(zipBuf, linan, "index.html")
    const tplDraft = service.createTemplateDraft(
      {
        systemId: sysDraft.system.systemId,
        name: "筛选表格",
        description: "列表",
        scenario: "列表",
        minSystemVersion: "1.2.0",
        defaultEntryPath: "index.html",
        pages: staged.pages,
        filesCount: staged.filesCount,
        totalBytes: staged.totalBytes,
        framework: staged.framework,
        stagedBlobSha256: staged.sha256,
        coverDataUrl: buildFallbackTemplateCoverSvg("筛选表格", "HTML", "index.html"),
        version: "1.0.0"
      },
      linan
    )
    const tplPub = service.publishTemplate(
      { templateId: tplDraft.template.templateId, expectedRevision: tplDraft.draft!.revision },
      linan
    )

    const httpServer = createDesignMarketHttpServer(service, (credential) => credential === "test-session" ? linan : null)
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
    const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
    const httpClient = new DesignMarketHttpClient(baseUrl, () => "test-session")

    // Pre-create stale temp residue before constructing localStore
    fs.mkdirSync(path.join(clientDir, "tmp"), { recursive: true })
    fs.writeFileSync(path.join(clientDir, "tmp", "stale-download.bin"), "stale")

    const localStore = new DesignMarketLocalStore(clientDir)
    expect(fs.readdirSync(path.join(clientDir, "tmp"))).toEqual([])

    // 1. Corrupted SHA-256 or mid-stream failure rolls back atomic dual-commit
    const failingTransport: DesignMarketHttpClient = Object.assign(
      Object.create(Object.getPrototypeOf(httpClient)),
      httpClient,
      {
        openDownloadStream: async (kind: "system" | "template", assetId: string, versionId: string | undefined, actor: DesignMarketActor | null, signal: AbortSignal) => {
          if (kind === "system") {
            const source = await httpClient.openDownloadStream(kind, assetId, versionId, actor, signal)
            for await (const _chunk of source.stream) {
              // Consume the test server response before simulating corruption.
            }
            return { ...source, stream: new PassThrough().end(Buffer.alloc(source.expectedBytes, 0x61)) }
          }
          return httpClient.openDownloadStream(kind, assetId, versionId, actor, signal)
        }
      }
    )
    const failedRes = await localStore.downloadTemplateVersion({
      transport: failingTransport,
      actor: linan,
      templateId: tplPub.template.templateId
    })
    expect(failedRes.success).toBe(false)
    expect(failedRes.error).toMatch(/SHA-256/)
    expect(localStore.getLocalState().systems).toHaveLength(0)
    expect(localStore.getLocalState().templates).toHaveLength(0)

    const realRename = fs.renameSync
    for (const destination of ["templates", "index"]) {
      const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        const target = String(to)
        if ((destination === "templates" && path.dirname(target) === path.join(clientDir, "templates")) ||
            (destination === "index" && target === path.join(clientDir, "index.json"))) {
          throw new Error("测试磁盘提交失败")
        }
        return realRename(from, to)
      })
      try {
        const failedCommit = await localStore.downloadTemplateVersion({
          transport: httpClient, actor: linan, templateId: tplPub.template.templateId
        })
        expect(failedCommit).toMatchObject({ success: false, error: "测试磁盘提交失败" })
        expect(localStore.getLocalState()).toMatchObject({ systems: [], templates: [] })
        expect(fs.readdirSync(path.join(clientDir, "systems"))).toEqual([])
        expect(fs.readdirSync(path.join(clientDir, "templates"))).toEqual([])
        expect(fs.readdirSync(path.join(clientDir, "tmp"))).toEqual([])
      } finally {
        rename.mockRestore()
      }
    }

    // 2. Concurrent download coalesces and auto-downloads missing compatible system v1.2.1 (NOT v2.0.0!)
    const progressEvents: DesignMarketDownloadProgress[] = []
    const openStream = vi.spyOn(httpClient, "openDownloadStream")
    const [resA, resB] = await Promise.all([
      localStore.downloadTemplateVersion({
        transport: httpClient,
        actor: linan,
        templateId: tplPub.template.templateId,
        onProgress: (evt) => progressEvents.push(evt)
      }),
      localStore.downloadTemplateVersion({
        transport: httpClient,
        actor: linan,
        templateId: tplPub.template.templateId
      })
    ])
    expect(resA.success).toBe(true)
    expect(resB.success).toBe(true)
    expect(openStream.mock.calls.map(([kind]) => kind)).toEqual(["template", "system"])
    openStream.mockRestore()
    expect(resA.alsoDownloadedSystem?.version).toBe("1.2.1")
    expect(progressEvents.some((e) => e.phase === "downloading")).toBe(true)
    expect(progressEvents.some((e) => e.phase === "done")).toBe(true)

    // 3. Re-downloading same version reuses existing files cleanly
    const reused = await localStore.downloadSystemVersion({
      transport: httpClient,
      actor: linan,
      systemId: sysDraft.system.systemId,
      versionId: sysV121
    })
    expect(reused.success).toBe(true)
    expect(reused.reusedExisting).toBe(true)

    // 4. Download v2.0.0 as well and check SemVer compatibility
    const v2Res = await localStore.downloadSystemVersion({
      transport: httpClient,
      actor: linan,
      systemId: sysDraft.system.systemId,
      versionId: sysV200
    })
    expect(v2Res.success).toBe(true)

    const packages = new DesignTemplatePackages(makeTempDir("local-pkgs-"))
    const allSysInfos = localStore.listAllSystemInfos()
    const tplInfos = localStore.listSelectableTemplateInfos(packages)
    const info121 = allSysInfos.find((s) => s.marketVersion === "1.2.1")!
    const info200 = allSysInfos.find((s) => s.marketVersion === "2.0.0")!
    expect(checkTemplateSystemCompatibility(tplInfos[0], info121)).toEqual({
      visible: true,
      compatible: true
    })
    expect(checkTemplateSystemCompatibility(tplInfos[0], info200).compatible).toBe(false)

    // 5. Soft removal preserves historical v1.2.1 file, affects template count, and toggles missingCompatibleSystem
    expect(localStore.countAffectedTemplatesForSystemRemoval(info121.id)).toBe(1)
    localStore.removeSystemFromPicker(info121.id)

    const stateAfterRemove = localStore.getLocalState()
    expect(stateAfterRemove.templates[0].missingCompatibleSystem).toBe(true)
    // Historical read still works via listAllSystemInfos()
    const historical = localStore.listAllSystemInfos().find((s) => s.id === info121.id)!
    expect(historical.removedFromPicker).toBe(true)
    expect(fs.existsSync(historical.path)).toBe(true)

    // Restoring v1.2.1 clears missingCompatibleSystem automatically
    localStore.restoreSystemToPicker(info121.id)
    expect(localStore.getLocalState().templates[0].missingCompatibleSystem).toBe(false)

    // Explicitly removed template stays removed even when compatible system is present
    localStore.removeTemplateFromPicker(stateAfterRemove.templates[0].localId)
    expect(localStore.listSelectableTemplateInfos(packages)).toHaveLength(0)
    localStore.restoreTemplateToPicker(stateAfterRemove.templates[0].localId)
    expect(localStore.listSelectableTemplateInfos(packages)).toHaveLength(1)

    // 6. Save-as-local-copy creates editable copies; market package rejects direct updateAssociation
    const userSysLib = new DesignSystemLibrary(makeTempDir("user-sys-"))
    const copiedSys = localStore.copySystemToLocalLibrary(info121.id, userSysLib)
    expect(copiedSys.ownership).toBe("user")
    expect(copiedSys.source).toBe("market-copy")

    const marketRef = tplInfos[0].package!
    expect(() => packages.updateAssociation(marketRef, "user:abc")).toThrow(/另存为本地副本/)

    const copiedTpl = localStore.copyTemplateToLocalPackages(
      localStore.getLocalState().templates[0].localId,
      packages
    )
    expect(copiedTpl.id.startsWith("tpl_")).toBe(true)
    expect(packages.updateAssociation({ id: copiedTpl.id, entryPath: copiedTpl.entryPath }, null).designSystemKey).toBeNull()

    // 7. Offline availability after server closes
    await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    expect(localStore.getLocalState().systems.length).toBe(2)
    expect(localStore.listSelectableTemplateInfos(packages)).toHaveLength(1)
  })

  it("cancels an in-flight download cleanly without committing partial files", async () => {
    const serverDir = makeTempDir("mkt-srv-cancel-")
    const clientDir = makeTempDir("mkt-cli-cancel-")
    const service = new DesignMarketService(serverDir, { seedDemo: false })
    const linan: DesignMarketActor = { userId: "100001", userName: "林安" }
    const draft = service.createSystemDraft(
      { name: "慢速系统", category: "通用基础", markdown: "# 慢速", version: "1.0.0" },
      linan
    )
    const pub = service.publishSystem(
      { systemId: draft.system.systemId, expectedRevision: draft.draft!.revision },
      linan
    )
    const versionId = pub.versions[0].versionId
    const localStore = new DesignMarketLocalStore(clientDir)

    const slowTransport: DesignMarketHttpClient = {
      getSystemDetail: async () => pub,
      openDownloadStream: async () => {
        const stream = new PassThrough()
        setTimeout(() => stream.write(Buffer.from("# half")), 20)
        return {
          stream,
          expectedBytes: pub.versions[0].bytes,
          expectedSha256: pub.versions[0].sha256,
          versionId,
          version: "1.0.0"
        }
      }
    } as unknown as DesignMarketHttpClient

    const downloadPromise = localStore.downloadSystemVersion({
      transport: slowTransport,
      actor: linan,
      systemId: draft.system.systemId,
      versionId,
      onProgress: (evt) => {
        if (evt.phase === "downloading" && evt.receivedBytes > 0) {
          setTimeout(() => localStore.cancelDownload(evt.downloadKey), 20)
        }
      }
    })
    const res = await downloadPromise
    expect(res.success).toBe(false)
    expect(res.canceled).toBe(true)
    expect(localStore.cancelDownload(`system:${draft.system.systemId}:${versionId}`)).toBe(false)
    expect(fs.readdirSync(path.join(clientDir, "tmp"))).toEqual([])
    expect(localStore.getLocalState().systems).toHaveLength(0)
  })

  it("migrates legacy index.json categories in memory without blocking startup, persists on next save, and sanitizes malformed reuse outputs", async () => {
    const clientDir = makeTempDir("mkt-cli-migration-")
    const systemsDir = path.join(clientDir, "systems")
    const sha = "c".repeat(64)

    const writeEntryFiles = (dirName: string, content: string) => {
      const dir = path.join(systemsDir, dirName)
      fs.mkdirSync(dir, { recursive: true })
      const mdPath = path.join(dir, "DESIGN.md")
      fs.writeFileSync(mdPath, content, "utf8")
      return mdPath
    }

    const mobLocalId = makeMarketSystemLocalId("msys_mob", "msv_mob_1")
    const objLocalId = makeMarketSystemLocalId("msys_obj", "msv_obj_1")
    const unkLocalId = makeMarketSystemLocalId("msys_unk", "msv_unk_1")
    const mobPath = writeEntryFiles(mobLocalId, "# 移动规范")
    const objPath = writeEntryFiles(objLocalId, "# 对象规范")
    const unkPath = writeEntryFiles(unkLocalId, "# 未知规范")
    const indexPath = path.join(clientDir, "index.json")

    fs.writeFileSync(
      indexPath,
      JSON.stringify(
        {
          version: 1,
          systems: {
            [mobLocalId]: {
              localId: mobLocalId,
              systemId: "msys_mob",
              versionId: "msv_mob_1",
              version: "1.0.0",
              name: "移动体验",
              description: "旧移动端分类",
              category: "移动端",
              ownerId: "100001",
              ownerName: "林安",
              palette: ["#111111", "#222222", "#333333", "#444444"],
              markdownPath: mobPath,
              downloadedAt: "2026-11-20T00:00:00.000Z",
              sha256: sha,
              bytes: 12,
              removedFromPicker: true
            },
            [objLocalId]: {
              localId: objLocalId,
              systemId: "msys_obj",
              versionId: "msv_obj_1",
              version: "1.0.0",
              name: "对象规范",
              description: "异常对象分类",
              category: { bad: true },
              ownerId: "100001",
              ownerName: "林安",
              palette: ["#111111", "#222222", "#333333", "#444444"],
              markdownPath: objPath,
              downloadedAt: "2026-11-19T00:00:00.000Z",
              sha256: sha,
              bytes: 12,
              removedFromPicker: false
            },
            [unkLocalId]: {
              localId: unkLocalId,
              systemId: "msys_unk",
              versionId: "msv_unk_1",
              version: "1.0.0",
              name: "未知规范",
              description: "未映射字符串分类",
              category: "自定义历史分类",
              ownerId: "100001",
              ownerName: "林安",
              palette: ["#111111", "#222222", "#333333", "#444444"],
              markdownPath: unkPath,
              downloadedAt: "2026-11-18T00:00:00.000Z",
              sha256: sha,
              bytes: 12,
              removedFromPicker: false
            }
          },
          templates: {}
        },
        null,
        2
      ),
      "utf8"
    )

    let migrated: DesignMarketLocalStore
    const renameCheck = vi.spyOn(fs, "renameSync")
    try {
      migrated = new DesignMarketLocalStore(clientDir)
      expect(renameCheck).not.toHaveBeenCalled()
    } finally {
      renameCheck.mockRestore()
    }

    const state = migrated.getLocalState()
    const mobEntry = state.systems.find((s) => s.localId === mobLocalId)!
    expect(mobEntry).toMatchObject({
      category: "移动端应用",
      removedFromPicker: true,
      versionId: "msv_mob_1",
      sha256: sha
    })
    expect(state.systems.find((s) => s.localId === objLocalId)?.category).toBe("未分类")
    expect(state.systems.find((s) => s.localId === unkLocalId)?.category).toBe("自定义历史分类")

    const infos = migrated.listAllSystemInfos()
    expect(infos.find((s) => s.id === objLocalId)?.category).toBe("未分类")
    expect(infos.find((s) => s.id === unkLocalId)?.category).toBe("自定义历史分类")

    // Reusing an existing local system entry with a malformed disk category must sanitize both reuse paths
    const reuseTransport = {
      getSystemDetail: async () => ({
        system: {
          systemId: "msys_obj",
          name: "对象规范",
          description: "异常对象分类",
          category: "未分类",
          ownerId: "100001",
          ownerName: "林安",
          palette: ["#111111", "#222222", "#333333", "#444444"],
          status: "published",
          latestVersion: "1.0.0",
          latestVersionId: "msv_obj_1",
          highestPublishedVersion: "1.0.0",
          templateCount: 0,
          updatedAt: "2026-11-19T00:00:00.000Z",
          hasDraft: false,
          canEdit: false,
          canManageTemplates: false,
          canModerate: false
        },
        markdown: "# 对象规范",
        versions: [
          {
            versionId: "msv_obj_1",
            version: "1.0.0",
            changelog: "init",
            createdAt: "2026-11-19T00:00:00.000Z",
            createdById: "100001",
            createdByName: "林安",
            bytes: 12,
            sha256: sha,
            markdown: "# 对象规范",
            palette: ["#111111", "#222222", "#333333", "#444444"]
          }
        ],
        templates: [],
        draft: null,
        notices: []
      })
    } as unknown as DesignMarketHttpClient

    const actor: DesignMarketActor = { userId: "100001", userName: "林安" }
    const directReuse = await migrated.downloadSystemVersion({
      transport: reuseTransport,
      actor,
      systemId: "msys_obj",
      versionId: "msv_obj_1"
    })
    expect(directReuse).toMatchObject({
      success: true,
      reusedExisting: true,
      system: { category: "未分类" }
    })

    // Removing and re-downloading triggers the removedFromPicker=true reuse path and persists migration
    migrated.removeSystemFromPicker(objLocalId)
    const restoredReuse = await migrated.downloadSystemVersion({
      transport: reuseTransport,
      actor,
      systemId: "msys_obj",
      versionId: "msv_obj_1"
    })
    expect(restoredReuse).toMatchObject({
      success: true,
      reusedExisting: true,
      system: { category: "未分类", removedFromPicker: false }
    })

    const persisted = JSON.parse(fs.readFileSync(indexPath, "utf8"))
    expect(persisted.systems[mobLocalId].category).toBe("移动端应用")
    expect(persisted.systems[objLocalId].category).toEqual({ bad: true })
    expect(persisted.systems[unkLocalId].category).toBe("自定义历史分类")
  })
})

describe("DesignMarketLocalStore uninstall & cleanup safety", () => {
  it("uninstalls version-specifically, updates updateAvailable, cleans disk, revokes preview, and retries pending cleanup", async () => {
    const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
    const serverDir = makeTempDir("dm-uninstall-srv-")
    const localDir = makeTempDir("dm-uninstall-loc-")
    const pkgDir = makeTempDir("dm-uninstall-pkg-")

    const service = new DesignMarketService(serverDir, { seedDemo: false })
    const sysDraft = service.createSystemDraft(
      {
        name: "卸载测试系统",
        description: "desc",
        category: "中后台系统",
        markdown: "# 卸载测试系统 v1",
        version: "1.0.0"
      },
      owner
    )
    const sysPub1 = service.publishSystem(
      { systemId: sysDraft.system.systemId, expectedRevision: sysDraft.draft!.revision },
      owner
    )
    const sysDraft2 = service.saveSystemDraft(
      {
        systemId: sysPub1.system.systemId,
        expectedRevision: sysPub1.draft!.revision,
        name: "卸载测试系统",
        description: "desc",
        category: "中后台系统",
        markdown: "# 卸载测试系统 v2",
        palette: sysPub1.system.palette,
        version: "2.0.0",
        changelog: "v2"
      },
      owner
    )
    const sysPub2 = service.publishSystem(
      { systemId: sysPub1.system.systemId, expectedRevision: sysDraft2.draft!.revision },
      owner
    )

    const zip = makeZipBuffer({ "index.html": "<!doctype html><html><body><h1>Template</h1></body></html>" })
    const staged = service.stageTemplateBlob(zip, owner, "index.html")
    const tplDraft = service.createTemplateDraft(
      {
        systemId: sysPub1.system.systemId,
        name: "卸载测试模板",
        description: "tpl",
        scenario: "通用",
        minSystemVersion: "1.0.0",
        defaultEntryPath: "index.html",
        pages: staged.pages,
        filesCount: staged.filesCount,
        totalBytes: staged.totalBytes,
        framework: staged.framework,
        stagedBlobSha256: staged.sha256,
        coverDataUrl: buildFallbackTemplateCoverSvg("卸载测试模板", "HTML", "index.html"),
        version: "1.0.0"
      },
      owner
    )
    const tplPub = service.publishTemplate(
      { templateId: tplDraft.template.templateId, expectedRevision: tplDraft.draft!.revision },
      owner
    )

    const server = createDesignMarketHttpServer(service, (cred) => (cred === "tok" ? owner : null))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const addr = server.address() as AddressInfo
    const transport = new DesignMarketHttpClient(`http://127.0.0.1:${addr.port}`, () => "tok")
    const preview = new DesignTemplatePreview()
    const packages = new DesignTemplatePackages(pkgDir)

    try {
      const store = new DesignMarketLocalStore(localDir)
      const v1Id = sysPub1.versions.find((v) => v.version === "1.0.0")!.versionId
      const v2Id = sysPub2.versions.find((v) => v.version === "2.0.0")!.versionId
      await store.downloadSystemVersion({ transport, actor: owner, systemId: sysPub1.system.systemId, versionId: v1Id })
      await store.downloadSystemVersion({ transport, actor: owner, systemId: sysPub1.system.systemId, versionId: v2Id })
      await store.downloadTemplateVersion({ transport, actor: owner, templateId: tplPub.template.templateId })

      const localV1 = makeMarketSystemLocalId(sysPub1.system.systemId, v1Id)
      const localV2 = makeMarketSystemLocalId(sysPub1.system.systemId, v2Id)
      const localTpl = makeMarketTemplateLocalId(tplPub.template.templateId, tplPub.template.latestVersionId!)

      const sysMap = new Map([[sysPub2.system.systemId, sysPub2.system]])
      const tplMap = new Map([[tplPub.template.templateId, tplPub.template]])

      // When both v1.0.0 and v2.0.0 are active, even v1.0.0 reports updateAvailable=false
      const stateBoth = store.getLocalState({ systems: sysMap, templates: tplMap })
      expect(stateBoth.systems).toHaveLength(2)
      expect(stateBoth.systems.every((s) => !s.updateAvailable)).toBe(true)

      // Preview + package cleanup upon uninstallTemplate
      store.registerAllTemplatesInPackages(packages)
      const previewUrl = await preview.url(packages.read({ id: localTpl, entryPath: "index.html" }))
      expect((await fetch(previewUrl)).status).toBe(200)
      const tplEntryBefore = store.getLocalState().templates.find((t) => t.localId === localTpl)!
      const tplDiskDir = path.dirname(tplEntryBefore.rootDir)

      const tplUninstall = store.uninstallTemplate(localTpl)
      packages.unregisterMarket(localTpl)
      preview.revoke(localTpl)
      expect(tplUninstall.pendingDiskCleanup).toBeUndefined()
      expect(tplUninstall.state.templates).toHaveLength(0)
      expect(fs.existsSync(tplDiskDir)).toBe(false)
      expect(() => packages.read({ id: localTpl, entryPath: "index.html" })).toThrow()
      expect((await fetch(previewUrl)).status).toBe(404)

      // Uninstalling v2.0.0 deletes only v2.0.0, preserves v1.0.0 on disk, and re-enables updateAvailable on v1.0.0
      const v1Info = store.listAllSystemInfos().find((s) => s.id === localV1)!
      const v2Info = store.listAllSystemInfos().find((s) => s.id === localV2)!
      const v2DiskDir = path.dirname(v2Info.path)
      const unV2 = store.uninstallSystem(localV2)
      expect(unV2.pendingDiskCleanup).toBeUndefined()
      expect(fs.existsSync(v2DiskDir)).toBe(false)
      expect(fs.existsSync(v1Info.path)).toBe(true)
      expect(store.listAllSystemInfos().map((s) => s.id)).toEqual([localV1])

      const stateV1Only = store.getLocalState({ systems: sysMap, templates: tplMap })
      expect(stateV1Only.systems).toHaveLength(1)
      expect(stateV1Only.systems[0].updateAvailable).toBe(true)
      expect(stateV1Only.systems[0].latestMarketVersion).toBe("2.0.0")

      // Transient rm failure queues pendingCleanupDirs for localV1 ONLY;
      // uninstalling localV2 while localV1 is queued does NOT report pendingDiskCleanup=true for localV2
      await store.downloadSystemVersion({ transport, actor: owner, systemId: sysPub1.system.systemId, versionId: v2Id })
      const origRmSync = fs.rmSync.bind(fs)
      const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
        if (String(target).includes(localV1)) {
          throw new Error("EBUSY simulated")
        }
        return origRmSync(target, opts)
      })
      try {
        const pendingRes = store.uninstallSystem(localV1)
        expect(pendingRes.pendingDiskCleanup).toBe(true)
        expect(pendingRes.state.systems.map((s) => s.localId)).toEqual([localV2])
        expect(fs.existsSync(path.dirname(v1Info.path))).toBe(true)
        const rawIndex = JSON.parse(fs.readFileSync(path.join(localDir, "index.json"), "utf8"))
        expect(rawIndex.pendingCleanupDirs).toHaveLength(1)

        const cleanV2Res = store.uninstallSystem(localV2)
        expect(cleanV2Res.pendingDiskCleanup).toBeUndefined()
        expect(cleanV2Res.state.systems).toHaveLength(0)
        expect(store.listAllSystemInfos()).toHaveLength(0)
      } finally {
        rmSpy.mockRestore()
      }

      // Idempotent second call + store reload cleans pendingCleanupDirs
      const reloaded = new DesignMarketLocalStore(localDir)
      expect(fs.existsSync(path.dirname(v1Info.path))).toBe(false)
      const afterReloadIndex = JSON.parse(fs.readFileSync(path.join(localDir, "index.json"), "utf8"))
      expect(afterReloadIndex.pendingCleanupDirs).toBeUndefined()
      expect(reloaded.uninstallSystem(localV1)).toEqual({ state: { systems: [], templates: [] } })
    } finally {
      preview.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("refuses symlinked install directories or files outside managed root", async () => {
    const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
    const serverDir = makeTempDir("dm-sym-srv-")
    const localDir = makeTempDir("dm-sym-loc-")
    const outsideDir = makeTempDir("dm-sym-out-")
    fs.writeFileSync(path.join(outsideDir, "keep.txt"), "do not delete", "utf8")

    const service = new DesignMarketService(serverDir, { seedDemo: false })
    const draft = service.createSystemDraft(
      {
        name: "符号链接保护测试",
        description: "sym",
        category: "通用基础",
        markdown: "# Sym",
        version: "1.0.0"
      },
      owner
    )
    const pub = service.publishSystem(
      { systemId: draft.system.systemId, expectedRevision: draft.draft!.revision },
      owner
    )
    const server = createDesignMarketHttpServer(service, (cred) => (cred === "tok" ? owner : null))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const addr = server.address() as AddressInfo
    const transport = new DesignMarketHttpClient(`http://127.0.0.1:${addr.port}`, () => "tok")

    try {
      const store = new DesignMarketLocalStore(localDir)
      const dl = await store.downloadSystemVersion({
        transport,
        actor: owner,
        systemId: pub.system.systemId
      })
      const localId = dl.system!.localId
      const mdPath = store.listAllSystemInfos().find((s) => s.id === localId)!.path
      const installDir = path.dirname(mdPath)

      // 1) Replace DESIGN.md with symlink pointing outside
      fs.rmSync(mdPath, { force: true })
      fs.symlinkSync(path.join(outsideDir, "keep.txt"), mdPath)
      expect(() => store.uninstallSystem(localId)).toThrow(/禁止删除符号链接文件/)
      expect(fs.existsSync(path.join(outsideDir, "keep.txt"))).toBe(true)

      // 2) Replace entire managed install directory with symlink pointing outside
      fs.rmSync(installDir, { recursive: true, force: true })
      fs.symlinkSync(outsideDir, installDir, "dir")
      expect(() => store.uninstallSystem(localId)).toThrow(/禁止删除符号链接目录/)
      expect(fs.existsSync(path.join(outsideDir, "keep.txt"))).toBe(true)

      // 3) Replace managed <localDir>/systems root with a symlink pointing outside ->
      // both uninstallSystem and startup cleanupUnindexedInstalls must refuse without touching outsideDir
      const spoofedOutsideInstall = path.join(
        outsideDir,
        `${localId}-11111111-1111-1111-1111-111111111111`
      )
      fs.mkdirSync(spoofedOutsideInstall, { recursive: true })
      fs.writeFileSync(path.join(spoofedOutsideInstall, "DESIGN.md"), "outside", "utf8")
      const systemsRoot = path.join(localDir, "systems")
      fs.rmSync(systemsRoot, { recursive: true, force: true })
      fs.symlinkSync(outsideDir, systemsRoot, "dir")
      expect(() => store.uninstallSystem(localId)).toThrow(/受管根目录不可为符号链接/)
      new DesignMarketLocalStore(localDir)
      expect(fs.existsSync(path.join(outsideDir, "keep.txt"))).toBe(true)
      expect(fs.existsSync(path.join(spoofedOutsideInstall, "DESIGN.md"))).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("blocks uninstall during active in-flight download and prevents stale download commit after uninstall", async () => {
    const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
    const localDir = makeTempDir("dm-race-loc-")
    const store = new DesignMarketLocalStore(localDir)
    const content = Buffer.from("# Race Test", "utf8")
    const verId = "msv_race1"
    const sysId = "msys_race1"
    const localId = makeMarketSystemLocalId(sysId, verId)

    let streamPassThrough: PassThrough | null = null
    let detailPaused = false
    let releaseDetail: () => void = () => {}
    let holdDetail = false
    let progressStarted!: () => void
    const progressStartedPromise = new Promise<void>((r) => {
      progressStarted = r
    })

    const detailObj = {
      system: {
        systemId: sysId,
        name: "并发竞态规范",
        description: "race",
        category: "中后台系统" as const,
        ownerId: owner.userId,
        ownerName: owner.userName,
        palette: ["#111111", "#222222", "#333333", "#444444"] as [string, string, string, string],
        status: "published" as const,
        latestVersion: "1.0.0",
        latestVersionId: verId,
        highestPublishedVersion: "1.0.0",
        templateCount: 0,
        updatedAt: "2026-11-20T00:00:00.000Z",
        hasDraft: false,
        canEdit: false,
        canManageTemplates: false,
        canModerate: false
      },
      markdown: "# Race Test",
      versions: [
        {
          versionId: verId,
          version: "1.0.0",
          changelog: "init",
          createdAt: "2026-11-20T00:00:00.000Z",
          createdById: owner.userId,
          createdByName: owner.userName,
          bytes: content.byteLength,
          sha256: createHash("sha256").update(content).digest("hex"),
          markdown: "# Race Test",
          palette: ["#111111", "#222222", "#333333", "#444444"] as [string, string, string, string]
        }
      ],
      templates: [],
      draft: null,
      notices: []
    }

    const transport = {
      getSystemDetail: async () => {
        if (holdDetail) {
          holdDetail = false
          await new Promise<void>((resolve) => {
            releaseDetail = resolve
            detailPaused = true
          })
        }
        return detailObj
      },
      openDownloadStream: async () => {
        streamPassThrough = new PassThrough()
        streamPassThrough.write(content.subarray(0, 3))
        return {
          stream: streamPassThrough,
          expectedBytes: content.byteLength,
          expectedSha256: detailObj.versions[0].sha256,
          version: "1.0.0",
          versionId: verId
        }
      }
    } as unknown as DesignMarketHttpClient

    // Seed an existing copy so uninstall can run while a concurrent detail fetch targets the same localId
    const seedTransport = {
      getSystemDetail: async () => detailObj,
      openDownloadStream: async () => ({
        stream: Readable.from([content]),
        expectedBytes: content.byteLength,
        expectedSha256: detailObj.versions[0].sha256,
        version: "1.0.0",
        versionId: verId
      })
    } as unknown as DesignMarketHttpClient

    const seed1 = await store.downloadSystemVersion({
      transport: seedTransport,
      actor: owner,
      systemId: sysId,
      versionId: verId
    })
    expect(seed1.success).toBe(true)

    // Part 1: Pre-inFlight detail fetch race -> uninstall bumps epoch, so download aborts without resurrecting
    holdDetail = true
    const raceDownload = store.downloadSystemVersion({
      transport,
      actor: owner,
      systemId: sysId,
      versionId: verId
    })
    while (!detailPaused) {
      await new Promise((r) => setTimeout(r, 5))
    }
    store.uninstallSystem(localId)
    releaseDetail()
    const raceResult = await raceDownload
    expect(raceResult.success).toBe(false)
    expect(raceResult.error).toContain("卸载")
    expect(store.getLocalState().systems).toHaveLength(0)

    // Part 2: Re-seed -> corrupt file -> active stream download running on same localId blocks uninstall
    const seed2 = await store.downloadSystemVersion({
      transport: seedTransport,
      actor: owner,
      systemId: sysId,
      versionId: verId
    })
    expect(seed2.success).toBe(true)
    const seededInfo = store.listAllSystemInfos().find((s) => s.id === localId)!
    // Remove valid file so downloadSystemVersion does NOT short-circuit reuse and opens the stream
    fs.rmSync(seededInfo.path, { force: true })
    const inFlightDl = store.downloadSystemVersion({
      transport,
      actor: owner,
      systemId: sysId,
      versionId: verId,
      onProgress: (evt) => {
        if (evt.phase === "downloading" && evt.receivedBytes > 0) progressStarted()
      }
    })
    await progressStartedPromise
    expect(() => store.uninstallSystem(localId)).toThrow(/正在下载中/)
    streamPassThrough!.end(content.subarray(3))
    const dlDone = await inFlightDl
    expect(dlDone.success).toBe(true)
  })
})
