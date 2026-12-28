import { defineComponent, h, type PropType } from "vue"
import type { HandleMirroring, VectorNetwork, VectorRegion } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { hexToColor } from "./inspector/inspector-format"

export const handleMirroringModes = ["NONE", "ANGLE", "ANGLE_AND_LENGTH"] as const

export function reverseVectorNetwork(network: VectorNetwork): VectorNetwork {
  const segments = network.segments.map((segment) => ({
    ...segment,
    start: segment.end,
    end: segment.start,
    tangentStart: { ...segment.tangentEnd },
    tangentEnd: { ...segment.tangentStart }
  }))
  return {
    vertices: network.vertices.map((vertex) => ({ ...vertex })),
    segments,
    regions: network.regions.map((region) => ({ ...region, loops: region.loops.map((loop) => [...loop].reverse()) }))
  }
}

export function setVectorPathClosed(network: VectorNetwork, closed: boolean): VectorNetwork {
  const next: VectorNetwork = structuredClone(network)
  if (!next.vertices.length) return next
  const first = 0
  const last = next.vertices.length - 1
  const hasClosing = next.segments.some((segment) =>
    (segment.start === first && segment.end === last) || (segment.start === last && segment.end === first)
  )
  if (closed && !hasClosing) {
    next.segments.push({ start: last, end: first, tangentStart: { x: 0, y: 0 }, tangentEnd: { x: 0, y: 0 } })
    if (next.regions.length === 0) next.regions.push({ windingRule: "NONZERO", loops: [[...next.segments.keys()]] })
  } else if (!closed && hasClosing) {
    next.segments = next.segments.filter((segment) => !((segment.start === first && segment.end === last) || (segment.start === last && segment.end === first)))
    next.regions = next.regions.map((region) => ({ ...region, loops: region.loops.filter((loop) => loop.length < next.segments.length) }))
  }
  return next
}

export function updateVectorRegionFill(network: VectorNetwork, regionIndex: number, fills: VectorRegion["fills"]): VectorNetwork {
  return {
    ...network,
    vertices: network.vertices.map((vertex) => ({ ...vertex })),
    segments: network.segments.map((segment) => ({ ...segment, tangentStart: { ...segment.tangentStart }, tangentEnd: { ...segment.tangentEnd } })),
    regions: network.regions.map((region, index) => index === regionIndex ? { ...region, fills: fills ? structuredClone(fills) : undefined } : { ...region, loops: region.loops.map((loop) => [...loop]), ...(region.fills ? { fills: structuredClone(region.fills) } : {}) })
  }
}

export function setSelectedVertexMirroring(network: VectorNetwork, indices: Iterable<number>, mode: HandleMirroring): VectorNetwork {
  const selected = new Set(indices)
  return { ...network, vertices: network.vertices.map((vertex, index) => selected.has(index) ? { ...vertex, handleMirroring: mode } : { ...vertex }) }
}

export function clearVertexHandles(indices: readonly number[], clear: (index: number) => void): void {
  for (const index of indices) clear(index)
}

