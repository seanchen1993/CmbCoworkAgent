import { useEffect, useRef, useState } from "react"
import { ChevronDown, ChevronUp } from "lucide-react"
import type { DesignLiveOutput as LiveOutput } from "../../../../shared/design-live-output"
import { getChineseLabel } from "../../lib/tool-labels"
import { DesignReasoning } from "./DesignReasoning"

const labels: Record<LiveOutput["phase"], string> = {
  waiting: "等待模型继续输出",
  thinking: "模型正在思考",
  model: "正在接收模型输出",
  file: "正在生成文件内容",
  tool: "正在执行工具",
  validation: "正在检查页面",
  retry: "正在重试模型请求",
  approval: "等待操作确认"
}
const canvasToolPreparationLabels: Record<string, string> = {
  canvas_batch_edit: "正在准备批量编辑",
  canvas_plan_sections: "正在规划区块",
  canvas_plan_views: "正在规划视图",
  canvas_plan_layout: "正在规划画板布局",
  canvas_apply_variables: "正在准备变量操作"
}

export function DesignLiveOutput({ output, questionCount }: { output: LiveOutput; questionCount?: number }) {
  const [expanded, setExpanded] = useState(true)
  const [now, setNow] = useState(Date.now)
  const lines = useRef<HTMLPreElement>(null)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  useEffect(() => {
    if (lines.current) lines.current.scrollTop = lines.current.scrollHeight
  }, [output.text, expanded])
  const seconds = Math.max(0, Math.floor((now - output.updatedAt) / 1000))
  const isQuestions = questionCount !== undefined
  const responseReceived = output.responseReceivedAt !== undefined
  const toolName = output.toolName
  const toolLabel = toolName === "edit_file" ? "修改文件" : toolName && (getChineseLabel(toolName) ?? toolName)
  const toolProgress = output.canvasToolProgress
  const phaseLabel = output.activityLabel ?? (isQuestions && output.phase === "model" ? "正在生成问题" : labels[output.phase])
  const heading = toolProgress?.stage === "generating"
    ? canvasToolPreparationLabels[toolName ?? ""] ?? `正在准备工具参数${toolLabel ? ` · ${toolLabel}` : ""}`
    : `${phaseLabel}${toolLabel ? ` · ${toolLabel}` : ""}`
  const toolDetail = toolProgress?.stage === "generating"
    ? `已接收 ${toolProgress.argumentChars.toLocaleString()} 个参数字符`
    : toolProgress?.operationCount !== undefined
      ? `${toolProgress.operationCount.toLocaleString()} 项操作`
      : toolProgress?.sectionCount !== undefined
        ? `${toolProgress.sectionCount.toLocaleString()} 个区块`
        : toolProgress && "等待工具结果…"
  const outputStats = [
    output.reasoningChars ? `思考 ${output.reasoningChars.toLocaleString()} 字符` : "",
    output.chars ? `${output.reasoningChars ? "输出" : "已接收"} ${output.chars.toLocaleString()} 字符` : ""
  ].filter(Boolean).join(" · ")
  const questionPlaceholder = !responseReceived
    ? "正在等待模型响应…"
    : questionCount === 0
      ? "正在整理需求，完整问题会逐个显示…"
      : "问题正在逐个生成，可先填写已显示的问题。"
  return (
    <section aria-label="生成实时进度" data-testid="design-live-output" style={{
      marginBottom: 10, border: "1px solid var(--border)", borderRadius: 12,
      overflow: "hidden", background: "var(--background, var(--background))", minWidth: 0
    }}>
      <button type="button" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded} style={{
        display: "flex", alignItems: "center", gap: 8, width: "100%", border: 0,
        background: "transparent", padding: "9px 12px", textAlign: "left", cursor: "pointer", color: "var(--muted-foreground)", fontSize: 12
      }}>
        <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: "50%", background: "var(--primary)", flexShrink: 0 }} />
        <span style={{ flex: 1 }}>{heading}</span>
        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </button>
      {expanded && <>
        {output.reasoning && <div style={{ padding: "0 12px" }}>
          <DesignReasoning key={output.reasoningScope} id={`design-live:${output.startedAt}:${output.reasoningScope}`}
            reasoning={output.reasoning} isStreaming isThinking={output.phase === "thinking"}
            hasAnswer={output.phase !== "thinking"} />
        </div>}
        {(output.text || (!output.reasoning && !toolDetail)) && <pre ref={lines} aria-label="模型实时输出" style={{
          margin: "0 12px", height: 72, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere",
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11, lineHeight: "18px", color: "var(--muted-foreground)"
        }}>{output.text || (isQuestions ? questionPlaceholder : output.phase === "validation" ? "等待当前页面的检查结果…" : "等待可显示的模型输出…")}</pre>}
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8, padding: "7px 12px 9px", fontSize: 11, color: "var(--muted-foreground)", fontVariantNumeric: "tabular-nums" }}>
          <span>
            {toolDetail && <>{toolDetail}{outputStats && " · "}</>}
            {isQuestions && <>
              <span aria-label="模型响应状态">{responseReceived ? "已收到响应" : "等待模型响应"}</span>
              {" · "}<span aria-label="问题生成进度">已生成 {questionCount} 个问题</span>
              {outputStats ? " · " : ""}
            </>}
            {outputStats || (!isQuestions && !toolDetail && "任务正在进行")}
          </span>
          <span>{seconds < 2 ? "刚刚收到活动" : `${seconds} 秒未收到新活动`}</span>
        </div>
      </>}
    </section>
  )
}
