import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import AdmZip from "adm-zip"
import type { DesignMarketActor } from "../../../shared/design-market"
import { MARKETPLACE_API_PATH } from "../../../shared/marketplace-api"
import { DesignMarketLocalStore } from "./market-local-store"
import { DesignMarketService } from "./market-service"
import { buildFallbackTemplateCoverSvg } from "./market-validation"
import { DesignMarketplaceTransport } from "./marketplace-transport"

const directories: string[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marketplace-transport-test-"))
  directories.push(dir)
  return dir
}

it("shows the failing marketplace route and the redacted server reason", async () => {
  const actor: DesignMarketActor = { userId: "123456", userName: "发布者" }
  const credential = "example-session-id"
  vi.stubGlobal("fetch", async (url: URL) =>
    url.pathname.endsWith("/design-system")
      ? Response.json({ detail: `不支持此资源类型 (${credential})` }, { status: 400 })
      : Response.json({ type: "design-template", items: [] })
  )
  const transport = new DesignMarketplaceTransport(
    "https://market.example",
    new DesignMarketService(temp(), { seedDemo: false }),
    () => credential
  )
  await expect(transport.listCatalog({}, actor)).rejects.toMatchObject({
    statusCode: 400,
    message: `插件市场请求失败（400） · GET ${MARKETPLACE_API_PATH}/list/design-system · 不支持此资源类型 ([REDACTED])`
  })
})

