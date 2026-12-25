import type { DesignGroupFlowMap, DesignGroupFlowEdge, DesignGroupFlowNode } from "../../../shared/design-group-flow"
import { extractDesignGroupHtmlLinks } from "../../../shared/design-group-flow"
import type { DesignGroupRoute } from "../../../shared/design-group-route"

type Session = {
  id: string
  meta: { title: string }
  state: { html?: string; canvas?: unknown }
  canvasDocument?: unknown
}

export interface DesignGroupFlowDependencies {
  listRoutes(groupId: string): DesignGroupRoute[]
  listSessions(groupId: string): Session[]
  revision?: (groupId: string) => string | number
}

function canvasPrototypeEdges(session: Session, route: DesignGroupRoute): { edges: DesignGroupFlowEdge[]; broken: string[] } {
  const edges: DesignGroupFlowEdge[] = []
  const broken: string[] = []
  const root = session.canvasDocument ?? session.state.canvas
  if (!root || typeof root !== "object") return { edges, broken }
  const source = root as Record<string, unknown>
  const scene = source.scene && typeof source.scene === "object"
    ? source.scene as Record<string, unknown>
    : source
  const graph = scene.graph && typeof scene.graph === "object"
    ? scene.graph as Record<string, unknown>
    : scene
  const nodes = new Map<string, { name?: string; type?: string; visible?: boolean; parentId?: string; childIds?: unknown; pluginData?: unknown }>()
  const visit = (value: unknown, fallbackId?: string) => {
    if (!value || typeof value !== "object") return
    const item = value as Record<string, unknown>
    const id = typeof item.id === "string" ? item.id : fallbackId
    if (id) nodes.set(id, item as never)
    for (const child of [item.nodes, item.children, item.childNodes]) {
      if (Array.isArray(child)) child.forEach((entry) => visit(entry))
      else if (child && typeof child === "object") {
        const entries = (child as Record<string, unknown>).entries
        if (Array.isArray(entries)) {
          for (const entry of entries) {
            if (Array.isArray(entry) && typeof entry[0] === "string") visit(entry[1], entry[0])
          }
        }
      }
    }
  }
  visit(graph.nodes)
  if (!nodes.size) visit(graph)
  const pageOf = (node: { id?: string; parentId?: string; type?: string }) => {
    let current = node
    const visited = new Set<string>()
    while (current.parentId && !visited.has(current.parentId)) {
      visited.add(current.parentId)
      const parent = nodes.get(current.parentId)
      if (!parent) break
      current = parent
      if (current.type === "CANVAS") return current.id
    }
    return current.type === "CANVAS" ? current.id : undefined
  }
  for (const [sourceId, source] of nodes) {
    const entry = Array.isArray(source.pluginData)
      ? source.pluginData.find((value) => value && typeof value === "object" &&
        (value as Record<string, unknown>).pluginId === "design.web.prototype" &&
        (value as Record<string, unknown>).key === "target") as Record<string, unknown> | undefined
      : undefined
    if (!entry || typeof entry.value !== "string") continue
    const target = nodes.get(entry.value)
    if (!target || target.type !== "FRAME" || target.visible === false || pageOf(source) !== pageOf(target)) {
      broken.push(`canvas:${sourceId}->${entry.value}`)
      continue
    }
    if (sourceId === entry.value) {
      broken.push(`canvas:${sourceId}->self`)
      continue
    }
    edges.push({
      fromSessionId: route.sessionId,
      toSessionId: route.sessionId,
      fromRoutePath: route.routePath,
      toRoutePath: route.routePath,
      label: String(target.name || "原型画板"),
      search: "",
      hash: ""
    })
  }
  return { edges, broken }
}

export function buildDesignGroupFlowMap(
  groupId: string,
  deps: DesignGroupFlowDependencies
): DesignGroupFlowMap {
  const routes = deps.listRoutes(groupId)
  const sessions = deps.listSessions(groupId)
  const bySession = new Map(sessions.map((session) => [session.id, session]))
  const byRoute = new Map(routes.map((route) => [route.routePath, route]))
  const nodes: DesignGroupFlowNode[] = []
  const edges: DesignGroupFlowEdge[] = []
  for (const route of routes) {
    const session = bySession.get(route.sessionId)
    const brokenLinks: string[] = []
    if (!session) {
      brokenLinks.push(`session:${route.sessionId}`)
      nodes.push({ sessionId: route.sessionId, title: route.routePath, routePath: route.routePath, pageRole: route.pageRole, brokenLinks })
      continue
    }
    const htmlLinks = session.state.html
      ? extractDesignGroupHtmlLinks(session.state.html, route.routePath, routes.map((item) => item.routePath))
      : { links: [], brokenLinks: [] }
    for (const broken of htmlLinks.brokenLinks) brokenLinks.push(broken)
    for (const link of htmlLinks.links) {
      const target = byRoute.get(link.routePath)
      if (!target) {
        if (/\.html?(?:[?#]|$)/i.test(link.rawHref)) brokenLinks.push(link.rawHref)
        continue
      }
      edges.push({
        fromSessionId: route.sessionId,
        toSessionId: target.sessionId,
        fromRoutePath: route.routePath,
        toRoutePath: target.routePath,
        label: link.label,
        search: link.search,
        hash: link.hash
      })
    }
    const canvas = canvasPrototypeEdges(session, route)
    brokenLinks.push(...canvas.broken)
    edges.push(...canvas.edges)
    nodes.push({
      sessionId: route.sessionId,
      title: session.meta.title,
      routePath: route.routePath,
      pageRole: route.pageRole,
      brokenLinks: [...new Set(brokenLinks)]
    })
  }
  return {
    groupId,
    revision: String(deps.revision?.(groupId) ?? Date.now()),
    nodes,
    edges
  }
}
