import { defineComponent, h, onMounted, onScopeDispose, ref, watch, type PropType } from "vue"
import { GradientEditorRoot } from "@open-pencil/vue/primitives/GradientEditor"
import type { Fill } from "@open-pencil/scene-graph"
import { defaultGradientStops, gradientPoint, invertGradientTransform } from "@open-pencil/scene-graph/gradient"
import { cssColor, gradientHex } from "../../../../../src/shared/design-css-gradient"
import { CanvasIcon } from "../icons/CanvasIcon"
import { colorToHex, formatOpacity, hexToColor, parseOpacity } from "./inspector-format"

const identity = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 }
const gradientLabels: Record<string, string> = {
  GRADIENT_LINEAR: "线性渐变", GRADIENT_RADIAL: "径向渐变", GRADIENT_ANGULAR: "角度渐变", GRADIENT_DIAMOND: "菱形渐变"
}

export const ColorPopover = defineComponent({
  props: {
    paint: { type: Object as PropType<Fill>, required: true },
    anchor: { type: Object as PropType<HTMLElement | null>, default: null },
    node: { type: Object as PropType<{ width: number; height: number }>, default: () => ({ width: 1, height: 1 }) },
    disabled: Boolean,
    onChange: { type: Function as PropType<(paint: Fill) => void>, required: true },
    onClose: { type: Function as PropType<() => void>, required: true },
    onEditCanvas: Function as PropType<(() => void) | undefined>
  },
  setup(props) {
    const stop = ref(0)
    const hex = ref(gradientHex(props.paint.color))
    const opacity = ref(formatOpacity(props.paint.opacity))
    const position = ref<Record<string, string>>({})
    watch(() => [props.paint, props.paint.color, props.paint.opacity], () => { hex.value = gradientHex(props.paint.color); opacity.value = formatOpacity(props.paint.opacity) }, { deep: true })
    const update = (patch: Partial<Fill>) => props.onChange({ ...props.paint, ...patch } as Fill)
    const close = () => props.onClose()
    const outside = (event: PointerEvent) => {
      const element = document.querySelector(".paint-color-popover")
      if (props.anchor?.contains(event.target as Node)) return
      if (element && !element.contains(event.target as Node)) close()
    }
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close() }
    onMounted(() => {
      if (props.anchor) {
        const rect = props.anchor.getBoundingClientRect()
        const width = 254
        position.value = {
          left: `${Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))}px`,
          top: `${Math.max(8, Math.min(window.innerHeight - 360, rect.bottom + 6))}px`
        }
      }
      window.addEventListener("keydown", onKey)
      window.addEventListener("blur", close)
      window.addEventListener("pointerdown", outside)
      window.addEventListener("scroll", close, true)
    })
    onScopeDispose(() => {
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("blur", close)
      window.removeEventListener("pointerdown", outside)
      window.removeEventListener("scroll", close, true)
    })
    return () => {
      const paint = props.paint
      const isGradient = paint.type.startsWith("GRADIENT_")
      const transform = paint.gradientTransform ?? identity
      const typeButtons = [
        h("button", { type: "button", class: !isGradient ? "active" : "", onClick: () => update({ type: "SOLID", color: paint.color }) }, "纯色"),
        ...Object.entries(gradientLabels).map(([type, label]) => h("button", {
          type: "button", class: paint.type === type ? "active" : "",
          onClick: () => update({ type: type as Fill["type"], gradientStops: paint.gradientStops ?? defaultGradientStops(paint.color), gradientTransform: transform } as Partial<Fill>)
        }, label))
      ]
      const solidEditor = h("div", { class: "paint-color-solid" }, [
        h("input", { type: "color", value: gradientHex(paint.color), onInput: (event: Event) => { const color = cssColor((event.target as HTMLInputElement).value); if (color) update({ color: { ...color, a: paint.color.a } }) } }),
        h("input", { type: "text", value: hex.value, onChange: (event: Event) => { const color = hexToColor((event.target as HTMLInputElement).value, paint.color.a); if (color) { hex.value = colorToHex(color); update({ color }) } } }),
        h("input", { type: "text", inputmode: "decimal", value: opacity.value, "aria-label": "透明度", onChange: (event: Event) => { const value = parseOpacity((event.target as HTMLInputElement).value); if (value !== undefined) { opacity.value = formatOpacity(value); update({ opacity: value }) } } })
      ])
      const gradientEditor = h(GradientEditorRoot, {
        fill: paint,
        activeStopIndex: stop.value,
        onUpdate: (next: Fill) => update(next),
        "onUpdate:activeStopIndex": (next: number | undefined) => { stop.value = next ?? 0 }
      }, {
        default: (slot: any) => {
          const values = slot.stops as Array<{ color: Fill["color"]; position: number }>
          const activeColor = slot.activeColor as Fill["color"]
          const index = slot.activeStopIndex as number
          const actions = slot.actions
          return [
            h("div", { class: "paint-gradient-stop-bar", style: { background: slot.barBackground } }, values.map((item, valueIndex) => h("button", {
              type: "button", class: "paint-gradient-stop", style: { left: `${item.position * 100}%`, backgroundColor: gradientHex(item.color) }, title: `色标 ${valueIndex + 1}`, onClick: () => actions.selectStop(valueIndex)
            }, " "))),
            h("div", { class: "paint-gradient-stop-controls" }, [
              h("input", { type: "color", value: gradientHex(activeColor), onChange: (event: Event) => actions.updateStopColor(index, (event.target as HTMLInputElement).value) }),
              h("input", { type: "text", value: formatOpacity(activeColor.a), onChange: (event: Event) => { const value = parseOpacity((event.target as HTMLInputElement).value); if (value !== undefined) actions.updateStopOpacity(index, value) } }),
              h("button", { type: "button", onClick: actions.addStop }, "添加色标"),
              h("button", { type: "button", onClick: () => actions.removeStop(index), disabled: values.length <= 2 }, "删除色标")
            ])
          ]
        }
      })
      const inverse = invertGradientTransform(transform)
      const center = gradientPoint(transform, { x: .5, y: .5 })
      const width = props.node.width || 1
      const height = props.node.height || 1
      const changeAxes = (matrix: typeof inverse) => {
        const midX = (matrix.m00 + matrix.m01) / 2
        const midY = (matrix.m10 + matrix.m11) / 2
        update({ gradientTransform: invertGradientTransform({ ...matrix, m02: center.x - midX, m12: center.y - midY }) })
      }
      const setCenter = (axis: "x" | "y", raw: string) => {
        const value = Number(raw) / 100
        if (!Number.isFinite(value)) return
        const x = axis === "x" ? value : center.x
        const y = axis === "y" ? value : center.y
        update({ gradientTransform: { ...transform, m02: .5 - transform.m00 * x - transform.m01 * y, m12: .5 - transform.m10 * x - transform.m11 * y } })
      }
      const setAngle = (raw: string) => {
        const degrees = Number(raw)
        if (!Number.isFinite(degrees)) return
        const currentAngle = Math.atan2(inverse.m10 * height, inverse.m00 * width) * 180 / Math.PI
        const radians = (degrees - currentAngle) * Math.PI / 180
        const c = Math.cos(radians), s = Math.sin(radians)
        changeAxes({
          ...inverse,
          m00: c * inverse.m00 - (s * inverse.m10 * height) / width,
          m01: c * inverse.m01 - (s * inverse.m11 * height) / width,
          m10: (s * inverse.m00 * width) / height + c * inverse.m10,
          m11: (s * inverse.m01 * width) / height + c * inverse.m11
        })
      }
      const radius = Math.hypot(inverse.m00, inverse.m10) / 2
      const setRadius = (raw: string) => { const value = Number(raw) / 100; if (!Number.isFinite(value) || radius <= 0) return; const scale = value / radius; changeAxes({ ...inverse, m00: inverse.m00 * scale, m01: inverse.m01 * scale, m10: inverse.m10 * scale, m11: inverse.m11 * scale }) }
      return h("div", { class: "paint-color-popover", style: position.value, role: "dialog", "aria-label": "颜色与渐变" }, [
        h("div", { class: "paint-color-popover-header" }, [h("strong", "颜色"), h("button", { type: "button", title: "关闭", "aria-label": "关闭", onClick: close }, h(CanvasIcon, { name: "close", size: 13 }))]),
        h("div", { class: "paint-color-types" }, typeButtons),
        isGradient ? gradientEditor : solidEditor,
        isGradient ? h("div", { class: "paint-gradient-metrics" }, [
          h("label", ["角度", h("input", { type: "text", value: Math.round(Math.atan2(inverse.m10, inverse.m00) * 180 / Math.PI), onChange: (event: Event) => setAngle((event.target as HTMLInputElement).value) })]),
          h("label", ["中心 X", h("input", { type: "text", value: Math.round(center.x * 100), onChange: (event: Event) => setCenter("x", (event.target as HTMLInputElement).value) })]),
          h("label", ["中心 Y", h("input", { type: "text", value: Math.round(center.y * 100), onChange: (event: Event) => setCenter("y", (event.target as HTMLInputElement).value) })]),
          h("label", ["半径", h("input", { type: "text", value: Math.round(radius * 100), onChange: (event: Event) => setRadius((event.target as HTMLInputElement).value) })])
        ]) : null,
        h("button", { type: "button", class: "paint-edit-on-canvas", onClick: () => { props.onEditCanvas?.(); close() } }, "在画布上编辑")
      ])
    }
  }
})