it("publishes Markdown and ZIP through existing marketplace routes with local drafts and remote author checks", async () => {
  const owner: DesignMarketActor = { userId: "123456", userName: "发布者" }
  const reader: DesignMarketActor = { userId: "999999", userName: "浏览者" }
  const records = new Map<string, { form: FormData; file: Blob }>()
  const writes: Array<{ method: string; route: string; filename?: string }> = []
  const credential = (actor: DesignMarketActor) => actor.userId

  vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
    const route = url.pathname.slice(MARKETPLACE_API_PATH.length)
    const token = new Headers(init?.headers).get("Authorization")
    expect(url.pathname.startsWith(MARKETPLACE_API_PATH)).toBe(true)
    expect([owner.userId, reader.userId]).toContain(token)
    if (route.startsWith("/list/")) {
      const type = route.split("/")[2]
      const items = [...records.values()]
        .filter(({ form }) => form.get("resource_type") === type)
        .map(({ form }) => Object.fromEntries([...form].filter(([key]) => key !== "file")))
      return Response.json({ type, items })
    }
    if (route.startsWith("/download/")) {
      const entry = records.get(route.slice("/download/".length))
      return entry ? new Response(entry.file) : new Response(null, { status: 404 })
    }
    const method = init?.method ?? ""
    const form = init?.body as FormData | undefined
    if (method === "DELETE") {
      writes.push({ method, route })
      records.delete(route.slice(1))
      return Response.json({ message: "success" })
    }
    expect(route === "/upload" || method === "PUT").toBe(true)
    const file = form?.get("file")
    expect(file).toBeInstanceOf(Blob)
    const key = `${form?.get("resource_type")}/${form?.get("name")}`
    if (method === "PUT") expect(route).toBe(`/${key}`)
    writes.push({ method, route, filename: (file as File).name })
    records.set(key, { form: form!, file: file as Blob })
    return Response.json({ message: "success" })
  })

  const publisher = new DesignMarketplaceTransport(
    "https://market.example",
    new DesignMarketService(temp(), { seedDemo: false }),
    credential
  )
  const viewer = new DesignMarketplaceTransport(
    "https://market.example",
    new DesignMarketService(temp(), { seedDemo: false }),
    credential
  )
  const draft = await publisher.createSystemDraft(
    { category: "通用基础", markdown: "# 企业工作台" },
    owner
  )
  const systemId = draft.system.systemId
  expect(writes).toHaveLength(0)
  await publisher.publishSystem({ systemId, expectedRevision: draft.draft!.revision }, owner)
  expect(writes[0]).toMatchObject({ method: "POST", route: "/upload", filename: "DESIGN.md" })

  const remote = await viewer.getSystemDetail(systemId, reader)
  expect(remote.markdown).toBe("# 企业工作台")
  expect(remote.system.canEdit).toBe(false)
  await expect(
    viewer.publishSystem({ systemId, expectedRevision: 1 }, reader)
  ).rejects.toMatchObject({ statusCode: 403 })
  await expect(viewer.setSystemStatus(systemId, "unpublished", reader)).rejects.toMatchObject({
    statusCode: 403
  })
  expect(writes).toHaveLength(1)

  const zip = new AdmZip()
  zip.addFile("index.html", Buffer.from("<!doctype html><html><body>模板</body></html>"))
  const staged = await publisher.stageTemplateBlob(zip.toBuffer(), owner)
  const templateDraft = await publisher.createTemplateDraft(
    {
      systemId,
      name: "表格",
      description: "模板",
      scenario: "列表",
      minSystemVersion: "1.0.0",
      defaultEntryPath: staged.defaultEntryPath,
      pages: staged.pages,
      filesCount: staged.filesCount,
      totalBytes: staged.totalBytes,
      framework: staged.framework,
      stagedBlobSha256: staged.sha256,
      coverDataUrl: buildFallbackTemplateCoverSvg("表格", "HTML", "index.html")
    },
    owner
  )
  const templateId = templateDraft.template.templateId
  expect(writes).toHaveLength(1)
  await publisher.publishTemplate(
    { templateId, expectedRevision: templateDraft.draft!.revision },
    owner
  )
  expect(writes[1]).toMatchObject({ method: "POST", route: "/upload", filename: "template.zip" })

  const local = new DesignMarketLocalStore(temp())
  const result = await local.downloadTemplateVersion({
    transport: viewer,
    actor: reader,
    templateId
  })
  expect(result).toMatchObject({
    success: true,
    template: { templateId },
    alsoDownloadedSystem: { systemId }
  })

  const editableOnSecondDevice = await viewer.getSystemDetail(systemId, owner)
  const saved = await viewer.saveSystemDraft(
    {
      ...editableOnSecondDevice.draft!,
      category: "通用基础",
      systemId,
      expectedRevision: editableOnSecondDevice.draft!.revision,
      version: "1.1.0",
      markdown: "# 更新后的规范"
    },
    owner
  )
  await viewer.publishSystem({ systemId, expectedRevision: saved.draft!.revision }, owner)
  expect(writes[2]).toMatchObject({
    method: "PUT",
    route: `/design-system/${systemId}`,
    filename: "DESIGN.md"
  })

  await publisher.setTemplateStatus(templateId, "unpublished", owner)
  expect(writes[3]).toMatchObject({ method: "DELETE", route: `/design-template/${templateId}` })
  expect((await viewer.getSystemDetail(systemId, reader)).templates).toHaveLength(0)
})

