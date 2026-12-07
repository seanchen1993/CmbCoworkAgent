import { useState } from "react"
import { useDesignCanvasOcclusion } from "@/lib/design-canvas-visibility"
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
  attachmentLoading: boolean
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
  attachmentLoading,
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
  useDesignCanvasOcclusion(nativeMenuOpen)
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
          <DropdownMenuItem disabled={pageAssetsDisabled || attachmentLoading} onSelect={selectAfterClose(onPageAssets)}>
            页面图片（插入 / 替换）
          </DropdownMenuItem>
          {pageAssetsDisabled && <div className="px-2 py-1 text-xs text-muted-foreground">先生成或导入页面，再添加页面图片</div>}
          <DropdownMenuItem disabled={attachmentLoading} onSelect={selectAfterClose(onReferenceImage)}>
            参考截图（视觉参考）
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {onAssociateTemplate && (
            <>
              <DropdownMenuItem disabled={templateDisabled} onSelect={onAssociateTemplate}>
                <span aria-hidden="true">▣</span>关联页面模板
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem
            disabled={importDisabled}
            onSelect={selectAfterClose(onImportPrototypeZip)}
          >
            <span aria-hidden="true">📦</span>上传原型图压缩包
          </DropdownMenuItem>
          {showContextActions && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={importDisabled} onSelect={selectAfterClose(onImportUrl)}>
                <span aria-hidden="true">🌐</span>通过内置浏览器打开
              </DropdownMenuItem>
              <DropdownMenuItem disabled={importDisabled} onSelect={selectAfterClose(onImportHtml)}>
                <span aria-hidden="true">📄</span>导入 HTML / ZIP
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onAttachCode}>
                <span aria-hidden="true">🗂️</span>关联代码
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
