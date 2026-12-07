import { useEffect, useRef, useState } from "react"
import { Check, Circle } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

export const REQUIREMENT_SPACE_STATUS_LABELS: Record<string, string> = {
  CREATED: "已创建",
  IN_ANALYSIS: "分析中",
  TO_BE_SUPPLEMENTED: "待补充",
  TO_BE_REVIEWED: "待评审",
  IN_REVIEW: "评审中",
  REVIEWED: "评审通过",
  TO_BE_CHECKED: "待送审",
  CHECKING: "审批中",
  CHECKED_FAILURE: "审批不通过",
  CHECKED_SUCCESS: "审批通过",
  PROJECT_INITIATING: "立项中",
  PROJECT_REJECTED: "立项不通过",
  IN_OPERATION: "实施中",
  PARTIALLY_RELEASED: "部分上线",
  RELEASED: "已交付",
  COMPLETED: "已完成",
  ARCHIVED: "已归档",
  ABANDONED: "已删除",
  UNKNOWN: "未知",
  DEVELOPING: "开发中",
  CHECKING_SUCCESS: "审批通过"
}

const MAIN_FLOW = [
  "已创建", "分析中", "待评审", "评审中", "评审通过", "待送审",
  "审批中", "审批通过", "立项中", "实施中", "部分上线", "已交付", "已完成"
]
const OTHER_STATUSES = ["待补充", "审批不通过", "立项不通过", "开发中", "已归档", "已删除", "未知"]

function requirementSpaceStatusClass(status: string): string {
  if (status === "审批通过") return "bg-status-nominal/10 text-status-nominal"
  if (status === "审批中") return "bg-status-warning/10 text-status-warning"
  if (status === "开发中") return "bg-status-info/10 text-status-info"
  if (status === "实施中") return "bg-primary/10 text-primary"
  return "bg-muted text-muted-foreground"
}

export function RequirementSpaceStatusTag({ status }: { status: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearCloseTimer = (): void => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }
  const show = (): void => {
    clearCloseTimer()
    setOpen(true)
  }
  const hide = (): void => {
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => setOpen(false), 100)
  }
  useEffect(() => clearCloseTimer, [])

  const currentStep = MAIN_FLOW.indexOf(status)
  const renderStatus = (label: string, index: number, inFlow: boolean): React.JSX.Element => {
    const active = label === status
    const completed = inFlow && currentStep > index
    return (
      <div
        key={label}
        aria-current={active ? "step" : undefined}
        className={cn(
          "relative flex min-h-9 items-center gap-2 rounded-md px-2 py-1.5 text-xs",
          active ? "bg-primary/10 font-semibold text-primary" : "text-muted-foreground"
        )}
      >
        {inFlow && index < MAIN_FLOW.length - 1 ? (
          <span
            aria-hidden
            className={cn(
              "absolute left-[15px] top-[25px] h-[calc(100%-14px)] w-px bg-border",
              currentStep > index && "bg-primary"
            )}
          />
        ) : null}
        <span className={cn("relative z-10 flex size-3.5 shrink-0 items-center justify-center rounded-full bg-background-elevated", active && "bg-primary/10")}>
          {completed ? <Check className="size-3.5 text-primary" /> : <Circle className={cn("size-3.5", active && "fill-primary text-primary")} />}
        </span>
        <span>{label}</span>
        {active ? <span className="ml-auto text-[10px]">当前</span> : null}
      </div>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          onPointerEnter={show}
          onPointerLeave={hide}
          onFocus={show}
          onBlur={hide}
          aria-label={`需求空间状态：${status}，悬停查看全部状态`}
          className={cn("shrink-0 rounded-md px-2 py-1 text-[10px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring", requirementSpaceStatusClass(status))}
        >
          {status}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={6}
        className="z-[80] w-72 p-3"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={show}
        onPointerLeave={hide}
      >
        <div className="text-xs font-semibold text-foreground">需求空间3.0 状态流程</div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          当前状态：{status}{currentStep >= 0 ? ` · 第 ${currentStep + 1} / ${MAIN_FLOW.length} 步` : " · 分支状态"}
        </p>
        {currentStep >= 0 ? (
          <div
            className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label="需求状态进度"
            aria-valuenow={currentStep + 1}
            aria-valuemin={1}
            aria-valuemax={MAIN_FLOW.length}
          >
            <div className="h-full rounded-full bg-primary" style={{ width: `${((currentStep + 1) / MAIN_FLOW.length) * 100}%` }} />
          </div>
        ) : null}
        <div className="mt-2 max-h-60 overflow-y-auto" role="list" aria-label="全部需求状态">
          {MAIN_FLOW.map((label, index) => renderStatus(label, index, true))}
          <div className="my-2 border-t border-border/70 pt-2 text-[11px] font-medium text-muted-foreground">补充与分支状态</div>
          {OTHER_STATUSES.map((label, index) => renderStatus(label, index, false))}
          {!MAIN_FLOW.includes(status) && !OTHER_STATUSES.includes(status) ? renderStatus(status, -1, false) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