it("maps remote legacy system categories to Scheme 1 while preserving template scenarios and ignoring unknown categories", async () => {
  const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
  const legacyCases = [
    { id: "sys_ent", title: "旧企业", category: "企业应用", expected: "中后台系统" },
    { id: "sys_mob", title: "旧移动", category: "移动端", expected: "移动端应用" },
    { id: "sys_data", title: "旧数据", category: "数据展示", expected: "数据可视化" },
    { id: "sys_gen", title: "旧通用", category: "通用", expected: "通用基础" }
  ]

  const zip = new AdmZip()
  zip.addFile("index.html", Buffer.from("<!doctype html><html><body>通用模板</body></html>"))
  const zipBuf = zip.toBuffer()
  const zipSha = createHash("sha256").update(zipBuf).digest("hex")

  const files = new Map<string, Buffer>()
  const systemItems = legacyCases.map((entry, idx) => {
    const md = Buffer.from(`# ${entry.title}\n\n规范 ${idx}`, "utf8")
    const sha = createHash("sha256").update(md).digest("hex")
    files.set(`design-system/${entry.id}`, md)
    return {
      name: entry.id,
      chinese_name: entry.title,
      description: `${entry.title}简介`,
      category: entry.category,
      user_id: `${owner.userId} / ${owner.userName}`,
      version: "1.0.0",
      updated_at: `2026-11-2${idx}T10:00:00.000Z`,
      extra_json: JSON.stringify({
        designMarket: {
          versionId: `msv_${entry.id}`,
          bytes: md.byteLength,
          sha256: sha,
          palette: ["#3B6BE0", "#7E9EF0", "#DAE5FA", "#182B59"],
          changelog: "init"
        }
      })
    }
  })

  const unknownMd = Buffer.from("# 未知分类", "utf8")
  systemItems.push({
    name: "sys_unknown",
    chinese_name: "未知系统",
    description: "应被过滤",
    category: "未知历史分类",
    user_id: `${owner.userId} / ${owner.userName}`,
    version: "1.0.0",
    updated_at: "2026-11-25T10:00:00.000Z",
    extra_json: JSON.stringify({
      designMarket: {
        versionId: "msv_unknown",
        bytes: unknownMd.byteLength,
        sha256: createHash("sha256").update(unknownMd).digest("hex"),
        palette: ["#3B6BE0", "#7E9EF0", "#DAE5FA", "#182B59"],
        changelog: "init"
      }
    })
  })

  files.set("design-template/tpl_generic", zipBuf)
  const templateItems = [
    {
      name: "tpl_generic",
      chinese_name: "通用模板",
      description: "保持场景为通用",
      category: "通用",
      user_id: `${owner.userId} / ${owner.userName}`,
      version: "1.0.0",
      updated_at: "2026-11-26T10:00:00.000Z",
      extra_json: JSON.stringify({
        designMarket: {
          systemId: "sys_ent",
          minSystemVersion: "1.0.0",
          defaultEntryPath: "index.html",
          pages: ["index.html"],
          filesCount: 1,
          framework: "HTML",
          coverDataUrl: buildFallbackTemplateCoverSvg("通用模板", "HTML", "index.html"),
          versionId: "mtv_generic",
          bytes: zipBuf.byteLength,
          sha256: zipSha,
          changelog: "init"
        }
      })
    }
  ]

  vi.stubGlobal("fetch", async (url: URL) => {
    const route = url.pathname.slice(MARKETPLACE_API_PATH.length)
    if (route === "/list/design-system") return Response.json({ type: "design-system", items: systemItems })
    if (route === "/list/design-template") return Response.json({ type: "design-template", items: templateItems })
    if (route.startsWith("/download/")) {
      const content = files.get(route.slice("/download/".length))
      return content ? new Response(new Uint8Array(content)) : new Response(null, { status: 404 })
    }
    return new Response(null, { status: 404 })
  })

  const transport = new DesignMarketplaceTransport(
    "https://market.example",
    new DesignMarketService(temp(), { seedDemo: false }),
    () => "token"
  )

  const catalog = await transport.listCatalog({}, owner)
  expect(catalog.systems.map((s) => [s.systemId, s.category])).toEqual([
    ["sys_gen", "通用基础"],
    ["sys_data", "数据可视化"],
    ["sys_mob", "移动端应用"],
    ["sys_ent", "中后台系统"]
  ])
  expect(catalog.categoryCounts).toMatchObject({
    全部: 4,
    中后台系统: 1,
    移动端应用: 1,
    数据可视化: 1,
    "AI 与智能体": 0,
    官网与内容: 0,
    通用基础: 1
  })

  const filteredCanonical = await transport.listCatalog({ category: "中后台系统" }, owner)
  expect(filteredCanonical.systems.map((s) => s.systemId)).toEqual(["sys_ent"])

  const filteredLegacy = await transport.listCatalog({ category: "企业应用" }, owner)
  expect(filteredLegacy.systems.map((s) => s.systemId)).toEqual(["sys_ent"])

  const detail = await transport.getSystemDetail("sys_ent", owner)
  expect(detail.system.category).toBe("中后台系统")
  expect(detail.templates[0].scenario).toBe("通用")

  const local = new DesignMarketLocalStore(temp())
  const dl = await local.downloadTemplateVersion({
    transport,
    actor: owner,
    templateId: "tpl_generic"
  })
  expect(dl.success).toBe(true)
  expect(dl.alsoDownloadedSystem?.category).toBe("中后台系统")
  expect(dl.template?.scenario).toBe("通用")
})

