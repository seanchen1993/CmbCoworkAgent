import { useEditorCommands } from "@open-pencil/vue/editor/commands"
import { defineComponent, h, onMounted, onScopeDispose, reactive, ref, Teleport, type PropType } from "vue"
import type { Tool } from "@open-pencil/core"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import type { Sidebar, SidebarState } from "../sidebar-preferences"
import {
  commandLabel,
  commandEnabled,
  isCanvasViewCommand,
  runCanvasCommand,
  type CanvasCommandId
} from "../canvas-command-registry"
import { canvasUiText } from "../canvas-i18n"
import { loadToolPreferences, saveToolPreference } from "../canvas-tool-preferences"
import type { ChartInsertType } from "../canvas-ui-types"
import {
  clampToolbarMenuPosition,
  pixsoAllToolsMenu,
  pixsoBooleanMenu,
  pixsoChartMenu,
  pixsoEditObjectMenu,
  pixsoShapesMenu,
  pixsoTextMenu,
  pixsoToolbarGroups,
  type PixsoToolbarMenuId,
  type PixsoToolbarMenuItem
} from "../canvas-toolbar-model"
import { runInspectorEdit, applyInstanceSafeNodeChanges } from "./inspector/inspector-edit"
import { CanvasIcon } from "./icons/CanvasIcon"
import type { CanvasIconName } from "./icons/canvas-icon-registry"
import { ViewMenu } from "./ViewMenu"
import type { DesignCanvasBridge } from "../../../../src/shared/design-canvas"

declare global {
  interface Window { designCanvasBridge?: DesignCanvasBridge }
}

const toolProps = {
  adapter: {
    type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
    required: true
  },
  chooseTool: { type: Function as PropType<(id: Tool) => void>, required: true }
} as const

const menuIcons: Record<string, CanvasIconName> = {
  CHART_BAR: "chartBar",
  CHART_LINE: "chartLine",
  CHART_AREA: "chartArea",
  CHART_PIE: "chartPie",
  CHART_DONUT: "chartDonut"
}

const chartLabels: Record<ChartInsertType, string> = {
  bar: "柱状图",
  line: "折线图",
  area: "面积图",
  pie: "饼图",
  donut: "环形图"
}

function labelForTool(item: PixsoToolbarMenuItem) {
  return item.shortcut ? `${item.label}（${item.shortcut}）` : item.label
}

