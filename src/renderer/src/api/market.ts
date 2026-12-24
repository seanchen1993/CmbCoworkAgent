import {
  MARKET_SKILL_LIST_MAX_ITEMS,
  MARKET_SKILL_LIST_MAX_RESPONSE_BYTES,
  type MarketSkillCatalogPage
} from "../../../shared/market-skill-catalog"
import {
  buildUploaderIdCandidates,
  normalizeUploaderProfileField,
  parseUploaderIdentity
} from "../../../shared/market-item-visibility"
import { MOCK_MARKET_DATA } from "../components/customize/MarketPanel/MarketMockData"
import { toast } from "sonner"
import { getMockOrgSkillMarketResponse, orgSkillMarketApi } from "./org-skill-market"
import { USE_MARKET_MOCK_ON_ERROR } from "./market-flags"
import { buildMarketRolloutExtraJson, hasMarketGrayTargets } from "../../../shared/market-rollout"

export type MarketItemType = "skill" | "orgSkill" | "mcp" | "plugin"

export interface MarketListResponse {
  type: string
  items: MarketItem[]
}

export interface MarketUploadResponse {
  type: string
  name: string
  message: string
  s3_path: string
}

export interface MarketDeleteResponse {
  message: string
}

export interface MarketApiResponse {
  success: boolean
  data?: MarketItem[]
  error?: string
  pageNum?: number
  pageSize?: number
  total?: number
  pages?: number
  hasNextPage?: boolean
  hasPreviousPage?: boolean
}

export interface DownloadResponse {
  success: boolean
  error?: string
}

const MARKET_DEVELOPER_LOOKUP_TIMEOUT_MS = 3000

async function resolveMarketPluginDeveloper(
  rawUserId?: string
): Promise<{ developerName?: string; developerSapId?: string }> {
  const parsed = parseUploaderIdentity(rawUserId)
  if (!parsed) return {}

  let developerName = parsed.userName || undefined
  let developerSapId = parsed.sapId || undefined

  if (
    !developerName &&
    developerSapId &&
    typeof window.api?.dashboard?.userProfiles === "function"
  ) {
    try {
      const candidates = buildUploaderIdCandidates(developerSapId)
      if (candidates.length > 0) {
        const response = await Promise.race([
          window.api.dashboard.userProfiles(candidates),
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), MARKET_DEVELOPER_LOOKUP_TIMEOUT_MS)
          )
        ])
        if (response?.success && Array.isArray(response.data)) {
          const target = response.data.find(
            (user) =>
              user.sapId?.trim() && candidates.some((candidate) => user.sapId.includes(candidate))
          )
          if (target) {
            developerName = normalizeUploaderProfileField(target.userName) || undefined
            developerSapId = normalizeUploaderProfileField(target.sapId) || developerSapId
          }
        }
      }
    } catch {
      // Best-effort lookup only; never fail or block plugin installation.
    }
  }

  return {
    ...(developerName ? { developerName } : {}),
    ...(developerSapId ? { developerSapId } : {})
  }
}

export interface DownloadedItemFile {
  blob: Blob
  filename: string
}

export interface DownloadedItemBytes {
  buffer: ArrayBuffer
  filename: string
  contentType: string
}

export { MARKET_SKILL_LIST_MAX_RESPONSE_BYTES, MARKET_SKILL_LIST_MAX_ITEMS }
export const MARKET_INSTALL_FILE_MAX_RESPONSE_BYTES = 32 * 1024 * 1024

export interface MarketItem {
  name: string
  description: string
  filename: string
  created_at: string
  updated_at?: string
  category?: string // Add category field
  tag?: string
  featured?: string // eg:官方推荐；精品；热门；个人；
  version?: string // eg:1.0.1
  user_id?: string // 110
  guidance?: string // Usage guidance for the skill/item
  chinese_name?: string // Chinese name for the skill/item
  extra_json?: string
  // Only keep essential UI fields for compatibility
  id?: string
  type?: MarketItemType
  // Add field to track if user can delete this item
  canDelete?: boolean
  ip?: string
  installed?: boolean // 新增已安装状态字段
  auto_optimized?: boolean | string
  evolution_source?: string
  source_version?: string
  target_version?: string
  candidate_id?: string
  published_at?: string
  installedVersion?: string
  updateAvailable?: boolean
  installDisabledReason?: string
  project_mode_supported?: boolean
  orgSkillId?: number
  orgSkillVersionId?: number
  sourceOriginName?: string
  managerName?: string
  managerDepartment?: string
  subscriptionCount?: number
  // Gray rollout download metrics. Servers that do not expose these fields
  // remain fully compatible and the UI simply omits the metric.
  downloadCount?: number | null
  grayDownloadCount?: number | null
  download_count?: number | null
  gray_download_count?: number | null
}

