import { useEffect, useState } from "react"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { DashboardOrgScope } from "../../../../../shared/project-metrics"
import type {
  StreamHealthCursor,
  StreamHealthMetric,
  StreamHealthPage
} from "../../../../../shared/stream-health-metrics"
import { DrilldownArrow } from "../DrilldownArrow"
import { TraceExplorer } from "../TraceHistoryDialog"
import type { DashboardTraceDetail, TimeRange } from "../use-dashboard"

export interface StreamHealthSelection {
  metric: StreamHealthMetric
  title: string
  label: string
}

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
})

function StreamHealthTrace({
  traceId,
  range,
  scope
}: {
  traceId: string
  range: TimeRange
  scope: DashboardOrgScope
}) {
  const [traces, setTraces] = useState<DashboardTraceDetail[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void window.api.dashboard
      .streamHealthTrace(traceId, range, scope)
      .then((result) => {
        if (!active) return
        if (!result.success || !result.data) throw new Error(result.error ?? "加载会话失败")
        setTraces(result.data)
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : "加载会话失败")
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [traceId, range, scope])

  return (
    <TraceExplorer
      traces={traces}
      loading={loading}
      error={error}
      title="执行步骤详情"
      subtitle=""
      emptyText="暂无可查看的会话记录"
      showCodeStats={false}
      viewMode="trace"
      showViewModeToggle={false}
      allowFullscreen={false}
    />
  )
}

export function StreamHealthDialog({
  selection,
  range,
  scope,
  onClose
}: {
  selection: StreamHealthSelection
  range: TimeRange
  scope: DashboardOrgScope
  onClose: () => void
}) {
  const [cursors, setCursors] = useState<StreamHealthCursor[]>([])
  const [page, setPage] = useState<StreamHealthPage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null)
  const cursor = cursors.at(-1)

  useEffect(() => {
    let active = true
    void window.api.dashboard
      .streamHealthPage(selection.metric, range, scope, cursor)
      .then((result) => {
        if (!active) return
        if (!result.success || !result.data) throw new Error(result.error ?? "加载记录失败")
        setPage(result.data)
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : "加载记录失败")
      })
    return () => {
      active = false
    }
  }, [selection.metric, range, scope, cursor])

  const nextCursor = page?.nextCursor
  const changePage = (next: StreamHealthCursor[]): void => {
    setPage(null)
    setError(null)
    setCursors(next)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        className={`flex h-[78vh] w-[calc(100%-2rem)] flex-col gap-0 p-0 ${selectedTraceId ? "max-w-[1080px]" : "max-w-2xl"}`}
      >
        <DialogHeader className="flex-row items-center space-y-0 gap-2 border-b border-border px-5 py-4 pr-12">
          {selectedTraceId && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="返回会话列表"
              onClick={() => setSelectedTraceId(null)}
            >
              <ArrowLeft className="size-4" />
            </Button>
          )}
          <DialogTitle className="text-base">{selection.title}</DialogTitle>
        </DialogHeader>

        {selectedTraceId ? (
          <StreamHealthTrace
            key={selectedTraceId}
            traceId={selectedTraceId}
            range={range}
            scope={scope}
          />
        ) : (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={!page && !error}>
              {error && (
                <p role="alert" className="px-5 py-6 text-sm text-destructive">
                  {error}
                </p>
              )}
              {!page && !error && (
                <p className="px-5 py-6 text-sm text-muted-foreground">加载中…</p>
              )}
              {page?.rows.length === 0 && (
                <p className="px-5 py-6 text-sm text-muted-foreground">当前范围内暂无记录</p>
              )}
              {page && page.rows.length > 0 && (
                <ul className="divide-y divide-border">
                  {page.rows.map((row) => {
                    const time = Date.parse(row.eventTime)
                    return (
                      <li key={`${row.traceId}:${row.eventTime}`}>
                        <button
                          type="button"
                          className="flex w-full items-center gap-3 px-5 py-3 text-left text-sm hover:bg-muted/60 focus-visible:bg-muted/60 disabled:hover:bg-transparent"
                          disabled={!row.traceId}
                          onClick={() => setSelectedTraceId(row.traceId)}
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {row.userName || "未知用户"}
                          </span>
                          <time
                            className="shrink-0 text-xs text-muted-foreground"
                            dateTime={row.eventTime}
                          >
                            {Number.isFinite(time) ? timeFormatter.format(time) : "—"}
                          </time>
                          <span className="shrink-0 text-xs tabular-nums">
                            {selection.label} {row.count.toLocaleString("zh-CN")} 次
                          </span>
                          <DrilldownArrow />
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
            {(cursors.length > 0 || nextCursor) && (
              <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={cursors.length === 0}
                  onClick={() => changePage(cursors.slice(0, -1))}
                >
                  上一页
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!nextCursor}
                  onClick={() => nextCursor && changePage([...cursors, nextCursor])}
                >
                  下一页
                </Button>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