export const CanvasToolbar = defineComponent({
  props: {
    ...toolProps,
    sidebars: { type: Object as PropType<SidebarState>, required: true },
    toggleSidebar: { type: Function as PropType<(side: Sidebar, button: HTMLButtonElement) => void>, required: true },
    onTogglePanel: Function as PropType<(panel: "components" | "designSystem" | "export" | "slices") => void>,
    onPlayMode: Function as PropType<() => void>,
    onInsertChart: Function as PropType<(type: ChartInsertType) => void>
  },
  setup(props) {
    const { adapter, chooseTool } = props
    const { editor, ui } = adapter
    const { runCommand: runOpenPencilCommand, commands } = useEditorCommands()
    const preferences = reactive(loadToolPreferences())
    const openMenu = ref<PixsoToolbarMenuId | null>(null)
    const menuPosition = ref({ left: 8, top: 50 })
    const fileInput = ref<HTMLInputElement | null>(null)
    const pluginStates = reactive(new Map<string, { id: string; name: string; status: string; enabled: boolean; buttons: Array<{ name: string; command: string }> }>())
    const applyPluginState = (event: { plugin?: { id: string; manifest?: { name?: string; relaunchButtons?: Array<{ name: string; command: string }> }; status?: string; enabled?: boolean } }) => {
      const plugin = event.plugin
      if (!plugin) return
      if (plugin.status === "not_installed") {
        pluginStates.delete(plugin.id)
        return
      }
      pluginStates.set(plugin.id, {
        id: plugin.id,
        name: plugin.manifest?.name ?? plugin.id,
        status: plugin.status ?? "",
        enabled: plugin.enabled !== false,
        buttons: plugin.manifest?.relaunchButtons ?? []
      })
    }

    const blocked = () => ui.saving || ui.readOnly || ui.replacing
    const runPlugin = (task: () => Promise<unknown>) => {
      void task().catch((error: unknown) => { ui.message = error instanceof Error ? error.message : String(error) })
    }
    const selectedNodes = () => editor.getSelectedNodes()
    const selectionLocked = () => selectedNodes().some((node) => adapter.isLayerLocked(node.id))
    const runCommand = (id: CanvasCommandId) => runCanvasCommand(adapter, id, runOpenPencilCommand)
    const closeMenu = () => { openMenu.value = null }
    const closeDetailsMenus = (except?: Element) => {
      document.querySelectorAll<HTMLDetailsElement>("details.pixso-toolbar-more[open], details.canvas-plugin-toolbar-menu[open]")
        .forEach((details) => {
          if (!except || !details.contains(except)) details.removeAttribute("open")
        })
    }
    const closeAllMenus = () => {
      closeMenu()
      closeDetailsMenus()
    }
    const toggleMenu = (id: PixsoToolbarMenuId, event: MouseEvent) => {
      if (openMenu.value === id) {
        closeMenu()
        return
      }
      const target = event.currentTarget
      if (!(target instanceof Element)) return
      const rect = target.getBoundingClientRect()
      menuPosition.value = clampToolbarMenuPosition(
        rect,
        { width: window.innerWidth, height: window.innerHeight },
        { width: 240, height: id === "all" ? 520 : 360 }
      )
      openMenu.value = id
    }
    const selectTool = (tool: Tool, group?: "layout" | "shapes" | "draw") => {
      if (blocked()) return
      if (group) {
        preferences[group] = tool
        saveToolPreference(group, tool)
      }
      chooseTool(tool)
      closeMenu()
    }
    const preferredGroup = (tool: Tool): "layout" | "shapes" | "draw" | undefined => {
      if (tool === "FRAME" || tool === "SECTION") return "layout"
      if (["RECTANGLE", "ELLIPSE", "LINE", "POLYGON", "STAR"].includes(tool)) return "shapes"
      if (tool === "PEN" || tool === "PENCIL") return "draw"
      return undefined
    }
    const insertChart = (type: ChartInsertType) => {
      if (blocked() || !props.onInsertChart) return
      runCanvasCommand(adapter, "chart.insert", runOpenPencilCommand, { chartType: type }, {
        insertChart: props.onInsertChart
      })
      closeMenu()
    }
    const commandIsEnabled = (id: CanvasCommandId) => {
      if (id === "chart.insert" || id === "chart.update") return false
      const command = commands[id as keyof typeof commands]
      return commandEnabled(adapter, id, command?.enabled.value ?? true)
    }
    const actionEnabled = (item: PixsoToolbarMenuItem) => {
      const viewSafe = item.id.startsWith("zoom") || Boolean(item.command && isCanvasViewCommand(item.command))
      if ((blocked() || selectionLocked()) && !viewSafe) return false
      if (item.chartType) return Boolean(props.onInsertChart)
      if (item.command) return commandIsEnabled(item.command)
      if (item.action === "node-edit") {
        const node = selectedNodes().length === 1 ? selectedNodes()[0] : undefined
        return Boolean(node?.type === "VECTOR" && !editor.state.nodeEditState)
      }
      if (item.action === "clip-content") {
        const node = selectedNodes().length === 1 ? selectedNodes()[0] : undefined
        return Boolean(node && node.type !== "CANVAS" && editor.graph.isContainer(node.id))
      }
      return true
    }
    const runItem = (item: PixsoToolbarMenuItem) => {
      if (item.tool) {
        selectTool(item.tool, preferredGroup(item.tool))
        return
      }
      if (item.chartType) {
        insertChart(item.chartType)
        return
      }
      if (item.command) {
        if (commandIsEnabled(item.command)) runCommand(item.command)
        closeMenu()
        return
      }
      if (item.id === "zoom50") {
        editor.zoomToLevel(0.5)
        closeMenu()
        return
      }
      if (item.id === "zoom200") {
        editor.zoomToLevel(2)
        closeMenu()
        return
      }
      if (item.action === "image") {
        if (!blocked() && !selectionLocked()) fileInput.value?.click()
        return
      }
      if (item.action === "node-edit") {
        const node = selectedNodes().length === 1 ? selectedNodes()[0] : undefined
        if (node && actionEnabled(item)) editor.enterNodeEditMode(node.id)
        closeMenu()
        return
      }
      if (item.action === "clip-content") {
        const node = selectedNodes().length === 1 ? selectedNodes()[0] : undefined
        if (node && actionEnabled(item)) {
          runInspectorEdit(adapter, "裁剪内容", () => {
            applyInstanceSafeNodeChanges(editor.graph, node.id, { clipsContent: !node.clipsContent })
          })
        }
        closeMenu()
      }
    }
    const onImageFiles = (event: Event) => {
      const input = event.currentTarget
      if (!(input instanceof HTMLInputElement)) return
      const files = [...(input.files ?? [])]
      input.value = ""
      if (!files.length || blocked() || selectionLocked()) return
      const { width, height } = editor.getViewportSize()
      const center = editor.screenToCanvas(width / 2, height / 2)
      void editor.placeImageFiles(files, center.x, center.y).catch((error: unknown) => {
        ui.message = error instanceof Error ? error.message : String(error)
      })
      closeMenu()
    }
    const onOutsidePointer = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(".pixso-split-tool, .pixso-toolbar-menu, .pixso-toolbar-more, .canvas-plugin-toolbar-menu")) {
        closeDetailsMenus(target)
      } else {
        closeAllMenus()
      }
    }
    const onWindowClick = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Element && target.closest(".pixso-toolbar-more .pixso-toolbar-menu-item, .canvas-plugin-toolbar-menu .pixso-toolbar-menu-item"))
        closeDetailsMenus()
    }
    const onWindowKeydown = (event: KeyboardEvent) => { if (event.key === "Escape") closeAllMenus() }
    const onWindowScroll = (event: Event) => {
      const target = event.target
      if (target instanceof Element && target.closest(".pixso-toolbar-menu, .pixso-toolbar-more, .pixso-split-tool, .canvas-plugin-toolbar-menu")) return
      closeAllMenus()
    }
    onMounted(() => {
      const bridge = window.designCanvasBridge
      const stopPluginState = bridge?.onPluginState?.(applyPluginState)
      void bridge?.listPlugins?.().then((items) => items.forEach((plugin) => applyPluginState({ plugin }))).catch(() => undefined)
      window.addEventListener("pointerdown", onOutsidePointer, true)
      window.addEventListener("click", onWindowClick, true)
      window.addEventListener("keydown", onWindowKeydown, true)
      window.addEventListener("blur", closeAllMenus)
      window.addEventListener("resize", closeAllMenus)
      window.addEventListener("scroll", onWindowScroll, true)
      onScopeDispose(() => stopPluginState?.())
    })
    onScopeDispose(() => {
      window.removeEventListener("pointerdown", onOutsidePointer, true)
      window.removeEventListener("click", onWindowClick, true)
      window.removeEventListener("keydown", onWindowKeydown, true)
      window.removeEventListener("blur", closeAllMenus)
      window.removeEventListener("resize", closeAllMenus)
      window.removeEventListener("scroll", onWindowScroll, true)
    })

    const sidebarToggle = (side: Sidebar, name: string, icon: "panelLeft" | "panelRight") => {
      const collapsed = props.sidebars[side]
      const label = (collapsed ? canvasUiText.expand : canvasUiText.collapse) + name
      return h("button", {
        class: "editor-sidebar-toggle",
        type: "button",
        title: label,
        "aria-label": label,
        "aria-controls": `canvas-${side}-panel`,
        "aria-expanded": !collapsed,
        onClick: (event: MouseEvent) => props.toggleSidebar(side, event.currentTarget as HTMLButtonElement)
      }, [h(CanvasIcon, { name: icon, size: 17 })])
    }
    const iconButton = (icon: CanvasIconName, label: string, onClick: () => void, options: Record<string, unknown> = {}) => h("button", {
      class: "pixso-tool-button",
      type: "button",
      title: label,
      "aria-label": label,
      onClick,
      ...options
    }, [h(CanvasIcon, { name: icon, size: 18, strokeWidth: 1.4 })])
    const secondaryPanelButton = (label: string, panel: "designSystem" | "export" | "slices") =>
      props.onTogglePanel
        ? h("button", {
            type: "button",
            class: ["pixso-tool-button", "pixso-text-button", "pixso-toolbar-secondary"],
            title: label,
            "aria-label": label,
            onClick: () => props.onTogglePanel?.(panel)
          }, label)
        : null
    const morePanelButton = (label: string, panel: "designSystem" | "export" | "slices") =>
      props.onTogglePanel
        ? h("button", {
            type: "button",
            class: "pixso-toolbar-menu-item",
            onClick: () => props.onTogglePanel?.(panel)
          }, label)
        : null
    const pluginButtons = (className: string) => [...pluginStates.values()].filter((plugin) => plugin.enabled).flatMap((plugin) =>
      plugin.buttons.map((button) => h("button", {
        type: "button",
        class: className,
        title: `${plugin.name} · ${button.name}`,
        "aria-label": `${plugin.name} · ${button.name}`,
        onClick: () => runPlugin(() => window.designCanvasBridge?.startPlugin?.(plugin.id, button.command) ?? Promise.resolve())
      }, button.name))
    )
    const toolbarMoreMenu = () => h("details", { class: "pixso-toolbar-more" }, [
      h("summary", {
        class: ["pixso-tool-button", "pixso-text-button"],
        title: "更多工具",
        "aria-label": "更多工具"
      }, "更多"),
      h("div", { class: "pixso-toolbar-menu pixso-toolbar-more-menu", role: "menu" }, [
        morePanelButton("设计系统", "designSystem"),
        morePanelButton("导出", "export"),
        morePanelButton("切片", "slices"),
        ...[...pluginStates.values()].filter((plugin) => plugin.enabled).flatMap((plugin) => plugin.buttons.map((button) => h("button", {
          type: "button",
          class: "pixso-toolbar-menu-item",
          title: `${plugin.name} · ${button.name}`,
          "aria-label": `${plugin.name} · ${button.name}`,
          onClick: () => runPlugin(() => window.designCanvasBridge?.startPlugin?.(plugin.id, button.command) ?? Promise.resolve())
        }, button.name)))
      ])
    ])
    const splitTool = (id: PixsoToolbarMenuId, main: { tool?: Tool; icon: CanvasIconName; label: string; dataTool?: Tool; disabled?: boolean; onClick: (event: MouseEvent) => void }, chevronLabel: string) => {
      const expanded = openMenu.value === id
      return h("div", { class: ["pixso-split-tool", expanded && "is-open"], role: "group" }, [
        h("button", {
          class: "pixso-split-main pixso-tool-button",
          type: "button",
          "data-tool": main.dataTool ?? main.tool,
          title: labelForTool({ id: main.tool ?? id, label: main.label, icon: main.icon, tool: main.tool }),
          "aria-label": main.label,
          "aria-pressed": main.tool ? editor.state.activeTool === main.tool : undefined,
          disabled: main.disabled ?? (main.tool ? blocked() : undefined),
          onClick: main.onClick
        }, [h(CanvasIcon, { name: main.icon, size: 18, strokeWidth: 1.4 })]),
        h("button", {
          class: "pixso-split-chevron pixso-tool-button",
          type: "button",
          title: chevronLabel,
          "aria-label": chevronLabel,
          "aria-haspopup": "menu",
          "aria-expanded": expanded,
          onClick: (event: MouseEvent) => toggleMenu(id, event)
        }, [h(CanvasIcon, { name: "chevronDownSmall", size: 12, strokeWidth: 1.4 })])
      ])
    }
    const renderMenu = (id: PixsoToolbarMenuId, label: string, items: readonly PixsoToolbarMenuItem[]) => {
      if (openMenu.value !== id) return null
      const rows = items.flatMap((item) => [
        item.separatorBefore ? h("div", { class: "pixso-toolbar-menu-separator", role: "separator" }) : null,
        h("button", {
          key: item.id,
          type: "button",
          class: "pixso-toolbar-menu-item",
          role: item.tool ? "menuitemradio" : "menuitem",
          "aria-checked": item.tool ? editor.state.activeTool === item.tool : undefined,
          disabled: !actionEnabled(item),
          onClick: () => runItem(item)
        }, [
          h(CanvasIcon, { name: item.icon, size: 18, strokeWidth: 1.4 }),
          h("span", { class: "pixso-toolbar-menu-label" }, item.label),
          item.shortcut ? h("span", { class: "pixso-toolbar-menu-shortcut" }, item.shortcut) : null
        ])
      ])
      return h(Teleport, { to: "body" }, [h("div", {
        class: "pixso-toolbar-menu",
        role: "menu",
        "aria-label": label,
        style: { left: `${menuPosition.value.left}px`, top: `${menuPosition.value.top}px` }
      }, rows)])
    }
    const shapeItem = () => pixsoToolbarGroups.shapes.find((item) => item.tool === preferences.shapes) ?? pixsoToolbarGroups.shapes[0]
    const toolbarMenu = () => {
      const shape = shapeItem()
      return [
        renderMenu("all", "全部工具", pixsoAllToolsMenu),
        renderMenu("shapes", "形状", pixsoShapesMenu),
        renderMenu("text", "文本", pixsoTextMenu),
        renderMenu("chart", "图表", pixsoChartMenu),
        renderMenu("boolean", "布尔运算", pixsoBooleanMenu),
        renderMenu("edit", "编辑对象", pixsoEditObjectMenu),
        renderMenu("zoom", "缩放", [
          { id: "zoom50", label: "50%", icon: "zoomOut", action: undefined },
          { id: "zoom100", label: "100%", icon: "zoomIn", command: "view.zoom100" },
          { id: "zoom200", label: "200%", icon: "zoomIn", action: undefined },
          { id: "zoomFit", label: "适应画布", icon: "scale", command: "view.zoomFit", separatorBefore: true },
          { id: "zoomSelection", label: "适应选中", icon: "select", command: "view.zoomSelection" },
          { id: "zoomPrev", label: "上一画板", icon: "chevronLeft", command: "view.zoomPreviousFrame" },
          { id: "zoomNext", label: "下一画板", icon: "chevronRight", command: "view.zoomNextFrame" }
        ] as PixsoToolbarMenuItem[]),
        h("input", {
          ref: fileInput,
          class: "toolbar-image-picker",
          type: "file",
          accept: "image/*",
          multiple: true,
          onChange: onImageFiles
        })
      ]
    }

    return () => {
      void ui.version
      const shape = shapeItem()
      const zoomExpanded = openMenu.value === "zoom"
      const componentEnabled = actionEnabled({ id: "COMPONENT", label: "创建组件", icon: "componentDiamonds", command: "selection.createComponent" })
      const clipEnabled = actionEnabled({ id: "CLIP", label: "裁剪内容", icon: "cropContent", action: "clip-content" })
      return h("div", { class: "editor-toolbar", role: "toolbar", "aria-label": canvasUiText.toolbar }, [
        sidebarToggle("layers", canvasUiText.pageAndLayers, "panelLeft"),
        h("div", { class: "editor-toolbar-tools" }, [
          h("div", { class: "pixso-toolbar-center" }, [
            h("div", { class: "pixso-toolbar-create", role: "group", "aria-label": "创建工具" }, [
            splitTool("all", { icon: "plus", label: "全部工具", disabled: blocked(), onClick: (event: MouseEvent) => toggleMenu("all", event) }, "全部工具"),
            h("button", {
              class: "pixso-tool-button",
              type: "button",
              "data-tool": "FRAME",
              title: "容器（F, A）",
              "aria-label": "容器（F, A）",
              "aria-pressed": editor.state.activeTool === "FRAME",
              disabled: blocked(),
              onClick: () => selectTool("FRAME", "layout")
            }, [h(CanvasIcon, { name: "frameHash", size: 18, strokeWidth: 1.4 })]),
            splitTool("shapes", { tool: shape.tool, icon: shape.icon, label: shape.label, dataTool: shape.tool, onClick: () => selectTool(shape.tool!, "shapes") }, "形状"),
            splitTool("text", { tool: "TEXT", icon: "textSerif", label: "文本", dataTool: "TEXT", onClick: () => selectTool("TEXT") }, "文本"),
            splitTool("chart", { icon: "chartBar", label: "图表", disabled: blocked() || !props.onInsertChart, onClick: (event: MouseEvent) => toggleMenu("chart", event) }, "图表")
            ]),
            h("span", { class: "toolbar-divider", "aria-hidden": "true" }),
            h("div", { class: "pixso-toolbar-object-actions", role: "group", "aria-label": "对象操作" }, [
            iconButton("componentDiamonds", "创建组件", () => runCommand("selection.createComponent"), { disabled: !componentEnabled }),
            splitTool("boolean", { icon: "booleanCombine", label: "布尔运算", disabled: !commandIsEnabled("selection.booleanUnion"), onClick: () => runCommand("selection.booleanUnion") }, "布尔运算"),
            splitTool("edit", { icon: "editObject", label: "编辑对象", disabled: !actionEnabled({ id: "NODE_EDIT", label: "编辑对象", icon: "editObject", action: "node-edit" }), onClick: () => {
              const node = selectedNodes().length === 1 ? selectedNodes()[0] : undefined
              if (node?.type === "VECTOR" && !editor.state.nodeEditState) editor.enterNodeEditMode(node.id)
            } }, "编辑对象"),
            iconButton("maskHalf", "用作蒙版", () => runCommand("selection.toggleMask"), { disabled: !commandIsEnabled("selection.toggleMask") }),
            iconButton("cropContent", "裁剪内容", () => {
              const current = selectedNodes().length === 1 ? selectedNodes()[0] : undefined
              if (current && clipEnabled) runInspectorEdit(adapter, "裁剪内容", () => {
                applyInstanceSafeNodeChanges(editor.graph, current.id, { clipsContent: !current.clipsContent })
              })
            }, { disabled: !clipEnabled })
            ])
          ]),
          h("div", { class: "pixso-toolbar-utility", role: "group", "aria-label": "视图和编辑历史" }, [
            h(ViewMenu, { adapter }),
            h("details", { class: "canvas-plugin-toolbar-menu" }, [
              h("summary", { class: ["pixso-tool-button", "pixso-text-button"], title: "画板插件", "aria-label": "画板插件" }, "插件"),
              h("div", { class: "pixso-toolbar-menu canvas-plugin-toolbar-dropdown", role: "menu" }, [
                ...[...pluginStates.values()].filter((plugin) => plugin.enabled && ["running", "installed_enabled", "dev_linked", "crashed"].includes(plugin.status)).flatMap((plugin) => [
                  h("div", { class: "canvas-plugin-toolbar-row", key: plugin.id }, [
                    h("span", { class: "canvas-plugin-toolbar-name" }, `${plugin.name} · ${plugin.status}`),
                    plugin.status === "running"
                      ? h("button", { type: "button", class: "pixso-toolbar-menu-item", onClick: () => runPlugin(() => window.designCanvasBridge?.stopPlugin?.(plugin.id) ?? Promise.resolve()) }, "停止")
                      : h("button", { type: "button", class: "pixso-toolbar-menu-item", onClick: () => runPlugin(() => window.designCanvasBridge?.startPlugin?.(plugin.id) ?? Promise.resolve()) }, "运行"),
                    plugin.status === "crashed"
                      ? h("button", { type: "button", class: "pixso-toolbar-menu-item", onClick: () => runPlugin(() => window.designCanvasBridge?.restartPlugin?.(plugin.id) ?? Promise.resolve()) }, "重启")
                      : null
                  ])
                ]),
                h("button", { type: "button", class: "pixso-toolbar-menu-item", onClick: () => void window.designCanvasBridge?.openPluginManager?.() }, "打开插件管理")
              ])
            ]),
            props.onTogglePanel ? h("button", { type: "button", class: ["pixso-tool-button", "pixso-text-button"], title: "组件", "aria-label": "组件", onClick: () => props.onTogglePanel?.("components") }, "组件") : null,
            secondaryPanelButton("设计系统", "designSystem"),
            secondaryPanelButton("导出", "export"),
            secondaryPanelButton("切片", "slices"),
            ...pluginButtons("pixso-tool-button pixso-text-button pixso-toolbar-secondary"),
            toolbarMoreMenu(),
            props.onPlayMode ? h("button", { type: "button", class: ["pixso-tool-button", "pixso-text-button"], title: "播放原型", "aria-label": "播放原型", onClick: props.onPlayMode }, "播放") : null,
            (() => { const textNode = selectedNodes().find((node) => node.type === "TEXT"); return textNode ? h("button", { type: "button", class: ["pixso-tool-button", "pixso-text-button"], title: "文字转轮廓", "aria-label": "文字转轮廓", onClick: () => adapter.convertTextToOutline(textNode.id) }, "轮廓") : null })(),
            iconButton("undo", commandLabel("edit.undo"), () => runCommand("edit.undo"), { disabled: !commandEnabled(adapter, "edit.undo") }),
            iconButton("redo", commandLabel("edit.redo"), () => runCommand("edit.redo"), { disabled: !commandEnabled(adapter, "edit.redo") }),
            h("div", { class: ["pixso-zoom-tool", zoomExpanded && "is-open"] }, [
              h("button", {
                class: "pixso-tool-button pixso-zoom-value",
                type: "button",
                title: "适应画布",
                "aria-label": "适应画布",
                onClick: () => runCommand("view.zoomFit")
              }, `${Math.round(editor.state.zoom * 100)}%`),
              h("button", {
                class: "pixso-tool-button pixso-zoom-chevron",
                type: "button",
                title: "缩放菜单",
                "aria-label": "缩放菜单",
                "aria-haspopup": "menu",
                "aria-expanded": zoomExpanded,
                onClick: (event: MouseEvent) => toggleMenu("zoom", event)
              }, [h(CanvasIcon, { name: "chevronDownSmall", size: 12, strokeWidth: 1.4 })])
            ]),
            ui.saving ? h("span", { class: "editor-status-chip", role: "status" }, canvasUiText.saving) : null,
            pluginStates.size ? h("span", { class: "editor-status-chip", role: "status", title: [...pluginStates.values()].map((item) => `${item.name}: ${item.status}`).join("\n") }, `插件 ${[...pluginStates.values()].filter((item) => item.status === "running").length}`) : null,
            ui.message ? h("span", { class: "editor-message", role: "status", title: ui.message }, ui.message) : null,
            ui.fontNotice.length ? h("div", { class: "editor-font-notice" }, [
              h("span", { role: "status", title: ui.fontNotice.join("、") }, canvasUiText.fontFallback + ui.fontNotice.join("、")),
              h("button", { type: "button", "aria-label": canvasUiText.closeFontNotice, onClick: () => adapter.dismissFontNotice() }, [h(CanvasIcon, { name: "close", size: 14 })])
            ]) : null
          ])
        ]),
        sidebarToggle("properties", canvasUiText.properties, "panelRight"),
        ...toolbarMenu()
      ])
    }
  }
})

