import { FileProgramStep, FileSkillSteps } from "./FileProgramStep"
import "./compact-tool-group.css"
import { isBtwThreadId } from "../../../../shared/btw-chat"
import { readBtwReferences } from "../../../../shared/btw-references"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { botReplyDisplayText, formatTransferredBotReplyEdit, parseBotMessageReply, verifiedBotMessageReply } from "../../../../shared/bots/message-reply"
import { parseBotHistoryFileDelivery } from "../../../../shared/bots/file-delivery"
import { PlainAttachmentCards } from "./AttachmentFigureList"
import { splitAttachmentCards } from "@/lib/attachment-cards"
import { attachmentDisplayBlock, attachmentDisplayText, attachmentEditText, displayControls } from "../../../../shared/user-attachment-display"
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem
} from "@/components/ui/context-menu"
import type { Message, HITLRequest, ToolCallState, ToolCallStatus } from "@/types"
import { ToolCallRenderer } from "./ToolCallRenderer"
import { StreamingMarkdown } from "./StreamingMarkdown"
import { useReasoningExpansion } from "./reasoning-expansion-context"
import { getCollapsedToolCallSummary } from "../../../../shared/tool-call-summary"
import { formatBtwMessageForCopy } from "@/lib/btw-references"
import { getSystemNoticePresentation, parseGoalNoticeText, systemNoticeBlockText } from "../../../../shared/goal-notice-presentation"
import { isMaodouSwitchNotice, summarizeMaodouSwitchNotice } from "../../../../shared/model-switch-notice"
import { stripThinkBlocksForDisplay } from "../../../../shared/think-block-display"
import { openToolFilePreview } from "@/lib/resource-preview-events"
import React, { useContext, useEffect, useMemo, useRef, useState } from "react"
import {
  ChatReplyActionsContext,
  ChatShareBotReplyContext,
  ChatPresentationContext,
  ChatDesktopWorkIdContext,
  ChatActivityPresentationContext,
  ChatMessageIdentityContext,
  ChatExecutionDetailsContext,
  ChatExecutionCardCallIdsContext,
  ChatFoldedToolCallsContext,
  ChatToolPresentationContext,
  ChatMessagePresentationContext,
  ChatUserTextPresentationContext,
  ChatUserImagePresentationContext
} from "./chat-presentation-context"
import { BotMessageActions } from "@/components/bots/BotMessageActions"
import { BotDeliveredFiles } from "@/components/bots/BotDeliveredFile"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import { botExecutionIssueLabel, botToolResultStatus } from "@/lib/bot-tool-result-status"
import { visibleBotDelivery } from "@/lib/bot-execution-visibility"
import {
  CornerDownRight,
  Reply,
  Share2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Eye,
  Wrench,
  Copy,
  Check,
  PencilLine,
  ThumbsUp,
  ThumbsDown,
  Smile,
  Frown,
  Info,
  Flag,
  PlayCircle,
  GitFork,
  Loader2
} from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { stripLegacyGoalTransportSummary } from "@/lib/goal-transport-summary"
import { MessageFeedbackDialog, type DislikeFeedbackPayload } from "./MessageFeedbackDialog"
import { BuiltinBrowserChip } from "@/features/builtin-browser/BuiltinBrowserChip"
import { SkillChip } from "@/features/slash-commands/skill-chip"
import { parseSkillUseBlock } from "@/features/slash-commands/skill-marker"
import { getSkillDisplayLabel } from "@/features/slash-commands/skill-display-label"
import {
  parseUserVisibleBuiltinBrowserContent,
  stripBuiltinBrowserPrompt
} from "@/features/builtin-browser/chat-integration"
import { toolPhaseLabel } from "@/lib/live-tool-phases"
import { getWorkerToolUiKey } from "@/lib/worker-tool-result-key"
import { DurationShow } from "./DurationShow"
import { formatMessageTimeLabel, getAssistantStartTime } from "@/lib/message-bubble-timing"
import { CmbDevClawLogo } from "@/components/branding/CmbDevClawLogo"
import { isGoalClearAlias, isGoalResumeDisplayText } from "../../../../shared/goal-slash"
import { isImRemoteControlTranscriptMessageId } from "../../../../shared/im-remote-transcript"
import {
  getCompactToolResultStatus,
  workflowDraftDiagnostic,
  hydrateToolCall,
  isResultlessCompletedToolCall,
  normalizeToolCallForDisplay
} from "@/lib/tool-call-display-state"
import { normalizeVisibleReasoningText } from "@/lib/message-display-visibility"
import {
  areMessageRenderFieldsEqual,
  areMessageToolRenderInputsEqual
} from "@/lib/message-render-stability"

/**
 * Strip the trailing `<CMBDEVCLAW-SKILL-USE-V1>…</…>` block when present.
 * Only applied to user-authored content — assistant replies that happen to
 * quote the tag (e.g. discussing the protocol) should copy verbatim instead
 * of silently losing characters.
 */
function stripSkillUseBlock(s: string): string {
  const parsed = parseSkillUseBlock(s)
  return parsed ? parsed.rest : s
}

function parseUserVisibleSkillContent(content: string): {
  visibleText: string
  skillName: string | null
} {
  const skillParsed = parseSkillUseBlock(content)
  if (skillParsed) {
    return { visibleText: skillParsed.rest, skillName: skillParsed.skillName }
  }
  const legacy = stripLegacyGoalTransportSummary(content)
  return { visibleText: legacy.text, skillName: legacy.skillName }
}

function parseGoalUserSetMessage(text: string): {
  objective: string
  attachments: string | null
  skillName: string | null
} | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return null

  const firstLine = lines[0]
  const match = firstLine.match(/^\/goal\b\s*(.*)$/i)
  if (!match) return null

  const rest = (match[1] ?? "").trim()
  if (!rest) return null

  const normalizedRest = rest.toLowerCase()
  if (["status", "pause", "resume"].includes(normalizedRest) || isGoalClearAlias(normalizedRest))
    return null

  let attachments: string | null = null
  let skillName: string | null = null
  const objectiveLines: string[] = [rest]

  for (const line of lines.slice(1)) {
    const attachmentMatch = line.match(/^启动附件[：:]\s*(.+)$/)
    if (attachmentMatch) {
      attachments = attachmentMatch[1]?.trim() || null
      continue
    }
    const skillMatch = line.match(/^显式技能[：:]\s*(.+)$/)
    if (skillMatch) {
      skillName = skillMatch[1]?.trim() || null
      continue
    }
    objectiveLines.push(line)
  }

  const objective = objectiveLines.join("\n").trim()
  return objective ? { objective, attachments, skillName } : null
}

function parseGoalUserControlMessage(text: string): {
  label: string
  description: string
  tone: "resume"
} | null {
  if (!isGoalResumeDisplayText(text)) return null
  return {
    label: "继续 Goal",
    description: "从上次暂停处继续推进目标",
    tone: "resume"
  }
}

