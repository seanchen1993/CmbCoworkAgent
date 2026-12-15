import { Copy } from "lucide-react"
import { toast } from "sonner"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export function CopyIdButton({
  value,
  label,
  children,
  className
}: {
  value: string
  label: string
  children?: React.ReactNode
  className?: string
}): React.JSX.Element {
  const handleCopy = async (event: React.MouseEvent): Promise<void> => {
    // 这些按钮嵌在可点击的卡片里，不拦住会顺手切换选中项。
    event.stopPropagation()
    try {
      await navigator.clipboard.writeText(value)
      toast.success(`已复制${label}`)
    } catch {
      toast.error("复制失败")
    }
  }
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className={cn(
              "shrink-0 text-muted-foreground/60 transition-colors hover:text-foreground",
              className
            )}
            onClick={(event) => void handleCopy(event)}
            aria-label={`复制${label}`}
          >
            {children}
            <Copy className="size-3" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">
          <span className="font-mono text-[10px]">{value}</span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

export function CommitShaButton({ sha }: { sha: string }): React.JSX.Element {
  return (
    <CopyIdButton
      value={sha}
      label="Commit SHA"
      className="inline-flex items-center gap-1 rounded px-1 py-0.5 align-middle font-mono text-[11px] text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
    >
      {sha.slice(0, 12)}
    </CopyIdButton>
  )
}
