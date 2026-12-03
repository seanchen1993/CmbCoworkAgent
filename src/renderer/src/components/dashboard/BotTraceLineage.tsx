import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ArrowLeft, ChevronRight, GitBranch, Loader2 } from "lucide-react"
import {
  BOT_CHANNELS,
  BOT_RUN_KINDS,
  type BotTraceAttribution
} from "../../../../shared/bots/telemetry"
import type {
  DashboardBotTracePage,
  DashboardBotTraceTurn,
  DashboardThreadTraceScope
} from "../../../../shared/dashboard-thread-trace-scope"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { BotTraceReader } from "./BotTraceReader"
import type { DashboardTraceDetail } from "./use-dashboard"

export function botTraceLabel(trace: Partial<BotTraceAttribution>): string | undefined {
  if (!trace.botId || !trace.botChannel || !trace.botRunKind) return
  const channel = trace.botChannel === "simulation" ? "模拟渠道" : BOT_CHANNELS[trace.botChannel]
  return [
    channel,
    BOT_RUN_KINDS[trace.botRunKind],
    trace.botControlMode === "takeover" && "人工接管"
  ]
    .filter(Boolean)
    .join(" · ")
}

function relationLabel(anchor: DashboardBotTraceTurn, target: DashboardBotTraceTurn): string {
  if (target.isSubagent) return "子代理执行"
  if (anchor.botParentTaskId === target.botTaskId) return "来源交办"
  if (target.botRunKind === "notification") return "结果与通知"
  if (target.botParentTaskId === anchor.botTaskId) return "交办执行"
  return target.botTaskId === anchor.botTaskId ? "同次调度" : "同一任务"
}

const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit"
})

interface Frame {
  id: string
  page?: DashboardBotTracePage
  scroll?: number
  focus?: string
}

