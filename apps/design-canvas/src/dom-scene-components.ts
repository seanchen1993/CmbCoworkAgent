import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { INSTANCE_OVERRIDE_FIELDS } from "@open-pencil/scene-graph/instances"
import { bindingOverrideField, createInstanceOverrideState, setInstanceOverride } from "@open-pencil/scene-graph/instances/overrides"
import { internalCanvas } from "@open-pencil/scene-graph/shared-styles"
import { DOM_COMPONENT_LIMITS } from "../../../src/main/services/design/canvas/dom-components"

const overrideFields = [...new Set(INSTANCE_OVERRIDE_FIELDS)]
const supported = new Set<string>(overrideFields)
const identity = new Set(["id", "parentId", "childIds", "source"])
const equal = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b)

function subtree(graph: SceneGraph, root: SceneNode) {
  return [root, ...graph.flattenTree(root.id).map(({ node }) => node).filter(node => node.id !== root.id)]
}

function compatible(reference: SceneNode[], occurrence: SceneNode[]) {
  return occurrence.length === reference.length && occurrence.every((copy, index) => {
    const master = reference[index]
    if (copy.type !== master.type || copy.componentId || copy.childIds.length !== master.childIds.length) return false
    return (Object.keys(copy) as Array<keyof SceneNode>).every(field => identity.has(field) || supported.has(field) ||
      (index === 0 && (field === "x" || field === "y" || field === "gridPosition" || field === "layoutPositioning")) ||
      equal(copy[field], master[field]))
  })
}

export function componentizeDomLayers(graph: SceneGraph, name: string, ids: string[], nodeLimit: number) {
  const layers = ids.map(id => graph.getNode(id)).filter(node => node?.type === "FRAME") as SceneNode[]
  const reference = layers[0] && subtree(graph, layers[0])
  if (!reference || reference.length > DOM_COMPONENT_LIMITS.layersPerComponent) return 0
  const copies = layers.map(layer => subtree(graph, layer)).filter(copy => compatible(reference, copy))
  if (copies.length < 2 || graph.nodes.size + reference.length + 1 > nodeLimit) return 0
  const page = internalCanvas(graph)
  const y = graph.getChildren(page.id).reduce((bottom, node) => Math.max(bottom, node.y + node.height + 32), 0)
  const master = graph.cloneTree(reference[0].id, page.id, { type: "COMPONENT", name, x: 0, y })
  if (!master) return 0
  const definitions = subtree(graph, master)
  const properties = new Map<number, string>()
  const componentPropertyDefinitions: SceneNode["componentPropertyDefinitions"] = []
  definitions.forEach((definition, index) => {
    if (definition.type !== "TEXT" || !copies.some(copy => copy[index].text !== definition.text)) return
    const id = `${master.id}_text_${index}`
    properties.set(index, id)
    componentPropertyDefinitions.push({ id, name: `文字 ${properties.size}`, type: "TEXT", defaultValue: definition.text })
    graph.updateNode(definition.id, { componentPropertyReferences: [{ propertyId: id, field: "TEXT" }] })
  })
  graph.updateNode(master.id, { componentPropertyDefinitions })

  for (const copy of copies) {
    const instance = copy[0]
    const instanceOverrides = createInstanceOverrideState()
    const assignments: Record<string, string> = {}
    for (const [index, target] of copy.entries()) {
      const definition = definitions[index]
      for (const field of overrideFields) {
        if (field === "boundVariables" || equal(target[field], definition[field])) continue
        setInstanceOverride(instanceOverrides, instance.id, target.id, field)
      }
      // The occurrence's display name includes its semantic label, even when it uses the default text.
      if (index === 0) setInstanceOverride(instanceOverrides, instance.id, target.id, "name")
      const bindings = new Set([...Object.keys(target.boundVariables), ...Object.keys(definition.boundVariables)])
      for (const field of bindings) {
        const value = target.boundVariables[field]
        if (value !== definition.boundVariables[field])
          setInstanceOverride(instanceOverrides, instance.id, target.id, bindingOverrideField(field), value ?? null)
      }
      const propertyId = properties.get(index)
      if (propertyId && target.text !== definition.text) assignments[propertyId] = target.text
      if (index > 0) graph.updateNode(target.id, { componentId: definition.id })
    }
    // updateNode indexes links on existing INSTANCE nodes. Keeping the IDs also preserves diagnostics and paint order.
    graph.updateNode(instance.id, { type: "INSTANCE" })
    graph.updateNode(instance.id, { componentId: master.id, componentPropertyAssignments: assignments, instanceOverrides })
  }
  return copies.length
}
