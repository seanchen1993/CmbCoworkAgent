import { defineComponent, h, ref, watch, type PropType } from "vue"
import { GradientEditorRoot } from "@open-pencil/vue/primitives/GradientEditor"
import { getPageBackgrounds } from "@open-pencil/core/figma-api"
import type { Fill, SceneNode, Stroke } from "@open-pencil/scene-graph"
import {
  defaultGradientStops,
  gradientPoint,
  invertGradientTransform
} from "@open-pencil/scene-graph/gradient"
import {
  CANVAS_MAX_GRADIENT_STOPS,
  isCanvasGradientType,
  type CanvasPaintInput,
  type CanvasPaintUpdate,
  type CanvasGradientTransform,
  type CanvasStrokeInput
} from "../../../../src/shared/design-canvas-paint"
import { cssColor, gradientHex } from "../../../../src/shared/design-css-gradient"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

const types = [
  ["SOLID", "纯色"],
  ["GRADIENT_LINEAR", "线性"],
  ["GRADIENT_RADIAL", "径向"],
  ["GRADIENT_ANGULAR", "角度"],
  ["GRADIENT_DIAMOND", "菱形"]
] as const
const identity = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 }
const defaultColor = { r: 0.13, g: 0.31, b: 0.86, a: 1 }
const title = {
  fills: "填充",
  strokes: "描边",
  page_background: "页面背景",
  style_run_fills: "样式段填充"
}

function describeFill(paint: Fill): CanvasPaintInput {
  const common = { opacity: paint.opacity, visible: paint.visible, blendMode: paint.blendMode }
  return isCanvasGradientType(paint.type) && paint.gradientStops && paint.gradientTransform
    ? {
        ...common,
        type: paint.type,
        gradientStops: paint.gradientStops,
        gradientTransform: paint.gradientTransform
      }
    : { ...common, type: "SOLID", color: paint.color }
}

