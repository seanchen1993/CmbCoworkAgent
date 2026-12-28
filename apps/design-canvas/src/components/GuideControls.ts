import { defineComponent, h, ref, type PropType } from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { CanvasInputDialog, type CanvasInputDialogField } from "./CanvasInputDialog"

export function formatGuide(axis: "x" | "y", position: number): string {
  return `${axis.toUpperCase()} ${Number.isFinite(position) ? Math.round(position * 100) / 100 : 0}`
}

export const GuideControls = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true } },
  setup(props) {
    const dialog = ref<{ title: string; fields: CanvasInputDialogField[]; submit: (values: Record<string, string>) => string | boolean | void } | null>(null)
    const closeDialog = () => { dialog.value = null }
    const add = (axis: "x" | "y") => {
      dialog.value = { title: axis === "x" ? "新增水平指南" : "新增垂直指南", fields: [{ key: "position", label: "位置", value: "0", type: "number" }], submit: ({ position }) => {
        const value = Number(position)
        if (!Number.isFinite(value)) return "请输入有效位置"
        props.adapter.addGuide(axis, value)
      } }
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
        ]),
        h(CanvasInputDialog, { open: Boolean(dialog.value), title: dialog.value?.title ?? "", fields: dialog.value?.fields ?? [], onSubmit: (values: Record<string, string>) => dialog.value ? dialog.value.submit(values) : false, onCancel: closeDialog })
      ])
    }
  }
})
