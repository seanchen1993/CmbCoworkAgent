import { Fragment, type ReactNode } from "react"
import { Close } from "@radix-ui/react-popover"
import { ChartNoAxesColumn, Check, ChevronDown, ChevronRight, FolderOpen, Workflow, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import type { HarnessProjectReviewResult } from "../../../../shared/harness-board-types"
import { cleanIpcError } from "@/lib/harness-ipc-error"

export type ProjectReviewState =
  | { kind: "idle" }
  | { kind: "loading"; projectCode: string }
  | { kind: "loaded"; projectCode: string; result: HarnessProjectReviewResult }
  | { kind: "error"; projectCode: string; message: string }

const pill = "h-8 gap-1.5 rounded-full border-border/80 bg-background-elevated px-2.5 text-xs text-muted-foreground shadow-xs hover:text-foreground data-[state=open]:border-border-emphasis"
const phases = ["计划中", "开发中", "ST中", "ST完成", "UAT业务审核", "上线完成", "结项完成"]

function ProjectFlow({ phase }: { phase: string }) {
  // 上线中和结项中在对应的里程碑位置显示，不能提前标记为完成。
  const steps = phases.map(name => {
    if (name === "上线完成" && phase === "上线中") return phase
    if (name === "结项完成" && phase === "结项中") return phase
    return name
  })
  const current = steps.indexOf(phase)
  return (
    <ol className="mt-3 flex flex-col gap-2 text-xs min-[760px]:flex-row min-[760px]:items-center">
      {steps.map((name, index) => {
        const active = current === index
        const done = current > index || (active && name.endsWith("完成"))
        return (
          <Fragment key={name}>
            {index > 0 && <li aria-hidden="true" className={cn(
              "hidden h-px flex-1 min-[760px]:block", current >= index ? "bg-status-nominal/45" : "bg-border"
            )} />}
            <li aria-current={active ? "step" : undefined}
              className={cn("flex items-center gap-1.5 whitespace-nowrap text-muted-foreground",
                done && "text-status-nominal", active && "font-semibold text-status-info")}>
              <span className={cn("grid size-5 place-items-center rounded-full bg-muted text-[11px]",
                done && "bg-status-nominal/10", active && "bg-status-info text-white")}>
                {done ? <Check className="size-3.5" aria-label="已完成" /> : index + 1}
              </span>
              {name}
            </li>
          </Fragment>
        )
      })}
    </ol>
  )
}

function Indicator({ label, icon, summary, wide, children }: {
  label: string
  icon: ReactNode
  summary: string
  wide?: boolean
  children: ReactNode
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" className={cn(pill, "group")} title={label + " · " + summary}>
          {icon}
          <span className="border-r border-border pr-1.5 @max-[540px]/project-indicators:hidden">{label}</span>
          <span className={cn("max-w-24 truncate font-semibold", wide ? "text-status-info" : "text-foreground")}>{summary}</span>
          <ChevronDown className="size-3.5 group-data-[state=open]:rotate-180" />
        </Button>
      </PopoverTrigger>
      <PopoverContent collisionPadding={12} sideOffset={7} aria-label={label}
        className={cn("max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-24px)] overflow-auto rounded-xl text-xs",
          wide ? "w-[900px] max-[760px]:w-64" : "w-[450px]")}>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold">{label}</h3>
          {wide && <span className="text-muted-foreground">来自精益之星</span>}
          <Close asChild>
            <Button type="button" variant="ghost" size="icon-sm" className="ml-auto size-6" aria-label={`关闭${label}`}>
              <X className="size-4" />
            </Button>
          </Close>
        </div>
        {children}
      </PopoverContent>
    </Popover>
  )
}

function reviewSummary(state: ProjectReviewState) {
  if (state.kind === "idle") return "缺项目编号"
  if (state.kind === "loading") return "查询中"
  if (state.kind === "error") return "查询失败"
  if (!state.result.tokenConfigured) return "未配置"
  return state.result.reviews.length ? `${state.result.reviews.length} 条评审` : "待评审"
}

function ReviewDetails({ state, projectCode, onSettings }: {
  state: ProjectReviewState
  projectCode: string
  onSettings(): void
}) {
  if (state.kind === "idle") return <p>请先在「编辑项目」中填写项目编号。</p>
  if (state.kind === "loading") return <p>正在查询评审记录…</p>
  if (state.kind === "error") return <p className="break-words text-status-warning">{state.message}</p>
  if (!state.result.tokenConfigured) return (
    <Close asChild><Button variant="link" size="sm" className="px-0" onClick={onSettings}>配置精益平台 Token</Button></Close>
  )
  if (!state.result.reviews.length) {
    const url = import.meta.env.VITE_LEANSTAR_PROJECT_REVIEW_URL_TEMPLATE?.trim().replace("{projectCode}", encodeURIComponent(projectCode))
    return (
      <>
        <p className="text-status-warning">请在进入 ST 前发起评审并上传文档，避免产生 NC。</p>
        <Button variant="link" size="sm" className="px-0" onClick={() => {
          if (!url) {
            toast.error("尚未配置精益平台评审地址。")
            return
          }
          void window.electron.openExternal(url).catch(error => toast.error(cleanIpcError(error)))
        }}>发起项目评审流程</Button>
      </>
    )
  }
  return (
    <>
      <p className="mb-3 text-muted-foreground">已有评审记录，请确认已上传详细设计文档。</p>
      {state.result.reviews.map((review, index) => (
        <details key={`${review.title}:${index}`} open={index === 0} className="group border-t border-border py-3 last:pb-0">
          <summary className="flex cursor-pointer list-none items-start gap-2 [&::-webkit-details-marker]:hidden">
            <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground group-open:rotate-90" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <strong className="text-sm font-medium">{review.title || "项目评审"}</strong>
              <span className="mt-1 block text-muted-foreground">
                {[review.type, review.creator, review.start_time?.split(/[ T]/)[0]].filter(Boolean).join(" · ")}
              </span>
            </span>
          </summary>
          <dl className="mt-2 ml-6 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 rounded-lg bg-muted/50 p-3 [overflow-wrap:anywhere]">
            <dt className="text-muted-foreground">评审时间</dt>
            <dd>{review.start_time || "—"} 至 {review.end_time || "—"}</dd>
            <dt className="text-muted-foreground">参与成员</dt><dd>{review.members || "—"}</dd>
          </dl>
        </details>
      ))}
    </>
  )
}

export function ProjectIndicators({ phase, projectCode, reviewState, onSettings, onOpenWorkspace }: {
  phase: string
  projectCode: string
  reviewState: ProjectReviewState
  onSettings(): void
  onOpenWorkspace(): void
}) {
  const state: ProjectReviewState = !projectCode ? { kind: "idle" }
    : reviewState.kind !== "idle" && reviewState.projectCode === projectCode
      ? reviewState : { kind: "loading", projectCode }
  return (
    <div className="@container/project-indicators flex shrink-0 items-center gap-2">
      <Indicator wide label="项目流程" icon={<Workflow className="size-3.5" />} summary={phase || "暂无数据"}>
        <ProjectFlow phase={phase} />
      </Indicator>
      <Indicator label="项目度量信息" icon={<ChartNoAxesColumn className="size-3.5" />} summary={reviewSummary(state)}>
        <div className="mt-2">
          <ReviewDetails state={state} projectCode={projectCode} onSettings={onSettings} />
        </div>
      </Indicator>
      <Button type="button" variant="outline" className={cn(pill, "@max-[400px]/project-indicators:size-8 @max-[400px]/project-indicators:p-0")}
        title="打开工作区" aria-label="打开工作区" onClick={onOpenWorkspace}>
        <FolderOpen className="size-4" /><span className="@max-[400px]/project-indicators:hidden">打开工作区</span>
      </Button>
    </div>
  )
}
