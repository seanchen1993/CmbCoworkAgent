import type { Tool } from "@open-pencil/core"

export const canvasTextControl = "input, textarea, select, [contenteditable]:not([contenteditable='false'])"

// The managed app now binds V/H/Space through @open-pencil/vue's useEditorKeyboard.
// This small controller remains available for isolated tests and non-managed fallbacks.
export function createCanvasToolShortcuts(
  currentTool: () => Tool,
  setTool: (tool: Tool, options?: { held?: boolean }) => void,
  canUseKeys: () => boolean
) {
  let beforeSpace: Tool | undefined
  let spaceDown = false

  function chooseTool(tool: Tool) {
    beforeSpace = undefined
    setTool(tool)
  }

  function releaseSpace() {
    const restore = beforeSpace
    beforeSpace = undefined
    spaceDown = false
    if (restore && currentTool() === "HAND") setTool(restore, { held: true })
  }

  function keydown(event: KeyboardEvent) {
    const target = event.target
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
        !canUseKeys() || (typeof Element !== "undefined" && target instanceof Element &&
          target.closest(`${canvasTextControl}, button, [role="button"]`))) return false
    if (event.code === "Space") {
      if (!spaceDown && !event.repeat) {
        spaceDown = true
        const tool = currentTool()
        if (tool !== "HAND") {
          beforeSpace = tool
          setTool("HAND", { held: true })
        }
      }
      return spaceDown
    }
    const key = event.key.toLowerCase()
    if (key !== "v" && key !== "h") return false
    chooseTool(key === "v" ? "SELECT" : "HAND")
    return true
  }

  function keyup(event: KeyboardEvent) {
    if (event.code === "Space") releaseSpace()
  }

  return { chooseTool, keydown, keyup, releaseSpace }
}
