import { useEffect, useState } from "react"
import { Loader2 } from "lucide-react"
import type {
  DashboardThreadTraceScope,
  DashboardTraceCursor
} from "../../../../shared/dashboard-thread-trace-scope"
import { Button } from "@/components/ui/button"
import { TraceConversation, TraceThreadConversation } from "@/components/trace/TraceConversation"
import type { DashboardTraceDetail } from "./use-dashboard"
import { unwrapThreadTracesResponse } from "./thread-traces-response"

export async function readBotTraceTurn(
  traceId: string,
  threadId: string,
  scope: DashboardThreadTraceScope
) {
  const result = await window.api.dashboard.threadTraces(threadId, { ...scope, traceId })
  const turn = unwrapThreadTracesResponse(result).find((row) => row.traceId === traceId)
  if (!turn?.rawAvailable) throw new Error(turn?.rawError || "当前范围内没有可读取的本轮对话")
  return turn
}

export function BotTraceReader({
  traceId,
  threadId,
  scope,
  initial,
  historyThreadId,
  loadTurn
}: {
  traceId: string
  threadId: string
  scope: DashboardThreadTraceScope
  initial?: DashboardTraceDetail
  historyThreadId?: string
  loadTurn?: () => Promise<DashboardTraceDetail>
}) {
  const [record, setRecord] = useState(initial?.rawAvailable ? initial : undefined)
  const [history, setHistory] = useState<Array<DashboardTraceCursor | undefined>>([])
  const [attempt, setAttempt] = useState(0)
  const readingHistory = history.length > 0
  const after = history.at(-1)
  const [page, setPage] = useState<{
    key: typeof history
    data?: DashboardTraceDetail[]
    next?: DashboardTraceCursor
    error?: string
  }>()
  const current = page?.key === history ? page : undefined
  useEffect(() => {
    if (!readingHistory && record) return
    let active = true
    const request =
      readingHistory && historyThreadId
        ? window.api.dashboard.threadTraces(historyThreadId, scope, { after }).then((response) => {
            const data = unwrapThreadTracesResponse(response)
            if (active) setPage({ key: history, data, next: response.nextCursor })
          })
        : (loadTurn?.() ?? readBotTraceTurn(traceId, threadId, scope)).then((turn) => {
            if (active) setRecord(turn)
          })
    void request.catch((e) => {
      if (active) setPage({ key: history, error: e instanceof Error ? e.message : "无法读取对话" })
    })
    return () => {
      active = false
    }
  }, [
    scope,
    threadId,
    traceId,
    historyThreadId,
    history,
    after,
    readingHistory,
    record,
    attempt,
    loadTurn
  ])

  return (
    <div className="space-y-2">
      {historyThreadId && (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {readingHistory && (
            <>
              <span className="mr-auto text-xs text-muted-foreground">
                会话历史 · 第 {history.length} 页
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={history.length < 2}
                onClick={() => setHistory(history.slice(0, -1))}
              >
                上一页
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!current?.next}
                onClick={() => setHistory([...history, current!.next])}
              >
                下一页
              </Button>
            </>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => setHistory(readingHistory ? [] : [undefined])}
          >
            {readingHistory ? "返回本轮" : "连续阅读"}
          </Button>
        </div>
      )}
      {current?.error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
        >
          <span>{current.error}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setPage(undefined)
              setAttempt((n) => n + 1)
            }}
          >
            重试
          </Button>
        </div>
      ) : !readingHistory && record ? (
        <TraceConversation trace={record} title="本轮对话" />
      ) : readingHistory && current?.data ? (
        current.data.length ? (
          <TraceThreadConversation traces={current.data} title="会话对话" />
        ) : (
          <p className="py-3 text-xs text-muted-foreground">当前范围内没有更多对话</p>
        )
      ) : (
        <p role="status" className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          正在读取对话…
        </p>
      )}
    </div>
  )
}
