import { defineComponent, h, ref, type PropType } from "vue"
import type { Effect, SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"
import { CanvasIcon } from "../icons/CanvasIcon"
import { InspectorInput } from "./InspectorInput"
import { InspectorSection } from "./InspectorSection"
import { applyInstanceSafeNodeChanges, runInspectorEdit } from "./inspector-edit"
import { colorToHex, hexToColor, formatOpacity, parseOpacity } from "./inspector-format"

export type InspectorEffectType = "DROP_SHADOW" | "INNER_SHADOW" | "LAYER_BLUR" | "BACKGROUND_BLUR" | "FOREGROUND_BLUR" | "GLASS" | "NOISE" | "TEXTURE"
export const effectTypeOptions: readonly InspectorEffectType[] = ["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR", "FOREGROUND_BLUR", "GLASS", "NOISE", "TEXTURE"]
const labels: Record<InspectorEffectType, string> = { DROP_SHADOW: "外阴影", INNER_SHADOW: "内阴影", LAYER_BLUR: "图层模糊", BACKGROUND_BLUR: "背景模糊", FOREGROUND_BLUR: "前景模糊", GLASS: "玻璃", NOISE: "噪点", TEXTURE: "纹理" }

export function createDefaultEffect(type: InspectorEffectType = "DROP_SHADOW"): Effect {
  return {
    type,
    color: { r: 0, g: 0, b: 0, a: 0.25 },
    offset: { x: 0, y: 4 },
    radius: 12,
    spread: 0,
    visible: true
  }
}

export function switchEffectType(effect: Effect, type: InspectorEffectType): Effect {
  const next = { ...effect, type, offset: { ...effect.offset }, color: { ...effect.color } } as Record<string, unknown>
  for (const key of ["glass", "progressive", "noise", "texture"]) delete next[key]
  if (["LAYER_BLUR", "BACKGROUND_BLUR", "FOREGROUND_BLUR"].includes(type)) next.progressive = { startRadius: 0, startOffset: { x: 0, y: 0 }, endOffset: { x: 1, y: 1 } }
  if (type === "GLASS") next.glass = { refraction: 0.5, depth: 8, lightAngle: 0, lightIntensity: 0.5, dispersion: 0 }
  if (type === "NOISE") next.noise = { noiseType: "MONOTONE", noiseSize: { x: 4, y: 4 }, density: 0.2 }
  if (type === "TEXTURE") next.texture = { noiseSize: { x: 4, y: 4 }, clipToShape: true }
  return next as unknown as Effect
}

export function progressiveBlurPatch(effect: Effect, patch: Partial<NonNullable<Effect["progressive"]>>): Effect {
  return { ...effect, progressive: { ...(effect.progressive ?? { startRadius: 0, startOffset: { x: 0, y: 0 }, endOffset: { x: 1, y: 1 } }), ...patch } }
}

export function updateEffectAt(effects: readonly Effect[], index: number, patch: Partial<Effect>): Effect[] {
  return effects.map((effect, current) => current === index ? { ...effect, ...patch, offset: patch.offset ? { ...patch.offset } : effect.offset, color: patch.color ? { ...patch.color } : effect.color } : { ...effect })
}

export function replaceEffectAt(effects: readonly Effect[], index: number, next: Effect): Effect[] {
  return effects.map((effect, current) => current === index ? next : { ...effect })
}

export const EffectsEditor = defineComponent({
  props: {
    adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true },
    node: { type: Object as PropType<SceneNode>, required: true },
    disabled: Boolean
  },
  setup(props) {
    const expanded = ref<number | null>(null)
    const commit = (effects: Effect[], label = "编辑效果") => {
      runInspectorEdit(props.adapter, label, () => applyInstanceSafeNodeChanges(props.adapter.editor.graph, props.node.id, { effects }))
    }
    const editAt = (index: number, patch: Partial<Effect>, label = "编辑效果") => commit(updateEffectAt(props.node.effects ?? [], index, patch), label)
    const setColor = (index: number, value: string) => {
      const current = props.node.effects[index]
      const color = hexToColor(value, current?.color.a ?? 1)
      if (color) editAt(index, { color }, "修改效果颜色")
    }
    return () => {
      void props.adapter.ui.version
      const effects = props.adapter.editor.graph.getNode(props.node.id)?.effects ?? props.node.effects ?? []
      const blocked = props.disabled || props.adapter.ui.saving || props.adapter.ui.readOnly || props.adapter.ui.replacing || props.adapter.isLayerLocked(props.node.id)
      const add = () => commit([...effects, createDefaultEffect()], "添加效果")
      return h(InspectorSection, { title: "效果", addTitle: "添加效果", add, disabled: blocked }, {
        default: () => effects.map((effect, index) => {
          const type = effect.type as InspectorEffectType
          const shadow = type === "DROP_SHADOW" || type === "INNER_SHADOW"
          return h("div", { class: "effect-row", key: `${props.node.id}-${index}` }, [
            h("button", { type: "button", class: "paint-layer-icon", title: effect.visible ? "隐藏效果" : "显示效果", "aria-label": effect.visible ? "隐藏效果" : "显示效果", disabled: blocked, onClick: () => editAt(index, { visible: !effect.visible }, "切换效果可见性") }, h(CanvasIcon, { name: effect.visible ? "eye" : "eyeOff", size: 14 })),
            h("select", { value: type, disabled: blocked, "aria-label": "效果类型", onChange: (event: Event) => commit(replaceEffectAt(effects, index, switchEffectType(effect, (event.target as HTMLSelectElement).value as InspectorEffectType)), "切换效果类型") }, effectTypeOptions.map((value) => h("option", { value }, labels[value]))),
            h("button", { type: "button", class: "paint-layer-icon", title: expanded.value === index ? "收起设置" : "展开设置", "aria-label": expanded.value === index ? "收起设置" : "展开设置", onClick: () => { expanded.value = expanded.value === index ? null : index } }, h(CanvasIcon, { name: expanded.value === index ? "chevronDown" : "chevronRight", size: 13 })),
            h("button", { type: "button", class: "paint-layer-icon", title: "移除效果", "aria-label": "移除效果", disabled: blocked, onClick: () => commit(effects.filter((_, current) => current !== index), "移除效果") }, h(CanvasIcon, { name: "minus", size: 14 })),
            expanded.value === index ? h("div", { class: "effect-settings" }, [
              shadow ? h("div", { class: "effect-grid" }, [
                h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "X", value: effect.offset.x, dataProperty: `effect-${index}-x`, field: "x", scrubbable: false, disabled: blocked, onCommit: (value: number) => editAt(index, { offset: { ...effect.offset, x: value } }) }),
                h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "Y", value: effect.offset.y, dataProperty: `effect-${index}-y`, field: "y", scrubbable: false, disabled: blocked, onCommit: (value: number) => editAt(index, { offset: { ...effect.offset, y: value } }) }),
                h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "模糊", value: effect.radius, dataProperty: `effect-${index}-radius`, field: "radius", scrubbable: false, min: 0, disabled: blocked, onCommit: (value: number) => editAt(index, { radius: value }) }),
                h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "扩展", value: effect.spread, dataProperty: `effect-${index}-spread`, field: "spread", scrubbable: false, disabled: blocked, onCommit: (value: number) => editAt(index, { spread: value }) }),
                h("label", ["颜色", h("input", { type: "color", value: colorToHex(effect.color), disabled: blocked, onChange: (event: Event) => setColor(index, (event.target as HTMLInputElement).value) })]),
                h("label", ["HEX", h("input", { type: "text", value: colorToHex(effect.color), disabled: blocked, onChange: (event: Event) => setColor(index, (event.target as HTMLInputElement).value) })]),
                h("label", ["透明度", h("input", { type: "text", inputmode: "decimal", value: formatOpacity(effect.color.a), disabled: blocked, onChange: (event: Event) => { const value = parseOpacity((event.target as HTMLInputElement).value); if (value !== undefined) editAt(index, { color: { ...effect.color, a: value } }) } })])
              ]) : h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "模糊半径", value: effect.radius, dataProperty: `effect-${index}-radius`, field: "radius", scrubbable: false, min: 0, disabled: blocked, onCommit: (value: number) => editAt(index, { radius: value }) }),
            expanded.value === index && effect.progressive ? h("div", { class: "effect-progressive-settings" }, [
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "起始模糊", value: effect.progressive.startRadius, dataProperty: `effect-${index}-start-radius`, field: "radius", scrubbable: false, min: 0, disabled: blocked, onCommit: (value: number) => editAt(index, { progressive: progressiveBlurPatch(effect, { startRadius: value }).progressive }, "编辑渐进模糊") }),
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "起始 X", value: effect.progressive.startOffset.x, dataProperty: `effect-${index}-start-x`, field: "x", scrubbable: false, disabled: blocked, onCommit: (value: number) => editAt(index, { progressive: { ...effect.progressive!, startOffset: { ...effect.progressive!.startOffset, x: value } } }, "编辑渐进模糊") }),
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "起始 Y", value: effect.progressive.startOffset.y, dataProperty: `effect-${index}-start-y`, field: "y", scrubbable: false, disabled: blocked, onCommit: (value: number) => editAt(index, { progressive: { ...effect.progressive!, startOffset: { ...effect.progressive!.startOffset, y: value } } }, "编辑渐进模糊") })
            ]) : null,
            expanded.value === index && effect.glass ? h("div", { class: "effect-grid" }, [
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "折射", value: effect.glass.refraction, dataProperty: `effect-${index}-refraction`, field: "radius", scrubbable: false, min: 0, max: 1, disabled: blocked, onCommit: (value: number) => editAt(index, { glass: { ...effect.glass!, refraction: value } }, "编辑玻璃效果") }),
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "深度", value: effect.glass.depth, dataProperty: `effect-${index}-depth`, field: "radius", scrubbable: false, min: 0, disabled: blocked, onCommit: (value: number) => editAt(index, { glass: { ...effect.glass!, depth: value } }, "编辑玻璃效果") }),
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "光照强度", value: effect.glass.lightIntensity, dataProperty: `effect-${index}-light`, field: "radius", scrubbable: false, min: 0, max: 1, disabled: blocked, onCommit: (value: number) => editAt(index, { glass: { ...effect.glass!, lightIntensity: value } }, "编辑玻璃效果") })
            ]) : null,
            expanded.value === index && effect.noise ? h("div", { class: "effect-grid" }, [
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "噪点密度", value: effect.noise.density, dataProperty: `effect-${index}-density`, field: "radius", scrubbable: false, min: 0, max: 1, disabled: blocked, onCommit: (value: number) => editAt(index, { noise: { ...effect.noise!, density: value } }, "编辑噪点效果") }),
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "噪点尺寸", value: effect.noise.noiseSize.x, dataProperty: `effect-${index}-noise-size`, field: "radius", scrubbable: false, min: 0, disabled: blocked, onCommit: (value: number) => editAt(index, { noise: { ...effect.noise!, noiseSize: { x: value, y: value } } }, "编辑噪点效果") })
            ]) : null,
            expanded.value === index && effect.texture ? h("div", { class: "effect-grid" }, [
              h(InspectorInput, { adapter: props.adapter, nodeId: props.node.id, label: "纹理尺寸", value: effect.texture.noiseSize.x, dataProperty: `effect-${index}-texture-size`, field: "radius", scrubbable: false, min: 0, disabled: blocked, onCommit: (value: number) => editAt(index, { texture: { ...effect.texture!, noiseSize: { x: value, y: value } } }, "编辑纹理效果") }),
              h("label", { class: "inspector-check" }, [h("input", { type: "checkbox", checked: effect.texture.clipToShape, disabled: blocked, onChange: (event: Event) => editAt(index, { texture: { ...effect.texture!, clipToShape: (event.target as HTMLInputElement).checked } }, "编辑纹理效果") }), "限制在形状内"])
            ]) : null
            ]) : null
          ])
        })
      })
    }
  }
})

