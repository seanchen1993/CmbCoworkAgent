import { defineComponent, h, type PropType } from "vue"
import type { SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export function componentActionAvailability(node: Pick<SceneNode, "type"> | undefined) {
  return {
    create: Boolean(node),
    detach: node?.type === "INSTANCE",
    main: node?.type === "INSTANCE",
    variant: node?.type === "INSTANCE" || node?.type === "COMPONENT"
  }
}

export function instanceOverrideCount(node: Pick<SceneNode, "instanceOverrides"> | undefined): number {
  if (!node) return 0
  let count = node.instanceOverrides.self.size
  for (const fields of node.instanceOverrides.descendants.values()) count += fields.size
  return count
}

export const ComponentsPanel = defineComponent({
  props: { adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true }, onClose: Function as PropType<() => void> },
  setup(props) {
    const { adapter } = props
    const selected = () => [...adapter.editor.state.selectedIds].map((id) => adapter.editor.graph.getNode(id)).filter((node): node is SceneNode => Boolean(node))
    const runCreateProperty = (node: SceneNode) => {
      const name = window.prompt("组件属性名称", "label")?.trim()
      if (!name) return
      const type = window.prompt("属性类型 TEXT、BOOLEAN、INSTANCE_SWAP 或 SLOT", "TEXT") as "TEXT" | "BOOLEAN" | "INSTANCE_SWAP" | "SLOT" | null
      if (type) adapter.createComponentProperty(node.id, name, type, type === "BOOLEAN" ? "false" : "")
    }
    return () => {
      void adapter.ui.version
      const nodes = selected()
      const node = nodes[0]
      const available = componentActionAvailability(node)
      const blocked = adapter.ui.readOnly || adapter.ui.saving || adapter.ui.replacing
      const components = [...adapter.editor.graph.getAllNodes()].filter((item) => item.type === "COMPONENT")
      const sets = [...adapter.editor.graph.getAllNodes()].filter((item) => item.type === "COMPONENT_SET")
      const definitions = node?.type === "COMPONENT_SET" ? adapter.editor.getComponentSetPropertyDefs(node.id) : node?.type === "INSTANCE" ? adapter.editor.getInstanceComponentPropertyDefinitions(node.id) : []
      const overrides = node?.type === "INSTANCE" ? instanceOverrideCount(node) : 0
      const instanceComponent = node?.type === "INSTANCE" && node.componentId ? adapter.editor.graph.getNode(node.componentId) : undefined
      const componentSet = instanceComponent?.parentId ? adapter.editor.graph.getNode(instanceComponent.parentId) : undefined
      const variantDefinition = componentSet?.type === "COMPONENT_SET" ? componentSet.componentPropertyDefinitions.find((definition) => definition.type === "VARIANT") : undefined
      const variantOptions = componentSet?.type === "COMPONENT_SET" && variantDefinition ? adapter.editor.getVariantOptions(componentSet.id, variantDefinition.id) : []
      return h("aside", { class: "editor-drawer components-panel", "aria-label": "组件" }, [
        h("div", { class: "drawer-heading" }, [h("h2", "组件与变体"), props.onClose ? h("button", { type: "button", onClick: props.onClose }, "×") : null]),
        h("div", { class: "drawer-actions" }, [
          h("button", { type: "button", disabled: blocked || !available.create, onClick: () => adapter.createComponent() }, "创建组件"),
          h("button", { type: "button", disabled: blocked || nodes.length < 2, onClick: () => adapter.createComponentSet() }, "创建组件集"),
          h("button", { type: "button", disabled: blocked || components.length === 0, onClick: () => { const id = components[0]?.id; if (id) adapter.createInstance(id) } }, "创建实例"),
          h("button", { type: "button", disabled: blocked || !available.detach, onClick: () => adapter.detachInstance() }, "分离实例"),
          h("button", { type: "button", disabled: blocked || !available.main, onClick: () => void adapter.goToMainComponent() }, "主组件")
        ]),
        h("section", { class: "drawer-section" }, [h("h3", `组件（${components.length}）`), ...components.slice(0, 30).map((item) => h("button", { type: "button", class: "drawer-list-row", onClick: () => adapter.focusComponent(item.id) }, item.name))]),
        h("section", { class: "drawer-section" }, [h("h3", `组件集（${sets.length}）`), ...sets.slice(0, 30).map((item) => h("div", { class: "drawer-list-row" }, [h("span", item.name), h("button", { type: "button", disabled: blocked, onClick: () => adapter.addVariant(item.id) }, "+ 变体")]))]),
        node?.type === "COMPONENT_SET" ? h("section", { class: "drawer-section" }, [h("h3", "组件属性"), h("button", { type: "button", disabled: blocked, onClick: () => runCreateProperty(node) }, "+ 属性"), ...definitions.map((definition) => h("div", { class: "drawer-list-row" }, [h("span", definition.name), h("button", { type: "button", disabled: blocked, onClick: () => { const name = window.prompt("新名称", definition.name); if (name) adapter.renameComponentProperty(node.id, definition.id, name) } }, "改"), h("button", { type: "button", disabled: blocked, onClick: () => adapter.deleteComponentProperty(node.id, definition.id) }, "×")]))]) : null,
        node?.type === "INSTANCE" ? h("section", { class: "drawer-section" }, [h("h3", `实例覆盖（${overrides}）`), h("button", { type: "button", disabled: blocked || overrides === 0, onClick: () => adapter.resetInstanceOverrides(node.id) }, "重置覆盖"), ...definitions.map((definition) => h("label", { class: "property-control" }, [definition.name, h("input", { value: adapter.editor.getInstanceComponentPropertyValue(node.id, definition), disabled: blocked, onChange: (event: Event) => adapter.setInstanceComponentProperty(node.id, definition.id, (event.target as HTMLInputElement).value) })]))]) : null
        ,node?.type === "INSTANCE" && variantDefinition ? h("section", { class: "drawer-section" }, [h("h3", "变体"), h("select", { value: instanceComponent?.name ?? "", disabled: blocked, onChange: (event: Event) => adapter.switchInstanceVariant(node.id, variantDefinition.name, (event.target as HTMLSelectElement).value) }, variantOptions.map((value) => h("option", { value }, value)))]) : null
      ])
    }
  }
})
