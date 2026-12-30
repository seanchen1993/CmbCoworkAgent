import { FileSkillSteps } from "./FileProgramStep"
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject
} from "react"
import {
  Search,
  Check,
  Copy,
  Globe,
  Brain,
  ChevronRight,
  ClipboardCheck,
  Workflow,
  Pencil,
  SquareTerminal
} from "lucide-react"
import {
  List,
  useDynamicRowHeight,
  type ListImperativeAPI,
  type RowComponentProps
} from "react-window"
import type { ChatSearchLocation } from "../../../../shared/chat-search-types"
import { MAX_COMPACT_WRITE_TARGETS, type CompactWriteCall } from "../../../../shared/turn-file-changes"
import type { Message, ToolCall, ToolCallState, ToolCallStatus } from "@/types"
import { emitOpenResourcePreview, openToolFilePreview } from "@/lib/resource-preview-events"
import { compactFilePathKey, type CompactGroup, type CompactItem } from "@/lib/compact-tool-projection"
import type { CompactGroupReadingState, CompactGroupScrollAnchor } from "@/lib/compact-tool-reading"
import { isBtwThreadId } from "../../../../shared/btw-chat"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import { normalizeVisibleReasoningText } from "@/lib/message-display-visibility"
import { canPreviewRecordedWorkspacePath, compactWorkspaceRequestPath, resolveResourcePreviewPaths } from "@/lib/resource-preview-paths"
import { CompactFileIcon } from "./CompactFileIcon"
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from "@/components/ui/tooltip"
import { ChatSearchContext } from "./ChatSearchContext"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { ToolCallRenderer } from "./ToolCallRenderer"
import { compactEditOccurrences, compactSubmissionPreview, workflowDraftDiagnostic, hasCompactFileMutationReceipt, hydrateToolCall } from "@/lib/tool-call-display-state"
import { countRequestedEditLines, type SavedEditReplacement } from "@/lib/diff-utils"
import { CompactEditDetail, openCompactFileForTool, readCompactFileReview } from "./compact-edit-detail"
import { CodeViewer } from "../tabs/CodeViewer"
import { compactPhaseSummary, toolPhaseLabel } from "@/lib/live-tool-phases"
import { CompactToolDetail } from "./compact-tool-detail"
import { useThrottledStreamingText } from "./StreamingMarkdown"
import { buildStreamingMarkdownRenderPlan } from "@/lib/streaming-markdown-schedule"
import "./compact-tool-group.css"

type Result = { content: unknown; is_error?: boolean }

// A sibling finishing rebuilds the result map, including unchanged receipts.
function sameFileReceipt(a?: Result, b?: Result) {
  return a?.content === b?.content && a?.is_error === b?.is_error
}

interface GroupProps {
  group: CompactGroup
  threadId: string
  messages: readonly Message[]
  assistantReplayContent?: ReadonlyMap<string, Message["content"]>
  toolStates?: ReadonlyMap<string, ToolCallState>
  toolResults?: ReadonlyMap<string, Result>
  transcriptFilePreview?: "workspace" | "tool"
  onOpenAgentFile?: (path: string, trigger: HTMLButtonElement | null) => void
  expanded?: boolean
  readingState?: CompactGroupReadingState
  onDetailsChange?: (openDetails: ReadonlySet<string>) => void
  onExpandedChange?: (open: boolean, openDetails: ReadonlySet<string>) => void
  revealKey?: string | null
  revealVersion?: unknown
  searchLocation?: ChatSearchLocation
}

interface GroupContext extends GroupProps {
  editPaths: ReadonlyMap<string, string>
  isEditSourceCurrent: (key: string, result?: Result) => boolean
  onResolvedEditPath: (key: string, path: string | undefined, result?: Result) => void
}

const leadingIcons = {
  run: SquareTerminal,
  explore: Search,
  change: Pencil,
  reasoning: Brain
}
const issues: Partial<Record<ToolCallStatus, string>> = {
  rejected: "已拒绝",
  failed: "执行失败",
  interrupted: "已中断"
}
const summaryCategory = { 查阅: "explore", 执行: "run", 修改: "change" } as const
const verbs: Record<string, [string, string]> = {
  read_attachment_text: ["正在查阅", "已查阅"],
  view_attachment_image: ["正在查看", "已查看"],
  read_file: ["正在读取", "已读取"],
  ls: ["正在搜索", "已搜索"],
  grep: ["正在搜索", "已搜索"],
  glob: ["正在搜索", "已搜索"],
  web_fetch: ["正在抓取", "网页抓取"],
  web_search: ["正在搜索", "已搜索"],
  write_file: ["写入", "已写入"],
  edit_file: ["编辑", "已编辑"],
  execute: ["正在执行", "已执行"],
  // Older script receipts contain only stdout, including scripts which were denied.
  code_exec: ["正在执行", "脚本调用"]
}
const virtualizeAt = 64

function isInFlightEdit(status: ToolCallStatus | undefined): boolean {
  return status === "running" || status === "awaiting_approval"
}

function iconOf(item: CompactItem, messages: GroupProps["messages"]) {
  return messages[item.messageIndex]?.tool_calls?.[item.slot]?.name === "web_fetch"
    ? Globe
    : leadingIcons[item.category]
}

function statusOf(
  item: CompactItem,
  running: boolean,
  toolStates: GroupProps["toolStates"],
  toolResults: GroupProps["toolResults"]
): ToolCallStatus {
  const result = toolResults?.get(item.key)
  const status = toolStates?.get(item.key)?.status
  if (status === "rejected" || status === "interrupted") return status
  if (result?.is_error) return "failed"
  return (
    status ??
    (result || item.slot < 0 ? "completed" : running ? "running" : "interrupted")
  )
}

function reasoningText(message: Message | undefined, props: GroupProps): string {
  const explicit = normalizeVisibleReasoningText(message?.reasoning)
  if (explicit || !message || !isBtwThreadId(props.threadId)) return explicit

  const content = props.assistantReplayContent?.get(message.id) ?? message.content
  return typeof content === "string" ? splitBotInlineReasoning(content).reasoning : ""
}

function compactToolActionText(name: string, arg: (key: string) => string): string {
  switch (name) {
    case "view_attachment_image": return "附件图片"
    case "read_attachment_text":
      switch (arg("op")) {
        case "structure": return "附件结构"
        case "table": return "表格数据"
        case "search": return "附件中的匹配内容"
        case "tail": return "附件末尾"
        default: return "附件正文"
      }
    case "read_file": case "write_file": case "edit_file":
      if (arg("path") || arg("file_path")) return ""
      break
    case "ls": case "glob": case "grep": case "web_search": case "web_fetch":
    case "code_exec": case "execute":
      break
    default:
      return ""
  }
  return arg("description") || arg("command") ||
    (name === "code_exec" ? arg("code").slice(0, 256).trimStart().split(/\r?\n/, 1)[0] : "") ||
    arg("pattern") || arg("query") || arg("url") || arg("path") || arg("file_path") || arg("language")
}

function activityOf(item: CompactItem, props: GroupProps, actualPath?: string) {
  if (item.slot < 0) {
    const message = props.messages[item.messageIndex]
    const thinking =
      props.group.running &&
      props.group.items.at(-1)?.key === item.key &&
      !message?.end_at
    // The collapsed line shows only the tail of the last non-empty reasoning line.
    const tail = thinking
      ? reasoningText(message, props).slice(-512)
      : ""
    const status: ToolCallStatus = thinking ? "running" : "completed"
    return {
      label: thinking ? "正在思考" : "思考",
      target: thinking
        ? tail.slice(Math.max(tail.lastIndexOf("\n"), tail.lastIndexOf("\r")) + 1).trim()
        : "持续了几秒",
      path: undefined,
      callId: undefined,
      applied: false,
      status
    }
  }
  const call = props.messages[item.messageIndex]?.tool_calls?.[item.slot]
  const state = props.toolStates?.get(item.key)
  const name = call?.name || state?.name || ""
  const args = call?.args
  const arg = (key: string) => {
    const value = args?.[key] ?? state?.args?.[key]
    if (typeof value === "string" && value) return value
    if (key === "command") return state?.command || ""
    if (key === "code") return state?.code || ""
    if (key === "file_path") return state?.filePath || ""
    return ""
  }
  const filename = actualPath || arg("path") || arg("file_path") || state?.filePath || ""
  const path =
    (name === "read_file" || name === "write_file" || name === "edit_file") && filename
      ? filename
      : undefined
  const target = path
    ? path.split(props.group.windowsPaths ? /[/\\]/ : "/").filter(Boolean).at(-1) || path
    : compactToolActionText(name, arg) || filename
  const status = statusOf(item, props.group.running, props.toolStates, props.toolResults)
  const applied = item.category === "change" && status === "completed" &&
    hasCompactFileMutationReceipt(name, props.toolResults?.get(item.key)?.content)
  const label = toolPhaseLabel(state) ||
    (status === "awaiting_approval" && "等待确认") ||
    (status === "returned" && "已返回，等待汇总") ||
    (status === "queued" && "等待执行") ||
    ((issues[status] || status === "result_unloaded") && verbs[name]?.[1].replace(/^已/, "")) ||
    (name === "edit_file" && isInFlightEdit(status) && "正在编辑") ||
    verbs[name]?.[status === "running" || (item.category === "change" && !applied) ? 0 : 1] || name
  const search = ["grep", "glob", "web_search"].includes(name)
  return {
    label,
    target: name === "ls" ? (filename ? `列出 ${filename}` : "列出")
      : search ? (target ? `查找 ${target}` : "查找") : target,
    path,
    callId: call?.id,
    applied,
    status
  }
}