function extractMessagePlainText(
  content: Message["content"],
  options: { stripSkillUse?: boolean; stripBuiltinBrowser?: boolean } = {}
): string {
  const maybeStrip = options.stripSkillUse ? stripSkillUseBlock : (s: string): string => s
  const stripBrowser = options.stripBuiltinBrowser
    ? stripBuiltinBrowserPrompt
    : (s: string): string => s
  if (typeof content === "string") return stripBrowser(maybeStrip(content))
  if (!Array.isArray(content)) return ""

  return content
    .map((block) => {
      if (block.type === "text") return stripBrowser(maybeStrip(block.text ?? ""))
      if (typeof block.content === "string") return stripBrowser(maybeStrip(block.content))
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

function isHtmlRenderToolCall(toolCall: { name: string; args?: Record<string, unknown> }): boolean {
  if (toolCall.name !== "write_file" && toolCall.name !== "edit_file") return false
  const args = toolCall.args || {}
  const path = (args.path || args.file_path) as string | undefined
  if (!path) return false
  const lowerPath = path.toLowerCase()
  return lowerPath.endsWith(".html") || lowerPath.endsWith(".htm")
}

function getToolPreviewPath(toolCall: {
  name: string
  args?: Record<string, unknown>
}): string | null {
  if (
    toolCall.name !== "read_file" &&
    toolCall.name !== "write_file" &&
    toolCall.name !== "edit_file"
  ) {
    return null
  }
  const path = (toolCall.args?.path ?? toolCall.args?.file_path) as string | undefined
  if (!path || !path.trim()) return null
  return path
}

const BOT_TOOL_STATUS_LABELS: Record<ToolCallStatus, string> = {
  returned: "已返回，等待汇总",
  result_unloaded: "结果未载入",
  queued: "等待执行",
  awaiting_approval: "等待确认",
  running: "处理中",
  completed: "已返回",
  failed: "工具失败",
  interrupted: "已中断",
  rejected: "已拒绝"
}

function getToolStatusMeta(status: ToolCallStatus): { label: string; className: string } {
  switch (status) {
    case "returned":
      return { label: BOT_TOOL_STATUS_LABELS.returned, className: "text-muted-foreground" }
    case "result_unloaded":
      return { label: "结果未载入", className: "text-muted-foreground" }
    case "completed":
      return {
        label: "OK",
        className: "border border-status-nominal/25 bg-status-nominal/10 text-status-nominal"
      }
    case "failed":
      return {
        label: "ERROR",
        className: "border border-status-critical/25 bg-status-critical/10 text-status-critical"
      }
    case "awaiting_approval":
      return {
        label: "APPROVAL",
        className: "border border-status-warning/25 bg-status-warning/10 text-status-warning"
      }
    case "queued":
      return {
        label: "QUEUED",
        className: "border border-border bg-background-interactive text-muted-foreground"
      }
    case "running":
      return {
        label: "RUNNING",
        className:
          "animate-pulse border border-border bg-background-interactive text-muted-foreground"
      }
    case "rejected":
      return {
        label: "REJECTED",
        className: "border border-status-warning/25 bg-status-warning/10 text-status-warning"
      }
    case "interrupted":
    default:
      return {
        label: "INTERRUPTED",
        className: "border border-status-warning/25 bg-status-warning/10 text-status-warning"
      }
  }
}

function GoalNoticeBody({ text, threadId }: { text: string; threadId?: string }): React.JSX.Element {
  const parsed = parseGoalNoticeText(text)
  if (!parsed) {
    return (
      <StreamingMarkdown isStreaming={false} threadId={threadId}>
        {text}
      </StreamingMarkdown>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <div className="text-[15px] font-semibold leading-6 text-foreground">{parsed.title}</div>
        {parsed.meta && (
          <div className="rounded-full bg-foreground/5 px-2 py-0.5 text-xs leading-5 text-muted-foreground">
            {parsed.meta}
          </div>
        )}
      </div>
      {parsed.rows.length > 0 && (
        <div className="space-y-2">
          {parsed.rows.map((row, index) => (
            <div
              key={index}
              className="grid gap-1 text-[14px] leading-6 sm:grid-cols-[4.5rem_minmax(0,1fr)]"
            >
              {row.label ? (
                <>
                  <span className="text-muted-foreground">{row.label}</span>
                  <span className="min-w-0 text-foreground/90">{row.text}</span>
                </>
              ) : (
                <span className="min-w-0 text-foreground/90 sm:col-span-2">{row.text}</span>
              )}
            </div>
          ))}
        </div>
      )}
      {parsed.actions.length > 0 && (
        <div className="flex flex-wrap gap-2 pt-1">
          {parsed.actions.map((action) => (
            <span
              key={action}
              className="rounded-md border border-border/70 bg-background/60 px-2 py-1 font-mono text-xs leading-4 text-muted-foreground"
            >
              {action}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

interface ToolResultInfo {
  content: string | unknown
  is_error?: boolean
}

const CompactWorkflowToolRow = React.lazy(() =>
  import("./CompactToolGroup").then(({ CompactWorkflowToolRow }) => ({ default: CompactWorkflowToolRow }))
)

export interface CompactBubblePresentation {
  renderWorkflowContext?: (callKey: string) => React.ReactNode
  submissionText?: string
  finalBody?: true
  beforeContent?: React.ReactNode
  hideReasoning?: boolean
  hideBody?: boolean
  hideAssistantHead?: boolean
  toolOrder?: readonly number[]
  tools?: ReadonlyMap<number, React.ReactNode> | "hide"
}

interface MessageBubbleProps {
  compact?: CompactBubblePresentation
  fileCard?: React.ReactElement
  messageGeneration?: number
  messageRevision?: number
  searchLocation?: import("../../../../shared/chat-search-types").ChatSearchLocation
  rememberMarkdownExpansion?: boolean
  message: Message
  previousMessage?: Message | null
  isStreaming?: boolean
  showAssistantMeta?: boolean
  toolResults?: Map<string, ToolResultInfo>
  toolCallStates?: Map<string, ToolCallState>
  pendingApprovalToolCallKeys?: Set<string>
  pendingApproval?: HITLRequest | null
  autoApproveGitPush?: boolean
  onApprovalDecision?: (
    decision: "approve" | "approve_session" | "approve_permanent" | "reject" | "edit"
  ) => void
  onEditUserMessage?: (message: Message) => void
  onSetGoalFromMessage?: (text: string) => void
  onForkFromMessage?: (message: Message) => void
  forkingMessageId?: string | null
  threadId: string
  isLoading: boolean
  hasUserAfterHead?: boolean
  assistantDurationMs?: number
  userSendTimeLabel?: string | null
}

/** 用户消息折叠阈值:收起态最大高度(px)。超过才出现"显示更多"。 */
const USER_MESSAGE_COLLAPSED_MAX_PX = 260

function MessageBubbleImpl({
  compact,
  fileCard,
  messageGeneration = 0,
  messageRevision = 0,
  message,
  previousMessage,
  isStreaming = true,
  showAssistantMeta = true,
  toolResults,
  toolCallStates,
  pendingApprovalToolCallKeys,
  pendingApproval,
  autoApproveGitPush = false,
  onApprovalDecision,
  onEditUserMessage,
  onSetGoalFromMessage,
  onForkFromMessage,
  forkingMessageId = null,
  threadId,
  isLoading,
  hasUserAfterHead = false,
  assistantDurationMs,
  userSendTimeLabel = null,
  searchLocation,
  rememberMarkdownExpansion = false
}: MessageBubbleProps): React.JSX.Element | null {
  const replyActions = useContext(ChatReplyActionsContext)
  const presentation = useContext(ChatPresentationContext)
  const desktopWorkId = useContext(ChatDesktopWorkIdContext)
  const controls = displayControls(message.content)
  const attachmentText = attachmentDisplayText(message.content)
  const quoteContent = attachmentText ?? message.content
  const historicalReply = useMemo(() => message.role === "user" && typeof quoteContent === "string"
    ? verifiedBotMessageReply(quoteContent, message.botHistoryInputOrigin?.replyTo)?.reply : undefined,
    [message, quoteContent])
  const activeReply = useMemo(() => replyActions?.quoteFor(message), [replyActions, message])
  const staticReply = activeReply ? undefined : historicalReply
  const quotedReply = activeReply ?? staticReply
  const showExecutionDetails = useContext(ChatExecutionDetailsContext)
  const executionCardCallIds = useContext(ChatExecutionCardCallIdsContext)
  const activityPresentation = useContext(ChatActivityPresentationContext)
  const foldedToolCalls = useContext(ChatFoldedToolCallsContext)
  const presentTool = useContext(ChatToolPresentationContext)
  const presentMessage = useContext(ChatMessagePresentationContext)
  const shareBotReply = useContext(ChatShareBotReplyContext)
  const presentUserImages = useContext(ChatUserImagePresentationContext)
  const presentUserText = useContext(ChatUserTextPresentationContext)
  const [collapsedTools, setCollapsedTools] = useState<Set<string>>(new Set())
  const [collapsedHtmlTools, setCollapsedHtmlTools] = useState<Set<string>>(new Set())
  const [copySuccess, setCopySuccess] = useState(false)
  const [feedbackDialogOpen, setFeedbackDialogOpen] = useState(false)
  const [likedMessageId, setLikedMessageId] = useState<string | null>(null)
  const [dislikedMessageId, setDislikedMessageId] = useState<string | null>(null)
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false)
  // 超长用户消息折叠:默认收起,测量到内容超过阈值才显示"显示更多/收起"。
  const [userContentExpanded, setUserContentExpanded] = useState(false)
  const [userContentOverflow, setUserContentOverflow] = useState(false)
  const userContentRef = useRef<HTMLDivElement>(null)
  const isUser = message.role === "user"
  const historicalSkillName = presentation === "default" && isUser
    ? message.botHistoryInputOrigin?.explicitSkill?.name : undefined
  const isTool = message.role === "tool"
  const isSystem = message.role === "system"
  const isForkingThisMessage = forkingMessageId === message.id
  const canForkFromMessage = message.role === "assistant" && Boolean(onForkFromMessage)
  const forkFromMessageDisabled = isLoading || Boolean(forkingMessageId)
  const sideInlineReasoning = useMemo(
    () => message.role === "assistant" && isBtwThreadId(threadId) && typeof message.content === "string"
      ? splitBotInlineReasoning(message.content)
      : null,
    [message.content, message.role, threadId]
  )
  const reasoningText = useMemo(
    () =>
      !isUser
        ? normalizeVisibleReasoningText(message.reasoning) || sideInlineReasoning?.reasoning ||
          (presentation === "bot" && typeof message.content === "string"
            ? splitBotInlineReasoning(message.content).reasoning
            : "")
        : "",
    [isUser, message.reasoning, message.content, presentation, sideInlineReasoning]
  )
  const displayMessageContent = useMemo<Message["content"]>(() => {
    if (isUser && quotedReply && typeof quoteContent === "string") {
      const parsed = parseBotMessageReply(quoteContent)
      if (parsed?.reply.id === quotedReply.id) return parsed.message
    }
    if (sideInlineReasoning && sideInlineReasoning.body !== message.content) return sideInlineReasoning.body
    if (isUser) return quoteContent
    if (!reasoningText) return message.content
    if (typeof message.content === "string") {
      return stripThinkBlocksForDisplay(message.content)
    }
    if (!Array.isArray(message.content)) return message.content
    let changed = false
    const projected = message.content.map((block) => {
      if (block.type !== "text" || !block.text) return block
      const text = stripThinkBlocksForDisplay(block.text)
      if (text === block.text) return block
      changed = true
      return { ...block, text }
    })
    return changed ? projected : message.content
  }, [isUser, message.content, reasoningText, quotedReply, quoteContent, sideInlineReasoning])
  const userText = useMemo(() => {
    if (!isUser || typeof displayMessageContent !== "string") return null
    const skill = controls?.skill === false ? { visibleText: displayMessageContent, skillName: null }
      : parseUserVisibleSkillContent(displayMessageContent)
    const { browserSelected, visibleText } = controls?.browser === false
      ? { browserSelected: false, visibleText: skill.visibleText }
      : parseUserVisibleBuiltinBrowserContent(skill.visibleText)
    const { body, quotes } = isBtwThreadId(threadId)
      ? readBtwReferences(visibleText, { legacyAttachments: attachmentText === undefined })
      : { body: visibleText, quotes: [] }
    const cards = splitAttachmentCards(message.content, body)
    return {
      body: cards?.body ?? body,
      names: cards?.names,
      quotes,
      browserSelected,
      skillName: skill.skillName,
      copyText: quotes.length ? formatBtwMessageForCopy(body, quotes) : null
    }
  }, [displayMessageContent, isUser, threadId, attachmentText, controls?.skill, controls?.browser, message.content])
  const editUserMessage = () => {
    if (!onEditUserMessage || replyActions?.editReady === false) return
    const transferredQuote = staticReply ?? (activeReply?.sourceThreadId ? activeReply : undefined)
    // An imported reference has no jump/reply identity in this task. Preserve
    // its context as ordinary quoted text when editing, never as a foreign ID.
    replyActions?.setDraftReply(transferredQuote ? null : quotedReply ?? null)
    const authored = attachmentEditText(message.content)
    if (authored !== undefined) {
      const parsed = quotedReply && parseBotMessageReply(authored)
      const body = parsed && parsed.reply.id === quotedReply?.id ? parsed.message : authored
      const edit = transferredQuote ? formatTransferredBotReplyEdit(body, transferredQuote) : body
      onEditUserMessage({ ...message, content: [attachmentDisplayBlock(edit, undefined, controls)] })
    } else onEditUserMessage(replyActions || staticReply ? {
      ...message,
      content: transferredQuote && typeof displayMessageContent === "string"
        ? formatTransferredBotReplyEdit(displayMessageContent, transferredQuote)
        : displayMessageContent
    } : message)
  }
  const visibleAssistantContentText = useMemo(() => {
    if (isUser) return ""
    if (typeof displayMessageContent === "string") {
      return displayMessageContent
    }
    if (!Array.isArray(displayMessageContent)) return ""
    return displayMessageContent
      .map((block) => {
        if (block.type !== "text" || !block.text) return ""
        return block.text
      })
      .join("\n")
  }, [displayMessageContent, isUser])
  const hasVisibleAssistantContent = visibleAssistantContentText.trim().length > 0
  const hasToolCalls = Boolean(message.tool_calls?.length)
  // Resolve this before the first paint: mounting a collapsed row and opening it in an effect
  // makes Virtuoso briefly measure the wrong height, especially for long reasoning messages.
  const [reasoningOpen, toggleReasoning] = useReasoningExpansion(
    `${threadId}:${message.role}:${message.id}`,
    Boolean(reasoningText),
    Boolean(isStreaming),
    hasVisibleAssistantContent || hasToolCalls,
    messageGeneration,
    messageRevision
  )

  // 测量用户消息内容高度,超过阈值才启用折叠。气泡宽度是 max-w-[80%],会随窗口/
  // 侧栏开合变化,因此除内容变化外还用 ResizeObserver 在宽度变化时重测——否则窄时
  // 测得溢出、变宽后内容已放得下,遮罩/按钮仍会残留。scrollHeight 始终是完整内容高度
  // (不受 maxHeight 截断影响),且 setState 幂等,不会造成观察循环。
  useEffect(() => {
    if (message.role !== "user") return
    const el = userContentRef.current
    if (!el) return
    const measure = (): void => {
      setUserContentOverflow(el.scrollHeight > USER_MESSAGE_COLLAPSED_MAX_PX + 8)
    }
    // Collapse the row before Virtuoso measures it for the initial scroll position.
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [message.role, message.content])

  // 判断是否显示 MessageHead：如果当前不是用户消息，且是第一条非用户消息
  const shouldShowMessageHead =
    !isUser &&
    !isSystem &&
    (!previousMessage || previousMessage.role === "user" || previousMessage.role === "system")

  const assistantStartTime = shouldShowMessageHead ? getAssistantStartTime(message) : null
  const assistantStartTimeLabel = useMemo(
    () => (assistantStartTime === null ? null : formatMessageTimeLabel(assistantStartTime)),
    [assistantStartTime]
  )

  const duration = useMemo(() => {
    if (!shouldShowMessageHead || typeof assistantDurationMs !== "number") return 0
    return assistantDurationMs
  }, [assistantDurationMs, shouldShowMessageHead])

  const shouldHideDuration = isLoading && !hasUserAfterHead

  // 切换工具调用详情的展开状态
  const toggleToolExpansion = (toolId: string, defaultExpanded = false) => {
    if (defaultExpanded) {
      setCollapsedHtmlTools((prev) => {
        const newSet = new Set(prev)
        if (newSet.has(toolId)) {
          newSet.delete(toolId)
        } else {
          newSet.add(toolId)
        }
        return newSet
      })
      return
    }

    setCollapsedTools((prev) => {
      const newSet = new Set(prev)
      if (newSet.has(toolId)) {
        newSet.delete(toolId)
      } else {
        newSet.add(toolId)
      }
      return newSet
    })
  }

  // Hide tool result messages - they're shown inline with tool calls
  if (isTool) {
    return null
  }

  // Older App versions persisted remote approval and user-input receipts as system
  // transcript messages. They are status UI, not conversation content; hide legacy rows.
  if (isImRemoteControlTranscriptMessageId(message.id)) {
    return null
  }

  const previewNotice = message.content_preview_notice ? (
    <div data-chat-search-ignore className="mt-2 text-xs text-muted-foreground">
      {message.content_preview_notice}
    </div>
  ) : null

  if (isSystem) {
    const text = Array.isArray(message.content)
      ? message.content.map(systemNoticeBlockText).filter(Boolean).join("\n")
      : message.content
    if (!text) return null
    if (isMaodouSwitchNotice(message)) {
      return (
        <div className="my-2 flex justify-center px-2 text-xs leading-5 text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5" title={text}>
            <Info className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span data-chat-search-text className="truncate">
              {summarizeMaodouSwitchNotice(text)}
            </span>
          </span>
        </div>
      )
    }
    const notice = getSystemNoticePresentation(text)
    if (!notice.text) return null
    const Icon = notice.tone === "success" ? Check : notice.goal ? Flag : Info
    return (
      <div className="my-3 flex justify-center">
        <div className={`liquid-glass-notice liquid-glass-notice--${notice.tone}`}>
          <div className="relative z-[1] flex items-start gap-3">
            <span className="liquid-glass-notice__icon" aria-hidden="true">
              <Icon className="size-4" />
            </span>
            <div
              data-chat-search-text
              className="liquid-glass-notice__body min-w-0 text-[15px] leading-7 [&_p]:my-0 [&_strong]:font-semibold"
            >
              <GoalNoticeBody text={notice.text} threadId={threadId} />
              {previewNotice}
            </div>
          </div>
        </div>
      </div>
    )
  }

  // Only strip the skill-use tail from OUR user messages; assistant text that
  // happens to quote the tag (e.g. while discussing the protocol) copies verbatim.
  const plainTextForCopy = userText?.copyText ?? extractMessagePlainText(displayMessageContent, {
    stripSkillUse: isUser && controls?.skill !== false,
    stripBuiltinBrowser: isUser && controls?.browser !== false
  })
  const canShowGoal = isUser && !isBtwThreadId(threadId)
  const goalUserSetMessage = canShowGoal ? parseGoalUserSetMessage(plainTextForCopy) : null
  const goalUserControlMessage = canShowGoal ? parseGoalUserControlMessage(plainTextForCopy) : null

  const renderGoalUserSetContent = (
    goalMessage: NonNullable<typeof goalUserSetMessage>
  ): React.ReactNode => (
    <div data-chat-search-text data-chat-search-block-index={0} data-chat-search-source-start={0}
      data-chat-search-source-end={typeof message.content === "string" ? message.content.length : undefined}
      className="space-y-2 text-left">
      <div data-chat-search-block className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <span className="flex size-6 items-center justify-center rounded-full bg-background-interactive shadow-sm ring-1 ring-border">
          <Flag className="size-3.5 text-sky-600" />
        </span>
        <span>设为 Goal</span>
      </div>
      <div data-chat-search-block className="whitespace-pre-wrap text-[15px] leading-7 text-foreground/95 break-all">
        {goalMessage.objective}
      </div>
      {(goalMessage.attachments || goalMessage.skillName) && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {goalMessage.attachments && (
            <span data-chat-search-block className="rounded-full border border-border bg-background-interactive/85 px-2 py-0.5 text-[11px] text-muted-foreground">
              附件：{goalMessage.attachments}
            </span>
          )}
          {goalMessage.skillName && (
            <span data-chat-search-block className="rounded-full border border-border bg-background-interactive/85 px-2 py-0.5 text-[11px] text-muted-foreground">
              技能：{goalMessage.skillName}
            </span>
          )}
        </div>
      )}
    </div>
  )

  const renderGoalUserControlContent = (
    goalMessage: NonNullable<typeof goalUserControlMessage>
  ): React.ReactNode => (
    <div data-chat-search-text data-chat-search-block-index={0} data-chat-search-source-start={0}
      data-chat-search-source-end={typeof message.content === "string" ? message.content.length : undefined}
      className="flex items-center gap-2 text-left">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-background-interactive text-primary shadow-[0_6px_18px_rgba(0,0,0,0.10)] ring-1 ring-border">
        <PlayCircle className="size-4" />
      </span>
      <span className="min-w-0">
        <span data-chat-search-block className="block text-sm font-semibold text-foreground">{goalMessage.label}</span>
        <span data-chat-search-block className="block text-xs text-muted-foreground">{goalMessage.description}</span>
      </span>
    </div>
  )

  const expansionMessageId = rememberMarkdownExpansion && presentation === "default" ? message.id : undefined
  const contextualSkillName = message.contextLabel === "requirement-workbench" ? "requirement-workbench" : null
  const renderContent = (): React.ReactNode => {
    if (goalUserSetMessage) {
      return renderGoalUserSetContent(goalUserSetMessage)
    }
    if (goalUserControlMessage) {
      return renderGoalUserControlContent(goalUserControlMessage)
    }

    if (typeof displayMessageContent === "string") {
      const displayContent = displayMessageContent
      // Empty content (after potentially stripping the trailing skill-use block below)
      if (!displayContent.trim() && !historicalSkillName && !contextualSkillName) {
        return null
      }

      // Use streaming markdown for assistant messages, plain text for user messages
      if (userText) {
        const { body, quotes, browserSelected } = userText
        const skillName = historicalSkillName ?? contextualSkillName ?? userText.skillName
        return (
          <div
            data-user-message-text
            className="whitespace-pre-wrap break-words text-[15px] leading-7 text-foreground/95 [overflow-wrap:anywhere]"
          >
            {quotes.length > 0 && (
              <div className="mb-1">
                <Popover>
                  <PopoverTrigger asChild>
                    <button type="button" className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
                      <Reply className="size-3" aria-hidden="true" />
                      {quotes.length} 条注释
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" aria-label="注释原文" className="max-h-64 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto p-3">
                    {quotes.map((text, index) => (
                      <p key={index} className="whitespace-pre-wrap break-words text-sm leading-relaxed [&+p]:mt-2">{text}</p>
                    ))}
                  </PopoverContent>
                </Popover>
              </div>
            )}
            {skillName && (
              <SkillChip label={getSkillDisplayLabel(skillName)} compact className="mr-2" />
            )}
            {browserSelected && <BuiltinBrowserChip compact className="mr-2" />}
            <span
              data-chat-search-text
              data-chat-search-block-index={0}
              data-chat-search-source-start={0}
              data-chat-search-source-end={displayContent.length}
            >
              {presentUserText?.(message, body, Boolean(userText.names)) ?? body}
            </span>
          </div>
        )
      }
      return (
        <StreamingMarkdown
          isStreaming={isStreaming}
          botTranscript={presentation === "bot"}
          threadId={threadId}
          expansionMessageId={expansionMessageId}
          searchLocation={searchLocation?.blockIndex === 0 ? searchLocation : undefined}
        >
          {displayContent}
        </StreamingMarkdown>
      )
    }

    // Handle content blocks
    const renderedBlocks = displayMessageContent
      .map((block, index) => {
        if (block.type === "text" && block.text) {
          const displayText = block.text
          if (!displayText.trim()) return null
          // Use streaming markdown for assistant text blocks
          if (isUser) {
            const skillContent = parseUserVisibleSkillContent(displayText)
            const browserContent = parseUserVisibleBuiltinBrowserContent(skillContent.visibleText)
            return (
              <div
                key={index}
                data-user-message-text
                className="whitespace-pre-wrap break-words text-[15px] leading-7 text-foreground/95 [overflow-wrap:anywhere]"
              >
                {skillContent.skillName && (
                  <SkillChip
                    label={getSkillDisplayLabel(skillContent.skillName)}
                    compact
                    className="mr-2"
                  />
                )}
                {browserContent.browserSelected && <BuiltinBrowserChip compact className="mr-2" />}
                <span
                  data-chat-search-text
                  data-chat-search-block-index={index}
                  data-chat-search-source-start={0}
                  data-chat-search-source-end={displayText.length}
                >
                  {browserContent.visibleText}
                </span>
              </div>
            )
          }
          return (
            <StreamingMarkdown
              key={index}
              isStreaming={isStreaming}
              botTranscript={presentation === "bot"}
              threadId={threadId}
              expansionMessageId={expansionMessageId}
              searchBlockIndex={index}
              searchLocation={searchLocation?.blockIndex === index ? searchLocation : undefined}
            >
              {displayText}
            </StreamingMarkdown>
          )
        }
        return null
      })
      .filter(Boolean)

    return renderedBlocks.length > 0 ? renderedBlocks : null
  }

  const messageContent = compact?.hideBody ? null : renderContent()
  const content = previewNotice ? <>{messageContent}{previewNotice}</> : messageContent
  const shouldShowAssistantActions =
    showAssistantMeta && !isLoading && Boolean(content || hasToolCalls)
  // Message copy needs visible body text even when the submission card has a result.
  const hideSubmissionCopy = compact && message.tool_calls?.at(-1)?.name === "structured_output" &&
    (compact.hideBody || !plainTextForCopy.trim())
  const canSetGoalFromMessage =
    isUser && Boolean(onSetGoalFromMessage) && !plainTextForCopy.trim().startsWith("/goal")

  const handleCopyMessage = async (): Promise<void> => {
    if (!plainTextForCopy.trim()) {
      toast.error("该消息暂无可复制内容")
      return
    }

    try {
      await navigator.clipboard.writeText(plainTextForCopy)
      setCopySuccess(true)
      setTimeout(() => setCopySuccess(false), 1800)
    } catch (error) {
      console.error("[MessageBubble] Failed to copy message:", error)
      toast.error("复制失败，请重试")
    }
  }

  const handleOpenFeedbackDialog = (type: "like" | "dislike") => {
    setFeedbackDialogOpen(true)
    if (type === "like") {
      setLikedMessageId(message.id)
      setDislikedMessageId(null)
    } else {
      setLikedMessageId(null)
      setDislikedMessageId(message.id)
    }
  }

  const handleFeedbackSubmit = async (
    type: "like" | "dislike",
    payload?: DislikeFeedbackPayload
  ) => {
    setFeedbackSubmitting(true)
    try {
      // Track feedback event
      if (type === "like") {
        window.electron?.ipcRenderer
          ?.invoke("track-event", {
            eventName: "message.feedback.like",
            eventCategory: "chat",
            properties: {
              messageId: message.id,
              threadId: threadId
            }
          })
          .catch((err) => console.error("Failed to track like event:", err))
      } else {
        window.electron?.ipcRenderer
          ?.invoke("track-event", {
            eventName: "message.feedback.dislike.submit",
            eventCategory: "chat",
            properties: {
              feedbackId: payload?.feedbackId ?? "",
              dislikeType: payload?.feedbackType ?? payload?.feedbackId ?? "",
              dislikeTypeLabel: payload?.feedbackTypeLabel ?? "",
              dislikeText: payload?.feedbackText ?? "",
              feedbackText: payload?.feedbackText ?? "",
              messageId: message.id,
              threadId: threadId
            }
          })
          .catch((err) => console.error("Failed to track dislike feedback:", err))
      }
    } catch (error) {
      console.error("反馈提交失败", error)
      toast.error("反馈提交失败，请重试")
    } finally {
      setFeedbackSubmitting(false)
      setFeedbackDialogOpen(false)
    }
  }

  // Don't render if there's no content and no tool calls
  const presentedMessage = presentMessage?.(message)
  if (presentedMessage) return <>{presentedMessage}{fileCard}</>

  if (
    !content && !hasToolCalls && !reasoningText &&
    !compact?.beforeContent
  ) {
    return fileCard ?? null
  }

  const hasDeliveredFiles = presentation === "bot" && message.tool_calls?.some((call, index) => {
    if (call.name !== "bot_deliver_files") return false
    const result = toolResults?.get(getWorkerToolUiKey(message.id, call.id, index))
    return result && !result.is_error && Boolean(visibleBotDelivery(result.content, message.botHistoryDeliveryScope, desktopWorkId))
  })
  const replyButton =
    replyActions &&
    replyActions.canReply !== false &&
    (isUser || presentation === "bot" || !isStreaming) &&
    (plainTextForCopy.trim() || hasDeliveredFiles) ? (
      <button
        type="button"
        className="inline-flex items-center justify-center rounded p-1 text-muted-foreground hover:text-foreground hover:bg-background-interactive transition-colors"
        aria-label="回复消息"
        title="回复"
        onClick={() => replyActions.reply(message.id)}
      >
        <Reply className={presentation === "bot" ? "size-4" : "size-3"} />
      </button>
    ) : null
  // Keep Bot stream content mounted when its reply actions become available.
  const withReplyMenu = (bubble: React.ReactElement) =>
    replyButton || (presentation === "bot" && !isUser) ? (
      <ContextMenu>
        <ContextMenuTrigger asChild disabled={!replyButton}>
          {bubble}
        </ContextMenuTrigger>
        {replyButton && (
          <ContextMenuContent data-bot-popup>
            <ContextMenuItem onSelect={() => replyActions!.reply(message.id)}>
              <Reply size={15} />
              回复
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void handleCopyMessage()}>
              <Copy size={15} />
              复制
            </ContextMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
    ) : (
      bubble
    )

  if (isUser) {
    const topic = replyActions?.workTopicFor?.(message.id)
    const names = userText?.names
    const presentationMedia = presentUserImages?.(message, names, controls?.fileInfoPositions)
    const media = presentationMedia?.gallery ?? (names && <PlainAttachmentCards names={names} infoPositions={controls?.fileInfoPositions} />)
    const cardsOnly = names && !userText.body.trim() && !userText.browserSelected && !userText.skillName &&
      !historicalSkillName && !contextualSkillName && !userText.quotes.length && !quotedReply
    return withReplyMenu(
      <div data-message-bubble="user" className="group flex justify-end overflow-hidden py-4">
        <div className="flex min-w-0 max-w-[80%] flex-col items-end gap-1">
          {topic && (
            <button type="button" className="bot-message-work-topic"
              title={topic.reference.title} aria-label={`预览引用任务：${topic.reference.title}`}
              onClick={event => topic.open(event.currentTarget)}>
              <CornerDownRight size={14} aria-hidden="true" />
              <span>{topic.reference.title}</span>
            </button>
          )}
          {media && <div data-message-attachments className="flex max-w-full flex-col items-end gap-2">{media}</div>}
          {!cardsOnly && <div
            data-message-body
            className={cn(
              "min-w-0 max-w-full overflow-hidden rounded-lg p-3",
              goalUserSetMessage || goalUserControlMessage
                ? "border border-border bg-background-elevated/90 shadow-[0_14px_42px_rgba(0,0,0,0.16)] dark:shadow-[0_14px_42px_rgba(0,0,0,0.30)]"
                : media ? "mt-1 rounded-3xl bg-muted px-4 py-2" : "bg-primary/10"
            )}
          >
            {staticReply && (
              <div className="bot-group-reply-preview" aria-label="原消息引用">
                <Reply size={14} />
                <span>“{botReplyDisplayText(staticReply)}”</span>
              </div>
            )}
            {activeReply && replyActions && (
              <button
                type="button"
                className="bot-group-reply-preview"
                disabled={Boolean(activeReply.sourceThreadId)}
                aria-label={activeReply.sourceThreadId ? "来自主对话的引用" : "跳转到被回复的消息"}
                onClick={() => replyActions.jump(activeReply)}
              >
                <Reply size={14} />
                <span>“{botReplyDisplayText(activeReply)}”</span>
              </button>
            )}
            <div
              ref={userContentRef}
              data-chat-search-user-content-collapse-threshold={USER_MESSAGE_COLLAPSED_MAX_PX}
              className={cn(
                "relative min-w-0 max-w-full overflow-hidden",
                userContentOverflow &&
                  !userContentExpanded &&
                  "[mask-image:linear-gradient(to_bottom,black_60%,transparent)]"
              )}
              style={
                userContentOverflow && !userContentExpanded
                  ? { maxHeight: USER_MESSAGE_COLLAPSED_MAX_PX }
                  : undefined
              }
            >
              {content}
            </div>
            {userContentOverflow && (
              <button
                type="button"
                data-chat-search-expand-user-content
                onClick={() => setUserContentExpanded((prev) => !prev)}
                className="mt-1.5 inline-flex items-center gap-1 text-xs text-muted-foreground/80 transition-colors hover:text-foreground"
                aria-expanded={userContentExpanded}
              >
                {userContentExpanded ? (
                  <>
                    <ChevronUp className="size-3.5" />
                    收起
                  </>
                ) : (
                  <>
                    <ChevronDown className="size-3.5" />
                    显示更多
                  </>
                )}
              </button>
            )}
          </div>}
          <div
            data-message-actions
            className="flex max-w-full flex-wrap items-center justify-end gap-1"
          >
            {presentationMedia?.receipt}
            {userSendTimeLabel && (
              <time
                dateTime={userSendTimeLabel}
                className="order-last px-1 text-xs whitespace-nowrap tabular-nums text-muted-foreground"
                title="发送时间（本地时间）"
              >
                {userSendTimeLabel}
              </time>
            )}
            {presentation === "bot" ? (
              <BotMessageActions
                messageId={message.id}
                allowReaction={false}
                replyAction={replyButton}
                className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 data-[open=true]:opacity-100"
                moreActions={
                  <>
                    <button
                      type="button"
                      onClick={handleCopyMessage}
                      aria-label="复制消息"
                      title="复制消息"
                      className="rounded p-1 hover:bg-accent"
                    >
                      {copySuccess ? <Check className="size-3" /> : <Copy className="size-3" />}
                    </button>
                    {onEditUserMessage && (
                      <button
                        type="button"
                        aria-label="编辑后重新发送"
                        disabled={replyActions?.editReady === false}
                        title="编辑后重新发送"
                        className="rounded p-1 hover:bg-accent"
                        onClick={editUserMessage}
                      >
                        <PencilLine className="size-3" />
                      </button>
                    )}
                    {canSetGoalFromMessage && (
                      <button
                        type="button"
                        aria-label="设为 Goal"
                        className="rounded p-1 hover:bg-accent"
                        onClick={() => onSetGoalFromMessage?.(plainTextForCopy)}
                      >
                        <Flag className="size-3" />
                      </button>
                    )}
                  </>
                }
              />
            ) : (
              <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                {replyButton}
                <button
                  type="button"
                  onClick={handleCopyMessage}
                  className="inline-flex items-center justify-center rounded p-1 text-muted-foreground hover:text-foreground hover:bg-background-interactive transition-colors"
                  title="复制消息"
                  aria-label="复制消息"
                >
                  {copySuccess ? (
                    <Check className="size-3 text-status-nominal" />
                  ) : (
                    <Copy className="size-3" />
                  )}
                </button>
                {onEditUserMessage && (
                  <button
                    type="button"
                    onClick={editUserMessage}
                    disabled={replyActions?.editReady === false}
                    className="inline-flex items-center justify-center rounded p-1 text-muted-foreground hover:text-foreground hover:bg-background-interactive transition-colors"
                    title="编辑后重新发送"
                    aria-label="编辑后重新发送"
                  >
                    <PencilLine className="size-3" />
                  </button>
                )}
                {canSetGoalFromMessage && (
                  <button
                    type="button"
                    onClick={() => onSetGoalFromMessage?.(plainTextForCopy)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-muted-foreground hover:text-foreground hover:bg-background-interactive transition-colors"
                    title="设为 Goal"
                    aria-label="设为 Goal"
                  >
                    <Flag className="size-3" />
                    <span className="text-[11px]">设为目标</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

  const assistantBody = content ? (
    <div
      data-message-body
      data-compact-final-body={compact?.finalBody}
      className={cn(
        "min-w-0 max-w-full overflow-hidden break-words rounded-lg [overflow-wrap:anywhere]",
        !compact && "px-3"
      )}
    >
      <ChatMessageIdentityContext.Provider value={message.id}>
        {content}
      </ChatMessageIdentityContext.Provider>
    </div>
  ) : null
  const botAssistantActions =
    presentation === "bot" ? (
      <BotMessageActions
        messageId={message.id}
        replyAction={replyButton}
        className={cn(
          !content && "px-3",
          "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 data-[open=true]:opacity-100"
        )}
        moreActions={
          <>
            <button
              type="button"
              onClick={handleCopyMessage}
              aria-label="复制消息"
              title="复制消息"
              className="rounded p-1 hover:bg-accent"
            >
              {copySuccess ? <Check className="size-3" /> : <Copy className="size-3" />}
            </button>
            {shareBotReply && content && plainTextForCopy.trim() && !message.subagent_tool_call_id && !message.is_error &&
              (!isStreaming || message.ordinal !== undefined) && (
              <button type="button" aria-label="发到群" title="发到群" className="rounded p-1 hover:bg-accent"
                onClick={() => shareBotReply(message.id)}><Share2 className="size-3" /></button>
            )}
            {canForkFromMessage && (
              <button
                type="button"
                disabled={forkFromMessageDisabled}
                aria-label="从这里 fork"
                title="从这里 fork"
                className="rounded p-1 hover:bg-accent"
                onClick={() => onForkFromMessage?.(message)}
              >
                {isForkingThisMessage ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <GitFork className="size-3" />
                )}
              </button>
            )}
          </>
        }
      />
    ) : null

  const isToolCallPendingApproval = (callId: string | undefined, slot: number): boolean => {
    if (pendingApprovalToolCallKeys) {
      return pendingApprovalToolCallKeys.has(getWorkerToolUiKey(message.id, callId, slot))
    }
    const pendingIds = pendingApproval?.pendingToolCallIds
    if (pendingIds?.length) return Boolean(callId && pendingIds.includes(callId))
    return Boolean(callId && pendingApproval?.tool_call?.id === callId)
  }

  return withReplyMenu(
    <div
      data-message-bubble="assistant"
      data-file-only={hasDeliveredFiles && !content && message.tool_calls?.every(call => call.name === "bot_deliver_files") || undefined}
      className="group overflow-hidden space-y-1.5"
    >
      {shouldShowMessageHead && !compact?.hideAssistantHead && (
        <div data-message-meta className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-4">
          <CmbDevClawLogo className="size-5 shrink-0 object-contain" />
          <span className="text-xs font-medium text-muted-foreground">CMBDevClaw</span>
          {assistantStartTimeLabel && (
            <time
              dateTime={assistantStartTimeLabel}
              className="text-xs whitespace-nowrap tabular-nums text-muted-foreground"
              title="回复开始时间（本地时间）"
            >
              开始于 {assistantStartTimeLabel}
            </time>
          )}
          {!shouldHideDuration && <DurationShow durationMs={duration} text="耗时" />}
        </div>
      )}
      <div
        className={cn(
          "flex-1 min-w-0 overflow-hidden",
          compact ? "compact-message-flow" : "space-y-2",
          presentation === "bot" && "bot-assistant-content"
        )}
      >
        {compact?.beforeContent}
        {reasoningText && !compact?.hideReasoning && showExecutionDetails && (
          <div className="px-3">
            <button
              type="button"
              onClick={toggleReasoning}
              className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/35 px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
              aria-expanded={reasoningOpen}
            >
              {reasoningOpen ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
              <span>思考</span>
            </button>
            {reasoningOpen && (
              <div
                data-chat-search-ignore
                className="mt-2 rounded-md border border-border/70 bg-muted/25 px-3 py-2 text-sm text-muted-foreground"
              >
                <StreamingMarkdown isStreaming={Boolean(isStreaming)} threadId={threadId}>
                  {reasoningText}
                </StreamingMarkdown>
              </div>
            )}
          </div>
        )}
        {reasoningText && !compact?.hideReasoning &&
          !showExecutionDetails &&
          activityPresentation == null &&
          isStreaming &&
          !content &&
          !hasToolCalls && (
            <div className="px-3 text-xs text-muted-foreground" role="status">
              正在思考…
            </div>
          )}
        {presentation === "bot" && content ? (
          <div className="bot-assistant-content-row">
            <div className="bot-message-bubble-wrap">
              {assistantBody}
              {botAssistantActions}
            </div>
          </div>
        ) : (
          assistantBody
        )}
        {hasToolCalls && compact?.tools !== "hide" && (
          <div className={compact ? "compact-message-tools overflow-hidden" : "space-y-2 overflow-hidden"}>
            {(compact?.toolOrder ?? message.tool_calls!).map((callOrSlot, position) => {
              const index = typeof callOrSlot === "number" ? callOrSlot : position
              const replacements = compact?.tools
              if (replacements && replacements !== "hide" && replacements.has(index)) {
                const row = replacements.get(index)
                return row == null ? null : <React.Fragment key={index}>{row}</React.Fragment>
              }
              const toolCall = normalizeToolCallForDisplay(message.tool_calls![index])
              const toolId = getWorkerToolUiKey(message.id, toolCall.id, index)
              const toolState = toolCallStates?.get(toolId)
              const resolvedToolCall = hydrateToolCall(toolCall, toolState)
              const result = toolResults?.get(toolId)
              const needsApproval = isToolCallPendingApproval(toolCall.id, index)
              const inferredStatus: ToolCallStatus =
                (presentation === "bot"
                  ? (botToolResultStatus(resolvedToolCall, result) ?? toolState?.status)
                  : toolState?.status) ||
                (needsApproval
                  ? "awaiting_approval"
                  : result !== undefined
                    ? "completed"
                    : isResultlessCompletedToolCall(resolvedToolCall)
                      ? "completed"
                      : isStreaming
                        ? "running"
                        : "interrupted")
              const statusMeta = getToolStatusMeta(inferredStatus)
              const isHtmlTool = isHtmlRenderToolCall(resolvedToolCall)
              const isExpanded = isHtmlTool
                ? collapsedHtmlTools.has(toolId)
                : collapsedTools.has(toolId)
              const summary = getCollapsedToolCallSummary(resolvedToolCall)
              const previewPath = getToolPreviewPath(resolvedToolCall)
              const isOk =
                result !== undefined &&
                !result?.is_error &&
                (presentation !== "bot" || inferredStatus === "completed")

              // 如果工具需要审批，使用原来的ToolCallRenderer（批量时隐藏按钮）
              if (needsApproval) {
                const isBatch = (pendingApproval?.pendingCount ?? 1) > 1
                // git commit is approved through the dedicated task-card dialog, so the
                // inline approve/reject buttons are hidden to avoid a second (card-less) path.
                const pendingOperation = (
                  pendingApproval as unknown as {
                    operation?: string
                  } | null
                )?.operation
                const isGitCommitApproval = pendingOperation === "git_commit"
                const isAutoGitPushApproval = autoApproveGitPush && pendingOperation === "git_push"
                return (
                  <ToolCallRenderer
                    key={`${toolId}-${needsApproval ? "pending" : "done"}`}
                    toolCall={resolvedToolCall}
                    result={result?.content}
                    isError={result?.is_error}
                    status={inferredStatus}
                    needsApproval={needsApproval}
                    searchableSummary={summary}
                    showApprovalButtons={!isBatch && !isGitCommitApproval && !isAutoGitPushApproval}
                    onApprovalDecision={onApprovalDecision}
                    approvalTypes={
                      (
                        pendingApproval as unknown as {
                          _approvalTypes?: (
                            | "approve"
                            | "approve_session"
                            | "approve_permanent"
                            | "reject"
                          )[]
                        }
                      )?._approvalTypes
                    }
                    threadId={threadId}
                    isStreaming={isStreaming}
                  />
                )
              }

              if (showExecutionDetails && foldedToolCalls.has(toolId)) return null
              const presented =
                presentation === "bot" &&
                !showExecutionDetails &&
                resolvedToolCall.name === "request_user_input" &&
                inferredStatus === "interrupted" &&
                !executionCardCallIds.has(resolvedToolCall.id)
                  ? presentTool?.(resolvedToolCall, result)
                  : result && !result.is_error && inferredStatus === "completed"
                    ? presentTool?.(resolvedToolCall, result, message.id, message.botHistoryDeliveryScope)
                    : !result && inferredStatus === "running"
                      ? presentTool?.(resolvedToolCall)
                      : null
              const desktopClient = window.api?.bots
              const retainedFiles = !presented && presentation === "default" &&
                desktopClient?.authorizeDeliveredFile && result && !result.is_error &&
                resolvedToolCall.name === "bot_deliver_files" && inferredStatus === "completed"
                ? parseBotHistoryFileDelivery(result.content, message.botHistoryDeliveryScope)
                : null
              if (presented || (retainedFiles?.some(file => file.attachmentPath) && desktopClient))
                return (
                  <React.Fragment key={toolId}>
                    {presented ?? (
                      <BotDeliveredFiles files={retainedFiles!} callId={resolvedToolCall.id}
                        client={desktopClient!} threadId={threadId} assistantMessageId={message.id} />
                    )}
                  </React.Fragment>
                )

              // Compact Bot chat shows product cards above and only unresolved
              // user-facing actions below. Never fall back to a raw tool error.
              if (presentation === "bot" && !showExecutionDetails) {
                if (foldedToolCalls.has(toolId) || (inferredStatus !== "failed" && inferredStatus !== "interrupted")) return null
                const label = botExecutionIssueLabel(resolvedToolCall)
                if (!label) return null
                return (
                  <div key={toolId} className="bot-execution-issue">
                    <button
                      type="button"
                      className="bot-execution-issue-toggle"
                      aria-expanded={isExpanded}
                      onClick={() => toggleToolExpansion(toolId, isHtmlTool)}
                    >
                      <Info size={14} aria-hidden="true" />
                      <span>{label}</span>
                      {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span className="sr-only">查看执行详情</span>
                    </button>
                    {isExpanded && (
                      <ToolCallRenderer
                        toolCall={resolvedToolCall}
                        result={result?.content}
                        isError={result?.is_error}
                        status={inferredStatus}
                        needsApproval={false}
                        threadId={threadId}
                      />
                    )}
                  </div>
                )
              }

              if (resolvedToolCall.name === "run_file_program") {
                return <FileProgramStep key={toolId} threadId={threadId} call={resolvedToolCall}
                  result={result?.content} status={inferredStatus} />
              }

              if (compact && (resolvedToolCall.name === "workflow" || resolvedToolCall.name === "structured_output")) {
                const displayStatus = (result && getCompactToolResultStatus(resolvedToolCall, result, inferredStatus)) ?? inferredStatus
                const linkedRun = resolvedToolCall.name === "workflow" && displayStatus === "completed" && !result?.is_error
                  ? compact.renderWorkflowContext?.(toolId) : null
                return (
                  <div key={toolId} className="group flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      {linkedRun ?? (
                        <React.Suspense fallback={null}>
                          <CompactWorkflowToolRow call={resolvedToolCall} result={result} status={displayStatus}
                            submissionText={compact.submissionText}
                            draftContext={resolvedToolCall.name === "workflow" && workflowDraftDiagnostic(result?.content)
                              ? compact.renderWorkflowContext?.(toolId) : undefined}
                            expanded={isExpanded} onToggle={() => toggleToolExpansion(toolId, false)} />
                        </React.Suspense>
                      )}
                    </div>
                    <Dialog>
                      <DialogTrigger asChild>
                        <button type="button" title="查看原始调用记录" aria-label="查看原始调用记录"
                          className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
                          <Info size={14} aria-hidden />
                        </button>
                      </DialogTrigger>
                      <DialogContent aria-describedby={undefined} className="max-h-[85vh] max-w-2xl overflow-y-auto">
                        <DialogTitle>原始调用记录</DialogTitle>
                        <ToolCallRenderer compactDetails toolCall={resolvedToolCall} result={result?.content}
                          isError={Boolean(result?.is_error) || displayStatus === "failed"} status={displayStatus} threadId={threadId} />
                      </DialogContent>
                    </Dialog>
                  </div>
                )
              }

              // 工具执行完成后，显示折叠的标题
              const compactFallback = Boolean(compact) && presentation === "default"
              const fallbackStatus = result?.is_error ? "failed" : inferredStatus
              return (
                <div
                  key={toolId}
                  className={compactFallback ? "compact-tools" : "rounded-sm border overflow-hidden border-border bg-background-elevated"}
                >
                  {(resolvedToolCall.name === "read_attachment_text" || resolvedToolCall.name === "view_attachment_image") && <FileSkillSteps result={result?.content} />}
                  {/* 可折叠的工具标题 */}
                  <div className={compactFallback ? "compact-line" : "flex w-full items-center hover:bg-muted/50 transition-colors"}>
                    <button
                      type="button"
                      onClick={() => toggleToolExpansion(toolId, isHtmlTool)}
                      aria-expanded={compactFallback ? isExpanded : undefined}
                      className={compactFallback ? "compact-entry-toggle" : "flex min-w-0 flex-1 items-center gap-2 px-3 py-2"}
                    >
                      {!compactFallback && (isExpanded ? (
                        <ChevronDown className="size-4 text-muted-foreground shrink-0" />
                      ) : (
                        <ChevronRight className="size-4 text-muted-foreground shrink-0" />
                      ))}

                      <Wrench className={compactFallback ? "compact-leading-icon" : "size-4 shrink-0 text-status-info"} />

                      <span
                        data-chat-search-text
                        className={compactFallback ? "min-w-0 truncate" : "text-xs font-medium min-w-0 truncate text-left"}
                      >
                        {summary}
                      </span>
                      {compactFallback && <ChevronRight aria-hidden className="compact-chevron" />}
                    </button>
                    <div className="flex items-center gap-2 shrink-0 pr-3">
                      {previewPath && isOk && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            openToolFilePreview(threadId, resolvedToolCall.id, previewPath)
                          }}
                          className="inline-flex items-center justify-center rounded border border-border/70 bg-background px-1.5 py-1 text-muted-foreground hover:text-foreground hover:bg-accent/30 transition-colors"
                          title="在右侧资源预览中打开"
                          aria-label="在右侧资源预览中打开"
                        >
                          <Eye className="size-3" />
                        </button>
                      )}

                      {/* 状态指示器 */}
                      {compactFallback ? (
                        fallbackStatus !== "completed" && <span className={fallbackStatus === "failed" ? "compact-issue" : "text-muted-foreground"}>
                          {toolPhaseLabel(toolState) ?? BOT_TOOL_STATUS_LABELS[fallbackStatus]}
                        </span>
                      ) : <div
                        className={`shrink-0 px-2 py-0.5 text-[10px] font-medium rounded ${
                          presentation === "bot" && inferredStatus === "completed"
                            ? "text-muted-foreground"
                            : statusMeta.className
                        }`}
                      >
                        {toolPhaseLabel(toolState) ??
                          (presentation === "bot" ? BOT_TOOL_STATUS_LABELS[inferredStatus] : statusMeta.label)}
                      </div>}
                    </div>
                  </div>

                  {/* 展开的详细内容 */}
                  {isExpanded && (
                    <div className={compactFallback ? "my-2" : "border-t border-border"}>
                      <ToolCallRenderer
                        compactDetails={compactFallback}
                        toolCall={resolvedToolCall}
                        result={result?.content}
                        isError={result?.is_error}
                        status={compactFallback ? fallbackStatus : inferredStatus}
                        needsApproval={false}
                        onApprovalDecision={undefined}
                        isStreaming={isStreaming}
                        threadId={threadId}
                      />
                    </div>
                  )}
                </div>
              )
            })}

            {/* 批量审批栏 - 只在当前消息包含待审批工具调用时显示 */}
            {pendingApproval &&
              (pendingApproval.pendingCount ?? 1) > 1 &&
              onApprovalDecision &&
              message.tool_calls!.some((tc, slot) => isToolCallPendingApproval(tc.id, slot)) && (
                <div className="rounded-sm border border-amber-500/50 bg-amber-500/5 px-3 py-2.5 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-amber-600 dark:text-amber-400 font-medium whitespace-nowrap">
                      共 {pendingApproval.pendingCount} 个命令待审批
                    </span>
                    <span className="text-xs text-status-warning bg-status-warning/10 px-2 py-1 rounded-sm whitespace-nowrap">
                      💡 启用 YOLO 模式可跳过审批
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      className="px-3 py-1.5 text-xs border border-border rounded-sm hover:bg-background-interactive transition-colors"
                      onClick={(e) => {
                        e.stopPropagation()
                        onApprovalDecision("reject")
                      }}
                    >
                      全部拒绝
                    </button>
                    <button
                      className="px-3 py-1.5 text-xs bg-status-nominal/15 text-status-nominal rounded-sm hover:bg-status-nominal/20 transition-colors"
                      onClick={(e) => {
                        e.stopPropagation()
                        onApprovalDecision("approve")
                      }}
                    >
                      全部批准并执行
                    </button>
                  </div>
                </div>
              )}
          </div>
        )}
        {fileCard}
        {!content && botAssistantActions}
        {shouldShowAssistantActions && presentation !== "bot" && (
          <div
            data-message-actions
            className="flex items-center gap-1 px-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
          >
            {replyButton}
            {!hideSubmissionCopy && (
              <button
                type="button"
                onClick={handleCopyMessage}
                className="inline-flex items-center justify-center rounded p-1 text-muted-foreground hover:text-foreground hover:bg-background-interactive transition-colors"
                title="复制消息"
                aria-label="复制消息"
              >
                {copySuccess ? <Check className="size-3 text-status-nominal" /> : <Copy className="size-3" />}
              </button>
            )}
            {canForkFromMessage ? (
              <button
                type="button"
                onClick={() => onForkFromMessage?.(message)}
                disabled={forkFromMessageDisabled}
                className={cn(
                  "inline-flex items-center justify-center rounded p-1 transition-all transform active:scale-95",
                  forkFromMessageDisabled
                    ? "cursor-not-allowed text-muted-foreground/40"
                    : "text-muted-foreground hover:text-foreground hover:bg-background-interactive hover:scale-110"
                )}
                title={isLoading ? "运行中，无法 fork" : "从这里 fork"}
                aria-label="从这里 fork"
              >
                {isForkingThisMessage ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <GitFork className="size-3" />
                )}
              </button>
            ) : null}
            {/* 点赞按钮 */}
            <button
              type="button"
              onClick={() => {
                setLikedMessageId(message.id)
                setDislikedMessageId(null)
                handleFeedbackSubmit("like")
              }}
              className={`inline-flex items-center justify-center rounded p-1 transition-all transform hover:scale-110 active:scale-95 ${
                likedMessageId === message.id
                  ? "text-green-500"
                  : "text-muted-foreground hover:text-foreground hover:bg-background-interactive"
              }`}
              title="点赞"
              aria-label="点赞"
            >
              {likedMessageId === message.id ? (
                <Smile className="size-3" />
              ) : (
                <ThumbsUp className="size-3" />
              )}
            </button>
            {/* 点踩按钮 */}
            <button
              type="button"
              onClick={() => {
                handleOpenFeedbackDialog("dislike")
              }}
              className={`inline-flex items-center justify-center rounded p-1 transition-all transform hover:scale-110 active:scale-95 ${
                dislikedMessageId === message.id
                  ? "text-red-500"
                  : "text-muted-foreground hover:text-foreground hover:bg-background-interactive"
              }`}
              title="点踩"
              aria-label="点踩"
            >
              {dislikedMessageId === message.id ? (
                <Frown className="size-3" />
              ) : (
                <ThumbsDown className="size-3" />
              )}
            </button>
          </div>
        )}
      </div>
      {/* 点赞点踩反馈对话框 */}
      <MessageFeedbackDialog
        open={feedbackDialogOpen}
        onClose={() => setFeedbackDialogOpen(false)}
        onSubmit={handleFeedbackSubmit}
        submitting={feedbackSubmitting}
      />
    </div>
  )
}

function areMessageBubblePropsEqual(
  previous: Readonly<MessageBubbleProps>,
  next: Readonly<MessageBubbleProps>
): boolean {
  return (
    previous.compact === next.compact &&
    previous.fileCard === next.fileCard &&
    areMessageRenderFieldsEqual(previous.message, next.message) &&
    (previous.message === next.message ||
      getAssistantStartTime(previous.message) === getAssistantStartTime(next.message)) &&
    (previous.previousMessage?.role ?? null) === (next.previousMessage?.role ?? null) &&
    previous.isStreaming === next.isStreaming &&
    previous.showAssistantMeta === next.showAssistantMeta &&
    previous.pendingApproval === next.pendingApproval &&
    previous.autoApproveGitPush === next.autoApproveGitPush &&
    previous.onApprovalDecision === next.onApprovalDecision &&
    previous.onEditUserMessage === next.onEditUserMessage &&
    previous.onSetGoalFromMessage === next.onSetGoalFromMessage &&
    previous.onForkFromMessage === next.onForkFromMessage &&
    previous.forkingMessageId === next.forkingMessageId &&
    previous.threadId === next.threadId &&
    previous.messageGeneration === next.messageGeneration &&
    previous.messageRevision === next.messageRevision &&
    previous.rememberMarkdownExpansion === next.rememberMarkdownExpansion &&
    previous.isLoading === next.isLoading &&
    previous.hasUserAfterHead === next.hasUserAfterHead &&
    previous.assistantDurationMs === next.assistantDurationMs &&
    previous.userSendTimeLabel === next.userSendTimeLabel &&
    previous.searchLocation === next.searchLocation &&
    areMessageToolRenderInputsEqual(previous.message, previous, next)
  )
}

// Parent stream updates recreate the transcript array and global tool maps.
// Compare only fields rendered by this bubble plus this message's own tool
// entries, so unchanged history can actually stop at the React.memo boundary.
export const MessageBubble = React.memo(MessageBubbleImpl, areMessageBubblePropsEqual)
