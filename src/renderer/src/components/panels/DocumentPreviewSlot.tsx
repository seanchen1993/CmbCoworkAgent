import { X } from "lucide-react"
import { bindDocumentPanelTarget, closeDocumentPanel } from "@/lib/document-preview-panel"

export function DocumentPreviewSlot({ header = false }: { header?: boolean }) {
  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden bg-background-elevated"
      data-document-panel
    >
      {header && (
        <div className="flex h-10 shrink-0 items-center justify-between border-b px-3 text-sm font-medium">
          文件预览
          <button
            type="button"
            aria-label="关闭附件预览"
            onClick={closeDocumentPanel}
            className="rounded-md p-1 text-muted-foreground hover:bg-muted"
          >
            <X size={16} />
          </button>
        </div>
      )}
      <div ref={bindDocumentPanelTarget} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" />
    </div>
  )
}
