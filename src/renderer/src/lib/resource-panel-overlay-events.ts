import { create } from "zustand"
import type { OpenResourcePreviewRequest } from "./resource-preview-events"

export type ResourcePanelOverlayMode = "preview" | "git" | "browser"

/** Inline text preview (e.g. a remote requirement document without a workspace file). */
export interface ResourcePanelInlinePreview {
  title: string
  content: string
  error?: string
}

export interface ResourcePanelOverlayOpenOptions {
  ownerThreadId?: string
  /** Optional URL that the built-in browser should open when the overlay shows. */
  browserUrl?: string
  /** Optional inline text rendered by the preview module instead of a file. */
  inlinePreview?: ResourcePanelInlinePreview
  /** Workspace file rendered through the paged file preview pipeline. */
  filePreview?: OpenResourcePreviewRequest
}

export interface ResourcePanelOverlayOpenDetail {
  mode: ResourcePanelOverlayMode
  ownerThreadId?: string
  browserUrl?: string
  inlinePreview?: ResourcePanelInlinePreview
  filePreview?: OpenResourcePreviewRequest
}

let browserNavigationSequence = 0
type BrowserNavigation = { id: number; threadId: string; url: string }
export const useStandardBrowserNavigation = create<{ pending: BrowserNavigation | null }>(() => ({ pending: null }))

export function requestStandardBrowserNavigation(threadId: string, url: string): void {
  useStandardBrowserNavigation.setState({ pending: { id: ++browserNavigationSequence, threadId, url } })
}

export function consumeStandardBrowserNavigation(id: number): void {
  if (useStandardBrowserNavigation.getState().pending?.id === id) {
    useStandardBrowserNavigation.setState({ pending: null })
  }
}

const RESOURCE_PANEL_OVERLAY_OPEN_EVENT = "resource-panel-overlay:open"
const RESOURCE_PANEL_OVERLAY_CLOSE_EVENT = "resource-panel-overlay:close"
const RESOURCE_PANEL_BROWSER_DESTROY_EVENT = "resource-panel-overlay:destroy-browser"

export function closeResourcePanelOverlay(mode?: ResourcePanelOverlayMode): void {
  window.dispatchEvent(new CustomEvent(RESOURCE_PANEL_OVERLAY_CLOSE_EVENT, { detail: mode }))
}

export function onCloseResourcePanelOverlay(
  callback: (mode?: ResourcePanelOverlayMode) => void
): () => void {
  const listener = (event: Event) =>
    callback((event as CustomEvent<ResourcePanelOverlayMode | undefined>).detail)
  window.addEventListener(RESOURCE_PANEL_OVERLAY_CLOSE_EVENT, listener)
  return () => window.removeEventListener(RESOURCE_PANEL_OVERLAY_CLOSE_EVENT, listener)
}

/**
 * Close the product-mode Browser panel and dispose its native browser session.
 * The overlay owning the panel decides whether it is currently open, so callers
 * cannot accidentally tear down a Browser panel hosted by another surface.
 */
export function destroyOpenBrowserResourcePanel(): void {
  window.dispatchEvent(new Event(RESOURCE_PANEL_BROWSER_DESTROY_EVENT))
}

export function onDestroyOpenBrowserResourcePanel(callback: () => void): () => void {
  window.addEventListener(RESOURCE_PANEL_BROWSER_DESTROY_EVENT, callback)
  return () => window.removeEventListener(RESOURCE_PANEL_BROWSER_DESTROY_EVENT, callback)
}

export function openResourcePanelOverlay(
  mode: ResourcePanelOverlayMode,
  options?: ResourcePanelOverlayOpenOptions
): boolean {
  const detail: ResourcePanelOverlayOpenDetail = {
    mode,
    ...(options?.ownerThreadId ? { ownerThreadId: options.ownerThreadId } : {}),
    ...(options?.browserUrl ? { browserUrl: options.browserUrl } : {}),
    ...(options?.inlinePreview ? { inlinePreview: options.inlinePreview } : {}),
    ...(options?.filePreview ? { filePreview: options.filePreview } : {})
  }
  return !window.dispatchEvent(
    new CustomEvent<ResourcePanelOverlayOpenDetail>(RESOURCE_PANEL_OVERLAY_OPEN_EVENT, {
      detail,
      cancelable: true
    })
  )
}

export function onOpenResourcePanelOverlay(
  callback: (detail: ResourcePanelOverlayOpenDetail) => boolean | void
): () => void {
  const handleOpen = (event: Event): void => {
    const detail = (event as CustomEvent<ResourcePanelOverlayOpenDetail>).detail
    if (!detail) return
    const mode = detail.mode
    if ((mode === "preview" || mode === "git" || mode === "browser") && callback(detail) === true) event.preventDefault()
  }
  window.addEventListener(RESOURCE_PANEL_OVERLAY_OPEN_EVENT, handleOpen)
  return () => window.removeEventListener(RESOURCE_PANEL_OVERLAY_OPEN_EVENT, handleOpen)
}
