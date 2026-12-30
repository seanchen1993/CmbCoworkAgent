import fs from "node:fs"
import path from "node:path"
import { normalizeDesignGroupRoutePath, type DesignGroupRoute } from "../../../shared/design-group-route"
import { extractCssReferences, extractHtmlReferences, extractJsReferences } from "./package-dependencies"

export interface GroupPackageValidationResult { valid: boolean; errors: string[]; warnings?: string[] }
const ok = (): GroupPackageValidationResult => ({ valid: true, errors: [] })
const fail = (...errors: string[]): GroupPackageValidationResult => ({ valid: false, errors })

export function validatePageNames(routes: readonly Pick<DesignGroupRoute, "routePath">[]): GroupPackageValidationResult {
  try {
    const values = routes.map((r) => normalizeDesignGroupRoutePath(r.routePath))
    if (new Set(values).size !== values.length) return fail("分组包存在重复路由")
    if (values.some((value) => !/\.html?$/i.test(value))) return fail("页面路由必须指向 HTML")
    return ok()
  } catch (error) { return fail(error instanceof Error ? error.message : String(error)) }
}

export function validateRouteManifest(routes: readonly DesignGroupRoute[]): GroupPackageValidationResult {
  const names = validatePageNames(routes)
  if (!names.valid) return names
  const sessions = new Set<string>()
  for (const route of routes) {
    if (sessions.has(route.sessionId)) return fail("一个 session 只能注册一个分组路由")
    sessions.add(route.sessionId)
  }
  return ok()
}

