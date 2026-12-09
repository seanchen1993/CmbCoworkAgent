import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react"

function findDropTarget(strip: HTMLElement, selector: string, x: number, y: number): HTMLElement | null {
  const hit = strip.ownerDocument.elementFromPoint(x, y)
  if (!hit || !strip.contains(hit)) return null
  const tab = hit.closest<HTMLElement>(selector)
  if (tab && strip.contains(tab)) return tab

  const viewport = strip.getBoundingClientRect()
  let nearest: HTMLElement | null = null
  let distance = Infinity
  for (const candidate of strip.querySelectorAll<HTMLElement>(selector)) {
    const bounds = candidate.getBoundingClientRect()
    const left = Math.max(viewport.left, bounds.left)
    const right = Math.min(viewport.right, bounds.right)
    if (left >= right) continue
    const offset = Math.abs(x - (left + right) / 2)
    if (offset < distance) {
      nearest = candidate
      distance = offset
    }
  }
  return nearest
}

export function usePanelTabReorder(
  stripRef: RefObject<HTMLElement | null>,
  tabIdAttribute: string,
  onReorder: (from: string, to: string) => void
) {
  const dragListeners = useRef<AbortController | null>(null)
  const draggedTab = useRef<string | null>(null)
  useEffect(() => () => dragListeners.current?.abort(), [])

  function startTabDrag(id: string, event: ReactPointerEvent<HTMLButtonElement>) {
    const strip = stripRef.current
    const selector = `[${tabIdAttribute}]`
    const tab = event.currentTarget.closest<HTMLElement>(selector)
    if (!strip || !tab || event.button !== 0 || event.pointerType !== "mouse" || !event.isPrimary) return
    dragListeners.current?.abort()
    draggedTab.current = null
    const controller = new AbortController()
    dragListeners.current = controller
    const { pointerId, clientX, clientY } = event
    const options = { capture: true, signal: controller.signal }
    let scrollTimer: number | undefined
    let scrollDirection = 0
    let mouseX = clientX
    let mouseY = clientY
    let dropTarget: HTMLElement | null = null
    const markDropTarget = (target: HTMLElement | null) => {
      if (dropTarget === target) return
      if (dropTarget) delete dropTarget.dataset.dropTarget
      dropTarget = target
      if (target) target.dataset.dropTarget = ""
    }
    const updateDropTarget = () => {
      const target = findDropTarget(strip, selector, mouseX, mouseY)
      markDropTarget(target === tab ? null : target)
    }
    const stopDrag = () => controller.abort()
    controller.signal.addEventListener("abort", () => {
      window.clearInterval(scrollTimer)
      delete tab.dataset.dragging
      markDropTarget(null)
      dragListeners.current = null
    }, { once: true })
    const trackDrag = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return
      mouseX = move.clientX
      mouseY = move.clientY
      if (draggedTab.current !== id) {
        if (Math.hypot(mouseX - clientX, mouseY - clientY) < 5) return
        draggedTab.current = id
        tab.dataset.dragging = ""
      }
      updateDropTarget()
      const { left, right, top, bottom, width } = strip.getBoundingClientRect()
      const edge = Math.min(24, width / 2)
      let direction = 0
      if (mouseY >= top && mouseY <= bottom && mouseX >= left && mouseX <= right) {
        if (mouseX < left + edge && strip.scrollLeft > 0) direction = -1
        else if (mouseX > right - edge && strip.scrollLeft < strip.scrollWidth - strip.clientWidth) direction = 1
      }
      if (direction === scrollDirection) return
      scrollDirection = direction
      window.clearInterval(scrollTimer)
      if (direction) {
        scrollTimer = window.setInterval(() => {
          const before = strip.scrollLeft
          strip.scrollLeft += direction * 16
          if (before === strip.scrollLeft) window.clearInterval(scrollTimer)
          else updateDropTarget()
        }, 16)
      }
    }
    window.addEventListener("pointermove", trackDrag, options)
    window.addEventListener("pointerup", up => {
      if (up.pointerId !== pointerId) return
      trackDrag(up)
      const to = dropTarget?.getAttribute(tabIdAttribute)
      stopDrag()
      if (up.button === 0 && to && to !== id) onReorder(id, to)
    }, options)
    window.addEventListener("pointercancel", cancel => { if (cancel.pointerId === pointerId) stopDrag() }, options)
    window.addEventListener("keydown", key => {
      if (key.key !== "Escape" || draggedTab.current !== id) return
      key.preventDefault()
      stopDrag()
    }, options)
    window.addEventListener("blur", stopDrag, { signal: controller.signal })
  }

  function consumeTabDragClick(id: string, detail: number): boolean {
    if (detail === 0 || draggedTab.current !== id) return false
    draggedTab.current = null
    return true
  }

  return { startTabDrag, consumeTabDragClick }
}
