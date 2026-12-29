import dns from "node:dns/promises"
import net from "node:net"
import { normalizeCanvasPluginDomains, type CanvasPluginRecord } from "../../../../shared/design-canvas-plugin"

const PRIVATE_HOSTS = new Set(["localhost", "localhost.localdomain"])

function isPrivateIp(value: string): boolean {
  const normalized = value.toLowerCase().replace(/^\[|\]$/g, "")
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isPrivateIp(mapped[1])
  if (normalized === "::" || normalized === "::1" || normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) return true
  const parsed = net.isIP(normalized)
  if (parsed !== 4) return false
  const [a, b] = normalized.split(".").map(Number)
  return a === 0 || a === 10 || a === 100 && b >= 64 && b <= 127 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

function hostAllowed(host: string, domains: readonly string[]): boolean {
  const normalized = host.toLowerCase().replace(/\.$/, "")
  return domains.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`))
}

export interface CanvasPluginNetworkRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string | Uint8Array
}

export class CanvasPluginNetworkBroker {
  constructor(private readonly options: { timeoutMs?: number; maxResponseBytes?: number; allowHttpForTests?: boolean; maxRedirects?: number } = {}) {}

  async fetch(plugin: CanvasPluginRecord, request: CanvasPluginNetworkRequest, redirectCount = 0): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }> {
    if (!plugin.grantedPermissions.includes("network")) throw new Error("PERMISSION_DENIED")
    if (plugin.manifest.networkAccess?.mode !== "allowlist") throw new Error("NETWORK_BLOCKED")
    const parsed = new URL(request.url)
    if (parsed.protocol !== "https:" && !(this.options.allowHttpForTests && parsed.protocol === "http:")) throw new Error("NETWORK_BLOCKED")
    const method = (request.method ?? "GET").toUpperCase()
    if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(method)) throw new Error("NETWORK_BLOCKED")
    const domains = normalizeCanvasPluginDomains(plugin.networkDomains)
    if (domains.some((domain) => domain.includes("*")) || !hostAllowed(parsed.hostname, domains) || PRIVATE_HOSTS.has(parsed.hostname.toLowerCase()) || isPrivateIp(parsed.hostname)) throw new Error("NETWORK_BLOCKED")
    const addresses = await dns.lookup(parsed.hostname, { all: true }).catch(() => [])
    if (!addresses.length) throw new Error("NETWORK_BLOCKED")
    if (addresses.some((item) => isPrivateIp(item.address))) throw new Error("NETWORK_BLOCKED")
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 10_000)
    try {
      const response = await fetch(parsed, {
        method,
        headers: Object.fromEntries(Object.entries(request.headers ?? {}).filter(([key]) => !["cookie", "authorization", "host"].includes(key.toLowerCase()))),
        body: request.body as BodyInit | undefined,
        redirect: "manual",
        signal: controller.signal
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location")
        if (!location) throw new Error("NETWORK_BLOCKED")
        if (redirectCount >= (this.options.maxRedirects ?? 5)) throw new Error("NETWORK_BLOCKED")
        return this.fetch(plugin, { ...request, url: new URL(location, parsed).toString() }, redirectCount + 1)
      }
      const contentLength = Number(response.headers.get("content-length") ?? 0)
      const max = this.options.maxResponseBytes ?? 8 * 1024 * 1024
      if (contentLength > max) throw new Error("QUOTA_EXCEEDED")
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > max) throw new Error("QUOTA_EXCEEDED")
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => { headers[key] = value })
      return { status: response.status, headers, body: bytes }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw new Error("TIMEOUT")
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}