const navigationTools = [
  { id: "SELECT" as const, label: "移动", key: "V", icon: "select" as const },
  { id: "HAND" as const, label: "抓手", key: "H", icon: "hand" as const }
]

export const CanvasToolDock = defineComponent({
  props: toolProps,
  setup({ adapter, chooseTool }) {
    const { editor } = adapter
    const dock = ref<HTMLElement | null>(null)
    let observer: ResizeObserver | undefined
    let originalBottom: number | undefined
    const report = () => {
      const element = dock.value
      const stage = element?.parentElement
      if (!element || !stage) return
      const bottom = Math.ceil(stage.getBoundingClientRect().bottom - element.getBoundingClientRect().top)
      if (bottom > 0) editor.setViewportChrome({ ...editor.getViewportChrome(), bottom })
    }
    const mountObserver = () => {
      const element = dock.value
      const stage = element?.parentElement
      if (!element || !stage || observer) return
      originalBottom = editor.getViewportChrome().bottom
      report()
      observer = new ResizeObserver(report)
      observer.observe(element)
      observer.observe(stage)
    }
    onMounted(mountObserver)
    onScopeDispose(() => {
      observer?.disconnect()
      if (originalBottom !== undefined)
        editor.setViewportChrome({ ...editor.getViewportChrome(), bottom: originalBottom })
    })
    return () => {
      void adapter.ui.version
      return h("div", { ref: dock, class: "canvas-tool-dock", role: "toolbar", "aria-label": "移动与抓手" },
        navigationTools.map(({ id, label, key, icon }) => h("button", {
          key: id,
          class: "canvas-dock-tool",
          type: "button",
          "data-tool": id,
          "aria-label": label,
          "aria-keyshortcuts": key,
          "aria-pressed": editor.state.activeTool === id,
          onClick: () => chooseTool(id)
        }, [
          h(CanvasIcon, { name: icon, size: 20 }),
          h("span", { class: "canvas-dock-tooltip", "aria-hidden": "true" }, `${label} (${key})`)
        ]))
      )
    }
  }
})
