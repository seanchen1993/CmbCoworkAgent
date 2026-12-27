import { defineComponent, h, ref, watch, type PropType } from "vue"
import type { SceneGraph } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { parsePrototypeData } from "./PrototypeInteractionEditor"

export function prototypeDestination(node: { pluginData?: { pluginId: string; key: string; value: string }[] } | undefined): string | undefined {
  return parsePrototypeData(node as never).interactions.find((interaction) => interaction.destinationId)?.destinationId
}

export function flowStartingPointIds(graph: SceneGraph): string[] {
  return [...graph.getAllNodes()].filter((node) => parsePrototypeData(node).flowStartingPoint && node.type === "FRAME").map((node) => node.id)
}

export const PlayModeOverlay = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const history = ref<string[]>([])
    const current = ref<string>()
    watch(
      () => [props.adapter.view.playMode, props.adapter.view.playNodeId] as const,
      ([playing, nodeId]) => {
        if (!playing) {
          current.value = undefined
          history.value = []
          return
        }
        if (nodeId) current.value = nodeId
      },
      { immediate: true }
    )
    const stop = () => {
      props.adapter.stopPlayMode()
    }
    const go = (id: string) => {
      if (!props.adapter.editor.graph.getNode(id)) return
      if (current.value) history.value.push(current.value)
      current.value = id
      props.adapter.navigatePlayMode(id)
    }
    return () => {
      void props.adapter.ui.version
      if (!props.adapter.view.playMode) return null
      const node = current.value ? props.adapter.editor.graph.getNode(current.value) : undefined
      const destination = prototypeDestination(node)
      const starts = flowStartingPointIds(props.adapter.editor.graph)
      return h("div", { class: "play-mode-overlay", role: "dialog", "aria-label": "原型播放", "aria-modal": "false" }, [
        h("div", { class: "play-mode-toolbar" }, [h("strong", node?.name ?? "原型预览"), starts.length ? h("select", { value: current.value, onChange: (event: Event) => go((event.target as HTMLSelectElement).value) }, starts.map((id) => h("option", { value: id }, props.adapter.editor.graph.getNode(id)?.name ?? id))) : null, h("button", { type: "button", onClick: stop }, "退出播放")]),
        h("div", { class: "play-mode-stage", "aria-label": node ? `当前画板：${node.name}` : "请选择流程起点" }),
        h("div", { class: "play-mode-actions" }, [
          history.value.length ? h("button", { type: "button", onClick: () => { const previous = history.value.pop(); if (previous) { current.value = previous; props.adapter.navigatePlayMode(previous) } } }, "返回") : null,
          h("span", { class: "play-mode-frame-indicator" }, node ? `当前画板：${node.name}` : "请选择流程起点"),
          destination ? h("button", { type: "button", onClick: () => go(destination) }, "继续") : null
        ])
      ])
    }
  }
})
