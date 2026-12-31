import { useEffect, useRef, useState } from "react"
import { Check, ChevronDown } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import {
  REQUIREMENT_SPACE_STATUS_GROUPS,
  REQUIREMENT_SPACE_STATUS_LABELS
} from "./requirement-space-status-labels"

const GROUP_TONES = {
  preparation: "text-muted-foreground",
  review: "text-amber-700 dark:text-amber-300",
  delivery: "text-emerald-700 dark:text-emerald-300",
  other: "text-violet-700 dark:text-violet-300"
} as const

const TABLE_STATUS_TONES = new Map<string, string>(
  REQUIREMENT_SPACE_STATUS_GROUPS.flatMap(({ value, statuses }) =>
    statuses.map((code) => [REQUIREMENT_SPACE_STATUS_LABELS[code], GROUP_TONES[value]] as const)
  )
)

const MAIN_FLOW = [
  "已创建",
  "分析中",
  "待评审",
  "评审中",
  "评审通过",
  "待送审",
  "审批中",
  "审批通过",
  "立项中",
  "实施中",
  "部分上线",
  "已交付",
  "已完成"
]
const OTHER_STATUSES = ["待补充", "审批不通过", "立项不通过", "开发中", "已归档", "已删除", "未知"]
const BRANCH_STEP: Record<string, string> = {
  待补充: "分析中",
  审批不通过: "审批中",
  立项不通过: "立项中",
  开发中: "实施中",
  已归档: "已完成"
}

function statusTone(status: string): string {
  if (["审批不通过", "立项不通过", "已删除"].includes(status))
    return "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300"
  if (["待补充", "待评审", "待送审", "审批中", "立项中"].includes(status))
    return "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300"
  if (["评审通过", "审批通过", "部分上线", "已交付", "已完成"].includes(status))
    return "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
  if (["分析中", "评审中", "开发中", "实施中"].includes(status))
    return "border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300"
  return "border-border bg-muted text-muted-foreground"
}

export function RequirementSpaceStatusTag({
  status,
  plain = false
}: {
  status: string
  plain?: boolean
}): React.JSX.Element {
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

  const currentStep = MAIN_FLOW.indexOf(BRANCH_STEP[status] ?? status)
  const isBranch = !MAIN_FLOW.includes(status)
  const statusChip = (label: string): React.JSX.Element => {
    const active = label === status
    return (
      <div
        key={label}
        aria-current={active ? "step" : undefined}
        className={cn(
          "flex min-h-8 items-center gap-1.5 rounded-md border px-2 text-[11px]",
          active ? statusTone(label) : "border-transparent bg-muted/50 text-muted-foreground"
        )}
      >
        <span className="truncate">{label}</span>
        {active && <Check className="ml-auto size-3 shrink-0" />}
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
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
            plain
              ? cn("border-0 bg-transparent px-0 text-[13px] whitespace-nowrap", TABLE_STATUS_TONES.get(status) ?? GROUP_TONES.other)
              : statusTone(status)
          )}
        >
          <span className="size-1.5 rounded-full bg-current" aria-hidden />
          {status}
          <ChevronDown className="size-3 opacity-60" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        collisionPadding={12}
        sticky="always"
        className="z-[9999] max-h-[var(--radix-popover-content-available-height)] w-[340px] overflow-y-auto p-3"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={show}
        onPointerLeave={hide}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">需求状态</span>
          <span className="text-[11px] text-muted-foreground">
            {currentStep >= 0 ? `第 ${currentStep + 1} / ${MAIN_FLOW.length} 步` : "流程外状态"}
          </span>
        </div>
        <div className="mt-3 max-h-60 overflow-y-auto pr-1" role="list" aria-label="需求主流程步骤">
          {MAIN_FLOW.map((label, index) => {
            const completed = currentStep > index
            const active = currentStep === index
            return (
              <div
                key={label}
                role="listitem"
                aria-current={active ? "step" : undefined}
                className="relative flex min-h-9 items-center gap-2.5 py-1"
              >
                {index < MAIN_FLOW.length - 1 && (
                  <span
                    className={cn(
                      "absolute left-[11px] top-[25px] h-[calc(100%-14px)] w-px",
                      completed ? "bg-primary" : "bg-border"
                    )}
                    aria-hidden
                  />
                )}
                <span
                  className={cn(
                    "relative z-10 flex size-[23px] shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold",
                    completed
                      ? "border-primary bg-primary text-primary-foreground"
                      : active
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border bg-background-elevated text-muted-foreground"
                  )}
                >
                  {index + 1}
                </span>
                <span
                  className={cn(
                    "text-xs",
                    active ? "font-semibold text-foreground" : "text-muted-foreground"
                  )}
                >
                  {label}
                </span>
                {completed && (
                  <Check className="ml-auto size-3.5 text-primary" aria-label="已完成" />
                )}
                {active && (
                  <span
                    className={cn(
                      "ml-auto rounded-full border px-1.5 py-0.5 text-[10px]",
                      statusTone(status)
                    )}
                  >
                    {isBranch ? status : "当前"}
                  </span>
                )}
              </div>
            )
          })}
        </div>
        <div className="my-2 border-t border-border/70 pt-2 text-[11px] text-muted-foreground">
          补充与分支
        </div>
        <div className="grid grid-cols-2 gap-1" aria-label="分支状态">
          {OTHER_STATUSES.map((label) => statusChip(label))}
          {!MAIN_FLOW.includes(status) && !OTHER_STATUSES.includes(status) && statusChip(status)}
        </div>
      </PopoverContent>
    </Popover>
  )
}
