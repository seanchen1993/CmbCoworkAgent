import { useId, useState } from "react"
import type { CanvasGradientStop } from "../../../../shared/design-canvas-paint"
import {
  cssColor,
  gradientHex,
  parseCssGradient,
  rgbaCss,
  splitCss
} from "../../../../shared/design-css-gradient"
import type { ElementStyles } from "./types"

type Target = "background" | "border" | "text"
type Kind = "SOLID" | "GRADIENT_LINEAR" | "GRADIENT_RADIAL" | "GRADIENT_ANGULAR"
const seed = cssColor("#2452c4")!
const second = cssColor("#7dc9fc")!
const fields = {
  background: "背景",
  border: "边框",
  text: "文字"
}
export function HtmlGradientEditor({
  styles,
  onChange
}: {
  styles: ElementStyles
  onChange: (declarations: Record<string, string>) => void
}) {
  const label = useId()
  const [target, chooseTarget] = useState<Target>(() =>
    styles.backgroundClip?.includes("text") ? "text" : "background"
  )
  return (
    <div className="space-y-2 px-3 pb-3 text-xs">
      <label className="flex items-center justify-between gap-2" htmlFor={label}>
        颜色目标
        <select
          id={label}
          className="rounded border bg-background"
          value={target}
          onChange={(event) => chooseTarget(event.target.value as Target)}
        >
          {Object.entries(fields).map(([value, title]) => (
            <option key={value} value={value}>
              {title}
            </option>
          ))}
        </select>
      </label>
      <HtmlGradientControls key={target} target={target} styles={styles} onChange={onChange} />
    </div>
  )
}