it("blocks deleteSystem with remote children without sending DELETE, deletes template/system, tolerates 404 retry, and fences stale catalog", async () => {
  const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
  const makeRemoteSystem = (systemId: string, name: string, markdown: string, versionId: string) => ({
    name: systemId,
    chinese_name: name,
    description: "v1",
    category: "中后台系统",
    user_id: `${owner.userId} / ${owner.userName}`,
    version: "1.0.0",
    updated_at: "2026-11-20T00:00:00.000Z",
    extra_json: JSON.stringify({
      designMarket: {
        palette: ["#111111", "#222222", "#333333", "#444444"],
        versionId,
        bytes: Buffer.byteLength(markdown),
        sha256: createHash("sha256").update(markdown).digest("hex"),
        changelog: "init"
      }
    })
  })
  const makeRemoteTemplate = (templateId: string, systemId: string, name: string, versionId: string) => ({
    name: templateId,
    chinese_name: name,
    description: "v1",
    category: "通用",
    user_id: `${owner.userId} / ${owner.userName}`,
    version: "1.0.0",
    updated_at: "2026-11-20T00:00:00.000Z",
    extra_json: JSON.stringify({
      designMarket: {
        systemId,
        minSystemVersion: "1.0.0",
        defaultEntryPath: "index.html",
        pages: ["index.html"],
        filesCount: 1,
        framework: "HTML",
        coverDataUrl: buildFallbackTemplateCoverSvg(name, "HTML", "index.html"),
        versionId,
        bytes: 10,
        sha256: createHash("sha256").update("zip").digest("hex"),
        changelog: "init"
      }
    })
  })

  let systemItems: Array<Record<string, unknown>> = [
    makeRemoteSystem("sys_del", "可删系统", "# 可删系统", "msv_1")
  ]
  let templateItems: Array<Record<string, unknown>> = [
    makeRemoteTemplate("tpl_del", "sys_del", "关联模板", "mtv_1")
  ]
  const deleteCalls: Array<{ route: string; method: string }> = []
  let staleListStarted = false
  let releaseStaleList: () => void = () => {}
  let holdNextSystemList = false
  let force404OnDelete = false

  vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
    const route = url.pathname.slice(MARKETPLACE_API_PATH.length)
    const method = (init?.method ?? "GET").toUpperCase()
    if (route === "/list/design-system" && method === "GET") {
      if (holdNextSystemList) {
        holdNextSystemList = false
        const snapshot = [...systemItems]
        await new Promise<void>((resolve) => {
          releaseStaleList = resolve
          staleListStarted = true
        })
        return Response.json({ type: "design-system", items: snapshot })
      }
      return Response.json({ type: "design-system", items: systemItems })
    }
    if (route === "/list/design-template" && method === "GET") {
      return Response.json({ type: "design-template", items: templateItems })
    }
    if (method === "DELETE") {
      deleteCalls.push({ route, method })
      if (force404OnDelete) {
        return Response.json({ detail: "not found" }, { status: 404 })
      }
      if (route === "/design-template/tpl_del") {
        templateItems = templateItems.filter((item) => item.name !== "tpl_del")
        return Response.json({ ok: true })
      }
      if (route === "/design-system/sys_del") {
        systemItems = systemItems.filter((item) => item.name !== "sys_del")
        return Response.json({ ok: true })
      }
      return Response.json({ detail: "not found" }, { status: 404 })
    }
    return new Response(null, { status: 404 })
  })

  const drafts = new DesignMarketService(temp(), { seedDemo: false })
  const transport = new DesignMarketplaceTransport("https://market.example", drafts, () => "token")

  // Child template in remote list blocks deleteSystem BEFORE sending any DELETE
  await expect(transport.deleteSystem("sys_del", owner)).rejects.toMatchObject({
    code: "VALIDATION"
  })
  expect(deleteCalls).toHaveLength(0)

  // Delete template first, then delete parent system
  await transport.deleteTemplate("tpl_del", owner)
  await transport.deleteSystem("sys_del", owner)
  expect(deleteCalls).toEqual([
    { route: "/design-template/tpl_del", method: "DELETE" },
    { route: "/design-system/sys_del", method: "DELETE" }
  ])
  expect(drafts.hasSystemEntity("sys_del")).toBe(false)
  expect(drafts.hasTemplateEntity("tpl_del")).toBe(false)

  // Retry 404 tolerance when remote is already gone but local pending delete or mirror remains
  systemItems = [makeRemoteSystem("sys_retry", "重删测试", "# retry", "msv_r1")]
  templateItems = [makeRemoteTemplate("tpl_retry", "sys_retry", "重删模板", "mtv_r1")]
  await transport.listCatalog({}, owner)
  expect(drafts.hasSystemEntity("sys_retry")).toBe(true)
  expect(drafts.hasTemplateEntity("tpl_retry")).toBe(true)

  force404OnDelete = true
  await transport.deleteTemplate("tpl_retry", owner)
  expect(drafts.hasTemplateEntity("tpl_retry")).toBe(false)
  expect(drafts.hasPendingDelete("template", "tpl_retry")).toBe(false)
  templateItems = []
  await transport.deleteSystem("sys_retry", owner)
  expect(drafts.hasSystemEntity("sys_retry")).toBe(false)
  expect(drafts.hasPendingDelete("system", "sys_retry")).toBe(false)

  // Anti-resurrection fence: an in-flight catalog refresh holding stale rows before deleteSystem
  // must NOT resurrect sys_fence after deleteSystem commits.
  force404OnDelete = false
  systemItems = [makeRemoteSystem("sys_fence", "防复活系统", "# fence", "msv_f1")]
  await transport.listCatalog({}, owner)

  // Start an in-flight catalog refresh whose system listing response stalls until AFTER delete completes
  holdNextSystemList = true
  const staleCatalogPromise = transport.listCatalog({}, owner)
  while (!staleListStarted) {
    await new Promise((r) => setTimeout(r, 5))
  }
  await transport.deleteSystem("sys_fence", owner)
  // Notice systemItems already dropped sys_fence on remote, while stale snapshot inside loadCatalog still held sys_fence
  releaseStaleList()
  const afterStale = await staleCatalogPromise
  expect(afterStale.systems.map((s) => s.systemId)).not.toContain("sys_fence")
  expect(drafts.hasSystemEntity("sys_fence")).toBe(false)
})

