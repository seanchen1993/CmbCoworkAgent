import { MARKETPLACE_API_PATH } from "../src/shared/marketplace-api"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import AdmZip from "adm-zip"
import { designBrowserStyles } from "./support/design-browser-styles"
import { build } from "esbuild"
import { createDesignVectorPreviewEsbuildPlugin } from "../scripts/design-vector-preview-runtime-plugin"
import { chromium } from "playwright"
import type {
  DesignMarketActor,
  MarketSystemSummary,
  MarketTemplateSummary
} from "../src/shared/design-market"
import {
  createDesignMarketHttpServer,
  DesignMarketHttpClient
} from "../src/main/services/design/market-http"
import { DesignMarketLocalStore } from "../src/main/services/design/market-local-store"
import { DesignMarketService } from "../src/main/services/design/market-service"
import { buildFallbackTemplateCoverSvg } from "../src/main/services/design/market-validation"
import { DesignSystemLibrary } from "../src/main/services/design/system-library"
import { DesignTemplatePackages } from "../src/main/services/design/template-packages"

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "design-market-ui-"))
const serverDir = path.join(temporary, "market-server")
const localDir = path.join(temporary, "market-local")
const userSystemsDir = path.join(temporary, "user-systems")
const localPackagesDir = path.join(temporary, "local-packages")

const service = new DesignMarketService(serverDir, { seedDemo: false })
const localStore = new DesignMarketLocalStore(localDir)
const userLibrary = new DesignSystemLibrary(userSystemsDir)
const templatePackages = new DesignTemplatePackages(localPackagesDir)

const actors: Record<string, DesignMarketActor> = {
  linan: { userId: "100001", userName: "林安" },
  chenlu: { userId: "654321", userName: "陈璐" }
}
let currentActor: DesignMarketActor = actors.linan

function makeZip(files: Record<string, string>): Buffer {
  const zip = new AdmZip()
  for (const [k, v] of Object.entries(files)) {
    zip.addFile(k, Buffer.from(v, "utf8"))
  }
  return zip.toBuffer()
}

// Seed initial catalog: 企业工作台 (v1.2.0 & v2.0.0) by 林安; 批量导入 by 林安; 筛选表格 (min v1.2.0) by 陈璐
const sysDraft = service.createSystemDraft(
  {
    name: "企业工作台",
    description: "面向企业后台的表单与列表规范",
    category: "中后台系统",
    markdown:
      "# 企业工作台\n\n```css\n:root{--accent:#3B6BE0;--primary:#7E9EF0;--surface:#DAE5FA;--fg:#182B59}\n```",
    version: "1.2.0",
    changelog: "基础规范 v1.2.0"
  },
  actors.linan
)
const sysPub120 = service.publishSystem(
  { systemId: sysDraft.system.systemId, expectedRevision: sysDraft.draft!.revision },
  actors.linan
)
const sysId = sysPub120.system.systemId

const sysDraft200 = service.saveSystemDraft(
  {
    systemId: sysId,
    expectedRevision: sysPub120.draft!.revision,
    name: "企业工作台",
    description: "面向企业后台的表单与列表规范",
    category: "中后台系统",
    markdown: "# 企业工作台 v2\n\n升级主版本规范",
    palette: sysPub120.system.palette,
    version: "2.0.0",
    changelog: "大版本不兼容更新"
  },
  actors.linan
)
const sysPub200 = service.publishSystem(
  { systemId: sysId, expectedRevision: sysDraft200.draft!.revision },
  actors.linan
)
const sysV200Id = sysPub200.versions.find((v) => v.version === "2.0.0")!.versionId

const filterTableZip = makeZip({
  "filter-table.html":
    '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body><h1>筛选表格</h1></body></html>',
  "detail.html":
    '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body><h1>详情页</h1></body></html>',
  "app.css": "body{font-family:sans-serif}"
})
const stagedFilter = service.stageTemplateBlob(filterTableZip, actors.chenlu, "filter-table.html")
const filterDraft = service.createTemplateDraft(
  {
    systemId: sysId,
    name: "筛选表格",
    description: "适用于组合筛选、分页和批量操作的后台列表",
    scenario: "列表",
    minSystemVersion: "1.2.0",
    defaultEntryPath: "filter-table.html",
    pages: stagedFilter.pages,
    filesCount: stagedFilter.filesCount,
    totalBytes: stagedFilter.totalBytes,
    framework: stagedFilter.framework,
    stagedBlobSha256: stagedFilter.sha256,
    coverDataUrl: buildFallbackTemplateCoverSvg("筛选表格", "HTML", "filter-table.html"),
    version: "1.1.0",
    changelog: "支持多入口列表和详情"
  },
  actors.chenlu
)
const filterPub = service.publishTemplate(
  { templateId: filterDraft.template.templateId, expectedRevision: filterDraft.draft!.revision },
  actors.chenlu
)

