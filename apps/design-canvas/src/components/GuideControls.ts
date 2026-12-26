import { defineComponent, h, type PropType } from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export function formatGuide(axis: "x" | "y", position: number): string {
  return `${axis.toUpperCase()} ${Number.isFinite(position) ? Math.round(position * 100) / 100 : 0}`
}

export const GuideControls = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const add = (axis: "x" | "y") => {
      const raw = window.prompt(axis === "x" ? "水平指南位置" : "垂直指南位置", "0")
      if (raw === null) return
      const position = Number(raw)
      if (Number.isFinite(position)) props.adapter.addGuide(axis, position)
    }
    return () => {
      void props.adapter.ui.version
      const owners = props.adapter.getGuideOwners()
      const locked = props.adapter.view.guidesLocked
      return h("section", { class: "guide-controls", "aria-label": "指南控制" }, [
        h("div", { class: "guide-controls-heading" }, [h("strong", "指南"), h("button", { type: "button", disabled: locked, onClick: () => add("x") }, "+ 水平"), h("button", { type: "button", disabled: locked, onClick: () => add("y") }, "+ 垂直")]),
        owners.length ? h("ul", { class: "guide-list" }, owners.flatMap((owner) => owner.guides.map((guide) => h("li", { key: `${owner.id}:${guide.id}` }, [
          h("span", `${owner.name} · ${formatGuide(guide.axis, guide.position)}`),
          h("button", { type: "button", disabled: locked, title: "删除指南", onClick: () => props.adapter.removeGuide(guide.id, owner.id) }, "×")
        ])))) : h("p", { class: "editor-empty" }, "当前页面没有指南"),
        h("div", { class: "guide-controls-footer" }, [
          h("button", { type: "button", class: locked ? "active" : "", onClick: () => props.adapter.toggleGuidesLocked() }, locked ? "解锁指南" : "锁定指南"),
          h("button", { type: "button", disabled: locked || owners.length === 0, onClick: () => props.adapter.clearGuides() }, "清除全部")
        ])
      ])
    }
  }
})
