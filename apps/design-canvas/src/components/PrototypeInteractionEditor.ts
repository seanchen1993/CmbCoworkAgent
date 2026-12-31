import { defineComponent, h, type PropType } from "vue"
import type { SceneNode } from "@open-pencil/scene-graph"
import { prototypePlugin } from "../../../../src/shared/design-canvas-split"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { readPrototypeView, type PrototypeViewMetadata } from "../../../../src/shared/design-canvas-prototype"

export type PrototypeTrigger = "ON_CLICK" | "ON_HOVER" | "ON_PRESS" | "ON_DELAY"
export type PrototypeAction = "NAVIGATE" | "OPEN_OVERLAY" | "CLOSE_OVERLAY" | "BACK" | "SWAP_OVERLAY" | "SCROLL_TO"
export type PrototypeTransition = "INSTANT" | "DISSOLVE" | "SLIDE_IN" | "SLIDE_OUT" | "PUSH"
export type PrototypeScrollBehavior = "NONE" | "VERTICAL" | "HORIZONTAL" | "BOTH"

export interface PrototypeInteraction {
  id: string
  trigger: PrototypeTrigger
  action: PrototypeAction
  destinationId?: string
  transition: PrototypeTransition
  overlay?: { placement: "CENTER" | "TOP_LEFT" | "TOP_RIGHT" | "BOTTOM_LEFT" | "BOTTOM_RIGHT"; backdrop: boolean }
  scrollBehavior: PrototypeScrollBehavior
}

export interface PrototypeDataV1 {
  version: 1
  interactions: PrototypeInteraction[]
  flowStartingPoint?: boolean
}

export function defaultPrototypeInteraction(destinationId?: string): PrototypeInteraction {
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `interaction-${Math.random().toString(36).slice(2)}`, trigger: "ON_CLICK", action: "NAVIGATE", destinationId,
    transition: "INSTANT", scrollBehavior: "NONE"
  }
}

export function serializePrototypeData(data: PrototypeDataV1): string {
  return JSON.stringify({ version: 1, interactions: data.interactions, ...(data.flowStartingPoint ? { flowStartingPoint: true } : {}) })
}

export function parsePrototypeData(node: Pick<SceneNode, "pluginData"> | undefined): PrototypeDataV1 {
  const entry = node?.pluginData?.find((item) => item.pluginId === prototypePlugin && item.key === "design-canvas.prototype.v1")
  if (entry) {
    try {
      const parsed = JSON.parse(entry.value) as Partial<PrototypeDataV1>
      if (parsed.version === 1 && Array.isArray(parsed.interactions)) {
        return { version: 1, interactions: parsed.interactions as PrototypeInteraction[], flowStartingPoint: parsed.flowStartingPoint === true }
      }
    } catch { /* fall through to legacy data */ }
  }
  const legacy = node?.pluginData?.find((item) => item.pluginId === prototypePlugin && item.key === "target")?.value
  return { version: 1, interactions: legacy ? [{ ...defaultPrototypeInteraction(legacy), id: "legacy-target" }] : [] }
}

export function writePrototypeData(
  node: Pick<SceneNode, "pluginData">,
  data: PrototypeDataV1,
  legacyTarget?: string | null
): SceneNode["pluginData"] {
  const entries = (node.pluginData ?? []).filter((item) =>
    !(item.pluginId === prototypePlugin && (item.key === "design-canvas.prototype.v1" || item.key === "target"))
  )
  entries.push({ pluginId: prototypePlugin, key: "design-canvas.prototype.v1", value: serializePrototypeData(data) })
  const existingTarget = node.pluginData?.find((item) => item.pluginId === prototypePlugin && item.key === "target")?.value
  const target = legacyTarget === null ? undefined : legacyTarget ?? existingTarget ?? data.interactions.find((item) => item.destinationId)?.destinationId
  if (target) entries.push({ pluginId: prototypePlugin, key: "target", value: target })
  return entries
}

export function updatePrototypeInteraction(data: PrototypeDataV1, index: number, patch: Partial<PrototypeInteraction>): PrototypeDataV1 {
  if (!data.interactions[index]) return data
  const interactions = data.interactions.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item)
  return { ...data, interactions }
}