function useRequestedEditCounts(item: CompactItem | undefined, props: GroupProps) {
  const state = props.group.running && item ? props.toolStates?.get(item.key) : undefined
  const call = item && isInFlightEdit(state?.status) && !props.toolResults?.has(item.key)
    ? props.messages[item.messageIndex]?.tool_calls?.[item.slot] : undefined
  const args = call?.name === "edit_file" ? state?.args ?? call.args : undefined
  const before = args?.old_string ?? args?.old_str
  const after = args?.new_string ?? args?.new_str
  return useMemo(() => countRequestedEditLines(before, after), [before, after])
}

function EditLineCounts({ counts, estimated }: {
  counts?: { added: number; removed: number }
  estimated?: boolean
}) {
  if (!counts || (!counts.added && !counts.removed)) return null
  return (
    <span className="compact-stats flex shrink-0 items-center gap-1 tabular-nums"
      title={estimated ? "预计变更行数（按请求内容）" : undefined}>
      {counts.added > 0 && <span className="text-status-nominal-foreground">+{counts.added}</span>}
      {counts.removed > 0 && <span className="text-status-critical-foreground">−{counts.removed}</span>}
    </span>
  )
}

function RequestedEditLineCounts({ item, context }: { item: CompactItem; context: GroupContext }) {
  const counts = useRequestedEditCounts(item, context)
  return counts && <EditLineCounts counts={counts} estimated />
}

// Hold only short action descriptors. Streaming changes to the same action render immediately
// and never enter the queue. Background timer drift skips intermediate, now-stale actions.
function RunningActivity({
  activity,
  windowsPaths,
  pendingCounts
}: {
  windowsPaths?: boolean
  pendingCounts?: ReturnType<typeof useRequestedEditCounts>
  activity: {
    key: string
    category: CompactItem["category"]
    icon: ReturnType<typeof iconOf>
    reasoningTiming?: CompactItem["reasoningTiming"]
  } & ReturnType<typeof activityOf>
}) {
  const [frame, setFrame] = useState<{ shown: typeof activity; previous?: typeof activity }>({
    shown: activity
  })
  const pending = useRef<(typeof activity)[]>([])
  const timer = useRef<number | undefined>(undefined)
  const displayedKey = useRef(activity.key)
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
  useEffect(() => {
    if (reduced || displayedKey.current === activity.key) return
    const queue = pending.current
    if (queue[0]?.key === activity.key) queue[0] = activity
    else queue[Math.min(queue.length, 1)] = activity
    if (timer.current !== undefined) return
    function advance(deadline: number) {
      timer.current = undefined
      const next = performance.now() - deadline > 250 ? queue.splice(0).at(-1) : queue.shift()
      if (!next) return
      displayedKey.current = next.key
      setFrame(({ shown }) => ({ shown: next, previous: shown }))
      const until = performance.now() + 800
      timer.current = window.setTimeout(() => advance(until), 800)
    }
    const now = performance.now()
    timer.current = window.setTimeout(() => advance(now), 0)
  }, [activity, reduced])
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const current = reduced || activity.key === frame.shown.key ? activity : frame.shown
  function line(value: typeof activity, leaving = false) {
    const Icon = value.icon
    const issue = issues[value.status]
    return (
      <span
        className="compact-activity"
        key={value.key}
        data-leaving={leaving || undefined}
        aria-hidden={leaving || undefined}
      >
        <Icon aria-hidden className="compact-leading-icon" />
        <span className="compact-static-label">{value.label}</span>
        {value.path && <CompactFileIcon path={value.path} windowsPaths={windowsPaths} />}
        {value.category === "reasoning" ? (
          <ReasoningTarget live={value.status === "running"} open={false} text={value.target} timing={value.reasoningTiming} />
        ) : (
          <span className="compact-activity-target">{value.target}</span>
        )}
        {!leaving && value.key === activity.key && pendingCounts && <EditLineCounts counts={pendingCounts} estimated />}
        {issue && <span className="compact-activity-issue">{issue}</span>}
      </span>
    )
  }
  return (
    <span
      className="compact-activity-window"
      data-rolling={!reduced && frame.previous ? true : undefined}
      onAnimationEnd={(event) => {
        if (event.animationName === "compact-activity-out") setFrame(({ shown }) => ({ shown }))
      }}
    >
      {!reduced && frame.previous && line(frame.previous, true)}
      {line(current)}
    </span>
  )
}

function durationText(durationMs?: number) {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return ""
  const total = Math.max(1, Math.round(durationMs / 1000))
  return [
    [Math.floor(total / 86400), "天"],
    [Math.floor((total % 86400) / 3600), "小时"],
    [Math.floor((total % 3600) / 60), "分"],
    [total % 60, "秒"]
  ]
    .filter(([value]) => value)
    .slice(0, 2)
    .map(([value, unit]) => `${value} ${unit}`)
    .join(" ")
}

export function CompactWorkedHeader({
  durationMs,
  expanded,
  interrupted,
  onToggle
}: {
  durationMs?: number
  expanded: boolean
  interrupted?: boolean
  onToggle?: () => void
}) {
  const text = interrupted
    ? "已停止"
    : ["已工作", durationText(durationMs)].filter(Boolean).join(" ")
  return (
    <div className="compact-worked">
      {onToggle ? (
        <button type="button" aria-expanded={expanded} onClick={onToggle}>
          {text}
          <ChevronRight aria-hidden className="compact-worked-chevron" />
        </button>
      ) : (
        <span>{text}</span>
      )}
    </div>
  )
}

function ReasoningTarget({ live, open, text, timing }: {
  live: boolean
  open: boolean
  text: string
  timing?: CompactItem["reasoningTiming"]
}) {
  const [, setTime] = useState(0)
  useEffect(() => {
    if (!live || !open || !timing) return
    const timer = window.setInterval(() => setTime(performance.now()), 1000)
    return () => window.clearInterval(timer)
  }, [live, open, timing])
  if (!live || open) {
    const end = live ? performance.now() : timing?.endedAt
    const seconds = timing && end !== undefined
      ? Math.max(1, Math.ceil((end - timing.startedAt) / 1000)) : undefined
    return <span>{seconds === undefined ? "持续了几秒" : `持续了 ${seconds} 秒`}</span>
  }
  return (
    <span className="compact-reasoning-tail">
      <span>{text}</span>
    </span>
  )
}

