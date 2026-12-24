import { useState } from "react"
import { useRef, type CSSProperties } from "react"
import { ChevronDown, Paperclip } from "lucide-react"
import { hasOpenModalDialog } from "@/lib/modal-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"

interface DesignAttachmentMenuProps {
  mode?: "html" | "vector"
  onImportFig?: () => void
  attachmentLoading: boolean
  onCanvasImages?: () => void
  importDisabled: boolean
  showContextActions: boolean
  onAssociateTemplate?: () => void
  templateDisabled?: boolean
  onPageAssets: () => void
  onReferenceImage: () => void
  pageAssetsDisabled: boolean
  onUploadFile: () => void
  onImportPrototypeZip: () => void
  onImportUrl: () => void
  onImportHtml: () => void
  onAttachCode: () => void
}

const buttonStyle: CSSProperties = {
  height: 30,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 5,
  padding: "0 6px",
  background: "none",
  border: "none",
  borderRadius: 6,
  color: "var(--muted-foreground)",
  fontFamily: "inherit",
  fontSize: 12,
  whiteSpace: "nowrap",
  cursor: "pointer"
}

export function DesignAttachmentMenu({
  mode = "html", onImportFig,
  attachmentLoading,
  onCanvasImages,
  importDisabled,
  showContextActions,
  onAssociateTemplate,
  templateDisabled,
  onUploadFile,
  onPageAssets,
  onReferenceImage,
  pageAssetsDisabled,
  onImportPrototypeZip,
  onImportUrl,
  onImportHtml,
  onAttachCode
}: DesignAttachmentMenuProps) {
  const actionAfterCloseRef = useRef<(() => void) | null>(null)
  const selectAfterClose = (action: () => void) => () => {
    actionAfterCloseRef.current = action
  }

  const [nativeMenuOpen, setNativeMenuOpen] = useState(false)
  return (
    <div
      role="group"
      aria-label="上传文件与更多选择"
      style={{ display: "inline-flex", alignItems: "center" }}
    >
      <button
        type="button"
        aria-label="上传文件"
        title="附加文档，单次最多选 3 个文件"
        disabled={attachmentLoading}
        onClick={onUploadFile}
        style={{ ...buttonStyle, opacity: attachmentLoading ? 0.5 : 1 }}
      >
        {attachmentLoading ? "⏳" : <Paperclip size={15} />}
        上传文件
      </button>
      <DropdownMenu modal={false} open={nativeMenuOpen} onOpenChange={setNativeMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="更多上传选项"
            title="更多选择"
            style={{ ...buttonStyle, padding: "0 3px" }}
          >
            <ChevronDown size={13} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          data-cmb-canvas-popover
          side="top"
          align="start"
          className="w-56"
          onCloseAutoFocus={(event) => {
            const action = actionAfterCloseRef.current
            actionAfterCloseRef.current = null
            if (action) {
              // Finish closing before opening a native picker. Restoring focus to
              // the trigger afterward can take focus from the picker on Windows.
              event.preventDefault()
              action()
              return
            }
            if (hasOpenModalDialog()) event.preventDefault()
          }}
        >
          {onCanvasImages ? (
            <DropdownMenuItem
              disabled={attachmentLoading || importDisabled}
              onSelect={selectAfterClose(onCanvasImages)}
            >
              画布图片（供 AI 插入）
            </DropdownMenuItem>
          ) : mode === "html" && (
            <>
              <DropdownMenuItem
                disabled={pageAssetsDisabled || attachmentLoading}
                onSelect={selectAfterClose(onPageAssets)}
              >
                页面图片（插入 / 替换）
              </DropdownMenuItem>
              {pageAssetsDisabled && (
                <div className="px-2 py-1 text-xs text-muted-foreground">
                  先生成或导入页面，再添加页面图片
                </div>
              )}
            </>
          )}
          <DropdownMenuItem
            disabled={attachmentLoading}
            onSelect={selectAfterClose(onReferenceImage)}
          >
            参考截图（视觉参考）
          </DropdownMenuItem>
          {!onCanvasImages && (
            <>
              <DropdownMenuSeparator />
              {mode === "html" && onAssociateTemplate && (
                <>
                  <DropdownMenuItem disabled={templateDisabled} onSelect={onAssociateTemplate}>
                    <span aria-hidden="true">▣</span>关联页面模板
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              {onImportFig && <DropdownMenuItem disabled={importDisabled} onSelect={selectAfterClose(onImportFig)}>
                导入 Figma .fig
              </DropdownMenuItem>}
              <DropdownMenuItem
                disabled={importDisabled}
                onSelect={selectAfterClose(onImportPrototypeZip)}
              >
                <span aria-hidden="true">📦</span>导入 Pixso 到新画布
              </DropdownMenuItem>
              {showContextActions && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={importDisabled}
                    onSelect={selectAfterClose(onImportUrl)}
                  >
                    <span aria-hidden="true">🌐</span>从网页导入
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={importDisabled}
                    onSelect={selectAfterClose(onImportHtml)}
                  >
                    <span aria-hidden="true">📄</span>导入 HTML / ZIP
                  </DropdownMenuItem>
                  {mode === "html" && <DropdownMenuItem onSelect={onAttachCode}>
                    <span aria-hidden="true">🗂️</span>关联代码
                  </DropdownMenuItem>}
                </>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
