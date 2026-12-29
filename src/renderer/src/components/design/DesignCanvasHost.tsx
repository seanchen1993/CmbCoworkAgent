import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type {
  CanvasAttachment,
  CanvasAvailabilityStatus,
  CanvasBounds
} from "../../../../shared/design-canvas"
import {
  isDesignCanvasOccluded,
  observeDesignCanvasOcclusion
} from "@/lib/design-canvas-visibility"
import { getDesignSessionClient } from "./session-client"
import { useCanvasPreview } from "./use-canvas-preview"
import { createCanvasThemeSnapshot } from "@/lib/design-canvas-theme"
import { getThemePreference, subscribeThemePreference } from "@/lib/theme-preference"
import { getThemeDefinition } from "@/lib/theme-registry"
import { VectorPreviewPlayer } from "./VectorPreviewPlayer"
import { CanvasPluginSurfaceChrome } from "./CanvasPluginSurfaceChrome"
import type { CanvasPluginViewState } from "../../../../shared/design-canvas-plugin"

function designCanvasBounds(
  rect: Pick<DOMRect, "x" | "y" | "width" | "height">,
  zoom: number
): CanvasBounds {
  return {
    x: Math.round(rect.x * zoom),
    y: Math.round(rect.y * zoom),
    width: Math.round(rect.width * zoom),
    height: Math.round(rect.height * zoom)
  }
}