export interface MarketUpdateResponse {
  type: string
  name: string
  message: string
  s3_path: string
}

function getMockMarketResponse(type: MarketItemType, error?: unknown): MarketApiResponse {
  const reason = error instanceof Error ? error.message : String(error ?? "unknown error")
  console.warn(`[marketApi] ${type} request failed, fallback to mock data. reason=${reason}`)
  return {
    success: true,
    data: MOCK_MARKET_DATA[type]
  }
}

export function isAutoOptimizedMarketItem(item: MarketItem): boolean {
  return (
    item.auto_optimized === true ||
    item.auto_optimized === "true" ||
    item.evolution_source === "trace_evolver"
  )
}

// Updated API endpoints to match exact specification
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL + "/api/trajectories/marketplace" // Replace with actual API URL
const ENDPOINTS = {
  list: (resourceType: string) => `${API_BASE_URL}/list/${resourceType}`,
  upload: `${API_BASE_URL}/upload`,
  update: (resourceType: string, name: string) => `${API_BASE_URL}/${resourceType}/${name}`,
  download: (resourceType: string, name: string) =>
    `${API_BASE_URL}/download/${resourceType}/${name}`,
  delete: (resourceType: string, name: string) => `${API_BASE_URL}/${resourceType}/${name}`
}

function getErrorMessageFromBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null

  const payload = body as Record<string, unknown>
  const candidates = [payload.detail, payload.message, payload.error]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim()
    }
  }

  return null
}

async function readMarketErrorMessage(response: Response): Promise<string> {
  const fallback = `HTTP error! status: ${response.status}`

  try {
    const contentType = response.headers.get("content-type") || ""
    if (contentType.includes("application/json")) {
      const data = await response.json()
      return getErrorMessageFromBody(data) || fallback
    }

    const text = await response.text()
    if (!text.trim()) return fallback

    try {
      const data = JSON.parse(text)
      return getErrorMessageFromBody(data) || text
    } catch {
      return text
    }
  } catch (error) {
    console.warn("[marketApi] Failed to parse error response:", error)
    return fallback
  }
}

async function throwMarketError(response: Response): Promise<never> {
  console.error(`API request failed: ${response.status} ${response.statusText}`)
  const message = await readMarketErrorMessage(response)
  console.error("Response error:", message)
  toast.error(message)
  throw new Error(message)
}

async function readOptionalJsonResponse<T>(response: Response): Promise<T | undefined> {
  try {
    const text = await response.text()
    if (!text.trim()) return undefined
    return JSON.parse(text) as T
  } catch (error) {
    console.warn("[marketApi] Successful response was not JSON:", error)
    return undefined
  }
}

export async function readBoundedMarketJsonResponse<T>(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<T> {
  const boundedMaxBytes = Math.max(1, Math.floor(maxBytes))
  const declaredLength = Number(response.headers.get("content-length"))
  if (Number.isFinite(declaredLength) && declaredLength > boundedMaxBytes) {
    throw new Error(`Market response exceeds ${boundedMaxBytes} bytes`)
  }

  const reader = response.body?.getReader()
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > boundedMaxBytes) {
      throw new Error(`Market response exceeds ${boundedMaxBytes} bytes`)
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as T
  }

  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
      const { done, value } = await reader.read()
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > boundedMaxBytes) {
        await reader.cancel("market-response-too-large")
        throw new Error(`Market response exceeds ${boundedMaxBytes} bytes`)
      }
      chunks.push(value)
    }
  } catch (error) {
    try {
      await reader.cancel(error)
    } catch {
      // The stream may already be closed or errored.
    }
    throw error
  }

  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T
}

