import { z } from "zod"
import { isMarketAdmin, marketplaceApiUrl } from "../../shared/marketplace-api"
import { BOT_AVATAR_SHAPES } from "../../shared/bots/contracts"
import { normalizeMarketAccountId } from "../../shared/design-market"
import { buildUploaderIdCandidates } from "../../shared/market-item-visibility"
import { getUserInfo } from "../storage"
import { readBoundedResponse } from "../services/market-source-access"
import { readMarketplaceFailure } from "../services/marketplace-error"
import { digest, key, limits, version, type TemplateManifest } from "./template-package"

export const marketItem = z.object({
  type: z.literal("bot"),
  id: z.string().min(1),
  name: key,
  version,
  user_id: z.string().min(1),
  bytes: z.number().int().positive().max(limits.maxZipBytes),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  chinese_name: z.string().default(""),
  description: z.string().default("")
})
type Receipt = z.infer<typeof marketItem>
export function sameArtifact(a: Receipt, b: Receipt) {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.version === b.version &&
    a.user_id === b.user_id &&
    a.sha256 === b.sha256 &&
    a.bytes === b.bytes
  )
}
function canManageTemplates(user: ReturnType<typeof getUserInfo>) {
  const accounts = new Set([user?.ystId, user?.sapId].flatMap(buildUploaderIdCandidates))
  const admin = [...accounts].some(isMarketAdmin)
  return (item: Receipt) => admin || accounts.has(normalizeMarketAccountId(item.user_id))
}

export function marketSession() {
  const user = getUserInfo()
  const credential = user?.ystIdToken?.trim()
  if (!credential) throw new Error("请先登录，再使用在线市场")
  const base = marketplaceApiUrl(import.meta.env.VITE_API_BASE_URL)
  const check = () => {
    if (getUserInfo()?.ystIdToken?.trim() !== credential)
      throw new Error("登录账号已变化，请重新打开模板")
  }
  async function request(route: string, max: number, options?: RequestInit, org = false) {
    check()
    const root = org
      ? import.meta.env.VITE_OPEN_ASSISTANT_HUB_GATEWAY_URL?.replace(/\/+$/, "")
      : base
    if (!root) throw new Error("未配置市场服务地址，可以使用本地模板包")
    const url = new URL(root + route)
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))
      throw new Error("市场连接需要 HTTPS")
    const operation = (options?.method ?? "GET") + " " + url.pathname
    if (!org) console.info("[BotsMarket]", operation)
    const response = await fetch(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
      headers: { Authorization: credential! }
    })
    if (!org) console.info("[BotsMarket]", operation, response.status)
    if (!response.ok) {
      const reason = await readMarketplaceFailure(response, credential!)
      const message = response.status === 409 ? "模板名称或版本已存在" : "市场请求失败"
      throw new Error(
        `${message}（${operation}，HTTP ${response.status}）${reason ? "：" + reason : ""}`
      )
    }
    const bytes = await readBoundedResponse(response, max)
    if (!bytes) throw new Error("市场返回内容为空或超过大小限制")
    check()
    return bytes
  }
  const detail = async (name: string, v: string) =>
    marketItem.parse(
      JSON.parse(
        (
          await request(
            "/bot/" + key.parse(name) + "?version=" + encodeURIComponent(version.parse(v)),
            1 << 20
          )
        ).toString()
      )
    )
  return { request, check, detail, user }
}
const appearanceSchema = z.object({
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .optional(),
  shape: z.enum(BOT_AVATAR_SHAPES).optional()
})
function catalogAppearance(metadata: string) {
  if (!metadata) return {}
  try {
    const result = appearanceSchema.safeParse(JSON.parse(metadata)?.botTemplate)
    return result.success ? result.data : {}
  } catch {
    return {}
  }
}
const marketCatalog = z.object({
  type: z.literal("bot"),
  items: z.array(marketItem.extend({ extra_json: z.string().catch("") }))
})
export async function listMarket() {
  const session = marketSession()
  const value = JSON.parse((await session.request("/list/bot", 4 << 20)).toString())
  const { items } = marketCatalog.parse(value)
  const canManage = canManageTemplates(session.user)
  return items.map(({ extra_json, ...item }) => ({
    ...item,
    ...catalogAppearance(extra_json),
    canDelete: canManage(item)
  }))
}
export async function downloadMarket(raw: unknown) {
  const item = marketItem.parse(raw)
  const session = marketSession()
  const pinned = await session.detail(item.name, item.version)
  if (!sameArtifact(item, pinned)) throw new Error("模板详情已变化，请刷新列表")
  const bytes = await session.request(
    "/download/bot/" + item.name + "?version=" + encodeURIComponent(item.version),
    limits.maxZipBytes
  )
  if (bytes.length !== item.bytes || digest(bytes) !== item.sha256)
    throw new Error("下载与已选版本不一致")
  return { item, bytes, check: session.check }
}
export async function publishMarket(bytes: Buffer, manifest: TemplateManifest, update: boolean) {
  const { key: name, description, displayName, version } = manifest.template
  const session = marketSession()
  const form = new FormData()
  for (const [k, v] of Object.entries({
    resource_type: "bot",
    name,
    description,
    chinese_name: displayName,
    version,
    category: "Bot",
    extra_json: JSON.stringify({
      botTemplate: {
        schemaVersion: 1,
        color: manifest.bot.color,
        shape: manifest.bot.shape,
        skills: manifest.skills.map((skill) => skill.key),
        routines: manifest.routines.map((routine) => routine.name)
      }
    })
  }))
    form.set(k, v)
  const authorId = session.user?.sapId?.trim() || session.user?.ystId?.trim()
  if (authorId) form.set("user_id", authorId)
  form.set(
    "file",
    new Blob([new Uint8Array(bytes)], { type: "application/zip" }),
    name + "-" + version + ".zip"
  )
  const result = marketItem.parse(
    JSON.parse(
      (
        await session.request(update ? "/bot/" + name : "/upload", 1 << 20, {
          method: update ? "PUT" : "POST",
          body: form
        })
      ).toString()
    )
  )
  if (
    result.name !== name ||
    result.version !== version ||
    result.sha256 !== digest(bytes) ||
    result.bytes !== bytes.length
  )
    throw new Error("市场已响应，尚未核实发布版本，请刷新确认")
  let published: Receipt
  try {
    published = await session.detail(name, version)
  } catch (error) {
    throw new Error(
      "市场已接收模板，但未能核实版本。请先刷新 Bots 市场查看。" +
        (error instanceof Error ? " " + error.message : "")
    )
  }
  if (!sameArtifact(result, published)) throw new Error("市场已响应，尚未核实发布版本，请刷新确认")
  return result
}
export async function removeMarket(raw: unknown) {
  const item = marketItem.parse(raw),
    session = marketSession()
  const current = marketItem.parse(
    JSON.parse((await session.request("/bot/" + item.name, 1 << 20)).toString())
  )
  if (!canManageTemplates(session.user)(current))
    throw new Error("当前账号没有此模板的下架权限")
  if (!sameArtifact(item, current)) throw new Error("请刷新后确认可下架的版本")
  await session.request("/bot/" + item.name, 1 << 20, { method: "DELETE" })
}