export const PaintEditor = defineComponent({
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    },
    node: { type: Object as PropType<SceneNode>, required: true },
    target: { type: String as PropType<CanvasPaintUpdate["target"]>, required: true },
    runIndex: Number,
    disabled: Boolean
  },
  setup(props) {
    const active = ref(0)
    const stop = ref(0)
    watch(
      () => [props.node.id, props.runIndex],
      () => {
        active.value = 0
        stop.value = 0
      }
    )
    const { editor } = props.adapter
    const booleanControl = (label: string, checked: boolean, change: (value: boolean) => void) =>
      h("label", [
        h("input", {
          type: "checkbox",
          checked,
          onChange: (event: Event) => change((event.target as HTMLInputElement).checked)
        }),
        " ",
        label
      ])
    const number = (
      label: string,
      value: number,
      change: (value: number) => void,
      min?: number,
      max?: number,
      step = 1
    ) =>
      h("label", [
        label,
        h("input", {
          type: "number",
          value: +value.toFixed(4),
          min,
          max,
          step,
          onChange(event: Event) {
            const next = (event.target as HTMLInputElement).valueAsNumber
            if (
              Number.isFinite(next) &&
              (min === undefined || next >= min) &&
              (max === undefined || next <= max)
            )
              change(next)
          }
        })
      ])
    return () => {
      void props.adapter.ui.version
      const node = editor.graph.getNode(props.node.id) ?? props.node
      const paints =
        props.target === "page_background"
          ? getPageBackgrounds(node)
          : props.target === "style_run_fills"
            ? (node.styleRuns[props.runIndex ?? 0]?.style.fills ?? [])
            : node[props.target]
      const index = Math.max(0, Math.min(active.value, paints.length - 1))
      const paint = paints[index]
      const handles = props.target === "fills" || props.target === "strokes" ? props.target : null
      const edit = editor.state.gradientEdit
      const onCanvas = edit?.nodeId === node.id && edit.paint === handles && edit.index === index
      const disabled = props.disabled || props.adapter.ui.saving || props.adapter.ui.readOnly
      const apply = (paint: CanvasPaintInput | CanvasStrokeInput | null, paintIndex = index) =>
        props.adapter.mutate([
          {
            type: "update_paint",
            nodeId: node.id,
            target: props.target,
            index: paintIndex,
            runIndex: props.runIndex,
            paint
          }
        ])
      const save = (next: Fill) => {
        const value = describeFill(next)
        if (props.target !== "strokes") {
          apply(value)
          return
        }
        const existing = paint as Stroke
        apply({
          ...value,
          weight: existing.weight,
          align: existing.align,
          cap: existing.cap,
          join: existing.join,
          dashPattern: existing.dashPattern
        })
      }
      const extra: ReturnType<typeof h>[] = []
      if (paint && (paint.type === "SOLID" || isCanvasGradientType(paint.type))) {
        extra.push(
          h("label", [
            "类型",
            h(
              "select",
              {
                value: paint.type,
                onChange(event: Event) {
                  const type = (event.target as HTMLSelectElement).value
                  if (type === "SOLID")
                    save({ ...paint, type, color: paint.gradientStops?.[0]?.color ?? paint.color })
                  else if (isCanvasGradientType(type))
                    save({
                      ...paint,
                      type,
                      gradientStops: paint.gradientStops ?? defaultGradientStops(paint.color),
                      gradientTransform: paint.gradientTransform ?? identity
                    })
                }
              },
              types.map(([key, text]) => h("option", { value: key }, text))
            )
          ]),
          number(
            "绘制不透明度 (%)",
            paint.opacity * 100,
            (value) => save({ ...paint, opacity: value / 100 }),
            0,
            100
          ),
          booleanControl("可见", paint.visible, (visible) => save({ ...paint, visible }))
        )
        if (paint.type === "SOLID") {
          extra.push(
            h("label", [
              "颜色",
              h("input", {
                type: "color",
                value: gradientHex(paint.color),
                onChange: (event: Event) => {
                  const color = cssColor((event.target as HTMLInputElement).value)
                  if (color) save({ ...paint, color: { ...color, a: paint.color.a } })
                }
              })
            ]),
            number(
              "颜色透明度 (%)",
              paint.color.a * 100,
              (value) => save({ ...paint, color: { ...paint.color, a: value / 100 } }),
              0,
              100
            )
          )
        } else {
          const t = paint.gradientTransform ?? identity
          const center = gradientPoint(t, { x: 0.5, y: 0.5 })
          const inverse = invertGradientTransform(t)
          const width = node.width || 1
          const height = node.height || 1
          const angle = (Math.atan2(inverse.m10 * height, inverse.m00 * width) * 180) / Math.PI
          const radius = Math.hypot(inverse.m00, inverse.m10) / 2
          const moveCenter = (x: number, y: number) =>
            save({
              ...paint,
              gradientTransform: {
                ...t,
                m02: 0.5 - t.m00 * x - t.m01 * y,
                m12: 0.5 - t.m10 * x - t.m11 * y
              }
            })
          const changeAxes = (matrix: CanvasGradientTransform) => {
            const midX = (matrix.m00 + matrix.m01) / 2
            const midY = (matrix.m10 + matrix.m11) / 2
            save({
              ...paint,
              gradientTransform: invertGradientTransform({
                ...matrix,
                m02: center.x - midX,
                m12: center.y - midY
              })
            })
          }
          extra.push(
            h(
              GradientEditorRoot,
              {
                fill: paint,
                activeStopIndex: onCanvas ? edit.stop : stop.value,
                onUpdate: (next: Fill) => {
                  if ((next.gradientStops?.length ?? 0) <= CANVAS_MAX_GRADIENT_STOPS) save(next)
                },
                "onUpdate:activeStopIndex": (next: number | undefined) => {
                  stop.value = next ?? 0
                  if (onCanvas) editor.state.gradientEdit = { ...edit, stop: stop.value }
                }
              },
              {
                default: ({
                  stops,
                  activeStopIndex,
                  activeColor,
                  barBackground,
                  actions
                }: Parameters<
                  NonNullable<InstanceType<typeof GradientEditorRoot>["$slots"]["default"]>
                >[0]) => {
                  const at = Math.min(activeStopIndex, stops.length - 1)
                  return [
                    h("div", {
                      class: "paint-editor-gradient",
                      style: { background: barBackground }
                    }),
                    h(
                      "div",
                      { class: "paint-editor-stops" },
                      stops.map(({ color, position }, i) =>
                        h(
                          "button",
                          {
                            type: "button",
                            class: "paint-editor-stop",
                            "aria-pressed": i === at,
                            title: `色标 ${i + 1}，${Math.round(position * 100)}%`,
                            style: { backgroundColor: gradientHex(color) },
                            onClick: () => actions.selectStop(i)
                          },
                          String(i + 1)
                        )
                      )
                    ),
                    h("label", [
                      "色标颜色",
                      h("input", {
                        type: "color",
                        value: gradientHex(activeColor),
                        onChange: (event: Event) =>
                          actions.updateStopColor(at, (event.target as HTMLInputElement).value)
                      })
                    ]),
                    number(
                      "色标透明度 (%)",
                      activeColor.a * 100,
                      (value) => actions.updateStopOpacity(at, value / 100),
                      0,
                      100
                    ),
                    number(
                      "色标位置 (%)",
                      stops[at]?.position * 100 || 0,
                      (value) => actions.updateStopPosition(at, value / 100),
                      0,
                      100,
                      0.1
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        disabled: stops.length >= CANVAS_MAX_GRADIENT_STOPS,
                        onClick: actions.addStop
                      },
                      "添加色标"
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        disabled: stops.length <= 2,
                        onClick: () => actions.removeStop(at)
                      },
                      "删除色标"
                    )
                  ]
                }
              }
            ),
            number(
              "角度 (°)",
              angle,
              (value) => {
                const radians = ((value - angle) * Math.PI) / 180
                const c = Math.cos(radians),
                  s = Math.sin(radians)
                changeAxes({
                  ...inverse,
                  m00: c * inverse.m00 - (s * inverse.m10 * height) / width,
                  m01: c * inverse.m01 - (s * inverse.m11 * height) / width,
                  m10: (s * inverse.m00 * width) / height + c * inverse.m10,
                  m11: (s * inverse.m01 * width) / height + c * inverse.m11
                })
              },
              -3600,
              3600
            ),
            number(
              "中心 X (%)",
              center.x * 100,
              (value) => moveCenter(value / 100, center.y),
              -1000,
              1000,
              0.1
            ),
            number(
              "中心 Y (%)",
              center.y * 100,
              (value) => moveCenter(center.x, value / 100),
              -1000,
              1000,
              0.1
            ),
            number(
              "半径 / 半长 (%)",
              radius * 100,
              (value) => {
                const scale = value / 100 / radius
                changeAxes({
                  ...inverse,
                  m00: inverse.m00 * scale,
                  m01: inverse.m01 * scale,
                  m10: inverse.m10 * scale,
                  m11: inverse.m11 * scale
                })
              },
              0.01,
              1000,
              0.1
            )
          )
          if (handles)
            extra.push(
              h(
                "button",
                {
                  type: "button",
                  "aria-pressed": onCanvas,
                  onClick: () => {
                    if (onCanvas) editor.state.gradientEdit = null
                    else {
                      editor.setTool("SELECT")
                      editor.state.gradientEdit = {
                        nodeId: node.id,
                        paint: handles,
                        index,
                        stop: stop.value
                      }
                    }
                    editor.requestRender()
                  }
                },
                "在画布上编辑"
              )
            )
        }
        if (props.target === "strokes") {
          const stroke = paint as Stroke
          extra.push(
            number(
              "描边宽度",
              stroke.weight,
              (weight) =>
                apply({
                  ...describeFill(stroke),
                  weight,
                  align: stroke.align,
                  cap: stroke.cap,
                  join: stroke.join,
                  dashPattern: stroke.dashPattern
                }),
              0,
              4096,
              0.1
            )
          )
        }
      }
      return h("fieldset", { class: "paint-editor", disabled }, [
        h("legend", title[props.target]),
        paints.length > 0 &&
          h(
            "select",
            {
              "aria-label": title[props.target],
              value: index,
              onChange(event: Event) {
                active.value = +(event.target as HTMLSelectElement).value
                stop.value = 0
              }
            },
            paints.map(({ type }, i) =>
              h(
                "option",
                { value: i },
                `${i + 1} · ${types.find(([key]) => key === type)?.[1] ?? (type === "IMAGE" ? "图片" : type)}`
              )
            )
          ),
        ...extra,
        h("div", { class: "paint-editor-actions" }, [
          h(
            "button",
            {
              type: "button",
              disabled: paints.length >= 64,
              onClick() {
                apply(
                  {
                    type: "SOLID",
                    color: defaultColor,
                    ...(props.target === "strokes" ? { weight: 1 } : {})
                  },
                  paints.length
                )
                active.value = paints.length
              }
            },
            "添加绘制"
          ),
          paint && h("button", { type: "button", onClick: () => apply(null) }, "移除绘制")
        ])
      ])
    }
  }
})