function Turn({
  frame,
  scope,
  visit,
  loadTurn
}: {
  frame: Frame
  scope: DashboardThreadTraceScope
  visit: (id: string, previous: Frame) => void
  loadTurn?: () => Promise<DashboardTraceDetail>
}) {
  const { id } = frame
  const [page, setPage] = useState(frame.page)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [view, setView] = useState<"closed" | "open" | "hidden">("closed")
  const [attempt, setAttempt] = useState(0)
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!panel.current || frame.scroll === undefined) return
    panel.current.scrollTop = frame.scroll
    if (frame.focus)
      panel.current
        .querySelector<HTMLElement>('[data-turn="' + CSS.escape(frame.focus) + '"]')
        ?.focus({ preventScroll: true })
  }, [frame])
  useEffect(() => {
    if (frame.page) return
    let active = true
    setError("")
    void window.api.dashboard
      .botTraceRelations(id, scope)
      .then((result) => {
        if (!active) return
        if (result.success && result.data) setPage(result.data)
        else setError(result.error || "无法加载交办记录")
      })
      .catch(() => {
        if (active) setError("无法加载交办记录")
      })
    return () => {
      active = false
    }
  }, [id, frame.page, scope, attempt])

  async function loadMore() {
    if (!page?.nextCursor || busy) return
    setBusy(true)
    setError("")
    try {
      const res = await window.api.dashboard.botTraceRelations(id, scope, page.nextCursor)
      if (!res.success || !res.data) throw new Error(res.error || "无法加载更多记录")
      setPage({ ...res.data, turns: [...page.turns, ...res.data.turns] })
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法加载更多记录")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div ref={panel} className="min-h-0 overflow-y-auto px-1 text-sm">
      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 py-2 text-destructive">
          {error}
          {!page && (
            <Button size="sm" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
              重试
            </Button>
          )}
        </div>
      )}
      {!page ? (
        !error && (
          <p role="status" className="flex items-center gap-2 py-3 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            正在读取链路…
          </p>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{botTraceLabel(page.anchor)}</span>
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={view === "open"}
              onClick={() => setView(view === "open" ? "hidden" : "open")}
            >
              {view === "open" ? "收起本轮对话" : "查看本轮对话"}
            </Button>
          </div>
          <details className="mb-3 text-xs text-muted-foreground">
            <summary className="w-fit cursor-pointer rounded-sm py-1.5 focus-visible:outline-ring">
              技术标识
            </summary>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md bg-muted/40 p-2.5">
              {(
                [
                  ["Bot", page.anchor.botId],
                  ["本次调度", page.anchor.botTaskId],
                  ["来源调度", page.anchor.botParentTaskId],
                  ["独立任务", page.anchor.botWorkId]
                ] as const
              ).map(
                ([label, value]) =>
                  value && (
                    <div key={label} className="contents">
                      <dt>{label}</dt>
                      <dd className="select-all break-all font-mono">{value}</dd>
                    </div>
                  )
              )}
            </dl>
          </details>
          {view !== "closed" && (
            <div hidden={view !== "open"} className="mb-3">
              <BotTraceReader
                traceId={id}
                threadId={page.anchor.threadId}
                scope={scope}
                loadTurn={loadTurn}
              />
            </div>
          )}
          <div className="divide-y border-y">
            {page.turns.map((t) => (
              <button
                type="button"
                key={t.traceId}
                data-turn={t.traceId}
                className="flex w-full items-center gap-3 rounded-sm px-1 py-2.5 text-left hover:bg-muted/40 focus-visible:outline-ring"
                onClick={() =>
                  visit(t.traceId, { id, page, focus: t.traceId, scroll: panel.current?.scrollTop })
                }
              >
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">
                    {relationLabel(page.anchor, t)}
                    {t.outcome === "error" && (
                      <span className="ml-2 text-xs text-destructive">执行异常</span>
                    )}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground" title={t.botId}>
                    {botTraceLabel(t)}
                    {t.botId !== page.anchor.botId &&
                      ` · ${t.botId.length > 14 ? t.botId.slice(0, 8) + "…" + t.botId.slice(-4) : t.botId}`}
                  </span>
                </span>
                <time
                  dateTime={t.startedAt}
                  className="shrink-0 text-xs tabular-nums text-muted-foreground"
                >
                  {timeFormat.format(new Date(t.startedAt))}
                </time>
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              </button>
            ))}
            {!page.turns.length && (
              <p className="py-4 text-xs text-muted-foreground">当前筛选范围内暂无关联记录</p>
            )}
          </div>
          {page.nextCursor && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={loadMore}>
              {busy && <Loader2 className="mr-1 size-3.5 animate-spin" />}
              {busy ? "正在加载…" : "加载更多"}
            </Button>
          )}
        </>
      )}
    </div>
  )
}

export function BotTraceLineage({
  traceId,
  scope,
  loadAnchor
}: {
  traceId: string
  scope: DashboardThreadTraceScope
  loadAnchor?: () => Promise<DashboardTraceDetail>
}) {
  const [path, setPath] = useState<Frame[]>([])
  const frame = path.at(-1)
  function visit(id: string, previous: Frame) {
    setPath((frames) => {
      const old = frames.findIndex((f) => f.id === id)
      return old >= 0 ? frames.slice(0, old + 1) : [...frames.slice(0, -1), previous, { id }]
    })
  }
  return (
    <Dialog open={Boolean(frame)} onOpenChange={(open) => setPath(open ? [{ id: traceId }] : [])}>
      <DialogTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-sm px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-ring"
        >
          <GitBranch className="size-3.5" aria-hidden />
          交办链路
        </button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[80dvh] w-[calc(100%-2rem)] max-w-xl flex-col">
        <DialogHeader>
          <div className="flex items-center gap-2">
            {path.length > 1 && (
              <Button
                size="icon"
                variant="ghost"
                aria-label="返回上一轮"
                className="size-7"
                onClick={() => setPath(path.slice(0, -1))}
              >
                <ArrowLeft className="size-4" />
              </Button>
            )}
            <DialogTitle>交办链路</DialogTitle>
          </div>
          <DialogDescription className="sr-only">
            查看本轮关联的交办、执行和结果记录。
          </DialogDescription>
        </DialogHeader>
        {frame && (
          <Turn
            key={frame.id}
            frame={frame}
            scope={scope}
            visit={visit}
            loadTurn={frame.id === traceId ? loadAnchor : undefined}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
