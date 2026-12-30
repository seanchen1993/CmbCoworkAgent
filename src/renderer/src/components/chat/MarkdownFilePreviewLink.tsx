import type { ReactNode } from "react"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { openResourcePanelOverlay } from "@/lib/resource-panel-overlay-events"
import { emitOpenResourcePreview } from "@/lib/resource-preview-events"

export function MarkdownFilePreviewLink({
  href,
  previewPath,
  threadId,
  children
}: {
  href: string
  previewPath: string
  threadId: string
  children: ReactNode
}): React.JSX.Element {
  const link = (
    <a
      href={href}
      className="cursor-pointer font-medium transition-opacity hover:opacity-80"
      style={{ color: "var(--primary)", textDecoration: "none" }}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        event.nativeEvent.stopImmediatePropagation()
        try {
          // Let the overlay coordinator choose between the standard right panel
          // and the resource drawer. Updating the collapsed state directly here
          // can unmount the only request listener before it consumes this event.
          emitOpenResourcePreview({
            threadId,
            filePath: previewPath,
            workspacePathKind: "absolute"
          }, undefined, () => openResourcePanelOverlay("preview"))
        } catch (error) {
          console.error("[MarkdownFilePreviewLink] Failed to open file preview:", error)
        }
      }}
    >
      {children}
    </a>
  )

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>{link}</TooltipTrigger>
        <TooltipContent side="top" className="max-w-80 break-all text-xs">
          {previewPath}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
