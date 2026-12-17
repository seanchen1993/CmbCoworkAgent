import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { canCreateInstance, copyInstanceComponentProps, INSTANCE_OVERRIDE_FIELDS } from "@open-pencil/scene-graph/instances"
import { createInstanceOverrideState, setInstanceOverride } from "@open-pencil/scene-graph/instances/overrides"
import { pixsoFallbackData, PIXSO_LIMITS } from "../../../src/shared/design-canvas-pixso-ipc"

export interface PixsoLayer {
  node: SceneNode
  source: Record<string, unknown>
  report: (code: string, message: string) => void
}

function reference(value: unknown): string | undefined {
  if (value && typeof value === "object" && "id" in value) value = value.id
  return typeof value === "string" && value.length <= 512 ? value : undefined
}

const overrideFields = new Set<string>(INSTANCE_OVERRIDE_FIELDS)
const overrideAliases: Readonly<Record<string, string>> = {
  characters: "text",
  styledTextSegments: "text",
  fontName: "fontFamily"
}

function applyOverrideValue(graph: SceneGraph, node: SceneNode, field: string, value: unknown) {
  if (field === "text" && node.type === "TEXT" && typeof value === "string" &&
      value !== node.text && value.length <= 4096)
    graph.updateNode(node.id, { text: value, styleRuns: [], textParagraphs: [] })
  if (field === "visible" && typeof value === "boolean") graph.updateNode(node.id, { visible: value })
  if (field === "opacity" && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1)
    graph.updateNode(node.id, { opacity: value })
}

/** Matches exported copies to direct definition children before writing any correspondence. */
function matchCopies(
  graph: SceneGraph, instance: SceneNode, component: SceneNode, byNode: ReadonlyMap<string, PixsoLayer>
): Array<[SceneNode, SceneNode]> | undefined {
  const pairs: Array<[SceneNode, SceneNode]> = [[instance, component]]
  for (let index = 0; index < pairs.length; index++) {
    const [copy, definition] = pairs[index]
    if (copy !== instance && copy.type === "INSTANCE") continue
    const directIds = new Map<string, SceneNode>()
    const byName = new Map<string, SceneNode | null>()
    const key = (layer: SceneNode) => layer.type + "\0" + layer.name
    for (const child of graph.getChildren(definition.id)) {
      if (child.source.id) directIds.set(child.source.id, child)
      const name = key(child)
      byName.set(name, byName.has(name) ? null : child)
    }
    const used = new Set<string>()
    for (const child of graph.getChildren(copy.id)) {
      const data = byNode.get(child.id)?.source
      // Pixso can encode the copied layer as the last part of I<instance>;<layer>.
      const path = child.source.id?.startsWith("I") ? child.source.id.split(";") : []
      const sourceId = reference(data?.sourceComponentId ?? data?.sourceNodeId) ??
        (child.type === "INSTANCE" ? undefined : reference(data?.componentId)) ??
        (path.length > 1 ? path.at(-1) : undefined)
      const match = (sourceId && directIds.get(sourceId)) || byName.get(key(child))
      if (!match || match.type !== child.type || used.has(match.id)) return
      used.add(match.id)
      pairs.push([child, match])
    }
  }
  return pairs
}

