import { createHash } from "node:crypto"
import { Readable } from "node:stream"
import {
  DESIGN_MARKET_SCENARIOS,
  DESIGN_MARKET_SYSTEM_MAX_BYTES,
  DESIGN_MARKET_TEMPLATE_ZIP_MAX_BYTES,
  normalizeDesignMarketCategory,
  normalizeMarketAccountId,
  type DesignMarketActor,
  type MarketCatalogQuery,
  type MarketCreateTemplateDraftInput,
  type MarketPublishSystemInput,
  type MarketPublishTemplateInput,
  type MarketSaveTemplateDraftInput,
  type MarketSystemDetail,
  type MarketSystemVersionRecord,
  type MarketTemplateDetail,
  type MarketTemplateVersionRecord,
  type MarketVersionRecord
} from "../../../shared/design-market"
import { normalizeSemVer, parseSemVer } from "../../../shared/design-market-semver"
import { marketplaceApiUrl, marketplaceEndpoints } from "../../../shared/marketplace-api"
import { redactAndTruncateSensitiveText } from "../../log-redaction"
import { LocalDesignMarketTransport } from "./market-http"
import {
  DesignMarketService,
  MarketServiceError,
  type MarketplaceSystemSnapshot,
  type MarketplaceTemplateSnapshot
} from "./market-service"
import { validatePalette } from "./market-validation"

const resourceTypes = { system: "design-system", template: "design-template" } as const
type Kind = keyof typeof resourceTypes
type Actor = DesignMarketActor | null
type MarketMetadata =
  | Omit<MarketSystemVersionRecord, keyof MarketVersionRecord | "markdown">
  | (Omit<MarketTemplateVersionRecord, keyof MarketVersionRecord> & { systemId: string })

interface MarketplaceItem {
  name?: string
  chinese_name?: string
  description?: string
  category?: string
  user_id?: string
  version?: string
  created_at?: string
  updated_at?: string
  extra_json?: string
  canDelete?: boolean
}

type MarketplaceCatalog = Record<Kind, MarketplaceItem[]>

