import { defineComponent, h, ref, type PropType } from "vue"
import type { Fill, Stroke } from "@open-pencil/scene-graph"
import { CanvasIcon } from "../icons/CanvasIcon"
import { colorToHex, formatOpacity, hexToColor, parseOpacity } from "./inspector-format"
import { gradientHex } from "../../../../../src/shared/design-css-gradient"
import { ColorPopover } from "./ColorPopover"

export function paintLayerTypeLabel(type: string): string {
  return type === "SOLID" ? "纯色" : ({ GRADIENT_LINEAR: "线性渐变", GRADIENT_RADIAL: "径向渐变", GRADIENT_ANGULAR: "角度渐变", GRADIENT_DIAMOND: "菱形渐变" } as Record<string, string>)[type] ?? type
}

export const PaintLayerRow = defineComponent({
  props: {
    paint: { type: Object as PropType<Fill | Stroke>, required: true },
    node: { type: Object as PropType<{ width: number; height: number }>, default: () => ({ width: 1, height: 1 }) },
    index: { type: Number, required: true },
    active: Boolean,
    stroke: Boolean,
    disabled: Boolean,
    onChange: { type: Function as PropType<(paint: Fill | Stroke) => void>, required: true },
    onRemove: { type: Function as PropType<() => void>, required: true },
    onSelect: Function as PropType<(() => void) | undefined>,
    onEditCanvas: Function as PropType<(() => void) | undefined>
  },
  setup(props) {
    const open = ref(false)
    const swatchEl = ref<HTMLElement | null>(null)
    const swatch = () => props.paint.type === "SOLID" ? colorToHex(props.paint.color) : gradientHex(props.paint.color)
    return () => h("div", { class: ["paint-layer-row", props.active ? "active" : ""], onClick: () => props.onSelect?.() }, [
      h("button", { ref: swatchEl, type: "button", class: "paint-layer-swatch", disabled: props.disabled, title: "编辑颜色", style: { background: swatch() }, onClick: () => { open.value = !open.value } }),
      h("input", { class: "paint-layer-name", type: "text", value: props.paint.type === "SOLID" ? swatch() : paintLayerTypeLabel(props.paint.type), disabled: props.disabled, "aria-label": `绘制 ${props.index + 1}`, onChange: (event: Event) => { if (props.paint.type !== "SOLID") return; const color = hexToColor((event.target as HTMLInputElement).value, props.paint.color.a); if (color) props.onChange({ ...props.paint, color }) } }),
      h("input", { class: "paint-layer-opacity", type: "text", inputmode: "decimal", value: formatOpacity(props.paint.opacity), disabled: props.disabled, "aria-label": "绘制不透明度", onChange: (event: Event) => { const value = parseOpacity((event.target as HTMLInputElement).value); if (value !== undefined) props.onChange({ ...props.paint, opacity: value }) } }),
      h("button", { type: "button", class: "paint-layer-icon", disabled: props.disabled, title: props.paint.visible ? "隐藏绘制" : "显示绘制", "aria-label": props.paint.visible ? "隐藏绘制" : "显示绘制", onClick: () => props.onChange({ ...props.paint, visible: !props.paint.visible }) }, h(CanvasIcon, { name: props.paint.visible ? "eye" : "eyeOff", size: 14 })),
      h("button", { type: "button", class: "paint-layer-icon", disabled: props.disabled, title: "移除绘制", "aria-label": "移除绘制", onClick: props.onRemove }, h(CanvasIcon, { name: "minus", size: 14 })),
      open.value ? h(ColorPopover, { paint: props.paint, node: props.node, anchor: swatchEl.value, disabled: props.disabled, onChange: props.onChange, onEditCanvas: props.onEditCanvas, onClose: () => { open.value = false } }) : null
    ])
  }
})