function ToolFailure({
  label,
  result,
  state
}: {
  label: string
  result?: Result
  state?: ToolCallState
}) {
  const [copied, setCopied] = useState(false)
  const raw = Array.isArray(result?.content)
    ? result.content.find(
        (block) =>
          block && (typeof block === "string" || block.type === "error" || block.type === "text")
      )
    : result?.content
  const reason =
    (typeof raw === "string"
      ? raw
      : raw && typeof raw === "object"
        ? [raw.message, raw.error, raw.text].find((value) => typeof value === "string")
        : undefined) ?? state?.reason
  if (!reason) return <span className="compact-issue">{label}</span>
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(reason)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }
  return (
    <TooltipProvider>
      <Tooltip
        onOpenChange={(value) => {
          if (!value) setCopied(false)
        }}
      >
        <TooltipTrigger asChild>
          <button
            type="button"
            className="compact-issue compact-failure-trigger"
            aria-label={copied ? `${label}，错误信息已复制` : label}
            aria-description="按 Enter 或空格复制错误信息"
            onClick={(event) => {
              event.preventDefault()
              void copy()
            }}
          >
            {label}
          </button>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          align="start"
          className="compact-failure-tooltip flex max-w-96 items-center gap-2"
        >
          <span className="line-clamp-3 min-w-0 whitespace-pre-wrap break-words">{reason}</span>
          <button
            type="button"
            title={copied ? "已复制" : "复制错误信息"}
            aria-label={copied ? "已复制" : "复制错误信息"}
            onClick={() => void copy()}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

const SubmissionContent = memo(function SubmissionContent({ value }: { value: string | ToolCall["args"] }) {
  const content = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  let prose = typeof value === "string"
  if (prose && /^\s*(?:\{|\[)/.test(content)) {
    try {
      // Validate once but highlight the source, so long numeric IDs stay exact.
      JSON.parse(content)
      prose = false
    } catch {
      // Plain text can also start with a bracket.
    }
  }

  return prose ? (
    <p className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-background-elevated px-4 py-3 text-sm leading-5 text-foreground">{content}</p>
  ) : (
    <div className="compact-workflow-json overflow-hidden rounded-xl border border-border bg-background-elevated">
      <CodeViewer filePath="result.json" content={content} hideHeader />
    </div>
  )
})

// Workflow compilation and result submission are standalone rows, including inside an agent transcript.
export function CompactWorkflowToolRow({ call, result, status, draftContext, submissionText, expanded, onToggle }: {
  call: ToolCall
  result?: Result
  status: ToolCallStatus
  draftContext?: React.ReactNode
  submissionText?: string
  expanded: boolean
  onToggle: () => void
}) {
  const [copied, setCopied] = useState(false)
  const submission = call.name === "structured_output"
  const receipt = typeof result?.content === "string" ? result.content : ""
  const draft = !submission && workflowDraftDiagnostic(receipt)
  const failed = Boolean(result?.is_error) || status === "failed"
  const stopped = status === "interrupted" || status === "rejected"
  const pending = status === "running" || status === "queued" || status === "awaiting_approval"
  let label = "工作流"
  if (submission) {
    if (failed) label = "提交被驳回"
    else if (stopped) label = "提交已停止"
    else if (status === "result_unloaded") label = "提交结果"
    else label = pending ? "正在提交结果" : "已提交结果"
  } else if (draft) label = "工作流草稿"
  else if (status === "awaiting_approval") label = "工作流待确认"
  else if (pending) label = "正在校验工作流"

  const Icon = submission ? ClipboardCheck : Workflow
  const preview = useMemo(() => {
    if (submission) return submissionText?.trimStart() ?? compactSubmissionPreview(call.args)
    if (draft) return ""
    return typeof call.args.scriptPath === "string" ? call.args.scriptPath : ""
  }, [submission, submissionText, draft, call.args])
  const script = typeof call.args.script === "string" ? call.args.script : ""
  const expandable = submission ? !failed && (!pending || Object.keys(call.args).length > 0) : !pending || status === "awaiting_approval"
  const heading = (
    <>
      <Icon aria-hidden className="compact-leading-icon" />
      <span className="shrink-0">{label}</span>
      {preview && <span className="truncate">{preview.length > 160 ? preview.slice(0, 160) + "…" : preview}</span>}
    </>
  )
  return (
    <div className="compact-tools">
      <div className="compact-line" data-state={failed ? "failed" : status}>
        {expandable ? (
          <button type="button" className="compact-entry-toggle" aria-expanded={expanded}
            aria-label={`${expanded ? "收起" : "展开"}${label}调用`} onClick={onToggle}>
            {heading}
            <ChevronRight aria-hidden className="compact-chevron" />
          </button>
        ) : <span className="compact-activity">{heading}</span>}
        {draft ? (
          <span className="flex shrink-0 items-center gap-2" title={receipt}>
            {draftContext ?? <span aria-hidden className="size-2 rounded-full border border-status-warning-foreground" />}
            <span>{draft.startsWith("invalid meta:") ? draft.split("; ").length + " 处待修正" : "待修正"}</span>
            <span>未运行</span>
          </span>
        ) : failed && <ToolFailure label="失败" result={result} />}
        {status === "result_unloaded" && <span className="shrink-0 whitespace-nowrap">结果未载入</span>}
        {stopped && !submission && <span>{status === "rejected" ? "已拒绝" : "已停止"}</span>}
      </div>
      {expanded && expandable && (
        <div className="my-2 min-w-0 space-y-2">
          {submission ? (
            <>
              <div className="text-xs text-muted-foreground">提交内容</div>
              <SubmissionContent value={submissionText ?? call.args} />
            </>
          ) : (
            <>
              {script && <div className="overflow-hidden rounded-xl border border-border bg-background-elevated">
                <div className="flex items-center justify-between px-3 pt-2 text-xs text-muted-foreground">
                  <span>JavaScript</span>
                  <button type="button" aria-label={copied ? "已复制脚本" : "复制脚本"}
                    onClick={() => void navigator.clipboard.writeText(script).then(() => setCopied(true), () => setCopied(false))}>
                    {copied ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>
                <div className="compact-workflow-script"><CodeViewer filePath="workflow.js" content={script} showLineNumbers /></div>
              </div>}
              {!script && Object.keys(call.args).length > 0 && <pre className="max-h-60 overflow-auto">{JSON.stringify(call.args, null, 2)}</pre>}
              {receipt && <>
                {failed && <div className="text-xs text-muted-foreground">{draft ? "编译反馈" : "错误"}</div>}
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-background-elevated px-3 py-2">{receipt}</pre>
              </>}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function nearbyFileEdits(
  group: CompactGroup, messages: GroupProps["messages"], results: GroupProps["toolResults"],
  paths: GroupContext["editPaths"], item: CompactItem
): SavedEditReplacement["neighbors"] {
  const path = paths.get(item.key)
  if (!path || group.running || group.items.length > 32) return undefined
  const edits: NonNullable<SavedEditReplacement["neighbors"]>[number][] = []
  for (const neighbor of group.items) {
    // Calls within one assistant message may have run in parallel.
    if (neighbor.messageIndex === item.messageIndex || paths.get(neighbor.key) !== path) continue
    const call = messages[neighbor.messageIndex]?.tool_calls?.[neighbor.slot]
    if (call?.name !== "edit_file") continue
    const result = results?.get(neighbor.key)
    const occurrences = !result?.is_error && compactEditOccurrences(result?.content)
    const before = call.args?.old_string ?? call.args?.old_str
    const after = call.args?.new_string ?? call.args?.new_str
    if (!occurrences || typeof before !== "string" || !before || typeof after !== "string") continue
    edits.push({ before, after, occurrences, alreadyApplied: neighbor.messageIndex < item.messageIndex })
  }
  return edits.length ? edits : undefined
}

function CompactPathTooltip({ path, children }: { path: string; children: React.ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-[min(240px,calc(100vw_-_16px))] break-all text-center">
        {path}
      </TooltipContent>
    </Tooltip>
  )
}

function replacementForPreview(context: GroupContext, item: CompactItem): SavedEditReplacement | undefined {
  const call = context.messages[item.messageIndex]?.tool_calls?.[item.slot]
  if (call?.name !== "edit_file") return undefined
  const result = context.toolResults?.get(item.key)
  const occurrences = result?.is_error ? undefined : compactEditOccurrences(result?.content)
  const before = call.args?.old_string ?? call.args?.old_str
  const after = call.args?.new_string ?? call.args?.new_str
  if (!occurrences || typeof before !== "string" || typeof after !== "string") return undefined
  return { before, after, occurrences, neighbors: nearbyFileEdits(
    context.group, context.messages, context.toolResults, context.editPaths, item
  ) }
}

function CompactItemRow({
  item,
  context,
  open,
  onToggle,
  standalone,
  virtualRow
}: {
  item: CompactItem
  context: GroupContext
  open: boolean
  onToggle: () => void
  standalone?: boolean
  virtualRow?: Pick<RowComponentProps<GroupItemsProps>, "style" | "ariaAttributes">
}) {
  const message = context.messages[item.messageIndex]
  const detailId = useId()
  const [recordOpen, setRecordOpen] = useState(false)
  const recordTrigger = useRef<HTMLButtonElement>(null)
  const recordReturnFocus = useRef<HTMLButtonElement>(null)
  const openCallRecord = (trigger = recordTrigger.current) => {
    recordReturnFocus.current = trigger
    setRecordOpen(true)
  }
  const result = context.toolResults?.get(item.key)
  const [reviewedFile, setReviewedFile] = useState<{
    key: string
    result: typeof result
    counts?: { added: number; removed: number }
  }>()
  const fileReview = reviewedFile?.key === item.key && sameFileReceipt(reviewedFile.result, result) ? reviewedFile : undefined
  const editCounts = fileReview?.counts
  const slotCall = message?.tool_calls?.[item.slot]
  const { label: collapsedLabel, path, target: collapsedTarget, callId, applied, status } = activityOf(item, context)
  const agentChange = (context.onOpenAgentFile || context.transcriptFilePreview) && item.category === "change"
  const agentRead = context.onOpenAgentFile && item.category === "explore" && path && result && status === "completed"
  const completedChange = item.category === "change" &&
    status === "completed" && Boolean(path && callId)
  const standaloneChange = standalone && completedChange && !agentChange
  const before = slotCall?.args?.old_string ?? slotCall?.args?.old_str
  const after = slotCall?.args?.new_string ?? slotCall?.args?.new_str
  const occurrences = slotCall?.name === "edit_file" ? compactEditOccurrences(result?.content) : undefined
  const isEdit = slotCall?.name === "edit_file"
  const reviewId = !agentChange && !result?.is_error && (isEdit
    ? occurrences || hasCompactFileMutationReceipt("edit_file", result?.content)
    : applied) ? callId : undefined
  const { threadId } = context
  const messageId = message?.id
  const itemKey = item.key
  const { group, messages, toolResults, editPaths } = context
  const running = group.running
  const neighbors = useMemo(
    () => open && occurrences ? nearbyFileEdits(group, messages, toolResults, editPaths, item) : undefined,
    [open, occurrences, group, messages, toolResults, editPaths, item]
  )
  const applyFileReview = useEffectEvent((review: Awaited<ReturnType<typeof readCompactFileReview>>) => {
    const counts = review?.counts
    if (counts || !running) setReviewedFile({ key: itemKey, result, counts })
    if (review?.path) context.onResolvedEditPath(itemKey, review.path, result)
  })
  useEffect(() => {
    if (!reviewId || !messageId || fileReview || open) return
    const request = new AbortController()
    // While tools are still writing, use only recorded per-call counts. A legacy
    // turn diff can include only some of the edits until the turn has finished.
    const replacement = !running && occurrences && typeof before === "string" && typeof after === "string"
      ? { before, after, occurrences } : undefined
    void readCompactFileReview(threadId, messageId, reviewId, replacement, request.signal).then((review) => {
      if (!request.signal.aborted) applyFileReview(review)
    })
    return () => request.abort()
  }, [threadId, messageId, reviewId, before, after, occurrences, result?.content, result?.is_error, itemKey, fileReview, open, running])
  const onResolvedPath = useCallback((path: string | undefined) => {
    context.onResolvedEditPath(item.key, path, result)
    if (standaloneChange && open) {
      setReviewedFile(previous => previous?.key === item.key && sameFileReceipt(previous.result, result)
        ? previous : { key: item.key, result })
    }
  }, [context.onResolvedEditPath, item.key, result, standaloneChange, open])
  const isSourceCurrent = () => context.isEditSourceCurrent(item.key, result)
  if (!message) return null
  const actualPath = context.editPaths.get(item.key)
  const checkingFile = standaloneChange && reviewId && !fileReview && !actualPath
  const workspacePath = context.group.workspacePath
  const platform = window.electron?.process?.platform ?? "linux"
  // A workflow agent can run in its own checkout. Its tool ID cannot identify a file in the parent thread.
  const agentRequestPath = (agentRead || (agentChange && completedChange && applied)) && path && workspacePath &&
    canPreviewRecordedWorkspacePath(path, platform) &&
    resolveResourcePreviewPaths(path, workspacePath, platform, "absolute").inWorkspace
    ? path : undefined
  const parentRequest = recordOpen && context.onOpenAgentFile && !agentRequestPath && (agentRead || (agentChange && completedChange && applied)) && path && workspacePath
    ? compactWorkspaceRequestPath(path, workspacePath, platform) : undefined
  const recordedFile = context.transcriptFilePreview && status === "completed" && result && path && callId &&
    (slotCall?.name === "read_file" || slotCall?.name === "write_file" || slotCall?.name === "edit_file")
  // The sandbox maps these transcript paths to managed storage outside the displayed namespace.
  const virtualFile = recordedFile && path.startsWith("/large_tool_results/")
  const recordedWorkspaceFile = recordedFile && !virtualFile && compactWorkspaceRequestPath(path, workspacePath, platform)
  // A Team worker's tool call belongs to its own runtime, outside the parent's file grant registry.
  const previewRecordedFile = recordedFile && !virtualFile && (recordedWorkspaceFile || context.transcriptFilePreview === "tool")
  const showOriginalFile = (recordedFile && !previewRecordedFile) ||
    (!agentRequestPath && (agentRead || (completedChange && !checkingFile && !actualPath)))
  const liveReasoning = item.slot < 0 && collapsedLabel === "正在思考"
  const label = liveReasoning && open ? "思考" : collapsedLabel
  // The expanded command already prints its complete command line. Keep a supplied description
  // above it, including when its original call was hydrated later from tool state.
  const description =
    message.tool_calls?.[item.slot]?.args?.description ??
    context.toolStates?.get(item.key)?.args?.description
  const target =
    open && item.category === "run"
      ? typeof description === "string"
        ? description
        : ""
    : checkingFile ? "" : actualPath ? activityOf(item, context, actualPath).target : collapsedTarget
  const issue = issues[status]
  const isStatic = agentChange || item.category === "explore" ||
    (item.category === "change" && (status !== "completed" || !path || !callId))
  const recordable = item.slot >= 0
  const preview = Boolean(path && callId && (item.category === "explore"
    ? !context.onOpenAgentFile && !context.transcriptFilePreview
    : completedChange && actualPath))
  const fileControl = recordedFile || preview || showOriginalFile || Boolean(agentRequestPath)
  const fileDisclosure = !isStatic && fileControl && item.category === "change"
  const Icon = iconOf(item, context.messages)
  const detail = open && item.category === "run" && (
    <CompactToolDetail
      entry={{ message, slot: item.slot }}
      toolState={context.toolStates?.get(item.key)}
      result={result}
      isStreaming={status === "running"}
    />
  )
  const hit = item.key === context.revealKey && context.searchLocation
  const targetText = (
    <>
      {path && <CompactFileIcon path={actualPath ?? path} windowsPaths={context.group.windowsPaths} />}
      {item.slot < 0
        ? <ReasoningTarget key={item.key} live={liveReasoning} open={open} text={target} timing={item.reasoningTiming} />
        : <span>{showOriginalFile || (agentChange && agentRequestPath) ? `请求 ${target}` : target}</span>}
    </>
  )
  const disclosure = !isStatic && (
    <button
      type="button"
      data-category={item.category}
      className={fileDisclosure ? "compact-entry-toggle compact-file-disclosure" : "compact-entry-toggle"}
      aria-controls={detailId}
      aria-expanded={open}
      aria-label={`${open ? "收起" : "查看"}详情 · ${label} ${target}`}
      onClick={onToggle}
    >
      {!fileDisclosure && (
        <>
          {standalone && <Icon aria-hidden className="compact-leading-icon" />}
          <span>{label}</span>
          {!fileControl && target && (
            <span className="compact-target" title={path || target}>
              {targetText}
            </span>
          )}
        </>
      )}
      <ChevronRight aria-hidden className="compact-chevron" />
    </button>
  )
  const recordMenu = recordable ? {
    title: "右键查看原始调用记录",
    onContextMenu: (event: React.MouseEvent) => {
      if (!window.getSelection()?.isCollapsed) return
      event.preventDefault()
      openCallRecord()
    }
  } : undefined
  const heading = (
    <div
      className="compact-line"
      data-state={liveReasoning && open ? "completed" : status}
      data-file-link={fileControl ? "" : undefined}
      data-edit-disclosure={fileDisclosure ? "" : undefined}
      {...(item.category !== "change" && recordMenu)}
      onClick={fileDisclosure ? (event) => {
        const line = event.currentTarget
        if (!(event.target instanceof Element) || !line.contains(event.target) ||
          event.target.closest("button") || window.getSelection()?.isCollapsed === false) return
        const toggle = line.querySelector<HTMLButtonElement>(".compact-file-disclosure")
        toggle?.focus({ preventScroll: true })
        onToggle()
      } : undefined}
    >
      {isStatic || fileDisclosure ? (
        <>
          {standalone && <Icon aria-hidden className="compact-leading-icon" />}
          <span className="compact-static-label">{label}</span>
          {!fileControl && target && (path ? (
            <CompactPathTooltip path={path}><span className="compact-file">{targetText}</span></CompactPathTooltip>
          ) : <span className="compact-target" title={target}>{targetText}</span>)}
        </>
      ) : disclosure}
      {fileControl && <CompactPathTooltip path={agentRequestPath ? `请求路径 ${agentRequestPath}` : (actualPath ?? path)!}>
        <button
          type="button"
          className="compact-file"
          aria-label={previewRecordedFile ? `预览 ${path}` : showOriginalFile ? `查看 ${path} 的原始调用`
            : agentRequestPath ? `打开请求路径 ${agentRequestPath}` : `预览 ${actualPath ?? path}`}
          aria-haspopup={!previewRecordedFile && showOriginalFile ? "dialog" : undefined}
          onClick={(event) => {
            if (previewRecordedFile && path && callId) {
              if (recordedWorkspaceFile) {
                emitOpenResourcePreview({ threadId: context.threadId, filePath: recordedWorkspaceFile.fullPath, workspacePathKind: "absolute" })
              } else {
                openToolFilePreview(context.threadId, callId, path, { requireRecordedPath: true, workspacePath })
              }
              return
            }
            if (showOriginalFile) {
              openCallRecord(event.currentTarget)
              return
            }
            if (agentRequestPath) {
              context.onOpenAgentFile?.(agentRequestPath, event.currentTarget)
              return
            }
            void openCompactFileForTool(
              context.threadId,
              message.id,
              result && status === "completed" ? callId : undefined,
              path!,
              event.currentTarget,
              item.category === "change"
                ? { expectedPath: actualPath, isSourceCurrent, onResolvedPath,
                    write: slotCall?.name === "write_file" ? true : undefined,
                    replacement: replacementForPreview(context, item) }
                : item.category === "explore" ? { readWorkspacePath: context.group.workspacePath } : undefined
            )
          }}
        >
          {targetText}
        </button>
      </CompactPathTooltip>}
      {status === "completed" && editCounts && <EditLineCounts counts={editCounts} />}
      {isInFlightEdit(status) && slotCall?.name === "edit_file" && (
        <RequestedEditLineCounts item={item} context={context} />
      )}
      {fileDisclosure && disclosure}
      {status === "result_unloaded" && <span className="shrink-0 whitespace-nowrap">结果未载入</span>}
      {issue && (
        <ToolFailure label={issue} result={result} state={context.toolStates?.get(item.key)} />
      )}
      {recordable && (
        <button
          ref={recordTrigger}
          type="button"
          className="sr-only focus:not-sr-only"
          aria-haspopup="dialog"
          onClick={(event) => openCallRecord(event.currentTarget)}
        >
          查看原始调用记录
        </button>
      )}
    </div>
  )
  return (
    <div
      {...virtualRow?.ariaAttributes}
      style={virtualRow?.style}
      className={standalone ? "compact-entry" : "compact-entry compact-group-child"}
      data-compact-call-key={item.key}
      data-compact-source-message-id={message.id}
      data-compact-search-hit={hit ? "" : undefined}
    >
      {item.category === "change" ? <div className="compact-change-heading" {...recordMenu}>{heading}</div> : heading}
      {recordOpen && recordable && (
        <Dialog open onOpenChange={setRecordOpen}>
          <DialogContent
            aria-describedby={undefined}
            className="max-h-[85vh] max-w-2xl overflow-y-auto"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              // Radix restores focus asynchronously. The user may have reached another control.
              if (document.activeElement !== document.body) return
              const trigger = recordReturnFocus.current
              const focusTarget = trigger?.isConnected ? trigger : recordTrigger.current
              focusTarget?.focus({ preventScroll: true })
            }}
          >
            <DialogTitle>原始调用记录</DialogTitle>
            {parentRequest && (
              <button type="button" className="justify-self-start text-sm text-muted-foreground hover:underline"
                onClick={() => {
                  setRecordOpen(false)
                  context.onOpenAgentFile?.(parentRequest.fullPath, recordReturnFocus.current ?? recordTrigger.current)
                }}>
                在父工作区打开请求路径
              </button>
            )}
            <ToolCallRenderer
              initiallyExpanded
              threadId={context.threadId}
              toolCall={hydrateToolCall(
                message.tool_calls![item.slot],
                context.toolStates?.get(item.key)
              )}
              result={result?.content}
              isError={Boolean(result && (result.is_error || issue))}
              status={status}
            />
          </DialogContent>
        </Dialog>
      )}
      {hit && <ChatSearchContext location={hit} />}
      {open && !isStatic && (
        <div id={detailId} className="compact-entry-detail">
          {item.slot < 0 ? (
            <CompactReasoningBody standalone={standalone} text={reasoningText(message, context)} live={liveReasoning} />
          ) : item.category === "change" && path && callId ? (
            <CompactEditDetail
              call={hydrateToolCall(
                message.tool_calls![item.slot],
                context.toolStates?.get(item.key)
              )}
              threadId={context.threadId}
              messageId={message.id}
              callId={callId}
              path={path}
              readWorkspacePath={workspacePath}
              successful={status === "completed"}
              applied={applied}
              occurrences={occurrences}
              neighbors={neighbors}
              onReplacementMatch={isEdit || applied
                ? (counts) => setReviewedFile({ key: item.key, result, counts }) : undefined}
              isSourceCurrent={isSourceCurrent}
              onResolvedPath={onResolvedPath}
              expectedPath={actualPath}
              onOpenOriginal={completedChange ? openCallRecord : undefined}
            />
          ) : (
            detail
          )}
        </div>
      )}
    </div>
  )
}

interface GroupItemsProps {
  context: GroupContext
  openKeys: ReadonlySet<string>
  toggle: (item: CompactItem) => void
}

function WindowedRow({
  context,
  openKeys,
  toggle,
  index,
  style,
  ariaAttributes
}: RowComponentProps<GroupItemsProps>) {
  const item = context.group.items[index]
  return (
    <CompactItemRow
      key={item.key}
      context={context}
      item={item}
      open={openKeys.has(item.key)}
      onToggle={() => toggle(item)}
      virtualRow={{ style, ariaAttributes }}
    />
  )
}

function isAtGroupBottom(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 3
}

function updateListEdges(el: HTMLElement) {
  const atBottom = isAtGroupBottom(el)
  el.toggleAttribute("data-fade-top", el.scrollTop > 2)
  el.toggleAttribute("data-fade-bottom", !atBottom)
  return atBottom
}

function CompactReasoningBody({ text, standalone, live }: {
  text: string
  standalone?: boolean
  live: boolean
}) {
  const displayed = useThrottledStreamingText(text, live)
  const [expandedText, setExpandedText] = useState<string | null>(null)
  const expanded = expandedText === displayed
  const plan = useMemo(() => buildStreamingMarkdownRenderPlan(displayed, live, expanded), [displayed, live, expanded])
  const viewport = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  useLayoutEffect(() => {
    const el = viewport.current
    if (!el) return
    const sync = () => {
      if (pinned.current) el.scrollTop = el.scrollHeight
      updateListEdges(el)
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [])
  return (
    <>
      <div ref={viewport} tabIndex={0} aria-label="思考内容"
        className={`compact-reasoning-body${standalone ? " ml-2 border-l pl-3.5" : ""}`}
        onScroll={event => { pinned.current = updateListEdges(event.currentTarget) }}
      >
        <div>
          <div className="compact-reasoning-text">{plan.head}</div>
          {plan.omittedCharacters > 0 && <>
            <div className="py-1 text-xs" data-chat-search-ignore>已折叠中间 {plan.omittedCharacters.toLocaleString()} 个字符</div>
            <div className="compact-reasoning-text">{plan.tail}</div>
          </>}
        </div>
      </div>
      {!live && (expanded || plan.omittedCharacters > 0) && (
        <button type="button" aria-expanded={expanded} className="mt-1 text-xs underline" onClick={() => {
          setExpandedText(expanded ? null : displayed)
          if (viewport.current) {
            pinned.current = false
            viewport.current.scrollTop = 0
          }
        }}>{expanded ? "收起长内容" : "展开全文"}</button>
      )}
    </>
  )
}

interface GroupScrollPosition {
  pinned: boolean
  anchor?: CompactGroupScrollAnchor
}

interface GroupSearchPosition {
  key: string
  version: unknown
  detached: boolean
}

function readGroupScrollAnchor(el: HTMLElement, measureRows = false): CompactGroupScrollAnchor | undefined {
  const viewport = el.getBoundingClientRect()
  const heights = measureRows ? new Map<string, number>() : undefined
  let anchor: CompactGroupScrollAnchor | undefined
  for (const row of el.querySelectorAll<HTMLElement>("[data-compact-call-key]")) {
    const key = row.dataset.compactCallKey
    if (!key) continue
    const bounds = row.getBoundingClientRect()
    if (!bounds.height) continue
    heights?.set(key, bounds.height)
    if (!anchor && bounds.bottom > viewport.top && bounds.top < viewport.bottom) {
      anchor = { key, offset: bounds.top - viewport.top, heights }
      if (!heights) break
    }
  }
  return anchor
}

function WindowedGroupItems({
  context,
  openKeys,
  toggle,
  target,
  searchPosition,
  getScrollPosition,
  rememberScroll,
  capturePendingScroll
}: Omit<GroupItemsProps, "toggle"> & {
  toggle: (key: string) => void
  target: number
  searchPosition: RefObject<GroupSearchPosition | undefined>
  getScrollPosition: () => GroupScrollPosition
  rememberScroll: (el: HTMLElement, pinned: boolean, measureRows?: boolean) => void
  capturePendingScroll: () => void
}) {
  const { expanded, revealKey, revealVersion, group } = context
  const items = group.items
  const count = items.length
  const rows = useDynamicRowHeight({ defaultRowHeight: 29, key: context.group.key })
  const list = useRef<ListImperativeAPI | null>(null)
  const listElement = useRef<HTMLElement | null>(null)
  const pinned = useRef(true)
  const resumePinAfterEditClose = useRef(false)
  const positioned = useRef(false)
  const restoring = useRef<{ anchor: CompactGroupScrollAnchor; index: number }>(undefined)
  const lastScrollTop = useRef(0)
  const captureReadingPosition = useEffectEvent(() => {
    const el = listElement.current
    if (el?.isConnected && target < 0 && !searchPosition.current && el.clientHeight > 0) {
      rememberScroll(el, isAtGroupBottom(el), true)
    }
  })
  // A closing animation can hide the list before unmount. Read the visible
  // rows as we leave the expanded state, while their bounds are still valid.
  useLayoutEffect(() => expanded === false ? undefined : () => captureReadingPosition(), [expanded])
  const trackScroll = useCallback((el: HTMLElement, atBottom: boolean) => {
    if (expanded === false || el.scrollTop === lastScrollTop.current) return
    // Programmatic jumps record their own scrollTop. Movement away from that
    // position lets the reader browse while the search highlight remains active.
    if (searchPosition.current) searchPosition.current.detached = true
    restoring.current = undefined
    if (atBottom || el.scrollTop < lastScrollTop.current) pinned.current = atBottom
    lastScrollTop.current = el.scrollTop
    rememberScroll(el, pinned.current)
  }, [expanded, rememberScroll, searchPosition])
  const position = useCallback(() => {
    // Closing keeps the list mounted until the animation ends. If the user
    // reopens it sooner, restore the same anchor as a fresh mount.
    if (expanded === false) {
      positioned.current = false
      return
    }
    const api = list.current
    const el = api?.element
    if (!api || !el) return
    const previousSearch = searchPosition.current
    if (!revealKey || target < 0) searchPosition.current = undefined
    else {
      resumePinAfterEditClose.current = false
      if (previousSearch?.key !== revealKey || previousSearch.version !== revealVersion) {
        searchPosition.current = { key: revealKey, version: revealVersion, detached: false }
      }
    }
    const centerSearch = target >= 0 && !searchPosition.current?.detached
    const initial = positioned.current ? undefined : getScrollPosition()
    if (initial) pinned.current = initial.pinned
    // A row measurement can commit before the browser dispatches the scroll
    // event. Account for that movement before an auto-pin can undo it.
    else if (
      !centerSearch && pinned.current && el.scrollTop < lastScrollTop.current && !isAtGroupBottom(el)
    ) trackScroll(el, false)
    if (centerSearch) api.scrollToRow({ index: target, align: "center", behavior: "instant" })
    else if (pinned.current) el.scrollTop = el.scrollHeight
    else {
      const anchor = initial?.anchor ?? restoring.current?.anchor
      if (anchor) {
        if (initial && anchor.heights) {
          for (const [index, item] of items.entries()) {
            const height = anchor.heights.get(item.key)
            if (height && height !== rows.getRowHeight(index)) rows.setRowHeight(index, height)
          }
        }
        const previousIndex = restoring.current?.index
        const index = previousIndex !== undefined && items[previousIndex]?.key === anchor.key
          ? previousIndex
          : items.findIndex((item) => item.key === anchor.key)
        if (index >= 0) {
          if (restoring.current?.index !== index) restoring.current = { anchor, index }
          api.scrollToRow({ index, align: "start", behavior: "instant" })
          el.scrollTop -= anchor.offset
        } else {
          restoring.current = undefined
          pinned.current = true
          el.scrollTop = el.scrollHeight
        }
      }
    }
    const atBottom = updateListEdges(el)
    if (centerSearch) pinned.current = atBottom
    else if (resumePinAfterEditClose.current && atBottom) {
      resumePinAfterEditClose.current = false
      pinned.current = true
      rememberScroll(el, true)
    }
    lastScrollTop.current = el.scrollTop
    positioned.current = true
  }, [expanded, items, rows, getScrollPosition, rememberScroll, revealKey, revealVersion, searchPosition, target, trackScroll])
  const setList = useCallback(
    (api: ListImperativeAPI | null) => {
      list.current = api
      if (api?.element) listElement.current = api.element
      if (!positioned.current && api?.element) position()
    },
    [position]
  )
  // Position again when the row-height cache changes, including after seeding it from the short list.
  useLayoutEffect(position, [position])
  const toggleRow = useCallback((item: CompactItem) => {
    const el = listElement.current
    if (item.category === "change" && target < 0 && el) {
      const closing = openKeys.has(item.key)
      resumePinAfterEditClose.current = closing && !pinned.current
      if (!closing) {
        // Keep the clicked row in place while the file preview is measured.
        pinned.current = false
        restoring.current = undefined
        lastScrollTop.current = el.scrollTop
        rememberScroll(el, false)
      }
    }
    toggle(item.key)
  }, [openKeys, rememberScroll, target, toggle])
  return (
    <List
      listRef={setList}
      className="compact-item-list compact-virtual-items"
      style={{ height: "var(--compact-list-maximum)" }}
      defaultHeight={456}
      overscanCount={2}
      rowComponent={WindowedRow}
      rowCount={count}
      rowHeight={rows}
      rowProps={{ context, openKeys, toggle: toggleRow }}
      onRowsRendered={capturePendingScroll}
      onScroll={(event) => {
        const el = event.currentTarget
        trackScroll(el, updateListEdges(el))
      }}
    />
  )
}

function GroupItems({
  context,
  openKeys,
  toggle
}: {
  context: GroupContext
  openKeys: ReadonlySet<string>
  toggle: (key: string) => void
}) {
  const { group, revealKey, revealVersion, readingState } = context
  const savedScroll = readingState?.scroll
  const items = group.items
  const firstKey = items[0].key
  const scroller = useRef<HTMLDivElement>(null)
  const savedAnchor = savedScroll?.anchor
  const scrollPosition = useRef<GroupScrollPosition>({
    pinned: !savedAnchor,
    anchor: savedAnchor
  })
  const resumePinAfterEditClose = useRef(false)
  const searchPosition = useRef<GroupSearchPosition>(undefined)
  const pendingScroller = useRef<HTMLElement | null>(null)
  const long = items.length >= virtualizeAt
  const content = useRef<HTMLDivElement>(null)
  const getScrollPosition = useCallback(() => {
    if (!savedScroll || revealKey) return scrollPosition.current
    const anchor = savedScroll.anchor
    return { pinned: !anchor, anchor }
  }, [savedScroll, revealKey])
  const savePosition = useCallback((pinned: boolean, anchor?: CompactGroupScrollAnchor) => {
    scrollPosition.current = { pinned, anchor }
    if (!revealKey && savedScroll) savedScroll.anchor = anchor
  }, [savedScroll, revealKey])
  const rememberScroll = useCallback((el: HTMLElement, pinned: boolean, measureRows = false) => {
    pendingScroller.current = null
    if (pinned) {
      savePosition(true)
      return
    }
    const visible = readGroupScrollAnchor(el, measureRows)
    if (visible && (!long || visible.offset <= el.clientTop + 1)) {
      savePosition(false, visible)
      return
    }
    // The old virtual range may be absent or overlap only the bottom of the viewport.
    if (long && !measureRows && !revealKey) pendingScroller.current = el
  }, [long, revealKey, savePosition])
  const capturePendingScroll = useCallback(() => {
    const el = pendingScroller.current
    if (!el) return
    pendingScroller.current = null
    if (el.isConnected && !revealKey && context.expanded !== false) {
      const anchor = readGroupScrollAnchor(el)
      if (anchor) savePosition(false, anchor)
    }
  }, [context.expanded, revealKey, savePosition])
  const setScroller = useCallback((el: HTMLDivElement | null) => {
    scroller.current = el
    if (!el) return
    return () => {
      scroller.current = null
      if (scrollPosition.current.pinned) return
      // The short list is still mounted. Carry its measurements into the windowed list so
      // an expanded detail above the viewport does not move its first visible entry.
      const anchor = readGroupScrollAnchor(el, true)
      if (anchor) savePosition(false, anchor)
    }
  }, [savePosition])
  const target = useMemo(
    () => (revealKey ? items.findIndex((item) => item.key === revealKey) : -1),
    [items, revealKey]
  )

  useLayoutEffect(() => {
    const parent = scroller.current
    const children = content.current?.children
    if (long || !parent || !children) return
    if (target >= 0) resumePinAfterEditClose.current = false
    const anchor = getScrollPosition().anchor
    const row = target >= 0 ? children[target] : anchor && Array.from(children).find(
      child => child.getAttribute("data-compact-call-key") === anchor.key
    )
    if (!row) return
    const offset = target >= 0 ? (parent.clientHeight - row.clientHeight) / 2 : anchor!.offset
    parent.scrollTop += row.getBoundingClientRect().top - parent.getBoundingClientRect().top - offset
  }, [target, revealVersion, long, firstKey, getScrollPosition])

  useLayoutEffect(() => {
    const el = scroller.current
    const list = content.current
    if (long || !el || !list) return
    let contentHeight = 0
    let viewportHeight = 0
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target === list) contentHeight = entry.contentRect.height
        else viewportHeight = entry.contentRect.height
      }
      // An edit can collapse back to the tail without changing scrollTop.
      if (resumePinAfterEditClose.current && target < 0 && isAtGroupBottom(el)) {
        resumePinAfterEditClose.current = false
        savePosition(true)
      }
      // Most expanded groups fit without scrolling. Use the delivered sizes
      // so mounting those groups doesn't force a layout to pin the last row.
      if (contentHeight <= viewportHeight) {
        el.removeAttribute("data-fade-top")
        el.removeAttribute("data-fade-bottom")
        return
      }
      if (target < 0 && scrollPosition.current.pinned) el.scrollTop = el.scrollHeight
      updateListEdges(el)
    })
    observer.observe(list)
    observer.observe(el)
    return () => observer.disconnect()
  }, [long, target, firstKey, savePosition])

  function row(item: CompactItem) {
    return (
      <CompactItemRow
        key={item.key}
        context={context}
        item={item}
        open={openKeys.has(item.key)}
        onToggle={() => {
          if (item.category === "change" && target < 0 && scroller.current) {
            const closing = openKeys.has(item.key)
            resumePinAfterEditClose.current = closing && !scrollPosition.current.pinned
            if (!closing) rememberScroll(scroller.current, false)
          }
          toggle(item.key)
        }}
      />
    )
  }
  if (long)
    return (
      <WindowedGroupItems
        key={firstKey}
        context={context}
        openKeys={openKeys}
        toggle={toggle}
        target={target}
        searchPosition={searchPosition}
        getScrollPosition={getScrollPosition}
        rememberScroll={rememberScroll}
        capturePendingScroll={capturePendingScroll}
      />
    )
  return (
    <div
      key={firstKey}
      ref={setScroller}
      className="compact-item-list"
      onScroll={(e) => {
        const el = e.currentTarget
        rememberScroll(el, updateListEdges(el))
      }}
    >
      <div ref={content} style={{ display: "flow-root" }}>{items.map(row)}</div>
    </div>
  )
}

interface ChangeFileChip {
  item: CompactItem
  actualPath?: string
}

function buildChangeFileChips(group: CompactGroup, editPaths: GroupContext["editPaths"]): ChangeFileChip[] {
  const chips: ChangeFileChip[] = []
  const knownFiles = editPaths.size ? new Set<string>() : undefined
  for (const calls of group.changeFiles ?? []) {
    let requestAdded = false
    for (const item of calls) {
      const actualPath = editPaths.get(item.key)
      if (actualPath) {
        const key = compactFilePathKey(actualPath, group.workspacePath, true)
        if (knownFiles?.has(key)) continue
        knownFiles?.add(key)
        chips.push({ item, actualPath })
      } else if (!requestAdded) {
        requestAdded = true
        chips.push({ item })
      }
    }
  }
  return chips
}

function ChangeFileChips({
  files,
  context,
  onExpand
}: {
  files: readonly ChangeFileChip[]
  context: GroupContext
  onExpand: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const [visibleCount, setVisibleCount] = useState(1)
  const fit = useEffectEvent(
    (width: number, canvas: CanvasRenderingContext2D, gap: number, icon: number) => {
      let used = 0
      let count = 0
      for (const { item, actualPath } of files) {
        const { target } = activityOf(item, context, actualPath)
        const name = actualPath ? target : `请求 ${target}`
        const next = used + (count ? gap : 0) + icon + 0.375 * icon + canvas.measureText(name).width
        const remaining = files.length - count - 1
        if (next + (remaining ? gap + canvas.measureText("+" + remaining).width : 0) > width) break
        used = next
        count++
      }
      setVisibleCount(count)
    }
  )
  useLayoutEffect(() => {
    const el = host.current
    const canvas = document.createElement("canvas").getContext("2d")
    if (!el || !canvas) return
    const observer = new ResizeObserver(() => {
      const style = getComputedStyle(el)
      canvas.font = style.font
      fit(
        el.clientWidth,
        canvas,
        parseFloat(style.columnGap),
        parseFloat(getComputedStyle(document.documentElement).fontSize)
      )
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [files, context.toolResults, context.toolStates])
  return (
    <div className="compact-files" ref={host}>
      {files.slice(0, visibleCount).map(({ item, actualPath }) => {
        const { path, target, callId } = activityOf(item, context, actualPath)
        const result = context.toolResults?.get(item.key)
        if (!path) return null
        const badge = (
          <>
            <CompactFileIcon path={path} windowsPaths={context.group.windowsPaths} />
            <span>{actualPath ? target : `请求 ${target}`}</span>
          </>
        )
        const file = actualPath && callId ? (
          <button
            type="button"
            className="compact-file"
            aria-label={`预览 ${path}`}
            onClick={(event) =>
              openCompactFileForTool(
                context.threadId,
                context.messages[item.messageIndex].id,
                callId,
                path,
                event.currentTarget,
                {
                  expectedPath: actualPath,
                  write: context.messages[item.messageIndex].tool_calls?.[item.slot]?.name === "write_file" ? true : undefined,
                  replacement: replacementForPreview(context, item),
                  isSourceCurrent: () => context.isEditSourceCurrent(item.key, result),
                  onResolvedPath: (resolved) => context.onResolvedEditPath(item.key, resolved, result)
                }
              )
            }
          >
            {badge}
          </button>
        ) : (
          <button type="button" className="compact-file"
            aria-label={`查看 ${path} 的调用`} onClick={onExpand}>
            {badge}
          </button>
        )
        return <CompactPathTooltip key={item.key} path={path}>{file}</CompactPathTooltip>
      })}
      {visibleCount < files.length && (
        <button
          type="button"
          onClick={onExpand}
          aria-label={`展开其余 ${files.length - visibleCount} 项`}
        >
          +{files.length - visibleCount}
        </button>
      )}
    </div>
  )
}

const noOpenDetails: ReadonlySet<string> = new Set()
const noEditPaths: ReadonlyMap<string, string> = new Map()
const noChangeFileChips: readonly ChangeFileChip[] = []

function useCompactWriteTargets({ group, messages, threadId, toolResults, toolStates, onOpenAgentFile, transcriptFilePreview }: GroupProps) {
  const entries = useMemo(() => {
    if (onOpenAgentFile || transcriptFilePreview || group.running || group.representative.category !== "change" || group.items.length < 2) return []
    const calls: { key: string; call: CompactWriteCall }[] = []
    for (const item of group.items) {
      if (item.category !== "change" || statusOf(item, false, toolStates, toolResults) !== "completed") continue
      const message = messages[item.messageIndex]
      const call = message?.tool_calls?.[item.slot]
      if (call?.id && hasCompactFileMutationReceipt(call.name, toolResults?.get(item.key)?.content)) {
        calls.push({ key: item.key, call: [message.id, call.id] })
        if (calls.length > MAX_COMPACT_WRITE_TARGETS) return []
      }
    }
    return calls
  }, [group, messages, toolResults, toolStates, onOpenAgentFile, transcriptFilePreview])
  const request = useMemo(() => entries.length > 1 || (entries.length === 1 && group.changeFiles)
    ? JSON.stringify(entries) : null, [entries, group.changeFiles])
  const [resolved, setResolved] = useState<{ request: string; paths: ReadonlyMap<string, string> }>()
  const read = useEffectEvent(async () => {
    const paths = await window.api.turnFiles.compactWriteTargets(threadId, entries.map(({ call }) => call))
    const targets = new Map<string, string>()
    entries.forEach(({ key }, index) => {
      const path = paths[index]
      if (path) targets.set(key, path)
    })
    return targets
  })
  useEffect(() => {
    if (!request) return
    let current = true
    void read().catch(() => noEditPaths).then(paths => {
      if (current) setResolved({ request, paths: paths.size ? paths : noEditPaths })
    })
    return () => { current = false }
  }, [request])
  const result = resolved?.request === request ? resolved : undefined
  return { writeTargets: result?.paths ?? noEditPaths, checkingTargets: !!request && !result }
}

export function CompactToolGroup(props: GroupProps) {
  return (
    <TooltipProvider>
      <CompactToolGroupView key={JSON.stringify([props.threadId, props.group.workspacePath])} {...props} />
    </TooltipProvider>
  )
}

function CompactToolGroupView(props: GroupProps) {
  const { group, readingState, onDetailsChange, onExpandedChange } = props
  const [ownOpen, setOwnOpen] = useState(false)
  const [motion, setMotion] = useState<"opening" | "closing">()
  const [ownDetails, setOwnDetails] = useState<ReadonlySet<string>>(noOpenDetails)
  const details = onDetailsChange ? (readingState?.openDetails ?? noOpenDetails) : ownDetails
  const panelId = useId()
  const summaryTrigger = useRef<HTMLButtonElement>(null)
  const open = props.expanded ?? ownOpen
  // A controlled disclosure may commit after its click. Clear a reversed
  // transition only when its actual open state changes.
  useLayoutEffect(() => {
    setMotion(current => current && open !== (current === "opening") ? undefined : current)
  }, [open])
  const watchMotion = useCallback((panel: HTMLDivElement | null) => {
    if (!panel || !motion) return
    const name = motion === "opening" ? "compact-details-in" : "compact-details-out"
    const finish = (event: AnimationEvent) => {
      if (event.target === panel && event.animationName === name) setMotion(undefined)
    }
    panel.addEventListener("animationend", finish)
    panel.addEventListener("animationcancel", finish)
    return () => {
      panel.removeEventListener("animationend", finish)
      panel.removeEventListener("animationcancel", finish)
    }
  }, [motion])
  const toggleOpen = () => {
    const animate = group.items.length > 1 && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
    setMotion(animate ? (open ? "closing" : "opening") : undefined)
    if (onExpandedChange) onExpandedChange(!open, details)
    else setOwnOpen(!open)
  }
  const nextDetails = useCallback((key: string, wasOpen = details.has(key)) => {
    const next = new Set(details)
    if (wasOpen) next.delete(key)
    else next.add(key)
    return next
  }, [details])
  const toggleDetail = useCallback((key: string) => {
    const next = nextDetails(key)
    if (onDetailsChange) onDetailsChange(next)
    else setOwnDetails(next)
  }, [nextDetails, onDetailsChange])
  const { items, running } = group
  const { toolStates, toolResults } = props
  const { writeTargets, checkingTargets } = useCompactWriteTargets(props)
  const activeGroup = useRef<GroupProps | null>(null)
  useLayoutEffect(() => {
    if (group.representative.category !== "change") return
    activeGroup.current = props
    return () => { activeGroup.current = null }
  }, [group.representative.category, props])
  const isEditSourceCurrent = useCallback((key: string, result?: Result) => {
    const active = activeGroup.current
    const latest = active?.toolResults?.get(key)
    return Boolean(active?.group.items.some(item => item.key === key) &&
      sameFileReceipt(latest, result))
  }, [])
  // Learn exact targets only from file reviews the UI already performs. The cache
  // is local to this thread and workspace, keyed by the source message and tool slot.
  const [reviewedPaths, setReviewedPaths] = useState<ReadonlyMap<string, string | null>>(noEditPaths)
  const onResolvedEditPath: GroupContext["onResolvedEditPath"] = useCallback((key, path, result) => {
    if (!result || !isEditSourceCurrent(key, result)) return
    // A fresh review that loses the receipt overrides an earlier batch result.
    const confirmed = path ?? null
    setReviewedPaths((previous) => {
      if (previous.get(key) === confirmed) return previous
      const next = new Map(previous)
      next.set(key, confirmed)
      return next
    })
  }, [isEditSourceCurrent])
  const { issueCategories, pendingCategories, unverifiedChange, latestActive, editPaths,
    actualFileCount, possibleAliases, phaseSummary } = useMemo(() => {
    let issueCategories: Set<CompactItem["category"]> | undefined
    let pendingCategories: Set<CompactItem["category"]> | undefined
    let unverifiedChange = false
    let changeCount = 0
    let latestActive: CompactItem | undefined
    const hasKnownPaths = reviewedPaths.size > 0 || writeTargets.size > 0
    const editPaths = hasKnownPaths ? new Map<string, string>() : undefined
    const actualPaths = hasKnownPaths ? new Set<string>() : undefined
    for (const item of items) {
      const status = statusOf(item, running, toolStates, toolResults)
      if (issues[status]) (issueCategories ??= new Set()).add(item.category)
      if (!running && (status === "running" || status === "queued" || status === "awaiting_approval" || status === "result_unloaded")) {
        (pendingCategories ??= new Set()).add(item.category)
      }
      if (item.category === "change") {
        changeCount++
        const result = toolResults?.get(item.key)
        const reviewed = reviewedPaths.get(item.key)
        const verified = status === "completed" && result &&
          (reviewed === undefined ? writeTargets.get(item.key) : reviewed)
        if (verified) {
          editPaths?.set(item.key, verified)
          actualPaths?.add(compactFilePathKey(verified, group.workspacePath, true))
        }
        const receipt = result?.content
        if (!running && !unverifiedChange) unverifiedChange = !verified &&
          !hasCompactFileMutationReceipt("write_file", receipt) &&
          !hasCompactFileMutationReceipt("edit_file", receipt)
      }
      if (running && status === "running") latestActive = item
    }
    // On Windows and macOS the receipt's spelling alone cannot tell whether two case variants are one file.
    const possibleAliases = !!actualPaths && actualPaths.size > 1 &&
      (group.windowsPaths || window.electron?.process?.platform === "darwin") &&
      new Set(Array.from(actualPaths, path => path.normalize("NFC").toLowerCase())).size < actualPaths.size
    let actualFileCount = !possibleAliases && editPaths?.size === changeCount ? actualPaths?.size : undefined
    // A single successful write or edit confirms one file without resolving its path.
    if (changeCount === 1 && !running && !unverifiedChange && !issueCategories?.has("change")) actualFileCount = 1
    return {
      issueCategories, pendingCategories, unverifiedChange, latestActive, editPaths: editPaths ?? noEditPaths,
      actualFileCount, possibleAliases,
      phaseSummary: compactPhaseSummary(items, toolStates, toolResults)
    }
  }, [items, running, toolStates, toolResults, reviewedPaths, writeTargets, group.workspacePath, group.windowsPaths])
  const files = useMemo(() => group.changeFiles && !possibleAliases
    ? buildChangeFileChips(group, editPaths) : noChangeFileChips, [group, editPaths, possibleAliases])
  const current = group.running && !open && items.length > 1 ? (latestActive ?? items.at(-1)) : undefined
  const pendingCounts = useRequestedEditCounts(current, props)
  const context: GroupContext = { ...props, editPaths, isEditSourceCurrent, onResolvedEditPath }
  const skillSteps = group.items.map(item => {
    const call = props.messages[item.messageIndex]?.tool_calls?.[item.slot]
    return call && (call.name === "read_attachment_text" || call.name === "view_attachment_image")
      ? <FileSkillSteps key={item.key} result={toolResults?.get(item.key)?.content} /> : null
  })
  if (group.items.length === 1) {
    const item = group.items[0]
    const detailOpen = open || details.has(item.key)
    return (
      <div className="compact-tools" data-compact-group={group.key}>
        {skillSteps}
        <CompactItemRow standalone item={item} context={context} open={detailOpen} onToggle={() => {
          const next = nextDetails(item.key, detailOpen)
          if (onExpandedChange) onExpandedChange(false, next)
          else setOwnDetails(next)
          if (ownOpen) setOwnOpen(false)
        }} />
      </div>
    )
  }
  const progress = !open && phaseSummary
  const runningPreview = current && !progress && {
    ...activityOf(current, props),
    key: current.key,
    category: current.category,
    icon: iconOf(current, props.messages),
    reasoningTiming: current.reasoningTiming
  }
  const Icon = iconOf(group.representative, props.messages)
  const showChanges = !progress && !runningPreview && !open && !checkingTargets && files.length > 0
  const groupStatistics = actualFileCount
    ? group.statistics.replace(/(修改) \d+ 次/, `$1 ${actualFileCount} 文件`)
    : checkingTargets ? group.statistics.replace(/修改 \d+ 次/, "修改文件") : group.statistics
  const statistics = !running && (issueCategories || pendingCategories || unverifiedChange)
    ? groupStatistics.replace(/已(查阅|执行|修改) /g, (completed, verb: keyof typeof summaryCategory) =>
        pendingCategories?.has(summaryCategory[verb]) ? `${verb} ` :
          issueCategories?.has(summaryCategory[verb]) || (verb === "修改" && unverifiedChange)
            ? `尝试${verb} ` : completed) + (issueCategories ? "（含异常）" : "")
    : groupStatistics
  const summary = progress ? statistics + " · " + progress : statistics
  const visibleStatistics = showChanges && files.length === 1 && statistics === "已修改 1 文件"
    ? "已修改" : summary
  return (
    <div className="compact-tools" data-compact-group={group.key}>
        {skillSteps}
      <div className="compact-line compact-summary">
        <button
          ref={summaryTrigger}
          type="button"
          className="compact-summary-toggle"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={summary}
          data-summary-group-trigger
          title={summary}
          onClick={toggleOpen}
        >
          {runningPreview ? (
            <RunningActivity activity={runningPreview} windowsPaths={group.windowsPaths} pendingCounts={pendingCounts} />
          ) : (
            <>
              <Icon aria-hidden className="compact-leading-icon" />
              <span className="compact-stats">{visibleStatistics}</span>
            </>
          )}
          <ChevronRight aria-hidden className="compact-chevron" />
        </button>
        {showChanges && (
          <ChangeFileChips
            files={files}
            context={context}
            onExpand={() => {
              summaryTrigger.current?.focus({ preventScroll: true })
              toggleOpen()
            }}
          />
        )}
      </div>
      {(open || motion === "closing") && (
        <div
          id={panelId}
          ref={motion ? watchMotion : undefined}
          className="compact-details"
          inert={!open}
          data-opening={open && motion === "opening" ? "" : undefined}
          data-closing={!open || undefined}
        >
          <GroupItems context={context} openKeys={details} toggle={toggleDetail} />
        </div>
      )}
    </div>
  )
}
