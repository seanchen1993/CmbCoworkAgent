import { X, FileCode, FileText, FileJson, File } from "lucide-react"
import { cn } from "@/lib/utils"
import { useAppStore } from "@/lib/store"
import {
  useThreadActions,
  useThreadStateSelector,
  type OpenFile
} from "@/lib/thread-context"

interface TabBarProps {
  className?: string
  threadId?: string
}

export function TabBar({
  className,
  threadId: propThreadId
}: TabBarProps): React.JSX.Element | null {
  const currentThreadId = useAppStore((state) => state.currentThreadId)
  const threadId = propThreadId ?? currentThreadId
  const openFiles = useThreadStateSelector(threadId, (state) => state.openFiles) ?? []
  const activeTab = useThreadStateSelector(threadId, (state) => state.activeTab)
  const threadActions = useThreadActions(threadId)

  if (!threadId || !threadActions) {
    return null
  }

  const { setActiveTab, closeFile } = threadActions

  return (
    <div
      className={cn(
        "flex items-center h-9 border-b border-border bg-sidebar overflow-x-auto scrollbar-hide",
        className
      )}
    >
      {/* File Tabs */}
      {openFiles.map((file) => (
        <FileTab
          key={file.path}
          file={file}
          isActive={activeTab === file.path}
          onSelect={() => setActiveTab(file.path)}
          onClose={() => closeFile(file.path)}
        />
      ))}

      {/* Spacer to fill remaining space */}
      <div className="flex-1 min-w-0" />
    </div>
  )
}

interface FileTabProps {
  file: OpenFile
  isActive: boolean
  onSelect: () => void
  onClose: (tab: HTMLElement) => void
  current?: "page"
}

export function FileTab({ file, isActive, onSelect, onClose, current }: FileTabProps): React.JSX.Element {
  const handleClose = (e: React.MouseEvent<HTMLButtonElement>): void => {
    e.stopPropagation()
    onClose(e.currentTarget.parentElement!)
  }

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>): void => {
    // Middle click to close
    if (e.button === 1) {
      e.preventDefault()
      onClose(e.currentTarget)
    }
  }

  return (
    <div
      onMouseDown={handleMouseDown}
      className={cn(
        "group flex items-center gap-2 px-3 h-full text-sm transition-colors shrink-0 border-r border-border max-w-[200px]",
        isActive
          ? "bg-background text-foreground border-b-2 border-b-primary"
          : "text-muted-foreground hover:text-foreground hover:bg-background-interactive"
      )}
      title={file.path}
    >
      <button
        type="button"
        aria-current={current}
        onClick={onSelect}
        className="flex h-full min-w-0 flex-1 items-center gap-2 text-left"
      >
        <FileIcon name={file.name} />
        <span className="truncate">{file.name}</span>
      </button>
      <button
        type="button"
        onClick={handleClose}
        aria-label={`关闭 ${file.name}`}
        className={cn(
          "size-4 flex items-center justify-center rounded-sm hover:bg-background-interactive transition-colors",
          isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100"
        )}
      >
        <X className="size-3" />
      </button>
    </div>
  )
}

function FileIcon({ name }: { name: string }): React.JSX.Element {
  const ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() : ""

  switch (ext) {
    case "ts":
    case "tsx":
    case "js":
    case "jsx":
    case "py":
    case "css":
    case "scss":
    case "html":
      return <FileCode className="size-3.5 text-blue-400 shrink-0" />
    case "json":
      return <FileJson className="size-3.5 text-yellow-500 shrink-0" />
    case "md":
    case "mdx":
    case "txt":
      return <FileText className="size-3.5 text-muted-foreground shrink-0" />
    default:
      return <File className="size-3.5 text-muted-foreground shrink-0" />
  }
}
