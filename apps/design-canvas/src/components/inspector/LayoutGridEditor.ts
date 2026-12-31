import { defineComponent, h, type PropType } from "vue"
import type { LayoutGrid, SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"

export type LayoutGridPattern = "COLUMNS" | "ROWS" | "GRID"

export function createDefaultLayoutGrid(pattern: LayoutGridPattern = "GRID"): LayoutGrid {
  return {
    visible: true,
    pattern,
    count: pattern === "GRID" ? null : 4,
    sectionSize: pattern === "GRID" ? undefined : 80,
    gutterSize: 20,
    offset: 0,
    alignment: "MIN",
    color: { r: 0.2, g: 0.45, b: 1, a: 0.2 }
  }
}

export function updateLayoutGridAt(grids: readonly LayoutGrid[], index: number, patch: Partial<LayoutGrid>): LayoutGrid[] {
  if (index < 0 || index >= grids.length) return [...grids]
  return grids.map((grid, current) => current === index ? { ...structuredClone(grid), ...patch } : structuredClone(grid))
}

export function moveLayoutGrid(grids: readonly LayoutGrid[], from: number, to: number): LayoutGrid[] {
  if (from < 0 || from >= grids.length || to < 0 || to >= grids.length || from === to) return [...grids]
  const next = [...grids].map((grid) => structuredClone(grid))
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  return next
}

export function removeLayoutGridAt(grids: readonly LayoutGrid[], index: number): LayoutGrid[] {
  return grids.filter((_, current) => current !== index).map((grid) => structuredClone(grid))
}

export const LayoutGridEditor = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true }, node: { type: Object as PropType<SceneNode>, required: true }, disabled: Boolean },
  setup(props) {
    const commit = (grids: LayoutGrid[]) => props.adapter.updateLayoutGrids(props.node.id, grids)
    return () => {
      void props.adapter.ui.version
      const blocked = props.disabled || props.adapter.ui.readOnly || props.adapter.ui.saving || props.adapter.ui.replacing
      const grids = props.node.layoutGrids ?? []
      return h("section", { class: "inspector-section layout-grid-editor", "aria-label": "布局网格" }, [
        h("div", { class: "inspector-section-header" }, [h("h3", "布局网格"), h("button", { type: "button", disabled: blocked, onClick: () => commit([...grids, createDefaultLayoutGrid("GRID")]) }, "+")]),
        ...grids.map((grid, index) => h("div", { class: "layout-grid-row", key: index }, [
          h("select", { value: grid.pattern === "STRIPES" ? (grid.axis === "Y" ? "ROWS" : "COLUMNS") : grid.pattern ?? "GRID", disabled: blocked, onChange: (event: Event) => commit(updateLayoutGridAt(grids, index, { pattern: (event.target as HTMLSelectElement).value as LayoutGridPattern })) }, [["COLUMNS", "列"], ["ROWS", "行"], ["GRID", "网格"]].map(([value, text]) => h("option", { value }, text))),
          h("input", { type: "number", min: 0, value: grid.count ?? "", placeholder: "自动", disabled: blocked, title: "数量", onChange: (event: Event) => { const raw = (event.target as HTMLInputElement).value; commit(updateLayoutGridAt(grids, index, { count: raw ? Math.max(0, Number(raw)) : null })) } }),
          h("input", { type: "number", min: 0, value: grid.sectionSize ?? "", placeholder: "尺寸", disabled: blocked, title: "区段尺寸", onChange: (event: Event) => commit(updateLayoutGridAt(grids, index, { sectionSize: Number((event.target as HTMLInputElement).value) || 0 })) }),
          h("input", { type: "number", min: 0, value: grid.gutterSize ?? 0, disabled: blocked, title: "间距", onChange: (event: Event) => commit(updateLayoutGridAt(grids, index, { gutterSize: Number((event.target as HTMLInputElement).value) || 0 })) }),
          h("input", { type: "number", value: grid.offset ?? 0, disabled: blocked, title: "偏移", onChange: (event: Event) => commit(updateLayoutGridAt(grids, index, { offset: Number((event.target as HTMLInputElement).value) || 0 })) }),
          h("select", { value: grid.alignment ?? "MIN", disabled: blocked, title: "对齐", onChange: (event: Event) => commit(updateLayoutGridAt(grids, index, { alignment: (event.target as HTMLSelectElement).value as LayoutGrid["alignment"] })) }, ["MIN", "CENTER", "MAX", "STRETCH"].map((value) => h("option", { value }, value))),
          h("input", { type: "color", value: grid.color ? `#${[grid.color.r, grid.color.g, grid.color.b].map((value) => Math.round(value * 255).toString(16).padStart(2, "0")).join("")}` : "#3366ff", disabled: blocked, title: "颜色", onChange: (event: Event) => { const raw = (event.target as HTMLInputElement).value; commit(updateLayoutGridAt(grids, index, { color: { r: parseInt(raw.slice(1, 3), 16) / 255, g: parseInt(raw.slice(3, 5), 16) / 255, b: parseInt(raw.slice(5, 7), 16) / 255, a: grid.color?.a ?? 0.2 } })) } }),
          h("input", { type: "range", min: 0, max: 1, step: 0.05, value: grid.color?.a ?? 0.2, disabled: blocked, title: "透明度", onChange: (event: Event) => commit(updateLayoutGridAt(grids, index, { color: { ...(grid.color ?? { r: 0.2, g: 0.45, b: 1 }), a: Number((event.target as HTMLInputElement).value) } })) }),
          h("button", { type: "button", disabled: blocked || index === 0, title: "上移", onClick: () => commit(moveLayoutGrid(grids, index, index - 1)) }, "↑"),
          h("button", { type: "button", disabled: blocked || index === grids.length - 1, title: "下移", onClick: () => commit(moveLayoutGrid(grids, index, index + 1)) }, "↓"),
          h("button", { type: "button", disabled: blocked, title: grid.visible === false ? "显示" : "隐藏", onClick: () => commit(updateLayoutGridAt(grids, index, { visible: grid.visible === false })) }, grid.visible === false ? "○" : "●"),
          h("button", { type: "button", disabled: blocked, title: "删除", onClick: () => commit(removeLayoutGridAt(grids, index)) }, "×")
        ]))
      ])
    }
  }
})
