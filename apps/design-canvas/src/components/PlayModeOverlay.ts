import { defineComponent, h, ref, type PropType } from "vue"
import type { Tool } from "@open-pencil/core"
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
    const saved = ref<{ tool: Tool; selection: string[]; panX: number; panY: number; zoom: number }>()
    const history = ref<string[]>([])
    const current = ref<string>()
    const start = () => {
      if (saved.value) return
      const { editor } = props.adapter
      saved.value = { tool: editor.state.activeTool, selection: [...editor.state.selectedIds], panX: editor.state.panX, panY: editor.state.panY, zoom: editor.state.zoom }
      current.value = [...editor.state.selectedIds][0] ?? editor.state.currentPageId
      history.value = []
      props.adapter.startPlayMode(current.value)
    }
    const stop = () => {
      const { editor } = props.adapter
      props.adapter.stopPlayMode()
      if (saved.value) {
        editor.setTool(saved.value.tool)
        editor.select(saved.value.selection)
        editor.zoomToLevel(saved.value.zoom)
        editor.pan(saved.value.panX - editor.state.panX, saved.value.panY - editor.state.panY)
      }
      saved.value = undefined
      current.value = undefined
      history.value = []
    }
    const go = (id: string) => {
      if (!props.adapter.editor.graph.getNode(id)) return
      if (current.value) history.value.push(current.value)
      current.value = id
      props.adapter.navigatePlayMode(id)
    }
    return () => {
      void props.adapter.ui.version
      if (!props.adapter.view.playMode && !saved.value) return null
      if (!saved.value) start()
      const node = current.value ? props.adapter.editor.graph.getNode(current.value) : undefined
      const destination = prototypeDestination(node)
      const starts = flowStartingPointIds(props.adapter.editor.graph)
      return h("div", { class: "play-mode-overlay", role: "dialog", "aria-label": "原型播放" }, [
        h("div", { class: "play-mode-toolbar" }, [h("strong", node?.name ?? "原型预览"), starts.length ? h("select", { value: current.value, onChange: (event: Event) => { const id = (event.target as HTMLSelectElement).value; current.value = id; props.adapter.navigatePlayMode(id) } }, starts.map((id) => h("option", { value: id }, props.adapter.editor.graph.getNode(id)?.name ?? id))) : null, h("button", { type: "button", onClick: stop }, "退出播放")]),
        h("div", { class: "play-mode-stage" }, [h("p", node ? `当前画板：${node.name}` : "请选择流程起点")]),
        h("div", { class: "play-mode-actions" }, [
          history.value.length ? h("button", { type: "button", onClick: () => { const previous = history.value.pop(); if (previous) { current.value = previous; props.adapter.navigatePlayMode(previous) } } }, "返回") : null,
          destination ? h("button", { type: "button", onClick: () => go(destination) }, "继续") : null
        ])
      ])
    }
  }
})
