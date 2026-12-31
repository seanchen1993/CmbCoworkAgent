import type { DesignImagePlacement } from "../../../../shared/design-edit"
import React, { useState } from "react"
import { ChevronDown, Image as ImageIcon, ImagePlus, Pencil, Trash2 } from "lucide-react"
import type { ElementStyles } from "./types"
import { HtmlGradientEditor } from "./HtmlGradientEditor"

const actionButtonStyle: React.CSSProperties = {
  flex: 1,
  height: 28,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 5,
  padding: "0 10px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--background-secondary)",
  color: "var(--foreground)",
  fontFamily: "inherit",
  fontSize: 12,
  fontWeight: 500,
  cursor: "pointer",
  whiteSpace: "nowrap"
}

const rowControlButtonStyle: React.CSSProperties = {
  height: 24,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 4,
  padding: "0 8px",
  borderRadius: 5,
  border: "1px solid var(--border)",
  background: "var(--background-secondary)",
  color: "var(--foreground)",
  fontFamily: "inherit",
  fontSize: 11,
  fontWeight: 500,
  cursor: "pointer",
  whiteSpace: "nowrap",
  flexShrink: 0
}

const rowSelectStyle: React.CSSProperties = {
  appearance: "none",
  WebkitAppearance: "none",
  height: 24,
  padding: "0 20px 0 8px",
  borderRadius: 5,
  border: "1px solid var(--border)",
  background: "var(--background-secondary)",
  color: "var(--foreground)",
  fontFamily: "inherit",
  fontSize: 11,
  fontWeight: 500,
  outline: "none",
  cursor: "pointer"
}

function PNumInput({
  value,
  onChange,
  suffix,
  step = 1,
  min,
  max,
  readOnly,
}: {
  value: number
  onChange?: (v: number) => void
  suffix?: string
  step?: number
  min?: number
  max?: number
  readOnly?: boolean
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const displayValue = draft ?? String(value)

  return (
    <div style={{ display: "flex", alignItems: "baseline", gap: 1 }}>
      <input
        type="number"
        value={displayValue}
        readOnly={readOnly}
        step={step}
        min={min}
        max={max}
        onChange={(e) => {
          if (readOnly) return
          setDraft(e.target.value)
          const n = parseFloat(e.target.value)
          if (!isNaN(n)) onChange?.(n)
        }}
        onBlur={(e) => {
          if (readOnly) return
          const n = parseFloat(e.target.value)
          if (!isNaN(n)) onChange?.(n)
          setDraft(null)
        }}
        style={{
          background: "transparent",
          border: "none",
          outline: "none",
          fontSize: 12,
          fontWeight: 500,
          color: readOnly ? "var(--muted-foreground)" : "var(--foreground)",
          textAlign: "right",
          width: "60px",
          padding: 0,
          fontFamily: "inherit",
          cursor: readOnly ? "default" : "text",
        }}
      />
      {suffix && <span style={{ fontSize: 11, color: "var(--muted-foreground)", flexShrink: 0 }}>{suffix}</span>}
    </div>
  )
}

function PropLineRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        borderBottom: "1px solid var(--background-secondary)",
        padding: "0 16px",
        height: 36,
        gap: 8,
      }}
    >
      <span style={{ fontSize: 12, color: "var(--muted-foreground)", flexShrink: 0, minWidth: 48 }}>{label}</span>
      <div style={{ flex: 1, display: "flex", justifyContent: "flex-end", alignItems: "center" }}>
        {children}
      </div>
    </div>
  )
}

function PropPairRow({
  left,
  right,
}: {
  left: { label: string; children: React.ReactNode }
  right: { label: string; children: React.ReactNode }
}) {
  const half: React.CSSProperties = {
    flex: 1,
    display: "flex",
    alignItems: "center",
    padding: "0 12px",
    height: 36,
    gap: 6,
  }
  return (
    <div style={{ display: "flex", borderBottom: "1px solid var(--background-secondary)" }}>
      <div style={{ ...half, borderRight: "1px solid var(--background-secondary)" }}>
        <span style={{ fontSize: 12, color: "var(--muted-foreground)", flexShrink: 0, minWidth: 40 }}>{left.label}</span>
        <div style={{ flex: 1, display: "flex", justifyContent: "flex-end" }}>{left.children}</div>
      </div>
      <div style={half}>
        <span style={{ fontSize: 12, color: "var(--muted-foreground)", flexShrink: 0, minWidth: 40 }}>{right.label}</span>
        <div style={{ flex: 1, display: "flex", justifyContent: "flex-end" }}>{right.children}</div>
      </div>
    </div>
  )
}