function HtmlGradientControls({
  target,
  styles,
  onChange
}: {
  target: Target
  styles: ElementStyles
  onChange: (declarations: Record<string, string>) => void
}) {
  const box = { width: Math.max(styles.width, 1), height: Math.max(styles.height, 1) }
  const css = target === "border" ? styles.borderImageSource : styles.backgroundImage
  const first = splitCss(css ?? "", "comma").find((value) =>
    /^(linear|radial|conic)-gradient\(/i.test(value)
  )
  const existing =
    first && (target !== "text" || styles.backgroundClip?.includes("text"))
      ? parseCssGradient(first, box)
      : undefined
  const [kind, setKind] = useState<Kind>(() =>
    existing && existing.type !== "GRADIENT_DIAMOND" ? existing.type : "SOLID"
  )
  const [stops, setStops] = useState<CanvasGradientStop[]>(
    () =>
      existing?.gradientStops ?? [
        {
          color:
            cssColor(
              (target === "border"
                ? styles.borderColor
                : target === "text"
                  ? styles.color
                  : styles.backgroundColor) ?? ""
            ) ?? seed,
          position: 0
        },
        { color: second, position: 1 }
      ]
  )
  const [angle, setAngle] = useState(() => {
    const value = first?.match(/^(?:linear-gradient\(|conic-gradient\(from )(-?[\d.]+)deg/)
    return value ? +value[1] : 90
  })
  const declarations = (next: Kind, colors: CanvasGradientStop[], direction: number) => {
    const text = [...colors]
      .sort((a, b) => a.position - b.position)
      .map((stop) => `${rgbaCss(stop.color)} ${+(stop.position * 100).toFixed(2)}%`)
      .join(", ")
    const gradient =
      next === "GRADIENT_LINEAR"
        ? `linear-gradient(${direction}deg, ${text})`
        : next === "GRADIENT_RADIAL"
          ? `radial-gradient(ellipse at center, ${text})`
          : `conic-gradient(from ${direction}deg, ${text})`
    const color = rgbaCss(colors[0].color)
    if (target === "border") {
      onChange(
        next === "SOLID"
          ? { "border-image": "none", "border-color": color }
          : {
              "border-image": `${gradient} 1`,
              ...(styles.borderWidth ? {} : { "border-width": "1px", "border-style": "solid" })
            }
      )
    } else {
      const hadTextClip = styles.backgroundClip?.includes("text")
      const existingLayers = splitCss(styles.backgroundImage ?? "", "comma").filter(
        (value) => value !== "none"
      )
      // Existing URL layers remain in the authored HTML unless this edit needs to replace their declaration.
      const retained = existingLayers.filter(
        (value, index) => !(first === value && existingLayers.indexOf(first) === index)
      )
      // Direct editing must never send URL-bearing declarations back into the document.
      const otherGradients = retained.filter((value) =>
        /^(linear|radial|conic)-gradient\(/i.test(value)
      )
      const lockedImage = retained.some((value) => /url\(/i.test(value))
      if (lockedImage && target === "background" && next === "SOLID") {
        onChange({ "background-color": color })
        return
      }
      if (lockedImage) return
      const images =
        (next === "SOLID" ? otherGradients : [gradient, ...otherGradients]).join(", ") || "none"
      const clip = target === "text" && next !== "SOLID" ? "text" : "border-box"
      onChange({
        "background-image": images,
        ...(target === "text" || hadTextClip
          ? {
              "background-clip": clip,
              "-webkit-background-clip": clip,
              "-webkit-text-fill-color": clip === "text" ? "transparent" : "currentcolor"
            }
          : {}),
        ...(next === "SOLID" ? { [target === "text" ? "color" : "background-color"]: color } : {})
      })
    }
  }
  const updateStops = (next: CanvasGradientStop[]) => {
    setStops(next)
    declarations(kind, next, angle)
  }
  const lockedImage = target !== "border" && /url\(/i.test(styles.backgroundImage ?? "")
  return (
    <div className="space-y-2">
      <label className="flex items-center justify-between gap-2">
        类型
        <select
          className="rounded border bg-background"
          value={kind}
          disabled={lockedImage && target === "text"}
          onChange={(event) => {
            const next = event.target.value as Kind
            setKind(next)
            declarations(next, stops, angle)
          }}
        >
          <option value="SOLID">纯色</option>
          <option value="GRADIENT_LINEAR" disabled={lockedImage}>
            线性渐变
          </option>
          <option value="GRADIENT_RADIAL" disabled={lockedImage}>
            径向渐变
          </option>
          <option value="GRADIENT_ANGULAR" disabled={lockedImage}>
            锥形渐变
          </option>
        </select>
      </label>
      {lockedImage && (
        <p className="text-muted-foreground">此元素的背景包含图片。可在源码中调整叠加渐变。</p>
      )}
      {kind !== "SOLID" && kind !== "GRADIENT_RADIAL" && (
        <label className="flex justify-between">
          角度
          <input
            aria-label="渐变角度"
            type="number"
            min="-3600"
            max="3600"
            className="w-16 rounded border"
            value={angle}
            onChange={(event) => {
              const value = event.target.valueAsNumber
              if (Number.isFinite(value)) {
                setAngle(value)
                declarations(kind, stops, value)
              }
            }}
          />
        </label>
      )}
      {(kind === "SOLID" ? stops.slice(0, 1) : stops).map((stop, index) => {
        const update = (next: CanvasGradientStop) =>
          updateStops(stops.map((item, i) => (i === index ? next : item)))
        return (
          <div key={index} className="flex flex-wrap items-center gap-1">
            <input
              aria-label={`颜色 ${index + 1}`}
              type="color"
              value={gradientHex(stop.color)}
              disabled={lockedImage && kind !== "SOLID"}
              onChange={(event) => {
                const color = cssColor(event.target.value)
                if (color) update({ ...stop, color: { ...color, a: stop.color.a } })
              }}
            />
            {kind !== "SOLID" && (
              <>
                <label>
                  位置{" "}
                  <input
                    type="number"
                    min="0"
                    max="100"
                    className="w-12 rounded border"
                    value={+(stop.position * 100).toFixed(2)}
                    onChange={(event) => {
                      if (
                        event.target.validity.valid &&
                        Number.isFinite(event.target.valueAsNumber)
                      )
                        update({ ...stop, position: event.target.valueAsNumber / 100 })
                    }}
                  />
                </label>
                <label>
                  透明度{" "}
                  <input
                    type="number"
                    min="0"
                    max="100"
                    className="w-12 rounded border"
                    value={+(stop.color.a * 100).toFixed(2)}
                    onChange={(event) => {
                      if (
                        event.target.validity.valid &&
                        Number.isFinite(event.target.valueAsNumber)
                      )
                        update({
                          ...stop,
                          color: { ...stop.color, a: event.target.valueAsNumber / 100 }
                        })
                    }}
                  />
                </label>
                <button
                  type="button"
                  disabled={stops.length <= 2}
                  aria-label={`删除色标 ${index + 1}`}
                  onClick={() => updateStops(stops.filter((_, i) => i !== index))}
                >
                  ×
                </button>
              </>
            )}
          </div>
        )
      })}
      {kind !== "SOLID" && (
        <button
          type="button"
          disabled={stops.length >= 64}
          onClick={() => updateStops([...stops, { color: second, position: 0.5 }])}
        >
          添加色标
        </button>
      )}
    </div>
  )
}
