import { defineComponent, h, type PropType } from "vue"
import type { SceneNode, VectorNetwork } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export const textOutlinePlugin = "design-canvas"
export const textOutlineKey = "sourceTextNodeId"

export function canConvertTextToOutline(node: Pick<SceneNode, "type" | "text"> | undefined): boolean {
  return node?.type === "TEXT" && node.text.trim().length > 0
}

export function validateOutlineNetwork(network: VectorNetwork | null | undefined): network is VectorNetwork {
  return Boolean(network && network.vertices.length > 0 && network.segments.length > 0 && network.vertices.every((vertex) => [vertex.x, vertex.y].every(Number.isFinite)))
}

export function outlinePluginData(node: Pick<SceneNode, "pluginData">, sourceTextNodeId: string): SceneNode["pluginData"] {
  const entries = (node.pluginData ?? []).filter((item) => !(item.pluginId === textOutlinePlugin && item.key === textOutlineKey))
  entries.push({ pluginId: textOutlinePlugin, key: textOutlineKey, value: sourceTextNodeId })
  return entries
}

export function outlineConversionPatch(node: Pick<SceneNode, "pluginData"> & { id: string }, network: VectorNetwork): Partial<SceneNode> {
  return { type: "VECTOR", vectorNetwork: structuredClone(network), pluginData: outlinePluginData(node, node.id) }
}

export const TextOutlineCommand = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true }, nodeId: String },
  setup(props) {
    const convert = () => {
      const id = props.nodeId ?? [...props.adapter.editor.state.selectedIds][0]
      if (id) props.adapter.convertTextToOutline(id)
    }
    return () => h("button", { type: "button", class: "text-outline-command", disabled: !props.nodeId, onClick: convert }, "文字转轮廓")
  }
})
