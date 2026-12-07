import { useLayoutEffect, useRef, useState } from "react"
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
  active
}: {
  sessionId: string
  previewRevision?: number
  active: boolean
}) {
  const element = useRef<HTMLDivElement>(null)
  const [availability, setAvailability] = useState<CanvasAvailabilityStatus | null>(null)
  const [message, setMessage] = useState("")
  const [occluded, setOccluded] = useState(false)
  const [retry, setRetry] = useState(0)
  const preview = useCanvasPreview(sessionId, previewRevision)

  useLayoutEffect(() => {
    const target = element.current
    const api = window.api.design.canvas
    if (!active || !target || !api) return
    const client = getDesignSessionClient()
    let canceled = false
    let lease: CanvasAttachment | undefined
    let sequence = 0
    let last = ""
    let raf = 0
    let blocked = false
    const read = () => designCanvasBounds(target.getBoundingClientRect(), 1)
    const sync = () => {
      if (canceled) return
      const bounds = read()
      const visible =
        !blocked &&
        !document.hidden &&
        bounds.width > 0 &&
        bounds.height > 0 &&
        target.getClientRects().length > 0 &&
        !target.closest("[hidden], [inert], [aria-hidden=true]") &&
        getComputedStyle(target).visibility !== "hidden"
      const signature = JSON.stringify({ bounds, visible })
      if (lease && signature !== last) {
        last = signature
        void api
          .setViewport({ ...lease, viewportSeq: ++sequence, bounds, visible })
          .catch(() => undefined)
      }
    }
    // Sample position as well as size, since sibling layout can move the pane without resizing it.
    const tick = () => {
      sync()
      raf = requestAnimationFrame(tick)
    }
    const observer = new ResizeObserver(sync)
    observer.observe(target)
    const checkOcclusion = () => {
      const next = isDesignCanvasOccluded()
      if (blocked === next) return
      blocked = next
      setOccluded(blocked)
      sync()
    }
    const stopOcclusion = observeDesignCanvasOcclusion(checkOcclusion)
    checkOcclusion()
    const stopStatus = api.onStatus((event) => {
      if (canceled || event.attachmentId !== lease?.attachmentId) return
      if (event.status === "recovering") setMessage("正在恢复画布…")
      else if (event.status === "committed") setMessage("")
      else if (event.status === "error" || event.status === "unavailable")
        setMessage(event.message ?? "画布不可用")
      if (event.status === "unavailable")
        setAvailability({ status: "unavailable", message: event.message ?? "画布不可用" })
    })
    setAvailability(null)
    setMessage("")
    const attach = api.attach({ sessionId, bounds: read(), viewportSeq: sequence })
    void attach
      .then((result) => {
        if (result.status === "ready") {
          lease = { sessionId, attachmentId: result.attachmentId }
          if (canceled) return api.detach(lease)
          client.setCanvasAttachment(lease)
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
      stopStatus()
      document.removeEventListener("visibilitychange", sync)
      if (lease) {
        const current = lease
        client.clearCanvasAttachment(current)
        void api
          .setViewport({ ...current, viewportSeq: ++sequence, bounds: read(), visible: false })
          .finally(() => api.detach(current))
          .catch(() => undefined)
      }
    }
  }, [active, sessionId, retry])

  return (
    <div
      ref={element}
      data-testid="design-canvas-host"
      data-occluded={occluded}
      className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-background-secondary"
    >
      {preview && (
        <img
          className="absolute inset-0 h-full w-full object-contain"
          src={preview}
          alt="画布预览"
        />
      )}
      {availability?.status !== "ready" || occluded || message ? (
        <div
          className="relative max-w-md rounded-md bg-background px-4 py-3 text-sm text-muted-foreground"
          role="status"
        >
          {message ||
            (availability?.status === "ready"
              ? preview
                ? ""
                : "画布预览"
              : availability?.message || "正在打开画布…")}
          {availability?.status === "unavailable" && (
            <button
              type="button"
              className="ml-3 underline"
              onClick={() => setRetry((value) => value + 1)}
            >
              重试
            </button>
          )}
        </div>
      ) : null}
    </div>
  )
}