const batchZip = makeZip({
  "batch.html": "<!doctype html><html><body><h1>批量导入</h1></body></html>"
})
const stagedBatch = service.stageTemplateBlob(batchZip, actors.linan, "batch.html")
const batchDraft = service.createTemplateDraft(
  {
    systemId: sysId,
    name: "批量导入",
    description: "文件导入向导",
    scenario: "流程",
    minSystemVersion: "1.2.0",
    defaultEntryPath: "batch.html",
    pages: stagedBatch.pages,
    filesCount: stagedBatch.filesCount,
    totalBytes: stagedBatch.totalBytes,
    framework: stagedBatch.framework,
    stagedBlobSha256: stagedBatch.sha256,
    coverDataUrl: buildFallbackTemplateCoverSvg("批量导入", "HTML", "batch.html"),
    version: "1.0.0"
  },
  actors.linan
)
service.publishTemplate(
  { templateId: batchDraft.template.templateId, expectedRevision: batchDraft.draft!.revision },
  actors.linan
)

// Start real market HTTP server
const marketCredentials = new Map([
  ["test-session-linan", actors.linan],
  ["test-session-chenlu", actors.chenlu]
])
const marketServer = createDesignMarketHttpServer(
  service,
  (credential) => marketCredentials.get(credential) ?? null
)
await new Promise<void>((resolve) => marketServer.listen(0, "127.0.0.1", resolve))
const marketUrl = `http://127.0.0.1:${(marketServer.address() as AddressInfo).port}`
const transport = new DesignMarketHttpClient(
  marketUrl,
  (actor) =>
    [...marketCredentials].find(([, candidate]) => candidate.userId === actor.userId)?.[0] ?? null
)

// Bundle React UI fixture
const bundle = (
  await build({
    entryPoints: [fileURLToPath(new URL("./support/design-market-fixture.tsx", import.meta.url))],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    tsconfig: "tsconfig.web.json",
    loader: { ".png": "dataurl", ".avif": "dataurl" },
    define: {
      "process.env.NODE_ENV": '"development"',
      "import.meta.url": "location.href",
      "import.meta.env": "{}"
    },
    plugins: [createDesignVectorPreviewEsbuildPlugin()]
  })
).outputFiles[0].contents

const css = await designBrowserStyles()
const uiServer = http.createServer((request, response) => {
  if (request.url === "/app.js") {
    response.setHeader("content-type", "text/javascript")
    response.end(bundle)
  } else if (request.url === "/style.css") {
    response.setHeader("content-type", "text/css")
    response.end(css)
  } else {
    response.end(
      '<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>'
    )
  }
})
await new Promise<void>((resolve) => uiServer.listen(0, "127.0.0.1", resolve))

const executablePath =
  process.env.CHROMIUM_EXECUTABLE_PATH ||
  (fs.existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : undefined)
const browser = await chromium.launch({ headless: true, executablePath })

