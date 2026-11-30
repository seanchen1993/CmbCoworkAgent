/** The active viewer owns its DOM. An inactive preview keeps only its scroll coordinates. */
export interface PreviewScrollPosition {
  top: number
  left: number
}

export function restorePreviewScrollPosition(
  viewport: HTMLElement | null,
  position?: PreviewScrollPosition,
  { axis, deferHorizontal }: {
    axis?: "horizontal" | "vertical"
    deferHorizontal?: (restore: () => void) => void
  } = {}
): (() => void) | undefined {
  if (!viewport || !position) return
  const left = position.left
  let waitingForRows = false
  const save = () => {
    if (axis !== "horizontal") position.top = viewport.scrollTop
    if (axis !== "vertical" && !waitingForRows) position.left = viewport.scrollLeft
  }
  if (axis !== "horizontal") viewport.scrollTop = position.top
  if (axis !== "vertical") viewport.scrollLeft = left
  if (axis !== "vertical" && deferHorizontal && viewport.scrollLeft !== left) {
    // Virtual rows at the restored vertical position may be wider than the first mounted rows.
    waitingForRows = true
    deferHorizontal(() => {
      waitingForRows = false
      viewport.scrollLeft = left
      save()
    })
  }
  viewport.addEventListener("scroll", save, { passive: true })
  return () => {
    viewport.removeEventListener("scroll", save)
    if (viewport.isConnected) save()
  }
}