export function restorePixsoInstances(graph: SceneGraph, imported: ReadonlyMap<string, PixsoLayer>) {
  const resolved = new Map<string, PixsoLayer>()
  function expand(layer: PixsoLayer, reason: string, message: string) {
    const { node } = layer
    graph.updateNode(node.id, {
      type: "FRAME",
      componentId: null,
      instanceOverrides: createInstanceOverrideState(),
      pluginData: [...node.pluginData, ...pixsoFallbackData("INSTANCE", reason)]
    })
    layer.report("pixso-instance", message + "，已保留可编辑图层")
  }

  for (const layer of imported.values()) {
    const { node, source } = layer
    if (node.type !== "INSTANCE") continue
    const sourceId = reference(source.mainComponentId ?? source.componentId ?? source.mainComponent)
    const master = sourceId ? imported.get(sourceId)?.node : undefined
    if (master?.type !== "COMPONENT") {
      expand(layer, "missing-component", "找不到实例的主组件")
    } else if (!node.parentId || !canCreateInstance(graph, master.id, node.parentId)) {
      expand(layer, "component-cycle", "实例存在循环组件引用")
    } else {
      graph.updateNode(node.id, { componentId: master.id })
      resolved.set(node.id, layer)
    }
  }

  if (!resolved.size) return
  const byNode = new Map([...imported.values()].map((layer) => [layer.node.id, layer]))
  const finished = new Set<string>()
  function finish(layer: PixsoLayer, dependencyDepth = 0) {
    const { node, source, report } = layer
    const master = node.componentId ? graph.getNode(node.componentId) : undefined
    if (!master || finished.has(node.id)) return
    finished.add(node.id)
    const sparse = !node.childIds.length && master.childIds.length > 0
    if (sparse) {
      if (dependencyDepth >= PIXSO_LIMITS.depth) {
        expand(layer, "instance-budget", "组件嵌套超过画布限制")
        return
      }
      for (const { node: child } of graph.flattenTree(master.id)) {
        const dependency = resolved.get(child.id)
        if (dependency) finish(dependency, dependencyDepth + 1)
      }
      const children = graph.flattenTree(master.id)
      let depth = 0
      graph.closest(node.id, () => { depth++; return false })
      if (graph.nodes.size + children.length > PIXSO_LIMITS.nodes ||
          children.some((child) => depth + child.depth > PIXSO_LIMITS.depth)) {
        expand(layer, "instance-budget", "展开组件会超出节点数量或层级限制")
        return
      }
      const inherited = copyInstanceComponentProps(master)
      const supplied = new Set(Object.keys(source))
      if (supplied.has("layoutMode")) supplied.add("layoutWrap")
      if (supplied.has("gridRowSizes")) supplied.add("gridTemplateRows")
      if (supplied.has("gridColumnSizes")) supplied.add("gridTemplateColumns")
      graph.updateNode(node.id, Object.fromEntries(
        Object.entries(inherited).filter(([key]) => !supplied.has(key))
      ))
      graph.populateInstanceChildren(node.id, master.id)
    }

    const pairs = sparse ? [[node, master] as [SceneNode, SceneNode]] : matchCopies(graph, node, master, byNode)
    if (!pairs) {
      expand(layer, "unmatched-children", "部分实例子图层无法对应主组件")
      return
    }
    const overrides = createInstanceOverrideState()
    const copiedBySource = new Map<string, SceneNode>()
    for (const [copy, definition] of pairs) {
      if (definition.source.id) copiedBySource.set(definition.source.id, copy)
      if (copy !== node) {
        if (copy.type === "INSTANCE") {
          setInstanceOverride(overrides, node.id, copy.id, "sourceComponentId", definition.id)
          if (copy.componentId && copy.componentId !== definition.componentId)
            setInstanceOverride(overrides, node.id, copy.id, "componentId", copy.componentId)
        } else graph.updateNode(copy.id, { componentId: definition.id })
      }
      // A materialized export already contains the actual values, including unlisted overrides.
      for (const field of INSTANCE_OVERRIDE_FIELDS) {
        if (JSON.stringify(copy[field]) !== JSON.stringify(definition[field]))
          setInstanceOverride(overrides, node.id, copy.id, field)
      }
    }
    if (sparse) {
      for (const { node: child } of graph.flattenTree(node.id)) {
        const id = child.componentId ? graph.getNode(child.componentId)?.source.id : undefined
        if (id && !copiedBySource.has(id)) copiedBySource.set(id, child)
      }
    }
    const entries: unknown = source.overrides ?? source.instanceOverrides
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || typeof entry !== "object") continue
      const id = reference(entry.id ?? entry.nodeId)
      const target = id ? imported.get(id)?.node : node
      const copy = target && graph.isDescendant(target.id, node.id) ? target
        : id ? copiedBySource.get(id) : undefined
      if (!copy) {
        report("pixso-instance-overrides", "已跳过目标不存在的实例覆盖")
        continue
      }
      const values = entry.properties && typeof entry.properties === "object" && !Array.isArray(entry.properties)
        ? entry.properties as Record<string, unknown> : {}
      const fields: unknown[] = Array.isArray(entry.overriddenFields) ? entry.overriddenFields
        : typeof entry.field === "string" ? [entry.field] : Object.keys(values)
      for (const name of fields) {
        if (typeof name !== "string") continue
        const field = Object.hasOwn(overrideAliases, name) ? overrideAliases[name] : name
        if (!overrideFields.has(field)) continue
        const value = entry.field === name ? entry.value : Object.hasOwn(values, name) ? values[name] : undefined
        if (value !== undefined) applyOverrideValue(graph, copy, field, value)
        setInstanceOverride(overrides, node.id, copy.id, field)
      }
    }
    graph.updateNode(node.id, { instanceOverrides: overrides })
  }

  for (const layer of [...resolved.values()].reverse()) finish(layer)
}
