import { useRef, useState } from "react"

export function CanvasPluginSurfaceChrome({
  pluginId,
  name,
  onError
}: {
  pluginId: string
  name: string
  onError?: (error: unknown) => void
}) {
  const stopping = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const close = async () => {
    if (stopping.current) return
    stopping.current = true
    setBusy(true)
    try {
      setError("")
      await window.api.designCanvasPlugins?.stop(pluginId)
    } catch (error) {
      setError("关闭失败")
      onError?.(error)
    } finally {
      stopping.current = false
      setBusy(false)
    }
  }
  return (
    <div className="flex min-h-9 items-center justify-between gap-2 border-b bg-background px-2 text-xs" data-canvas-plugin-surface-chrome="true">
      <span className="min-w-0 truncate font-medium" title={error || name}>{error || name}</span>
      <button
        type="button"
        className="rounded px-2 py-1 text-sm leading-none hover:bg-muted disabled:cursor-wait disabled:opacity-50"
        aria-label={`关闭 ${name}`}
        title="关闭"
        disabled={busy}
        onClick={() => void close()}
      >
        ×
      </button>
    </div>
  )
}
