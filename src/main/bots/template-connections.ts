import { createHash } from "node:crypto"
import { isIP } from "node:net"
import { z } from "zod"
import type {
  TemplateConnectionPreview,
  TemplateMcpConfig,
  TemplateRemoteMcp
} from "../../shared/bots/templates"
import { resolveMcpConnectorKind } from "../mcp/connector-kind"
import type { McpConnectorConfig } from "../types"

function portableUrl(raw: string): string | undefined {
  if (!/^https?:\/\//i.test(raw) || /[?#@%\\\s]/.test(raw) || raw.length > 512) return
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "")
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata" ||
    host === "metadata.google.internal"
  )
    return
  // Single-machine, link-local and special IP endpoints cannot be moved between users.
  if (isIP(host) === 4 && !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return
  if (isIP(host) === 6 && !/^f[cd]/i.test(host)) return
  // Carry named service routes, not signed URLs, UUIDs or opaque access keys in paths.
  if (
    !url.pathname
      .split("/")
      .every(
        (p) =>
          /^[a-z\d._~-]{0,64}$/i.test(p) &&
          !/(?:[a-z\d_~-]{28,}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})/i.test(p)
      )
  )
    return
  return url.href
}

export const templateRemoteSchema = z
  .object({
    url: z
      .string()
      .refine((raw) => !!portableUrl(raw), "需要可分享的服务地址")
      .transform((raw) => new URL(raw).href),
    transport: z.enum(["streamable-http", "sse"]).optional()
  })
  .strict()

export function shareableMcpConfig(c: McpConnectorConfig): TemplateMcpConfig {
  if (resolveMcpConnectorKind(c) === "stdio") return { setupHint: "local-command" }
  const url = portableUrl(c.url ?? "")
  const headers = Object.values(c.advanced?.headers ?? {})
  // Header values are private even when the same value was also pasted into the endpoint.
  if (
    !url ||
    c.command ||
    c.args?.length ||
    Object.keys(c.env ?? {}).length ||
    headers.some((value) =>
      value.split(/\s+/).some((part) => part.length >= 4 && url.includes(part))
    )
  ) {
    return { setupHint: "service-url" }
  }
  return {
    remote: { url, ...(c.advanced?.transport ? { transport: c.advanced.transport } : {}) },
    ...(headers.length ? { setupHint: "credentials" as const } : {})
  }
}

export function matchTemplateConnection(remote: TemplateRemoteMcp, local: McpConnectorConfig[]) {
  const matches = local.filter((c) => {
    return (
      resolveMcpConnectorKind(c) === "remote" &&
      portableUrl(c.url ?? "") === remote.url &&
      c.advanced?.transport === remote.transport
    )
  })
  return matches.find((c) => c.enabled) ?? matches[0]
}

export function previewConnections(
  requirements: Pick<TemplateConnectionPreview, "key" | "required" | "remote" | "setupHint">[],
  local: McpConnectorConfig[]
): { connections: TemplateConnectionPreview[] } {
  return {
    connections: requirements.map(({ key, required, remote, setupHint }) => {
      const base = { key, required, setupHint }
      if (!remote) return base
      const match = matchTemplateConnection(remote, local)
      if (match)
        return {
          ...base,
          remote,
          action: match.enabled ? "reuse" : "disabled",
          localName: match.name
        }
      return { ...base, remote, action: "add", approval: connectionApproval(remote) }
    })
  }
}

export function connectionApproval(remote: TemplateRemoteMcp) {
  return (
    "mcp:add:" +
    createHash("sha256")
      .update(JSON.stringify([remote.url, remote.transport ?? "auto"]))
      .digest("hex")
  )
}
