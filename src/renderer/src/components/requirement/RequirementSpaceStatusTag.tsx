import { cn } from "@/lib/utils"

function requirementSpaceStatusClass(status: string): string {
  if (status === "审批通过")
    return "bg-status-nominal/10 text-status-nominal"
  if (status === "审批中")
    return "bg-status-warning/10 text-status-warning"
  if (status === "开发中") return "bg-status-info/10 text-status-info"
  if (status === "实施中")
    return "bg-primary/10 text-primary"
  return "bg-muted text-muted-foreground"
}

export function RequirementSpaceStatusTag({ status }: { status: string }): React.JSX.Element {
  return (
    <span
      className={cn(
        "shrink-0 rounded-md px-2 py-1 text-[10px] font-semibold",
        requirementSpaceStatusClass(status)
      )}
    >
      {status}
    </span>
  )
}
