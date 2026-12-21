import type { DesignRequirementBinding } from "@/lib/requirement-design-entry"
import { memo, useEffect, useId, useRef, useState } from "react"
import { Check, Ellipsis, Layers, MessageSquare, Pencil, Trash2 } from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"
import type { SessionMeta } from "./types"
import { useCanvasPreview } from "./use-canvas-preview"

const KIND_LABELS = {
  canvas: "矢量画布",
  import_url: "URL 导入",
  import_html: "HTML 导入",
  prototype_zip: "原型导入",
  prompt: "对话设计"
}
const STATUS_LABELS = {
  idle: "",
  generating: "生成中",
  asking: "正在整理问题",
  waiting_approval: "等待授权",
  questions_ready: "等待回答",
  done: "已完成",
  error: "生成失败",
  interrupted: "已中断",
  cancelled: "已停止"
}

export interface GalleryAction {
  type: "rename" | "delete"
  meta: SessionMeta
  trigger: HTMLButtonElement | null
}

function formatUpdatedAt(timestamp: number) {
  const date = new Date(timestamp)
  const today = new Date()
  if (date.toDateString() === today.toDateString()) {
    return "今天 " + date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
  }
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return "昨天"
  return date.toLocaleDateString("zh-CN", {
    year: date.getFullYear() === today.getFullYear() ? undefined : "numeric",
    month: "short",
    day: "numeric"
  })
}

function CanvasGalleryPreview({ meta }: { meta: SessionMeta }) {
  const element = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  const revision = meta.canvas?.previewRevision
  // Avoid fetching every canvas over IPC on each search or return to the gallery.
  useEffect(() => {
    if (visible || revision === undefined || !element.current) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true)
    })
    observer.observe(element.current)
    return () => observer.disconnect()
  }, [visible, revision])
  const preview = useCanvasPreview(meta.id, visible ? revision : undefined)
  return (
    <span ref={element} className="flex size-full items-center justify-center">
      {preview ? (
        <img src={preview} alt="矢量画布预览" className="size-full object-contain" />
      ) : (
        <Layers className="size-6 text-muted-foreground/50" aria-hidden />
      )}
    </span>
  )
}

function GalleryPreview({ meta, list }: { meta: SessionMeta; list: boolean }) {
  return (
    <span
      className={cn(
        "relative block overflow-hidden bg-background-secondary",
        list
          ? "h-12 w-20 shrink-0 rounded-md border @max-[430px]:hidden"
          : "aspect-[2/1] w-full border-b"
      )}
    >
      {/* Keep the intrinsic size of an image or a long prompt out of the grid's sizing. */}
      <span
        className={cn(
          "absolute inset-0 flex items-center justify-center overflow-hidden bg-foreground/[0.025]",
          list ? "p-1" : "p-3"
        )}
      >
        {meta.kind === "canvas" ? (
          <CanvasGalleryPreview meta={meta} />
        ) : meta.thumbnailText ? (
          <span
            className={cn(
              "flex size-full flex-col justify-between overflow-hidden rounded-md border bg-background-elevated text-left text-muted-foreground",
              list ? "p-1 text-[6px]" : "p-3 text-xs"
            )}
          >
            <span className="line-clamp-4 break-words text-foreground">{meta.thumbnailText}</span>
            {meta.designSystemName && !list && (
              <span className="mt-1 truncate text-[11px]">
                {meta.designSystemCategory && meta.designSystemCategory + " · "}
                {meta.designSystemName}
              </span>
            )}
          </span>
        ) : (
          <MessageSquare className="size-6 text-muted-foreground/50" aria-hidden />
        )}
      </span>
    </span>
  )
}

function GalleryTitle({ title, match }: { title: string; match: RegExp | null }) {
  if (!match)
    return (
      <span title={title} className="truncate">
        {title}
      </span>
    )
  const [before, hit, ...rest] = title.split(match)
  // Make room for a match near the end of a long title before clipping the surrounding text.
  const highlight = "rounded-sm bg-primary/20 text-foreground"
  return (
    <span title={title} className="flex min-w-0 flex-1">
      <span className="truncate whitespace-pre">{before}</span>
      <mark className={cn(highlight, "max-w-full shrink-0 truncate")}>{hit}</mark>
      <span className="min-w-0 flex-1 truncate whitespace-pre">
        {rest.map((part, index) =>
          index % 2 ? (
            <mark key={index} className={highlight}>
              {part}
            </mark>
          ) : (
            part
          )
        )}
      </span>
    </span>
  )
}

function BindingBadge({ id, bindings, load }: {
  id: string
  bindings?: DesignRequirementBinding[]
  load: "loading" | "ready" | "failed"
}) {
  const live = bindings?.filter((binding) => !binding.unavailable) ?? []
  const missing = bindings?.some((binding) => binding.unavailable) ?? false
  const summary = live.length > 1 ? `已绑定 ${live.length} 项`
    : live[0] ? `已绑定 · ${live[0].title}`
    : missing ? "关联需求已不可用"
    : load === "ready" ? "未绑定需求"
    : load === "failed" ? "绑定状态待确认" : "确认中"
  const details = bindings?.map((binding) =>
    [binding.title === binding.id ? binding.id : `${binding.title} (${binding.id})`,
      binding.unavailable ? "关联需求已不可用" : undefined, ...binding.details].filter(Boolean).join(" · ")
  ).join("\n")
  return <span id={id} className="min-w-0 w-full text-xs text-muted-foreground">
    <span className="block max-w-full w-fit truncate rounded bg-background-interactive/60 px-1.5 py-0.5"
      title={details || summary}>
      {summary}
    </span>
    {details && <span className="sr-only">{details}</span>}
  </span>
}

