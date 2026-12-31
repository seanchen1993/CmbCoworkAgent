import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "fs"
import { tmpdir } from "os"
import { dirname, join, resolve } from "path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  readAuthorizedRendererFile,
  revokeRendererPickerGrants
} from "../services/renderer-file-read-auth"
import { DesignSessionWorkspaces } from "../services/design/session-workspace"

const { openDialog, openPath, mammothLoaded } = vi.hoisted(() => ({
  mammothLoaded: vi.fn(),
  openDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
  openPath: vi.fn(async () => "")
}))

const failingIndexWrite = vi.hoisted(() => ({ path: "", domainWorkspace: "" }))
const trackedProductEvent = vi.hoisted(() => vi.fn())
const domainIndexReads = vi.hoisted(() => vi.fn())
vi.mock("../services/event-reporter", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/event-reporter")>(),
  trackEvent: trackedProductEvent
}))
vi.mock("fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("fs/promises")>()
  return {
    ...fs,
    readFile: (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith("/index.json")) domainIndexReads(String(args[0]))
      return fs.readFile(...args)
    },
    writeFile: (...args: Parameters<typeof fs.writeFile>) => {
      if (failingIndexWrite.domainWorkspace && String(args[0]).startsWith(failingIndexWrite.domainWorkspace) && String(args[0]).endsWith("index.json")) {
        return Promise.reject(Object.assign(new Error("domain index write denied"), { code: "EACCES" }))
      }
      if (failingIndexWrite.path && String(args[0]).startsWith(failingIndexWrite.path + ".")) {
        return Promise.reject(new Error("index write failed"))
      }
      return fs.writeFile(...args)
    }
  }
})

vi.mock("mammoth", async importOriginal => {
  mammothLoaded()
  return importOriginal<typeof import("mammoth")>()
})

vi.mock("electron", () => ({
  app: {
    getPath: () => tmpdir(),
    getName: () => "cmb-test",
    getVersion: () => "0.0.0"
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: openDialog },
  shell: { openPath },
  ipcMain: { handle: () => undefined }
}))

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const fakeIpcMain = {
  handle: (channel: string, handler: Handler) => handlers.set(channel, handler)
}

const previousHome = process.env.HOME
const previousUserProfile = process.env.USERPROFILE
let tempHome = ""
let requirements: typeof import("./requirements")

beforeAll(async () => {
  tempHome = mkdtempSync(join(tmpdir(), "cmb-requirements-test-"))
  process.env.HOME = tempHome
  process.env.USERPROFILE = tempHome
  requirements = await import("./requirements")
  requirements.registerRequirementHandlers(fakeIpcMain as never)
  expect(mammothLoaded).not.toHaveBeenCalled()
})

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = previousUserProfile
  if (tempHome && existsSync(tempHome)) rmSync(tempHome, { recursive: true, force: true })
})

