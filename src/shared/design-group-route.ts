export type DesignPageRole = "insight" | "screen" | "guide" | "modal" | "canvas"

export interface DesignGroupRoute {
  groupId: string
  routePath: string
  sessionId: string
  pageRole: DesignPageRole
  sourceEntryPath: string
  revision: number
  createdAt: number
  updatedAt: number
}

export interface DesignGroupRouteManifest {
  groupId: string
  routes: Array<Pick<DesignGroupRoute, "routePath" | "sessionId" | "pageRole" | "sourceEntryPath">>
}

const SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/

export function validateDesignGroupRoutePath(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.length > 1024)
    throw new Error("分组路由路径无效")
  if ([...value].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f) || /%[0-9a-f]{2}/i.test(value))
    throw new Error("分组路由包含无效编码")
  if (value.includes("\\") || value.startsWith("/") || value.startsWith("//"))
    throw new Error("分组路由必须是相对路径")
  if (SCHEME_PATTERN.test(value)) throw new Error("分组路由不能包含协议")
  if (value.includes("//")) throw new Error("分组路由不能包含重复分隔符")
  const segments = value.split("/")
  if (segments.some((segment) => !segment || segment === "." || segment === ".."))
    throw new Error("分组路由不能包含空路径或越界路径")
  if (segments.some((segment) => segment.includes("\0"))) throw new Error("分组路由包含无效字符")
}

export function normalizeDesignGroupRoutePath(value: unknown): string {
  validateDesignGroupRoutePath(value)
  const normalized = value.split("/").filter(Boolean).join("/")
  if (!normalized || normalized === "." || normalized.startsWith("../"))
    throw new Error("分组路由路径无效")
  validateDesignGroupRoutePath(normalized)
  return normalized
}

/** Resolve a relative browser href against a route without carrying query/hash into the key. */
export function resolveDesignGroupRoute(currentRoute: string, href: string): string {
  const base = normalizeDesignGroupRoutePath(currentRoute)
  if (typeof href !== "string" || !href.trim()) throw new Error("目标路由为空")
  if (href.startsWith("/") || href.startsWith("\\")) throw new Error("目标路由必须是相对路径")
  const rawPath = href.split(/[?#]/, 1)[0]
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(rawPath)
  } catch {
    throw new Error("目标路由编码无效")
  }
  if (/[\\\0-\x1f\x7f]/.test(decodedPath)) throw new Error("目标路由包含无效字符")

  // URL silently clamps leading `..` segments at the origin root. Walk the
  // decoded relative path first so a target can never escape the group root.
  const isRelativePath =
    rawPath.length > 0 &&
    !SCHEME_PATTERN.test(href) &&
    !href.startsWith("//") &&
    !href.startsWith("/")
  if (isRelativePath) {
    let depth = base.split("/").slice(0, -1).length
    for (const segment of decodedPath.split("/")) {
      if (!segment || segment === ".") continue
      if (segment === "..") {
        if (depth === 0) throw new Error("目标路由不能越界离开当前分组")
        depth--
      } else {
        depth++
      }
    }
  }
  const parsed = new URL(href, `https://design-group.invalid/${base}`)
  if (parsed.origin !== "https://design-group.invalid") throw new Error("目标路由必须在当前分组内")
  const pathname = decodeURIComponent(parsed.pathname).replace(/^\/+/, "")
  return normalizeDesignGroupRoutePath(pathname)
}