export function validateRelativeLinks(root: string, routes: readonly DesignGroupRoute[]): GroupPackageValidationResult {
  const known = new Set(routes.map((route) => normalizeDesignGroupRoutePath(route.routePath)))
  const errors: string[] = []
  for (const route of routes) {
    const htmlPath = path.resolve(root, route.routePath)
    if (!fs.existsSync(htmlPath)) { errors.push(`缺少页面：${route.routePath}`); continue }
    const html = fs.readFileSync(htmlPath, "utf8")
    const references = [
      ...extractHtmlReferences(html).map((item) => item.reference),
      ...[...html.matchAll(/\b(?:href|action)\s*=\s*["']([^"']+)["']/gi)].map((match) => match[1])
    ]
    for (const reference of references) {
      if (!reference || reference.startsWith("#") || /^(?:data:|mailto:|tel:)/i.test(reference)) continue
      if (/^(?:https?:|\/\/|[a-z][a-z\d+.-]*:)/i.test(reference)) continue
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(route.routePath), reference.split(/[?#]/)[0]))
      if (/\.html?$/i.test(target) && !known.has(target)) errors.push(`${route.routePath} 链接不存在：${reference}`)
    }
  }
  return errors.length ? fail(...errors) : ok()
}

/** Validate one edited page against the logical route table without exposing filesystem paths. */
export function validateRelativeLinksForHtml(
  routePath: string,
  html: string,
  routes: readonly Pick<DesignGroupRoute, "routePath">[]
): GroupPackageValidationResult {
  try {
    const normalizedRoute = normalizeDesignGroupRoutePath(routePath)
    const known = new Set(routes.map((route) => normalizeDesignGroupRoutePath(route.routePath)))
    const errors: string[] = []
    const references = [
      ...extractHtmlReferences(html).map((item) => item.reference),
      ...[...html.matchAll(/\b(?:href|action)\s*=\s*["']([^"']+)["']/gi)].map((match) => match[1])
    ]
    for (const reference of references) {
      if (!reference || reference.startsWith("#") || /^(?:data:|mailto:|tel:)/i.test(reference)) continue
      if (/^(?:https?:|\/\/|[a-z][a-z\d+.-]*:)/i.test(reference)) continue
      const target = path.posix.normalize(
        path.posix.join(path.posix.dirname(normalizedRoute), reference.split(/[?#]/)[0])
      )
      if (/\.html?$/i.test(target) && !known.has(target))
        errors.push(`${normalizedRoute} 链接不存在：${reference}`)
    }
    return errors.length ? fail(...errors) : ok()
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

export function validateNoExternalResources(root: string, routes: readonly DesignGroupRoute[]): GroupPackageValidationResult {
  const errors: string[] = []
  for (const route of routes) {
    const file = path.resolve(root, route.routePath)
    if (!fs.existsSync(file)) continue
    const html = fs.readFileSync(file, "utf8")
    if (/\bcrossorigin(?:\s*=|\s|>)/i.test(html) || /\b(?:src|href)\s*=\s*["'](?:https?:|\/\/)/i.test(html)) errors.push(`${route.routePath} 包含外部资源或 crossorigin`)
    if (extractCssReferences(html).some((ref) => /^(?:https?:|\/\/)/i.test(ref))) errors.push(`${route.routePath} CSS 包含外部资源`)
    if (extractJsReferences(html).some((ref) => /^(?:https?:|\/\/)/i.test(ref.reference))) errors.push(`${route.routePath} JS 包含外部资源`)
    if (/<iframe\b[^>]+(?:src|srcdoc)\s*=\s*["'](?:https?:|\/\/)/i.test(html)) errors.push(`${route.routePath} iframe 指向外部资源`)
  }
  return errors.length ? fail(...errors) : ok()
}

export function validateLocalDependencies(root: string, routes: readonly DesignGroupRoute[]): GroupPackageValidationResult {
  void routes
  const errors: string[] = []
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(file); continue }
      if (!/\.(?:html?|css|m?js|jsx)$/i.test(entry.name)) continue
      const text = fs.readFileSync(file, "utf8")
      const refs = /\.html?$/i.test(entry.name)
        ? extractHtmlReferences(text).map((item) => item.reference)
        : /\.css$/i.test(entry.name)
          ? extractCssReferences(text)
          : extractJsReferences(text).map((item) => item.reference)
      for (const reference of refs) {
        if (!reference || reference.startsWith("#") || /^(?:data:|mailto:|tel:|https?:|\/\/)/i.test(reference)) continue
        const clean = reference.split(/[?#]/)[0]
        if (!clean || clean.startsWith("/")) { errors.push(`${path.relative(root, file)} 依赖路径无效：${reference}`); continue }
        const target = path.resolve(path.dirname(file), clean)
        if (!target.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(target)) errors.push(`${path.relative(root, file)} 缺少依赖：${reference}`)
      }
    }
  }
  walk(root)
  return errors.length ? fail(...errors) : ok()
}

/** Validate only host-owned role markers. It deliberately avoids semantic text scanning. */
export function validateScreenPurity(
  root: string,
  routes: readonly DesignGroupRoute[],
  policy: "strict" | "allow-guide-content" = "strict"
): GroupPackageValidationResult {
  if (policy === "allow-guide-content") return ok()
  const errors: string[] = []
  for (const route of routes) {
    const file = path.resolve(root, route.routePath)
    if (!fs.existsSync(file)) continue
    const html = fs.readFileSync(file, "utf8")
    const roleMarker = html.match(/data-design-page-role\s*=\s*["']([^"']+)["']/i)?.[1]
    if (roleMarker && roleMarker !== route.pageRole)
      errors.push(`${route.routePath} 页面角色标记与路由不一致`)
    if (route.pageRole === "screen" && /data-design-(?:operation-guide|guide-panel|guide-content)\s*=\s*["']?[^\s"'>]*/i.test(html))
      errors.push(`${route.routePath} 将操作说明内容写入了 screen 页面`)
  }
  return errors.length ? fail(...errors) : ok()
}

export function validateOfflineLayout(root: string, routes: readonly DesignGroupRoute[]): GroupPackageValidationResult {
  return validateRouteManifest(routes).valid ? validateRelativeLinks(root, routes) : validateRouteManifest(routes)
}

export async function validateKeptPages(
  root: string,
  routes: readonly DesignGroupRoute[],
  validatePage: (filePath: string, route: DesignGroupRoute) => Promise<void>,
  maxRetries = 1
): Promise<GroupPackageValidationResult> {
  const errors: string[] = []
  for (const route of routes) {
    const filePath = path.resolve(root, route.routePath)
    let lastError: unknown
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        await validatePage(filePath, route)
        lastError = undefined
        break
      } catch (error) {
        lastError = error
      }
    }
    if (lastError) errors.push(`${route.routePath} 浏览器校验失败：${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }
  return errors.length ? fail(...errors) : ok()
}