export const PrototypeInteractionEditor = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const selected = () => [...props.adapter.editor.state.selectedIds]
      .map((id) => props.adapter.editor.graph.getNode(id)).find((node): node is SceneNode => Boolean(node))
    const update = (patch: Partial<PrototypeInteraction>) => {
      const node = selected()
      if (!node) return
      const data = parsePrototypeData(node)
      const next = data.interactions.length ? updatePrototypeInteraction(data, 0, patch) : { ...data, interactions: [defaultPrototypeInteraction(patch.destinationId),].map((item) => ({ ...item, ...patch })) }
      props.adapter.setPrototypeData?.(node.id, next)
    }
    return () => {
      void props.adapter.ui.version
      const node = selected()
      if (!node) return null
      const blocked = props.adapter.ui.readOnly || props.adapter.ui.saving || props.adapter.ui.replacing || props.adapter.isLayerLocked(node.id)
      const data = parsePrototypeData(node)
      const interaction = data.interactions[0]
      const view = readPrototypeView(node)
      const inferredOverlay = /(?:dialog|modal|drawer|popover|dropdown|menu|弹窗|抽屉|菜单|下拉)/i.test(node.name)
      const setView = (patch: Partial<PrototypeViewMetadata>) => {
        const next: PrototypeViewMetadata = {
          version: 1,
          kind: view?.kind ?? (inferredOverlay ? "dialog" : "screen"),
          ...view,
          ...patch
        }
        props.adapter.setPrototypeView?.(node.id, next)
      }
      return h("section", { class: "prototype-interaction-editor", "aria-label": "原型交互" }, [
        h("h3", "原型交互"),
        h("div", { class: "prototype-view-editor" }, [
          h("h4", "页面与浮层"),
          h("label", ["视图角色", h("select", { value: view?.kind ?? (inferredOverlay ? "dialog" : "screen"), disabled: blocked, onChange: (event: Event) => setView({ kind: (event.target as HTMLSelectElement).value as PrototypeViewMetadata["kind"] }) }, ["screen", "dialog", "drawer", "popover", "menu", "state_matrix", "module"].map((value) => h("option", { value }, value)))]),
          h("label", ["浮层范围", h("select", { value: view?.scope ?? "screen", disabled: blocked, onChange: (event: Event) => setView({ scope: (event.target as HTMLSelectElement).value as PrototypeViewMetadata["scope"] }) }, [h("option", { value: "screen" }, "当前页面"), h("option", { value: "global" }, "全局共享")])]),
          h("label", ["定位", h("select", { value: view?.placement ?? "center", disabled: blocked, onChange: (event: Event) => setView({ placement: (event.target as HTMLSelectElement).value as PrototypeViewMetadata["placement"] }) }, ["center", "anchor", "top", "bottom", "left", "right", "manual"].map((value) => h("option", { value }, value)))]),
          h("label", [h("input", { type: "checkbox", checked: view?.backdrop ?? inferredOverlay, disabled: blocked, onChange: (event: Event) => setView({ backdrop: (event.target as HTMLInputElement).checked }) }), "背景遮罩"]),
          h("label", [h("input", { type: "checkbox", checked: view?.scrollable ?? true, disabled: blocked, onChange: (event: Event) => setView({ scrollable: (event.target as HTMLInputElement).checked }) }), "允许滚动"]),
          h("label", [h("input", { type: "checkbox", checked: view?.fixed ?? false, disabled: blocked, onChange: (event: Event) => setView({ fixed: (event.target as HTMLInputElement).checked }) }), "固定层"]),
          inferredOverlay && !view ? h("button", { type: "button", disabled: blocked, onClick: () => setView({ kind: "dialog", scope: "screen", backdrop: true, dismiss: ["backdrop", "escape"] }) }, "确认名称推断为浮层") : null
        ]),
        h("select", { "aria-label": "触发器", value: interaction?.trigger ?? "ON_CLICK", disabled: blocked, onChange: (event: Event) => update({ trigger: (event.target as HTMLSelectElement).value as PrototypeTrigger }) }, ["ON_CLICK", "ON_HOVER", "ON_PRESS", "ON_DELAY"].map((value) => h("option", { value }, value))),
        h("select", { "aria-label": "动作", value: interaction?.action ?? "NAVIGATE", disabled: blocked, onChange: (event: Event) => update({ action: (event.target as HTMLSelectElement).value as PrototypeAction }) }, ["NAVIGATE", "OPEN_OVERLAY", "CLOSE_OVERLAY", "BACK", "SWAP_OVERLAY", "SCROLL_TO"].map((value) => h("option", { value }, value))),
        h("select", { "aria-label": "过渡", value: interaction?.transition ?? "INSTANT", disabled: blocked, onChange: (event: Event) => update({ transition: (event.target as HTMLSelectElement).value as PrototypeTransition }) }, ["INSTANT", "DISSOLVE", "SLIDE_IN", "SLIDE_OUT", "PUSH"].map((value) => h("option", { value }, value))),
        h("select", { "aria-label": "滚动行为", value: interaction?.scrollBehavior ?? "NONE", disabled: blocked, onChange: (event: Event) => update({ scrollBehavior: (event.target as HTMLSelectElement).value as PrototypeScrollBehavior }) }, ["NONE", "VERTICAL", "HORIZONTAL", "BOTH"].map((value) => h("option", { value }, value))),
        h("label", ["目标图层 ID", h("input", { value: interaction?.destinationId ?? "", placeholder: "页面或浮层 FRAME ID", disabled: blocked, onChange: (event: Event) => update({ destinationId: (event.target as HTMLInputElement).value || undefined }) })]),
        h("div", { class: "prototype-modern-actions" }, [
          h("button", { type: "button", disabled: blocked, onClick: () => props.adapter.setPrototypeAction?.(node.id, { type: "back" }) }, "添加返回"),
          h("button", { type: "button", disabled: blocked, onClick: () => props.adapter.setPrototypeAction?.(node.id, { type: "reset" }) }, "添加重置"),
          h("button", { type: "button", disabled: blocked, onClick: () => props.adapter.setPrototypeAction?.(node.id, { type: "set-state", stateKey: "selected", value: true }) }, "添加状态切换")
        ]),
        h("div", { class: "prototype-modern-actions" }, [
          h("button", { type: "button", disabled: blocked || !interaction, onClick: () => props.adapter.setPrototypeData?.(node.id, { ...data, interactions: data.interactions.filter((_, index) => index !== 0) }) }, "删除交互"),
          h("button", { type: "button", disabled: blocked, onClick: () => props.adapter.setPrototypeData?.(node.id, { ...data, flowStartingPoint: !data.flowStartingPoint }) }, data.flowStartingPoint ? "取消流程起点" : "设为流程起点")
        ])
      ])
    }
  }
})
