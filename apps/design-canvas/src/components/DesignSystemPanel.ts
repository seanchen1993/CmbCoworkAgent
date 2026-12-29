import { defineComponent, h, ref, type PropType } from "vue"
import type { SharedStyleKind, VariableType } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { CanvasInputDialog, type CanvasInputDialogField } from "./CanvasInputDialog"

export function parseDesignTokenInput(json: string): Record<string, unknown> {
  let value: unknown
  try { value = JSON.parse(json) } catch { throw new Error("设计令牌 JSON 无效") }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("设计令牌 JSON 必须是对象")
  return value as Record<string, unknown>
}

export function normalizeVariableValue(type: VariableType, raw: string): unknown {
  if (type === "BOOLEAN") return raw === "true" || raw === "1"
  if (type === "FLOAT") {
    const value = Number(raw)
    if (!Number.isFinite(value)) throw new Error("浮点变量值无效")
    return value
  }
  if (type === "COLOR") {
    const match = raw.trim().match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i)
    if (!match) throw new Error("颜色变量值无效")
    return { r: parseInt(match[1].slice(0, 2), 16) / 255, g: parseInt(match[1].slice(2, 4), 16) / 255, b: parseInt(match[1].slice(4, 6), 16) / 255, a: match[2] ? parseInt(match[2], 16) / 255 : 1 }
  }
  return raw
}

const typeOptions: Array<[VariableType, string]> = [["COLOR", "颜色"], ["FLOAT", "浮点"], ["BOOLEAN", "布尔"], ["STRING", "字符串"]]
const styleKinds: Array<[SharedStyleKind, string]> = [["fill", "填充"], ["text", "文本"], ["effect", "效果"], ["grid", "网格"]]

export const DesignSystemPanel = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true }, onClose: Function as PropType<() => void> },
  setup(props) {
    const tokenJson = ref("")
    const selectedKind = ref<SharedStyleKind>("fill")
    const dialog = ref<{ title: string; fields: CanvasInputDialogField[]; submit: (values: Record<string, string>) => string | boolean | void } | null>(null)
    const { adapter } = props
    const selectedNodeId = () => [...adapter.editor.state.selectedIds][0]
    const openDialog = (title: string, fields: CanvasInputDialogField[], submit: (values: Record<string, string>) => string | boolean | void) => { dialog.value = { title, fields, submit } }
    const closeDialog = () => { dialog.value = null }
    const addCollection = () => openDialog("新建变量集合", [{ key: "name", label: "集合名称", value: "Brand" }], ({ name }) => { if (!name.trim()) return "集合名称不能为空"; adapter.createVariableCollection(name.trim()) })
    const addVariable = (collectionId: string) => {
      openDialog("新建变量", [{ key: "name", label: "变量名称", value: "color.primary" }, { key: "type", label: "变量类型", value: "COLOR" }, { key: "value", label: "变量值", value: "#3366ff" }], ({ name, type: rawType, value: raw }) => {
        const trimmed = name.trim()
        const type = rawType.toUpperCase() as VariableType
        if (!trimmed) return "变量名称不能为空"
        if (!typeOptions.some(([value]) => value === type)) return "变量类型无效"
        try { adapter.createVariable(collectionId, trimmed, type, normalizeVariableValue(type, raw) as never) } catch (error) { adapter.ui.message = String(error); return false }
      })
    }
    const importTokens = () => {
      try { parseDesignTokenInput(tokenJson.value); adapter.importDesignTokensJson(tokenJson.value); tokenJson.value = "" } catch (error) { adapter.ui.message = String(error) }
    }
    return () => {
      void adapter.ui.version
      const blocked = adapter.ui.readOnly || adapter.ui.saving || adapter.ui.replacing
      const collections = adapter.editor.getCollections()
      const nodeId = selectedNodeId()
      const styles = adapter.listLocalStyles(selectedKind.value)
      return h("aside", { class: "editor-drawer design-system-panel", "aria-label": "设计系统" }, [
        h("div", { class: "drawer-heading" }, [h("h2", "设计系统"), props.onClose ? h("button", { type: "button", onClick: props.onClose }, "×") : null]),
        h("section", { class: "drawer-section" }, [h("div", { class: "drawer-section-heading" }, [h("h3", "变量集合"), h("button", { type: "button", disabled: blocked, onClick: addCollection }, "+")]), ...collections.map((collection) => h("div", { class: "variable-collection" }, [h("div", { class: "drawer-list-row" }, [h("strong", collection.name), h("button", { type: "button", disabled: blocked, onClick: () => addVariable(collection.id) }, "+ 变量"), h("button", { type: "button", disabled: blocked, onClick: () => openDialog("新增变量模式", [{ key: "name", label: "模式名称", value: "Dark" }], ({ name }) => { if (!name.trim()) return "模式名称不能为空"; adapter.addVariableMode(collection.id, name.trim()) }) }, "+ 模式")]), h("div", { class: "variable-modes" }, collection.modes.map((mode) => h("button", { type: "button", class: mode.modeId === collection.defaultModeId ? "active" : "", disabled: blocked, title: nodeId ? "应用到选中图层" : "设为默认模式", onClick: () => nodeId ? adapter.setNodeVariableMode(nodeId, collection.id, mode.modeId) : adapter.setDefaultVariableMode(collection.id, mode.modeId) }, mode.name))), ...adapter.editor.getVariablesForCollection(collection.id).slice(0, 40).map((variable) => h("div", { class: "drawer-list-row variable-row" }, [h("span", `${variable.name} · ${variable.type}`), h("button", { type: "button", disabled: blocked || !nodeId, onClick: () => { if (nodeId) adapter.bindNodeVariable(nodeId, variable.type === "COLOR" ? "fills/0/color" : variable.type === "FLOAT" ? "opacity" : variable.type === "BOOLEAN" ? "visible" : "text", variable.id) } }, "绑定")]))]))]),
        h("section", { class: "drawer-section" }, [h("h3", "本地样式"), h("div", { class: "style-kind-tabs" }, styleKinds.map(([kind, label]) => h("button", { type: "button", class: selectedKind.value === kind ? "active" : "", onClick: () => { selectedKind.value = kind } }, label))), h("button", { type: "button", disabled: blocked, onClick: () => openDialog("新建本地样式", [{ key: "name", label: "样式名称", value: "新样式" }], ({ name }) => { if (!name.trim()) return "样式名称不能为空"; adapter.createLocalStyle(selectedKind.value, name.trim(), nodeId) }) }, "+ 新建样式"), ...styles.map((style) => h("div", { class: "drawer-list-row" }, [h("span", style.name), h("button", { type: "button", disabled: blocked || !nodeId, onClick: () => { if (nodeId) adapter.applyLocalStyle(selectedKind.value, style.id, [nodeId]) } }, "应用"), h("button", { type: "button", disabled: blocked, onClick: () => adapter.removeLocalStyle(style.nodeId) }, "×")]))]),
        h("section", { class: "drawer-section" }, [h("h3", "设计令牌 JSON"), h("textarea", { value: tokenJson.value, placeholder: '{"color": {}}', rows: 5, disabled: blocked, onInput: (event: Event) => { tokenJson.value = (event.target as HTMLTextAreaElement).value } }), h("button", { type: "button", disabled: blocked || !tokenJson.value.trim(), onClick: importTokens }, "导入令牌")]),
        h(CanvasInputDialog, { open: Boolean(dialog.value), title: dialog.value?.title ?? "", fields: dialog.value?.fields ?? [], onSubmit: (values: Record<string, string>) => dialog.value ? dialog.value.submit(values) : false, onCancel: closeDialog })
      ])
    }
  }
})
