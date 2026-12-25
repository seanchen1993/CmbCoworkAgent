import { useEffect, useState } from "react"
import { ChevronRight, FileText } from "lucide-react"
import { getCollapsedToolCallSummary } from "../../../../shared/tool-call-summary"
import type { ToolCall, ToolCallStatus } from "@/types"

export function FileSkillSteps({ result }: { result: unknown }) {
  if (typeof result !== "string") return null
  return (
    <>
      {result
        .split("\n")
        .filter((line) => /^已读取技能 attachment-[a-z]+\/SKILL\.md$/.test(line))
        .map((line) => (
          <div key={line} data-file-skill className="px-3 py-1 text-xs text-muted-foreground">
            {line}
          </div>
        ))}
    </>
  )
}

function Download({ id, name }: { id: string; name: string }) {
  const [status, setStatus] = useState("")
  return (
    <button
      type="button"
      className="block px-3 py-1 text-xs text-primary underline"
      disabled={status === "保存中" || status === "已保存"}
      onClick={async () => {
        setStatus("保存中")
        try {
          setStatus(await window.electron.downloadFileProgram(id))
        } catch {
          setStatus("下载失败，请重试")
        }
      }}
    >
      下载 {name} {status}
    </button>
  )
}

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
  const [phase, setPhase] = useState(() => ({ step: "准备中", started: Date.now() }))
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
  const title = getCollapsedToolCallSummary(call)
  const code = typeof call.args?.source === "string" ? call.args.source : ""
  const text = typeof result === "string" ? result : ""
  // Keep original receipts (including older sessions) available to the model and status parser.
  const details = text
    .replace(/^可下载 .+$/gm, "")
    .replace(/^已执行 Python/, "文件处理完成")
    .replace(/^Python 执行失败/, "文件处理失败")
    .replace("请根据错误修正后重新调用 run_file_program，勿重复原脚本。", "请修正脚本后重试。")
    .replace("执行 Python 并复核产物", "处理并检查输出文件")
    .replace("执行 Python", "处理文件")
    .replace("Python 步骤", "“处理文件”步骤")
  const downloads = [...text.matchAll(/^可下载 ([\w-]+\.[a-z0-9]+) ([a-f0-9-]{36})$/gm)]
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
    <>
      <FileSkillSteps result={text} />
      {downloads.map(([, name, id]) => (
        <Download key={id} id={id} name={name} />
      ))}
      <details
        className="group rounded-md border border-border text-xs"
        data-file-program={running ? "active" : "settled"}
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2">
          <ChevronRight aria-hidden className="size-3 shrink-0 group-open:rotate-90" />
          <FileText aria-hidden className="size-4 shrink-0 text-status-info" />
          <span className="truncate font-medium">{title}</span>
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
          {details && <p className="whitespace-pre-wrap break-words">{details}</p>}
        </div>
      </details>
    </>
  )
}