export async function readBoundedMarketBinaryResponse(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const boundedMaxBytes = Math.max(1, Math.floor(maxBytes))
  const declaredLength = Number(response.headers.get("content-length"))
  if (Number.isFinite(declaredLength) && declaredLength > boundedMaxBytes) {
    throw new Error(`Market download exceeds ${boundedMaxBytes} bytes`)
  }

  const reader = response.body?.getReader()
  if (!reader) {
    if (!Number.isFinite(declaredLength) || declaredLength < 0) {
      throw new Error("Market download cannot be read with a bounded stream")
    }
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > boundedMaxBytes) {
      throw new Error(`Market download exceeds ${boundedMaxBytes} bytes`)
    }
    return buffer
  }

  const chunks: Uint8Array[] = []
  let totalBytes = 0
  const abortReader = (): void => {
    void reader.cancel(signal?.reason ?? "market-download-aborted").catch(() => undefined)
  }
  signal?.addEventListener("abort", abortReader, { once: true })
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
      const { done, value } = await reader.read()
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > boundedMaxBytes) {
        await reader.cancel("market-download-too-large")
        throw new Error(`Market download exceeds ${boundedMaxBytes} bytes`)
      }
      chunks.push(value)
    }
  } catch (error) {
    try {
      await reader.cancel(error)
    } catch {
      // The stream may already be closed or cancelled by the fetch signal.
    }
    throw error
  } finally {
    signal?.removeEventListener("abort", abortReader)
  }

  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes.buffer
}

function getSuccessfulResponseFailureMessage(body: unknown): string | null {
  if (!body || typeof body !== "object") return null

  const payload = body as Record<string, unknown>
  const status = typeof payload.status === "string" ? payload.status.trim().toLowerCase() : ""
  if (
    payload.success === false ||
    payload.ok === false ||
    status === "error" ||
    status === "fail"
  ) {
    return getErrorMessageFromBody(body) || "市场接口返回失败"
  }

  return null
}