export function DesignCanvasHost({
  sessionId,
  previewRevision,
  revision,
  running,
  onImageSelection,
  onReadyChange,
  active,
  mode = "editor",
  onModeChange
}: {
  sessionId: string
  previewRevision?: number
  revision?: number
  running?: boolean
  onImageSelection?: (sessionId: string | null) => void
  onReadyChange?: (sessionId: string | null) => void
  active: boolean
  mode?: "editor" | "preview"
  onModeChange?: (mode: "editor" | "preview") => void
}) {
  const element = useRef<HTMLDivElement>(null)
  const contentRow = useRef<HTMLDivElement>(null)
  const pluginSlot = useRef<HTMLDivElement>(null)
  const surfaceHostIdRef = useRef<string | undefined>(undefined)
  const leaseRef = useRef<CanvasAttachment | undefined>(undefined)
  const detachPromiseRef = useRef<Promise<void> | null>(null)
  const [availability, setAvailability] = useState<CanvasAvailabilityStatus | null>(null)
  const [message, setMessage] = useState("")
  const [occluded, setOccluded] = useState(false)
  const [recovering, setRecovering] = useState(false)
  const [retry, setRetry] = useState(0)
  const [detached, setDetached] = useState(mode === "editor")
  const [pluginViews, setPluginViews] = useState<CanvasPluginViewState[]>([])
  const [surfaceContainerWidth, setSurfaceContainerWidth] = useState(0)
  const preview = useCanvasPreview(sessionId, previewRevision)
  const editorActive = active && mode === "editor"
  const activePluginView = pluginViews.find((view) => view.active && view.requestedVisible && !view.closed)

  useEffect(() => {
    const plugins = window.api.designCanvasPlugins
    if (!plugins) return
    let canceled = false
    const hostId = `design-canvas-host-${Date.now()}-${Math.random().toString(36).slice(2)}`
    surfaceHostIdRef.current = hostId
    const stopState = plugins.onViewState?.((next) => {
      if (canceled) return
      setPluginViews((current) => {
        if (next.closed) return current.filter((view) => view.pluginId !== next.pluginId)
        const without = current.filter((view) => view.pluginId !== next.pluginId)
        return [...without, next]
      })
    })
    const registration = plugins.registerSurfaceHost?.(true, hostId)
    void registration?.then(() => plugins.listViews?.())
      .then((views) => { if (!canceled && views) setPluginViews(views) })
      .catch(() => undefined)
    return () => {
      canceled = true
      stopState?.()
      void Promise.resolve(plugins.setSurfaceVisibility?.(false, hostId))
        .then(() => plugins.disposeForCanvas?.(hostId))
        .then(() => plugins.registerSurfaceHost?.(false, hostId))
        .catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    const plugins = window.api.designCanvasPlugins
    if (!plugins) return
    void Promise.resolve(plugins.setSurfaceVisibility?.(editorActive, surfaceHostIdRef.current)).catch(() => undefined)
  }, [editorActive])

  useLayoutEffect(() => {
    const row = contentRow.current
    if (!row) return
    const updateWidth = () => setSurfaceContainerWidth(row.getBoundingClientRect().width)
    const observer = new ResizeObserver(updateWidth)
    observer.observe(row)
    updateWidth()
    return () => observer.disconnect()
  }, [mode])

  useLayoutEffect(() => {
    const plugins = window.api.designCanvasPlugins
    const row = contentRow.current
    const slot = pluginSlot.current
    if (!plugins || !row || !slot || !activePluginView || !editorActive || surfaceContainerWidth <= 0) return
    let frame = 0
    const syncBounds = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const rect = slot.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return
        void Promise.resolve(plugins.setSurfaceBounds?.(activePluginView.pluginId, {
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height
        }, surfaceHostIdRef.current)).catch(() => undefined)
      })
    }
    const observer = new ResizeObserver(syncBounds)
    observer.observe(row)
    observer.observe(slot)
    syncBounds()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [activePluginView?.pluginId, activePluginView?.requestedWidth, editorActive, surfaceContainerWidth])

  useLayoutEffect(() => {
    window.api.designCanvasPlugins?.setModalVisibility?.(occluded)
  }, [occluded])

  const enterPreview = async () => {
    try {
      await getDesignSessionClient().flushCanvas(sessionId)
    } catch (error) {
      setMessage(`编辑尚未保存：${String(error)}`)
      return
    }
    setDetached(false)
    onModeChange?.("preview")
  }

  useLayoutEffect(() => {
    const attachment = getDesignSessionClient().getCanvasAttachment(sessionId)
    if (editorActive && attachment) void window.api.design.canvas.refresh?.(attachment).catch(() => undefined)
  }, [editorActive, sessionId, revision, running])

  useLayoutEffect(() => {
    if (!editorActive) {
      if (!leaseRef.current && !detachPromiseRef.current) setDetached(true)
      return
    }
    setDetached(false)
    const target = element.current
    const api = window.api.design.canvas
    if (!editorActive || !target || !api) return
    const client = getDesignSessionClient()
    let canceled = false
    let lease: CanvasAttachment | undefined
    let themeSequence = 0
    let sequence = 0
    let last = ""
    let pending = ""
    let retryAt = 0
    let raf = 0
    let blocked = false
    const readTheme = () => createCanvasThemeSnapshot(getThemeDefinition(getThemePreference()))
    const initialTheme = readTheme()
    let lastTheme = JSON.stringify(initialTheme)
    let themeSync: Promise<void> | undefined
    let canShow = false
    const syncTheme = () => {
      if (themeSync) return themeSync
      const current = lease
      if (!current || canceled) return Promise.resolve()
      themeSync = (async () => {
        while (!canceled) {
          const theme = readTheme()
          const signature = JSON.stringify(theme)
          if (signature === lastTheme) return
          const result = await api.setTheme({ ...current, sequence: ++themeSequence, theme })
          if (!result.applied) return
          lastTheme = signature
        }
      })().finally(() => { themeSync = undefined })
      return themeSync
    }
    const read = () => designCanvasBounds(target.getBoundingClientRect(), 1)
    const sync = () => {
      if (canceled) return
      const next = isDesignCanvasOccluded(contentRow.current?.getBoundingClientRect() ?? target.getBoundingClientRect())
      if (blocked !== next) { blocked = next; setOccluded(next) }
      const bounds = read()
      const visible =
        canShow &&
        !blocked &&
        !document.hidden &&
        bounds.width > 0 &&
        bounds.height > 0 &&
        target.getClientRects().length > 0 &&
        !target.closest("[hidden], [inert], [aria-hidden=true]") &&
        getComputedStyle(target).visibility !== "hidden"
      const signature = JSON.stringify({ bounds, visible })
      if (lease && (signature !== last || pending) && pending !== signature && performance.now() >= retryAt) {
        const seq = ++sequence
        pending = signature
        void api.setViewport({ ...lease, viewportSeq: seq, bounds, visible })
          .then((result) => {
            if (canceled || sequence !== seq) return
            if (result?.applied === true) last = signature
            else { last = ""; retryAt = performance.now() + 100 }
          })
          .catch(() => {
            if (canceled || sequence !== seq) return
            last = ""
            retryAt = performance.now() + 100
          })
          .finally(() => { if (sequence === seq) pending = "" })
      }
    }
    // Sample position as well as size, since sibling layout can move the pane without resizing it.
    const tick = () => {
      sync()
      raf = requestAnimationFrame(tick)
    }
    const observer = new ResizeObserver(sync)
    observer.observe(target)
    const stopOcclusion = observeDesignCanvasOcclusion(sync)
    const stopTheme = subscribeThemePreference(() => {
      void syncTheme().catch(() => undefined)
    })
    const stopStatus = api.onStatus((event) => {
      if (canceled || event.attachmentId !== lease?.attachmentId) return
      if (event.status === "image-selection") onImageSelection?.(event.canReplaceImage ? sessionId : null)
      else if (event.status === "recovering") {
        onImageSelection?.(null)
        onReadyChange?.(null)
        setRecovering(true)
        setMessage("正在恢复画布…")
      } else if (event.status === "committed") {
        onReadyChange?.(sessionId)
        setRecovering(false)
        setMessage("")
      }
      else if (event.status === "error" || event.status === "unavailable")
        setMessage(event.message ?? "画布不可用")
      if (event.status === "unavailable") {
        onReadyChange?.(null)
        setRecovering(false)
        setAvailability({ status: "unavailable", message: event.message ?? "画布不可用" })
      }
    })
    setAvailability(null)
    setMessage("")
    setRecovering(false)
    const attach = api.attach({ sessionId, bounds: read(), viewportSeq: sequence, theme: initialTheme })
    void attach
      .then(async (result) => {
        if (result.status === "ready") {
          lease = { sessionId, attachmentId: result.attachmentId }
          leaseRef.current = lease
          if (canceled) {
            leaseRef.current = undefined
            return api.detach(lease)
          }
          await syncTheme().catch(() => undefined)
          if (canceled) return
          client.setCanvasAttachment(lease)
          onReadyChange?.(sessionId)
          canShow = true
          void api.refresh?.(lease).catch(() => undefined)
        }
        if (!canceled) {
          setAvailability(result)
          sync()
        }
        return undefined
      })
      .catch((error) => {
        if (!canceled) setAvailability({ status: "unavailable", message: String(error) })
      })
    raf = requestAnimationFrame(tick)
    document.addEventListener("visibilitychange", sync)
    return () => {
      canceled = true
      cancelAnimationFrame(raf)
      observer.disconnect()
      stopOcclusion()
      stopTheme()
      stopStatus()
      onImageSelection?.(null)
      onReadyChange?.(null)
      document.removeEventListener("visibilitychange", sync)
      if (lease) {
        const current = lease
        leaseRef.current = undefined
        client.clearCanvasAttachment(current)
        const detachPromise = api
          .setViewport({ ...current, viewportSeq: ++sequence, bounds: read(), visible: false })
          .catch(() => undefined)
          .then(() => api.detach(current).catch(() => undefined))
          .then(() => setDetached(true))
        detachPromiseRef.current = detachPromise
        void detachPromise.finally(() => {
          if (detachPromiseRef.current === detachPromise) detachPromiseRef.current = null
        })
      } else if (!detachPromiseRef.current) setDetached(true)
    }
  }, [editorActive, sessionId, retry, onImageSelection, onReadyChange])

  const ready = availability?.status === "ready"
  const showBanner = ready && !recovering && !occluded && Boolean(message)
  const status = message || (!ready
    ? availability?.message || "正在打开画布…"
    : !preview ? revision === 0 ? "空白画布" : "画布预览正在准备" : "")
  if (mode === "preview") return (
    <div style={{ display: "flex", flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
      {!detached ? <div className="design-chrome-canvas-status" role="status">正在切换到预览…</div> : (
        <VectorPreviewPlayer
          sessionId={sessionId}
          revision={revision}
          running={running}
          fallbackPreview={preview}
          onClose={() => onModeChange?.("editor")}
        />
      )}
    </div>
  )
  return (
    <div style={{ display: "flex", flex: 1, flexDirection: "column", minWidth: 0, minHeight: 0 }}>
      {onModeChange && <div className="design-vector-editor-toolbar"><button type="button" onClick={() => void enterPreview()}>预览</button></div>}
      {showBanner && <div className="design-chrome-canvas-banner" role="status">{message}</div>}
      <div ref={contentRow} className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div ref={element} data-testid="design-canvas-host" data-occluded={occluded}
            className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden design-chrome-canvas-preview"
            style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
            {preview && (
              <img className="absolute inset-0 h-full w-full object-contain" src={preview} alt="画布预览" />
            )}
            {status && (!ready || occluded || recovering) && (
              <div className="design-chrome-canvas-status" role="status">
                {status}
                {availability?.status === "unavailable" && (
                  <button type="button" className="design-chrome-control"
                    onClick={() => setRetry((value) => value + 1)}>
                    重试
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
        {editorActive && activePluginView && (
          <div
            className="flex min-h-0 min-w-0 flex-col border-l bg-background"
            style={{
              width: (() => {
                const containerWidth = surfaceContainerWidth
                const minWidth = 280
                if (containerWidth <= 0) return Math.max(minWidth, activePluginView.requestedWidth ?? 360)
                const maxWidth = Math.min(720, Math.floor(containerWidth * 0.65), Math.max(200, containerWidth - 320))
                return Math.min(Math.max(minWidth, activePluginView.requestedWidth ?? 360), Math.max(minWidth, maxWidth || minWidth))
              })(),
              flex: "0 0 auto"
            }}
          >
            <CanvasPluginSurfaceChrome pluginId={activePluginView.pluginId} name={activePluginView.name} />
            <div ref={pluginSlot} className="flex min-h-0 flex-1" data-canvas-plugin-surface-slot="true" />
          </div>
        )}
      </div>
    </div>
  )
}