describe("requirement domain index", () => {
  it("writes the current IT group for a 2.0 troop selection", async () => {
    const workDir = join(tempHome, "it-group-index-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const remove = handlers.get("requirements:delete")!
    const domain = { id: "current-group-id", type: "IT_GROUP", name: "当前技改组" }
    const created = (await create(null, {
      systemId: "100024",
      domainSelection: { domain, epicRequirementCode: "IT992391-E27" },
      title: "2.0技改专题索引",
      workDir,
      source: { type: "text", fileName: "" }
    })) as {
      success: boolean
      error?: string
      requirement?: { reqId: string; requirementPath: string }
    }
    expect(created.success, created.error).toBe(true)
    expect(trackedProductEvent).toHaveBeenCalledWith("product.requirement.created", "product", expect.objectContaining({ requirementId: created.requirement?.reqId, creationEntry: "local" }))
    expect(
      JSON.parse(readFileSync(join(created.requirement!.requirementPath, "index.json"), "utf-8"))
    ).toEqual({
      domain: { id: "current-group-id", type: "IT_GROUP" },
      epicRequirementCode: "IT992391-E27"
    })
    await remove(null, created.requirement!.reqId)
  })
  it.each(["write failure", "unmapped troop"])("creates the requirement even if the optional domain index cannot be saved: %s", async (scenario) => {
    const workDir = join(tempHome, `optional-domain-index-${scenario}`)
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const remove = handlers.get("requirements:delete")!
    const domain = scenario === "write failure"
      ? { id: "login-org", type: "IT_GROUP", name: "当前机构" }
      : { id: "troop-id", type: "TROOP", name: "2.0机构" }
    if (scenario === "write failure") failingIndexWrite.domainWorkspace = workDir
    try {
      const created = (await create(null, {
        systemId: "troop-id", domainSelection: { domain, epicRequirementCode: "IT-E27" },
        title: "允许缺少专题索引", workDir, source: { type: "text", fileName: "" }
      })) as { success: boolean; error?: string; requirement?: { reqId: string; requirementPath: string; systemId: string } }
      expect(created.success, created.error).toBe(true)
      expect(created.requirement?.systemId).toBe("troop-id")
      expect(existsSync(join(created.requirement!.requirementPath, "index.json"))).toBe(false)
      expect(existsSync(join(created.requirement!.requirementPath, "prd"))).toBe(true)
      await remove(null, created.requirement!.reqId)
    } finally {
      failingIndexWrite.domainWorkspace = ""
    }
  })
  it("updates the workspace index when the system or topic changes", async () => {
    const workDir = join(tempHome, "domain-index-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const updateSystem = handlers.get("requirements:update-system")!
    const remove = handlers.get("requirements:delete")!
    const domain = { id: "DP202212210012", type: "DIGITAL_PRODUCT", name: "市场W+" }
    const created = (await create(null, {
      systemId: domain.id,
      domainSelection: { domain, epicRequirementCode: "E2604-0058", epicRequirementTitle: "专题甲" },
      title: "系统专题索引",
      workDir,
      source: { type: "text", fileName: "" }
    })) as { success: boolean; error?: string; requirement?: { reqId: string; requirementPath: string; epicRequirementCode?: string; epicRequirementTitle?: string } }
    expect(created.success, created.error).toBe(true)
    expect(created.requirement?.epicRequirementCode).toBeUndefined()
    expect(created.requirement?.epicRequirementTitle).toBeUndefined()
    const indexPath = join(created.requirement!.requirementPath, "index.json")
    expect(JSON.parse(readFileSync(indexPath, "utf-8"))).toEqual({ domain, epicRequirementCode: "E2604-0058", epicRequirementTitle: "专题甲" })
    const list = handlers.get("requirements:list")!
    domainIndexReads.mockClear()
    const legacy = await list(null, []) as Array<{ reqId: string; epicRequirementCode?: string; epicRequirementTitle?: string }>
    expect(legacy.find(item => item.reqId === created.requirement!.reqId)).toMatchObject({ epicRequirementCode: "E2604-0058", epicRequirementTitle: "专题甲" })
    expect(domainIndexReads).toHaveBeenCalledWith(indexPath)
    domainIndexReads.mockClear()
    const normal = await list(null, [created.requirement!.reqId]) as typeof legacy
    expect(normal.find(item => item.reqId === created.requirement!.reqId)?.epicRequirementCode).toBeUndefined()
    await list(null)
    expect(domainIndexReads).not.toHaveBeenCalledWith(indexPath)


    const changedTopic = (await updateSystem(null, {
      reqId: created.requirement!.reqId,
      systemId: domain.id,
      domainSelection: { domain, epicRequirementCode: "E2604-0060" }
    })) as { success: boolean; error?: string }
    expect(changedTopic.success, changedTopic.error).toBe(true)
    expect(JSON.parse(readFileSync(indexPath, "utf-8"))).toEqual({ domain, epicRequirementCode: "E2604-0060" })

    failingIndexWrite.domainWorkspace = workDir
    try {
      const changed = await updateSystem(null, { reqId: created.requirement!.reqId, systemId: "system-b", domainSelection: { domain: { id: "system-b", type: "DIGITAL_PRODUCT", name: "B" }, epicRequirementCode: "TOPIC-B" } }) as { success: boolean; requirement: { systemId: string; epicRequirementCode?: string } }
      expect(changed.success).toBe(true)
      expect(changed.requirement.systemId).toBe("system-b")
      expect(changed.requirement.epicRequirementCode).toBeUndefined()
      expect(JSON.parse(readFileSync(indexPath, "utf-8")).epicRequirementCode).toBe("E2604-0060")
      const ordinary = await list(null, [created.requirement!.reqId]) as typeof legacy
      expect(ordinary.find(item => item.reqId === created.requirement!.reqId)?.epicRequirementCode).toBeUndefined()
    } finally { failingIndexWrite.domainWorkspace = "" }

    const changedSystem = (await updateSystem(null, {
      reqId: created.requirement!.reqId,
      systemId: "custom-system"
    })) as { success: boolean; error?: string }
    expect(changedSystem.success, changedSystem.error).toBe(true)
    expect(existsSync(indexPath)).toBe(false)
    writeFileSync(indexPath, '{"userData":true}\n')
    const changedAgain = (await updateSystem(null, {
      reqId: created.requirement!.reqId,
      systemId: "another-custom-system"
    })) as { success: boolean; error?: string }
    expect(changedAgain.success, changedAgain.error).toBe(true)
    expect(readFileSync(indexPath, "utf-8")).toBe('{"userData":true}\n')

    const conflictingSelection = (await updateSystem(null, {
      reqId: created.requirement!.reqId,
      systemId: domain.id,
      domainSelection: { domain }
    })) as { success: boolean; error?: string }
    expect(conflictingSelection.success).toBe(true)
    expect(readFileSync(indexPath, "utf-8")).toBe('{"userData":true}\n')
    await remove(null, created.requirement!.reqId)
  })
})

describe("requirement source preview", () => {
  it("removes unreferenced PRD assets when saving Markdown", async () => {
    const workDir = join(tempHome, "asset-cleanup-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const savePrdFile = handlers.get("requirements:save-prd-file")!
    const remove = handlers.get("requirements:delete")!
    const created = (await create(null, {
      systemId: "system-assets",
      title: "附件清理",
      workDir,
      source: { type: "text", fileName: "" }
    })) as {
      success: boolean
      requirement: { reqId: string; requirementPath: string }
    }
    expect(created.success).toBe(true)

    const prdDir = join(created.requirement.requirementPath, "prd")
    const assetsDir = join(prdDir, "assets")
    mkdirSync(assetsDir)
    writeFileSync(join(prdDir, "main.md"), "![保留](assets/keep.png)\n![删除](assets/remove.png)")
    writeFileSync(join(prdDir, "shared.md"), "[共享附件](ASSETS\\SHARED.HTML)")
    writeFileSync(join(assetsDir, "keep.png"), "keep")
    writeFileSync(join(assetsDir, "remove.png"), "remove")
    writeFileSync(join(assetsDir, "shared.html"), "shared")

    const result = (await savePrdFile(null, {
      reqId: created.requirement.reqId,
      filePath: "main.md",
      content: "![保留](assets/keep.png)"
    })) as { success: boolean; error?: string }

    expect(result.success, result.error).toBe(true)
    expect(existsSync(join(assetsDir, "keep.png"))).toBe(true)
    expect(existsSync(join(assetsDir, "shared.html"))).toBe(true)
    expect(existsSync(join(assetsDir, "remove.png"))).toBe(false)
    await remove(null, created.requirement.reqId)
  })

  it("keeps an uploaded HTML prototype at its original path", async () => {
    const source = join(tempHome, "external-prototype.html")
    writeFileSync(source, "<!doctype html><title>Prototype</title>", "utf-8")
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [source] })

    const importHtml = handlers.get("requirements:import-html")!
    const result = (await importHtml(null, {
      requirementId: "req-external-html",
      title: "外部 HTML"
    })) as { success: boolean; htmlFile?: string }

    expect(result).toEqual({ success: true, htmlFile: source })
    expect(
      existsSync(
        join(tempHome, ".cmbcoworkagent", "requirements", "imported-html", "req-external-html")
      )
    ).toBe(false)
  })

  it("stores background links in one markdown file under source", async () => {
    const workDir = join(tempHome, "link-requirement-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const getSourcePreview = handlers.get("requirements:get-source-preview")!
    const remove = handlers.get("requirements:delete")!
    const url = "https://example.com/requirements/online-source"
    const backgroundUrl = "https://example.com/background/context"
    const anotherBackgroundUrl = "https://example.com/background/research"

    const created = (await create(null, {
      systemId: "system-link",
      title: "线上需求",
      workDir,
      source: {
        type: "link",
        fileName: "",
        url,
        backgroundUrls: [backgroundUrl, anotherBackgroundUrl]
      }
    })) as {
      success: boolean
      requirement?: {
        reqId: string
        requirementPath: string
        coreFilesMissing: boolean
        source: { fileName: string; url?: string | null; backgroundUrls?: string[] }
      }
      error?: string
    }

    expect(created.success, created.error).toBe(true)
    expect(created.requirement?.source).toMatchObject({
      fileName: "",
      url,
      backgroundUrls: [backgroundUrl, anotherBackgroundUrl]
    })
    expect(created.requirement?.coreFilesMissing).toBe(false)
    const backgroundLinksPath = join(
      created.requirement!.requirementPath,
      "source",
      "background-links.md"
    )
    expect(readFileSync(backgroundLinksPath, "utf-8")).toBe(
      `# 线上背景资料\n\n1. ${backgroundUrl}\n2. ${anotherBackgroundUrl}\n`
    )
    expect(existsSync(join(created.requirement!.requirementPath, "source-preview.md"))).toBe(false)

    const preview = (await getSourcePreview(null, created.requirement!.reqId)) as {
      success: boolean
      content?: string
      error?: string
    }
    expect(preview.success, preview.error).toBe(true)
    expect(preview.content).toBe(url)
    expect(existsSync(join(created.requirement!.requirementPath, "source-preview.md"))).toBe(false)
    await remove(null, created.requirement!.reqId)
  })

  it("extracts uploaded DOCX content and returns it from history", async () => {
    const sourcePath = resolve("node_modules/mammoth/test/test-data/simple-list.docx")
    const workDir = join(tempHome, "requirement-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")
    const getWorkDir = handlers.get("requirements:get-work-dir")
    const list = handlers.get("requirements:list")
    const getSourcePreview = handlers.get("requirements:get-source-preview")
    const deleteRequirement = handlers.get("requirements:delete")
    const openWorkDir = handlers.get("requirements:open-work-dir")
    const syncManifest = handlers.get("requirements:sync-manifest")
    expect(create).toBeTypeOf("function")
    expect(getWorkDir).toBeTypeOf("function")
    expect(list).toBeTypeOf("function")
    expect(getSourcePreview).toBeTypeOf("function")
    expect(deleteRequirement).toBeTypeOf("function")
    expect(openWorkDir).toBeTypeOf("function")
    expect(syncManifest).toBeTypeOf("function")
    expect(handlers.has("requirements:get-token")).toBe(false)
    expect(handlers.has("requirements:save-token")).toBe(false)

    const created = (await create!(null, {
      systemId: "system-a",
      title: "DOCX 需求",
      workDir,
      source: {
        type: "file",
        fileName: "requirement.docx",
        sourcePath,
        attachments: [
          {
            fileName: "reference.txt",
            bytes: new TextEncoder().encode("supporting material").buffer
          }
        ]
      }
    })) as {
      success: boolean
      requirement?: {
        reqId: string
        requirementPath: string
      }
      error?: string
    }

    expect(created.success, created.error).toBe(true)
    expect(created.requirement?.requirementPath).toMatch(
      new RegExp(`^${join(workDir, "requirements", "req-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    )
    expect(await getWorkDir!(null)).toBe(workDir)

    const indexPath = join(tempHome, ".cmbcoworkagent", "requirements", "index.json")
    const settingsPath = join(tempHome, ".cmbcoworkagent", "requirements", "settings.json")
    const indexBeforeMigration = JSON.parse(readFileSync(indexPath, "utf-8")) as {
      list: unknown[]
    }
    writeFileSync(indexPath, JSON.stringify({ list: indexBeforeMigration.list }), "utf-8")
    writeFileSync(settingsPath, JSON.stringify({ lastWorkDir: workDir }), "utf-8")
    expect(await getWorkDir!(null)).toBe(workDir)
    expect(existsSync(settingsPath)).toBe(false)
    expect(JSON.parse(readFileSync(indexPath, "utf-8"))).toMatchObject({ lastWorkDir: workDir })

    const archivedSourcePath = join(
      created.requirement!.requirementPath,
      "source",
      "requirement.docx"
    )
    const archivedAttachmentPath = join(
      created.requirement!.requirementPath,
      "source",
      "reference.txt"
    )
    expect(readFileSync(archivedAttachmentPath, "utf-8")).toBe("supporting material")
    const cachedPreviewPath = join(created.requirement!.requirementPath, "source-preview.md")
    expect(readFileSync(cachedPreviewPath, "utf-8")).toContain("- Apple")
    const prdDir = join(created.requirement!.requirementPath, "prd")
    expect(readdirSync(prdDir)).toEqual([])

    const sourcePreview = (await getSourcePreview!(null, created.requirement!.reqId)) as {
      success: boolean
      content?: string
      error?: string
    }
    expect(sourcePreview.success, sourcePreview.error).toBe(true)
    expect(sourcePreview.content).toContain("- Apple")
    expect(sourcePreview.content).toContain("- Banana")

    const syncResult = (await syncManifest!(null, {
      reqId: created.requirement!.reqId,
      manifest: {
        prd: {
          name: "DOCX 需求",
          status: "published",
          description: "提供基础待办管理与提醒能力",
          file: "pr-doc.md",
          prDetailUrl: "https://www.baidu.com",
          extraField: "ignored"
        },
        functions: [
          {
            fr: "FR1",
            name: "模块中文",
            description: "模块解释",
            file: "fr-1-doc.md",
            keywords: ["记事本", "文件"]
          },
          {
            fr: "FR2",
            name: "第二模块",
            description: "第二个模块",
            file: "fr-2-doc.md",
            keywords: ["提醒", 1]
          }
        ],
        schema_version: "1.0"
      }
    })) as { success: boolean; error?: string }
    expect(syncResult.success, syncResult.error).toBe(true)

    const history = (await list!(null)) as Array<{
      requirementPath: string
      coreFilesMissing: boolean
      prdManifest: {
        prd: {
          name: string
          status: string
          description: string
          file: string
          prDetailUrl?: string
        }
        functions: Array<{
          fr: string
          name: string
          description: string
          file: string
          keywords: string[]
        }>
      }
    }>
    expect(history).toHaveLength(1)
    expect(history[0].requirementPath).toBe(created.requirement?.requirementPath)
    expect(history[0].coreFilesMissing).toBe(false)
    expect(history[0].prdManifest).toEqual({
      prd: {
        name: "DOCX 需求",
        status: "published",
        description: "提供基础待办管理与提醒能力",
        file: "pr-doc.md",
        prDetailUrl: "https://www.baidu.com",
        needDesign: "",
        htmlFile: "",
        htmlId: ""
      },
      functions: [
        {
          fr: "FR1",
          name: "模块中文",
          description: "模块解释",
          file: "fr-1-doc.md",
          keywords: ["记事本", "文件"],
          htmlFile: "",
          htmlId: "",
          needDesign: ""
        },
        {
          fr: "FR2",
          name: "第二模块",
          description: "第二个模块",
          file: "fr-2-doc.md",
          keywords: [],
          htmlFile: "",
          htmlId: "",
          needDesign: ""
        }
      ]
    })
    expect(history[0]).not.toHaveProperty("workspacePath")
    expect(history[0]).not.toHaveProperty("sourcePath")
    expect(history[0]).not.toHaveProperty("sourcePreview")
    expect(history[0]).not.toHaveProperty("prdPath")
    expect(history[0]).not.toHaveProperty("prdVersion")
    expect(history[0]).not.toHaveProperty("prdPublished")
    expect(history[0]).not.toHaveProperty("prdPreviewPath")
    expect(history[0]).not.toHaveProperty("prdPreviewFileName")
    expect(history[0]).not.toHaveProperty("prdPreview")
    expect(history[0]).not.toHaveProperty("moduleCount")
    expect(history[0]).not.toHaveProperty("modules")
    expect(history[0]).not.toHaveProperty("status")
    expect(history[0]).not.toHaveProperty("prdGenerated")

    const index = JSON.parse(readFileSync(indexPath, "utf-8")) as {
      list: Array<{
        requirementPath?: string
        prdManifest?: unknown
        status?: unknown
        prdGenerated?: unknown
        prdVersion?: string | null
        prdPublished?: boolean
        prdManifestSynced?: boolean
      }>
    }
    expect(index.list[0].requirementPath).toBe(created.requirement?.requirementPath)
    expect(index.list[0].prdManifest).toEqual(history[0].prdManifest)
    expect(index.list[0]).not.toHaveProperty("workDir")
    expect(index.list[0]).not.toHaveProperty("prdVersion")
    expect(index.list[0]).not.toHaveProperty("prdPublished")
    expect(index.list[0]).not.toHaveProperty("prdManifestSynced")
    expect(index.list[0]).not.toHaveProperty("status")
    expect(index.list[0]).not.toHaveProperty("prdGenerated")

    expect(JSON.parse(readFileSync(indexPath, "utf-8"))).not.toHaveProperty("token")

    writeFileSync(
      indexPath,
      JSON.stringify({
        list: [
          {
            ...index.list[0],
            status: "normalized",
            prdGenerated: true,
            prdVersion: "v1.0"
          }
        ]
      }),
      "utf-8"
    )
    rmSync(join(prdDir, "prd-manifest.json"), { force: true })
    const historyWithoutDiskManifest = (await list!(null)) as Array<{
      prdManifest: {
        prd: { status: string }
        functions: Array<{ fr: string }>
      }
    }>
    expect(historyWithoutDiskManifest[0].prdManifest.prd.status).toBe("published")
    expect(historyWithoutDiskManifest[0].prdManifest.functions[0].fr).toBe("FR1")
    const migratedIndex = JSON.parse(readFileSync(indexPath, "utf-8")) as {
      list: Array<Record<string, unknown>>
    }
    expect(migratedIndex.list[0]).not.toHaveProperty("prdVersion")
    expect(migratedIndex.list[0]).not.toHaveProperty("status")
    expect(migratedIndex.list[0]).not.toHaveProperty("prdGenerated")

    const opened = (await openWorkDir!(null, created.requirement!.reqId)) as {
      success: boolean
      error?: string
    }
    expect(opened.success, opened.error).toBe(true)
    expect(openPath).toHaveBeenCalledWith(created.requirement!.requirementPath)

    rmSync(archivedSourcePath)
    const missingCoreFileHistory = (await list!(null)) as Array<{
      coreFilesMissing: boolean
      coreFilesMissingReason: string | null
    }>
    expect(missingCoreFileHistory[0].coreFilesMissing).toBe(true)
    expect(missingCoreFileHistory[0].coreFilesMissingReason).toContain("原始需求文件")

    rmSync(created.requirement!.requirementPath, { recursive: true, force: true })
    const folderDeletedHistory = (await list!(null)) as Array<{
      workspaceMissing: boolean
    }>
    expect(folderDeletedHistory[0].workspaceMissing).toBe(true)

    const missingFolderOpen = (await openWorkDir!(null, created.requirement!.reqId)) as {
      success: boolean
      error?: string
    }
    expect(missingFolderOpen.success).toBe(false)
    expect(missingFolderOpen.error).toContain("已被删除")
    expect(openPath).toHaveBeenCalledTimes(1)

    const deleted = (await deleteRequirement!(null, created.requirement!.reqId)) as {
      success: boolean
      error?: string
    }
    expect(deleted.success, deleted.error).toBe(true)
    expect(existsSync(created.requirement!.requirementPath)).toBe(false)
    expect(await list!(null)).toEqual([])

    const deletedIndex = JSON.parse(
      readFileSync(join(tempHome, ".cmbcoworkagent", "requirements", "index.json"), "utf-8")
    ) as { list: unknown[] }
    expect(deletedIndex.list).toEqual([])
  })

  it("omits DOCX images and base64 data from the persisted Markdown preview", async () => {
    const sourcePath = resolve("node_modules/mammoth/test/test-data/tiny-picture.docx")
    const workDir = join(tempHome, "requirement-image-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const getSourcePreview = handlers.get("requirements:get-source-preview")!
    const remove = handlers.get("requirements:delete")!

    const created = (await create(null, {
      systemId: "system-a",
      title: "带图片的 DOCX 需求",
      workDir,
      source: { type: "file", fileName: "images.docx", sourcePath }
    })) as {
      success: boolean
      requirement?: { reqId: string; requirementPath: string }
      error?: string
    }

    expect(created.success, created.error).toBe(true)
    const previewPath = join(created.requirement!.requirementPath, "source-preview.md")
    const preview = readFileSync(previewPath, "utf-8")
    expect(preview).not.toMatch(/data:image|base64|!\[[^\]]*\]\(/i)

    // Older app versions may have left embedded image data in the cache. It
    // must be removed both from the returned preview and the persisted file.
    writeFileSync(
      previewPath,
      '保留前文\n\n!\\[IMG\\_256\\]\\(data:image/png;base64,aGVsbG8=\\)\n\n不规则图片语法 data:image/webp;base64,aGVsbG8=\n\n保留后文\n<img src="data:image/jpeg;base64,aGVsbG8=" alt="legacy">',
      "utf-8"
    )
    const loaded = (await getSourcePreview(null, created.requirement!.reqId)) as {
      success: boolean
      content?: string
    }
    expect(loaded.success).toBe(true)
    expect(loaded.content).not.toMatch(/data:image|base64|!\[[^\]]*\]\(/i)
    expect(loaded.content).toContain("保留前文")
    expect(loaded.content).toContain("保留后文")
    expect(readFileSync(previewPath, "utf-8")).not.toMatch(/data:image|base64/i)
    await remove(null, created.requirement!.reqId)
  })

  it("stores text requirements without creating a source file", async () => {
    const workDir = join(tempHome, "blank-requirement-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")
    const getSourcePreview = handlers.get("requirements:get-source-preview")
    const deleteRequirement = handlers.get("requirements:delete")
    expect(create).toBeTypeOf("function")
    expect(getSourcePreview).toBeTypeOf("function")

    const created = (await create!(null, {
      systemId: "system-blank",
      title: "空白需求",
      workDir,
      source: {
        type: "text",
        fileName: "",
        initialDescription: "为柜员增加批量导入客户资料的能力"
      }
    })) as {
      success: boolean
      requirement?: {
        reqId: string
        requirementPath: string
        source: { type: string; initialDescription?: string }
      }
      error?: string
    }

    expect(created.success, created.error).toBe(true)
    expect(created.requirement?.source).toEqual({
      type: "text",
      fileName: "",
      initialDescription: "为柜员增加批量导入客户资料的能力"
    })
    expect(existsSync(join(created.requirement!.requirementPath, "source"))).toBe(false)

    const preview = (await getSourcePreview!(null, created.requirement!.reqId)) as {
      success: boolean
      content?: string
      error?: string
    }
    expect(preview.success, preview.error).toBe(true)
    expect(preview.content).toContain("批量导入客户资料")

    const deleted = (await deleteRequirement!(null, created.requirement!.reqId)) as {
      success: boolean
      error?: string
    }
    expect(deleted.success, deleted.error).toBe(true)
  })

  it("keeps multiple conversations and persists requirement renames", async () => {
    const workDir = join(tempHome, "multi-thread-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")
    const attach = handlers.get("requirements:attach-thread")
    const detach = handlers.get("requirements:detach-thread")
    const rename = handlers.get("requirements:rename")
    const remove = handlers.get("requirements:delete")
    const created = (await create!(null, {
      systemId: "system-multi",
      title: "多会话需求",
      workDir,
      source: { type: "text", fileName: "" }
    })) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    expect(created.success).toBe(true)

    const first = (await attach!(null, {
      reqId: created.requirement.reqId,
      threadId: "thread-a"
    })) as {
      requirement: { threadIds: string[] }
    }
    expect(first.requirement.threadIds).toEqual(["thread-a"])
    const second = (await attach!(null, {
      reqId: created.requirement.reqId,
      threadId: "thread-b"
    })) as {
      requirement: { threadIds: string[] }
    }
    expect(second.requirement.threadIds).toEqual(["thread-a", "thread-b"])

    const renamed = (await rename!(null, {
      reqId: created.requirement.reqId,
      title: "重命名后的需求"
    })) as { requirement: { title: string } }
    expect(renamed.requirement.title).toBe("重命名后的需求")
    const detached = (await detach!(null, {
      reqId: created.requirement.reqId,
      threadId: "thread-a"
    })) as { requirement: { threadIds: string[] } }
    expect(detached.requirement.threadIds).toEqual(["thread-b"])
    await remove!(null, created.requirement.reqId)
  })

  it("merges prototype design updates and protects missing or invalid manifests", async () => {
    const workDir = join(tempHome, "design-state-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const saveDesignState = handlers.get("requirements:save-design-state")!
    const syncManifest = handlers.get("requirements:sync-manifest")!
    const remove = handlers.get("requirements:delete")!
    const created = (await create(null, {
      systemId: "system-design",
      title: "原型选择",
      workDir,
      source: { type: "text", fileName: "" }
    })) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    const manifestPath = join(created.requirement.requirementPath, "prd", "prd-manifest.json")
    mkdirSync(join(created.requirement.requirementPath, "prd"), { recursive: true })
    writeFileSync(
      manifestPath,
      JSON.stringify({
        prd: {
          name: "原型选择",
          status: "generated",
          needDesign: "",
          custom: "preserved"
        },
        functions: [
          { fr: "FR1", file: "需求3.0文件/fr-1-doc.md", custom: 1 },
          { fr: "FR2", file: "需求3.0文件/fr-2-doc.md", custom: 2 }
        ]
      }),
      "utf-8"
    )

    const updated = (await saveDesignState(null, {
      reqId: created.requirement.reqId,
      needDesign: "1",
      functions: [
        {
          fr: "FR1",
          file: "需求3.0文件/fr-1-doc.md",
          htmlFile: "原型设计/fr-1.html",
          needDesign: "1"
        }
      ]
    })) as {
      success: boolean
      manifestStatus: string
      manifest: { prd: { needDesign: "" | "0" | "1" } }
    }
    expect(updated).toMatchObject({ success: true, manifestStatus: "updated" })
    expect(updated.manifest.prd.needDesign).toBe("1")
    expect(existsSync(join(created.requirement.requirementPath, "prd", "原型设计"))).toBe(false)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8"))).toMatchObject({
      prd: { needDesign: "1", custom: "preserved" },
      functions: [
        {
          fr: "FR1",
          htmlFile: "原型设计/fr-1.html",
          needDesign: "1",
          custom: 1
        },
        { fr: "FR2", custom: 2 }
      ]
    })

    await saveDesignState(null, {
      reqId: created.requirement.reqId,
      needDesign: "1",
      functions: [
        {
          fr: "FR2",
          file: "需求3.0文件/fr-2-doc.md",
          htmlFile: "",
          needDesign: "0"
        }
      ]
    })
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).functions).toMatchObject([
      { fr: "FR1", htmlFile: "原型设计/fr-1.html", needDesign: "1" },
      { fr: "FR2", htmlFile: "", needDesign: "0" }
    ])

    const manifestBeforeQuery = readFileSync(manifestPath, "utf-8")
    const queriedManifest = JSON.parse(manifestBeforeQuery)
    const resynced = (await syncManifest(null, {
      reqId: created.requirement.reqId,
      manifest: queriedManifest
    })) as {
      success: boolean
      manifest: { prd: { needDesign: "" | "0" | "1" } }
    }
    expect(resynced.success).toBe(true)
    expect(resynced.manifest.prd).toMatchObject({ needDesign: "1" })
    expect(readFileSync(manifestPath, "utf-8")).toBe(manifestBeforeQuery)

    const writeFileSpy = vi.spyOn(fsPromises, "writeFile")
    await syncManifest(null, {
      reqId: created.requirement.reqId,
      manifest: queriedManifest
    })
    expect(writeFileSpy).not.toHaveBeenCalled()
    writeFileSpy.mockRestore()

    await saveDesignState(null, {
      reqId: created.requirement.reqId,
      needDesign: "1",
      functions: [
        {
          fr: "FR1",
          file: "需求3.0文件/fr-1-doc.md",
          htmlFile: "",
          needDesign: "0"
        }
      ]
    })
    const manuallyEditedManifest = JSON.parse(readFileSync(manifestPath, "utf-8"))
    manuallyEditedManifest.functions[0].htmlFile = "原型设计/fr-1.html"
    manuallyEditedManifest.functions[0].needDesign = "1"
    writeFileSync(manifestPath, JSON.stringify(manuallyEditedManifest), "utf-8")
    const manuallyEditedBytes = readFileSync(manifestPath, "utf-8")
    const manualSync = (await syncManifest(null, {
      reqId: created.requirement.reqId,
      manifest: manuallyEditedManifest
    })) as {
      success: boolean
      manifest: { functions: Array<{ htmlFile: string; needDesign: "" | "0" | "1" }> }
    }
    expect(manualSync.success).toBe(true)
    expect(manualSync.manifest.functions[0]).toMatchObject({
      htmlFile: "原型设计/fr-1.html",
      needDesign: "1"
    })
    expect(readFileSync(manifestPath, "utf-8")).toBe(manuallyEditedBytes)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).functions[0]).toMatchObject({
      htmlFile: "原型设计/fr-1.html",
      needDesign: "1"
    })

    writeFileSync(manifestPath, "{ invalid", "utf-8")
    const invalid = (await saveDesignState(null, {
      reqId: created.requirement.reqId,
      needDesign: "0",
      functions: []
    })) as { success: boolean; manifestStatus: string }
    expect(invalid).toMatchObject({ success: true, manifestStatus: "invalid" })
    expect(readFileSync(manifestPath, "utf-8")).toBe("{ invalid")

    rmSync(manifestPath)
    const missing = (await saveDesignState(null, {
      reqId: created.requirement.reqId,
      needDesign: "0",
      functions: []
    })) as { success: boolean; manifestStatus: string }
    expect(missing).toMatchObject({ success: true, manifestStatus: "missing" })
    expect(existsSync(manifestPath)).toBe(false)
    await remove(null, created.requirement.reqId)
  })

  it("resets one function or all prototype design state", async () => {
    const workDir = join(tempHome, "clear-design-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const clearDesign = handlers.get("requirements:clear-design")!
    const remove = handlers.get("requirements:delete")!
    const created = (await create(null, {
      systemId: "system-clear-design",
      title: "重置设计",
      workDir,
      source: { type: "text", fileName: "" }
    })) as { requirement: { reqId: string; requirementPath: string } }
    const manifestPath = join(created.requirement.requirementPath, "prd", "prd-manifest.json")
    mkdirSync(join(created.requirement.requirementPath, "prd"), { recursive: true })
    writeFileSync(
      manifestPath,
      JSON.stringify({
        prd: {
          name: "重置设计",
          status: "generated",
          needDesign: "1",
          htmlFile: "full.html",
          htmlId: "full-session"
        },
        functions: [
          {
            fr: "FR1",
            file: "fr-1.md",
            htmlFile: "fr-1.html",
            htmlId: "session-1",
            needDesign: "1"
          },
          {
            fr: "FR2",
            file: "fr-2.md",
            htmlFile: "fr-2.html",
            htmlId: "session-2",
            needDesign: "1"
          }
        ]
      }),
      "utf-8"
    )

    const single = (await clearDesign(null, {
      reqId: created.requirement.reqId,
      function: { fr: "FR1", file: "fr-1.md" }
    })) as { success: boolean }
    expect(single.success).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8"))).toMatchObject({
      prd: { needDesign: "1", htmlFile: "full.html", htmlId: "full-session" },
      functions: [
        { fr: "FR1", htmlFile: "", htmlId: "", needDesign: "" },
        { fr: "FR2", htmlFile: "fr-2.html", htmlId: "session-2", needDesign: "1" }
      ]
    })

    const batch = (await clearDesign(null, {
      reqId: created.requirement.reqId,
      functions: [
        { fr: "FR1", file: "fr-1.md" },
        { fr: "FR2", file: "fr-2.md" }
      ]
    })) as { success: boolean }
    expect(batch.success).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).functions).toMatchObject([
      { fr: "FR1", htmlFile: "", htmlId: "", needDesign: "" },
      { fr: "FR2", htmlFile: "", htmlId: "", needDesign: "" }
    ])

    const all = (await clearDesign(null, { reqId: created.requirement.reqId })) as {
      success: boolean
    }
    expect(all.success).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8"))).toMatchObject({
      prd: { needDesign: "", htmlFile: "", htmlId: "" },
      functions: [
        { htmlFile: "", htmlId: "", needDesign: "" },
        { htmlFile: "", htmlId: "", needDesign: "" }
      ]
    })
    await remove(null, created.requirement.reqId)
  })

  it("binds a generated HTML file and session to exactly one requirement function", async () => {
    const workDir = join(tempHome, "function-html-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")!
    const updateFunctionHtml = handlers.get("requirements:update-function-html")!
    const getFunctionHtml = handlers.get("requirements:get-function-html")!
    const list = handlers.get("requirements:list")!
    const remove = handlers.get("requirements:delete")!
    const created = (await create(null, {
      systemId: "system-function-html",
      title: "功能原型绑定",
      workDir,
      source: { type: "text", fileName: "" }
    })) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    const workspacePath = created.requirement.requirementPath
    const manifestPath = join(workspacePath, "prd", "prd-manifest.json")
    const requirementFilePath = join(workspacePath, "prd", "需求3.0文件", "fr-1-doc.md")
    const designRoot = join(tempHome, "independent-design-workspace")
    const htmlFile = join(designRoot, ".cmb-design", "design-a", "index.html")
    mkdirSync(join(workspacePath, "prd", "需求3.0文件"), { recursive: true })
    mkdirSync(dirname(htmlFile), { recursive: true })
    writeFileSync(requirementFilePath, "# FR1", "utf-8")
    writeFileSync(htmlFile, "<!doctype html><title>FR1</title>", "utf-8")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        prd: { name: "功能原型绑定", status: "generated", needDesign: "1" },
        functions: [
          { fr: "FR1", file: "prd/需求3.0文件/fr-1-doc.md", htmlFile: "", needDesign: "1" },
          { fr: "FR2", file: "prd/其他/fr-1-doc.md", htmlFile: "", needDesign: "1" }
        ]
      }),
      "utf-8"
    )

    const sessionBound = (await updateFunctionHtml(null, {
      reqId: created.requirement.reqId,
      workspacePath,
      requirementFilePath,
      htmlId: "ds_first123"
    })) as { success: boolean; error?: string }
    expect(sessionBound.success, sessionBound.error).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).functions[0]).toMatchObject({
      htmlFile: "",
      htmlId: "ds_first123",
      needDesign: "1"
    })

    const missingHtml = (await updateFunctionHtml(null, {
      reqId: created.requirement.reqId,
      workspacePath,
      requirementFilePath,
      htmlFile: join(workspacePath, ".cmb-design", "missing", "index.html"),
      htmlId: "ds_missinghtml"
    })) as { success: boolean; error?: string }
    expect(missingHtml).toMatchObject({
      success: false,
      error: "HTML 文件不存在或无法访问"
    })
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).functions[0]).toMatchObject({
      htmlFile: "",
      htmlId: "ds_first123",
      needDesign: "1"
    })

    const updated = (await updateFunctionHtml(null, {
      reqId: created.requirement.reqId,
      workspacePath,
      requirementFilePath,
      htmlFile,
      htmlId: "ds_abcd1234"
    })) as { success: boolean; error?: string }
    expect(updated.success, updated.error).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).functions[0]).toMatchObject({
      htmlFile,
      htmlId: "ds_abcd1234",
      needDesign: "1"
    })

    const movedHtml = join(tempHome, "relocated-design", ".cmb-design", "design-a", "index.html")
    mkdirSync(dirname(movedHtml), { recursive: true })
    writeFileSync(movedHtml, "<h1>Relocated</h1>")
    await requirements.updateMovedRequirementPrototype("ds_abcd1234", htmlFile, movedHtml)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).functions[0]).toMatchObject({ htmlFile: movedHtml })
    const secondSave = await updateFunctionHtml(null, {
      reqId: created.requirement.reqId, workspacePath, requirementFilePath,
      htmlFile: movedHtml, htmlId: "ds_abcd1234"
    })
    expect(secondSave).toMatchObject({ success: true, htmlFile: movedHtml })

    const grouped = (await updateFunctionHtml(null, {
      reqId: created.requirement.reqId,
      workspacePath,
      requirementFilePath,
      requirementFilePaths: [
        requirementFilePath,
        join(workspacePath, "prd", "其他", "fr-1-doc.md")
      ],
      htmlFile,
      htmlId: "ds_grouped1234"
    })) as { success: boolean; error?: string }
    expect(grouped.success, grouped.error).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).functions).toMatchObject([
      { htmlFile, htmlId: "ds_grouped1234", needDesign: "1" },
      { htmlFile, htmlId: "ds_grouped1234", needDesign: "1" }
    ])

    const fullPrdUpdated = (await updateFunctionHtml(null, {
      reqId: created.requirement.reqId,
      workspacePath,
      requirementFilePath,
      htmlFile,
      htmlId: "ds_fullprd",
      fullPrd: true
    })) as { success: boolean; error?: string }
    expect(fullPrdUpdated.success, fullPrdUpdated.error).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, "utf-8")).prd).toMatchObject({
      htmlFile,
      htmlId: "ds_fullprd",
      needDesign: "1"
    })
    const binding = (await getFunctionHtml(null, { workspacePath, requirementFilePath })) as {
      success: boolean
      htmlFile: string
      htmlId: string
    }
    expect(binding).toMatchObject({ success: true, htmlFile, htmlId: "ds_grouped1234" })
    const current = (await list(null)) as Array<{
      reqId: string
      prdManifest: { functions: Array<{ htmlId: string }> }
    }>
    expect(
      current.find((item) => item.reqId === created.requirement.reqId)?.prdManifest.functions[0]
        .htmlId
    ).toBe("ds_grouped1234")
    await remove(null, created.requirement.reqId)
  })

  it("rejects stale manifest syncs after a newer conversation request", async () => {
    const workDir = join(tempHome, "manifest-request-workspace")
    mkdirSync(workDir)
    const create = handlers.get("requirements:create")
    const attach = handlers.get("requirements:attach-thread")
    const begin = handlers.get("requirements:begin-manifest-sync")
    const sync = handlers.get("requirements:sync-manifest")
    const list = handlers.get("requirements:list")
    const remove = handlers.get("requirements:delete")
    const created = (await create!(null, {
      systemId: "system-manifest",
      title: "Manifest 竞态",
      workDir,
      source: { type: "text", fileName: "" }
    })) as { success: boolean; requirement: { reqId: string } }
    expect(created.success).toBe(true)
    await attach!(null, { reqId: created.requirement.reqId, threadId: "thread-a" })
    await attach!(null, { reqId: created.requirement.reqId, threadId: "thread-b" })

    expect(begin && sync && list && remove).toBeTruthy()
    expect(
      await begin!(null, {
        reqId: created.requirement.reqId,
        threadId: "thread-a",
        requestId: "request-a-1"
      })
    ).toMatchObject({ success: true })
    expect(
      await begin!(null, {
        reqId: created.requirement.reqId,
        threadId: "thread-b",
        requestId: "request-b-1"
      })
    ).toMatchObject({ success: true })

    expect(
      await sync!(null, {
        reqId: created.requirement.reqId,
        threadId: "thread-a",
        requestId: "request-a-1",
        manifest: { prd: { status: "published" } }
      })
    ).toMatchObject({ success: false, error: "manifest 请求已过期" })
    expect(
      await sync!(null, {
        reqId: created.requirement.reqId,
        threadId: "thread-b",
        requestId: "request-b-1",
        manifest: { prd: { status: "generated" } }
      })
    ).toMatchObject({ success: true })

    const current = (await list!(null)) as Array<{
      reqId: string
      prdManifest: { prd: { status: string } }
    }>
    expect(
      current.find((item) => item.reqId === created.requirement.reqId)?.prdManifest.prd.status
    ).toBe("generated")
    const binding = { reqId: created.requirement.reqId, threadId: "thread-b" }
    expect(await sync!(null, { ...binding, requestId: "request-b-1", manifest: {} }))
      .toMatchObject({ success: false, error: "manifest 请求已过期" })
    expect(await begin!(null, { ...binding, requestId: "before-detach" })).toMatchObject({ success: true })
    expect(await handlers.get("requirements:detach-thread")!(null, binding)).toMatchObject({ success: true })
    expect(await attach!(null, binding)).toMatchObject({ success: true })
    expect(await sync!(null, { ...binding, requestId: "before-detach", manifest: { prd: { status: "published" } } }))
      .toMatchObject({ success: false, error: "manifest 请求已过期" })
    expect(await begin!(null, { ...binding, requestId: "after-reattach" })).toMatchObject({ success: true })
    expect(await sync!(null, { ...binding, requestId: "after-reattach", manifest: { prd: { status: "generated" } } }))
      .toMatchObject({ success: true })
    await remove!(null, created.requirement.reqId)
  })

  it("normalizes missing threadIds and migrates legacy threadId values", async () => {
    const indexPath = join(tempHome, ".cmbcoworkagent", "requirements", "index.json")
    const list = handlers.get("requirements:list")
    const remove = handlers.get("requirements:delete")
    expect(list && remove).toBeTruthy()

    const legacyReqId = "req-legacy-thread-id"
    writeFileSync(
      indexPath,
      JSON.stringify({
        list: [
          {
            reqId: legacyReqId,
            threadId: "legacy-thread",
            systemId: "system-legacy",
            title: "旧格式需求",
            source: { type: "text", fileName: "" },
            prdManifest: { prd: { status: "generated" }, functions: [] },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          },
          {
            reqId: "req-missing-thread-ids",
            threadIds: undefined,
            systemId: "system-missing",
            title: "缺失会话字段需求",
            source: { type: "text", fileName: "" },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ]
      }),
      "utf-8"
    )

    const current = (await list!(null)) as Array<{
      reqId: string
      threadIds: string[]
      prdManifest: { prd: { status: string } }
    }>
    expect(current.find((item) => item.reqId === legacyReqId)?.threadIds).toEqual(["legacy-thread"])
    expect(current.find((item) => item.reqId === "req-missing-thread-ids")?.threadIds).toEqual([])
    expect(current.find((item) => item.reqId === legacyReqId)?.prdManifest.prd.status).toBe(
      "generated"
    )

    const persisted = JSON.parse(readFileSync(indexPath, "utf-8")) as {
      list: Array<{
        reqId: string
        threadIds: string[]
        threadId?: unknown
      }>
    }
    expect(persisted.list[0]).toMatchObject({ reqId: legacyReqId, threadIds: ["legacy-thread"] })
    expect(persisted.list[0]).not.toHaveProperty("threadId")
    expect(persisted.list[1].threadIds).toEqual([])

    await remove!(null, legacyReqId)
    await remove!(null, "req-missing-thread-ids")
  })

  it("persists only picked requirement scopes and leaves both obsolete stores untouched", async () => {
    const dataRoot = join(tempHome, ".cmbcoworkagent")
    expect(readdirSync(dataRoot).filter((name) => name.startsWith("renderer-file-grants"))).toEqual([])
    const staleFiles = ["renderer-file-grants.v2.json", "renderer-file-grants.json"]
    const stale = '{"version":2,"directories":[{"device":"-123","inode":"8"}]}'
    for (const name of staleFiles) writeFileSync(join(dataRoot, name), stale)
    const sender = { id: 88_002, mainFrame: {}, on: vi.fn(), once: vi.fn() }
    const event = { sender, senderFrame: sender.mainFrame }
    const pickedWorkDir = join(tempHome, "picked-work-dir")
    mkdirSync(pickedWorkDir, { recursive: true })
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [pickedWorkDir] })

    const selectWorkDir = handlers.get("requirements:select-work-dir")!
    const selected = (await selectWorkDir(null)) as { success: boolean; workDir?: string }
    expect(selected).toEqual({ success: true, workDir: resolve(pickedWorkDir) })

    const pickedHtml = join(tempHome, "picked-preview.html")
    writeFileSync(pickedHtml, "<!doctype html><h1>Picked Preview</h1>", "utf-8")
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [pickedHtml] })
    const importHtml = handlers.get("requirements:import-html")!
    const imported = (await importHtml(event, {
      requirementId: "req-durable-html",
      title: "持久化预览"
    })) as { success: boolean; htmlFile?: string }
    expect(imported).toEqual({ success: true, htmlFile: pickedHtml })

    // Simulate renderer-forged metadata outside any native picker grant.
    const unpickedDir = join(tempHome, "unpicked-attacker-dir")
    mkdirSync(unpickedDir, { recursive: true })
    const unpickedSecret = join(unpickedDir, "secret-token.txt")
    writeFileSync(unpickedSecret, "SECRET_MUST_NOT_BE_READ", "utf-8")

    const create = handlers.get("requirements:create")!
    const approved = await create(event, {
      systemId: "system-approved",
      title: "Confirmed requirement",
      workDir: pickedWorkDir,
      source: { type: "text", fileName: "" }
    }) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    expect(approved.success).toBe(true)
    const approvedPrd = join(approved.requirement.requirementPath, "prd", "approved.md")
    writeFileSync(approvedPrd, "# picker approved")
    expect(await requirements.readRequirementRendererScopes()).toContainEqual({
      path: pickedWorkDir, canonicalPath: realpathSync(pickedWorkDir), subpath: "requirements"
    })
    const saveDesignState = handlers.get("requirements:save-design-state")!
    const updateFunctionHtml = handlers.get("requirements:update-function-html")!
    const remove = handlers.get("requirements:delete")!
    const created = (await create(null, {
      systemId: "system-forged",
      title: "未授权目录",
      workDir: unpickedDir,
      source: { type: "text", fileName: "" }
    })) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    expect(created.success).toBe(true)

    const manifestPath = join(created.requirement.requirementPath, "prd", "prd-manifest.json")
    const reqDocPath = join(created.requirement.requirementPath, "prd", "fr-1.md")
    mkdirSync(join(created.requirement.requirementPath, "prd"), { recursive: true })
    writeFileSync(reqDocPath, "# FR1", "utf-8")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        prd: { name: "未授权目录", status: "generated", needDesign: "1", htmlFile: "" },
        functions: [{ fr: "FR1", file: "prd/fr-1.md", htmlFile: "", needDesign: "1" }]
      }),
      "utf-8"
    )
    await saveDesignState(null, {
      reqId: created.requirement.reqId,
      needDesign: "1",
      functions: [{ fr: "FR1", file: "prd/fr-1.md", htmlFile: unpickedSecret, needDesign: "1" }]
    })
    await updateFunctionHtml(null, {
      reqId: created.requirement.reqId,
      workspacePath: created.requirement.requirementPath,
      requirementFilePath: reqDocPath,
      htmlFile: unpickedSecret,
      htmlId: "ds_forged"
    })

    const configuredRoots = await requirements.readRequirementRendererScopes()
    expect(configuredRoots).toContainEqual({
      path: approved.requirement.requirementPath, canonicalPath: realpathSync(approved.requirement.requirementPath)
    })
    expect(configuredRoots.some((scope) => scope.path === pickedWorkDir ||
      scope.path === unpickedDir || scope.path === created.requirement.requirementPath)).toBe(false)

    const read = (filePath: string, senderId = 88_001) => readAuthorizedRendererFile({
      senderId, filePath, maxBytes: 1024 * 1024, authorizedRoots: [], configuredRoots
    })
    await expect(read(approvedPrd)).resolves.toMatchObject({ buffer: Buffer.from("# picker approved") })
    await expect(read(pickedHtml, sender.id)).resolves.toMatchObject({
      buffer: Buffer.from("<!doctype html><h1>Picked Preview</h1>")
    })
    await expect(read(pickedHtml)).rejects.toMatchObject({ reason: "access-denied" })
    await expect(read(unpickedSecret)).rejects.toMatchObject({ reason: "access-denied" })
    revokeRendererPickerGrants(sender.id)
    await expect(read(pickedHtml, sender.id)).rejects.toMatchObject({ reason: "access-denied" })

    for (const name of staleFiles) expect(readFileSync(join(dataRoot, name), "utf8")).toBe(stale)
    expect(readdirSync(dataRoot).filter((name) => name.startsWith("renderer-file-grants")).sort()).toEqual(staleFiles.sort())
    for (const name of staleFiles) rmSync(join(dataRoot, name))
    await remove(null, created.requirement.reqId)
    await remove(null, approved.requirement.reqId)
  })

  it("reuses only the originating sender's active requirement-directory pick after the recent directory changes", async () => {
    const first = join(tempHome, "first-req-pick")
    const second = join(tempHome, "second-req-pick")
    mkdirSync(first)
    mkdirSync(second)
    const sender = { id: 88_003, mainFrame: {}, on: vi.fn(), once: vi.fn() }
    const event = { sender, senderFrame: sender.mainFrame }
    const select = handlers.get("requirements:select-work-dir")!
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [first] })
    await expect(select(event)).resolves.toMatchObject({ workDir: first })
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [second] })
    await expect(select(null)).resolves.toMatchObject({ workDir: second })

    const create = handlers.get("requirements:create")!
    const remove = handlers.get("requirements:delete")!
    const payload = { systemId: "test", title: "Native picker approval", workDir: first, source: { type: "text" } }
    const unapproved = await create(null, payload) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    const approved = await create(event, payload) as typeof unapproved
    expect(unapproved.success).toBe(true)
    expect(approved.success).toBe(true)
    const roots = await requirements.readRequirementRendererScopes()
    expect(roots).toContainEqual({ path: first, canonicalPath: realpathSync(first), subpath: "requirements" })
    expect(roots.some((scope) => scope.path === approved.requirement.requirementPath)).toBe(true)
    expect(roots.some((scope) => scope.path === unapproved.requirement.requirementPath)).toBe(false)
    revokeRendererPickerGrants(sender.id)
    await remove(null, approved.requirement.reqId)
    await remove(null, unapproved.requirement.reqId)
  })

  it("enforces trusted main-window lifecycle and rejects symlink selections", async () => {
    const trustedHandlers = new Map<string, Handler>()
    const mainFrame = { url: "file:///app/index.html" }
    const senderListeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const mockSender = {
      id: 4242,
      isDestroyed: () => false,
      mainFrame,
      getURL: () => "file:///app/index.html",
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = senderListeners.get(event) ?? []
        list.push(listener)
        senderListeners.set(event, list)
      }
    }
    const mockWindow = {
      isDestroyed: () => false,
      webContents: mockSender
    }

    const { trackChatDocumentNavigation } = await import("./chat-attachment-window")
    trackChatDocumentNavigation(mockSender as never)
    requirements.registerRequirementHandlers(
      { handle: (channel: string, handler: Handler) => trustedHandlers.set(channel, handler) } as never,
      () => mockWindow as never
    )

    const importHtml = trustedHandlers.get("requirements:import-html")!
    const selectWorkDir = trustedHandlers.get("requirements:select-work-dir")!
    const getWorkDir = trustedHandlers.get("requirements:get-work-dir")!
    const makeValidEvent = () => ({ sender: mockWindow.webContents, senderFrame: mainFrame })

    // 1. Subframe / non-main-window sender is rejected before dialog opens.
    openDialog.mockClear()
    const badFrameResult = (await importHtml(
      { sender: mockWindow.webContents, senderFrame: { url: "https://evil.test" } },
      { requirementId: "req-untrusted", title: "恶意iframe" }
    )) as { success: boolean; error?: string }
    expect(badFrameResult.success).toBe(false)
    expect(openDialog).not.toHaveBeenCalled()

    // 2. Navigation while dialog is open invalidates the grant commit and preserves lastWorkDir.
    const workDirBeforeNav = (await getWorkDir(makeValidEvent())) as string | null
    const navWorkDir = join(tempHome, "nav-work-dir")
    mkdirSync(navWorkDir, { recursive: true })
    openDialog.mockImplementationOnce(async () => {
      for (const listener of senderListeners.get("did-start-navigation") ?? []) {
        listener({ isMainFrame: true, isSameDocument: false })
      }
      return { canceled: false, filePaths: [navWorkDir] }
    })
    const navSelectResult = (await selectWorkDir(makeValidEvent())) as {
      success: boolean
      error?: string
    }
    expect(navSelectResult.success).toBe(false)
    expect(await getWorkDir(makeValidEvent())).toBe(workDirBeforeNav)

    // 3. Picking a symlinked HTML fails honestly without recording any grant.
    const realTarget = join(tempHome, "real-html-target.html")
    const linkHtml = join(tempHome, "symlink-proto.html")
    writeFileSync(realTarget, "<p>target</p>", "utf-8")
    symlinkSync(realTarget, linkHtml)
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [linkHtml] })
    const symlinkImport = (await importHtml(makeValidEvent(), {
      requirementId: "req-symlink",
      title: "软链接"
    })) as { success: boolean; error?: string }
    expect(symlinkImport.success).toBe(false)
    expect(symlinkImport.error).toContain("软链接")

    // 4. Picking a directory whose `requirements` subdir is a symlink fails without updating lastWorkDir.
    const outsideReqs = join(tempHome, "outside-reqs")
    mkdirSync(outsideReqs, { recursive: true })
    const badWorkDir = join(tempHome, "symlinked-req-workdir")
    mkdirSync(badWorkDir, { recursive: true })
    symlinkSync(outsideReqs, join(badWorkDir, "requirements"))
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [badWorkDir] })
    const badSelect = (await selectWorkDir(makeValidEvent())) as { success: boolean; error?: string }
    expect(badSelect.success).toBe(false)
    expect(await getWorkDir(makeValidEvent())).toBe(workDirBeforeNav)
  })
})

describe("design-backed requirement generations", () => {
  type Result = { success: boolean; error?: string; code?: string; requirement?: import("./requirements").RequirementRuntimeItem
    generationId?: string; draft?: string; manifestHash?: string; manifest?: import("./requirements").IndexedPrdManifest
    existingRequirementIds?: string[]; relativePath?: string; sourceRevision?: string }
  type Page = import("../services/design/requirement-source").ReadRequirementDesignPage
  type Selector = import("../../shared/requirement-design-source").DesignPageSelector

  async function setup(name: string) {
    const { requirementDesignPageKey, RequirementDesignSourceError } = await import("../services/design/requirement-source")
    const { designSourceDigest } = await import("../services/design/requirement-baseline")
    const workspace = realpathSync(mkdtempSync(join(tempHome, `m2-${name}-`)))
    const threads = new Map<string, Record<string, unknown>>()
    const sources = new Map<string, { page: Page; token: string; live: boolean }>()
    const read = vi.fn(async (selector: Selector, options?: { snapshotToken?: string }) => {
      const item = sources.get(selector.sessionId)
      if (!item?.live) throw new RequirementDesignSourceError("MISSING", "页面已移动")
      if (options?.snapshotToken !== undefined && options.snapshotToken !== item.token)
        throw new RequirementDesignSourceError("STALE_SNAPSHOT", "页面已更新")
      return item.page
    })
    const inspect = vi.fn(async (_sessionId: string, selector?: Selector) => ({
      success: true as const, pages: selector && sources.has(selector.sessionId)
        ? [sources.get(selector.sessionId)!.page.summary] : []
    }))
    const readThreadMetadata = async (threadId: string) => threads.get(threadId)
    const routes = new Map<string, Handler>()
    requirements.registerRequirementHandlers({ handle: (channel: string, handler: Handler) => routes.set(channel, handler) } as never,
      undefined, { read, inspect, readThreadMetadata })
    function source(
      sessionId: string, scope: "full" | "delta", state: "ready" | "unchanged" = "ready", kind: "html" | "canvas" = "html",
      html = '<link href="page.css" rel="stylesheet"><h1>Current design</h1>'
    ) {
      const selector: Selector = kind === "html" ? { kind, sessionId, variationId: null } : { kind, sessionId, pageId: "page" }
      const pageKey = requirementDesignPageKey(selector)
      const token = designSourceDigest(sessionId).slice(7)
      const root = join(workspace, sessionId)
      mkdirSync(root)
      const file = join(root, kind === "html" ? "index.html" : "canvas.json")
      writeFileSync(file, html)
      writeFileSync(join(root, "page.css"), ".title{color:red}")
      const page: Page = {
        summary: { selector, pageKey, title: sessionId, generationScope: scope, state, snapshotToken: token },
        origin: scope === "delta" ? { kind: "html", generationScope: "delta",
          baseline: { kind: "html", id: "baseline-id", sha256: "base", entryPath: "index.html" } } :
          { kind: "prompt", generationScope: "full" },
        snapshotHash: designSourceDigest(html + sessionId), htmlFile: file, artifactRevision: 2,
        contents: { kind: "html", root, html, entryPath: "index.html", files: ["index.html", "page.css"] },
        intent: [], changes: scope === "delta" && state === "ready"
          ? [{ changeId: "change-one", type: "modify", kind: "dom", path: "heading", before: "Before", after: "After" }] : [],
        async *archiveFiles() {
          yield { path: "index.html", data: html }
          yield { path: "page.css", data: ".title{color:red}" }
        }
      }
      sources.set(sessionId, { page, token, live: true })
      return { selector, snapshotToken: token, pageKey, page }
    }
    const call = async (channel: string, payload: unknown) => await routes.get(`requirements:${channel}`)!(null, payload) as Result
    const create = async (pages: { selector: Selector; snapshotToken: string }[], commandId = name, duplicatePolicy = "create-another") =>
      call("create", { systemId: "system", title: name, workDir: workspace, source: {
        type: "text", fileName: "", design: { commandId, pages: pages.map(({ selector, snapshotToken }) =>
          ({ selector, snapshotToken })), duplicatePolicy }
      } })
    const bind = async (created: Result, threadId = `req-chat-${name}`) => {
      const item = created.requirement!
      threads.set(threadId, { requirementId: item.reqId, workspacePath: item.requirementPath })
      const bound = await call("attach-thread", { reqId: item.reqId, threadId, bindDesignGenerationId: created.generationId })
      expect(bound.success, bound.error).toBe(true)
      return threadId
    }
    const claim = async (item: import("./requirements").RequirementRuntimeItem, threadId: string, key: string) => {
      const lease = await requirements.claimRequirementDesignTurn({
        reqId: item.reqId, threadId, workspacePath: item.requirementPath, turnId: key, runToken: key + "-run"
      }, readThreadMetadata)
      expect(lease).not.toBeNull()
      return lease!
    }
    const status = async (reqId: string) => await routes.get("requirements:get-design-source-status")!(null, { reqId }) as
      import("../../shared/requirement-design-source").RequirementDesignSourceStatusResult
    return { workspace, sources, source, read, call, create, bind, claim, status, threads, readThreadMetadata }
  }

  function writeCandidate(root: string, generationId: string, entries: Record<string, unknown>[],
    extras: Record<string, unknown> = {}) {
    for (const file of ["overview.md", ...entries.map(entry => String(entry.file).replace(/^prd\//, ""))]) {
      writeFileSync(join(root, "prd", file), `# ${file}\n`)
    }
    const content = { designGenerationId: generationId, prd: { file: "prd/overview.md", status: "generated",
      htmlId: "forged", htmlFile: "/forged", needDesign: "1" }, functions: entries, ...extras }
    writeFileSync(join(root, "prd", "prd-manifest.json"), JSON.stringify(content))
    return content
  }

  it("creates mixed scope material, validates tokens and deduplicates both source and manifest links", async () => {
    const t = await setup("mixed")
    const full = t.source("ds_full_test", "full")
    const delta = t.source("ds_delta_test", "delta")
    const unchanged = t.source("ds_unchanged_test", "delta", "unchanged")
    const created = await t.create([full, delta, unchanged])
    expect(created.success, created.error).toBe(true)
    const item = created.requirement!
    expect(item.source.design?.pendingGeneration).toMatchObject({ threadId: null, state: "prepared" })
    expect(item.source.design?.pages.map(page => [page.generationScope, page.contentHash]))
      .toEqual([["full", undefined], ["delta", undefined], ["delta", undefined]])
    const material = JSON.parse(readFileSync(join(item.requirementPath, "source/design/runs", created.generationId!, "pages.json"), "utf8"))
    expect(material.map((page: { generationScope: string }) => page.generationScope)).toEqual(["full", "delta"])
    expect((await t.create([full, delta, unchanged])).requirement?.reqId).toBe(item.reqId)
    const deduped = await t.create([delta], "reuse-delta", "reuse")
    expect(deduped.existingRequirementIds).toContain(item.reqId)
    expect((await t.create([{ ...full, snapshotToken: "a".repeat(64) }], "stale")).code).toBe("STALE_SNAPSHOT")
    const ordinary = (await t.call("create", { systemId: "system", title: "mirror", workDir: t.workspace,
      source: { type: "text", fileName: "" } })).requirement!
    const mirror = t.source("ds_mirrored_test", "full")
    await t.call("sync-manifest", { reqId: ordinary.reqId, manifest: { prd: {}, functions: [{ htmlId: mirror.selector.sessionId }] } })
    expect((await t.create([mirror], "mirror-reuse", "reuse")).existingRequirementIds).toEqual([ordinary.reqId])
    expect((await t.create([unchanged], "all-unchanged")).code).toBe("NO_CHANGES")
  })

  it("prepares a single generation for design pages whose combined material exceeds 2 MiB", async () => {
    const t = await setup("large-pages")
    const largePage = (title: string) => `<main><h1>${title}</h1>${"<p>交互设计😀</p>".repeat(65_000)}</main>`
    const firstHtml = largePage("First page")
    const secondHtml = largePage("Second page")
    const first = t.source("ds_large_first", "full", "ready", "html", firstHtml)
    const second = t.source("ds_large_second", "full", "ready", "html", secondHtml)

    const created = await t.create([first, second])

    expect(created.success, created.error).toBe(true)
    const requirement = created.requirement!
    const generation = requirement.source.design!.pendingGeneration!
    const root = dirname(join(requirement.requirementPath, generation.contextPath))
    const pages = JSON.parse(readFileSync(join(root, "pages.json"), "utf8")) as Array<{ pageKey: string; evidence: string }>
    expect(pages.map(page => page.pageKey)).toEqual([first.pageKey, second.pageKey])
    for (const [index, page] of pages.entries()) {
      const evidence = join(root, page.evidence)
      const [, ...parts] = readFileSync(evidence, "utf8").split("\n")
      const content = Buffer.concat(parts.map(part => readFileSync(join(dirname(evidence), part))))
      expect(content.toString("utf8")).toBe(index === 0 ? firstHtml : secondHtml)
    }
  })

  it("binds multiple ordinary turns to one round and accepts only a verified disk manifest", async () => {
    const t = await setup("turns")
    const a = t.source("ds_turn_full", "full")
    const b = t.source("ds_turn_delta", "delta")
    b.page.changes.push({ changeId: "change-two", type: "modify", kind: "css", path: "style" })
    const created = await t.create([a, b])
    const item = created.requirement!
    const reqId = item.reqId
    expect((await t.call("attach-thread", { reqId, threadId: "forged", bindDesignGenerationId: created.generationId })).code)
      .toBe("ACCESS_DENIED")
    const threadId = await t.bind(created)
    const first = await t.claim(item, threadId, "question")
    expect(first.prompt).toContain(created.generationId!)
    expect((await t.call("refresh-design-source", { reqId, commandId: "busy-refresh" })).code).toBe("BUSY")
    await requirements.settleRequirementDesignTurn(first, "success")
    expect(await t.status(reqId)).toMatchObject({ success: true, pendingGeneration: { state: "awaiting_reply", threadId } })
    const second = await t.claim(item, threadId, "reply")
    expect(second.generationId).toBe(first.generationId)
    const candidate = writeCandidate(item.requirementPath, created.generationId!, [
      { id: "FR1", name: "Full", file: "prd/full.md", sourcePage: a.pageKey, designEvidence: [{ pageKey: a.pageKey }],
        htmlId: "fake", htmlFile: "/outside", needDesign: "0", prototypeDesignPageKey: b.pageKey },
      { id: "FR2", name: "Delta", file: "prd/delta.md", sourcePage: b.pageKey, designEvidence: [{ pageKey: b.pageKey }],
        htmlId: "fake" }
    ])
    await requirements.settleRequirementDesignTurn(second, "success")
    expect(await t.status(reqId)).toMatchObject({ pendingGeneration: { state: "awaiting_reply" } })
    expect((await t.call("sync-manifest", { reqId, manifest: candidate })).manifest?.functions).toEqual([])
    const repaired = await t.claim(item, threadId, "repair")
    candidate.functions[1].designEvidence = [{ pageKey: b.pageKey, changeIds: ["change-one"] }]
    candidate.functions.push({ id: "FR3", name: "Invalid map", file: "other.md", sourcePage: "outside",
      designEvidence: [{ pageKey: a.pageKey }] })
    writeCandidate(item.requirementPath, created.generationId!, candidate.functions, {
      excludedDesignChanges: [{ pageKey: b.pageKey, changeId: "change-two", reason: "已确认的纯视觉调整" }]
    })
    await requirements.settleRequirementDesignTurn(repaired, "success")
    expect(await t.status(reqId)).toMatchObject({ pendingGeneration: { state: "ready_to_sync" } })
    expect((await t.call("begin-manifest-sync", { reqId, threadId, requestId: "real" })).success).toBe(true)
    const synced = await t.call("sync-manifest", { reqId, threadId, requestId: "real", manifest: { forged: true } })
    expect(synced.success, synced.error).toBe(true)
    expect(synced.manifest).toMatchObject({
      designGenerationId: created.generationId, prd: { htmlId: "", htmlFile: "", needDesign: "" },
      excludedDesignChanges: [{ pageKey: b.pageKey, changeId: "change-two", reason: "已确认的纯视觉调整" }],
      functions: [
        { sourcePage: a.pageKey, prototypeDesignPageKey: a.pageKey, htmlId: a.selector.sessionId, htmlFile: a.page.htmlFile, needDesign: "1" },
        { sourcePage: b.pageKey, designEvidence: [{ pageKey: b.pageKey, changeIds: ["change-one"] }], htmlFile: b.page.htmlFile },
        { sourcePage: "outside", htmlId: "", htmlFile: "" }
      ]
    })
    expect(synced.requirement?.source.design?.pendingGeneration).toBeUndefined()
    expect(synced.requirement?.source.design?.pages.map(record => record.contentHash)).toEqual([a.page.snapshotHash, b.page.snapshotHash])
    expect(await t.status(reqId)).toMatchObject({ pages: [
      { freshness: "up_to_date", snapshotPreviewAvailable: true }, { freshness: "up_to_date" }
    ] })
  })

  it("keeps accepted state on refresh, detects concurrent disk edits, and rejects a superseded thread", async () => {
    const t = await setup("conflict")
    const a = t.source("ds_refresh_delta", "delta")
    const b = t.source("ds_replacement", "full")
    const first = await t.create([a])
    const item = first.requirement!, reqId = item.reqId
    const thread = await t.bind(first)
    const lease = await t.claim(item, thread, "round-one")
    writeCandidate(item.requirementPath, first.generationId!, [
      { id: "FR", file: "change.md", sourcePage: a.pageKey, designEvidence: [{ pageKey: a.pageKey, changeIds: ["change-one"] }] }
    ])
    await requirements.settleRequirementDesignTurn(lease, "success")
    await t.call("begin-manifest-sync", { reqId, threadId: thread, requestId: "accept" })
    expect((await t.call("sync-manifest", { reqId, threadId: thread, requestId: "accept", manifest: {} })).success).toBe(true)
    a.page.summary.state = "unchanged"
    a.page.snapshotHash = "reverted-snapshot"
    expect((await t.call("refresh-design-source", { reqId, commandId: "reverted" })).code).toBe("NO_CHANGES")
    expect(await t.status(reqId)).toMatchObject({ pages: [{ freshness: "changed", state: "unchanged" }] })
    const refreshed = await t.call("refresh-design-source", { reqId, commandId: "replace",
      expectedGenerationId: first.generationId, replacements: [{ pageKey: a.pageKey, selector: b.selector, snapshotToken: b.snapshotToken }] })
    expect(refreshed.success, refreshed.error).toBe(true)
    expect(refreshed.draft).toBeTruthy()
    expect(refreshed.draft).not.toContain(refreshed.generationId!)
    expect((await t.call("refresh-design-source", { reqId, commandId: "replace",
      expectedGenerationId: first.generationId, replacements: [{ pageKey: a.pageKey, selector: b.selector, snapshotToken: b.snapshotToken }]
    })).generationId).toBe(refreshed.generationId)
    expect(refreshed.requirement?.source.design?.pages[0].contentHash).not.toBe("reverted-snapshot")
    const refreshedThread = await t.bind(refreshed, "new-clarification-thread")
    const active = await t.claim(item, refreshedThread, "round-two")
    writeCandidate(item.requirementPath, refreshed.generationId!, [
      { id: "new", file: "replacement.md", sourcePage: b.pageKey, designEvidence: [{ pageKey: b.pageKey }] }
    ])
    await requirements.settleRequirementDesignTurn(active, "success")
    await t.call("begin-manifest-sync", { reqId, threadId: refreshedThread, requestId: "external-change" })
    writeFileSync(join(item.requirementPath, "prd", "replacement.md"), "External edit")
    expect((await t.call("sync-manifest", { reqId, threadId: refreshedThread, requestId: "external-change", manifest: {} })).code)
      .toBe("STALE_MANIFEST")
    expect(readFileSync(join(item.requirementPath, "prd", "replacement.md"), "utf8")).toBe("External edit")
    const existing = await t.call("sync-manifest", { reqId, manifest: {} })
    expect(existing.manifest?.designGenerationId).toBe(first.generationId)
    const newRound = await t.call("refresh-design-source", { reqId, commandId: "supersede",
      replacements: [{ pageKey: a.pageKey, selector: b.selector, snapshotToken: b.snapshotToken }] })
    expect(newRound.success, newRound.error).toBe(true)
    await expect(t.claim(item, refreshedThread, "old-queue")).rejects.toMatchObject({ code: "STALE_SNAPSHOT" })
  })

  it("restores accepted PRD files on a canceled generation and releases the lease", async () => {
    const t = await setup("cancel")
    const source = t.source("ds_abort_source", "full")
    const first = await t.create([source])
    const item = first.requirement!, reqId = item.reqId
    const oldThread = await t.bind(first)
    const firstTurn = await t.claim(item, oldThread, "complete")
    const functions = [{ id: "FR1", file: "function.md", sourcePage: source.pageKey,
      designEvidence: [{ pageKey: source.pageKey }] }]
    writeCandidate(item.requirementPath, first.generationId!, functions)
    await requirements.settleRequirementDesignTurn(firstTurn, "success")
    await t.call("begin-manifest-sync", { reqId, threadId: oldThread, requestId: "accepted" })
    expect((await t.call("sync-manifest", { reqId, threadId: oldThread, requestId: "accepted", manifest: {} })).success).toBe(true)
    const md = join(item.requirementPath, "prd", "function.md")
    await t.call("save-prd-file", { reqId, filePath: "function.md", content: "Accepted user edits" })
    const next = await t.call("refresh-design-source", { reqId, commandId: "refresh-cancel" })
    const newThread = await t.bind(next, "abort-new-thread")
    const active = await t.claim(item, newThread, "interrupted")
    writeCandidate(item.requirementPath, next.generationId!, functions)
    await requirements.settleRequirementDesignTurn(active, "failed")
    expect(readFileSync(md, "utf8")).toBe("Accepted user edits")
    expect(JSON.parse(readFileSync(join(item.requirementPath, "prd", "prd-manifest.json"), "utf8")).designGenerationId)
      .toBe(first.generationId)
    const retry = await t.claim(item, newThread, "try-again")
    expect(retry.generationId).toBe(next.generationId)
    await requirements.settleRequirementDesignTurn(retry, "failed")
  })

  it("rejects syncing a bound canvas into Markdown", async () => {
    const t = await setup("canvas-guard")
    const source = t.source("ds_sync_canvas_guard", "full", "ready", "canvas")
    const created = await t.create([source])
    const item = created.requirement!, reqId = item.reqId
    const threadId = await t.bind(created)
    const active = await t.claim(item, threadId, "canvas-candidate")
    writeCandidate(item.requirementPath, created.generationId!, [
      { id: "C1", file: "canvas.md", sourcePage: source.pageKey, designEvidence: [{ pageKey: source.pageKey }] }
    ])
    await requirements.settleRequirementDesignTurn(active, "success")
    await t.call("begin-manifest-sync", { reqId, threadId, requestId: "canvas" })
    const accepted = await t.call("sync-manifest", { reqId, threadId, requestId: "canvas", manifest: {} })
    expect(accepted.success, accepted.error).toBe(true)
    expect((await t.call("sync-prototype-to-prd", { reqId, prdFilePath: "canvas.md", designPageKey: source.pageKey,
      expectedManifestHash: accepted.manifestHash })).code).toBe("INVALID_REQUEST")
  })

  it("uses bound pages for cross-workspace export, protects assets as a unit, and clears only bindings", async () => {
    const t = await setup("prototype")
    const page = t.source("ds_bound_prototype", "full")
    const created = await t.create([page])
    const item = created.requirement!, reqId = item.reqId
    const thread = await t.bind(created)
    const turn = await t.claim(item, thread, "ready")
    writeCandidate(item.requirementPath, created.generationId!, [
      { id: "FR1", file: "one.md", sourcePage: page.pageKey, designEvidence: [{ pageKey: page.pageKey }] },
      { id: "FR2", file: "two.md", sourcePage: page.pageKey, designEvidence: [{ pageKey: page.pageKey }] }
    ])
    await requirements.settleRequirementDesignTurn(turn, "success")
    await t.call("begin-manifest-sync", { reqId, threadId: thread, requestId: "auto" })
    const accepted = await t.call("sync-manifest", { reqId, threadId: thread, requestId: "auto", manifest: {} })
    expect(accepted.success, accepted.error).toBe(true)
    expect(accepted.manifest?.functions.map(fn => fn.htmlId)).toEqual(["", ""])
    const bindInput = { reqId, workspacePath: item.requirementPath, requirementFilePath: join(item.requirementPath, "prd", "one.md"),
      designPageKey: page.pageKey, expectedManifestHash: accepted.manifestHash }
    expect((await t.call("update-function-html", { ...bindInput, expectedManifestHash: "stale" })).code).toBe("STALE_MANIFEST")
    const bound = await t.call("update-function-html", bindInput)
    expect(bound.success, bound.error).toBe(true)
    expect(bound.manifest?.functions[0]).toMatchObject({ htmlId: page.selector.sessionId, htmlFile: page.page.htmlFile })
    const args = { reqId, prdFilePath: "/prd/one.md", designPageKey: page.pageKey, expectedManifestHash: bound.manifestHash }
    expect((await t.call("sync-prototype-to-prd", { ...args, prdFilePath: "two.md" })).code).toBe("ACCESS_DENIED")
    expect((await t.call("sync-prototype-to-prd", { reqId, prdFilePath: "one.md",
      workspacePath: item.requirementPath, prototypeFilePath: page.page.htmlFile })).error).toMatch(/超出当前工作区/)
    const synced = await t.call("sync-prototype-to-prd", args)
    expect(synced).toMatchObject({ success: true, sourceRevision: "live" })
    t.sources.get(page.selector.sessionId)!.live = false
    expect(await t.call("sync-prototype-to-prd", args)).toMatchObject({ success: true, sourceRevision: "snapshot" })
    const md = join(item.requirementPath, "prd", "one.md")
    const markdown = readFileSync(md, "utf8")
    expect(markdown.match(/requirement-prototype-html:start/g)).toHaveLength(1)
    expect((await t.call("save-prd-file", { reqId, filePath: "one.md", content: markdown + "\n# Keep" })).success).toBe(true)
    const matched = /\[原型 HTML\]\((.+)\)/.exec(markdown)!
    const exported = resolve(item.requirementPath, "prd", matched[1])
    expect(readFileSync(resolve(exported, "../page.css"), "utf8")).toBe(".title{color:red}")
    const cleared = await t.call("clear-design", { reqId })
    expect(cleared.requirement?.source.design?.pages[0].reviewSnapshot?.generationId).toBe(created.generationId)
    expect(cleared.manifest?.functions[0].prototypeDesignPageKey).toBeUndefined()
    const { getOpenworkDir } = await import("../storage")
    expect(existsSync(join(getOpenworkDir(), "requirements", "design-review", reqId))).toBe(true)
    expect((await t.call("delete", reqId)).success).toBe(true)
    expect(existsSync(join(getOpenworkDir(), "requirements", "design-review", reqId))).toBe(false)
    expect(existsSync(page.page.htmlFile)).toBe(true)
  })
})

describe("Requirement Mode design workspaces", () => {
  it("resolves local, remote, space and Quick Start targets from the Requirement index", async () => {
    const last = realpathSync(mkdtempSync(join(tempHome, "design-last-")))
    const local = realpathSync(mkdtempSync(join(tempHome, "design-local-")))
    const other = realpathSync(mkdtempSync(join(tempHome, "design-other-")))
    const index = join(tempHome, ".cmbcoworkagent", "requirements", "index.json")
    const prior = readFileSync(index, "utf8")
    const item = (reqId: string, requirementPath: string) => ({
      reqId, requirementPath, title: reqId, systemId: "test", threadIds: [], developmentThreadIds: [],
      source: { type: "text", fileName: "", previewPath: "" }, createdAt: "", updatedAt: ""
    })
    try {
      writeFileSync(index, JSON.stringify({ list: [item("req-linked", local), item("req-other", other)] }))
      const resolve = requirements.resolveRequirementDesignWorkspace
      await expect(resolve({ source: "last-work-dir" })).resolves.toBeNull()
      await expect(resolve({ source: "remote", linkedRequirementIds: ["missing"] })).resolves.toBeNull()
      const space = { source: "space", requirementId: "space:org:REQ-1", title: "Checkout" } as const
      await expect(resolve(space)).resolves.toBeNull()
      writeFileSync(index, JSON.stringify({
        ...JSON.parse(readFileSync(index, "utf8")), lastWorkDir: last
      }))
      await expect(resolve({ source: "local", requirementId: "req-linked", workspacePath: local })).resolves.toBe(local)
      await expect(resolve({ source: "local", requirementId: "req-linked", workspacePath: last })).rejects.toThrow("不匹配")
      await expect(resolve({ source: "last-work-dir" })).resolves.toBe(last)
      await expect(resolve({ source: "remote", linkedRequirementIds: ["missing", "req-linked"] })).resolves.toBe(local)
      await expect(resolve({ source: "remote", linkedRequirementIds: ["req-linked", "req-other"] })).resolves.toBe(last)
      const prepared = await handlers.get("requirements:create-design-workspace")!(null, space) as { workspacePath: string }
      expect(dirname(prepared.workspacePath)).toBe(join(last, "requirements"))
      writeFileSync(index, JSON.stringify({
        ...JSON.parse(readFileSync(index, "utf8")), lastWorkDir: other
      }))
      await expect(resolve({ ...space, title: "Renamed", workspacePath: prepared.workspacePath })).resolves.toBe(prepared.workspacePath)
      await expect(resolve({ ...space, workspacePath: local })).rejects.toThrow("已变更")
      const link = join(last, "link")
      symlinkSync(local, link, "junction")
      writeFileSync(index, JSON.stringify({ list: [item("req-link", link)], lastWorkDir: link }))
      await expect(resolve({ source: "local", requirementId: "req-link", workspacePath: link })).rejects.toThrow("符号链接")
      await expect(resolve({ source: "last-work-dir" })).rejects.toThrow("符号链接")
    } finally {
      writeFileSync(index, prior)
    }
  })

  it("preserves a nested requirement after its source design leaves the shared workspace", async () => {
    const workDir = realpathSync(mkdtempSync(join(tempHome, "design-nested-")))
    const create = async (workDir: string, title: string) => {
      const result = await handlers.get("requirements:create")!(null, {
        systemId: "test", title, workDir, source: { type: "text", fileName: "" }
      }) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
      expect(result.success).toBe(true)
      return result.requirement
    }
    const parent = await create(workDir, "原需求")
    const child = await create(parent.requirementPath, "设计生成的需求")
    const prd = join(child.requirementPath, "prd", "keep.md")
    writeFileSync(prd, "# Nested PRD")
    const remove = handlers.get("requirements:delete")!
    await expect(remove(null, parent.reqId)).resolves.toMatchObject({
      success: false, error: expect.stringContaining("其他需求")
    })
    expect(readFileSync(prd, "utf8")).toBe("# Nested PRD")
    await expect(remove(null, child.reqId)).resolves.toMatchObject({ success: true })
    await expect(remove(null, parent.reqId)).resolves.toMatchObject({ success: true })
    await expect(requirements.resolveRequirementDesignWorkspace({ source: "last-work-dir" })).resolves.toBeNull()
  })

  it("checks workspace occupancy before requirements:delete touches a PRD", async () => {
    const workDir = realpathSync(mkdtempSync(join(tempHome, "design-delete-")))
    const created = await handlers.get("requirements:create")!(null, {
      systemId: "test", title: "占用中的需求", workDir, source: { type: "text", fileName: "" }
    }) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    expect(created.success).toBe(true)
    const { reqId, requirementPath } = created.requirement
    const prd = join(requirementPath, "prd", "keep.md")
    mkdirSync(dirname(prd), { recursive: true })
    writeFileSync(prd, "# Retain")
    const service = new DesignSessionWorkspaces(join(workDir, "design-workspaces"))
    const occupied = [join(requirementPath, "nested-design")]
    requirements.registerRequirementHandlers(fakeIpcMain as never, undefined, undefined,
      (root) => service.beginRequirementDeletion(root, occupied))
    try {
      const remove = handlers.get("requirements:delete")!
      await expect(remove(null, reqId)).resolves.toMatchObject({ success: false, error: expect.stringContaining("仍被设计使用") })
      expect(readFileSync(prd, "utf8")).toBe("# Retain")
      occupied.pop()
      await expect(remove(null, reqId)).resolves.toMatchObject({ success: true })
      expect(existsSync(requirementPath)).toBe(false)
    } finally {
      requirements.registerRequirementHandlers(fakeIpcMain as never)
    }
  })
})

describe("draft requirement workspace", () => {
  it("binds draft metadata only after the requirement index is saved, and permits retry", async () => {
    // The fixture must never open the real user's database.
    const storage = await import("../storage")
    expect(storage.getDbPath().startsWith(tempHome + "/")).toBe(true)
    const db = await import("../db")
    await db.initializeDatabase()
    const parent = join(tempHome, "draft-bind-workspace")
    mkdirSync(parent, { recursive: true })
    const create = handlers.get("requirements:create")!
    const attach = handlers.get("requirements:attach-thread")!
    const remove = handlers.get("requirements:delete")!
    const result = await create(null, { creationEntry: "draft", systemId: "sys", title: "新需求草稿", workDir: parent, source: { type: "text", fileName: "" } }) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    expect(result.success).toBe(true)
    const { reqId, requirementPath } = result.requirement
    const createdFacts = () => trackedProductEvent.mock.calls.filter(([event, , properties]) => event === "product.requirement.created" && properties.requirementId === reqId)
    expect(createdFacts()).toHaveLength(0)
    const threadId = "draft-bind-fixture"
    db.createThread(threadId, { title: "新需求草稿", productDraftInit: true, workspacePath: requirementPath })
    try {
      failingIndexWrite.path = join(storage.getOpenworkDir(), "requirements", "index.json")
      try {
        expect(await attach(null, { reqId, threadId })).toMatchObject({ success: false })
      } finally { failingIndexWrite.path = "" }
      expect(JSON.parse(db.getThreadCore(threadId)!.metadata!)).toMatchObject({ productDraftInit: true })
      expect(createdFacts()).toHaveLength(0)
      expect(await attach(null, { reqId, threadId })).toMatchObject({ success: true })
      expect(JSON.parse(db.getThreadCore(threadId)!.metadata!)).toMatchObject({
        productDraftInit: false, requirementId: reqId, requirementSkillPolicy: "all"
      })
      expect(await attach(null, { reqId, threadId })).toMatchObject({ success: true })
      expect(createdFacts()).toHaveLength(1)
      expect(createdFacts()[0]).toMatchObject(["product.requirement.created", "product", { requirementId: reqId, creationEntry: "draft", requirementName: "新需求草稿" }])
      const sync = handlers.get("requirements:sync-manifest")!
      expect(await sync(null, { reqId, manifest: { prd: { status: "generated", name: "规范需求" } } })).toMatchObject({ success: true })
      expect(await sync(null, { reqId, manifest: { prd: { status: "published", name: "规范需求", prDetailUrl: "https://example.test/requirement" } } })).toMatchObject({ success: true })
      expect(createdFacts()).toHaveLength(1)
      for (const event of ["product.prd.generated", "product.requirement.published"]) {
        expect(trackedProductEvent).toHaveBeenCalledWith(event, "product", expect.objectContaining({ requirementId: reqId, creationEntry: "draft" }))
      }
    } finally {
      db.deleteThread(threadId)
      await remove(null, reqId)
      await db.closeDatabase()
    }
  })

  it("renames a draft requirement and only its selected conversation without moving workspace files", async () => {
    const storage = await import("../storage")
    expect(storage.getDbPath().startsWith(tempHome + "/")).toBe(true)
    const db = await import("../db")
    await db.initializeDatabase()
    const parent = join(tempHome, "draft-rename-workspace")
    mkdirSync(parent, { recursive: true })
    const create = handlers.get("requirements:create")!
    const attach = handlers.get("requirements:attach-thread")!
    const rename = handlers.get("requirements:rename")!
    const remove = handlers.get("requirements:delete")!
    const result = await create(null, { creationEntry: "draft", systemId: "sys", title: "原名称", workDir: parent, source: { type: "text", fileName: "" } }) as { success: boolean; requirement: { reqId: string; requirementPath: string } }
    expect(result.success).toBe(true)
    const { reqId, requirementPath } = result.requirement
    const ids = ["rename-draft-active", "rename-draft-other", "rename-unrelated"]
    for (const id of ids) db.createThread(id, { title: id, requirementId: id === ids[2] ? "other" : reqId, workspacePath: requirementPath })
    try {
      for (const threadId of ids.slice(0, 2)) expect(await attach(null, { reqId, threadId })).toMatchObject({ success: true })
      expect(await rename(null, { reqId, title: "错误改名", threadId: ids[2] })).toMatchObject({ success: false })
      expect(await rename(null, { reqId, title: "  新名称  ", threadId: ids[0] })).toMatchObject({ success: true, threadUpdatedAt: expect.any(Number), requirement: { title: "新名称", requirementPath } })
      expect(db.getThreadCore(ids[0])?.title).toBe("新名称")
      expect(JSON.parse(db.getThreadCore(ids[0])!.metadata!)).toMatchObject({ requirementTitle: "新名称", requirementId: reqId })
      expect(db.getThreadCore(ids[1])?.title).toBe(ids[1])
      expect(db.getThreadCore(ids[2])?.title).toBe(ids[2])
      expect(existsSync(requirementPath)).toBe(true)
    } finally {
      for (const id of ids) db.deleteThread(id)
      await remove(null, reqId)
      await db.closeDatabase()
    }
  })

  it("remembers the selected parent without creating a requirement, then allocates a draft-only directory name on create", async () => {
    const parent = join(tempHome, "draft-workspace-parent")
    mkdirSync(parent, { recursive: true })
    const select = handlers.get("requirements:select-work-dir")!
    const get = handlers.get("requirements:get-work-dir")!
    const create = handlers.get("requirements:create")!
    const remove = handlers.get("requirements:delete")!
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [parent] })
    expect(await select(null)).toEqual({ success: true, workDir: parent })
    expect(await get(null)).toBe(parent)
    expect(readdirSync(parent)).toEqual([])
    const result = await create(null, { creationEntry: "draft", systemId: "sys", title: "新需求草稿", workDir: parent, source: { type: "text", fileName: "" } }) as { success: boolean; error?: string; requirement: { reqId: string; requirementPath: string } }
    expect(result.success, result.error).toBe(true)
    expect(result.requirement.requirementPath).toBe(join(parent, "requirements", `draft-${result.requirement.reqId}`))
    expect(existsSync(join(result.requirement.requirementPath, "prd"))).toBe(true)
    expect(await get(null)).toBe(parent)
    await remove(null, result.requirement.reqId)
  })
})