it("keeps child protection active across failed DELETE retries, clears pendingDeletes on 403, and serializes parent delete with child mutations", async () => {
  const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
  const makeRemoteSystem = (systemId: string, name: string, markdown: string, versionId: string) => ({
    name: systemId,
    chinese_name: name,
    description: "v1",
    category: "中后台系统",
    user_id: `${owner.userId} / ${owner.userName}`,
    version: "1.0.0",
    updated_at: "2026-11-20T00:00:00.000Z",
    extra_json: JSON.stringify({
      designMarket: {
        palette: ["#111111", "#222222", "#333333", "#444444"],
        versionId,
        bytes: Buffer.byteLength(markdown),
        sha256: createHash("sha256").update(markdown).digest("hex"),
        changelog: "init"
      }
    })
  })
  const makeRemoteTemplate = (templateId: string, systemId: string, name: string, versionId: string) => ({
    name: templateId,
    chinese_name: name,
    description: "v1",
    category: "通用",
    user_id: `${owner.userId} / ${owner.userName}`,
    version: "1.0.0",
    updated_at: "2026-11-20T00:00:00.000Z",
    extra_json: JSON.stringify({
      designMarket: {
        systemId,
        minSystemVersion: "1.0.0",
        defaultEntryPath: "index.html",
        pages: ["index.html"],
        filesCount: 1,
        framework: "HTML",
        coverDataUrl: buildFallbackTemplateCoverSvg(name, "HTML", "index.html"),
        versionId,
        bytes: 10,
        sha256: createHash("sha256").update("zip").digest("hex"),
        changelog: "init"
      }
    })
  })

  let systemItems: Array<Record<string, unknown>> = [
    makeRemoteSystem("sys_retry_guard", "重试保护系统", "# Retry Guard", "msv_rg1")
  ]
  let templateItems: Array<Record<string, unknown>> = []
  let deleteMode: "500" | "403" | "hold_ok" | "ok" = "500"
  let deleteCount = 0
  let deletePaused = false
  let releaseDelete: () => void = () => {}
  let uploadPaused = false
  let releaseUpload: () => void = () => {}
  let holdUpload = false

  vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
    const route = url.pathname.slice(MARKETPLACE_API_PATH.length)
    const method = (init?.method ?? "GET").toUpperCase()
    if (route === "/list/design-system" && method === "GET") {
      return Response.json({ type: "design-system", items: systemItems })
    }
    if (route === "/list/design-template" && method === "GET") {
      return Response.json({ type: "design-template", items: templateItems })
    }
    if (route === "/upload" && method === "POST") {
      if (holdUpload) {
        holdUpload = false
        await new Promise<void>((resolve) => {
          releaseUpload = resolve
          uploadPaused = true
        })
      }
      return Response.json({ ok: true })
    }
    if (method === "DELETE") {
      deleteCount += 1
      if (deleteMode === "500") return Response.json({ detail: "transient failure" }, { status: 500 })
      if (deleteMode === "403") return Response.json({ detail: "forbidden" }, { status: 403 })
      if (deleteMode === "hold_ok") {
        await new Promise<void>((resolve) => {
          releaseDelete = resolve
          deletePaused = true
        })
      }
      const id = decodeURIComponent(route.split("/").pop() || "")
      systemItems = systemItems.filter((item) => item.name !== id)
      templateItems = templateItems.filter((item) => item.name !== id)
      return Response.json({ ok: true })
    }
    return new Response(null, { status: 404 })
  })

  const drafts = new DesignMarketService(temp(), { seedDemo: false })
  const transport = new DesignMarketplaceTransport("https://market.example", drafts, () => "token")

  // P1-1a: Initial DELETE fails with 500 (sets pendingDeletes); then a child appears remotely ->
  // retry must still enforce child check WITHOUT firing DELETE!
  await transport.listCatalog({}, owner)
  await expect(transport.deleteSystem("sys_retry_guard", owner)).rejects.toMatchObject({ statusCode: 500 })
  expect(deleteCount).toBe(1)
  expect(drafts.hasPendingDelete("system", "sys_retry_guard")).toBe(true)

  templateItems = [makeRemoteTemplate("tpl_late", "sys_retry_guard", "新增子模板", "mtv_late")]
  await expect(transport.deleteSystem("sys_retry_guard", owner)).rejects.toMatchObject({
    code: "VALIDATION"
  })
  expect(deleteCount).toBe(1)

  // P1-1b: When children are gone and remote rejects definitively with 403, clear pendingDeletes
  templateItems = []
  deleteMode = "403"
  await expect(transport.deleteSystem("sys_retry_guard", owner)).rejects.toMatchObject({
    code: "FORBIDDEN"
  })
  expect(deleteCount).toBe(2)
  expect(drafts.hasPendingDelete("system", "sys_retry_guard")).toBe(false)

  // P1-2a: In-flight deleteSystem blocks concurrent createTemplateDraft on the same parent systemId
  const zip = new AdmZip()
  zip.addFile("index.html", Buffer.from("<!doctype html><html><body><h1>Lock</h1></body></html>", "utf8"))
  const staged = drafts.stageTemplateBlob(zip.toBuffer(), owner, "index.html")

  deleteMode = "hold_ok"
  const pendingDelete = transport.deleteSystem("sys_retry_guard", owner)
  while (!deletePaused) {
    await new Promise((r) => setTimeout(r, 5))
  }
  await expect(
    transport.createTemplateDraft(
      {
        systemId: "sys_retry_guard",
        name: "竞态子模板",
        description: "race",
        scenario: "通用",
        minSystemVersion: "1.0.0",
        defaultEntryPath: "index.html",
        pages: staged.pages,
        filesCount: staged.filesCount,
        totalBytes: staged.totalBytes,
        framework: staged.framework,
        stagedBlobSha256: staged.sha256,
        coverDataUrl: buildFallbackTemplateCoverSvg("竞态子模板", "HTML", "index.html"),
        version: "1.0.0"
      },
      owner
    )
  ).rejects.toMatchObject({ code: "CONFLICT" })

  releaseDelete()
  await pendingDelete
  expect(drafts.hasSystemEntity("sys_retry_guard")).toBe(false)

  // P1-2b: In-flight publishTemplate blocks concurrent deleteSystem on parent systemId
  const sysDraft = drafts.createSystemDraft(
    {
      name: "父系统锁测试",
      description: "lock",
      category: "通用基础",
      markdown: "# Parent Lock",
      version: "1.0.0"
    },
    owner
  )
  deleteMode = "ok"
  const sysPub = await transport.publishSystem(
    { systemId: sysDraft.system.systemId, expectedRevision: sysDraft.draft!.revision },
    owner
  )
  systemItems = [
    makeRemoteSystem(sysPub.system.systemId, sysPub.system.name, "# Parent Lock", sysPub.system.latestVersionId!)
  ]
  const tplDraft = await transport.createTemplateDraft(
    {
      systemId: sysPub.system.systemId,
      name: "子发布锁模板",
      description: "lock",
      scenario: "通用",
      minSystemVersion: "1.0.0",
      defaultEntryPath: "index.html",
      pages: staged.pages,
      filesCount: staged.filesCount,
      totalBytes: staged.totalBytes,
      framework: staged.framework,
      stagedBlobSha256: staged.sha256,
      coverDataUrl: buildFallbackTemplateCoverSvg("子发布锁模板", "HTML", "index.html"),
      version: "1.0.0"
    },
    owner
  )
  holdUpload = true
  const publishingTpl = transport.publishTemplate(
    { templateId: tplDraft.template.templateId, expectedRevision: tplDraft.draft!.revision },
    owner
  )
  while (!uploadPaused) {
    await new Promise((r) => setTimeout(r, 5))
  }
  await expect(transport.deleteSystem(sysPub.system.systemId, owner)).rejects.toMatchObject({
    code: "CONFLICT"
  })
  releaseUpload()
  await publishingTpl
})

