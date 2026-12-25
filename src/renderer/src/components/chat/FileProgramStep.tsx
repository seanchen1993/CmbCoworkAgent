import { useEffect, useState } from "react"
import { ChevronRight, Terminal } from "lucide-react"
import type { ToolCall, ToolCallStatus } from "@/types"

export function FileProgramStep({
  threadId,
  call,
  status,
  result
}: {
  threadId?: string
  call: ToolCall
  status: ToolCallStatus
  result: unknown
}) {
  const running = status === "running" || status === "queued"
  const [phase, setPhase] = useState(() => ({ step: "准备执行", started: Date.now() }))
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!running) return
    const off = window.electron.onFileProgramStep?.((event) => {
      if (event.threadId === threadId && event.id === call.id) setPhase(event)
    })
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      clearInterval(timer)
      off?.()
    }
  }, [threadId, call.id, running])
  const title = typeof call.args?.title === "string" ? call.args.title : "文件分析"
  const code = typeof call.args?.source === "string" ? call.args.source : ""
  const text = typeof result === "string" ? result : ""
  const milliseconds = text.match(/\n耗时 (\d+) ms/)?.[1]
  const elapsed = running ? now - phase.started : milliseconds ? Number(milliseconds) : undefined
  const outcome = running
    ? phase.step
    : text.startsWith("已执行 Python")
      ? "已完成"
      : text.startsWith("已取消")
        ? "已取消"
        : status === "interrupted"
          ? "已中断"
          : "未完成"
  return (
    <details
      className="group rounded-md border border-border text-xs"
      data-file-program={running ? "active" : "settled"}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2">
        <ChevronRight aria-hidden className="size-3 shrink-0 group-open:rotate-90" />
        <Terminal aria-hidden className="size-4 shrink-0 text-status-info" />
        <span className="truncate font-medium">Python · {title}</span>
        <span className="ml-auto shrink-0 text-muted-foreground">{outcome}</span>
        {elapsed !== undefined && (
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {(Math.max(0, elapsed) / 1000).toFixed(1)} 秒
          </span>
        )}
      </summary>
      <div className="space-y-2 border-t border-border p-3">
        <pre className="max-h-64 overflow-auto rounded bg-muted p-2 font-mono">
          <code>{code}</code>
        </pre>
        {text && <p className="whitespace-pre-wrap break-words">{text}</p>}
      </div>
    </details>
  )
}