function PropSectionHeader({ label }: { label: string }) {
  return (
    <div
      style={{
        padding: "10px 16px 6px",
        fontSize: 10,
        fontWeight: 700,
        letterSpacing: "0.1em",
        color: "var(--muted-foreground)",
        textTransform: "uppercase",
        background: "var(--background-secondary)",
        borderBottom: "1px solid var(--background-secondary)",
      }}
    >
      {label}
    </div>
  )
}

function CompoundRow({
  label,
  summary,
  expanded,
  onToggle,
  children,
}: {
  label: string
  summary: string
  expanded: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <>
      <div
        onClick={onToggle}
        style={{
          display: "flex",
          alignItems: "center",
          borderBottom: "1px solid var(--background-secondary)",
          padding: "0 16px",
          height: 36,
          gap: 8,
          cursor: "pointer",
          userSelect: "none",
        }}
      >
        <span style={{ fontSize: 12, color: "var(--muted-foreground)", flex: 1 }}>{label}</span>
        <span style={{ fontSize: 12, color: "var(--foreground)", fontWeight: 500 }}>{summary}</span>
        <span style={{ fontSize: 10, color: "var(--muted-foreground)", marginLeft: 4 }}>{expanded ? "^" : "v"}</span>
      </div>
      {expanded && <div style={{ background: "var(--background-secondary)" }}>{children}</div>}
    </>
  )
}

function TRBLRows({
  values,
  onChange,
}: {
  values: { t: number; r: number; b: number; l: number }
  onChange: (side: "t" | "r" | "b" | "l", v: number) => void
}) {
  return (
    <>
      <div style={{ display: "flex", borderBottom: "1px solid var(--background-secondary)" }}>
        {(["t", "r"] as const).map((side) => (
          <div
            key={side}
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              padding: "0 12px",
              height: 32,
              borderRight: side === "t" ? "1px solid var(--background-secondary)" : "none",
            }}
          >
            <span style={{ fontSize: 11, color: "var(--muted-foreground)", minWidth: 10 }}>{side.toUpperCase()}</span>
            <div style={{ flex: 1, display: "flex", justifyContent: "flex-end" }}>
              <PNumInput value={values[side]} suffix="px" onChange={(v) => onChange(side, v)} />
            </div>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", borderBottom: "1px solid var(--background-secondary)" }}>
        {(["b", "l"] as const).map((side) => (
          <div
            key={side}
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              padding: "0 12px",
              height: 32,
              borderRight: side === "b" ? "1px solid var(--background-secondary)" : "none",
            }}
          >
            <span style={{ fontSize: 11, color: "var(--muted-foreground)", minWidth: 10 }}>{side.toUpperCase()}</span>
            <div style={{ flex: 1, display: "flex", justifyContent: "flex-end" }}>
              <PNumInput value={values[side]} suffix="px" onChange={(v) => onChange(side, v)} />
            </div>
          </div>
        ))}
      </div>
    </>
  )
}

