import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import AdmZip from "adm-zip"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DesignMarketActor } from "../../shared/design-market"
import { createDesignMarketHttpServer, DesignMarketHttpClient } from "../services/design/market-http"
import {
  DesignMarketLocalStore,
  makeMarketSystemLocalId,
  makeMarketTemplateLocalId
} from "../services/design/market-local-store"
import { DesignMarketService, MarketServiceError } from "../services/design/market-service"
import { buildFallbackTemplateCoverSvg } from "../services/design/market-validation"
import { DesignSystemLibrary } from "../services/design/system-library"
import { DesignTemplatePackages } from "../services/design/template-packages"
import { DesignTemplatePreview } from "../services/design/template-preview"

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>()
}))

vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => unknown) => mocks.handlers.set(name, fn)
  },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: {
    fromWebContents: () => null,
    getAllWindows: () => []
  }
}))

import { registerDesignMarketHandlers } from "./design-market"

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  mocks.handlers.clear()
  for (const fn of cleanups.splice(0)) {
    await fn()
  }
  for (const dir of tempDirs.splice(0)) {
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

describe("registerDesignMarketHandlers uninstall & delete IPC", () => {
  it("keeps relocation busy until all downloads, including a rejected one, settle", async () => {
    const dir = makeTempDir("dm-ipc-busy-")
    const store = new DesignMarketLocalStore(path.join(dir, "market"))
    const busy = registerDesignMarketHandlers({
      localStore: store,
      systemLibrary: () => new DesignSystemLibrary(path.join(dir, "systems")),
      readLocalSystem: () => ({ error: "missing" }),
      templatePackages: new DesignTemplatePackages(path.join(dir, "packages")),
      templatePreview: new DesignTemplatePreview(),
      transport: new DesignMarketHttpClient("http://127.0.0.1", () => "test"),
      getActor: () => null
    })
    let cancelSystem!: () => void
    let finishTemplate!: () => void
    vi.spyOn(store, "downloadSystemVersion").mockImplementationOnce(
      () => new Promise((_resolve, reject) => { cancelSystem = () => reject(new Error("cancelled")) })
    )
    vi.spyOn(store, "downloadTemplateVersion").mockImplementationOnce(
      () => new Promise((resolve) => { finishTemplate = () => resolve({ success: true }) })
    )
    expect(busy()).toBe(false)
    const system = mocks.handlers.get("design-market:download-system")!({}, "system")
    const template = mocks.handlers.get("design-market:download-template")!({}, "template")
    expect(busy()).toBe(true)
    cancelSystem()
    await expect(system).resolves.toEqual({ success: false, error: "cancelled" })
    expect(busy()).toBe(true)
    finishTemplate()
    await expect(template).resolves.toEqual({ success: true })
    expect(busy()).toBe(false)
  })

  it("cleans store, template packages, preview token and notifies listeners on uninstall", async () => {
    const actor: DesignMarketActor = { userId: "100001", userName: "林安" }

    const serverDir = makeTempDir("dm-ipc-srv-")
    const localDir = makeTempDir("dm-ipc-loc-")
    const sysLibDir = makeTempDir("dm-ipc-syslib-")
    const pkgDir = makeTempDir("dm-ipc-pkg-")

    const service = new DesignMarketService(serverDir, { seedDemo: false })
    const sysDraft = service.createSystemDraft(
      {
        name: "IPC 测试系统",
        description: "IPC uninstall test",
        category: "中后台系统",
        markdown: "# IPC 测试系统",
        version: "1.0.0"
      },
      actor
    )
    const sysPub = service.publishSystem(
      { systemId: sysDraft.system.systemId, expectedRevision: sysDraft.draft!.revision },
      actor
    )
    const zipBuf = makeZipBuffer({
      "index.html": "<!doctype html><html><body><h1>IPC 模板</h1></body></html>"
    })
    const staged = service.stageTemplateBlob(zipBuf, actor, "index.html")
    const tplDraft = service.createTemplateDraft(
      {
        systemId: sysPub.system.systemId,
        name: "IPC 测试模板",
        description: "IPC template",
        scenario: "通用",
        minSystemVersion: "1.0.0",
        defaultEntryPath: "index.html",
        pages: staged.pages,
        filesCount: staged.filesCount,
        totalBytes: staged.totalBytes,
        framework: staged.framework,
        stagedBlobSha256: staged.sha256,
        coverDataUrl: buildFallbackTemplateCoverSvg("IPC 测试模板", "HTML", "index.html"),
        version: "1.0.0"
      },
      actor
    )
    const tplPub = service.publishTemplate(
      { templateId: tplDraft.template.templateId, expectedRevision: tplDraft.draft!.revision },
      actor
    )

    const httpServer = createDesignMarketHttpServer(service, (cred) => (cred === "tok" ? actor : null))
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
    cleanups.push(() => new Promise<void>((resolve) => httpServer.close(() => resolve())))
    const addr = httpServer.address()
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address")
    const transport = new DesignMarketHttpClient(`http://127.0.0.1:${addr.port}`, () => "tok")

    const localStore = new DesignMarketLocalStore(localDir)
    const library = new DesignSystemLibrary(sysLibDir)
    const templatePackages = new DesignTemplatePackages(pkgDir)
    const templatePreview = new DesignTemplatePreview()
    cleanups.push(() => templatePreview.close())

    const dl = await localStore.downloadTemplateVersion({
      transport,
      actor,
      templateId: tplPub.template.templateId
    })
    expect(dl.success).toBe(true)
    const localSysId = makeMarketSystemLocalId(sysPub.system.systemId, sysPub.system.latestVersionId!)
    const localTplId = makeMarketTemplateLocalId(tplPub.template.templateId, tplPub.template.latestVersionId!)

    // Register preview & market package just like previewDownloadedTemplate + listSelectableTemplateInfos
    localStore.registerAllTemplatesInPackages(templatePackages)
    const pkg = templatePackages.read({ id: localTplId, entryPath: "index.html" })
    const previewUrl = await templatePreview.url(pkg)
    expect((await fetch(previewUrl)).status).toBe(200)

    const unregisterSpy = vi.spyOn(templatePackages, "unregisterMarket")
    const revokeSpy = vi.spyOn(templatePreview, "revoke")
    const onLocalAssetsChanged = vi.fn()
    const deleteSysSpy = vi.spyOn(transport, "deleteSystem")
    const deleteTplSpy = vi.spyOn(transport, "deleteTemplate")

    registerDesignMarketHandlers({
      localStore,
      systemLibrary: () => library,
      readLocalSystem: (id) => ({ error: `not found: ${id}` }),
      templatePackages,
      templatePreview,
      onLocalAssetsChanged,
      transport,
      getActor: () => actor
    })

    const uninstallTplHandler = mocks.handlers.get("design-market:uninstall-template")!
    const tplRes = (await uninstallTplHandler({}, localTplId)) as {
      success: boolean
      data?: { state: { templates: unknown[] } }
    }
    expect(tplRes.success).toBe(true)
    expect(tplRes.data?.state.templates).toHaveLength(0)
    expect(unregisterSpy).toHaveBeenCalledWith(localTplId)
    expect(revokeSpy).toHaveBeenCalledWith(localTplId)
    expect(onLocalAssetsChanged).toHaveBeenCalledTimes(1)
    expect(() => templatePackages.read({ id: localTplId, entryPath: "index.html" })).toThrow()
    expect((await fetch(previewUrl)).status).toBe(404)

    const uninstallSysHandler = mocks.handlers.get("design-market:uninstall-system")!
    const sysRes = (await uninstallSysHandler({}, localSysId)) as {
      success: boolean
      data?: { state: { systems: unknown[] } }
    }
    expect(sysRes.success).toBe(true)
    expect(sysRes.data?.state.systems).toHaveLength(0)
    expect(onLocalAssetsChanged).toHaveBeenCalledTimes(2)

    const deleteSysHandler = mocks.handlers.get("design-market:delete-system")!
    const deleteTplHandler = mocks.handlers.get("design-market:delete-template")!

    // Deleting parent system before deleting child template returns VALIDATION error cleanly
    const blockedDelete = (await deleteSysHandler({}, sysPub.system.systemId)) as {
      success: boolean
      code?: string
      error?: string
    }
    expect(blockedDelete.success).toBe(false)
    expect(blockedDelete.code).toBe("VALIDATION")
    expect(deleteSysSpy).toHaveBeenCalledWith(sysPub.system.systemId, actor)

    // Delete child template then parent system
    const delTplRes = (await deleteTplHandler({}, tplPub.template.templateId)) as { success: boolean }
    expect(delTplRes.success).toBe(true)
    expect(deleteTplSpy).toHaveBeenCalledWith(tplPub.template.templateId, actor)

    const delSysRes = (await deleteSysHandler({}, sysPub.system.systemId)) as { success: boolean }
    expect(delSysRes.success).toBe(true)

    // Mocked transport throwing MarketServiceError maps cleanly to action error
    const errSpy = vi.spyOn(transport, "deleteSystem").mockRejectedValueOnce(
      new MarketServiceError(403, "FORBIDDEN", "只有上传者可删除")
    )
    const errRes = (await deleteSysHandler({}, "msys_forbidden")) as {
      success: boolean
      code?: string
      error?: string
    }
    expect(errRes).toEqual({
      success: false,
      code: "FORBIDDEN",
      error: "只有上传者可删除",
      conflictRevision: undefined
    })
    errSpy.mockRestore()
  })

  it("defers invoking lazy localStore factory until a market IPC handler runs", async () => {
    const root = makeTempDir("design-market-lazy-")
    const preview = new DesignTemplatePreview()
    cleanups.push(() => preview.close())
    let localStoreInstance: DesignMarketLocalStore | null = null
    const localStoreFactory = vi.fn(() => (localStoreInstance ??= new DesignMarketLocalStore(path.join(root, "store"))))
    const library = new DesignSystemLibrary(path.join(root, "systems"))
    const packages = new DesignTemplatePackages(path.join(root, "packages"))

    registerDesignMarketHandlers({
      localStore: localStoreFactory,
      systemLibrary: () => library,
      readLocalSystem: (id) => ({ error: `not found: ${id}` }),
      templatePackages: packages,
      templatePreview: preview,
      transport: new DesignMarketHttpClient("http://127.0.0.1:0", () => null),
      getActor: () => null
    })

    expect(localStoreFactory).not.toHaveBeenCalled()
    const listDownloaded = mocks.handlers.get("design-market:list-downloaded")!
    const state = (await listDownloaded()) as { systems: unknown[]; templates: unknown[] }
    expect(localStoreFactory).toHaveBeenCalledTimes(1)
    expect(state.systems).toEqual([])
    expect(state.templates).toEqual([])
  })
})