export const DesignGalleryItem = memo(function DesignGalleryItem({
  meta,
  title,
  list,
  match,
  bindings,
  bindingLoad,
  selected,
  onActivate,
  onAction
}: {
  meta: SessionMeta
  list: boolean
  match: RegExp | null
  bindings?: DesignRequirementBinding[]
  bindingLoad: "loading" | "ready" | "failed"
  title: string
  selected?: boolean
  onActivate: (id: string) => void
  onAction: (action: GalleryAction) => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const pendingAction = useRef<GalleryAction["type"] | null>(null)
  const detailsId = useId()
  const bindingId = useId()
  const status = meta.generationState ?? "idle"
  const selecting = selected !== undefined
  return (
    <div
      className={cn(
        "group relative min-w-0 transition-[border-color,box-shadow]",
        list
          ? cn("border-b", selected ? "bg-primary/10" : "hover:bg-background-interactive/60")
          : cn(
              "overflow-hidden rounded-xl border bg-background-elevated",
              selected
                ? "border-primary ring-1 ring-primary"
                : "hover:border-foreground/25 hover:shadow-sm"
            )
      )}
    >
      <button
        data-design-session-id={meta.id}
        type="button"
        role={selecting ? "checkbox" : undefined}
        aria-checked={selected}
        aria-label={meta.unread ? title + "，有新动态" : title}
        aria-describedby={`${bindingId} ${detailsId}`}
        className={cn(
          "flex w-full min-w-0 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          list ? "items-center gap-4 py-3 pl-2" : "flex-col rounded-xl",
          list && (selecting ? "pr-2" : "pr-11")
        )}
        onClick={() => onActivate(meta.id)}
      >
        {selecting && (
          <span
            aria-hidden
            className={cn(
              "flex size-4 shrink-0 items-center justify-center rounded border shadow-sm",
              !list && "absolute top-3 left-3 z-10 size-5",
              selected
                ? "border-primary bg-primary text-primary-foreground"
                : "border-foreground/40 bg-background-elevated"
            )}
          >
            {selected && <Check size={14} strokeWidth={3} />}
          </span>
        )}
        <GalleryPreview meta={meta} list={list} />
        <span
          className={cn(
            "flex min-w-0 flex-col gap-1",
            list
              ? "flex-1 @min-[720px]:flex-row @min-[720px]:items-center @min-[720px]:gap-5"
              : "w-full px-3.5 py-3"
          )}
        >
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 items-center gap-1.5 text-sm font-semibold">
              {meta.unread && (
                <span
                  className="size-1.5 shrink-0 rounded-full bg-primary"
                  title="有新动态"
                  aria-label="有新动态"
                  role="img"
                />
              )}
              <GalleryTitle title={title} match={match} />
            </span>
            <BindingBadge id={bindingId} bindings={bindings} load={bindingLoad} />
          </span>
          <span
            id={detailsId}
            className={cn(
              "flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs text-[var(--design-ui-muted,var(--muted-foreground))]",
              list &&
                "@min-[720px]:grid @min-[720px]:w-[38%] @min-[720px]:min-w-72 @min-[720px]:grid-cols-3"
            )}
          >
            <span>{KIND_LABELS[meta.kind ?? "prompt"]}</span>
            <span aria-hidden className={list ? "@min-[720px]:hidden" : undefined}>
              ·
            </span>
            <time
              className={cn("truncate", list && "@min-[720px]:order-last @min-[720px]:text-right")}
              title={new Date(meta.updatedAt).toLocaleString("zh-CN")}
            >
              {formatUpdatedAt(meta.updatedAt)}
            </time>
            <span
              className={cn(
                "ml-auto shrink-0 text-[11px]",
                list && "@min-[720px]:ml-0 @min-[720px]:text-xs",
                (status === "generating" || status === "asking") &&
                  "inline-flex items-center gap-1 text-foreground before:size-1.5 before:rounded-full before:bg-status-info",
                (status === "waiting_approval" || status === "questions_ready") &&
                  "inline-flex items-center gap-1 text-foreground before:size-1.5 before:rounded-full before:bg-status-warning",
                status === "error" && "text-[var(--design-ui-error,var(--destructive))]"
              )}
            >
              {STATUS_LABELS[status]}
            </span>
          </span>
        </span>
      </button>
      {!selecting && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              ref={trigger}
              type="button"
              aria-label={`更多操作：${title}`}
              title="更多操作"
              className={cn(
                "absolute right-2 flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-opacity hover:bg-background-interactive hover:text-foreground focus-visible:outline-ring data-[state=open]:opacity-100 pointer-fine:opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
                list ? "top-1/2 -translate-y-1/2" : "top-2 border bg-background-elevated shadow-sm"
              )}
            >
              <Ellipsis size={17} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            onCloseAutoFocus={(event) => {
              const type = pendingAction.current
              if (!type) return
              event.preventDefault()
              pendingAction.current = null
              onAction({ type, meta, trigger: trigger.current })
            }}
          >
            <DropdownMenuItem
              onSelect={() => {
                pendingAction.current = "rename"
              }}
            >
              <Pencil />
              重命名
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => {
                pendingAction.current = "delete"
              }}
            >
              <Trash2 />
              删除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
})
