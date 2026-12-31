import { projectNativeGradientCss } from "./gradient-paints"
import { SceneGraph, type SceneNode, type VariableValue } from "@open-pencil/scene-graph"
import { variableValueReferences } from "@open-pencil/scene-graph/variables"
import { sceneNodesToDesignDocument, variableCSSNames } from "@open-pencil/dom-css/export"
import type {
  DesignComponent,
  DesignNode,
  DesignToken,
  Diagnostic,
  Scalar
} from "../../../../src/shared/design-codegen"

export function collectCodegenNodes(graph: SceneGraph, roots: readonly string[]): SceneNode[] {
  const result: SceneNode[] = []
  const seen = new Set<string>()
  const stack = [...roots].reverse()
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    const node = graph.getNode(id)
    if (!node) throw new Error("Canvas node missing from pinned scene")
    seen.add(id)
    result.push(node)
    for (let i = node.childIds.length - 1; i >= 0; i--) stack.push(node.childIds[i])
  }
  return result
}

export function projectCodegenGraph(graph: SceneGraph, roots: readonly string[]) {
  const selected = collectCodegenNodes(graph, roots)
  const visibleScope = new Set(selected.map((node) => node.id))
  const dependencies = new Map(selected.map((node) => [node.id, node]))
  const styles = new Set<string>()
  const images = new Set<string>()
  const nodeImages = new Map<string, string[]>()
  const modes = new Map<string, Set<string>>()
  const variableIds = new Set<string>()
  const diagnostics: Diagnostic[] = []
  const masterIds = new Set<string>()
  const signatures = new Map<string, DesignComponent>()
  const variantValuesByNode = new Map<string, DesignNode["component"]>()
  for (const node of dependencies.values()) {
    const imageKeys = new Set<string>()
    for (const fill of [...node.fills, ...node.strokes, ...node.styleRuns.flatMap(run => run.style.fills ?? [])]) {
      if (fill.imageHash) imageKeys.add(fill.imageHash)
    }
    for (const image of imageKeys) {
      if (graph.images.has(image)) images.add(image)
      else
        diagnostics.push({
          code: "ASSET_MISSING",
          severity: "warning",
          nodeId: visibleScope.has(node.id) ? node.id : undefined,
          message: "An image fill is unavailable"
        })
    }
    nodeImages.set(
      node.id,
      [...imageKeys].filter((image) => graph.images.has(image))
    )
    for (const variableId of Object.values(node.boundVariables)) variableIds.add(variableId)
    for (const styleId of [
      node.fillStyleId,
      node.strokeStyleId,
      node.textStyleId,
      node.effectStyleId
    ]) {
      if (!styleId || styles.has(styleId)) continue
      const style = graph.getNode(styleId)
      if (style) {
        styles.add(styleId)
        dependencies.set(styleId, style)
      }
    }
    const master = node.componentId ? graph.getNode(node.componentId) : undefined
    if (!master) continue
    if (!masterIds.has(master.id)) {
      masterIds.add(master.id)
      for (const child of collectCodegenNodes(graph, [master.id])) dependencies.set(child.id, child)
    }
    const parent = master.parentId && graph.getNode(master.parentId)
    const definition = parent && parent.type === "COMPONENT_SET" ? parent : master
    const properties = definition.componentPropertyDefinitions
    const slots = properties
      .filter((prop) => String(prop.type).includes("SLOT"))
      .map((prop) => prop.name)
    const values = Object.fromEntries(
      master.variantPropSpecs.map((prop) => [
        properties.find((item) => item.id === prop.propDefId)?.name ?? prop.propDefId,
        prop.value
      ])
    )
    const key = definition.componentKey ?? master.componentKey ?? undefined
    let signature = signatures.get(definition.id)
    if (!signature) {
      signature = {
        id: definition.id,
        key,
        name: definition.name,
        slots,
        instanceNodeIds: [],
        variantValues: Object.fromEntries(
          properties
            .filter((prop) => prop.variantOptions?.length)
            .map((prop) => [prop.name, prop.variantOptions!])
        ),
        propCandidates: properties.flatMap((prop) => {
          const type = String(prop.type).toLowerCase()
          if (type === "text" || type === "boolean" || type === "variant" || type === "slot") {
            return [{ name: prop.name, type }]
          }
          return []
        })
      }
      signatures.set(definition.id, signature)
    }
    variantValuesByNode.set(node.id, { id: definition.id, key, variants: values })
  }

  const graphNodes = new Map(dependencies)
  for (const node of dependencies.values()) {
    let ancestor: SceneNode | undefined = node
    const seen = new Set<string>()
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id)
      graphNodes.set(ancestor.id, ancestor)
      for (const [collection, mode] of Object.entries(ancestor.variableModes)) {
        const set = modes.get(collection) ?? new Set<string>()
        set.add(mode)
        modes.set(collection, set)
      }
      ancestor = ancestor.parentId ? graph.getNode(ancestor.parentId) : undefined
    }
  }

  const filteredTokens = new SceneGraph()
  const tokenKey = (id: string) => graph.variables.get(id)?.key || id
  for (const id of variableIds) {
    const variable = graph.variables.get(id)
    const collection = variable && graph.variableCollections.get(variable.collectionId)
    if (!variable || !collection) continue
    const allowed = modes.get(collection.id) ?? new Set<string>()
    const keep = (mode: string) => mode === collection.defaultModeId || allowed.has(mode)
    const valuesByMode = Object.fromEntries(
      Object.entries(variable.valuesByMode).filter(([mode]) => keep(mode))
    )
    for (const value of Object.values(valuesByMode)) {
      for (const alias of variableValueReferences(value)) variableIds.add(alias)
    }
    filteredTokens.variables.set(id, {
      ...variable,
      valuesByMode,
      pluginData: undefined,
      expressions:
        variable.expressions &&
        Object.fromEntries(Object.entries(variable.expressions).filter(([mode]) => keep(mode)))
    })
    if (!filteredTokens.variableCollections.has(collection.id)) {
      filteredTokens.variableCollections.set(collection.id, {
        ...collection,
        pluginData: undefined,
        modes: collection.modes.filter((mode) => keep(mode.modeId)),
        variableIds: []
      })
    }
    filteredTokens.variableCollections.get(collection.id)!.variableIds.push(id)
  }

  const renderGraph = new SceneGraph()
  renderGraph.rootId = graph.rootId
  renderGraph.documentColorSpace = graph.documentColorSpace
  renderGraph.documentKind = graph.documentKind
  renderGraph.nodes = new Map(
    [...graphNodes].map(([id, node]) => [
      id,
      { ...node, childIds: node.childIds.filter((child) => graphNodes.has(child)) }
    ])
  )
  renderGraph.images = new Map([...images].map((id) => [id, graph.images.get(id)!]))
  renderGraph.variables = filteredTokens.variables
  renderGraph.variableCollections = filteredTokens.variableCollections
  for (const id of styles) filteredTokens.nodes.set(id, dependencies.get(id)!)

  const cssByNode = new Map<string, Record<string, string>>()
  for (const node of renderGraph.getAllNodes()) projectNativeGradientCss(node)
  const styled = sceneNodesToDesignDocument(renderGraph, roots).children.slice()
  while (styled.length) {
    const element = styled.pop()!
    if (element.type !== "element") continue
    if (element.sourceSceneNodeId && element.inlineStyle) {
      cssByNode.set(
        element.sourceSceneNodeId,
        Object.fromEntries(
          Object.entries(element.inlineStyle).filter(([, value]) => !/url\s*\(/i.test(value))
        )
      )
    }
    styled.push(...element.children)
  }
  const nodes: DesignNode[] = selected.map((node) => {
    const component = variantValuesByNode.get(node.id)
    if (component) signatures.get(component.id)?.instanceNodeIds.push(node.id)
    return {
      id: node.id,
      parentId: node.parentId && visibleScope.has(node.parentId) ? node.parentId : undefined,
      childIds: node.childIds.filter((id) => visibleScope.has(id)),
      type: node.type,
      name: node.name,
      visible: node.visible,
      bounds: { ...graph.getAbsolutePosition(node.id), width: node.width, height: node.height },
      layout: {
        kind:
          node.layoutMode === "NONE"
            ? "absolute"
            : node.layoutMode === "GRID"
              ? "grid"
              : node.layoutMode === "HORIZONTAL"
                ? "horizontal"
                : "vertical",
        spacing: node.itemSpacing,
        padding: {
          top: node.paddingTop,
          right: node.paddingRight,
          bottom: node.paddingBottom,
          left: node.paddingLeft
        }
      },
      text: node.type === "TEXT" ? node.text : undefined,
      component,
      css: cssByNode.get(node.id),
      tokenBindings: Object.fromEntries(
        Object.entries(node.boundVariables)
          .filter(([, id]) => filteredTokens.variables.has(id))
          .map(([field, id]) => [field, tokenKey(id)])
      )
    }
  })
  const publicValue = (value: VariableValue, resolved?: unknown): Scalar | { alias: string } => {
    if (typeof value !== "object") return value
    if ("aliasId" in value)
      return filteredTokens.variables.has(value.aliasId) ? { alias: tokenKey(value.aliasId) } : null
    const literal = "expression" in value ? resolved : value
    if (typeof literal === "string" || typeof literal === "number" || typeof literal === "boolean")
      return literal
    if (
      literal &&
      typeof literal === "object" &&
      "r" in literal &&
      "g" in literal &&
      "b" in literal
    ) {
      return `rgba(${Number(literal.r) * 255}, ${Number(literal.g) * 255}, ${Number(literal.b) * 255}, ${"a" in literal ? Number(literal.a) : 1})`
    }
    return null
  }
  const cssNames = variableCSSNames(filteredTokens.variables.values())
  const tokens: DesignToken[] = [...filteredTokens.variables.values()].map((variable) => {
    const collection = filteredTokens.variableCollections.get(variable.collectionId)!
    return {
      key: tokenKey(variable.id),
      name: variable.name,
      collection: collection.name,
      defaultMode: collection.defaultModeId,
      cssName: cssNames.has(variable.id) ? "--" + cssNames.get(variable.id) : undefined,
      type:
        variable.type === "FLOAT"
          ? "number"
          : variable.type === "COLOR"
            ? "color"
            : variable.type === "BOOLEAN"
              ? "boolean"
              : "string",
      valuesByMode: Object.fromEntries(
        Object.entries(variable.valuesByMode).map(([mode, value]) => [
          mode,
          publicValue(value, filteredTokens.resolveVariable(variable.id, mode))
        ])
      )
    }
  })
  return {
    filteredTokens,
    renderGraph,
    nodes,
    tokens,
    nodeImages,
    images,
    diagnostics,
    components: [...signatures.values()].filter((component) => component.instanceNodeIds.length > 0)
  }
}