export const VectorEditPanel = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const run = (label: string, action: () => void) => props.adapter.runNodeEdit(label, action)
    const state = () => props.adapter.editor.state.nodeEditState
    const selected = () => [...(state()?.selectedVertexIndices ?? [])]
    const updateMirroring = (mode: HandleMirroring) => {
      const edit = state()
      if (!edit) return
      run("编辑顶点句柄", () => props.adapter.editor.setNodeEditNetwork(edit, setSelectedVertexMirroring(props.adapter.editor.getLiveNetwork(edit), selected(), mode)))
    }
    const vectorAction = (label: string, action: () => void) => run(label, action)
    return () => {
      void props.adapter.ui.version
      const edit = state()
      if (!edit) return null
      const node = props.adapter.editor.graph.getNode(edit.nodeId)
      if (!node) return null
      const blocked = props.adapter.ui.readOnly || props.adapter.ui.saving || props.adapter.ui.replacing || props.adapter.isLayerLocked(node.id)
      const network = props.adapter.editor.getLiveNetwork(edit)
      const first = selected()[0]
      const mode = first === undefined ? "NONE" : network.vertices[first]?.handleMirroring ?? "NONE"
      return h("section", { class: "vector-edit-panel", "aria-label": "矢量编辑" }, [
        h("h3", "矢量编辑"),
        h("label", { class: "property-control" }, ["句柄镜像", h("select", { value: mode, disabled: blocked, onChange: (event: Event) => updateMirroring((event.target as HTMLSelectElement).value as HandleMirroring) }, handleMirroringModes.map((value) => h("option", { value }, value)))]),
        h("div", { class: "drawer-actions" }, [
          h("button", { type: "button", disabled: blocked, onClick: () => vectorAction("水平对齐顶点", () => props.adapter.editor.nodeEditAlignVertices("horizontal", "center") ) }, "水平对齐"),
          h("button", { type: "button", disabled: blocked, onClick: () => vectorAction("垂直对齐顶点", () => props.adapter.editor.nodeEditAlignVertices("vertical", "center") ) }, "垂直对齐"),
          h("button", { type: "button", disabled: blocked, onClick: () => { const indices = selected(); if (indices.length) vectorAction("清除顶点句柄", () => clearVertexHandles(indices, (index) => props.adapter.editor.nodeEditZeroVertexHandles(index))) } }, "清除句柄"),
          h("button", { type: "button", disabled: blocked, onClick: () => vectorAction("断开顶点", () => props.adapter.editor.nodeEditBreakAtVertex()) }, "断开"),
          h("button", { type: "button", disabled: blocked || selected().length < 2, onClick: () => { const indices = selected(); if (indices.length >= 2) vectorAction("连接端点", () => props.adapter.editor.nodeEditConnectEndpoints(indices[0], indices[1])) } }, "连接"),
          h("button", { type: "button", disabled: blocked, onClick: () => vectorAction("删除顶点", () => props.adapter.editor.nodeEditDeleteSelected()) }, "删除")
        ]),
        h("div", { class: "drawer-actions" }, [
          h("button", { type: "button", disabled: blocked, onClick: () => run("反转路径", () => props.adapter.editor.setNodeEditNetwork(edit, reverseVectorNetwork(props.adapter.editor.getLiveNetwork(edit)))) }, "反转路径"),
          h("button", { type: "button", disabled: blocked, onClick: () => run("闭合路径", () => props.adapter.editor.setNodeEditNetwork(edit, setVectorPathClosed(props.adapter.editor.getLiveNetwork(edit), true))) }, "闭合"),
          h("button", { type: "button", disabled: blocked, onClick: () => run("打开路径", () => props.adapter.editor.setNodeEditNetwork(edit, setVectorPathClosed(props.adapter.editor.getLiveNetwork(edit), false))) }, "打开")
        ]),
        network.regions.length ? h("div", { class: "vector-region-list" }, network.regions.map((region, index) => {
          const persistedRegion = node.vectorNetwork?.regions[index] ?? region
          const solid = persistedRegion.fills?.find((fill) => fill.type === "SOLID")
          const color = solid?.color ? `#${[solid.color.r, solid.color.g, solid.color.b].map((value) => Math.round(value * 255).toString(16).padStart(2, "0")).join("")}` : "#000000"
          return h("label", { class: "property-control", key: index }, [`区域 ${index + 1}`, h("input", { type: "color", disabled: blocked, value: color, onChange: (event: Event) => {
          const color = hexToColor((event.target as HTMLInputElement).value)
          if (color) props.adapter.setVectorRegionFill?.(edit.nodeId, index, [{ type: "SOLID", color, opacity: 1, visible: true }])
          } })])
        })) : null
      ])
    }
  }
})