it("blocks pending-delete retry when child draft is added after remote unpublish, and blocks deleting parent with another local account's draft", async () => {
  const owner: DesignMarketActor = { userId: "100001", userName: "林安" }
  const otherAuthor: DesignMarketActor = { userId: "654321", userName: "陈璐" }
  const makeRemoteSystem = (systemId: string, name: string, markdown: string, versionId: string) => ({
    name: systemId,
    chinese_name: name,
    description: "v1",
    category: "中后台系统",
    user_id: `${owner.userId} / ${owner.userName}`,
    version: "1.0.0",
    updated_at: "2026-11-20T00:00:00.000Z",
    extra_json: JSON.stringify({
      designMarket: {
        palette: ["#111111", "#222222", "#333333", "#444444"],
        versionId,
        bytes: Buffer.byteLength(markdown),
        sha256: createHash("sha256").update(markdown).digest("hex"),
        changelog: "init"
      }
    })
  })

  let systemItems: Array<Record<string, unknown>> = [
    makeRemoteSystem("sys_r2_a", "重试草稿保护", "# A", "msv_a1"),
    makeRemoteSystem("sys_r2_b", "跨账号草稿保护", "# B", "msv_b1")
  ]
  let deleteMode: "500" | "ok" = "500"
  let deleteCalls = 0

  vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
    const route = url.pathname.slice(MARKETPLACE_API_PATH.length)
    const method = (init?.method ?? "GET").toUpperCase()
    if (route === "/list/design-system" && method === "GET") {
      return Response.json({ type: "design-system", items: systemItems })
    }
    if (route === "/list/design-template" && method === "GET") {
      return Response.json({ type: "design-template", items: [] })
    }
    if (method === "DELETE") {
      deleteCalls += 1
      if (deleteMode === "500") return Response.json({ detail: "err" }, { status: 500 })
      const id = decodeURIComponent(route.split("/").pop() || "")
      systemItems = systemItems.filter((item) => item.name !== id)
      return Response.json({ ok: true })
    }
    return new Response(null, { status: 404 })
  })

  const drafts = new DesignMarketService(temp(), { seedDemo: false })
  const transport = new DesignMarketplaceTransport("https://market.example", drafts, () => "token")
  const zip = new AdmZip()
  zip.addFile("index.html", Buffer.from("<!doctype html><html><body><h1>Draft</h1></body></html>", "utf8"))
  const stagedA = drafts.stageTemplateBlob(zip.toBuffer(), owner, "index.html")
  const stagedB = drafts.stageTemplateBlob(zip.toBuffer(), otherAuthor, "index.html")

  await transport.listCatalog({}, owner)

  // Case 1: DELETE fails 500 (sets pendingDeletes), user creates child draft, remote removes parent -> retry must STILL block!
  await expect(transport.deleteSystem("sys_r2_a", owner)).rejects.toMatchObject({ statusCode: 500 })
  expect(drafts.hasPendingDelete("system", "sys_r2_a")).toBe(true)
  const localChildDraft = await transport.createTemplateDraft(
    {
      systemId: "sys_r2_a",
      name: "本地新草稿",
      description: "d",
      scenario: "通用",
      minSystemVersion: "1.0.0",
      defaultEntryPath: "index.html",
      pages: stagedA.pages,
      filesCount: stagedA.filesCount,
      totalBytes: stagedA.totalBytes,
      framework: stagedA.framework,
      stagedBlobSha256: stagedA.sha256,
      coverDataUrl: buildFallbackTemplateCoverSvg("本地新草稿", "HTML", "index.html"),
      version: "1.0.0"
    },
    owner
  )
  // Remote parent is unpublished/removed before retry
  systemItems = systemItems.filter((item) => item.name !== "sys_r2_a")
  deleteMode = "ok"
  await expect(transport.deleteSystem("sys_r2_a", owner)).rejects.toMatchObject({ code: "VALIDATION" })
  expect(drafts.hasSystemEntity("sys_r2_a")).toBe(true)
  expect(drafts.getTemplateDetail(localChildDraft.template.templateId, owner).template.name).toBe("本地新草稿")
  await transport.deleteTemplate(localChildDraft.template.templateId, owner)
  await transport.deleteSystem("sys_r2_a", owner)
  expect(drafts.hasSystemEntity("sys_r2_a")).toBe(false)

  // Case 2: Another local account creates an unpublished child draft under sys_r2_b ->
  // owner deleting sys_r2_b must reject with VALIDATION without sending DELETE!
  const callsBeforeB = deleteCalls
  const otherChildDraft = await transport.createTemplateDraft(
    {
      systemId: "sys_r2_b",
      name: "他人本地草稿",
      description: "other",
      scenario: "通用",
      minSystemVersion: "1.0.0",
      defaultEntryPath: "index.html",
      pages: stagedB.pages,
      filesCount: stagedB.filesCount,
      totalBytes: stagedB.totalBytes,
      framework: stagedB.framework,
      stagedBlobSha256: stagedB.sha256,
      coverDataUrl: buildFallbackTemplateCoverSvg("他人本地草稿", "HTML", "index.html"),
      version: "1.0.0"
    },
    otherAuthor
  )
  await expect(transport.deleteSystem("sys_r2_b", owner)).rejects.toMatchObject({ code: "VALIDATION" })
  expect(deleteCalls).toBe(callsBeforeB)
  expect(drafts.hasSystemEntity("sys_r2_b")).toBe(true)
  expect(drafts.getTemplateDetail(otherChildDraft.template.templateId, otherAuthor).template.name).toBe("他人本地草稿")
})
