import type { NormalizedDomNode } from "./dom-normalize"

export const DOM_COMPONENT_LIMITS = { groups: 64, instances: 512, layersPerComponent: 128, clonedLayers: 4_096 }

type Role = "card" | "button" | "nav-item" | "list-item" | "badge"
const labels: Record<Role, string> = { card: "卡片", button: "按钮", "nav-item": "导航项", "list-item": "列表项", badge: "徽标" }

export interface DomComponentGroup {
  name: string
  occurrences: NormalizedDomNode[]
}

function semanticRole(node: NormalizedDomNode, inNav: boolean): Role | undefined {
  const { tag, semanticHints: hints } = node.source
  if (node.kind !== "frame" || node.source.control?.sensitive) return
  if (hints?.badge) return "badge"
  if (hints?.button || tag === "button" || hints?.role === "button") return "button"
  if (hints?.card || tag === "article" || hints?.role === "article") return "card"
  if (inNav && (hints?.link || (tag === "a") || hints?.role === "menuitem")) return "nav-item"
  if (tag === "li" || hints?.role === "listitem") return "list-item"
  return undefined
}

export function planDomComponents(roots: NormalizedDomNode[]): DomComponentGroup[] {
  interface Candidate { node: NormalizedDomNode; start: number; end: number; depth: number }
  const groups = new Map<string, { role: Role; layers: number; candidates: Candidate[] }>()
  let position = 0
  const structureIds = new Map<string, number>()

  function inspect(node: NormalizedDomNode, depth: number, inNav: boolean): { shape: number; layers: number; safe: boolean } {
    const start = position++
    const { source } = node
    const inNavigation = inNav || source.tag === "nav" || source.semanticHints?.role === "navigation"
    const children = node.kind === "frame" ? node.children.map(child => inspect(child, depth + 1, inNavigation)) : []
    const layers = 1 + children.reduce((sum, child) => sum + child.layers, 0)
    const safe = !source.control?.sensitive && !source.assetMissing && node.kind !== "placeholder" && children.every(child => child.safe)
    if (!safe || layers > DOM_COMPONENT_LIMITS.layersPerComponent) return { shape: 0, layers, safe }
    const role = semanticRole(node, inNav)
    const style = source.style
    const category = node.kind === "shape" ? node.shape : node.kind
    const childGeometry = node.kind === "frame" ? node.children.map(child => [
      Number((child.bounds.x - node.bounds.x).toFixed(6)), Number((child.bounds.y - node.bounds.y).toFixed(6)),
      child.kind === "text" ? null : child.bounds.width, child.kind === "text" ? null : child.bounds.height
    ]) : []
    const key = JSON.stringify([category, role ?? source.semanticHints?.role ?? source.tag ?? "", source.pseudo,
      node.clip.x, node.clip.y, node.stackingContext, source.transform?.rotation ?? 0,
      node.kind === "frame" ? [node.layoutCandidate, style.flexDirection, style.flexWrap, style.gridTemplateColumns, style.gridTemplateRows,
        style.justifyContent, style.alignItems, style.columnGap, style.rowGap] : null,
      children.map(child => child.shape), childGeometry])
    let shape = structureIds.get(key)
    if (shape === undefined) {
      shape = structureIds.size + 1
      structureIds.set(key, shape)
    }
    if (role && layers > 1) {
      const groupKey = `${shape}:${node.bounds.width}:${node.bounds.height}`
      let group = groups.get(groupKey)
      if (!group) {
        group = { role, layers, candidates: [] }
        groups.set(groupKey, group)
      }
      group.candidates.push({ node, start, end: position, depth })
    }
    return { shape, layers, safe }
  }
  roots.forEach(root => inspect(root, 0, false))

  const ordered = [...groups.values()].filter(group => group.candidates.length >= 2)
    .sort((a, b) => b.layers - a.layers || a.candidates[0].depth - b.candidates[0].depth || a.candidates[0].start - b.candidates[0].start)
  const selected = new Uint8Array(position)
  const names = new Map<Role, number>()
  const result: DomComponentGroup[] = []
  let remainingInstances = DOM_COMPONENT_LIMITS.instances
  let clonedLayers = 0
  for (const { candidates, role, layers } of ordered) {
    if (result.length >= DOM_COMPONENT_LIMITS.groups || remainingInstances < 2) break
    if (clonedLayers + layers > DOM_COMPONENT_LIMITS.clonedLayers) continue
    const compatible = candidates.filter(({ start, end }) => selected.subarray(start, end).every(value => value === 0))
      .slice(0, remainingInstances)
    if (compatible.length < 2) continue
    for (const { start, end } of compatible) selected.fill(1, start, end)
    const number = (names.get(role) ?? 0) + 1
    names.set(role, number)
    result.push({ name: number === 1 ? labels[role] : `${labels[role]} ${number}`, occurrences: compatible.map(candidate => candidate.node) })
    remainingInstances -= compatible.length
    clonedLayers += layers
  }
  return result
}
