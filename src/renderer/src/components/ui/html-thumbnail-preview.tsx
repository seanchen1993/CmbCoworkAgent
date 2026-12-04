import { useCallback, useEffect, useRef, useState } from "react"
import { Eye, Loader2 } from "lucide-react"

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { openResourcePanelOverlay } from "@/lib/resource-panel-overlay-events"
import { resolveHtmlPreviewBrowserUrl } from "@/lib/html-preview-browser-url"

function HtmlThumbnailFrame({
  html,
  title,
  fit
}: {
  html: string
  title: string
  fit: "thumbnail" | "fill"
}) {
  const [loading, setLoading] = useState(true)
  const settleTimerRef = useRef<number | null>(null)

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current === null) return
    window.clearTimeout(settleTimerRef.current)
    settleTimerRef.current = null
  }, [])

  useEffect(() => clearSettleTimer, [clearSettleTimer])

  const handleLoad = () => {
    clearSettleTimer()
    // iframe load 只代表文档资源完成，不代表页面脚本已经完成首轮渲染。
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null
      setLoading(false)
    }, 500)
  }

  return (
    <>
      <iframe
        title={title}
        srcDoc={html}
        sandbox="allow-scripts"
        loading={fit === "fill" ? "eager" : "lazy"}
        tabIndex={-1}
        onLoad={handleLoad}
        onError={() => {
          clearSettleTimer()
          setLoading(false)
        }}
        className={cn(
          "block border-0 html-preview-light-canvas",
          fit === "fill"
            ? "pointer-events-auto h-full w-full overflow-y-auto"
            : "pointer-events-none h-[500%] w-[500%] origin-top-left scale-[0.2]"
        )}
      />
      {loading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/90 text-foreground backdrop-blur-[1px]">
          <div className="flex items-center gap-2 text-xs font-medium">
            <Loader2 className="size-4 animate-spin" />
            正在加载预览
          </div>
        </div>
      )}
    </>
  )
}

export function HtmlThumbnailPreview({
  html,
  title,
  browserUrl,
  browserWorkspacePath,
  onSelect,
  showBrowserPreview = true,
  fit = "thumbnail",
  className
}: {
  html: string
  title: string
  browserUrl: string
  browserWorkspacePath?: string | null
  onSelect?: () => void
  showBrowserPreview?: boolean
  fit?: "thumbnail" | "fill"
  className?: string
}): React.JSX.Element {
  const openInBrowser = (): void => {
    openResourcePanelOverlay("browser", {
      browserUrl: resolveHtmlPreviewBrowserUrl(browserUrl, browserWorkspacePath)
    })
  }

  return (
    <div className={cn("relative overflow-hidden bg-muted/20", className)}>
      <HtmlThumbnailFrame key={html} html={html} title={title} fit={fit} />
      {onSelect ? (
        <button
          type="button"
          className="absolute inset-0 z-10 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          aria-label={`选择${title}`}
          onClick={onSelect}
        />
      ) : null}
      {showBrowserPreview && (
        <TooltipProvider delayDuration={250}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={`放大查看${title}`}
                onClick={openInBrowser}
                className="absolute right-0 top-2 z-20 inline-flex h-8 w-10 cursor-pointer items-center justify-center rounded-l-full border border-r-0 border-primary/70 bg-primary text-primary-foreground shadow-md transition-colors duration-200 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-2"
              >
                <Eye className="size-4" strokeWidth={2.2} />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">点击可以放大预览完整页面效果</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
    </div>
  )
}