async function readMarketplaceFailure(response: Response, credential: string): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 4096) return ""
      chunks.push(value)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    const detail = [body?.detail, body?.message, body?.error].find(
      (value): value is string => typeof value === "string" && Boolean(value.trim())
    )
    return detail
      ? redactAndTruncateSensitiveText(detail.replaceAll(credential, "[REDACTED]").trim(), 240)
      : ""
  } catch {
    return ""
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function checkMetadata(item: MarketplaceItem, maxBytes: number) {
  const version = parseSemVer(item.version)
  const ownerId = normalizeMarketAccountId(item.user_id)
  if (!item.name || !/^[a-zA-Z0-9_-]{1,128}$/.test(item.name) || !version || !ownerId) return null
  try {
    const data = JSON.parse(item.extra_json || "{}").designMarket
    if (
      !data ||
      typeof data.versionId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(data.versionId) ||
      !Number.isSafeInteger(data.bytes) ||
      data.bytes <= 0 ||
      data.bytes > maxBytes ||
      typeof data.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(data.sha256)
    )
      return null
    const ownerName = item.user_id?.split("/")[1]?.trim() || ownerId
    const record: MarketVersionRecord = {
      versionId: data.versionId,
      version: normalizeSemVer(item.version),
      bytes: data.bytes,
      sha256: data.sha256,
      changelog: typeof data.changelog === "string" ? data.changelog : "",
      createdAt: item.updated_at || item.created_at || "",
      createdById: ownerId,
      createdByName: ownerName
    }
    return { data, record, ownerId, ownerName }
  } catch {
    return null
  }
}

function readSystem(item: MarketplaceItem): MarketplaceSystemSnapshot | null {
  const parsed = checkMetadata(item, DESIGN_MARKET_SYSTEM_MAX_BYTES)
  const category = normalizeDesignMarketCategory(item.category)
  if (!parsed || !category) return null
  try {
    const palette = validatePalette(parsed.data.palette)
    return {
      systemId: item.name!,
      name: item.chinese_name || item.name!,
      description: item.description || "",
      category,
      ownerId: parsed.ownerId,
      ownerName: parsed.ownerName,
      palette,
      record: { ...parsed.record, markdown: "", palette }
    }
  } catch {
    return null
  }
}

function readTemplate(item: MarketplaceItem): MarketplaceTemplateSnapshot | null {
  const parsed = checkMetadata(item, DESIGN_MARKET_TEMPLATE_ZIP_MAX_BYTES)
  const scenario = DESIGN_MARKET_SCENARIOS.find((value) => value === item.category)
  if (!parsed || !scenario) return null
  const {
    systemId,
    minSystemVersion,
    defaultEntryPath,
    pages,
    filesCount,
    framework,
    coverDataUrl
  } = parsed.data
  if (
    typeof systemId !== "string" ||
    typeof minSystemVersion !== "string" ||
    !parseSemVer(minSystemVersion) ||
    typeof defaultEntryPath !== "string" ||
    !Array.isArray(pages) ||
    !pages.includes(defaultEntryPath) ||
    !pages.every((entry) => typeof entry === "string") ||
    !Number.isSafeInteger(filesCount) ||
    typeof framework !== "string" ||
    typeof coverDataUrl !== "string" ||
    (coverDataUrl &&
      !/^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(coverDataUrl))
  )
    return null
  return {
    templateId: item.name!,
    name: item.chinese_name || item.name!,
    description: item.description || "",
    scenario,
    systemId,
    ownerId: parsed.ownerId,
    ownerName: parsed.ownerName,
    record: {
      ...parsed.record,
      minSystemVersion,
      defaultEntryPath,
      pages,
      filesCount,
      framework,
      coverDataUrl
    }
  }
}

/** Drafts and validation stay local. Only published assets are stored by the shared marketplace. */
export class DesignMarketplaceTransport extends LocalDesignMarketTransport {
  private readonly baseUrl: string | null
  private readonly publishing = new Set<string>()
  private pendingCatalog?: { account: string; result: Promise<MarketplaceCatalog> }
  private mutationEpoch = 0
  private readonly deletedEpochs = new Map<string, number>()

  constructor(
    baseUrl: string | undefined,
    private readonly drafts: DesignMarketService,
    private readonly credential: (actor: DesignMarketActor) => string | null
  ) {
    super(drafts)
    this.baseUrl = marketplaceApiUrl(baseUrl)
  }

  private async request(route: string, actor: Actor, options: RequestInit = {}): Promise<Response> {
    if (!this.baseUrl) throw new MarketServiceError(503, "OFFLINE", "插件市场服务地址未配置")
    const token = actor && this.credential(actor)
    if (!token) throw new MarketServiceError(401, "UNAUTHORIZED", "请登录后访问设计市场")
    const url = new URL(this.baseUrl + route)
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) {
      throw new MarketServiceError(503, "OFFLINE", "插件市场服务必须使用 HTTPS")
    }
    const response = await fetch(url, {
      ...options,
      redirect: "error",
      signal: options.signal ?? AbortSignal.timeout(30_000),
      headers: { Authorization: token }
    })
    if (!response.ok) {
      const detail = await readMarketplaceFailure(response, token)
      const code =
        response.status === 401
          ? "UNAUTHORIZED"
          : response.status === 403
            ? "FORBIDDEN"
            : response.status === 404
              ? "NOT_FOUND"
              : "VALIDATION"
      const request = `${options.method ?? "GET"} ${url.pathname}`
      throw new MarketServiceError(
        response.status,
        code,
        `插件市场请求失败（${response.status}） · ${request}${detail ? ` · ${detail}` : ""}`
      )
    }
    return response
  }

  private async list(kind: Kind, actor: Actor): Promise<MarketplaceItem[]> {
    const resourceType = resourceTypes[kind]
    const response = await this.request(marketplaceEndpoints.list(resourceType), actor)
    const listing = (await response.json()) as { type?: string; items?: MarketplaceItem[] }
    if (!Array.isArray(listing?.items) || (listing.type && listing.type !== resourceType)) {
      throw new MarketServiceError(503, "OFFLINE", "现有插件市场未返回此设计资源的列表")
    }
    return listing.items.filter((item) => item && typeof item === "object")
  }

  private refresh(actor: Actor): Promise<MarketplaceCatalog> {
    const account = actor?.userId ?? ""
    if (this.pendingCatalog?.account === account) return this.pendingCatalog.result
    const request = { account, result: this.loadCatalog(actor) }
    this.pendingCatalog = request
    return request.result.finally(() => {
      if (this.pendingCatalog === request) this.pendingCatalog = undefined
    })
  }

  private async loadCatalog(actor: Actor): Promise<MarketplaceCatalog> {
    const fetchEpoch = this.mutationEpoch
    const [systemRows, templateRows] = await Promise.all([
      this.list("system", actor),
      this.list("template", actor)
    ])
    const systems = systemRows
      .filter((item) => (this.deletedEpochs.get(`system:${item.name}`) ?? 0) <= fetchEpoch)
      .flatMap((item) => readSystem(item) ?? [])
    const templates = templateRows
      .filter((item) => (this.deletedEpochs.get(`template:${item.name}`) ?? 0) <= fetchEpoch)
      .flatMap((item) => readTemplate(item) ?? [])
    this.drafts.synchronizeMarketplace(systems, templates)
    return { system: systemRows, template: templateRows }
  }

  override async listCatalog(query: MarketCatalogQuery, actor: Actor) {
    await this.refresh(actor)
    const catalog = await super.listCatalog(query, actor)
    for (const item of catalog.systems) item.canManageTemplates = false
    return catalog
  }

  override async listMyUploads(actor: Actor) {
    await this.refresh(actor).catch(() => undefined)
    return { ...(await super.listMyUploads(actor)), notices: [] }
  }

  override async getSystemDetail(id: string, actor: Actor): Promise<MarketSystemDetail> {
    await this.refresh(actor)
    const detail = this.drafts.getSystemDetail(id, actor)
    const version = detail.versions.find((item) => item.versionId === detail.system.latestVersionId)
    if (version && detail.system.status === "published" && !version.markdown) {
      const bytes = await this.readAsset("system", id, version, actor)
      this.drafts.hydrateMarketplaceSystem(id, version.versionId, bytes.toString("utf8"))
    }
    const fresh = this.drafts.getSystemDetail(id, actor)
    if (fresh.system.canEdit && fresh.markdown && !fresh.draft) {
      return this.systemDetail(this.drafts.discardSystemDraft(id, actor))
    }
    return this.systemDetail(fresh)
  }

  private systemDetail(detail: MarketSystemDetail): MarketSystemDetail {
    detail.system.canManageTemplates = false
    detail.templates = detail.templates.map((item) => ({ ...item, canSystemOwnerManage: false }))
    detail.notices = []
    return detail
  }

  override async getTemplateDetail(id: string, actor: Actor): Promise<MarketTemplateDetail> {
    await this.refresh(actor)
    const detail = this.drafts.getTemplateDetail(id, actor)
    return detail.template.canEdit && detail.template.latestVersionId && !detail.draft
      ? this.drafts.discardTemplateDraft(id, actor)
      : detail
  }

  override async createTemplateDraft(input: MarketCreateTemplateDraftInput, actor: Actor) {
    return this.mutate(input.systemId, async () => {
      await this.refresh(actor)
      return super.createTemplateDraft(input, actor)
    })
  }

  override async saveTemplateDraft(input: MarketSaveTemplateDraftInput, actor: Actor) {
    const detail = this.drafts.getTemplateDetail(input.templateId, actor)
    return this.mutate([input.templateId, detail.template.systemId], async () => {
      const sha = input.stagedBlobSha256 || detail.draft?.stagedBlobSha256
      const version = detail.versions.find((item) => item.sha256 === sha)
      if (detail.template.canEdit && version && !this.drafts.marketplaceBlob(version.sha256)) {
        this.drafts.cacheMarketplaceBlob(
          await this.readAsset("template", input.templateId, version, actor)
        )
      }
      return super.saveTemplateDraft(input, actor)
    })
  }

  private authorizeWrite(kind: Kind, id: string, actor: Actor, rows: MarketplaceCatalog) {
    const current = rows[kind].find((item) => item.name === id)
    if (
      !actor ||
      (current &&
        (normalizeMarketAccountId(current.user_id) !== actor.userId || current.canDelete === false))
    ) {
      throw new MarketServiceError(403, "FORBIDDEN", "只有市场资产的上传者可以修改或下架")
    }
    return current
  }

  private async mutate<T>(ids: string | string[], action: () => Promise<T>): Promise<T> {
    const keys = [...new Set(Array.isArray(ids) ? ids : [ids])].filter(Boolean)
    if (keys.some((key) => this.publishing.has(key))) {
      throw new MarketServiceError(409, "CONFLICT", "此资产或所属设计系统正在提交或删除，请重试")
    }
    for (const key of keys) this.publishing.add(key)
    try {
      return await action()
    } finally {
      for (const key of keys) this.publishing.delete(key)
    }
  }

  private async upload(
    kind: Kind,
    id: string,
    existing: boolean,
    actor: Actor,
    fields: {
      name: string
      description: string
      category: string
      record: MarketVersionRecord
      metadata: MarketMetadata
      file: Buffer
    }
  ): Promise<void> {
    const { name, description, category, record, metadata, file } = fields
    const form = new FormData()
    form.set("resource_type", resourceTypes[kind])
    form.set("name", id)
    form.set("chinese_name", name)
    form.set("description", description)
    form.set("category", category)
    form.set("version", record.version)
    form.set(
      "user_id",
      [actor?.userId, actor?.userName, actor?.orgName].filter(Boolean).join(" / ")
    )
    form.set(
      "extra_json",
      JSON.stringify({
        designMarket: {
          ...metadata,
          versionId: record.versionId,
          sha256: record.sha256,
          bytes: record.bytes,
          changelog: record.changelog
        }
      })
    )
    form.set(
      "file",
      new Blob([new Uint8Array(file)]),
      kind === "system" ? "DESIGN.md" : "template.zip"
    )
    const response = await this.request(existing ? this.itemRoute(kind, id) : "/upload", actor, {
      method: existing ? "PUT" : "POST",
      body: form,
      signal: AbortSignal.timeout(120_000)
    })
    await this.checkMutationResponse(response)
  }

  private async checkMutationResponse(response: Response): Promise<void> {
    const result = await response.text()
    const body = result.trim() ? JSON.parse(result) : null
    const status = typeof body?.status === "string" ? body.status.trim().toLowerCase() : ""
    if (body?.success === false || body?.ok === false || status === "fail" || status === "error") {
      throw new MarketServiceError(
        422,
        "VALIDATION",
        body.error || body.detail || body.message || "插件市场提交失败"
      )
    }
  }

  private itemRoute(kind: Kind, id: string): string {
    return `/${resourceTypes[kind]}/${encodeURIComponent(id)}`
  }

  override publishSystem(
    input: MarketPublishSystemInput,
    actor: Actor
  ): Promise<MarketSystemDetail> {
    return this.mutate(input.systemId, async () => {
      const current = this.authorizeWrite(
        "system",
        input.systemId,
        actor,
        await this.refresh(actor)
      )
      const publication = this.drafts.prepareSystemPublication(input, actor)
      await this.upload("system", input.systemId, !!current, actor, {
        ...publication,
        metadata: { palette: publication.record.palette },
        file: Buffer.from(publication.record.markdown)
      })
      this.deletedEpochs.delete(`system:${input.systemId}`)
      return this.systemDetail(publication.commit())
    })
  }

  override publishTemplate(
    input: MarketPublishTemplateInput,
    actor: Actor
  ): Promise<MarketTemplateDetail> {
    const parentSystemId = this.drafts.getTemplateDetail(input.templateId, actor).template.systemId
    return this.mutate([input.templateId, parentSystemId], async () => {
      const current = this.authorizeWrite(
        "template",
        input.templateId,
        actor,
        await this.refresh(actor)
      )
      const publication = this.drafts.prepareTemplatePublication(input, actor)
      const { minSystemVersion, defaultEntryPath, pages, filesCount, framework, coverDataUrl } =
        publication.record
      await this.upload("template", input.templateId, !!current, actor, {
        ...publication,
        category: publication.scenario,
        file: publication.zipBuffer,
        metadata: {
          systemId: publication.systemId,
          minSystemVersion,
          defaultEntryPath,
          pages,
          filesCount,
          framework,
          coverDataUrl
        }
      })
      this.deletedEpochs.delete(`template:${input.templateId}`)
      return publication.commit()
    })
  }

  override async setSystemStatus(id: string, status: "unpublished" | "published", actor: Actor) {
    return this.mutate(id, async () => {
      await this.unpublish("system", id, status, actor)
      const result = await super.setSystemStatus(id, status, actor)
      return { ...result, detail: this.systemDetail(result.detail) }
    })
  }

  override async setTemplateStatus(id: string, status: "unpublished" | "published", actor: Actor) {
    return this.mutate(id, async () => {
      await this.unpublish("template", id, status, actor)
      return super.setTemplateStatus(id, status, actor)
    })
  }

  override deleteSystem(id: string, actor: Actor): Promise<void> {
    return this.deleteAsset("system", id, actor)
  }

  override deleteTemplate(id: string, actor: Actor): Promise<void> {
    return this.deleteAsset("template", id, actor)
  }

  private async deleteAsset(kind: Kind, id: string, actor: Actor): Promise<void> {
    return this.mutate(id, async () => {
      if (!actor) throw new MarketServiceError(401, "UNAUTHORIZED", "请登录后访问设计市场")
      const [systemRows, templateRows] = await Promise.all([
        this.list("system", actor),
        this.list("template", actor)
      ])
      const rows: MarketplaceCatalog = { system: systemRows, template: templateRows }
      const current = rows[kind].find((item) => item.name === id)
      if (current) this.authorizeWrite(kind, id, actor, rows)

      const hasLocal =
        kind === "system" ? this.drafts.hasSystemEntity(id) : this.drafts.hasTemplateEntity(id)
      const isPendingRetry = this.drafts.hasPendingDelete(kind, id)
      if (!current && !hasLocal && !isPendingRetry) {
        throw new MarketServiceError(
          404,
          "NOT_FOUND",
          kind === "system" ? "设计系统不存在" : "模板不存在"
        )
      }

      if (hasLocal) {
        if (kind === "system") {
          this.drafts.assertCanDeleteSystem(id, actor, {
            ignoreStaleRemoteMirrors: true
          })
        } else {
          this.drafts.assertCanDeleteTemplate(id, actor)
        }
      }
      if (kind === "system") {
        const remoteChildren = templateRows.filter((row) => {
          try {
            return JSON.parse(row.extra_json || "{}")?.designMarket?.systemId === id
          } catch {
            return false
          }
        }).length
        if (remoteChildren > 0) {
          throw new MarketServiceError(
            422,
            "VALIDATION",
            `该设计系统下仍有 ${remoteChildren} 个关联模板，请先删除关联模板后再删除设计系统，或使用「下架」停止新增下载`
          )
        }
      }

      if (current) {
        this.drafts.markPendingDelete(kind, id)
        try {
          const response = await this.request(this.itemRoute(kind, id), actor, {
            method: "DELETE"
          })
          await this.checkMutationResponse(response)
        } catch (error) {
          if (!(error instanceof MarketServiceError && error.statusCode === 404)) {
            if (
              error instanceof MarketServiceError &&
              (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 422)
            ) {
              this.drafts.clearPendingDelete(kind, id)
            }
            throw error
          }
        }
      }

      this.mutationEpoch += 1
      this.deletedEpochs.set(`${kind}:${id}`, this.mutationEpoch)
      this.pendingCatalog = undefined
      if (hasLocal || this.drafts.hasPendingDelete(kind, id)) {
        if (kind === "system") {
          this.drafts.deleteSystem(id, actor, { ignoreStaleRemoteMirrors: true })
        } else {
          this.drafts.deleteTemplate(id, actor)
        }
      }
    })
  }

  private async unpublish(
    kind: Kind,
    id: string,
    status: "unpublished" | "published",
    actor: Actor
  ) {
    if (status === "published") {
      throw new MarketServiceError(422, "VALIDATION", "请通过发布新版重新上架")
    }
    const current = this.authorizeWrite(kind, id, actor, await this.refresh(actor))
    if (!current) return
    const response = await this.request(this.itemRoute(kind, id), actor, { method: "DELETE" })
    await this.checkMutationResponse(response)
  }

  override async setTemplateVisibilityBySystemOwner(): Promise<MarketTemplateDetail> {
    throw new MarketServiceError(403, "FORBIDDEN", "现有市场接口仅支持上传者管理自己的资产")
  }

  override async adminTakedown(): Promise<void> {
    throw new MarketServiceError(403, "FORBIDDEN", "请通过插件市场的管理入口操作")
  }

  override async adminRestore(): Promise<void> {
    throw new MarketServiceError(403, "FORBIDDEN", "请通过插件市场的管理入口操作")
  }

  private async readAsset(
    kind: Kind,
    id: string,
    version: MarketVersionRecord,
    actor: Actor
  ): Promise<Buffer> {
    const response = await this.request(
      marketplaceEndpoints.download(resourceTypes[kind], id),
      actor
    )
    const reader = response.body?.getReader()
    if (!reader) throw new Error("市场文件为空")
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > version.bytes) throw new Error("市场文件超过公布大小")
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
    const bytes = Buffer.concat(chunks)
    if (
      size !== version.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== version.sha256
    ) {
      throw new Error("市场文件与所选版本不一致，请刷新后重试")
    }
    return bytes
  }

  override async openDownloadStream(
    kind: Kind,
    id: string,
    versionId: string | undefined,
    actor: Actor,
    signal: AbortSignal
  ) {
    const rows = await this.refresh(actor)
    const item = rows[kind].find((entry) => entry.name === id)
    const version =
      item && (kind === "system" ? readSystem(item)?.record : readTemplate(item)?.record)
    if (!version || (versionId && version.versionId !== versionId)) {
      throw new MarketServiceError(404, "NOT_FOUND", "市场上的版本已更新，请刷新后重试")
    }
    if (
      kind === "template" &&
      this.drafts.getTemplateDetail(id, actor).template.effectiveStatus !== "published"
    ) {
      throw new MarketServiceError(403, "FORBIDDEN", "所属设计系统尚未上架")
    }
    const response = await this.request(
      marketplaceEndpoints.download(resourceTypes[kind], id),
      actor,
      {
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)])
      }
    )
    if (!response.body) throw new Error("市场文件为空")
    return {
      stream: Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      expectedBytes: version.bytes,
      expectedSha256: version.sha256,
      version: version.version,
      versionId: version.versionId
    }
  }
}
