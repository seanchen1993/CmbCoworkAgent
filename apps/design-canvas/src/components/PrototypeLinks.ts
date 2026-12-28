import { computed, defineComponent, h, onScopeDispose, ref, watch, type PropType } from "vue"
import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import { prototypePlugin } from "../../../../src/shared/design-canvas-split"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { parsePrototypeData } from "./PrototypeInteractionEditor"
import { readPrototypeMetadata, readPrototypeView } from "../../../../src/shared/design-canvas-prototype"

export function resolvePrototypeTarget(graph: Pick<SceneGraph, "getNode">, target: string): { target: string; node: SceneNode | undefined } {
  const directTarget = graph.getNode(target)
  if (directTarget) return { target: directTarget.id, node: directTarget }
  const legacyTarget = target.includes(":") ? target.split(":").pop() : undefined
  const node = legacyTarget ? graph.getNode(legacyTarget) : undefined
  return { target: node?.id ?? target, node }
}

/** Local board navigation. No source URL, executable handler or page script survives import. */
export const PrototypeLinks = defineComponent({
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    }
  },
  setup({ adapter }) {
    const { editor, ui } = adapter
    const active = ref(false)
    const history = ref<string[]>([])
    const graphVersion = ref(0)
    onScopeDispose(
      editor.onEditorEvent("graph:replaced", () => {
        graphVersion.value++
      })
    )
    watch(
      () => [graphVersion.value, editor.state.currentPageId],
      () => {
        active.value = false
        history.value = []
      }
    )
    const bindings = computed(() => {
      void graphVersion.value
      void ui.version
      const graph = editor.graph
      const page = editor.state.currentPageId
      const entries: { id: string; target: string; kind?: string; broken?: boolean }[] = []
      for (const node of graph.nodes.values()) {
        const legacy = node.pluginData?.find((entry) => entry.pluginId === prototypePlugin && entry.key === "target")?.value
        const modern = readPrototypeMetadata<{ triggers?: Array<{ actions?: Array<{ type?: string; targetScreenId?: string; overlayId?: string }> }> }>(node, "interaction")
        const modernTargets = (modern?.triggers ?? []).flatMap((trigger) => (trigger.actions ?? []).flatMap((action) => [action.targetScreenId, action.overlayId]))
        const targets = [legacy, ...parsePrototypeData(node).interactions.map((interaction) => interaction.destinationId), ...modernTargets]
          .filter((target, index, all): target is string => Boolean(target) && all.indexOf(target) === index)
        for (const target of targets) {
          const resolved = resolvePrototypeTarget(graph, target)
          const targetNode = resolved.node
          const resolvedTarget = resolved.target
          if (targetNode?.type === "FRAME" && graph.pageOf(node.id) === page)
            entries.push({ id: node.id, target: resolvedTarget, kind: readPrototypeView(targetNode)?.kind })
          else if (!targetNode) entries.push({ id: node.id, target: resolvedTarget, broken: true })
        }
      }
      return entries
    })
    const links = computed(() => {
      void ui.version
      const graph = editor.graph
      const page = editor.state.currentPageId
      return bindings.value.flatMap((binding) => {
        const node = graph.getNode(binding.id)
        const target = graph.getNode(binding.target)
        if (
          !node ||
          !target ||
          graph.pageOf(target.id) !== page ||
          target.type !== "FRAME" ||
          !target.visible
        )
          return []
        let root = node
        while (root.parentId && root.parentId !== page) {
          if (!root.visible || !root.opacity) return []
          const parent = graph.getNode(root.parentId)
          if (!parent) return []
          root = parent
        }
        if (root.id === target.id || !root.visible) return []
        return [
          {
            from: getAxisAlignedWorldBounds(node, graph),
            to: getAxisAlignedWorldBounds(target, graph),
            id: node.id,
            source: root.id,
            target: target.id,
            name: target.name
          }
        ]
      })
    })
    const focus = (id: string) => adapter.importViewport.focus({ nodeIds: [id] })
    return () => {
      if (!bindings.value.length) return null
      void adapter.view.showRulers
      const { zoom, panX, panY } = editor.state
      const controls = h("div", { class: "prototype-controls", "data-rulers-visible": adapter.view.showRulers ? "true" : "false" }, [
        h(
          "button",
          {
            type: "button",
            "aria-pressed": active.value,
            onClick: () => {
              active.value = !active.value
              history.value = []
            }
          },
          active.value ? "隐藏原型连线" : "原型连线"
        ),
        active.value && history.value.length
          ? h(
              "button",
              { type: "button", onClick: () => focus(history.value.pop()!) },
              "返回上一画板"
            )
          : null
      ])
      const broken = bindings.value.filter((binding) => binding.broken).length
      if (!active.value) return [controls, broken ? h("span", { class: "prototype-link-diagnostics", role: "status" }, `有 ${broken} 条断开的原型链接`) : null]
      const paths = []
      const buttons = []
      for (const { from, to, id, source, target, name } of links.value) {
        const left = from.x * zoom + panX,
          top = from.y * zoom + panY
        const width = from.width * zoom,
          height = from.height * zoom
        const rightward = to.x + to.width / 2 >= from.x + from.width / 2
        const x = left + (rightward ? width : 0),
          y = top + height / 2
        const tx = (to.x + (rightward ? 0 : to.width)) * zoom + panX
        const ty = (to.y + to.height / 2) * zoom + panY
        const mid = (tx + x) / 2
        paths.push(
          h("path", { d: `M${x} ${y} C${mid} ${y},${mid} ${ty},${tx} ${ty}`, fill: "none" }),
          h("circle", { cx: tx, cy: ty, r: 3 })
        )
        buttons.push(
          h("button", {
            type: "button",
            key: id,
            class: "prototype-link",
            title: "跳转到 " + name,
            "aria-label": "跳转到 " + name,
            style: {
              left: left + "px",
              top: top + "px",
              width: Math.max(6, width) + "px",
              height: Math.max(6, height) + "px"
            },
            onClick: () => {
              history.value = [...history.value.slice(-31), source]
              focus(target)
            }
          })
        )
      }
      return [
        h(
          "svg",
          { class: "prototype-lines", "aria-hidden": "true", stroke: "#6466f1", fill: "#6466f1" },
          paths
        ),
        ...buttons,
        controls
      ]
    }
  }
})
