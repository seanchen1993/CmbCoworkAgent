import { useCallback, useEffect, useRef, useState } from "react"
import { Copy, FileText } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

export function SystemPromptPreviewButton({
  threadId,
  design = false
}: {
  threadId?: string | null
  design?: boolean
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [prompt, setPrompt] = useState<string | null>(null)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)
  const requestVersion = useRef(0)

  const loadPreview = useCallback(async () => {
    if (!threadId || loading) return
    const version = ++requestVersion.current
    setLoading(true)
    try {
      const preview = design
        ? await window.api.design.sessions.getSystemPromptPreview?.(threadId)
        : await window.api.agent.getSystemPromptPreview(threadId)
      if (version !== requestVersion.current) return
      setPrompt(preview?.prompt ?? null)
      setUpdatedAt(preview?.updatedAt ?? null)
    } catch {
      if (version === requestVersion.current) {
        setPrompt(null)
        setUpdatedAt(null)
      }
    } finally {
      if (version === requestVersion.current) setLoading(false)
    }
  }, [design, loading, threadId])

  useEffect(() => {
    setOpen(false)
    setPrompt(null)
    setUpdatedAt(null)
    setLoading(false)
    return () => {
      requestVersion.current++
    }
  }, [design, threadId])

  if (!threadId) return null

  const updatedAtLabel = updatedAt ? new Date(updatedAt).toLocaleString() : "暂无"

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (nextOpen) void loadPreview()
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          title="系统提示词预览"
          aria-label="系统提示词预览"
        >
          <FileText className="size-3.5" />
          <span>系统提示词预览</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        className="w-[420px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border-border bg-popover p-0 shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
          <span>{loading ? "加载中..." : `更新时间：${updatedAtLabel}`}</span>
          <button
            type="button"
            disabled={loading || !prompt}
            onClick={() => void navigator.clipboard.writeText(prompt || "").catch(() => {})}
            className="rounded p-1 hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-50"
            title="复制系统提示词"
            aria-label="复制系统提示词"
          >
            <Copy className="size-3.5" />
          </button>
        </div>
        <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[11px] leading-5 text-popover-foreground">
          {prompt || "暂无系统提示词；请先运行一次当前会话。"}
        </pre>
      </PopoverContent>
    </Popover>
  )
}