try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 960 } })
  page.setDefaultTimeout(10000)
  const errors: string[] = []
  page.on("pageerror", (err) => {
    errors.push(err.message)
    console.error("Renderer error:", err.message)
  })

  await page.exposeFunction("fixtureSetActor", (id: string) => {
    currentActor = actors[id] || actors.linan
  })
  await page.exposeFunction("dmGetActor", () => currentActor)
  await page.exposeFunction("dmListCatalog", (query: unknown) =>
    transport.listCatalog(
      (query as Parameters<typeof transport.listCatalog>[0]) || {},
      currentActor
    )
  )
  await page.exposeFunction("dmGetSystemDetail", async (id: string) => {
    try {
      return { success: true, data: await transport.getSystemDetail(id, currentActor) }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  await page.exposeFunction("dmGetTemplateDetail", async (id: string) => {
    try {
      return { success: true, data: await transport.getTemplateDetail(id, currentActor) }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  await page.exposeFunction("dmListDownloaded", async () => {
    try {
      const catalog = await transport.listCatalog({}, currentActor)
      const sysMap = new Map<string, MarketSystemSummary>(
        catalog.systems.map((sys) => [sys.systemId, sys])
      )
      const tplMap = new Map<string, MarketTemplateSummary>()
      const uploads = await transport.listMyUploads(currentActor).catch(() => null)
      for (const s of uploads?.systems ?? []) sysMap.set(s.systemId, s)
      for (const t of uploads?.templates ?? []) tplMap.set(t.templateId, t)
      const uniqueSystemIds = new Set(localStore.getLocalState().templates.map((t) => t.systemId))
      await Promise.all(
        [...uniqueSystemIds].map(async (sid) => {
          const detail = await transport.getSystemDetail(sid, currentActor).catch(() => null)
          if (detail) {
            sysMap.set(detail.system.systemId, detail.system)
            for (const tpl of detail.templates) tplMap.set(tpl.templateId, tpl)
          }
        })
      )
      return localStore.getLocalState({ systems: sysMap, templates: tplMap })
    } catch {
      return localStore.getLocalState()
    }
  })
  await page.exposeFunction("dmListMyUploads", async () => {
    try {
      return { success: true, data: await transport.listMyUploads(currentActor) }
    } catch (e: unknown) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  await page.exposeFunction("dmDeleteSystem", async (systemId: string) => {
    try {
      await transport.deleteSystem(systemId, currentActor)
      return { success: true, data: { deleted: true } }
    } catch (e: unknown) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  await page.exposeFunction("dmDeleteTemplate", async (templateId: string) => {
    try {
      await transport.deleteTemplate(templateId, currentActor)
      return { success: true, data: { deleted: true } }
    } catch (e: unknown) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  await page.exposeFunction("dmUninstallSystem", (localSystemId: string) => {
    try {
      return { success: true, data: localStore.uninstallSystem(localSystemId) }
    } catch (e: unknown) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  await page.exposeFunction("dmUninstallTemplate", (localTemplateId: string) => {
    try {
      const data = localStore.uninstallTemplate(localTemplateId)
      templatePackages.unregisterMarket(localTemplateId)
      return { success: true, data }
    } catch (e: unknown) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  await page.exposeFunction(
    "dmPlanDownload",
    async (
      kind: "system" | "template",
      assetId: string,
      versionId?: string,
      selectedLocalSystemId?: string | null
    ) => {
      try {
        return {
          success: true,
          data: await localStore.planDownload(
            transport,
            currentActor,
            kind,
            assetId,
            versionId,
            selectedLocalSystemId
          )
        }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )
  await page.exposeFunction("dmDownloadSystem", (systemId: string, versionId?: string) =>
    localStore.downloadSystemVersion({ transport, actor: currentActor, systemId, versionId })
  )
  await page.exposeFunction(
    "dmDownloadTemplate",
    (templateId: string, versionId?: string, selectedLocalSystemId?: string | null) =>
      localStore.downloadTemplateVersion({
        transport,
        actor: currentActor,
        templateId,
        versionId,
        selectedLocalSystemId
      })
  )
  await page.exposeFunction(
    "dmSetTemplateVisibility",
    async (
      templateId: string,
      visibility: "visible" | "hidden_by_system_owner",
      reason?: string
    ) => {
      try {
        return {
          success: true,
          data: await transport.setTemplateVisibilityBySystemOwner(
            templateId,
            visibility,
            reason,
            currentActor
          )
        }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )
  await page.exposeFunction("dmCountAffected", (localSystemId: string) =>
    localStore.countAffectedTemplatesForSystemRemoval(localSystemId)
  )
  await page.exposeFunction("dmRemoveSystem", (localSystemId: string) =>
    localStore.removeSystemFromPicker(localSystemId)
  )
  await page.exposeFunction("dmRestoreSystem", (localSystemId: string) =>
    localStore.restoreSystemToPicker(localSystemId)
  )
  await page.exposeFunction("dmListSystems", () => [
    ...userLibrary.list(),
    ...localStore.listAllSystemInfos()
  ])
  await page.exposeFunction("dmReadSystem", (id: string) => {
    const sys = localStore.listAllSystemInfos().find((s) => s.id === id)
    if (sys) {
      return { success: true, system: sys, content: fs.readFileSync(sys.path, "utf8") }
    }
    const local = userLibrary.read(id)
    return { success: true, system: local.info, content: local.content }
  })
  await page.exposeFunction("dmListTemplates", () =>
    localStore.listSelectableTemplateInfos(templatePackages)
  )
  await page.exposeFunction("dmListImportedTemplates", () => templatePackages.list())

  await page.addInitScript("window.__name = (target) => target")
  await page.addInitScript(() => {
    const w = window as unknown as { api: unknown } & Record<
      `dm${string}`,
      (...args: unknown[]) => Promise<unknown>
    >
    w.api = {
      file: {
        select: async () => ({
          canceled: false,
          files: [{ filePath: "/docs/需求规格.md", grant: "g1" }]
        }),
        parseSelectedDocument: async () => ({
          success: true,
          attachment: {
            filename: "需求规格.md",
            mimeType: "text/markdown",
            size: 128,
            content: "# 需求规格"
          }
        }),
        reserveJobs: async (
          _scope: unknown,
          items: Array<{ attachmentId: string; attempt: number }>
        ) =>
          items.map((item) => ({
            token: `design-market-${item.attachmentId}`,
            attachmentId: item.attachmentId,
            attempt: item.attempt
          })),
        activateJob: async () => undefined,
        runJob: async (ticket: { attachmentId: string }) => ({
          filename: "需求规格.md",
          filePath: "",
          mimeType: "text/markdown",
          size: 128,
          content: "# 需求规格",
          truncated: false,
          attachmentId: ticket.attachmentId
        }),
        acceptJob: async () => undefined,
        cancelJob: async () => undefined
      },
      design: {
        listSystems: () => w.dmListSystems(),
        readSystem: (id: string) => w.dmReadSystem(id),
        saveSystem: async () => ({ success: false, error: "unused" }),
        listTemplates: () => w.dmListTemplates(),
        listImportedTemplates: () => w.dmListImportedTemplates(),
        readTemplate: async () => ({ error: "unused" }),
        importTemplate: async () => ({ error: "unused" }),
        updateTemplateAssociation: async () => ({ error: "unused" })
      },
      designMarket: {
        getActor: () => w.dmGetActor(),
        listCatalog: (q: unknown) => w.dmListCatalog(q),
        getSystemDetail: (id: string) => w.dmGetSystemDetail(id),
        getTemplateDetail: (id: string) => w.dmGetTemplateDetail(id),
        listMyUploads: () => w.dmListMyUploads(),
        listDownloaded: () => w.dmListDownloaded(),
        deleteSystem: (id: string) => w.dmDeleteSystem(id),
        deleteTemplate: (id: string) => w.dmDeleteTemplate(id),
        planDownload: (k: "system" | "template", a: string, v?: string, s?: string | null) =>
          w.dmPlanDownload(k, a, v, s),
        downloadSystem: (s: string, v?: string) => w.dmDownloadSystem(s, v),
        downloadTemplate: (t: string, v?: string, s?: string | null) =>
          w.dmDownloadTemplate(t, v, s),
        cancelDownload: async () => false,
        setTemplateVisibilityBySystemOwner: (
          t: string,
          v: "visible" | "hidden_by_system_owner",
          r?: string
        ) => w.dmSetTemplateVisibility(t, v, r),
        countAffectedTemplatesForSystemRemoval: (id: string) => w.dmCountAffected(id),
        removeSystemFromPicker: (id: string) => w.dmRemoveSystem(id),
        restoreSystemToPicker: (id: string) => w.dmRestoreSystem(id),
        uninstallSystem: (id: string) => w.dmUninstallSystem(id),
        uninstallTemplate: (id: string) => w.dmUninstallTemplate(id),
        onDownloadProgress: () => () => {}
      }
    }
  })

  const uiPort = (uiServer.address() as AddressInfo).port
  await page.goto(`http://127.0.0.1:${uiPort}`)

  // Scenario 1 & 2: Standalone market as ChenLu -> Scheme 1 category tabs, edit visibility, static img only, search nested hit
  await page.getByLabel("切换测试账号").selectOption("chenlu")
  await page.getByRole("button", { name: "进入独立市场", exact: true }).click()
  const categoryTablist = page.getByRole("tablist", { name: "设计系统分类" })
  const expectedCategories = [
    "中后台系统",
    "移动端应用",
    "数据可视化",
    "AI 与智能体",
    "官网与内容",
    "通用基础"
  ]
  for (const label of expectedCategories) {
    await categoryTablist.getByRole("tab", { name: new RegExp(`^${label}\\s*\\d+$`) }).waitFor()
  }
  await categoryTablist.getByRole("tab", { name: /^AI 与智能体\s*0$/ }).click()
  await page.getByText("0 个设计系统", { exact: true }).waitFor()
  await categoryTablist.getByRole("tab", { name: /^中后台系统\s*1$/ }).click()
  await page.getByText("1 个设计系统", { exact: true }).waitFor()
  await page.getByTestId(`market-system-card-${sysId}`).waitFor()
  await categoryTablist.getByRole("tab", { name: /^全部\s*1$/ }).click()

  await page.getByRole("textbox", { name: "搜索设计系统或模板" }).fill("筛选表格")
  await page.getByText("匹配到的所属模板").waitFor()
  // No template iframe rendered on market browse!
  assert.equal(await page.locator("iframe").count(), 0)
  assert.ok((await page.locator("img").count()) >= 1)

  await page
    .getByTestId(`market-system-card-${sysId}`)
    .getByRole("button", { name: "详情", exact: true })
    .click()
  await page.getByRole("heading", { name: "企业工作台" }).waitFor()
  assert.equal(await page.getByRole("button", { name: "编辑设计系统" }).count(), 0)
  // ChenLu sees 编辑 on her own template card, NOT on 林安's 批量导入
  const chenluCard = page.getByTestId(`market-template-card-${filterPub.template.templateId}`)
  const batchCard = page.getByTestId(`market-template-card-${batchDraft.template.templateId}`)
  assert.equal(await chenluCard.getByRole("button", { name: "编辑" }).count(), 1)
  assert.equal(await batchCard.getByRole("button", { name: "编辑" }).count(), 0)

  // Direct HTTP call by ChenLu trying to edit LinAn's system returns 403
  const directForbidden = await fetch(
    `${marketUrl}${MARKETPLACE_API_PATH}/design/systems/${sysId}/draft`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        Authorization: "test-session-chenlu"
      },
      body: JSON.stringify({
        expectedRevision: 1,
        name: "非法修改",
        description: "x",
        category: "中后台系统",
        markdown: "# x",
        palette: ["#111111", "#222222", "#333333", "#444444"],
        version: "3.0.0",
        changelog: ""
      })
    }
  )
  assert.equal(directForbidden.status, 403)

  // Open template detail (undownloaded): static preview img only, 0 iframes
  await chenluCard.getByRole("button", { name: "详情与预览" }).click()
  await page.getByText("v1.2.0 及以上，低于 v2.0.0").waitFor()
  assert.equal(await page.locator("iframe").count(), 0)

  // Switch to LinAn: verify editor category select defaults & options, then hide ChenLu's template and restore it
  await page.getByLabel("切换测试账号").selectOption("linan")
  await page.getByRole("button", { name: "上传设计系统", exact: true }).click()
  const categorySelect = page.getByLabel("设计系统分类选择")
  assert.equal(await categorySelect.inputValue(), "中后台系统")
  assert.deepEqual(await categorySelect.locator("option").allTextContents(), expectedCategories)
  await page.getByRole("button", { name: "← 返回", exact: true }).click()

  await page
    .getByTestId(`market-system-card-${sysId}`)
    .getByRole("button", { name: "详情", exact: true })
    .click()
  await page
    .getByTestId(`market-template-card-${filterPub.template.templateId}`)
    .getByRole("button", { name: "隐藏" })
    .click()
  await page.getByPlaceholder("请输入隐藏展示原因（必填）").fill("测试隐藏展示")
  await page.getByRole("button", { name: "确认隐藏", exact: true }).click()
  await page.getByText(/已由系统作者隐藏/).waitFor()
  await page
    .getByTestId(`market-template-card-${filterPub.template.templateId}`)
    .getByRole("button", { name: "恢复展示" })
    .click()

  // Scenario 3: Draft with uploaded requirement attachment + Market Overlay download + form preservation
  await page.getByRole("button", { name: "进入新建设计", exact: true }).click()
  const draft = page.getByTestId("design-draft")
  const draftFile = draft.getByText("需求规格.md", { exact: true })
  const openMarket = async (): Promise<void> => {
    const header = page.locator("header").first()
    const systemEntry = header
      .getByRole("button", { name: /^(选择设计系统：|设计系统库$)/ })
      .first()
    assert.equal(await header.getByRole("button", { name: "设计资源", exact: true }).count(), 0)
    await systemEntry.click()
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "浏览设计资源", exact: true })
      .click()
  }
  await page.getByRole("button", { name: "设计设置" }).click()
  await page.getByRole("button", { name: "上传需求文件", exact: true }).click()
  await draftFile.waitFor()
  await page.keyboard.press("Escape")
  await openMarket()
  await page.getByRole("dialog", { name: "设计资源浮层" }).waitFor()
  await page
    .getByTestId(`market-system-card-${sysId}`)
    .getByRole("button", { name: "详情", exact: true })
    .click()
  await page
    .getByTestId(`market-template-card-${filterPub.template.templateId}`)
    .getByRole("button", { name: "下载模板" })
    .click()
  await page.getByText(/已下载模板「筛选表格」/).waitFor()
  await page.getByRole("button", { name: "返回新建设计", exact: true }).first().click()

  await draftFile.waitFor()
  const v120Local = localStore.listAllSystemInfos().find((s) => s.marketVersion === "1.2.0")!
  const systemPicker = page.getByRole("button", { name: /^选择设计系统：/ })
  await systemPicker.click()
  await page.locator("#design-system-tab-market").click()
  await page.getByRole("button", { name: "用于本次设计", exact: true }).click()
  await draft.getByRole("button", { name: "选择模板", exact: true }).click()
  const templates = page.getByRole("dialog", { name: "关联页面模板" })
  await templates.getByRole("button", { name: "选择模板", exact: true }).click()
  await templates.getByText("来自设计资源", { exact: true }).waitFor()
  await templates.getByRole("button", { name: "选择筛选表格模板预览", exact: true }).click()
  await templates.getByLabel("市场模板入口页").selectOption("detail.html")
  await templates.getByRole("button", { name: "关联此模板" }).click()
  await draft.getByRole("button", { name: "更换页面模板：筛选表格" }).waitFor()
  await draftFile.waitFor()

  // Scenario 4: Download v2.0.0 and switch within the same system -> template greyed out & cleared
  await localStore.downloadSystemVersion({
    transport,
    actor: actors.linan,
    systemId: sysId,
    versionId: sysV200Id
  })
  await openMarket()
  await page.getByRole("button", { name: "返回新建设计", exact: true }).first().click()
  const v200Local = localStore.listAllSystemInfos().find((s) => s.marketVersion === "2.0.0")!
  await systemPicker.click()
  await page.getByLabel("切换已下载版本").selectOption(v200Local.id)
  await page.getByText(/设计资源 · v2.0.0 · 只读/).waitFor()
  await page.getByRole("button", { name: "用于本次设计", exact: true }).click()
  await draft.getByRole("button", { name: "选择模板", exact: true }).click()
  await templates.getByRole("button", { name: "选择模板", exact: true }).click()
  await templates
    .getByText(/最低适配 v1\.2\.0/)
    .first()
    .waitFor()
  assert.equal(
    await templates.getByRole("button", { name: /筛选表格.*来自设计资源/ }).isDisabled(),
    true
  )
  await templates.getByRole("button", { name: "取消", exact: true }).click()
  await page.getByRole("button", { name: "刷新本地资产", exact: true }).click()
  // Switch back to v1.2.0 and pick template inside editor's DesignTemplateDialog
  await page.getByLabel("测试直接切换系统版本").selectOption(v120Local.id)
  await page.getByRole("button", { name: "进入编辑器模板弹窗", exact: true }).click()
  await page.getByRole("button", { name: "打开关联页面模板", exact: true }).click()
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "选择筛选表格模板预览", exact: true })
    .click()
  await page.getByRole("button", { name: "关联此模板", exact: true }).click()
  const editorOut = JSON.parse((await page.getByTestId("editor-template").textContent()) || "{}")
  assert.equal(editorOut.name, "筛选表格")

  // Scenario 5: Uninstall compatible systems -> 需补齐设计系统 -> repair restores + stale picker reset
  await page.getByRole("button", { name: "进入独立市场", exact: true }).click()
  const nav = page.getByRole("navigation", { name: "设计资源导航" })
  await nav.getByRole("button", { name: /^已下载/ }).click()
  const sysSection = page.locator("section").filter({ hasText: "已下载的设计系统" })
  const v200Row = sysSection
    .locator("div.rounded-xl")
    .filter({ has: page.getByText("v2.0.0", { exact: true }) })
  await v200Row.getByRole("button", { name: "卸载", exact: true }).click()
  await page.getByRole("button", { name: "确认卸载", exact: true }).click()
  await v200Row.waitFor({ state: "detached" })

  const v120Row = sysSection
    .locator("div.rounded-xl")
    .filter({ has: page.getByText("v1.2.0", { exact: true }) })
  await v120Row.getByRole("button", { name: "卸载", exact: true }).click()
  await page.getByRole("button", { name: "确认卸载", exact: true }).click()
  await v120Row.waitFor({ state: "detached" })

  await page.getByText(/需补齐设计系统/).waitFor()
  await page.getByRole("button", { name: "补齐设计系统", exact: true }).click()
  await page.getByText(/已下载模板「筛选表格」/).waitFor()
  await page.getByText(/需补齐设计系统/).waitFor({ state: "detached" })

  // Launch from a group overview. The real market nonce must select a standalone draft exactly once.
  const repairedV120 = localStore.listAllSystemInfos().find((s) => s.marketVersion === "1.2.0")!
  await page.getByRole("button", { name: "进入新建设计", exact: true }).click()
  await page.getByRole("button", { name: "新建分组", exact: true }).click()
  await page.getByLabel("名称", { exact: true }).fill("市场入口分组")
  await page.getByRole("button", { name: "保存", exact: true }).click()
  await page.getByRole("heading", { name: "市场入口分组" }).waitFor()
  await openMarket()
  const overlay = page.getByRole("dialog", { name: "设计资源浮层" })
  await overlay.getByRole("button", { name: /^已下载/ }).click()
  page.once("dialog", (dialog) => {
    assert.match(dialog.message(), /替换草稿/)
    void dialog.accept()
  })
  await overlay.getByRole("button", { name: "用此系统新建设计", exact: true }).click()
  await draft.waitFor()
  await page.getByRole("button", { name: "选择设计系统：企业工作台" }).waitFor()
  await page.waitForFunction(() => Reflect.get(window, "pendingMarketCreate")() === null)
  const marketDraft = await page.evaluate(() => Reflect.get(window, "workspaceTarget")().draft)
  assert.equal(marketDraft.groupId, null)
  assert.equal(marketDraft.state.selectedDesignSystemId, repairedV120.id)
  assert.equal(await page.evaluate(() => Reflect.get(window, "workspaceCalls").prompts), 0)
  await openMarket()
  const overlayDialog = page.getByRole("dialog", { name: "设计资源浮层" })
  await overlayDialog.waitFor()
  await overlayDialog
    .getByRole("navigation", { name: "设计资源导航" })
    .getByRole("button", { name: /^已下载/ })
    .click()
  const overlayV120Row = overlayDialog
    .locator("section")
    .filter({ hasText: "已下载的设计系统" })
    .locator("div.rounded-xl")
    .filter({ has: page.getByText("v1.2.0", { exact: true }) })
  await overlayV120Row.getByRole("button", { name: "卸载", exact: true }).click()
  await page.getByRole("button", { name: "确认卸载", exact: true }).click()
  await overlayV120Row.waitFor({ state: "detached" })
  await page.getByRole("button", { name: "返回新建设计", exact: true }).first().click()
  await page.getByRole("button", { name: "选择设计系统：未选择" }).waitFor()
  assert.equal(
    await page.evaluate(() => Reflect.get(window, "workspaceTarget")().draft.draftId),
    marketDraft.draftId
  )

  // Scenario 6: App-market 3-state UI (下载 -> 卸载 -> 可更新至 + 更新 + 卸载) on Home, Detail & Downloaded
  const updDraft100 = service.createSystemDraft(
    {
      name: "更新测试系统",
      description: "验证三态按钮与版本更新",
      category: "中后台系统",
      markdown: "# 更新测试系统 v1.0.0",
      version: "1.0.0",
      changelog: "初始版本"
    },
    actors.chenlu
  )
  const updPub100 = service.publishSystem(
    { systemId: updDraft100.system.systemId, expectedRevision: updDraft100.draft!.revision },
    actors.chenlu
  )
  const updSysId = updPub100.system.systemId

  await page.getByRole("button", { name: "进入独立市场", exact: true }).click()
  await nav.getByRole("button", { name: "设计系统", exact: true }).click()
  const updCard = page.getByTestId(`market-system-card-${updSysId}`)
  await updCard.waitFor()
  assert.equal(await updCard.getByRole("button", { name: "下载", exact: true }).count(), 1)
  assert.equal(await updCard.getByRole("button", { name: "卸载", exact: true }).count(), 0)
  assert.equal(await updCard.getByRole("button", { name: "更新", exact: true }).count(), 0)

  await updCard.getByRole("button", { name: "下载", exact: true }).click()
  await page.getByText(/已下载「更新测试系统」/).waitFor()
  assert.equal(await updCard.getByRole("button", { name: "卸载", exact: true }).count(), 1)
  assert.equal(await updCard.getByRole("button", { name: "下载", exact: true }).count(), 0)
  assert.equal(await updCard.getByRole("button", { name: "更新", exact: true }).count(), 0)

  const updDraft110 = service.saveSystemDraft(
    {
      systemId: updSysId,
      expectedRevision: updPub100.draft!.revision,
      name: "更新测试系统",
      description: "验证三态按钮与版本更新",
      category: "中后台系统",
      markdown: "# 更新测试系统 v1.1.0",
      palette: updPub100.system.palette,
      version: "1.1.0",
      changelog: "升级次版本"
    },
    actors.chenlu
  )
  service.publishSystem(
    { systemId: updSysId, expectedRevision: updDraft110.draft!.revision },
    actors.chenlu
  )

  await nav.getByRole("button", { name: "我的上传", exact: true }).click()
  await nav.getByRole("button", { name: "设计系统", exact: true }).click()
  await updCard.getByText("可更新至 v1.1.0", { exact: true }).waitFor()
  assert.equal(await updCard.getByRole("button", { name: "更新", exact: true }).count(), 1)
  assert.equal(await updCard.getByRole("button", { name: "卸载", exact: true }).count(), 1)

  await nav.getByRole("button", { name: /^已下载/ }).click()
  const updDownloadedRow = page
    .locator("section")
    .filter({ hasText: "已下载的设计系统" })
    .locator("div.rounded-xl")
    .filter({ hasText: "更新测试系统" })
  await updDownloadedRow.getByText("可更新至 v1.1.0", { exact: true }).waitFor()
  await updDownloadedRow.getByRole("button", { name: "更新", exact: true }).click()
  await page.getByText(/已下载「更新测试系统」1\.1\.0/).waitFor()
  assert.equal(await updDownloadedRow.getByRole("button", { name: "更新", exact: true }).count(), 0)
  const updV110Row = updDownloadedRow.filter({ has: page.getByText("v1.1.0", { exact: true }) })
  await updV110Row.waitFor()
  assert.equal(await updV110Row.getByRole("button", { name: "卸载", exact: true }).count(), 1)

  // Uninstalling v1.1.0 directly on 已下载 immediately restores 可更新至 v1.1.0 on remaining v1.0.0 row
  await updV110Row.getByRole("button", { name: "卸载", exact: true }).click()
  await page.getByRole("button", { name: "确认卸载", exact: true }).click()
  await updV110Row.waitFor({ state: "detached" })
  await updDownloadedRow.getByText("可更新至 v1.1.0", { exact: true }).waitFor()
  assert.equal(await updDownloadedRow.getByRole("button", { name: "更新", exact: true }).count(), 1)
  await updDownloadedRow.getByRole("button", { name: "更新", exact: true }).click()
  await updV110Row.waitFor()

  // Publish template under 更新测试系统 -> test 3-state UI on template card & detail, then test author Delete
  const childZip = makeZip({
    "index.html": "<!doctype html><html><body><h1>子模板 v1</h1></body></html>"
  })
  const stagedChild = service.stageTemplateBlob(childZip, actors.chenlu, "index.html")
  const childDraft = service.createTemplateDraft(
    {
      systemId: updSysId,
      name: "可删子模板",
      description: "用于验证模板三态与删除",
      scenario: "通用",
      minSystemVersion: "1.0.0",
      defaultEntryPath: "index.html",
      pages: stagedChild.pages,
      filesCount: stagedChild.filesCount,
      totalBytes: stagedChild.totalBytes,
      framework: stagedChild.framework,
      stagedBlobSha256: stagedChild.sha256,
      coverDataUrl: buildFallbackTemplateCoverSvg("可删子模板", "HTML", "index.html"),
      version: "1.0.0"
    },
    actors.chenlu
  )
  const childPub = service.publishTemplate(
    { templateId: childDraft.template.templateId, expectedRevision: childDraft.draft!.revision },
    actors.chenlu
  )
  const childTplId = childPub.template.templateId

  await nav.getByRole("button", { name: "设计系统", exact: true }).click()
  await updCard.getByRole("button", { name: "详情", exact: true }).click()
  await page.getByRole("heading", { name: "更新测试系统" }).waitFor()
  const childTplCard = page.getByTestId(`market-template-card-${childTplId}`)
  await childTplCard.getByRole("button", { name: "详情与预览", exact: true }).click()
  await page.getByRole("button", { name: "下载模板", exact: true }).click()
  await page.getByText(/已下载模板「可删子模板」/).waitFor()
  await page.getByText("已下载最新版", { exact: true }).waitFor()
  assert.equal(await page.getByRole("button", { name: "卸载", exact: true }).count(), 2)
  await page.getByRole("button", { name: "卸载", exact: true }).first().click()
  await page.getByRole("button", { name: "确认卸载", exact: true }).click()
  await page.getByRole("button", { name: "下载模板", exact: true }).waitFor()

  // Scenario 7: Author delete (draft -> template -> system) & local download preserved
  const draftToDelete = service.createSystemDraft(
    {
      name: "待删系统草稿",
      description: "未发布草稿",
      category: "通用基础",
      markdown: "# 待删草稿",
      version: "1.0.0"
    },
    actors.chenlu
  )
  await page.getByLabel("切换测试账号").selectOption("chenlu")
  await nav.getByRole("button", { name: "我的上传", exact: true }).click()
  const draftRow = page
    .locator("section")
    .filter({ hasText: "我上传的设计系统" })
    .locator("div.rounded-xl")
    .filter({ hasText: draftToDelete.system.name })
  await draftRow.getByRole("button", { name: "删除草稿", exact: true }).click()
  await page.getByRole("button", { name: "确认删除草稿", exact: true }).click()
  await draftRow.waitFor({ state: "detached" })
  assert.equal(await page.locator('[role="alert"]').count(), 0)

  // ChenLu deletes 筛选表格 from template detail while LinAn already has it downloaded locally
  const filterUploadRow = page
    .locator("section")
    .filter({ hasText: "我上传的模板" })
    .locator("div.rounded-xl")
    .filter({ hasText: "筛选表格" })
  await filterUploadRow.getByRole("button", { name: "查看", exact: true }).click()
  await page.getByRole("heading", { name: "筛选表格" }).waitFor()
  await page.getByRole("button", { name: "删除", exact: true }).click()
  await page.getByRole("button", { name: "确认删除", exact: true }).click()
  await page.getByRole("heading", { name: "企业工作台" }).waitFor()
  assert.equal(await page.locator('[role="alert"]').count(), 0)

  // ChenLu deletes 可删子模板 inside system_detail, then deletes 更新测试系统 from system_detail
  await nav.getByRole("button", { name: "设计系统", exact: true }).click()
  await updCard.getByRole("button", { name: "详情", exact: true }).click()
  await page.getByRole("heading", { name: "更新测试系统" }).waitFor()
  await childTplCard.getByRole("button", { name: "删除", exact: true }).click()
  await page.getByRole("button", { name: "确认删除", exact: true }).click()
  await childTplCard.waitFor({ state: "detached" })

  // Delete the system itself from system_detail -> routes cleanly to home without alert
  await page.getByRole("button", { name: "删除", exact: true }).first().click()
  await page.getByRole("button", { name: "确认删除", exact: true }).click()
  await updCard.waitFor({ state: "detached" })
  assert.equal(await page.locator('[role="alert"]').count(), 0)

  // Switch back to LinAn -> verify locally downloaded 筛选表格 is preserved despite market delete
  await page.getByLabel("切换测试账号").selectOption("linan")
  await nav.getByRole("button", { name: /^已下载/ }).click()
  await page
    .locator("section")
    .filter({ hasText: "已下载的模板" })
    .getByText("筛选表格", { exact: true })
    .waitFor()

  assert.deepEqual(errors, [])
  console.log("PASS design market UI, auth/403, 3-state, uninstall, delete & repair E2E")
} finally {
  await browser.close()
  await new Promise<void>((resolve) => uiServer.close(() => resolve()))
  await new Promise<void>((resolve) => marketServer.close(() => resolve()))
  fs.rmSync(temporary, { recursive: true, force: true })
}
