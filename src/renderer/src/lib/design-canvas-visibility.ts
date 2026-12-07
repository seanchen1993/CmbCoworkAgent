import { useLayoutEffect } from "react"

const tokens = new Set<symbol>()
const listeners = new Set<() => void>()
const OVERLAYS = [
  '[data-cmb-modal-dialog="true"]',
  "[data-cmb-native-overlay]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-radix-popper-content-wrapper]",
  '[data-state="open"][data-slot="sheet-content"]'
].join(",")

export function blockDesignCanvas(): () => void {
  const token = Symbol()
  tokens.add(token)
  for (const listener of listeners) listener()
  return () => {
    if (tokens.delete(token)) for (const listener of listeners) listener()
  }
}

export function useDesignCanvasOcclusion(open: boolean) {
  useLayoutEffect(() => (open ? blockDesignCanvas() : undefined), [open])
}

function rendered(element: HTMLElement) {
  if (element.closest("[hidden], [inert], [aria-hidden=true]") || !element.getClientRects().length)
    return false
  const style = getComputedStyle(element)
  return style.display !== "none" && style.visibility !== "hidden"
}

export function isDesignCanvasOccluded() {
  return (
    tokens.size > 0 ||
    Array.from(document.querySelectorAll<HTMLElement>(OVERLAYS)).some((element) => {
      if (!rendered(element)) return false
      return (
        element.dataset.state !== "closed" ||
        element
          .getAnimations({ subtree: true })
          .some((animation) => animation.playState === "running" || animation.pending)
      )
    })
  )
}

export function observeDesignCanvasOcclusion(listener: () => void) {
  const observer = new MutationObserver(listener)
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-state", "hidden", "aria-hidden", "inert", "style", "class"]
  })
  for (const event of ["animationend", "animationcancel", "transitionend", "transitioncancel"])
    document.addEventListener(event, listener, true)
  listeners.add(listener)
  return () => {
    observer.disconnect()
    listeners.delete(listener)
    for (const event of ["animationend", "animationcancel", "transitionend", "transitioncancel"])
      document.removeEventListener(event, listener, true)
  }
}
