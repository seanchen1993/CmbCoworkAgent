import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import {
  normalizeDesignGroupRoutePath,
  type DesignGroupRoute,
  type DesignPageRole
} from "../../../shared/design-group-route"
import type {
  DesignSessionExpandToGroupRequest,
  DesignSessionExpandToGroupResult,
  DesignSessionSnapshot,
  DesignGroupMeta
} from "../../../shared/managed-design-session"

type Manager = {
  get(id: string): DesignSessionSnapshot
  promoteSessionToGroup(request: {
    id: string
    requestId: string
    title: string
    initialRoute?: { routePath: string; sourceEntryPath?: string; pageRole?: DesignPageRole }
  }): { id: string; [key: string]: unknown }
  commitImportedDesign(id: string, options: Record<string, unknown>): DesignSessionSnapshot
  remove(id: string, canvasWorkspace?: string, htmlWorkspace?: string): void
  deleteEmptyGroup(id: string): void
  setSessionGroup?(id: string, groupId: string | null, expectedGroupId?: string | null): unknown
  getGroup?(id: string): DesignGroupMeta | null
}

type Store = {
  getSessionRoute(sessionId: string): DesignGroupRoute | null
  listGroupRoutes(groupId: string): DesignGroupRoute[]
  updateSessionRoute(input: {
    sessionId: string
    routePath: string
    pageRole?: DesignPageRole
  }): DesignGroupRoute
  removeSessionRoute?(sessionId: string): void
}

type Workspaces = {
  allocate(id: string, parentPath?: string): string
  commitAllocation(workspace: string): void
  discardEmpty(workspace: string): void
}

export interface DesignGroupExpansionDependencies {
  manager: Manager
  store: Store
  workspaces: Workspaces
}

function relativeHref(from: string, to: string): string {
  const value = path.posix.relative(path.posix.dirname(from), to)
  return value.startsWith(".") ? value : `./${value}`
}