export function ElementPropsPanel({
  selectedElement,
  onStyleChange,
  onTextEdit,
  onDelete,
  onInsertImage,
  onReplaceImage,
}: {
  selectedElement: { edId: string; tagName: string; styles: ElementStyles } | null
  onStyleChange: (property: string | Record<string, string>, value?: unknown) => void
  onTextEdit?: () => void
  onDelete?: () => void
  onInsertImage?: (placement: DesignImagePlacement) => void
  onReplaceImage?: () => void
}) {
  const s = selectedElement?.styles
  const [imagePlacement, setImagePlacement] = useState<DesignImagePlacement>("inside-end")
  const [paddingOpen, setPaddingOpen] = useState(false)
  const [marginOpen, setMarginOpen] = useState(true)
  const [borderOpen, setBorderOpen] = useState(false)
  const ch = (prop: string) => (v: unknown) => onStyleChange(prop, v)

  const paddingSummary = s
    ? [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].every((v) => v === s.paddingTop)
      ? `${s.paddingTop} px`
      : `${s.paddingTop} ${s.paddingRight} ${s.paddingBottom} ${s.paddingLeft} px`
    : "0 px"

  const marginSummary = s
    ? [s.marginTop, s.marginRight, s.marginBottom, s.marginLeft].every((v) => v === s.marginTop)
      ? `${s.marginTop} px`
      : `${s.marginTop} ${s.marginRight} ${s.marginBottom} ${s.marginLeft} px`
    : "0 px"

  return (
    <div
      style={{
        width: 260,
        flexShrink: 0,
        background: "var(--background-elevated)",
        borderLeft: "1px solid var(--border)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        fontFamily: "'Inter', -apple-system, sans-serif",
      }}
    >
      <div
        style={{
          padding: "0 16px",
          height: 44,
          borderBottom: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          flexShrink: 0,
          background: "var(--background-elevated)",
        }}
      >
        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--foreground)" }}>
          {selectedElement ? `<${selectedElement.tagName}>` : "Properties"}
        </span>
      </div>

      {!s ? (
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: 24, background: "var(--background-secondary)" }}>
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" opacity={0.3}>
            <rect x="3" y="3" width="18" height="18" rx="2" stroke="var(--foreground)" strokeWidth="1.5" />
            <path d="M9 9l6 6M15 9l-6 6" stroke="var(--foreground)" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <p style={{ color: "var(--muted-foreground)", fontSize: 12, textAlign: "center", lineHeight: 1.7, margin: 0 }}>
            点击设计中的任意元素<br />即可查看并编辑属性
          </p>
        </div>
      ) : (
        <div style={{ flex: 1, overflowY: "auto", background: "var(--background-elevated)" }}>
          <div style={{ display: "flex", gap: 8, padding: "10px 16px", borderBottom: "1px solid var(--background-secondary)" }}>
            <button
              type="button"
              onClick={onTextEdit}
              style={actionButtonStyle}
              className="transition-colors hover:bg-[var(--background-interactive)]"
            >
              <Pencil size={12} />
              修改文字
            </button>
            <button
              type="button"
              onClick={onDelete}
              style={actionButtonStyle}
              className="transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-foreground"
            >
              <Trash2 size={12} />
              删除元素
            </button>
          </div>
          {(onReplaceImage || onInsertImage) && (() => {
            const isImg = selectedElement.tagName.toLowerCase() === "img"
            return (
              <>
                <PropSectionHeader label="Image" />
                {onReplaceImage && (
                  <PropLineRow label={isImg ? "当前" : "替换"}>
                    <button
                      type="button"
                      title={isImg ? undefined : "清空当前元素内的文字或占位内容，并用图片填满容器"}
                      onClick={onReplaceImage}
                      style={rowControlButtonStyle}
                      className="transition-colors hover:bg-[var(--background-interactive)]"
                    >
                      <ImageIcon size={12} />
                      {isImg ? "替换图片" : "替换为图片"}
                    </button>
                  </PropLineRow>
                )}
                {onInsertImage && (
                  <PropLineRow label="插入">
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
                        <select
                          aria-label="图片插入位置"
                          value={imagePlacement}
                          onChange={(event) => setImagePlacement(event.target.value as DesignImagePlacement)}
                          style={rowSelectStyle}
                        >
                          <option value="inside-end">元素内侧</option>
                          <option value="before">元素之前</option>
                          <option value="after">元素之后</option>
                        </select>
                        <ChevronDown
                          size={11}
                          style={{
                            position: "absolute",
                            right: 6,
                            pointerEvents: "none",
                            color: "var(--muted-foreground)"
                          }}
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => onInsertImage(imagePlacement)}
                        style={rowControlButtonStyle}
                        className="transition-colors hover:bg-[var(--background-interactive)]"
                      >
                        <ImagePlus size={12} />
                        插入图片
                      </button>
                    </div>
                  </PropLineRow>
                )}
              </>
            )
          })()}
          <PropSectionHeader label="颜色与渐变" />
          <HtmlGradientEditor key={selectedElement.edId} styles={s} onChange={onStyleChange} />
          <PropSectionHeader label="Typography" />

          <PropLineRow label="Font">
            <input
              type="text"
              value={s.fontFamily}
              onChange={(e) => onStyleChange("fontFamily", e.target.value)}
              onBlur={(e) => onStyleChange("fontFamily", e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  onStyleChange("fontFamily", (e.target as HTMLInputElement).value)
                  ;(e.target as HTMLInputElement).blur()
                }
              }}
              style={{ background: "transparent", border: "none", outline: "none", fontSize: 12, fontWeight: 500, color: "var(--foreground)", textAlign: "right", fontFamily: "inherit", width: "140px" }}
            />
          </PropLineRow>

          <PropPairRow
            left={{ label: "Size", children: <PNumInput value={s.fontSize} suffix="px" step={0.5} onChange={ch("fontSize")} /> }}
            right={{ label: "Weight", children: <PNumInput value={parseInt(s.fontWeight) || 400} step={100} min={100} max={900} onChange={(v) => onStyleChange("fontWeight", String(v))} /> }}
          />

          <PropLineRow label="Color">
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="color"
                value={/^#[0-9a-fA-F]{6}$/.test(s.color) ? s.color : "#000000"}
                onChange={(e) => onStyleChange("color", e.target.value)}
                style={{ width: 20, height: 20, border: "1px solid var(--border)", padding: 1, borderRadius: 4, cursor: "pointer", background: "none", flexShrink: 0 }}
              />
              <input
                type="text"
                value={s.color}
                onChange={(e) => onStyleChange("color", e.target.value)}
                style={{ background: "transparent", border: "none", outline: "none", fontSize: 12, fontWeight: 500, color: "var(--foreground)", textAlign: "right", fontFamily: "monospace", width: "72px" }}
              />
            </div>
          </PropLineRow>

          <PropLineRow label="Align">
            <div style={{ display: "flex", gap: 2 }}>
              {(["left", "center", "right", "justify"] as const).map((v) => (
                <button
                  key={v}
                  onClick={() => onStyleChange("textAlign", v)}
                  style={{
                    width: 26,
                    height: 22,
                    fontSize: 10,
                    fontWeight: 600,
                    background: s.textAlign === v ? "var(--foreground)" : "var(--background-secondary)",
                    border: "none",
                    borderRadius: 4,
                    cursor: "pointer",
                    color: s.textAlign === v ? "var(--background)" : "var(--muted-foreground)",
                    fontFamily: "inherit",
                  }}
                >
                  {v.charAt(0).toUpperCase()}
                </button>
              ))}
            </div>
          </PropLineRow>

          <PropPairRow
            left={{ label: "Line", children: <PNumInput value={s.lineHeight} step={0.05} onChange={ch("lineHeight")} /> }}
            right={{ label: "Tracking", children: <PNumInput value={s.letterSpacing} suffix="px" step={0.5} onChange={ch("letterSpacing")} /> }}
          />

          <PropSectionHeader label="Size" />
          <PropPairRow
            left={{ label: "Width", children: <PNumInput value={s.width} suffix="px" readOnly /> }}
            right={{ label: "Height", children: <PNumInput value={s.height} suffix="px" readOnly /> }}
          />

          <PropSectionHeader label="Box" />
          <PropLineRow label="Opacity">
            <PNumInput value={s.opacity} step={0.05} min={0} max={1} onChange={ch("opacity")} />
          </PropLineRow>

          <CompoundRow label="Padding" summary={paddingSummary} expanded={paddingOpen} onToggle={() => setPaddingOpen((v) => !v)}>
            <TRBLRows
              values={{ t: s.paddingTop, r: s.paddingRight, b: s.paddingBottom, l: s.paddingLeft }}
              onChange={(side, v) => onStyleChange({ t: "paddingTop", r: "paddingRight", b: "paddingBottom", l: "paddingLeft" }[side], v)}
            />
          </CompoundRow>

          <CompoundRow label="Margin" summary={marginSummary} expanded={marginOpen} onToggle={() => setMarginOpen((v) => !v)}>
            <TRBLRows
              values={{ t: s.marginTop, r: s.marginRight, b: s.marginBottom, l: s.marginLeft }}
              onChange={(side, v) => onStyleChange({ t: "marginTop", r: "marginRight", b: "marginBottom", l: "marginLeft" }[side], v)}
            />
          </CompoundRow>

          <CompoundRow label="Border" summary={`${s.borderWidth} px`} expanded={borderOpen} onToggle={() => setBorderOpen((v) => !v)}>
            <PropLineRow label="Width">
              <PNumInput value={s.borderWidth} suffix="px" onChange={ch("borderWidth")} />
            </PropLineRow>
          </CompoundRow>

          <PropLineRow label="Radius">
            <PNumInput value={s.borderRadius} suffix="px" onChange={ch("borderRadius")} />
          </PropLineRow>
        </div>
      )}
    </div>
  )
}
