import { z } from "zod"
import { marketplaceApiUrl } from "../../shared/marketplace-api"
import { getUserInfo } from "../storage"
import { readBoundedResponse } from "../services/market-source-access"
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
  description: z.string().default(""),
  canDelete: z.boolean().optional()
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
export function marketSession() {
  const credential = getUserInfo()?.ystIdToken?.trim()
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
    const response = await fetch(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
      headers: { Authorization: credential! }
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(
        response.status === 409
          ? "模板名称或版本已存在，请核对后重试"
          : "市场请求失败（HTTP " + response.status + "），请检查登录和服务状态"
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
  return { request, check, detail }
}
export async function listMarket() {
  const value = JSON.parse((await marketSession().request("/list/bot", 4 << 20)).toString())
  return z.object({ type: z.literal("bot"), items: z.array(marketItem) }).parse(value).items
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
    category: "Bot"
  }))
    form.set(k, v)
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
    result.bytes !== bytes.length ||
    !sameArtifact(result, await session.detail(name, version))
  )
    throw new Error("市场已响应，尚未核实发布版本，请刷新确认")
  return result
}
export async function removeMarket(raw: unknown) {
  const item = marketItem.parse(raw),
    session = marketSession()
  const current = marketItem.parse(
    JSON.parse((await session.request("/bot/" + item.name, 1 << 20)).toString())
  )
  if (!current.canDelete || !sameArtifact(item, current))
    throw new Error("请刷新后确认可下架的版本")
  await session.request("/bot/" + item.name, 1 << 20, { method: "DELETE" })
}