function starterHtml(title: string, backHref: string): string {
  const safeTitle = title.replace(/[&<>"']/g, (value) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[value]!))
  return `<!doctype html><html><head><meta charset="utf-8"><title>${safeTitle}</title></head><body><main><h1>${safeTitle}</h1><p>关联设计页面</p><a id="back-primary" href="${backHref}">返回主页面</a></main></body></html>`
}

function artifactMetadata(id: string, title: string, artifactPackage: unknown) {
  const now = new Date().toISOString()
  return {
    artifactId: `${id}_design-main`,
    title,
    sourceKind: "import_html",
    sourceLabel: title,
    artifactPackage,
    createdAt: now,
    updatedAt: now,
    preview: { thumbnailText: title }
  }
}

export class DesignGroupExpansionService {
  private readonly deps: DesignGroupExpansionDependencies

  constructor(deps: DesignGroupExpansionDependencies) {
    this.deps = deps
  }

  expand(request: DesignSessionExpandToGroupRequest): DesignSessionExpandToGroupResult {
    if (!Array.isArray(request.pages) || request.pages.length < 1 || request.pages.length > 12)
      throw new Error("请至少添加一个关联页面")
    const primary = this.deps.manager.get(request.sessionId)
    const existingRoute = this.deps.store.getSessionRoute(request.sessionId)
    const primaryRoutePath = normalizeDesignGroupRoutePath(
      request.initialRoutePath ??
        existingRoute?.routePath ??
        primary.state.artifactPackage?.entryPath ??
        "index.html"
    )
    if (existingRoute && request.initialRoutePath && primaryRoutePath !== existingRoute.routePath)
      throw new Error("主页面已有分组路由，不能在扩展时更换路由")
    const groupId = primary.meta.groupId
    const routePaths = new Set<string>(
      (groupId ? this.deps.store.listGroupRoutes(groupId) : existingRoute ? [existingRoute] : [])
        .map((route) => route.routePath)
    )
    if (routePaths.has(primaryRoutePath) && (!existingRoute || existingRoute.routePath !== primaryRoutePath))
      throw new Error(`分组路由已存在：${primaryRoutePath}`)
    const pages = request.pages.map((page) => ({
      ...page,
      title: String(page.title || "关联页面").trim().slice(0, 120),
      routePath: normalizeDesignGroupRoutePath(page.routePath),
      pageRole: page.pageRole ?? "screen"
    }))
    for (const page of pages) {
      if (routePaths.has(page.routePath) || page.routePath === primaryRoutePath)
        throw new Error(`分组路由已存在：${page.routePath}`)
      routePaths.add(page.routePath)
    }
    let group: { id: string } | DesignGroupMeta | undefined = groupId
      ? this.deps.manager.getGroup?.(groupId) ?? undefined
      : undefined
    if (groupId && !group) throw new Error("设计分组不存在")
    let promoted = false
    let primaryRouteCreated = false
    const created: Array<{ id: string; workspace: string }> = []
    try {
      if (!group) {
        group = this.deps.manager.promoteSessionToGroup({
          id: request.sessionId,
          requestId: request.requestId,
          title: request.groupTitle?.trim() || `${primary.meta.title} 设计组`,
          initialRoute: {
            routePath: primaryRoutePath,
            sourceEntryPath: primary.state.artifactPackage?.entryPath ?? primaryRoutePath,
            pageRole: existingRoute?.pageRole ?? "screen"
          }
        })
        promoted = true
      }
      if (!promoted && !existingRoute) {
        this.deps.store.updateSessionRoute({
          sessionId: request.sessionId,
          routePath: primaryRoutePath,
          pageRole: "screen"
        })
        primaryRouteCreated = true
      }
      const primaryRegistered = this.deps.store.getSessionRoute(request.sessionId)
      if (!primaryRegistered)
        throw new Error("主页面路由注册失败")
      const addedRoutes: DesignGroupRoute[] = []
      for (const page of pages) {
        const id = `ds_${randomUUID().replace(/-/g, "")}`
        const workspace = this.deps.workspaces.allocate(id, primary.workspacePath ? path.dirname(primary.workspacePath) : undefined)
        const routePath = page.routePath
        const html = starterHtml(page.title, relativeHref(routePath, primaryRegistered.routePath))
        const version = `pkg_${randomUUID().replace(/-/g, "")}`
        const packageRoot = path.join(workspace, ".cmb-design", `${id}_design-main`, "packages", version, "files")
        const artifactPath = path.join(packageRoot, ...routePath.split("/"))
        fs.mkdirSync(path.dirname(artifactPath), { recursive: true })
        fs.writeFileSync(artifactPath, html, "utf8")
        const artifactPackage = { version, entryPath: routePath, assetCount: 0, sourceKind: "zip" }
        this.deps.manager.commitImportedDesign(id, {
          createNew: true,
          groupId: group.id,
          groupPosition: 0,
          titleOverride: page.title,
          workspacePath: workspace,
          html,
          artifactPath,
          artifactPackage,
          artifactMetadata: artifactMetadata(id, page.title, artifactPackage),
          sourceInfo: { kind: "import_html", label: page.title, detail: "group-expansion" },
          userMessage: page.prompt || `添加关联页面：${page.title}`,
          assistantMessage: "关联页面已创建。",
          routePath,
          pageRole: page.pageRole,
          operation: "group_expansion"
        })
        const route = this.deps.store.getSessionRoute(id)
        if (!route) throw new Error("关联页面路由注册失败")
        addedRoutes.push(route)
        created.push({ id, workspace })
        this.deps.workspaces.commitAllocation(workspace)
      }
      return { group: group as DesignGroupMeta, primaryRoute: primaryRegistered, addedRoutes }
    } catch (error) {
      for (const item of created.reverse()) {
        try { this.deps.manager.remove(item.id, undefined, item.workspace) } catch { /* best effort */ }
        try { this.deps.workspaces.discardEmpty(item.workspace) } catch { /* best effort */ }
      }
      if (promoted && group) {
        try {
          this.deps.manager.setSessionGroup?.(request.sessionId, null, group.id)
        } catch { /* route/session rollback is handled by the store transaction */ }
        try { this.deps.manager.deleteEmptyGroup(group.id) } catch { /* best effort */ }
      }
      if (primaryRouteCreated) {
        try { this.deps.store.removeSessionRoute?.(request.sessionId) } catch { /* best effort */ }
      }
      throw error
    }
  }
}

export function expandSessionToGroup(
  deps: DesignGroupExpansionDependencies,
  request: DesignSessionExpandToGroupRequest
): DesignSessionExpandToGroupResult {
  return new DesignGroupExpansionService(deps).expand(request)
}
