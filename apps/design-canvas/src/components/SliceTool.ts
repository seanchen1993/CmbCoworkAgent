import { defineComponent, h, type PropType } from "vue"
import type { SceneNode } from "@open-pencil/scene-graph"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export interface SliceRegion {
  id: string
  name: string
  x: number
  y: number
  width: number
  height: number
  scale: 1 | 2 | 3
  format: "PNG" | "JPG" | "WEBP" | "SVG"
  nodeIds: string[]
  [key: string]: unknown
}

export const slicePluginId = "design-canvas"
export const slicePluginKey = "design-canvas.slices.v1"

function validNumber(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) }
function validSlice(value: unknown): value is SliceRegion {
  if (!value || typeof value !== "object") return false
  const item = value as Partial<SliceRegion>
  return typeof item.id === "string" && item.id.length > 0 && typeof item.name === "string" &&
    validNumber(item.x) && validNumber(item.y) && validNumber(item.width) && item.width > 0 &&
    validNumber(item.height) && item.height > 0 && ([1, 2, 3] as number[]).includes(item.scale ?? 1) &&
    ["PNG", "JPG", "WEBP", "SVG"].includes(item.format ?? "PNG") && Array.isArray(item.nodeIds) && item.nodeIds.every((id) => typeof id === "string")
}

export function parseSliceRegions(node: Pick<SceneNode, "pluginData"> | undefined): SliceRegion[] {
  const entry = node?.pluginData?.find((item) => item.pluginId === slicePluginId && item.key === slicePluginKey)
  if (!entry) return []
  try {
    const parsed = JSON.parse(entry.value) as { version?: unknown; regions?: unknown }
    if (parsed.version !== 1 || !Array.isArray(parsed.regions)) return []
    const seen = new Set<string>()
    return parsed.regions.flatMap((value) => {
      if (!validSlice(value)) return []
      if (seen.has(value.id)) return []
      seen.add(value.id)
      return [{ ...value, scale: value.scale ?? 1, format: value.format ?? "PNG", nodeIds: [...value.nodeIds] }]
    })
  } catch { return [] }
}

export function writeSliceRegions(node: Pick<SceneNode, "pluginData">, regions: readonly SliceRegion[]): SceneNode["pluginData"] {
  const existing = (node.pluginData ?? []).filter((item) => !(item.pluginId === slicePluginId && item.key === slicePluginKey))
  const seen = new Set<string>()
  const valid = regions.flatMap((region) => {
    if (!validSlice(region) || seen.has(region.id)) return []
    seen.add(region.id)
    return [{ ...region, nodeIds: [...region.nodeIds] }]
  })
  if (valid.length) existing.push({ pluginId: slicePluginId, key: slicePluginKey, value: JSON.stringify({ version: 1, regions: valid }) })
  return existing
}

export function addSliceRegion(regions: readonly SliceRegion[], input: Omit<SliceRegion, "id"> & { id?: string }): SliceRegion[] {
  const id = input.id && !regions.some((region) => region.id === input.id) ? input.id : `slice-${Math.random().toString(36).slice(2)}`
  const next = { ...input, id } as SliceRegion
  if (!validSlice(next)) throw new Error("切片区域尺寸或格式无效")
  return [...regions.map((region) => ({ ...region, nodeIds: [...region.nodeIds] })), next]
}

export function updateSliceRegion(regions: readonly SliceRegion[], id: string, patch: Partial<SliceRegion>): SliceRegion[] {
  const next = regions.map((region) => region.id === id ? { ...region, ...patch, nodeIds: patch.nodeIds ? [...patch.nodeIds] : [...region.nodeIds] } : { ...region, nodeIds: [...region.nodeIds] })
  if (!next.every(validSlice)) throw new Error("切片区域尺寸或格式无效")
  return next
}

export function removeSliceRegion(regions: readonly SliceRegion[], id: string): SliceRegion[] { return regions.filter((region) => region.id !== id).map((region) => ({ ...region, nodeIds: [...region.nodeIds] })) }

export function hitTestSliceRegion(regions: readonly SliceRegion[], x: number, y: number): SliceRegion | undefined {
  return [...regions].reverse().find((region) => x >= region.x && y >= region.y && x <= region.x + region.width && y <= region.y + region.height)
}

export function validateSliceRegion(region: unknown): region is SliceRegion { return validSlice(region) }

export const SliceTool = defineComponent({
  props: {
    adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true },
    onClose: Function as PropType<() => void>
  },
  setup(props) {
    const page = () => props.adapter.editor.graph.getNode(props.adapter.editor.state.currentPageId)
    const add = () => {
      const current = page()
      if (!current) return
      const regions = parseSliceRegions(current)
      const next = addSliceRegion(regions, { name: `Slice ${regions.length + 1}`, x: 0, y: 0, width: 100, height: 100, scale: 1, format: "PNG", nodeIds: [...props.adapter.editor.state.selectedIds] })
      props.adapter.setSliceRegions(current.id, next)
    }
    return () => {
      void props.adapter.ui.version
      const regions = parseSliceRegions(page())
      return h("section", { class: "slice-tool", "aria-label": "切片" }, [
        h("div", { class: "drawer-heading" }, [h("h3", "切片"), props.onClose ? h("button", { type: "button", "aria-label": "关闭切片", onClick: props.onClose }, "×") : null]),
        h("button", { type: "button", onClick: add }, "新增切片"),
        ...regions.map((region) => h("div", { class: "drawer-list-row", key: region.id }, [h("span", region.name), h("button", { type: "button", onClick: () => props.adapter.removeSliceRegion(region.id) }, "×")]))
      ])
    }
  }
})