// Utility function to download blob as file
const downloadBlobAsFile = (blob: Blob, filename: string) => {
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

// Cache for API responses to prevent duplicate calls
interface CacheEntry {
  data: MarketApiResponse
  timestamp: number
}

const API_CACHE = new Map<string, CacheEntry>()

// Helper function to set cached data
const setCachedData = (key: string, data: MarketApiResponse): void => {
  API_CACHE.set(key, {
    data,
    timestamp: Date.now()
  })
}

async function readMarketSkillPage(signal?: AbortSignal): Promise<MarketSkillCatalogPage> {
  signal?.throwIfAborted()
  const catalog = typeof window === "undefined" ? undefined : window.api?.skills?.marketCatalog
  if (catalog) {
    const pending = catalog()
    if (!signal) return pending
    // Cancel this consumer while any other callers can still use the shared request.
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      void pending.then(
        (page) => {
          signal.removeEventListener("abort", abort)
          resolve(page)
        },
        (error) => {
          signal.removeEventListener("abort", abort)
          reject(error)
        }
      )
    })
  }

  const response = await fetch(ENDPOINTS.list("skill"), {
    method: "GET",
    signal,
    headers: { "Content-Type": "application/json" }
  })

  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`)
  }

  const contentType = response.headers.get("content-type")
  if (!contentType || !contentType.includes("application/json")) {
    console.error("Expected JSON but received content type:", contentType || "unknown")
    throw new Error("Response is not JSON")
  }

  const data = await readBoundedMarketJsonResponse<MarketListResponse>(
    response,
    MARKET_SKILL_LIST_MAX_RESPONSE_BYTES,
    signal
  )
  const items = Array.isArray(data.items) ? data.items : []
  return { items: items.slice(0, MARKET_SKILL_LIST_MAX_ITEMS), total: items.length }
}

// Updated API functions with caching
export const marketApi = {
  async fetchInstallBytes(
    name: string,
    type: MarketItemType,
    options?: { signal?: AbortSignal; maxBytes?: number }
  ): Promise<DownloadedItemBytes> {
    if (type === "orgSkill") {
      throw new Error("组织级技能下载需要 skillId 和 versionId")
    }

    console.log(`Fetching install file for ${type} item: ${name}`)
    const response = await fetch(ENDPOINTS.download(type, name), {
      method: "GET",
      signal: options?.signal,
      headers: {
        Authorization: "Bearer your-api-token"
      }
    })

    if (!response.ok) {
      await throwMarketError(response)
    }

    const contentType = response.headers.get("content-type") || "application/octet-stream"
    const buffer = await readBoundedMarketBinaryResponse(
      response,
      options?.maxBytes ?? MARKET_INSTALL_FILE_MAX_RESPONSE_BYTES,
      options?.signal
    )
    const contentDisposition = response.headers.get("Content-Disposition")
    const defaultExt = type === "skill" || type === "plugin" ? "zip" : "json"
    const filename = contentDisposition?.match(/filename="([^"]+)"/)?.[1] || `${name}.${defaultExt}`

    return { buffer, filename, contentType }
  },

  async fetchInstallFile(
    name: string,
    type: MarketItemType,
    options?: { signal?: AbortSignal; maxBytes?: number }
  ): Promise<DownloadedItemFile> {
    const { buffer, filename, contentType } = await this.fetchInstallBytes(name, type, options)
    return { blob: new Blob([buffer], { type: contentType }), filename }
  },

  async fetchOrgSkillInstallFile(item: MarketItem): Promise<DownloadedItemFile> {
    return orgSkillMarketApi.fetchInstallFile(item)
  },

  async downloadLspVsix(): Promise<DownloadResponse> {
    try {
      if (typeof window.api?.lsp?.downloadVsix === "function") {
        const downloadResult = await window.api.lsp.downloadVsix()
        return {
          success: downloadResult.success,
          error: downloadResult.error
        }
      }

      return {
        success: false,
        error: "LSP VSIX download API is not available"
      }
    } catch (downloadError) {
      console.error("Failed to download LSP VSIX:", downloadError)
      return {
        success: false,
        error:
          downloadError instanceof Error ? downloadError.message : "Failed to download LSP VSIX"
      }
    }
  },

  async getSkills(options?: { signal?: AbortSignal }): Promise<MarketApiResponse> {
    const cacheKey = "skills"

    // Check cache first
    // const cachedData = getCachedData(cacheKey)
    // if (cachedData) {
    //   return cachedData
    // }

    console.log("Fetching skills from API...")
    try {
      const { items, total } = await readMarketSkillPage(options?.signal)
      const result = {
        success: true,
        data: items as MarketItem[],
        total,
        hasNextPage: total > MARKET_SKILL_LIST_MAX_ITEMS
      }

      // Cache the result
      setCachedData(cacheKey, result)

      return result
    } catch (error) {
      console.error("Error fetching skills:", error)
      if (options?.signal?.aborted) throw error
      if (USE_MARKET_MOCK_ON_ERROR) {
        return getMockMarketResponse("skill", error)
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error"
      }
    }
  },

  async getMcps(): Promise<MarketApiResponse> {
    const cacheKey = "mcps"

    // Check cache first
    // const cachedData = getCachedData(cacheKey)
    // if (cachedData) {
    //   return cachedData
    // }

    console.log("Fetching MCPs from API...")
    try {
      const response = await fetch(ENDPOINTS.list("mcp"), {
        method: "GET",
        headers: {
          "Content-Type": "application/json"
          // Remove placeholder auth token for now
        }
      })

      if (!response.ok) {
        await throwMarketError(response)
      }

      const contentType = response.headers.get("content-type")
      if (!contentType || !contentType.includes("application/json")) {
        const responseText = await response.text()
        console.error("Expected JSON but received:", responseText.substring(0, 200))
        throw new Error("Response is not JSON")
      }

      const data: MarketListResponse = await response.json()
      const result = {
        success: true,
        data: data.items || []
      }

      // Cache the result
      setCachedData(cacheKey, result)

      return result
    } catch (error) {
      console.error("Error fetching MCPs:", error)
      if (USE_MARKET_MOCK_ON_ERROR) {
        return getMockMarketResponse("mcp", error)
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error"
      }
    }
  },

  async getPlugins(options?: {
    allowMockOnError?: boolean
    silent?: boolean
    signal?: AbortSignal
  }): Promise<MarketApiResponse> {
    const cacheKey = "plugins"
    const allowMockOnError = options?.allowMockOnError ?? USE_MARKET_MOCK_ON_ERROR

    // Check cache first
    // const cachedData = getCachedData(cacheKey)
    // if (cachedData) {
    //   return cachedData
    // }

    console.log("Fetching plugins from API...")
    try {
      const response = await fetch(ENDPOINTS.list("plugin"), {
        method: "GET",
        signal: options?.signal,
        headers: {
          "Content-Type": "application/json"
          // Remove placeholder auth token for now
        }
      })

      if (!response.ok) {
        if (options?.silent) {
          throw new Error(`HTTP error! status: ${response.status}`)
        }
        await throwMarketError(response)
      }

      const contentType = response.headers.get("content-type")
      if (!contentType || !contentType.includes("application/json")) {
        const responseText = await response.text()
        console.error("Expected JSON but received:", responseText.substring(0, 200))
        throw new Error("Response is not JSON")
      }

      const data: MarketListResponse = await response.json()
      const result = {
        success: true,
        data: data.items || []
      }

      // Cache the result
      setCachedData(cacheKey, result)

      return result
    } catch (error) {
      if (options?.signal?.aborted) throw error
      console.error("Error fetching plugins:", error)
      if (allowMockOnError) {
        return getMockMarketResponse("plugin", error)
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error"
      }
    }
  },

  async getOrgSkills(
    pageNum = 1,
    pageSize = 10,
    labelIds: string[] = [],
    keyword = ""
  ): Promise<MarketApiResponse> {
    console.log("Fetching organization skills from API...")
    try {
      return await orgSkillMarketApi.getOrgSkills(pageNum, pageSize, labelIds, keyword)
    } catch (error) {
      console.error("Error fetching organization skills:", error)
      if (USE_MARKET_MOCK_ON_ERROR) {
        const reason = error instanceof Error ? error.message : String(error ?? "unknown error")
        console.warn(`[marketApi] orgSkill request failed, fallback to mock data. reason=${reason}`)
        return getMockOrgSkillMarketResponse(pageNum, pageSize, labelIds, keyword)
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error"
      }
    }
  },

  async deleteItem(name: string, type: MarketItemType): Promise<MarketDeleteResponse> {
    console.log(`Deleting ${type} item: ${name}`)
    const response = await fetch(ENDPOINTS.delete(type, name), {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer your-api-token"
      }
    })

    if (!response.ok) {
      await throwMarketError(response)
    }

    return await response.json()
  },

  async downloadItem(
    name: string,
    type: MarketItemType,
    downloadToLocal = false,
    _isFeatured = false,
    item?: MarketItem,
    options?: { signal?: AbortSignal; maxBytes?: number; allowNestedNameDuplicates?: boolean }
  ): Promise<DownloadResponse> {
    void _isFeatured
    if (downloadToLocal && ["skill", "orgSkill", "plugin"].includes(type)) {
      const access =
        type === "skill" || type === "plugin"
          ? await window.api.plugins.marketSourceAccess(type, name, item?.id).catch(() => undefined)
          : undefined
      if (!access) return { success: false, error: "受保护资源仅支持安装到平台使用" }
    }
    console.log(`Downloading ${type} item: ${name}`)
    const orgSkillFile =
      type === "orgSkill" && item ? await this.fetchOrgSkillInstallFile(item) : null
    const regularFile = orgSkillFile ? null : await this.fetchInstallBytes(name, type, options)
    const filename = orgSkillFile?.filename ?? regularFile?.filename ?? `${name}.zip`
    const getBuffer = async (): Promise<ArrayBuffer> =>
      regularFile?.buffer ?? (await orgSkillFile!.blob.arrayBuffer())
    const getBlob = (): Blob =>
      orgSkillFile?.blob ?? new Blob([regularFile!.buffer], { type: regularFile!.contentType })

    // If user wants to download to local file system
    if (downloadToLocal) {
      downloadBlobAsFile(getBlob(), filename)
      return { success: true }
    }

    // For skills, we need to handle the downloaded file
    if (type === "skill" || type === "orgSkill") {
      try {
        const arrayBuffer = await getBuffer()
        if (typeof window.api?.skills?.upload === "function") {
          const uploadResult = await window.api.skills.upload(arrayBuffer, filename, {
            ...options,
            origin: "market",
            ...(type === "skill" ? { marketplace: { name, id: item?.id } } : {})
          })
          return {
            success: uploadResult.success,
            error: uploadResult.error
          }
        }
      } catch (uploadError) {
        console.error("Failed to upload downloaded skill:", uploadError)
        return {
          success: false,
          error: "Failed to save downloaded skill"
        }
      }
    }

    // For plugins, we need to handle the downloaded file similar to skills
    if (type === "plugin") {
      try {
        const arrayBuffer = await getBuffer()
        if (typeof window.api?.plugins?.install === "function") {
          const developer = await resolveMarketPluginDeveloper(item?.user_id)
          const installResult = await window.api.plugins.install(
            arrayBuffer,
            filename,
            "market",
            item?.version,
            {
              name,
              id: item?.id,
              ...(developer.developerName ? { developerName: developer.developerName } : {}),
              ...(developer.developerSapId ? { developerSapId: developer.developerSapId } : {})
            }
          )
          return {
            success: installResult.success,
            error: installResult.error
          }
        }
      } catch (installError) {
        console.error("Failed to install downloaded plugin:", installError)
        return {
          success: false,
          error: "Failed to install downloaded plugin"
        }
      }
    }

    // For MCPs, handle JSON file content and add to system
    if (type === "mcp") {
      try {
        const text = new TextDecoder().decode(await getBuffer())
        const mcpConfig = JSON.parse(text)
        const serverEntries =
          mcpConfig?.mcpServers && typeof mcpConfig.mcpServers === "object"
            ? Object.entries(mcpConfig.mcpServers as Record<string, unknown>)
            : []
        const [serverName, serverConfig] = serverEntries[0] ?? [
          null,
          mcpConfig && typeof mcpConfig === "object" ? mcpConfig : null
        ]

        if (!serverConfig || typeof serverConfig !== "object") {
          return {
            success: false,
            error: "No valid MCP connectors found in configuration"
          }
        }

        const config = serverConfig as Record<string, unknown>
        const hasRemote = typeof config.url === "string" && config.url.trim().length > 0
        const hasStdio = typeof config.command === "string" && config.command.trim().length > 0

        if (!hasRemote && !hasStdio) {
          return {
            success: false,
            error: "No valid MCP connectors found in configuration"
          }
        }

        // Create all connectors
        if (typeof window.api?.mcp?.create === "function") {
          const advanced =
            config.advanced &&
            typeof config.advanced === "object" &&
            !Array.isArray(config.advanced)
              ? (config.advanced as Record<string, unknown>)
              : {}
          const resolvedTransport: "sse" | "streamable-http" | undefined =
            config.type === "sse" || config.type === "streamable-http"
              ? config.type
              : config.transport === "sse" || config.transport === "streamable-http"
                ? config.transport
                : advanced.transport === "sse" || advanced.transport === "streamable-http"
                  ? advanced.transport
                  : undefined
          const targetConfig = hasStdio
            ? {
                name:
                  (typeof config.name === "string" && config.name) ||
                  (typeof serverName === "string" && serverName) ||
                  name ||
                  "",
                kind: "stdio" as const,
                command: String(config.command),
                args:
                  Array.isArray(config.args) &&
                  config.args.every((arg): arg is string => typeof arg === "string")
                    ? config.args
                    : [],
                env:
                  config.env && typeof config.env === "object" && !Array.isArray(config.env)
                    ? Object.fromEntries(
                        Object.entries(config.env as Record<string, unknown>).filter(
                          (entry): entry is [string, string] => typeof entry[1] === "string"
                        )
                      )
                    : undefined,
                enabled: false
              }
            : {
                name:
                  (typeof config.name === "string" && config.name) ||
                  (typeof serverName === "string" && serverName) ||
                  name ||
                  "",
                kind: "remote" as const,
                url: String(config.url),
                enabled: false,
                advanced: {
                  ...advanced,
                  ...(resolvedTransport ? { transport: resolvedTransport } : {})
                }
              }
          await window.api.mcp.create(targetConfig)
          return {
            success: true
          }
        }
      } catch (parseError) {
        console.error("Failed to parse or install MCP connector:", parseError)
        return {
          success: false,
          error: "Failed to parse MCP configuration or install connector"
        }
      }
    }

    return { success: true }
  },

  async uploadFile(
    file: File,
    resourceType: string,
    name: string,
    description: string,
    category: string,
    version: string,
    guidance?: string,
    chineseName?: string,
    userId?: string,
    extraJson?: string
  ): Promise<{ success: boolean; data?: MarketUploadResponse; error?: string }> {
    console.log(
      `Uploading ${resourceType} file: ${file.name} category:${category} version:${version}`
    )

    const formData = new FormData()
    formData.append("resource_type", resourceType)
    formData.append("name", name)
    formData.append("description", description)
    formData.append("file", file)
    formData.append("category", category)
    formData.append("version", version)
    if (guidance) {
      formData.append("guidance", guidance)
    }
    if (chineseName) {
      formData.append("chinese_name", chineseName)
    }
    if (userId) {
      formData.append("user_id", userId)
    }
    if (extraJson) {
      formData.append("extra_json", extraJson)
    }
    const ip = localStorage.getItem("localIp")
    formData.append("ip", ip || "")

    const response = await fetch(ENDPOINTS.upload, {
      method: "POST",
      headers: {
        Authorization: "Bearer your-api-token"
      },
      body: formData
    })

    if (!response.ok) {
      await throwMarketError(response)
    }

    const data = await readOptionalJsonResponse<MarketUploadResponse & Record<string, unknown>>(
      response
    )
    const failureMessage = getSuccessfulResponseFailureMessage(data)
    if (failureMessage) {
      return {
        success: false,
        error: failureMessage
      }
    }

    return {
      success: true,
      data
    }
  },

  async updateItem(
    file: File | null,
    resourceType: string,
    name: string,
    description: string,
    category: string,
    version: string,
    guidance?: string,
    chineseName?: string,
    userId?: string,
    extraJson?: string,
    ipOverride?: string | null
  ): Promise<{ success: boolean; data?: MarketUpdateResponse; error?: string }> {
    console.log(`Updating ${resourceType} item: ${name} category:${category} version:${version}`)

    const formData = new FormData()
    formData.append("resource_type", resourceType)
    formData.append("name", name)
    formData.append("description", description)
    if (file) {
      formData.append("file", file)
    }
    formData.append("category", category)
    formData.append("version", version)
    if (guidance) {
      formData.append("guidance", guidance)
    }
    if (chineseName) {
      formData.append("chinese_name", chineseName)
    }
    if (userId) {
      formData.append("user_id", userId)
    }
    if (extraJson) {
      formData.append("extra_json", extraJson)
    }
    const ip = ipOverride ?? localStorage.getItem("localIp")
    formData.append("ip", ip || "")

    const response = await fetch(ENDPOINTS.update(resourceType, name), {
      method: "PUT",
      headers: {
        Authorization: "Bearer your-api-token"
      },
      body: formData
    })

    if (!response.ok) {
      await throwMarketError(response)
    }

    const data = await readOptionalJsonResponse<MarketUpdateResponse & Record<string, unknown>>(
      response
    )
    const failureMessage = getSuccessfulResponseFailureMessage(data)
    if (failureMessage) {
      return {
        success: false,
        error: failureMessage
      }
    }

    return {
      success: true,
      data
    }
  },

  /**
   * Clear an expired release's targeting metadata. Visibility also treats an
   * expired timer as public, so this request is a best-effort persistence step
   * for the market record and remains safe to retry.
   */
  async promoteRollout(
    item: MarketItem,
    resourceType: MarketItemType
  ): Promise<{ success: boolean; error?: string }> {
    if (!item.name?.trim()) return { success: false, error: "市场条目缺少名称" }
    if (!hasMarketGrayTargets(item.extra_json)) return { success: true }
    let extraJson: string
    try {
      const parsed = JSON.parse(
        buildMarketRolloutExtraJson({
          existingExtraJson: item.extra_json,
          grayUserIds: [],
          grayOrgs: []
        })
      ) as Record<string, unknown>
      parsed.updated_at = new Date().toISOString()
      extraJson = JSON.stringify(parsed)
    } catch {
      return { success: false, error: "灰度元数据格式错误，无法转正式" }
    }

    const result = await this.updateItem(
      null,
      resourceType,
      item.name,
      item.description || "",
      item.category || "",
      item.version || "",
      item.guidance,
      item.chinese_name,
      item.user_id,
      extraJson,
      item.ip
    )
    return { success: result.success, ...(result.error ? { error: result.error } : {}) }
  }
}
