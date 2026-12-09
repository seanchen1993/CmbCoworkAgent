import { ChevronDown } from "lucide-react"
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { Message, ToolCallState } from "@/types"
import { hydrateToolCall } from "@/lib/tool-call-display-state"

const appendedCommandExit =
  /\n\[Command (succeeded|failed) with exit code (-?\d+)\](?=(?:\r?\n\[Output was truncated(?: due to size limits)?\])?(?:\r?\n)*$)/

function updateCommandOutputEdges(viewport: HTMLDivElement) {
  const { scrollTop, scrollHeight, clientHeight } = viewport
  viewport.toggleAttribute("data-fade-top", scrollTop > 1)
  viewport.toggleAttribute("data-fade-bottom", scrollHeight - scrollTop - clientHeight > 1)
}

function observeCommandOutput(viewport: HTMLDivElement | null) {
  const output = viewport?.firstElementChild
  if (!viewport || !output) return
  const observer = new ResizeObserver(() => updateCommandOutputEdges(viewport))
  observer.observe(viewport)
  observer.observe(output)
  return () => observer.disconnect()
}

// Compact terminal presentation adapted from ZCode's ExecuteCommand and ExecuteOutput
// (Apache-2.0); data and status come from CMBDevClaw's own tool result.
function commandOutput(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map(commandOutput).filter(Boolean).join("\n")
  if (value && typeof value === "object") {
    const data = value as Record<string, unknown>
    if (data.stdout != null || data.stderr != null) {
      return [data.stdout, data.stderr].map(commandOutput).filter(Boolean).join("\n")
    }
    for (const key of ["output", "text", "content", "result", "message", "rawOutput"]) {
      if (data[key] != null) return commandOutput(data[key])
    }
  }
  if (value == null) return ""
  return typeof value === "object" ? (JSON.stringify(value) ?? "") : String(value)
}

function CommandLine({ command }: { command: string }) {
  const id = useId()
  const line = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [full, setFull] = useState(false)
  useLayoutEffect(() => {
    const el = line.current
    if (!el || full) return
    const measure = () => setOverflow(el.scrollHeight > el.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [command, full])

  return (
    <div className="grid min-w-0 grid-cols-[1ch_minmax(0,1fr)] gap-x-2 gap-y-1 font-mono">
      <div
        id={id}
        ref={line}
        tabIndex={full ? 0 : undefined}
        className={`col-span-2 -mr-3 pr-3 leading-5 ${full ? "max-h-[10lh] overflow-y-auto" : "max-h-[3lh] overflow-hidden"}`}
      >
        <div className="flex min-w-0 items-start gap-2">
          <span aria-hidden="true" className="shrink-0 text-[var(--compact-subtle)]">
            $
          </span>
          <pre className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words font-mono">
            {command}
          </pre>
        </div>
      </div>
      {(overflow || full) && (
        <button
          type="button"
          aria-expanded={full}
          aria-controls={id}
          className="col-start-2 flex items-center gap-1 justify-self-start font-sans text-xs text-[var(--compact-subtle)] hover:underline"
          onClick={() => {
            if (line.current) line.current.scrollTop = 0
            setFull(!full)
          }}
        >
          {full ? "收起" : "展开命令"}{" "}
          <ChevronDown aria-hidden size={12} className={full ? "rotate-180" : ""} />
        </button>
      )}
    </div>
  )
}

export function CompactToolDetail({
  entry,
  toolState,
  result,
  isStreaming
}: {
  entry: { message: Message; slot: number }
  toolState?: ToolCallState
  result?: { content: unknown; is_error?: boolean }
  isStreaming?: boolean
}): React.JSX.Element | null {
  const raw = entry.message.tool_calls?.[entry.slot]
  const failure =
    result?.is_error ||
    toolState?.status === "failed" ||
    toolState?.status === "rejected" ||
    toolState?.status === "interrupted"
  const nativeExecute = raw?.name === "execute"
  const content = result?.content
  const output = useMemo(() => {
    if (!nativeExecute || typeof content !== "string") return commandOutput(content)
    const trailer = appendedCommandExit.exec(content)
    if (!trailer) return content
    const [marker, outcome, exitCode] = trailer
    const body = () => content.slice(0, trailer.index) + content.slice(trailer.index + marker.length)
    // Keep the exit code in the first screen of a long failure. The raw record
    // and the copy-error action both use the original result.
    if (failure && outcome === "failed") return `Exit code ${exitCode}\n${body()}`
    if (!failure && outcome === "succeeded" && exitCode === "0") return body()
    return content
  }, [content, failure, nativeExecute])
  if (!raw || (raw.name !== "execute" && raw.name !== "code_exec")) return null
  const { args } = hydrateToolCall(raw, toolState)
  const command = args.command ?? args.cmd ?? args.code ?? toolState?.command ?? toolState?.code
  const hideEmptyOutput = !result && (
    toolState
      ? toolState.status === "running" ||
        toolState.status === "queued" ||
        toolState.status === "awaiting_approval" ||
        toolState.status === "result_unloaded"
      : isStreaming === true
  )
  const displayOutput = output || (failure ? toolState?.reason : undefined)
  return (
    <div className="mb-2 min-w-0 space-y-3 rounded-xl border border-[var(--compact-rule)] bg-[var(--compact-panel)] px-4 py-3">
      <CommandLine command={typeof command === "string" ? command : commandOutput(command)} />
      {displayOutput ? (
        <div
          ref={observeCommandOutput}
          tabIndex={0}
          aria-label="命令输出"
          onScroll={(event) => updateCommandOutputEdges(event.currentTarget)}
          className="compact-command-output min-w-0 max-w-full leading-5 text-[var(--compact-subtle)]"
        >
          <pre className="m-0 whitespace-pre-wrap break-words font-mono">{displayOutput}</pre>
        </div>
      ) : (
        !hideEmptyOutput && (
          <p className="m-0 font-mono leading-5 text-[var(--compact-subtle)]">没有输出。</p>
        )
      )}
    </div>
  )
}
