import { useState } from "react"
import { ChevronDown, Folder, FolderOpen } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useThreadStateSelector } from "@/lib/thread-context"
import { cn } from "@/lib/utils"

/** Choose a parent only. The first valid send creates and binds the actual requirement directory. */
export function DraftWorkspacePicker({
  threadId,
  parent,
  preparing,
  onParentSelected
}: {
  threadId: string
  parent: string | null
  preparing: boolean
  onParentSelected: (path: string) => void
}) {
  const workspace = useThreadStateSelector(threadId, (state) => state.workspacePath)
  const path = workspace ?? parent
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const select = async () => {
    if (loading || preparing || workspace) return
    setLoading(true)
    try {
      const result = await window.api.requirements.selectWorkDir()
      if (!result.success) throw new Error(result.error || "选择工作区失败")
      if (result.workDir) {
        onParentSelected(result.workDir)
        setOpen(false)
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "选择工作区失败")
    } finally {
      setLoading(false)
    }
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          disabled={preparing}
          className={cn(
            "h-7 px-2 text-xs gap-1.5 max-w-[100px]",
            path ? "text-foreground" : "text-amber-500"
          )}
        >
          <Folder className="size-3.5" />
          <span className="max-w-[100px] truncate">
            {path?.split(/[\\/]/).filter(Boolean).pop() || "选择工作区"}
          </span>
          <ChevronDown className="size-3 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-3 space-y-3" align="start">
        <div className="text-xs font-medium text-muted-foreground">工作区文件夹</div>
        {path && (
          <div className="flex items-center gap-1 text-xs">
            <span className="min-w-0 flex-1 truncate" title={path}>
              {path}
            </span>
            <Button
              size="icon"
              variant="ghost"
              className="size-6"
              title="打开文件夹"
              onClick={() =>
                void window.electron.ipcRenderer.invoke("open-folder", path).catch(console.warn)
              }
            >
              <FolderOpen className="size-3.5" />
            </Button>
          </div>
        )}
        {!workspace ? (
          <>
            <p className="text-[11px] text-muted-foreground">
              发送消息时将在此目录创建独立的需求文件夹。
            </p>
            <Button
              variant="outline"
              size="sm"
              className="w-full h-8 text-xs"
              disabled={loading || preparing}
              onClick={() => void select()}
            >
              {loading ? "选择中..." : parent ? "更换工作区" : "选择工作区"}
            </Button>
          </>
        ) : (
          <p className="text-[11px] text-muted-foreground">草稿沿用已绑定的需求工作区。</p>
        )}
      </PopoverContent>
    </Popover>
  )
}
