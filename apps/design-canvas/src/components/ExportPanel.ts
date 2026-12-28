import { defineComponent, h, type PropType } from "vue"
import type { ExportSetting, SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import type { CanvasExportRequest } from "../export/export-targets"

export function normalizeExportSetting(setting: Partial<ExportSetting> = {}): ExportSetting {
  return { scale: 1, format: "png", ...setting }
}

export function exportSettingLabel(setting: Pick<ExportSetting, "format" | "scale">): string {
  return `${setting.format.toUpperCase()} @${setting.scale}x`
}

async function downloadFiles(files: readonly { filename: string; bytes: Uint8Array }[]) {
  if (typeof document === "undefined") return
  for (const file of files) {
    const blob = new Blob([file.bytes as BlobPart])
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = file.filename
    link.click()
    URL.revokeObjectURL(url)
  }
}

export const ExportPanel = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true }, onClose: Function as PropType<() => void> },
  setup(props) {
    const selected = () => [...props.adapter.editor.state.selectedIds]
      .map((id) => props.adapter.editor.graph.getNode(id)).filter((node): node is SceneNode => Boolean(node))
    const edit = (node: SceneNode, patch: Partial<ExportSetting>) => props.adapter.setExportSettings(node.id, { ...normalizeExportSetting(node.exportSettings[0]), ...patch })
    const exportNow = async (target: CanvasExportRequest["target"]) => {
      try {
        const nodes = selected()
        const files = await props.adapter.executeExport({ target, nodeIds: nodes.map((node) => node.id), format: "PNG", respectNodeSettings: true })
        await downloadFiles(files)
      } catch (error) {
        props.adapter.ui.message = error instanceof Error ? error.message : String(error)
      }
    }
    return () => {
      void props.adapter.ui.version
      const nodes = selected()
      const blocked = props.adapter.ui.readOnly || props.adapter.ui.saving || props.adapter.ui.replacing
      if (!nodes.length) return h("aside", { class: "editor-drawer export-panel", "aria-label": "导出" }, [
        h("div", { class: "drawer-heading" }, [h("h2", "导出"), props.onClose ? h("button", { type: "button", onClick: props.onClose }, "×") : null]),
        h("p", { class: "editor-empty", role: "status" }, "请选择一个图层后再导出")
      ])
      return h("aside", { class: "editor-drawer export-panel", "aria-label": "导出" }, [
        h("div", { class: "drawer-heading" }, [h("h2", "导出"), props.onClose ? h("button", { type: "button", onClick: props.onClose }, "×") : null]),
        ...nodes.slice(0, 8).map((node) => {
          const setting = normalizeExportSetting(node.exportSettings[0])
          return h("div", { class: "export-setting-row", key: node.id }, [
            h("strong", node.name),
            h("select", { value: setting.format, disabled: blocked, onChange: (event: Event) => edit(node, { format: (event.target as HTMLSelectElement).value as ExportSetting["format"] }) }, ["png", "jpg", "webp", "svg"].map((format) => h("option", { value: format }, format.toUpperCase()))),
            h("select", { value: String(setting.scale), disabled: blocked, onChange: (event: Event) => edit(node, { scale: Number((event.target as HTMLSelectElement).value) }) }, [1, 2, 3].map((scale) => h("option", { value: scale }, `@${scale}x`))),
            h("button", { type: "button", disabled: blocked, onClick: () => props.adapter.setExportSettings(node.id, null) }, "清除")
          ])
        }),
        h("div", { class: "drawer-actions" }, [
          h("button", { type: "button", disabled: blocked, onClick: () => exportNow("selection") }, "导出选中"),
          h("button", { type: "button", disabled: blocked, onClick: () => exportNow("batch") }, "批量导出")
        ])
      ])
    }
  }
})
