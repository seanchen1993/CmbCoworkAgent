import { isBotSkill } from "../../../../shared/bots/skill-selection"
import { releaseDraftDocuments, useDraftDocumentLifetime } from "@/lib/draft-document-tickets"
import { detachFileDraft } from "@/lib/submitting-file-draft"
import { AttachmentArchive } from "./AttachmentQa"
import { cleanIpcError } from "@/lib/harness-ipc-error"
import { assertBotDocumentSubmission, assertLiveDeferredImports, documentTickets, useDocumentImports, withBotDocumentScope } from "@/lib/attachment-qa"
import { appendDesignPrompt, editDesignDraftText, findDesignHandoffSkill, referencedDesignSnapshots, withoutDesignDirectives,
  validateDesignDraft, type DesignComposerHandoff } from "@/lib/design-attachment-handoff"
import { addBtwReference, clearBtwReferences, useBtwReferences, type BtwReference } from "@/lib/btw-references"
import { isBtwThreadId } from "../../../../shared/btw-chat"
import { prepareBtwComposerFocus } from "@/lib/btw-composer-focus"
import { appendBtwReferences, readBtwReferences } from "../../../../shared/btw-references"
import "./chat-floating.css"
import { BtwSelection } from "./BtwSelection"
import { BTW_QUEUE_CONFIGURATION_ERROR, drainHiddenBtwQueue, resumeVisibleBtwQueue, confirmBtwMessageDurable, getSideQuestion, isBtwSubmissionBlocked, loadBtwWorkspaceFiles, useBtwChat, useDesktopBtwViewport, openBtw } from "@/lib/btw-chat"
import { respondBtwSkillConfirmation, respondBtwSkillIntent } from "@/lib/btw-chat"
import { getChatEscapeOverlay, ownsChatPaneEscape } from "@/lib/chat-pane-escape"
import { useFloatingChatLayout, useMainComposerActionsRef } from "./use-floating-chat-layout"
import { chatScrollInsets } from "@/lib/chat-scroll-insets"
import { useChatSourceNavigation } from "@/lib/chat-source-navigation"
import type { BotGroupInputControl } from "@/components/bots/BotGroupMentionInput"
import { attachmentV2WriteEnabled, botPreviewFallbackError, fairTextEnabled, legacyLiteralAttachmentError } from "@/lib/attachment-write-rollout"
import { releaseDraftText, useDraftTextPreview } from "@/lib/draft-text"
import { needsTypedSelectionReview } from "@/lib/draft-selection"
import {
  botAttachmentSelections,
  COORDINATOR_SELECTION_ERROR,
  hasNarrowedAttachmentSelection
} from "../../../../shared/attachment-selection"
import { botAttachmentLabels, botPreflightFiles, botSubmissionParts, clearBotEditorLayout, loadBotEditorLayout, projectBotMentions } from "@/lib/bot-editor-layout"
import { botEditorParts } from "@/lib/bot-editor-document"
import { parseBotMessageMentions } from "../../../../shared/bots/message-mentions"
import type { BotDefinition, BotMessageReply } from "../../../../shared/bots/contracts"
import { botReplyDisplayText, parseBotMessageReply } from "../../../../shared/bots/message-reply"
import { finishThreadSearchNavigation, isCurrentThreadSearchNavigation, isReadOnlyProjectSearchThread, isThreadSearchSurface, useThreadSearch, type DurableSearchNavigation } from "@/lib/thread-search-navigation"
import { projectHumanGate } from "../../../../shared/harness-notifications"
import { IDLE_MODEL_OUTSIDE_HOURS_MESSAGE } from "../../../../shared/idle-model-service-window"
import { IDLE_MODEL_SAP_REQUIRED_MESSAGE } from "../../../../shared/model-catalog"
import { useHarnessNotifications } from "@/lib/harness-notifications"
import { BizRetryDecisionCard } from "@/components/harness-board/BizRetryNotice"
import React, {
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
  useState,
  useSyncExternalStore,
  useContext
} from "react"
import {
  ChatReplySourceContext,
  ChatReplyActionsContext,
  ChatMessageVisibilityContext,
  ChatActivityPresentationContext,
  ChatExecutionCardCallIdsContext,
  ChatExecutionDetailsContext,
  ChatFoldedToolCallsContext,
  ChatDesktopWorkIdContext,
  ChatToolPresentationContext,
  ChatUserImagePresentationContext
} from "./chat-presentation-context"
import { AttachmentReceipt, MessageImageGallery } from "./MessageImageGallery"
import type { SnapshotRef } from "../../../../shared/design-capability"
import { DesignAttachmentChips } from "./DesignAttachmentChips"
import { QueuedMessageActions } from "./QueuedMessageActions"
import { orderWorkDeliveryRows, projectBotExecution } from "@/lib/bot-execution-visibility"
import { botMessageHasEntranceBody } from "@/lib/bot-message-entrance"
import { isMainBotQuestionCall, pendingBotQuestionCallId } from "@/lib/bot-question-history"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkBreaks from "remark-breaks"
import type { VirtuosoHandle } from "react-virtuoso"
import {
  Reply,
  ArrowUp,
  Square,
  AlertCircle,
  X,
  Code2,
  ChevronDown,
  ChevronUp,
  Hand,
  ShieldCheck,
  Info,
  Database,
  Layers,
  Clock,
  Notebook,
  Zap,
  Sparkles,
  Wrench,
  CircleAlert,
  FilePenLine,
  Plus,
  Loader2,
  Minimize2,
  Flag,
  CheckCircle2,
  PauseCircle,
  PlayCircle,
  Trash2,
  Copy,
  Workflow,
  GitFork,
  FolderOpen,
  CornerDownRight,
  GripVertical,
  ListEnd,
  Check,
} from "lucide-react"
import type { FileAttachment, HarnessRunDetailViewModel, QueuedMessage } from "@/types"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { IconPopoverButton } from "@/components/ui/icon-popover-button"
import { ConversationSettingsPopover } from "./ConversationSettingsPopover"
import { SystemPromptPreviewButton } from "./SystemPromptPreviewButton"
import { useYoloMode } from "./use-yolo-mode"
import { isThreadDeletionPending, isThreadRetired, rememberFinishedWorkflowAgents, selectThreadSummary, useAppStore } from "@/lib/store"
import { GitChangeNotice } from "@/components/git/GitChangeNotice"
import {
  consumePendingHarnessNextAction,
  getPendingHarnessNextAction,
  getPendingHarnessNextActionVersion,
  subscribePendingHarnessNextActions
} from "@/lib/harness-next-action"
import { cn } from "@/lib/utils"
import {
  getAppleIntelligenceGlowEnabled,
  subscribeAppleIntelligenceGlow
} from "@/lib/apple-intelligence-glow"
import { useShallow } from "zustand/react/shallow"
import {
  useCurrentThread,
  useThreadStream,
  useThreadContext,
  type ApiErrorDetailState
} from "@/lib/thread-context"
import { filterCoordinatorNoiseMessages } from "@/lib/message-display-helpers"
import { canChangeThreadAgentMode } from "@/lib/agent-mode-switch-availability"
import { parseBotHistoryFileDelivery } from "../../../../shared/bots/file-delivery"
import {
  compactSearchDismissalScope,
  createCompactToolProjector,
  type CompactSearchDismissal,
  type CompactTurnOutcome
} from "@/lib/compact-tool-projection"
import {
  readWithoutCompactReading,
  subscribeWithoutCompactReading
} from "@/lib/compact-tool-reading"
import {
  forgetCompactStopBeforeGuideReply,
  readCompactStopsBeforeGuideReply,
  rememberCompactStopBeforeGuideReply,
  useCompactToolDisplay
} from "@/lib/compact-tool-preference"
import { compactGapToolKeys, compactToolTailIndex, findLegacyApprovalUserMessageId, getCompactToolResultStatus } from "@/lib/tool-call-display-state"
import { matchesToolBatch } from "@/lib/live-tool-phases"
import { getWorkerToolUiKey } from "@/lib/worker-tool-result-key"
import {
  messageHasVisibleRow,
  normalizeVisibleReasoningText
} from "@/lib/message-display-visibility"
import {
  hasWorkflowPanelCapability,
  isCoordinatorModeMetadata,
  isMultiModeMetadata,
  isWorkflowModeMetadata
} from "@/lib/coordinator-mode-helpers"
import { ModelSwitcher } from "./ModelSwitcher"
import { BackgroundShellStopButton } from "./BackgroundShellStopButton"
import { FileProgram } from "./FileProgram"
import { AgentModeSwitcher, type ChatAgentMode } from "./AgentModeSwitcher"
import { workflowOverviewLoaded, WorkflowCompactCard, WorkflowLaunchLink, WorkflowRunPanel, WorkflowHistoryButton } from "./WorkflowRunPanel"
import { WorkflowRunsDialog } from "./WorkflowRunsDialog"
import type { ArchivedWorkflowCard, WorkflowCardAttempt } from "../../../../shared/workflow-card"
import { archivedWorkflowCardRequests, createWorkflowCardProjector, rememberCompletedWorkflowCard, type CompletedWorkflowCard } from "@/lib/workflow-run-view"
import { BackgroundTaskStatus } from "./BackgroundTaskStatus"
import { getCreatedTime } from "@/lib/message-bubble-timing"
import { SandboxModeSwitcher } from "./SandboxModeSwitcher"
import { MemorySessionSwitcher } from "./MemorySessionSwitcher"
import { ThreadRemoteAccessBadge, ThreadRemoteAccessSwitcher } from "./ThreadRemoteAccessSwitcher"
import { useThreadRemoteAccess } from "@/lib/builtin-robot-remote-access"
import { OutputStyleSwitcher } from "./OutputStyleSwitcher"
import { WorkspacePicker } from "./WorkspacePicker"
import { TaskCommitBindingControl } from "../git/TaskCommitBindingControl"
import { ChatTodos } from "./ChatTodos"
import { ContextUsageIndicator } from "./ContextUsageIndicator"
import {
  getSystemConstraintsLoadCounts,
  hasNoLoadedSystemConstraints
} from "@/lib/system-constraints-status"
import { SystemConstraintsPreviewPopover } from "@/components/panels/SystemConstraintsPanel"
import type {
  GoalUiState,
  ForkableCheckpoint,
  HITLRequest,
  Message,
  SkillMetadata,
  Thread,
  ThreadForkOverrides,
  ToolCall,
  ToolResult,
  ToolCallState,
  ToolCallStatus,
  UserInputResponse
} from "@/types"
import {
  ChatMessageVirtualList,
  getChatHistoryAnchorTop,
  shouldVirtualizeChatMessageList,
  type ChatApprovalDecision
} from "./ChatMessageVirtualList"
import { ChatScrollNavigator } from "./ChatScrollNavigator"
import { ChatScrollToBottomButton } from "./ChatScrollToBottomButton"
import {
  ChatSearchOverlay,
  isChatSearchRangeVisible,
  useChatSearchShortcut,
  type ChatSearchReadingHit,
  type DurableChatSearchOptions,
  type DurableChatSearchMatch,
  type DurableChatSearchPage
} from "./ChatSearchOverlay"
import { getChatScrollSessionStore, type ChatScrollSessionAnchor } from "./chat-scroll-session-store"
import { captureReadingAnchor, trackChatWidthAnchor } from "./chat-scroll-width-anchor"
import { WelcomeSkills } from "./WelcomeSkills"
import { SkillCreateConfirmDialog, type SkillConfirmRequest } from "./SkillCreateConfirmDialog"
import { UserInputRequestDialog, type UserInputRequestDialogLayout } from "./UserInputRequestDialog"
import { AgentGitCommitDialog } from "./AgentGitCommitDialog"
import { ContextReminderController, isContextReminderPending } from "./ContextReminderController"
import { YoloEnableConfirmDialog } from "@/components/YoloEnableConfirmDialog"
import { uploadChatData } from "@/api"
import { insertLog } from "../../../js/mmjUtils"
import { toast } from "sonner"
import { runChatGitPush } from "@/lib/chat-git-push"
import { SlashCommandPopover } from "@/features/slash-commands/SlashCommandPopover"
import { BUILTIN_BROWSER_COMMAND } from "@/features/builtin-browser/builtin-browser"
import { getSkillDisplayLabel } from "@/features/slash-commands/skill-display-label"
import { formatHookClockTime, HOOK_TIME_ZONE_LABEL } from "../../../../shared/hook-time"
import {
  getBuiltinBrowserTitleSource,
  isBuiltinBrowserCommandSelection,
  parseBuiltinBrowserEditDraft,
  resolveBuiltinBrowserVisibleUserText,
  shouldRemoveBuiltinBrowserChipWithBackspace
} from "@/features/builtin-browser/chat-integration"
import {
  BOT_WORK_SLASH_COMMANDS,
  BTW_SLASH_COMMANDS,
  findInlineSlashQuery,
  isBareGoalSlashCommandInput,
  isGoalSlashCommandInput,
  isGoalSlashControlCommandInput,
  isGoalSlashResumeCommandInput,
  isGoalSlashTransportSensitiveControlCommandInput,
  isGoalTerminatingControlCommandInput,
  resolveGoalRuntimeComposerState,
  useSlashCommands,
  type SlashCommandItem
} from "@/features/slash-commands/useSlashCommands"
import {
  extractAtFileMentions,
  removeAtFileTokenFromInput,
  useAtFileMentions,
  type AtFileSuggestion
} from "@/features/mentions/useAtFileMentions"
import { AtFileMentionPopover } from "@/features/mentions/AtFileMentionPopover"
import {
  readBoundedWorkspaceMentionFile,
  matchedWorkspaceMentions,
  workspaceMentionDraftView,
  splitWorkspaceTokens,
  inspectDraftWorkspaceMentions,
  retainMentionedWorkspaceFilesForWorkspace,
  resolveAtFileAttachments,
  resolveAtFileSelection
} from "@/features/mentions/atFileAttachments"
import { MentionFileChip } from "@/features/mentions/MentionFileChip"
import type { PreviewFigure, PreviewPixels } from "../../../../shared/attachment-preview"
import { DraftAttachmentCard } from "./AttachmentCard"
import { DEFAULT_IM_CHANNEL_ID } from "../../../../shared/im-gateway-contract"
import { GOAL_USER_EVENT_MESSAGE_ID_PREFIX } from "../../../../shared/goal-events"
import { findThreadMessageGapTailStart } from "@/lib/thread-message-pages"
import { COMPACT_COMMAND_PREFIX, compactDraftText, parseCompactCommand } from "../../../../shared/context-compaction-events"
import { splitGoalTransportPayload } from "../../../../shared/goal-slash"
import { preparePromptHistory } from "@/lib/prompt-history"
import { THREAD_ATTACHMENT_SURFACES, canAwaitFiles, waitForComposerFiles, waitForFilePreparation, browserFileBudgetError, draftFigureBudget, fileJobId, holdsFileJob, matchesDraftJob, orderedComposerFileRows, readComposerPaste, useComposerFileJobs, workspaceCandidateInput, type ComposerFileInput } from "@/lib/composer-file-jobs"
import { FileJobChip } from "./FileJobChip"
import type { FileJobScope } from "../../../../shared/file-jobs"
import { usePromptHistory } from "./usePromptHistory"
import { isSameGitWorkspacePath, normalizeGitWorkspacePathKey, normalizeWorkspacePathKey } from "../../../../shared/workspace-path"
import {
  attachmentFallbackText,
  attachmentImages,
  submittedAttachmentImages,
  MAX_CHAT_IMAGE_REFERENCES,
  isChatImagePath,
  isVisualDocumentPath,
  DEFAULT_ATTACHMENT_TOTAL_CHARS,
  attachmentSourceBudgetError,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_PICKER_FILES
} from "../../../../shared/file-attachment"
import { attachmentDisplayText, cleanUserAttachmentContentForDisplay, displayControls } from "../../../../shared/user-attachment-display"
import { buildAttachmentMessageParts } from "../../../../shared/attachment-message-parts"
import { attachmentDisplayBlock, attachmentLabelRanges, fileInfoPositions, compileAttachmentMessageV2, type AttachmentPartV2 } from "../../../../shared/attachment-message-v2"
import { editQueueLayout, resolveSubmissionParts, submissionText } from "../../lib/ordered-submission"
import { InlineComposerSession } from "../../lib/inline-composer-session"
import { inlineDisplay, inlineRanges, pasteCharacterCount, type InlineDraft } from "../../lib/inline-composer"
import { attachmentVisualCount, compileTextAttachmentParts, mentionForDisplay, planAttachmentDelivery, summarizeAttachmentFiles, type AttachmentDeliveryScope } from "../../../../shared/attachment-delivery"
import type { BotAttachmentRecipient } from "../../../../shared/bots/contracts"
import { requireAttachmentRouteFingerprint, type AttachmentPreflightResult } from "../../../../shared/ordinary-attachment-delivery"
import { readAttachmentModelPolicy, subscribeModelCatalog } from "@/lib/model-catalog-cache"
import { AttachmentSendCancelled } from "@/lib/attachment-confirmation"
import { assertStableAttachmentRoute, attachmentModelName, ordinarySubmissionFile, hasPartialDirectText, reviewAttachmentChange, presentDraftDelivery, reviewBotDocumentDelivery, attachmentUserText, authorizeAttachmentDelivery, confirmTextDelivery, deliveryScope, sameDeliveryScope } from "@/lib/attachment-preflight"
import { AttachmentDeliveryNotice } from "./AttachmentDeliveryNotice"
import { botInputFileIds } from "../../../../shared/bots/input-files"
import { botDraftExcerpts } from "../../../../shared/bots/attachment-excerpts"
import { resolveChatSearchContiguousTailStart } from "@/lib/chat-search-gap-boundary"
import { createMessageIdIndexLookup, type MessageIdIndexLookup } from "@/lib/lazy-message-id-index"
import { BuiltinBrowserChip } from "@/features/builtin-browser/BuiltinBrowserChip"
import { SkillChip } from "@/features/slash-commands/skill-chip"
import { selectSkillForSlashName } from "@/features/slash-commands/skill-merge"
import { formatSkillUseBlock, parseSkillUseBlock } from "@/features/slash-commands/skill-marker"
import {
  ensureDisabledSkillsChangedInvalidationSource,
  ensureSkillsChangedInvalidationSource,
  isSkillCatalogFresh,
  projectChatSkillCatalog,
  readSkillCatalogCache,
  revalidateSkillCatalog,
  subscribeSkillCatalogInvalidation,
  type ChatSkillCatalogProjection
} from "@/lib/app-catalog-cache"
import { readHarnessBoardCatalogCache } from "@/components/harness-board/harness-board-cache"
import { bindOrdinaryImageDraft, chatFileJobDraftKey, threadDraftIncarnation } from "@/lib/bot-conversation-draft"
import {
  claimImageComposer,
  canDismissImageReview,
  imageComposerSource,
  imageDeliveryAction,
  imageQueuePresentation,
  isActiveImageReceipt,
  parkImageOutbox,
  canReplayLegacyImageModel,
  replaceEditableImageOutbox,
  runFrozenImageOutbox,
  type ImageSendPhase
} from "@/lib/image-outbox"
import { matchesThreadIncarnationSnapshot, threadIncarnationKey } from "../../../../shared/thread-incarnation"
import {
  getQueuedModelContent,
  hasQueuedSelectionReferences,
  SELECTION_REFERENCE_ERROR,
  getQueuedDisplayContent,
  getQueuedPreview,
  guardCoordinatorPlainText,
  canClaimQueuedMessage,
  canResumeParkedQueuedMessage,
  hasUnresolvedQueuedHandoff,
  nextOrdinaryQueuedMessage,
  prepareParkedSkillResume,
  classifyGuidedMessage
} from "@/lib/queued-message-content"
import { findEnabledSkillSelection, getSkillMetadataId, isSkillDisabled } from "@/lib/skill-ids"
import {
  excludeDuplicateGoalSidecars,
  formatGoalEventMessage,
  isVisibleCheckpointTranscriptMessage
} from "@/lib/goal-transcript"
import { buildGoalPanelViewModel, goalVerdictTone } from "@/lib/goal-panel-view"
import { buildLatestChatReportBatch, type ChatReportBatch } from "@/lib/chat-report-batch"
import {
  markChatReportUploadFailed,
  markChatReportUploadSucceeded,
  reserveChatReportMessageIds
} from "@/lib/chat-report-upload-cache"
import {
  resolveGoalControlSubmitRoute,
  shouldClearPendingApprovalAfterGoalControl
} from "@/lib/goal-control-submit"
import {
  getSubmitInFlightReleaseVersion,
  releaseSubmitInFlightLock,
  shouldQueueBehindInFlightSubmit,
  shouldUseSubmitInFlightLock,
  submitInFlightLockStore,
  queuedDraftPreparationLock,
  subscribeSubmitInFlightRelease,
  tryAcquireSubmitInFlightLock
} from "@/lib/submit-in-flight-lock"
import { GitBranchSwitcher } from "./GitBranchSwitcher"
import { ProcessingDuration } from "./ProcessingDuration"
import { ContextCompactionCard } from "./ContextCompactionCard"
import { ModelRetryProgress } from "./ModelRetryProgress"
import { HookLogModal } from "./HookLogViews"
import {
  shouldHydrateDurableSearchMatch,
  boundChatSearchCorpus,
  chatSearchDocumentUnits,
  type ChatSearchCorpus,
  type ChatSearchDocument
} from "@/lib/chat-search-matches"
import {
  createChatMessageProjector,
  noReplayAssistantContent,
  resolveChatReplayAliases
} from "@/lib/chat-message-projection"
import { createChatSearchIndexer } from "@/lib/chat-search-indexer"
import { findChatSearchLocationRange } from "@/lib/chat-search-dom"
import {
  createChatSearchPlan,
  appendChatSearchToolSummaries
} from "../../../../shared/chat-search-plan"
import {
  areChatSearchPlansEqual,
  type ChatSearchLocation,
  type ChatSearchReveal
} from "../../../../shared/chat-search-types"
import { getChatThreadProjectionRuntime } from "@/lib/chat-thread-projection-cache"
import {
  chatScrollTailMessageIdentity,
  classifyChatScrollTailChange,
  shouldMarkChatTailContentGrowth
} from "@/lib/chat-scroll-tail-change"
import {
  hydrateInitialWorkspaceFiles,
  isWorkspaceFileScanSnapshot,
  loadWorkspaceFilesDeduped,
  resumeWorkspaceFilesDeduped
} from "@/lib/workspace-file-load"
import {
  createChatScrollState,
  isChatScrollDetached,
  mergeChatScrollEffects,
  resolveChatBottomScrollWriter,
  resolveChatViewportScrollEvent,
  shouldFollowChatOutput,
  transitionChatScroll,
  type ChatScrollEffect,
  type ChatScrollEvent,
  type ChatScrollState,
  type ChatScrollTransition
} from "../../../../shared/chat-scroll-controller"
import {
  isProjectModeAgentTeamEnabled,
  isProjectModeAgentTeamSelectionDisabled
} from "../../../../shared/project-mode-agent-team"

const PROJECT_MODE_AGENT_TEAM_ENABLED = isProjectModeAgentTeamEnabled(
  import.meta.env.VITE_PROJECT_MODE_AGENT_TEAM_ENABLED
)
const REMOTE_THREAD_TIP_DISMISSALS_STORAGE_KEY = "chat:remote-thread-tip-dismissals"

function loadRemoteThreadTipDismissals(): Set<string> {
  try {
    const raw = sessionStorage.getItem(REMOTE_THREAD_TIP_DISMISSALS_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((threadId): threadId is string => typeof threadId === "string"))
  } catch {
    return new Set()
  }
}

function persistRemoteThreadTipDismissals(threadIds: Set<string>): void {
  try {
    sessionStorage.setItem(REMOTE_THREAD_TIP_DISMISSALS_STORAGE_KEY, JSON.stringify([...threadIds]))
  } catch {
    // Tip dismissal is a best-effort, renderer-session-only preference.
  }
}
const CHAT_AT_BOTTOM_THRESHOLD_PX = 32
const CHAT_USER_SCROLL_INTENT_WINDOW_MS = 350
const CHAT_BOTTOM_SETTLE_MAX_FRAMES = 60
const CHAT_FOLLOW_SETTLE_MAX_FRAMES = 12
const CHAT_HISTORY_ANCHOR_MAX_FRAMES = 120
const CHAT_HISTORY_ANCHOR_STABLE_FRAMES = 12
const CHAT_SESSION_ANCHOR_STABLE_FRAMES = 2
const CHAT_LOCAL_SEARCH_HISTORY_LIMIT = 500
const CHAT_LOCAL_SEARCH_CORPUS_TEXT_LIMIT = 4 * 1024 * 1024
function awaitWorkspaceMentionLoad<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    const error = new Error("Workspace mention load was cancelled")
    error.name = "AbortError"
    return Promise.reject(error)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort)
      const error = new Error("Workspace mention load was cancelled")
      error.name = "AbortError"
      reject(error)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    void operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

interface PendingDurableHistoryAnchor {
  threadId: string
  generation: number
  messageId: string
  viewportTop: number
  previousMessageCount: number
  previousLoadedMessageCount: number
  attempt: number
  stableFrames: number
}

interface PendingChatSessionAnchor extends ChatScrollSessionAnchor {
  threadId: string
  attempt: number
  stableFrames: number
  loadingWindow?: boolean
  searchHit?: { location: ChatSearchLocation; query: string; offsetFromViewportTop: number }
}

function interruptionNoticeCopy(
  event: string,
  action: string
): {
  title: string
  explanation: string
} {
  if (event.startsWith("Failure fuse")) {
    return {
      title: "工具失败熔断已停止本轮",
      explanation: "这是工具失败熔断结果，不是应用崩溃。你可以调整策略后发送新消息继续对话。"
    }
  }
  if (event.startsWith("Tool-call loop")) {
    return {
      title: "重复工具调用熔断已停止本轮",
      explanation:
        "这是重复工具调用熔断结果，不是 Hook 策略或应用崩溃。你可以调整策略后发送新消息继续对话。"
    }
  }
  return {
    title: action === "halt" ? "Hook 已停止本轮" : "Hook 已阻断本轮",
    explanation: "这是 Hook 策略结果，不是 Agent 运行错误。你可以发送新消息继续对话。"
  }
}

function formatGoalDuration(createdAt: number, updatedAt: number, active: boolean): string {
  const end = active ? Date.now() : updatedAt
  const seconds = Math.max(0, Math.round((end - createdAt) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`
}

function goalStatusView(status: "active" | "paused" | "complete"): {
  label: string
  icon: React.JSX.Element
  className: string
} {
  if (status === "complete") {
    return {
      label: "已完成",
      icon: <CheckCircle2 className="size-4 text-emerald-600" />,
      className: "text-status-nominal"
    }
  }
  if (status === "paused") {
    return {
      label: "已暂停",
      icon: <PauseCircle className="size-4 text-amber-600" />,
      className: "text-status-warning"
    }
  }
  return {
    label: "进行中",
    icon: <Flag className="size-4 text-sky-600" />,
    className: "text-status-info"
  }
}

function goalEventTimeLabel(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString() : ""
}

function GoalStatusPanel({
  goalUi,
  open,
  readOnly,
  onOpenChange,
  onCommand,
  onEditGoal
}: {
  goalUi: GoalUiState
  open: boolean
  readOnly: boolean
  onOpenChange: (open: boolean) => void
  onCommand: (command: string) => void
  onEditGoal: () => void
}): React.JSX.Element | null {
  const goal = goalUi.goal
  if (!goal) return null

  const status = goalStatusView(goal.status)
  const panel = buildGoalPanelViewModel(goalUi)
  if (!panel) return null
  const {
    latestEvents,
    canPause,
    canResume,
    progressPercent,
    contextText,
    progressItems: allProgressItems,
    evidenceItems: allEvidenceItems,
    blockerItems: allBlockerItems,
    hasLedgerDetails,
    verdictLabel,
    evaluatorReason,
    recentEventSummary
  } = panel
  const duration = formatGoalDuration(goal.createdAt, goal.updatedAt, goal.status === "active")

  return (
    <TooltipProvider delayDuration={180}>
      <div className="relative mx-auto mb-2 max-w-3xl">
        <div
          className={cn(
            "flex items-center gap-3 rounded-2xl border border-border bg-background-elevated/90 px-3 py-2 shadow-[0_14px_42px_rgba(0,0,0,0.12)] backdrop-blur-2xl dark:shadow-[0_16px_42px_rgba(0,0,0,0.28)]",
            status.className
          )}
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-3 text-left"
            onClick={() => onOpenChange(!open)}
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-background-interactive shadow-[0_6px_18px_rgba(0,0,0,0.10)] ring-1 ring-border">
              {status.icon}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="shrink-0 text-sm font-semibold">Goal {status.label}</span>
                <span className="shrink-0 rounded-full border border-border bg-background-interactive/85 px-2 py-0.5 text-[11px] text-muted-foreground">
                  {duration} · {goal.turnsUsed}/{goal.maxTurns} 轮
                </span>
              </span>
              <span className="mt-0.5 block truncate text-xs opacity-80">{goal.objective}</span>
            </span>
          </button>

          <div className="flex shrink-0 items-center gap-1">
            {!readOnly && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="flex size-8 items-center justify-center rounded-full bg-background-interactive/90 text-foreground/70 ring-1 ring-border transition-colors hover:bg-secondary hover:text-foreground"
                    onClick={onEditGoal}
                    aria-label="编辑 Goal"
                  >
                    <FilePenLine className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>编辑目标</TooltipContent>
              </Tooltip>
            )}
            {!readOnly && canPause && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="flex size-8 items-center justify-center rounded-full bg-background-interactive/90 text-foreground/70 ring-1 ring-border transition-colors hover:bg-secondary hover:text-foreground"
                    onClick={() => onCommand("/goal pause")}
                    aria-label="暂停 Goal"
                  >
                    <PauseCircle className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>暂停</TooltipContent>
              </Tooltip>
            )}
            {!readOnly && canResume && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="flex size-8 items-center justify-center rounded-full bg-background-interactive/90 text-foreground/70 ring-1 ring-border transition-colors hover:bg-secondary hover:text-foreground"
                    onClick={() => onCommand("/goal resume")}
                    aria-label="继续 Goal"
                  >
                    <PlayCircle className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>继续</TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="flex size-8 items-center justify-center rounded-full bg-background-interactive/90 text-foreground/70 ring-1 ring-border transition-colors hover:bg-secondary hover:text-foreground"
                  onClick={() => onOpenChange(!open)}
                  aria-label="查看 Goal 详情"
                >
                  <Info className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent>详情</TooltipContent>
            </Tooltip>
            {!readOnly && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="flex size-8 items-center justify-center rounded-full bg-background-interactive/90 text-foreground/70 ring-1 ring-border transition-colors hover:bg-secondary hover:text-foreground"
                    onClick={() => onCommand("/goal clear")}
                    aria-label="清除 Goal"
                  >
                    <Trash2 className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>清除</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {open && (
          <div className="fixed bottom-24 right-5 top-16 z-40 flex w-[min(480px,calc(100vw-40px))] flex-col overflow-hidden rounded-3xl border border-border bg-background shadow-[0_24px_80px_rgba(0,0,0,0.22)] dark:shadow-[0_24px_80px_rgba(0,0,0,0.45)]">
            <div className="border-b border-border bg-background-elevated px-5 py-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="flex size-10 items-center justify-center rounded-full bg-background-interactive shadow-sm ring-1 ring-border">
                      {status.icon}
                    </span>
                    <div className="text-lg font-semibold text-foreground">Goal {status.label}</div>
                    <div className="rounded-full border border-border bg-background-interactive px-2 py-0.5 text-xs text-muted-foreground">
                      {duration} · {goal.turnsUsed}/{goal.maxTurns} 轮
                    </div>
                    <div
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-xs font-medium",
                        goalVerdictTone(goal.lastVerdict)
                      )}
                    >
                      最近判断：{verdictLabel}
                    </div>
                  </div>
                  <div className="mt-3 line-clamp-2 text-sm leading-6 text-foreground/80">
                    {goal.objective}
                  </div>
                </div>
                <button
                  type="button"
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-background-interactive text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  onClick={() => onOpenChange(false)}
                  aria-label="关闭 Goal 详情"
                >
                  <X className="size-4" />
                </button>
              </div>
              <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-background-interactive">
                <div
                  className={cn(
                    "h-full rounded-full",
                    goal.status === "complete"
                      ? "bg-emerald-500"
                      : goal.status === "paused"
                        ? "bg-amber-500"
                        : "bg-sky-500"
                  )}
                  style={{ width: `${Math.max(4, progressPercent)}%` }}
                />
              </div>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-5 py-4 text-sm break-words [overflow-wrap:anywhere]">
              <section
                className={cn(
                  "min-w-0 overflow-hidden rounded-2xl border p-4 shadow-[inset_0_1px_0_var(--border)]",
                  goalVerdictTone(goal.lastVerdict)
                )}
              >
                <div className="mb-2 flex items-center gap-2 text-xs font-semibold">
                  <Sparkles className="size-4" />
                  Evaluator 最近判断
                </div>
                <div className="whitespace-pre-wrap break-words text-base leading-7 text-foreground/90 [overflow-wrap:anywhere]">
                  {evaluatorReason}
                </div>
                <div className="mt-3 rounded-xl bg-background-interactive/70 px-3 py-2 text-xs leading-5 text-muted-foreground">
                  这里展示的是 evaluator 根据最近一轮 assistant 回复、工具结果和持久化 ledger
                  做出的判断。它解释为什么 Goal 会继续、暂停或完成。
                </div>
              </section>

              <section className="min-w-0 overflow-hidden rounded-2xl border border-border bg-background-elevated p-4">
                <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <Flag className="size-4" />
                  目标与完成标准
                </div>
                <div className="space-y-3">
                  <div>
                    <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      当前目标
                    </div>
                    <div className="whitespace-pre-wrap break-words leading-6 [overflow-wrap:anywhere]">
                      {goal.objective}
                    </div>
                  </div>
                  {goal.completionCondition !== goal.objective && (
                    <div className="border-t border-border pt-3">
                      <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                        完成条件
                      </div>
                      <div className="whitespace-pre-wrap break-words leading-6 [overflow-wrap:anywhere]">
                        {goal.completionCondition}
                      </div>
                    </div>
                  )}
                  {contextText && (
                    <div className="border-t border-border pt-3">
                      <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                        <Notebook className="size-3.5" />
                        启动上下文
                      </div>
                      <div className="whitespace-pre-wrap break-words leading-6 text-foreground/80 [overflow-wrap:anywhere]">
                        {contextText}
                      </div>
                    </div>
                  )}
                </div>
              </section>

              <section className="min-w-0 overflow-hidden rounded-2xl border border-border bg-background-elevated p-4">
                <div className="mb-1 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <Layers className="size-4" />
                  进展与证据
                </div>
                <div className="mb-3 text-xs leading-5 text-muted-foreground">
                  以下条目来自 evaluator 返回的 ledger_patch，是它从对话、工具结果和 assistant
                  验证摘要里提炼出的判断依据。
                </div>

                {!hasLedgerDetails ? (
                  <div className="rounded-xl border border-dashed border-border bg-background-interactive/70 px-3 py-4 text-center text-xs text-muted-foreground">
                    暂无 ledger 条目。下一轮评估后会在这里记录进展、证据或阻塞。
                  </div>
                ) : (
                  <div className="space-y-4">
                    {allProgressItems.length > 0 && (
                      <div>
                        <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-foreground/80">
                          <CheckCircle2 className="size-3.5 text-emerald-600" />
                          已确认进展
                        </div>
                        <ol className="space-y-2">
                          {allProgressItems.map((item, index) => (
                            <li key={`progress-${index}`} className="flex min-w-0 gap-2 leading-5">
                              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-status-nominal/10 text-[11px] font-semibold text-status-nominal">
                                {index + 1}
                              </span>
                              <span className="min-w-0 whitespace-pre-wrap break-words text-foreground/85 [overflow-wrap:anywhere]">
                                {item}
                              </span>
                            </li>
                          ))}
                        </ol>
                      </div>
                    )}

                    {allEvidenceItems.length > 0 && (
                      <div className="border-t border-border pt-4">
                        <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-foreground/80">
                          <Database className="size-3.5 text-sky-600" />
                          证据
                        </div>
                        <ol className="space-y-2">
                          {allEvidenceItems.map((item, index) => (
                            <li key={`evidence-${index}`} className="flex min-w-0 gap-2 leading-5">
                              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-status-info/10 text-[11px] font-semibold text-status-info">
                                {index + 1}
                              </span>
                              <span className="min-w-0 whitespace-pre-wrap break-words text-foreground/85 [overflow-wrap:anywhere]">
                                {item}
                              </span>
                            </li>
                          ))}
                        </ol>
                      </div>
                    )}

                    {allBlockerItems.length > 0 && (
                      <div className="border-t border-border pt-4">
                        <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-foreground/80">
                          <CircleAlert className="size-3.5 text-amber-600" />
                          未解决问题
                        </div>
                        <ol className="space-y-2">
                          {allBlockerItems.map((item, index) => (
                            <li key={`blocker-${index}`} className="flex min-w-0 gap-2 leading-5">
                              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-status-warning/10 text-[11px] font-semibold text-status-warning">
                                {index + 1}
                              </span>
                              <span className="min-w-0 whitespace-pre-wrap break-words text-foreground/85 [overflow-wrap:anywhere]">
                                {item}
                              </span>
                            </li>
                          ))}
                        </ol>
                      </div>
                    )}
                  </div>
                )}
              </section>

              <section className="min-w-0 overflow-hidden rounded-2xl border border-border bg-background-elevated p-4">
                <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <Clock className="size-4" />
                  最近事件
                </div>
                <div className="mb-3 rounded-xl bg-background-interactive/70 px-3 py-2 text-xs leading-5 text-muted-foreground">
                  最近一条：{recentEventSummary}
                </div>
                <details>
                  <summary className="cursor-pointer list-none rounded-lg border border-border px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/40">
                    展开事件历史（{latestEvents.length}）
                  </summary>
                  {latestEvents.length === 0 ? (
                    <div className="mt-3 rounded-lg bg-background-interactive/70 px-3 py-2 text-xs text-muted-foreground">
                      暂无事件
                    </div>
                  ) : (
                    <div className="mt-3 space-y-3">
                      {latestEvents.map((event) => (
                        <div
                          key={event.event_id}
                          className="border-l-2 border-border-emphasis pl-3"
                        >
                          <div className="mb-1 text-[11px] text-muted-foreground">
                            {goalEventTimeLabel(event.created_at)}
                          </div>
                          <div className="whitespace-pre-wrap break-words text-xs leading-5 text-foreground/80 [overflow-wrap:anywhere]">
                            {formatGoalEventMessage(event.message)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </details>
              </section>
            </div>

            {!readOnly && <div className="flex items-center justify-between gap-2 border-t border-border bg-background-elevated px-5 py-3">
              <button
                type="button"
                className="rounded-xl px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted"
                onClick={() => onCommand("/goal")}
              >
                刷新状态
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="rounded-xl border border-border px-3 py-2 text-sm font-medium transition-colors hover:bg-muted"
                  onClick={onEditGoal}
                >
                  编辑
                </button>
                {canPause && (
                  <button
                    type="button"
                    className="rounded-xl bg-foreground px-3 py-2 text-sm font-medium text-background transition-colors hover:bg-foreground/85"
                    onClick={() => onCommand("/goal pause")}
                  >
                    暂停
                  </button>
                )}
                {canResume && (
                  <button
                    type="button"
                    className="rounded-xl bg-foreground px-3 py-2 text-sm font-medium text-background transition-colors hover:bg-foreground/85"
                    onClick={() => onCommand("/goal resume")}
                  >
                    继续
                  </button>
                )}
                <button
                  type="button"
                  className="rounded-xl border border-border px-3 py-2 text-sm font-medium transition-colors hover:bg-muted"
                  onClick={() => onCommand("/goal clear")}
                >
                  清除
                </button>
              </div>
            </div>}
          </div>
        )}
      </div>
    </TooltipProvider>
  )
}

interface AgentStreamValues {
  todos?: Array<{ id?: string; content?: string; status?: string }>
}

export type ChatSurface =
  | "btw"
  | "default"
  | "harness-project"
  | "harness-feature-session"
  | "requirement-session"
  | "bot"

interface ChatSurfaceConfig {
  showWelcomeHeadline: boolean
  showWelcomeSkillTabs: boolean
  showHarnessDialogTips: boolean
}

const CHAT_SURFACE_CONFIG: Record<ChatSurface, ChatSurfaceConfig> = {
  btw: { showWelcomeHeadline: false, showWelcomeSkillTabs: false, showHarnessDialogTips: false },
  bot: { showWelcomeHeadline: false, showWelcomeSkillTabs: false, showHarnessDialogTips: false },
  "requirement-session": {
    showWelcomeHeadline: false,
    showWelcomeSkillTabs: false,
    showHarnessDialogTips: false
  },
  default: {
    showWelcomeHeadline: true,
    showWelcomeSkillTabs: true,
    showHarnessDialogTips: false
  },
  "harness-project": {
    showWelcomeHeadline: false,
    showWelcomeSkillTabs: true,
    showHarnessDialogTips: true
  },
  "harness-feature-session": {
    showWelcomeHeadline: false,
    showWelcomeSkillTabs: false,
    showHarnessDialogTips: false
  }
}

const SIDE_COMPOSER_SLASH_COMMANDS = [BUILTIN_BROWSER_COMMAND]

const compactToolViews = {
  CompactToolGroup: React.lazy(() =>
    import("./CompactToolGroup").then(module => ({ default: module.CompactToolGroup }))
  ),
  CompactWorkedHeader: React.lazy(() =>
    import("./CompactToolGroup").then(module => ({ default: module.CompactWorkedHeader }))
  ),
  WorkflowCompactCard
}
const BotPrivateMentionInput = React.lazy(() => import("@/components/bots/BotGroupMentionInput")
  .then((module) => ({ default: module.BotPrivateMentionInput })))

export interface ManagedChatTurn {
  independentWork?: boolean
  activeWorkRequestId?: string
  manualCompactionWorkId?: string
  fileJobScope?: Extract<FileJobScope, { kind: "bot" }>
  fileDraftSaveError?: () => string | null
  /** Host-selected Bot skills; null/omitted keeps the ordinary catalog. */
  templateSkills?: Array<{name:string;path:string}>
  allowedSkillNames?: string[] | null
  /** Optional Bot task ownership UI; ordinary conversations have neither slot nor styling. */
  composerHeader?: React.ReactNode
  composerAction?: React.ReactNode
  composerSendAction?: React.ReactNode
  workReference?: import("../../../../shared/bots/work-reference").BotWorkReference
  userOwnsComposer?: boolean
  controlColor?: string
  /** Bot-owned task details keep the original draft while hiding all compose controls. */
  composerReadOnlyReason?: string
  /** Focus only after an explicit, acknowledged task control action. */
  controlFocusRequest?: { id: number; target: "composer" | "control" }
  /** Only local private Bot conversations supply a verified same-host roster. */
  mentionOptions?: { bots: BotDefinition[]; groups: readonly import("../../../../shared/bots/im-channel").BotGroupTarget[]; filesOnly?: boolean }
  /** Trusted local task: preserve the Thread's configuration; its model control lives in the task header. */
  ownerConversation?: boolean
  /** A linked task can also be opened inside Bots, where the composer stays compact. */
  inChatMode?: boolean
  /** A trusted external work stays text-only even when opened on the desktop. */
  textOnlyReason?: string
  /** Host-owned file selection; returns references to files retained in its workspace. */
  attachFiles?(maxFiles: number, maxChars: number): Promise<FileAttachment[]>
  inspectWorkspaceMention?(fileId: string, maxChars: number, existingBytes: number): Promise<import("../../../../shared/file-attachment").WorkspaceMentionInspection>
  attachWorkspaceFile?(fileId: string, maxChars: number): Promise<FileAttachment>
  readAttachmentImages?(inputId: string, query: PreviewPixels): Promise<PreviewFigure[]>
  attachFileBytes?(
    files: Array<{ fileName: string; bytes: ArrayBuffer }>,
    maxChars: number
  ): Promise<FileAttachment[]>
  attachmentRecipient?: Pick<BotDefinition, "id" | "modelRef">
  preflightAttachments?(files: FileAttachment[], userText: string, allowTextOnly: boolean, displayOnly?: boolean): Promise<BotAttachmentRecipient[]>
  configureModel?(): void
  /** Bot inbox transport reuses the original durable draft queue, separate from runtime guidance. */
  submitDraft?(draft: QueuedMessage): Promise<void>
  chooseSkillTarget?(draft: QueuedMessage): void
  /** Removes a retained Bot draft; does not withdraw agent guidance or cancel accepted work. */
  discardDraft?(draft: QueuedMessage): void
  validateDraft?(draft: QueuedMessage): string | null
  reconcileDrafts?(drafts: QueuedMessage[]): Promise<void>
  draftReceiptRevision?: string
  sendingDraftIds?: ReadonlySet<string>
  activeAttachmentDraftId?: string
  queuedVisualDraftIds?: ReadonlySet<string>
  maxPendingDrafts?: number
  submit: NonNullable<ReturnType<typeof useThreadStream>["stream"]>["submit"]
  cancel(): Promise<void>
  /** A background stop control remains available without putting the composer in foreground loading state. */
  stopLabel?: string
  busy: boolean
  /** Detached work may be busy while the inbox can immediately handle another message. */
  busySubmitLabel?: string
  /** Presentation hint only; the Host still validates the exact source and run lease. */
  canReplyToQuestionsInComposer?: boolean
  placeholder: string
}

interface ChatContainerProps {
  managedTurn?: ManagedChatTurn
  /** Host-owned pending work, kept beside the composer rather than above history. */
  composerNotice?: React.ReactNode
  /** A former Bot composer draft stays durable through ordinary submit preparation. */
  restoredBotDraft?: boolean
  restoredBotDraftError?: string | null
  restoredBotDraftSaveError?: React.RefObject<string | null>
  threadId: string
  surface?: ChatSurface
  deferWorkflowCardReads?: boolean
  visible?: boolean
  hideWelcomeSkillTabs?: boolean
  /** Present only for the initial draft requirement composer; ordinary chat uses its existing path. */
  draftCreation?: {
    header: React.ReactNode
    footer: React.ReactNode
    workspacePicker: React.ReactNode
    submissionBlocked: boolean
    resolveSubmitWorkspace: () => Promise<string>
  }
  readOnlyReason?: string | null
  historyOnly?: boolean
  /** Group execution records may answer existing requests while their composer stays read-only. */
  allowUserInputInReadOnly?: boolean
  onHarnessSessionCreated?: (threadId: string) => void
}

interface SkillIntentBannerRequest {
  requestId: string
  summary: string
  toolCallCount: number
  turnCount: number
  mode: "mode_a_rule" | "mode_b_llm"
  recommendationReason?: string
  /** Opaque context — cached so the retry button can replay generation without a new threshold. */
  context: unknown
}

function mergeToolCallArgs(
  baseArgs?: Record<string, unknown>,
  liveArgs?: Record<string, unknown>
): Record<string, unknown> {
  return {
    ...(baseArgs || {}),
    ...(liveArgs || {})
  }
}

function getToolCallFilePath(args?: Record<string, unknown>): string | undefined {
  const path = args?.path ?? args?.file_path
  return typeof path === "string" && path.trim() ? path : undefined
}

function getToolCallCommand(args?: Record<string, unknown>): string | undefined {
  return typeof args?.command === "string" && args.command.trim() ? args.command : undefined
}

function getToolCallCode(args?: Record<string, unknown>): string | undefined {
  return typeof args?.code === "string" && args.code.trim() ? args.code : undefined
}

function getToolCallTimeout(args?: Record<string, unknown>): number | undefined {
  return typeof args?.timeoutMs === "number" ? args.timeoutMs : undefined
}

function isTerminalToolCallStatus(status?: ToolCallStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "rejected"
  )
}

const THINKING_MESSAGES = [
  "我先想想...",
  "让我捋一捋...",
  "我去翻翻代码...",
  "我来找线索...",
  "先做个判断...",
  "我再核对一下...",
  "先把思路摊开...",
  "我来拼一下答案...",
  "我再压一遍细节...",
  "先看下上下文...",
  "我再过一遍日志...",
  "我来换个角度...",
  "先把重点抓出来...",
  "让我算一轮...",
  "我再确认一下...",
  "我先试条路...",
  "我去查个依据...",
  "我先把话说准...",
  "我再补一刀...",
  "我来收个尾...",
  "先别急，快到了...",
  "差最后一段了...",
  "我再润一润...",
  "再给我两秒...",
  "我来给你个稳妥版...",
  "我先把坑绕开...",
  "我再压压风险...",
  "先把答案打磨下...",
  "马上给你结果...",
  "就快好了..."
]

const ATTACH_FILE_POPOVER_CONTENT = (
  <div className="font-medium">添加文件</div>
)
const MAX_ATTACHMENTS = MAX_ATTACHMENT_PICKER_FILES
const MAX_TOTAL_CHARS = MAX_ATTACHMENT_TOTAL_CHARS
const AT_FILE_PREVIEW_LANE = "chat-at-file-submit"
/** 输入框正文独立限额，附件摘录按可用上下文另行分配。 */
const MAX_INPUT_CHARS = 24_000

// Distinguishes a live Enter/send that is still preparing its payload from other
// users of the shared submit lock (notably the queue pump). A second Enter during
// this preparation window is a duplicate gesture and must be rejected; a genuinely
// new message racing a pump before isLoading updates should still be queued.
// Keep the marker across composer unmounts and tab switches.
const liveSubmitPreparingThreads = new Set<string>()
const queueSendPhases = new Map<string, ImageSendPhase>()
const imageQueueErrors = new Map<string, { id: string; message: string; preflightModel?: string }>()
const REJECTED_IMAGE_QUEUE_ERROR = "附件投递未成功。原文与图片已保留，可编辑草稿，或选择模型后重新发送。"
const LEGACY_IMAGE_RECEIPT_ERROR = "旧图片草稿缺少完整提交记录，请核对会话后移除草稿。"
const LEGACY_FROZEN_MODEL_ERROR = "旧图片草稿的原视觉模型不可用或缺少记录。可选择视觉模型，核对后作为新提交发送。"
const LEGACY_IMAGE_QUEUE_SCOPE_ERROR = "旧图文草稿缺少可核对的正文来源，请选择视觉模型，或重新添加附件后发送。"
const IMAGE_QUEUE_MODEL_REQUIRED_ERROR = "图文草稿的原模型不可用，请选择支持图片的模型后重试。"
const IMAGE_QUEUE_WORKSPACE_MISMATCH = "图片消息属于原工作区或原会话。可返回原工作区，或移除草稿。"
const editingImageIds = new Set<string>()
const parkingImageIds = new Set<string>()

// A side conversation can still be opening when its parent composer remounts.
const openingSideRequests = new Map<string, Promise<string | undefined>>()
/** Same-run corrections are acknowledged durably and rendered through the ordered
 * stream boundary. Solo/Team/Workflow live + reload coverage lives in
 * tests/bots-private-group-app.spec.ts. Stop remains an explicit separate action. */
const CURRENT_RUN_GUIDE_UI_ENABLED = true
const ORDINARY_BOT_QUOTE_UNAVAILABLE = "无法核对原引用。草稿已保留，请重试或取消回复后发送。"
const QUEUE_MODEL_REQUIRED_ERROR = "请先在下方选择模型后再发送消息。"
const QUEUE_MODEL_MISSING_ERROR = "当前线程模型不存在，请重新选择模型。"
const QUEUE_MODEL_UNAVAILABLE_ERROR = "当前模型不可用，请先在模型配置中设置 API 密钥。"
const QUEUE_WORKSPACE_REQUIRED_ERROR = "请先选择一个工作区文件夹再发送消息。"
const RECOVERABLE_QUEUE_ERRORS = new Set([
  BTW_QUEUE_CONFIGURATION_ERROR,
  QUEUE_MODEL_REQUIRED_ERROR,
  QUEUE_MODEL_MISSING_ERROR,
  QUEUE_MODEL_UNAVAILABLE_ERROR,
  IDLE_MODEL_OUTSIDE_HOURS_MESSAGE,
  IDLE_MODEL_SAP_REQUIRED_MESSAGE,
  QUEUE_WORKSPACE_REQUIRED_ERROR
])
const CHAT_REPORT_UPLOAD_DEBOUNCE_MS = 250
const CHAT_REPORT_RETRY_DELAY_MS = 1_000
const CHAT_REPORT_MAX_RETRY_ATTEMPTS = 3

async function revalidateOrdinaryBotReply(thread: Pick<Thread, "thread_id" | "created_at" | "metadata"> | null, reply: BotMessageReply): Promise<BotMessageReply> {
  const revalidate = window.api.bots?.conversations?.revalidateDraftReply
  if (!thread || !revalidate) throw new Error(ORDINARY_BOT_QUOTE_UNAVAILABLE)
  return revalidate(
    { kind: "local_thread", threadId: thread.thread_id, incarnation: threadDraftIncarnation(thread) },
    reply
  )
}

const ROTATING_WORDS = [
  "编写代码",
  "调试问题",
  "创建技能",
  "管理任务",
  "重构项目",
  "解答疑惑",
  "审查代码",
  "优化性能",
  "编写测试",
  "设计方案",
  "分析日志",
  "部署上线"
]

const getMessageText = (content: Message["content"]): string => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""

  return content
    .map((block) => {
      if (block.type === "text") return block.text ?? ""
      if (typeof block.content === "string") return block.content
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

function cleanUserAttachmentMarkupForDisplay(message: Message): Message {
  if (
    message.role !== "user" ||
    typeof message.content !== "string" ||
    !message.content.includes("<attachment ")
  ) {
    return message
  }

  const content = cleanUserAttachmentContentForDisplay(message.content)
  return { ...message, content }
}

interface ThreadDisplayBaselineCacheEntry {
  contentVersion: number
  sourceLength: number
  sourceTailSnapshot: Message | undefined
  sourceTailProjected: boolean
  baseline: Message[]
}

const threadDisplayBaselineCache = new WeakMap<
  readonly Message[],
  ThreadDisplayBaselineCacheEntry
>()

function getThreadDisplayBaseline(
  messages: readonly Message[],
  contentVersion: number
): Message[] {
  const cached = threadDisplayBaselineCache.get(messages)
  if (cached?.contentVersion === contentVersion) return cached.baseline
  const sourceTail = messages.at(-1)
  if (
    cached &&
    cached.sourceLength === messages.length &&
    cached.sourceTailSnapshot &&
    sourceTail &&
    sourceTail.role !== "user" &&
    cached.sourceTailSnapshot.id === sourceTail.id &&
    cached.sourceTailSnapshot.role === sourceTail.role &&
    cached.sourceTailSnapshot.tool_call_id === sourceTail.tool_call_id
  ) {
    const projectedTail = filterCoordinatorNoiseMessages(
      isVisibleCheckpointTranscriptMessage(sourceTail)
        ? [cleanUserAttachmentMarkupForDisplay(sourceTail)]
        : []
    )
    if (!cached.sourceTailProjected && projectedTail.length === 0) {
      cached.contentVersion = contentVersion
      cached.sourceTailSnapshot = sourceTail
      return cached.baseline
    }
    if (
      cached.sourceTailProjected &&
      projectedTail.length === 1 &&
      cached.baseline.at(-1)?.id === sourceTail.id
    ) {
      cached.baseline[cached.baseline.length - 1] = projectedTail[0]
      cached.contentVersion = contentVersion
      cached.sourceTailSnapshot = sourceTail
      return cached.baseline
    }
  }
  const baseline = filterCoordinatorNoiseMessages(
    excludeDuplicateGoalSidecars(messages.filter(isVisibleCheckpointTranscriptMessage))
      .map(cleanUserAttachmentMarkupForDisplay)
  )
  threadDisplayBaselineCache.set(messages, {
    contentVersion,
    sourceLength: messages.length,
    sourceTailSnapshot: sourceTail,
    sourceTailProjected: Boolean(sourceTail && baseline.at(-1)?.id === sourceTail.id),
    baseline
  })
  return baseline
}

type ForkDestinationMode = "local" | "workspace"

interface MessageForkDialogTarget {
  sourceThreadId: string
  sourceWorkspacePath: string | null
  message: Message
  checkpoint: ForkableCheckpoint
}

interface RemoteThreadDisplayInfo {
  kind: "inbox" | "feature"
  historical: boolean
  featureLabel?: string
}

function getRemoteThreadDisplayInfo(thread: Pick<Thread, "metadata"> | null): RemoteThreadDisplayInfo | null {
  const metadata = thread?.metadata
  if (!metadata || (metadata.targetKind !== "inbox" && metadata.targetKind !== "feature")) {
    return null
  }
  const delivery = metadata.imDeliveryContext
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) return null
  const context = delivery as Record<string, unknown>
  if (context.provider !== DEFAULT_IM_CHANNEL_ID || typeof context.conversationKey !== "string") {
    return null
  }
  if (metadata.targetKind === "inbox") {
    return { kind: "inbox", historical: metadata.remoteState === "historical" }
  }
  const harnessFeature = metadata.harnessFeature
  if (!harnessFeature || typeof harnessFeature !== "object" || Array.isArray(harnessFeature)) {
    return null
  }
  const feature = harnessFeature as Record<string, unknown>
  if (typeof feature.projectId !== "string" || typeof feature.slug !== "string") return null
  return {
    kind: "feature",
    historical: metadata.remoteState === "historical",
    featureLabel: feature.slug
  }
}

function getForkWorkspacePath(thread: Pick<Thread, "metadata"> | null): string | null {
  const workspacePath = thread?.metadata?.workspacePath
  return typeof workspacePath === "string" && workspacePath.trim() ? workspacePath : null
}

function getForkWorkspaceLabel(path: string | null): string {
  if (!path) return "未关联工作区"
  const segments = path.split(/[\\/]/).filter(Boolean)
  return segments.at(-1) || path
}

function formatForkCheckpointTime(value?: string): string {
  if (!value) return "未知时间"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString()
}

function getForkMessagePreview(message: Message): string {
  const text = getMessageText(message.content).replace(/\s+/g, " ").trim()
  if (!text) return "这条消息没有可预览文本"
  return text.length > 180 ? `${text.slice(0, 180)}...` : text
}

const MESSAGE_FORK_CHECKPOINT_HINT = "可在左侧会话列表右键该会话，选择“从 checkpoint fork”。"

function getMessageForkCheckpointHint(errorMessage?: string): string {
  const message = errorMessage?.trim()
  if (!message)
    return `该消息附近没有可精确 fork 的稳定 checkpoint。${MESSAGE_FORK_CHECKPOINT_HINT}`
  return `${message} ${MESSAGE_FORK_CHECKPOINT_HINT}`
}

function RotatingHeadline() {
  const [wordIndex, setWordIndex] = useState(0)
  const [displayed, setDisplayed] = useState("")
  const [phase, setPhase] = useState<"typing" | "showing" | "erasing">("typing")

  useEffect(() => {
    const word = ROTATING_WORDS[wordIndex]
    let timer: ReturnType<typeof setTimeout> | undefined

    if (phase === "typing") {
      if (displayed.length < word.length) {
        timer = setTimeout(() => setDisplayed(word.slice(0, displayed.length + 1)), 150)
      } else {
        timer = setTimeout(() => setPhase("showing"), 0)
      }
    } else if (phase === "showing") {
      timer = setTimeout(() => setPhase("erasing"), 2000)
    } else if (phase === "erasing") {
      if (displayed.length > 0) {
        timer = setTimeout(() => setDisplayed(displayed.slice(0, -1)), 80)
      } else {
        timer = setTimeout(() => {
          setWordIndex((i) => (i + 1) % ROTATING_WORDS.length)
          setPhase("typing")
        }, 0)
      }
    }

    return () => {
      if (timer) clearTimeout(timer)
    }
  }, [displayed, phase, wordIndex])

  return (
    <div className="mb-6 flex items-center justify-start">
      <div className="text-2xl md:text-3xl font-bold tracking-tight leading-none">
        <span className="text-foreground">为你</span>
        <span className="text-[#D97757] mx-3">{">"}</span>
        <span className="text-[#D97757]">{displayed}</span>
      </div>
    </div>
  )
}

interface HarnessFeatureBinding {
  projectId: string
  slug: string
  runId?: string
}

function getHarnessFeatureBinding(thread: Pick<Thread, "metadata"> | null | undefined): HarnessFeatureBinding | null {
  const harnessFeature = thread?.metadata?.harnessFeature
  if (!harnessFeature || typeof harnessFeature !== "object") {
    return null
  }

  const metadata = harnessFeature as Record<string, unknown>
  const projectId = typeof metadata.projectId === "string" ? metadata.projectId.trim() : ""
  const slug = typeof metadata.slug === "string" ? metadata.slug.trim() : ""
  const runId = typeof metadata.runId === "string" ? metadata.runId.trim() : ""
  return projectId && slug ? { projectId, slug, ...(runId ? { runId } : {}) } : null
}

type HarnessPreferredPlugin = { id?: string; name?: string } | null

function getCachedHarnessPreferredPlugin(projectId: string): HarnessPreferredPlugin {
  const project = readHarnessBoardCatalogCache()?.projects.find(
    (candidate) => candidate.projectId === projectId
  )
  return project ? { id: project.harnessAdapter.id, name: project.harnessAdapter.name } : null
}

interface InitialChatSkillCatalogState {
  projection: ChatSkillCatalogProjection | null
  loading: boolean
  targetProjectId: string | null
  resolvedProjectId: string | null
  preferredPlugin: HarnessPreferredPlugin
}

function createInitialChatSkillCatalogState(
  threadId: string,
  surface: ChatSurface
): InitialChatSkillCatalogState {
  const store = useAppStore.getState()
  const binding = getHarnessFeatureBinding(
    selectThreadSummary(store, threadId)
  )
  const targetProjectId = binding?.projectId ?? null
  const harnessScoped =
    surface === "harness-project" || surface === "harness-feature-session" || Boolean(binding)
  const preferredPlugin = binding ? getCachedHarnessPreferredPlugin(binding.projectId) : null
  const harnessCatalogReady = !binding || preferredPlugin !== null
  const snapshot = readSkillCatalogCache()
  const projection = snapshot
    ? projectChatSkillCatalog(snapshot, {
        harnessScoped,
        preferredPlugin
      })
    : null

  return {
    projection,
    loading: !isSkillCatalogFresh(snapshot, store.pluginVersion) || !harnessCatalogReady,
    targetProjectId,
    resolvedProjectId: harnessCatalogReady ? targetProjectId : null,
    preferredPlugin
  }
}

function getSafeHttpUrl(href: unknown): string | null {
  if (typeof href !== "string") return null
  try {
    const url = new URL(href)
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null
  } catch {
    return null
  }
}

const dialogTipsMarkdownComponents: Components = {
  p({ children }) {
    return <p className="my-1 leading-6 first:mt-0 last:mb-0">{children}</p>
  },
  ul({ children }) {
    return <ul className="my-1 ml-4 list-disc space-y-1 leading-6">{children}</ul>
  },
  ol({ children }) {
    return <ol className="my-1 ml-4 list-decimal space-y-1 leading-6">{children}</ol>
  },
  li({ children }) {
    return <li className="pl-1">{children}</li>
  },
  a({ href, children }) {
    const safeHref = getSafeHttpUrl(href)
    if (!safeHref) return <span>{children}</span>
    return (
      <a
        href={safeHref}
        className="font-medium text-primary underline underline-offset-4"
        onClick={(event) => {
          event.preventDefault()
          void window.electron.openExternal(safeHref)
        }}
      >
        {children}
      </a>
    )
  },
  code({ children }) {
    return (
      <code className="rounded border border-border/70 bg-background/80 px-1 py-0.5 font-mono text-[0.92em] text-foreground">
        {children}
      </code>
    )
  },
  pre() {
    return null
  },
  img() {
    return null
  },
  table() {
    return null
  },
  h1({ children }) {
    return <p className="my-1 font-semibold leading-6 text-foreground">{children}</p>
  },
  h2({ children }) {
    return <p className="my-1 font-semibold leading-6 text-foreground">{children}</p>
  },
  h3({ children }) {
    return <p className="my-1 font-semibold leading-6 text-foreground">{children}</p>
  }
}

class DialogTipsErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true }
  }

  render(): React.ReactNode {
    return this.state.hasError ? null : this.props.children
  }
}

function DialogTipsMarkdown({ content }: { content: string }): React.JSX.Element | null {
  const trimmed = content.trim()
  if (!trimmed) return null

  return (
    <DialogTipsErrorBoundary key={trimmed}>
      <div className="mb-6 max-w-3xl rounded-md border border-border/70 bg-muted/30 px-4 py-3 text-sm text-muted-foreground shadow-sm">
        <ReactMarkdown remarkPlugins={[remarkBreaks]} components={dialogTipsMarkdownComponents}>
          {trimmed}
        </ReactMarkdown>
      </div>
    </DialogTipsErrorBoundary>
  )
}

/**
 * Error card shown when a turn fails. Renders a friendly summary (status label +
 * real reason + hint) with an expandable "显示详情" section carrying the
 * diagnostics needed to locate the cause: status code, error code, request id
 * (copyable), failover chain, and the raw response body.
 */
function ChatErrorCard({
  error,
  detail,
  onDismiss
}: {
  error: string
  detail: ApiErrorDetailState | null
  onDismiss: () => void
}): React.JSX.Element {
  const [showDetails, setShowDetails] = useState(false)

  const title = detail?.statusLabel
    ? `${detail.statusLabel}${detail.status ? `（${detail.status}）` : ""}`
    : "代理出错"
  const reason = (detail?.reason || error || "").trim()
  const hint = detail?.hint
  const displayedModel = detail?.modelDisplayName || detail?.model || detail?.modelName
  const apiModelName = detail?.modelName
  const hasDetails = Boolean(
    detail &&
    (detail.status != null ||
      detail.requestId ||
      detail.code ||
      displayedModel ||
      apiModelName ||
      detail.modelId ||
      (detail.failover && detail.failover.length > 0) ||
      detail.rawBody)
  )

  const copy = (text: string): void => {
    navigator.clipboard?.writeText(text).then(
      () => toast.success("已复制"),
      () => toast.error("复制失败")
    )
  }

  return (
    <div className="flex items-start gap-3 rounded-md border border-destructive/50 bg-destructive/10 p-4">
      <AlertCircle className="size-5 text-destructive shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0">
        <div className="font-medium text-destructive text-sm">{title}</div>
        {reason && (
          <div className="text-sm text-muted-foreground mt-1 break-words whitespace-pre-wrap">
            {reason}
          </div>
        )}
        {hint && <div className="text-xs text-muted-foreground/90 mt-1">{hint}</div>}

        {hasDetails && (
          <>
            <button
              onClick={() => setShowDetails((v) => !v)}
              className="mt-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              {showDetails ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
              {showDetails ? "隐藏详情" : "显示详情"}
            </button>

            {showDetails && (
              <div className="mt-2 space-y-1.5 rounded border border-border/60 bg-background/40 p-2 text-xs text-muted-foreground">
                {detail?.status != null && (
                  <div className="flex gap-2">
                    <span className="shrink-0 w-16 text-muted-foreground/70">状态码</span>
                    <span className="font-mono">{detail.status}</span>
                  </div>
                )}
                {detail?.code && (
                  <div className="flex gap-2">
                    <span className="shrink-0 w-16 text-muted-foreground/70">错误码</span>
                    <span className="font-mono break-all">{detail.code}</span>
                  </div>
                )}
                {detail?.requestId && (
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 w-16 text-muted-foreground/70">请求 ID</span>
                    <span className="font-mono break-all flex-1 min-w-0">{detail.requestId}</span>
                    <button
                      onClick={() => copy(detail.requestId!)}
                      className="shrink-0 rounded p-0.5 hover:bg-muted transition-colors"
                      aria-label="Copy request id"
                    >
                      <Copy className="size-3" />
                    </button>
                  </div>
                )}
                {displayedModel && (
                  <div className="flex gap-2">
                    <span className="shrink-0 w-16 text-muted-foreground/70">模型</span>
                    <span className="font-mono break-all">{displayedModel}</span>
                  </div>
                )}
                {apiModelName && apiModelName !== displayedModel && (
                  <div className="flex gap-2">
                    <span className="shrink-0 w-16 text-muted-foreground/70">Model</span>
                    <span className="font-mono break-all">{apiModelName}</span>
                  </div>
                )}
                {detail?.modelId && detail.modelId !== displayedModel && (
                  <div className="flex gap-2">
                    <span className="shrink-0 w-16 text-muted-foreground/70">配置标识</span>
                    <span className="font-mono break-all">{detail.modelId}</span>
                  </div>
                )}
                {detail?.failover && detail.failover.length > 0 && (
                  <div className="flex gap-2">
                    <span className="shrink-0 w-16 text-muted-foreground/70">故障转移</span>
                    <ul className="flex-1 min-w-0 space-y-0.5">
                      {detail.failover.map((f, i) => (
                        <li key={`${f.modelId}-${i}`} className="break-words">
                          <span className="font-mono">
                            {f.modelDisplayName
                              ? `${f.modelDisplayName} (${f.modelId})`
                              : f.modelName
                                ? `${f.modelName} (${f.modelId})`
                                : f.modelId}
                          </span>
                          ：{f.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {detail?.rawBody && (
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground/70">原始响应</span>
                      <button
                        onClick={() => copy(detail.rawBody!)}
                        className="rounded p-0.5 hover:bg-muted transition-colors"
                        aria-label="Copy raw response body"
                      >
                        <Copy className="size-3" />
                      </button>
                    </div>
                    <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/50 p-1.5 font-mono text-[11px]">
                      {detail.rawBody}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        <div className="text-xs text-muted-foreground mt-2">你可以尝试发送新消息继续对话。</div>
      </div>
      <button
        onClick={onDismiss}
        className="shrink-0 rounded p-1 hover:bg-destructive/20 transition-colors"
        aria-label="Dismiss error"
      >
        <X className="size-4 text-muted-foreground" />
      </button>
    </div>
  )
}

function getVisibleBtwPane(): HTMLElement | null {
  const pane = document.querySelector<HTMLElement>("[data-btw-pane]")
  return pane?.offsetParent ? pane : null
}

export function ChatContainer({
  composerNotice,
  threadId,
  surface = "default",
  visible = true,
  deferWorkflowCardReads = false,
  hideWelcomeSkillTabs = false,
  draftCreation,
  readOnlyReason = null,
  historyOnly = false,
  allowUserInputInReadOnly = false,
  onHarnessSessionCreated,
  managedTurn,
  restoredBotDraft = false,
  restoredBotDraftSaveError,
  restoredBotDraftError = null
}: ChatContainerProps): React.JSX.Element {
  const currentThread = useAppStore(useShallow(state => {
    const row = selectThreadSummary(state, threadId)
    if (!row) return null
    const { thread_id, created_at, metadata, status, title } = row
    return { thread_id, created_at, metadata, status, title }
  }))
  const isDraftCreation = Boolean(draftCreation)
  const isRequirementChat = isDraftCreation || surface === "requirement-session" ||
    (surface === "default" && !managedTurn && !currentThread?.metadata?.botId &&
      (typeof currentThread?.metadata?.requirementId === "string" || currentThread?.metadata?.requirementSkillPolicy === "all"))
  const isDraftRequirement = isDraftCreation ||
    (isRequirementChat && currentThread?.metadata?.requirementSkillPolicy === "all")
  const hasDefaultTitle = Boolean(currentThread?.title?.startsWith("Thread ") ||
    (isDraftRequirement && currentThread?.title === "新需求草稿"))
  const submissionBlocked = draftCreation?.submissionBlocked ?? false
  const resolveSubmitWorkspace = draftCreation?.resolveSubmitWorkspace
  const ComposerFrame = isDraftCreation ? "div" : React.Fragment
  const setGitWorkspaceStatus = useAppStore((state) => state.setGitWorkspaceStatus)
  const remoteThreadInfo = useMemo(() => getRemoteThreadDisplayInfo(currentThread), [currentThread])
  const resolvedReadOnlyReason =
    readOnlyReason ??
    (remoteThreadInfo?.historical
      ? "设备接管前的远程历史 Thread 仅可查看"
      : remoteThreadInfo?.kind === "inbox"
        ? "招乎默认聊天在桌面仅可查看；请从招乎继续发送消息"
        : null)
  const surfaceConfig = CHAT_SURFACE_CONFIG[surface]
  const [threadProjectionRuntime] = useState(() => getChatThreadProjectionRuntime(threadId))
  const chatScrollSessionStore = getChatScrollSessionStore(threadId)
  const [initialChatScrollView] = useState(() => chatScrollSessionStore.open(threadId))
  const initialChatScrollSession = initialChatScrollView.session
  const chatScrollSessionLeaseRef = useRef(initialChatScrollView.lease)
  const initialPendingDurableRevealMessageId = initialChatScrollView.pendingRevealMessageId
  const readOnly = historyOnly || Boolean(resolvedReadOnlyReason)
  const composerReadOnly = historyOnly || Boolean(managedTurn?.composerReadOnlyReason)
  const showBotTaskComposerControls =
    managedTurn?.inChatMode === true && managedTurn.ownerConversation === true && managedTurn.userOwnsComposer === true
  const showComposerEnvironment = surface !== "btw" && (surface !== "bot" || showBotTaskComposerControls)
  const managedTurnRef = useRef(managedTurn)
  managedTurnRef.current = managedTurn
  const historyOnlyRef = useRef(historyOnly)
  historyOnlyRef.current = historyOnly
  const readOnlyRef = useRef(readOnly)
  readOnlyRef.current = readOnly
  const canAnswerUserInput = !readOnly || (surface === "bot" && allowUserInputInReadOnly)
  const shouldShowWelcomeHeadline = surfaceConfig.showWelcomeHeadline && !isDraftRequirement
  const shouldShowWelcomeSkillTabs = surfaceConfig.showWelcomeSkillTabs && !hideWelcomeSkillTabs && !isDraftRequirement
  const shouldShowHarnessDialogTips = surfaceConfig.showHarnessDialogTips && !readOnly
  const modelTrigger = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const botInputRef = useRef<BotGroupInputControl | null>(null)
  const [botSelectionRevision, setBotSelectionRevision] = useState(0)
  const textareaResizeFrameRef = useRef<number | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const chatRootRef = useRef<HTMLDivElement>(null)
  const mainComposerActionsRef = useMainComposerActionsRef(threadId, surface === "default")
  const adjustTextareaHeight = useCallback((): void => {
    const textarea = inputRef.current
    if (textarea) {
      textarea.style.height = "auto"
      const height = textarea.scrollHeight
      if (height > 0) textarea.style.height = `${Math.min(height, 200)}px`
    }
  }, [])
  const [dismissedRemoteTipThreadIds, setDismissedRemoteTipThreadIds] = useState(
    loadRemoteThreadTipDismissals
  )
  const virtuosoRef = useRef<VirtuosoHandle | null>(null)
  const chatScrollStateRef = useRef<ChatScrollState | null>(initialChatScrollSession?.state ?? null)
  if (chatScrollStateRef.current === null) {
    chatScrollStateRef.current = createChatScrollState(threadId)
  }
  const compactDisclosureRef = useRef<{
    opening: boolean
    row: HTMLElement
    rowHeight: number
    group: HTMLElement | null
    groupHeight: number
    lastRowIndex?: number
    settlingLayout?: boolean
    viewport: HTMLElement
    viewportHeight: number
    viewportWidth: number
  } | null>(null)
  const detachedByCompactDisclosureRef = useRef(false)
  const pendingChatSessionAnchorRef = useRef<PendingChatSessionAnchor | null>(
    initialChatScrollSession?.anchor
      ? {
          ...initialChatScrollSession.anchor,
          threadId,
          attempt: 0,
          stableFrames: 0
        }
      : null
  )
  const [chatSessionAnchorPhase, setChatSessionAnchorPhase] = useState<"restoring" | "window-loaded" | "layout" | null>(
    initialChatScrollSession?.anchor ? "restoring" : null
  )
  const clearPendingChatSessionAnchor = useCallback(() => {
    if (!pendingChatSessionAnchorRef.current) return
    pendingChatSessionAnchorRef.current = null
    setChatSessionAnchorPhase(null)
  }, [])
  const [chatScrollUiState, setChatScrollUiState] = useState(() => ({
    generation: chatScrollStateRef.current?.generation ?? 0,
    mode: chatScrollStateRef.current?.mode ?? "initializing",
    hasUnread: chatScrollStateRef.current?.hasUnread ?? false,
    unreadCount: chatScrollStateRef.current?.unreadCount ?? 0
  }))
  const cancelWidthAnchorRef = useRef<((forgetAnchor?: boolean) => void) | undefined>(undefined)
  const pendingBottomScrollEffectRef = useRef<ChatScrollEffect | null>(null)
  const bottomScrollFrameRef = useRef<number | null>(null)
  const bottomSettleAttemptRef = useRef(0)
  const bottomSettleEffectKeyRef = useRef("")
  const lastVisibleMessageIndexRef = useRef(-1)
  const messageVirtualizationEnabledRef = useRef(false)
  const lastObservedScrollTopRef = useRef(0)
  const upwardUserScrollIntentUntilRef = useRef(0)
  const downwardUserScrollIntentUntilRef = useRef(0)
  const scrollbarUserIntentActiveRef = useRef(false)
  const chatContentSnapshotRef = useRef<{
    threadId: string
    visibleCount: number
    lastMessageId: string | null
    lastMessageIdentity: string | null
    loadedMessageCount: number
    contentVersion: number
    structureVersion: number
  } | null>(initialChatScrollSession?.contentSnapshot ?? null)
  const pendingDurableHistoryAnchorRef = useRef<PendingDurableHistoryAnchor | null>(null)
  const pendingDurableSearchRevealIdRef = useRef<string | null>(
    initialPendingDurableRevealMessageId
  )
  const durableMessageWindowGenerationRef = useRef(0)
  const chatViewMountedRef = useRef(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const navigation = useThreadSearch((state) => state.navigation &&
    isThreadSearchSurface(state.navigation, threadId, surface, state.projectRoute) ? state.navigation : null)
  const [searchReveal, setSearchReveal] = useState<ChatSearchReveal | null>(null)
  const readingSearchHitRef = useRef<ChatSearchReadingHit | null>(null)
  const searchIndexerRef = useRef<ReturnType<typeof createChatSearchIndexer> | null>(null)
  const searchLocalCorpus = useCallback((corpus: ChatSearchCorpus, query: string) => {
    searchIndexerRef.current ??= createChatSearchIndexer()
    return searchIndexerRef.current.search(corpus, query)
  }, [])
  const cancelLocalSearch = useCallback(() => searchIndexerRef.current?.cancel(), [])
  useEffect(() => {
    if (searchOpen) return
    searchIndexerRef.current?.dispose()
    searchIndexerRef.current = null
  }, [searchOpen])
  useEffect(() => () => searchIndexerRef.current?.dispose(), [threadId])
  const [scrollParent, setScrollParent] = useState<HTMLDivElement | null>(null)
  const contentMessageRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const isComposingRef = useRef(false)
  // Alias, not a fresh useRef — see submitInFlightLockStore's module-level
  // declaration above for why this must survive ChatContainer remounts.
  const submitInFlightRef = submitInFlightLockStore
  const [initialSkillCatalogState] = useState(() =>
    createInitialChatSkillCatalogState(threadId, surface)
  )
  const [catalogSkills, setSkills] = useState<SkillMetadata[]>(
    () => initialSkillCatalogState.projection?.skills ?? []
  )
  const [disabledSkillIds, setDisabledSkillIds] = useState<Set<string>>(
    () => initialSkillCatalogState.projection?.disabledSkillIds ?? new Set()
  )
  const skills = useMemo(() => {
    const allowed = managedTurn?.allowedSkillNames
    const scoped = managedTurn?.templateSkills?.length
      ? [...catalogSkills.filter(s=>!managedTurn.templateSkills!.some(t=>t.name===s.name)),...managedTurn.templateSkills.map(s=>({...s,description:"Bot 模板技能",version:"",source:"user" as const}))]
      : catalogSkills
    const available = surface === "bot" ? scoped.filter(isBotSkill) : scoped
    if (allowed == null) return available
    const names = new Set(allowed)
    return available.filter((skill) => names.has(skill.name))
  }, [catalogSkills, managedTurn?.allowedSkillNames, managedTurn?.templateSkills, surface])
  const [skillsLoading, setSkillsLoading] = useState(initialSkillCatalogState.loading)
  const [skillsHarnessProjectId, setSkillsHarnessProjectId] = useState<string | null>(
    initialSkillCatalogState.resolvedProjectId
  )
  const [skillsLoadTargetProjectId, setSkillsLoadTargetProjectId] = useState<string | null>(
    initialSkillCatalogState.targetProjectId
  )
  const [skillsHarnessPreferredPlugin, setSkillsHarnessPreferredPlugin] = useState<{
    id?: string
    name?: string
  } | null>(initialSkillCatalogState.preferredPlugin)
  const skillsLoadRequestIdRef = useRef(0)
  const [thinkingMessageIndex, setThinkingMessageIndex] = useState(0)
  const [userInputDialogLayout, setUserInputDialogLayout] =
    useState<UserInputRequestDialogLayout | null>(null)
  const [goalDetailsOpen, setGoalDetailsOpen] = useState(false)
  // Skill creation human-confirmation state
  const [localSkillConfirmRequest, setSkillConfirmRequest] = useState<SkillConfirmRequest | null>(null)
  // Skill intent banner state ("Want to save as a skill?")
  const [localSkillIntentRequest, setSkillIntentRequest] = useState<SkillIntentBannerRequest | null>(
    null
  )
  const sideSkillRequests = useBtwChat(state => surface === "btw"
    ? state.tabs.find(tab => tab.id === threadId)?.skillRequests
    : undefined
  )
  const skillConfirmRequest = surface === "btw"
    ? sideSkillRequests?.find(entry => entry.kind === "confirm")?.request ?? null
    : localSkillConfirmRequest
  const skillIntentRequest = surface === "btw"
    ? sideSkillRequests?.find(entry => entry.kind === "intent")?.request ?? null
    : localSkillIntentRequest

  // Skill generation state stored globally so RightPanel can render the virtual subagent card
  const { setSkillGenerationPhase, appendSkillGenerationToken, setSkillRetryContext } = useAppStore(
    useShallow((s) => ({
      setSkillGenerationPhase: s.setSkillGenerationPhase,
      appendSkillGenerationToken: s.appendSkillGenerationToken,
      setSkillRetryContext: s.setSkillRetryContext
    }))
  )
  const yolo = useYoloMode(!historyOnly)
  const { yoloMode, yoloModeLoadFailed, yoloModeLoaded, yoloModePending,
    yoloEnableConfirmOpen, setYoloEnableConfirmOpen, handleConfirmEnableYoloMode } = yolo
  const [composerSettingsOpen, setComposerSettingsOpen] = useState(false)
  const [commitSettingsContainer, setCommitSettingsContainer] = useState<HTMLDivElement | null>(null)
  const composerSettingsTriggerRef = useRef<HTMLButtonElement>(null)
  const openingCommitSettingsRef = useRef(false)
  const [composerEnvironmentRailCollapsed, setComposerEnvironmentRailCollapsed] = useState(false)
  const remoteAccess = useThreadRemoteAccess(
    visible && !composerReadOnly && showComposerEnvironment ? currentThread : null
  )
  const showYoloBadge = yoloMode || yoloModeLoadFailed
  const composerRightClearanceClass = showComposerEnvironment && composerEnvironmentRailCollapsed
    ? showYoloBadge && remoteAccess?.enabled
      ? "pr-32"
      : showYoloBadge || remoteAccess?.enabled
        ? "pr-20"
        : "pr-12"
    : null
  const [systemPromptPreviewAllowed, setSystemPromptPreviewAllowed] = useState(false)
  const [glowVisible, setGlowVisible] = useState(false)
  const appleIntelligenceGlowEnabled = useSyncExternalStore(
    subscribeAppleIntelligenceGlow,
    getAppleIntelligenceGlowEnabled,
    () => false
  )
  // NUX (first-run sandbox setup)
  const [showNux, setShowNux] = useState<boolean>(false)
  const [nuxLoading, setNuxLoading] = useState(false)
  const [nuxError, setNuxError] = useState<string | null>(null)
  const [nuxLoadingStep, setNuxLoadingStep] = useState(0)

  const NUX_LOADING_STEPS: string[] = [
    "正在准备沙箱环境...",
    "等待管理员授权，请在弹出的窗口中点击「是」...",
    "正在创建沙箱隔离用户...",
    "正在配置目录访问权限...",
    "即将完成，请稍候..."
  ]
  const nuxLoadingMessage = NUX_LOADING_STEPS[nuxLoadingStep] ?? NUX_LOADING_STEPS[0]
  const thinkingCycleRef = useRef(-1)
  const wasLoadingRef = useRef(false)
  const loadingMessageCountRef = useRef(0)
  const [modelContextLimit, setModelContextLimit] = useState<number | undefined>(undefined)
  const initialThreadMetadata = currentThread?.metadata
  const initialAgentMode: ChatAgentMode = isWorkflowModeMetadata(initialThreadMetadata)
    ? "workflow"
    : isCoordinatorModeMetadata(initialThreadMetadata)
      ? "coordinator"
      : isMultiModeMetadata(initialThreadMetadata)
        ? "multi"
        : "normal"
  const [agentMode, setAgentMode] = useState<ChatAgentMode>(initialAgentMode)
  const agentModeHydratedRef = useRef(
    initialAgentMode === "coordinator" || initialAgentMode === "workflow"
  )
  const persistedAgentModeRef = useRef<ChatAgentMode>(initialAgentMode)
  const agentModeChangeRequestRef = useRef(0)
  const agentModeChangeChainRef = useRef<Promise<void>>(Promise.resolve())
  const agentModeSaveRef = useRef<Promise<void>>(Promise.resolve())
  // Draft-queue UI state: inline edit, drag-reorder, and a retry tick for
  // authoritative handoff reconciliation.
  const queueSelection = useRef<{ start: number; end: number } | undefined>(undefined)
  const [draggingQueueId, setDraggingQueueId] = useState<string | null>(null)
  const queuedEditRequestRef = useRef(0)
  const guidingQueuedMessageIdsRef = useRef(new Set<string>())
  const [queuePumpTick, setQueuePumpTick] = useState(0)
  const [checkedImageReceiptKey, setCheckedImageReceiptKey] = useState("")
  const [unconfirmedImageIds, setUnconfirmedImageIds] = useState<ReadonlySet<string>>(() => new Set())
  const [observedImageReceipt, setObservedImageReceipt] = useState<{
    threadId: string
    id: string
    status: "pending" | "running" | "awaiting"
  } | null>(null)
  const subscribeToSubmitRelease = useCallback(
    (listener: () => void) => subscribeSubmitInFlightRelease(submitInFlightRef, threadId, listener),
    [submitInFlightRef, threadId]
  )
  const getSubmitReleaseVersion = useCallback(
    () => getSubmitInFlightReleaseVersion(submitInFlightRef, threadId),
    [submitInFlightRef, threadId]
  )
  const submitReleaseVersion = useSyncExternalStore(
    subscribeToSubmitRelease,
    getSubmitReleaseVersion,
    getSubmitReleaseVersion
  )
  const chatReportUploadTimersRef = useRef<Record<string, number>>({})
  const chatReportRetryTimersRef = useRef<Record<string, number>>({})
  const chatReportRetryBatchesRef = useRef<
    Record<string, { batch: ChatReportBatch; attempt: number } | undefined>
  >({})
  const chatReportPendingBatchesRef = useRef<
    Record<string, { batch: ChatReportBatch; attempt: number } | undefined>
  >({})
  const chatReportAbortControllersRef = useRef<Record<string, AbortController | undefined>>({})
  const chatReportDisposedRef = useRef(false)
  // Get the stream data via subscription - reactive updates without re-rendering provider
  const streamData = useThreadStream(threadId)
  const stream = useMemo(() => {
    if (!streamData.stream || !managedTurn) return streamData.stream
    return { ...streamData.stream, submit: managedTurn.submit }
  }, [streamData.stream, managedTurn])

  const {
    models,
    createThread,
    forkThread,
    patchThreadMetadata,
    generateTitleForFirstMessage,
    setShowCustomizeView,
    showCustomizeView,
    rightPanelCollapsed,
    pluginVersion,
    requestOpenRightPanelSystemConstraints
  } = useAppStore(
    useShallow((state) => ({
      models: state.models,
      createThread: state.createThread,
      forkThread: state.forkThread,
      patchThreadMetadata: state.patchThreadMetadata,
      generateTitleForFirstMessage: state.generateTitleForFirstMessage,
      setShowCustomizeView: state.setShowCustomizeView,
      showCustomizeView: state.showCustomizeView,
      rightPanelCollapsed: state.rightPanelCollapsed,
      pluginVersion: state.pluginVersion,
      requestOpenRightPanelSystemConstraints: state.requestOpenRightPanelSystemConstraints
    }))
  )
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null)
  const currentForkWorkspacePath = useMemo(
    () => getForkWorkspacePath(currentThread),
    [currentThread]
  )
  const [messageForkTarget, setMessageForkTarget] = useState<MessageForkDialogTarget | null>(null)
  const currentThreadIdRef = useRef(threadId)
  const messageForkRequestIdRef = useRef(0)
  currentThreadIdRef.current = threadId
  const [forkDestinationMode, setForkDestinationMode] = useState<ForkDestinationMode>("local")
  const [forkWorkspacePath, setForkWorkspacePath] = useState<string | null>(null)
  const [selectingForkWorkspace, setSelectingForkWorkspace] = useState(false)
  const harnessFeatureBinding = useMemo(
    () => getHarnessFeatureBinding(currentThread),
    [currentThread]
  )
  const isProjectModeAgentContext =
    surface === "harness-project" ||
    surface === "harness-feature-session" ||
    Boolean(harnessFeatureBinding)
  const [managedSessionModel, setManagedSessionModel] = useState<string>()
  const isManagedRunSessionActive = managedSessionModel !== undefined
  const appNotifications = useHarnessNotifications()
  const bizRetry = appNotifications.find(
    (item) =>
      item.type === "biz_retry" && item.status === "pending" && item.sourceThreadId === threadId
  )
  const bizRetryPending = Boolean(bizRetry)
  const bizRetryHumanGatePending = Boolean(
    bizRetry &&
    appNotifications.some(
      (item) =>
        item.type === "human_gate" &&
        item.status === "pending" &&
        item.projectId === bizRetry.projectId &&
        item.featureId === bizRetry.featureId
    )
  )
  const humanGate = projectHumanGate(
    appNotifications.find(
      (item) =>
        item.type === "human_gate" && item.status === "pending" && item.sourceThreadId === threadId
    )
  )
  const [humanGateDecisionBusy, setHumanGateDecisionBusy] = useState<"approve" | "reject" | null>(
    null
  )

  useEffect(() => {
    const runId = harnessFeatureBinding?.runId
    if (!harnessFeatureBinding || !runId || historyOnly) {
      setManagedSessionModel(undefined)
      return
    }

    let cancelled = false
    const applyManagedRunStatus = (
      managedRun: HarnessRunDetailViewModel["run"]["managedRun"]
    ): void => {
      if (cancelled) return
      setManagedSessionModel(
        managedRun?.status === "running" &&
          managedRun.runId === runId &&
          managedRun.currentSession?.threadId === threadId ? managedRun.modelSelection ?? "default" : undefined
      )
    }

    const unsubscribe = window.api.harnessBoard.onManagedRunChanged((event) => {
      if (
        event.projectId !== harnessFeatureBinding.projectId ||
        event.featureId !== harnessFeatureBinding.slug ||
        event.run.runId !== runId
      ) {
        return
      }
      applyManagedRunStatus(event.run)
    })
    void window.api.harnessBoard
      .getLatestManagedRun(harnessFeatureBinding.projectId, harnessFeatureBinding.slug)
      .then((managedRun) => applyManagedRunStatus(managedRun ?? undefined))
      .catch((error) => {
        if (!cancelled) {
          console.warn("[ChatContainer] Failed to load managed run status:", error)
          setManagedSessionModel(undefined)
        }
      })

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [harnessFeatureBinding, historyOnly, threadId])

  const decideHumanGate = useCallback(
    async (decision: "approve" | "reject"): Promise<void> => {
      if (!humanGate || humanGateDecisionBusy) return
      setHumanGateDecisionBusy(decision)
      try {
        const { applied: changed } = await window.api.appNotifications.decide({
          notificationId: humanGate.gateId,
          action: decision
        })
        if (!changed) toast.error("Human Gate 已发生变化，请刷新后重试")
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error))
      } finally {
        setHumanGateDecisionBusy(null)
      }
    },
    [humanGate, humanGateDecisionBusy]
  )
  const disableCoordinatorModeOption = isProjectModeAgentTeamSelectionDisabled(
    currentThread?.metadata,
    isProjectModeAgentContext,
    PROJECT_MODE_AGENT_TEAM_ENABLED
  )
  const disableWorkflowModeOption = false
  const coordinatorModeDisabledReason = managedTurn?.ownerConversation
    ? "Bot 任务暂不支持 Agent Team。"
    : disableCoordinatorModeOption ? "项目模式暂不支持 Agent Team。" : undefined
  const workflowModeDisabledReason = managedTurn?.ownerConversation
    ? "Bot 任务暂不支持启动 Workflow。"
    : disableWorkflowModeOption ? "项目模式暂不支持 Workflow。" : undefined
  const pendingHarnessNextActionVersion = useSyncExternalStore(
    subscribePendingHarnessNextActions,
    getPendingHarnessNextActionVersion,
    getPendingHarnessNextActionVersion
  )
  const pendingHarnessNextAction = useMemo(
    () => getPendingHarnessNextAction(threadId),
    [pendingHarnessNextActionVersion, threadId]
  )
  const pendingHarnessDialogTips = pendingHarnessNextAction?.dialogTips?.trim() || null

  const resolveAgentMode = useCallback(
    async (metadata: Record<string, unknown>): Promise<ChatAgentMode> => {
      if (
        (disableCoordinatorModeOption && isCoordinatorModeMetadata(metadata)) ||
        (disableWorkflowModeOption && isWorkflowModeMetadata(metadata))
      ) {
        return "normal"
      }
      if (isWorkflowModeMetadata(metadata)) {
        return "workflow"
      }
      if (isCoordinatorModeMetadata(metadata)) {
        return "coordinator"
      }
      const environmentForcedCoordinator = await window.api.agent
        .isCoordinatorModeForced(threadId)
        .catch((error) => {
          console.warn("[ChatContainer] Failed to load environment coordinator mode:", error)
          return false
        })
      if (environmentForcedCoordinator && !disableCoordinatorModeOption) {
        return "coordinator"
      }
      return isMultiModeMetadata(metadata) ? "multi" : "normal"
    },
    [disableCoordinatorModeOption, disableWorkflowModeOption, threadId]
  )

  const loadResolvedAgentMode = useCallback(async (): Promise<ChatAgentMode> => {
    const currentThread = selectThreadSummary(useAppStore.getState(), threadId)
    if (currentThread) {
      return resolveAgentMode(currentThread.metadata ?? {})
    }
    const thread = await window.api.threads.get(threadId)
    return resolveAgentMode(thread?.metadata ?? {})
  }, [resolveAgentMode, threadId])

  // Resolve from the author's text, since the compiled prompt may start with a
  // file or a skill block. A queued selection can outlive a change of mode.
  const coordinatorBlocksSelection = useCallback(async (userText: string) => {
    if (disableCoordinatorModeOption) return false
    if (/^\s*(?:\[coordinator\]|#coordinator)/i.test(userText)) return true
    const mode = agentModeHydratedRef.current ? persistedAgentModeRef.current : await loadResolvedAgentMode()
    return mode === "coordinator"
  }, [disableCoordinatorModeOption, loadResolvedAgentMode])

  const hasThreadSummary = currentThread !== null
  useEffect(() => {
    let cancelled = false
    const metadataDerivedMode: ChatAgentMode =
      disableCoordinatorModeOption && isCoordinatorModeMetadata(initialThreadMetadata)
        ? "normal"
        : disableWorkflowModeOption && isWorkflowModeMetadata(initialThreadMetadata)
          ? "normal"
          : isWorkflowModeMetadata(initialThreadMetadata)
            ? "workflow"
            : isCoordinatorModeMetadata(initialThreadMetadata)
              ? "coordinator"
              : isMultiModeMetadata(initialThreadMetadata)
                ? "multi"
                : "normal"
    setAgentMode(metadataDerivedMode)
    persistedAgentModeRef.current = metadataDerivedMode
    agentModeHydratedRef.current =
      metadataDerivedMode === "coordinator" || metadataDerivedMode === "workflow"

    void loadResolvedAgentMode()
      .then((nextMode) => {
        if (cancelled) return
        agentModeHydratedRef.current = true
        persistedAgentModeRef.current = nextMode
        setAgentMode(nextMode)
      })
      .catch((error) => {
        console.warn("[ChatContainer] Failed to load agent mode:", error)
      })
    return () => {
      cancelled = true
    }
  }, [
    threadId,
    initialThreadMetadata,
    hasThreadSummary,
    loadResolvedAgentMode,
    disableCoordinatorModeOption,
    disableWorkflowModeOption
  ])

  // Stable ref so loadSkills can read the latest harness binding without
  // invalidating its own identity (useCallback with empty deps).
  const harnessFeatureBindingRef = useRef(harnessFeatureBinding)
  harnessFeatureBindingRef.current = harnessFeatureBinding
  const chatSurfaceRef = useRef(surface)
  chatSurfaceRef.current = surface

  // Keep a stable callback for both plugin-version effects and the application-level
  // skills:changed bridge. The shared cache makes concurrent Chat/RightPanel reads one request.
  const loadSkills = useCallback(async (): Promise<void> => {
    if (historyOnly) return
    const requestId = ++skillsLoadRequestIdRef.current
    const binding = harnessFeatureBindingRef.current
    const harnessScoped =
      chatSurfaceRef.current === "harness-project" ||
      chatSurfaceRef.current === "harness-feature-session" ||
      Boolean(binding)
    const targetProjectId = binding?.projectId ?? null
    setSkillsLoadTargetProjectId(targetProjectId)
    const pluginVersion = useAppStore.getState().pluginVersion

    const applySnapshot = (
      snapshot: NonNullable<ReturnType<typeof readSkillCatalogCache>>,
      preferredPlugin: HarnessPreferredPlugin
    ): void => {
      if (requestId !== skillsLoadRequestIdRef.current) return
      const projection = projectChatSkillCatalog(snapshot, {
        harnessScoped,
        preferredPlugin
      })
      setSkills(projection.skills)
      setDisabledSkillIds(projection.disabledSkillIds)
      setSkillsHarnessProjectId(targetProjectId)
      setSkillsHarnessPreferredPlugin(preferredPlugin)
      setSkillsLoading(false)
    }

    const cachedSkills = readSkillCatalogCache()
    const cachedHarnessCatalog = readHarnessBoardCatalogCache()
    const cachedHarnessPreferredPlugin = binding
      ? getCachedHarnessPreferredPlugin(binding.projectId)
      : null
    if (cachedSkills) {
      const preferredPlugin = binding ? getCachedHarnessPreferredPlugin(binding.projectId) : null
      const cachedProjection = projectChatSkillCatalog(cachedSkills, {
        harnessScoped,
        preferredPlugin
      })
      setSkills(cachedProjection.skills)
      setDisabledSkillIds(cachedProjection.disabledSkillIds)
      setSkillsHarnessPreferredPlugin(preferredPlugin)
      setSkillsHarnessProjectId(!binding || cachedHarnessPreferredPlugin ? targetProjectId : null)
    }
    if (
      isSkillCatalogFresh(cachedSkills, pluginVersion) &&
      (!binding || cachedHarnessPreferredPlugin)
    ) {
      applySnapshot(cachedSkills, cachedHarnessPreferredPlugin)
      return
    }

    setSkillsLoading(true)
    try {
      const skillCatalogPromise = revalidateSkillCatalog(pluginVersion)
      const harnessCatalogPromise = !binding
        ? Promise.resolve(null)
        : cachedHarnessPreferredPlugin && cachedHarnessCatalog
          ? Promise.resolve(cachedHarnessCatalog)
          : window.api.harnessBoard
              .catalogPage({
                requestScope: "chat-binding",
                projectId: binding.projectId,
                projectLimit: 1,
                includeRegistry: false
              })
              .catch((error) => {
                console.warn("[ChatContainer] Failed to resolve harness skill binding:", error)
                return null
              })
      const [snapshot, harnessCatalog] = await Promise.all([
        skillCatalogPromise,
        harnessCatalogPromise
      ])
      const project = binding
        ? harnessCatalog?.projects.find((candidate) => candidate.projectId === binding.projectId)
        : null
      const preferredPlugin = project
        ? { id: project.harnessAdapter.id, name: project.harnessAdapter.name }
        : null
      applySnapshot(snapshot, preferredPlugin)
    } catch (error) {
      console.error("[ChatContainer] Failed to load skills:", error)
      if (requestId === skillsLoadRequestIdRef.current) setSkillsLoading(false)
    }
  }, [historyOnly])

  // Get persisted thread state and actions from context
  const {
    messages: threadMessages,
    messagesContentVersion,
    queuedMessages,
    queueEdit,
    queueAutoDrainSuppressed,
    stoppingImage,
    repetitionPause,
    compactTurnOutcomes,
    toolCallStates,
    liveToolPhases,
    pendingApprovals,
    goalUi,
    pendingApproval,
    approvalQueue,
    pendingUserInput,
    userInputDraft,
    todos,
    error: threadError,
    errorDetail,
    hookInterruption,
    workspacePath,
    tokenUsage,
    contextReminder,
    harnessAgentmdLoadStatus,
    currentModel,
    draftInput: input,
    draftInline,
    pendingDesignHandoffs,
    setDesignHandoff,
    draftPromptHistoryCursor,
    draftBotReplyTo,
    draftBotMentions,
    draftAttachments: attachments,
    draftMentionedWorkspaceFiles: mentionedFiles,
    harnessNextActionDialogTips,
    draftSkill: selectedSkill,
    workspaceFiles,
    coordinatorWorkers,
    workflowRun,
    scheduledTaskLoading,
    historyLoading,
    historyPageLoading,
    historyHasMore,
    historyPageWindows,
    historyWindowRevision,
    historyWindowGap,
    historyMessageTotal,
    historyConversationPresence,
    historyRestorationPending,
    historyRestorationFailed,
    historyLoadedMessageCount,
    scheduledTaskId,
    modelRetry,
    contextCompaction,
    compactionAnchors,
    compactContext,
    activeTurnStartTime,
    setToolCallState,
    setTodos,
    clearPendingApprovals,
    removePendingApproval,
    setPendingApproval,
    setUserInputDraft,
    setActiveTurnStartTime,
    clearFinishedWorkflowRun,
    appendMessage,
    syncDurableTranscript,
    loadEarlierMessages,
    loadMessageWindowAround,
    loadReleasedMessageWindow,
    restoreLatestMessageWindow,
    cancelMessageWindowLoad,
    retryHistoryRestoration,
    removeLocalMessage,
    addQueuedMessage,
    prependQueuedMessage,
    getQueuedMessage,
    updateQueuedMessage,
    setQueueEdit,
    replaceQueuedDraft,
    deleteQueuedMessage,
    reorderQueuedMessages,
    promoteQueuedMessage,
    setQueueAutoDrainSuppressed,
    markImageStopping,
    resumeRepetitionQueue,
    recordCompactTurnOutcome,
    refreshGoalUi,
    setError,
    clearError,
    clearHookInterruption,
    setContextReminder,
    setDraftInput: writeInput,
    setDraftBotInput,
    setDraftBotReplyTo,
    setDraftAttachments: setAttachments,
    setDraftMentionedWorkspaceFiles: setMentionedFiles,
    setWorkspaceFiles,
    setHarnessNextActionDialogTips,
    setDraftSkill: setSelectedSkill,
    draftBuiltinBrowser: selectedBuiltinBrowser,
    setDraftBuiltinBrowser: setSelectedBuiltinBrowser
  } = useCurrentThread(threadId)
  const editingQueueId = queueEdit?.id
  const editingQueueText = queueEdit?.text ?? ""
  const autoApproveGitPush = pendingApproval?.operation === "git_push" && yoloModeLoaded && yoloMode
  const workspacePathRef = useRef(workspacePath)
  workspacePathRef.current = workspacePath

  const storedHarnessNextActionDialogTips = harnessNextActionDialogTips?.trim() || null
  const nextActionDialogTips = pendingHarnessDialogTips ?? storedHarnessNextActionDialogTips
  const shouldShowNextActionDialogTips = Boolean(nextActionDialogTips) && !readOnly
  const systemConstraintCounts = getSystemConstraintsLoadCounts(harnessAgentmdLoadStatus)
  const systemConstraintsLoadFailed = hasNoLoadedSystemConstraints(harnessAgentmdLoadStatus)
  const systemConstraintsPromptPreview = harnessAgentmdLoadStatus?.promptPreview?.trim()
  const showSystemConstraintsButton = surface === "harness-project"
  const showSystemPromptPreviewButton = Boolean(threadId) && systemPromptPreviewAllowed
  const showComposerPromptSection = showSystemPromptPreviewButton || showSystemConstraintsButton
  const systemConstraintsTitle = systemConstraintsLoadFailed
    ? `系统约束未加载 ${systemConstraintCounts.loaded}/${systemConstraintCounts.total}，点击查看详情`
    : systemConstraintCounts.total > 0
      ? `系统约束已加载 ${systemConstraintCounts.loaded}/${systemConstraintCounts.total}，点击查看详情`
      : "系统约束，点击查看详情"
  const systemConstraintsLabel = systemConstraintsLoadFailed
    ? "系统约束未全部加载"
    : systemConstraintCounts.loaded > 0
      ? "系统约束已加载"
      : "系统约束"
  const handleOpenSystemConstraints = useCallback((): void => {
    setComposerSettingsOpen(false)
    requestOpenRightPanelSystemConstraints(threadId)
  }, [requestOpenRightPanelSystemConstraints, threadId])
  const harnessDialogTipsProjectId = harnessFeatureBinding?.projectId ?? null
  const harnessDialogTipsSlug = harnessFeatureBinding?.slug ?? null
  const [harnessDialogTips, setHarnessDialogTips] = useState<string | null>(null)

  useEffect(() => {
    if (historyOnly) return
    let cancelled = false
    window.api.agent
      .canPreviewSystemPrompt()
      .then((allowed) => {
        if (!cancelled) setSystemPromptPreviewAllowed(allowed)
      })
      .catch(() => {
        if (!cancelled) setSystemPromptPreviewAllowed(false)
      })
    return () => {
      cancelled = true
    }
  }, [historyOnly])

  useEffect(() => {
    if (historyOnly || !pendingHarnessDialogTips) return
    setHarnessNextActionDialogTips(pendingHarnessDialogTips)
  }, [historyOnly, pendingHarnessDialogTips, setHarnessNextActionDialogTips])

  useEffect(() => {
    if (shouldShowNextActionDialogTips && nextActionDialogTips) {
      setHarnessDialogTips(nextActionDialogTips)
      return
    }

    if (!shouldShowHarnessDialogTips || !harnessDialogTipsProjectId || !harnessDialogTipsSlug) {
      setHarnessDialogTips(null)
      return
    }

    let cancelled = false
    setHarnessDialogTips(null)
    window.api.harnessBoard
      .getDialogTips(harnessDialogTipsProjectId, harnessDialogTipsSlug)
      .then((tips) => {
        if (!cancelled) setHarnessDialogTips(tips?.trim() || null)
      })
      .catch((error) => {
        console.warn("[ChatContainer] Failed to load harness dialog tips:", error)
        if (!cancelled) setHarnessDialogTips(null)
      })

    return () => {
      cancelled = true
      void window.api.harnessBoard.cancelDialogTips().catch(() => undefined)
    }
  }, [
    harnessDialogTipsProjectId,
    harnessDialogTipsSlug,
    nextActionDialogTips,
    shouldShowHarnessDialogTips,
    shouldShowNextActionDialogTips
  ])

  // Hook logs live in an external store so updates don't re-render the full provider tree.
  // Per-turn buckets are keyed by the user message id that opened the turn,
  // so the chip rendered under each user message can pull its own bucket.
  const threadContext = useThreadContext()
  const hookLogBuckets = useSyncExternalStore(
    useCallback((cb) => threadContext.subscribeToHookLogs(threadId, cb), [threadContext, threadId]),
    useCallback(() => threadContext.getHookLogBuckets(threadId), [threadContext, threadId])
  )

  const hookLogBucketByTurnId = threadProjectionRuntime.projectHookLogBucketMap(hookLogBuckets)
  const [hookLogConfig, setHookLogConfig] = useState<{ enabled: boolean; diagnostic: boolean }>({
    enabled: false,
    diagnostic: false
  })
  useEffect(() => {
    let cancelled = false
    const unsubscribe = window.api.hooks.logging.onChanged((cfg) => {
      if (!cancelled) setHookLogConfig(cfg)
    })
    void window.api.hooks.logging
      .get()
      .then((cfg) => {
        if (!cancelled) setHookLogConfig(cfg)
      })
      .catch(() => {
        /* default already off */
      })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])
  const [openHookLogBucketId, setOpenHookLogBucketId] = useState<string | null>(null)
  const openHookLogBucket = openHookLogBucketId
    ? (hookLogBucketByTurnId.get(openHookLogBucketId) ?? null)
    : null
  const handleOpenHookLogBucket = useCallback((turnId: string): void => {
    setOpenHookLogBucketId(turnId)
  }, [])
  const handleOpenSandboxSettings = useCallback((): void => {
    setShowCustomizeView(true, "sandbox")
  }, [setShowCustomizeView])
  const handleOpenMemorySettings = useCallback((): void => {
    setShowCustomizeView(true, "memory")
  }, [setShowCustomizeView])
  const handleOpenRobotSettings = useCallback((): void => {
    setShowCustomizeView(true, "robot")
  }, [setShowCustomizeView])

  const canChangeAgentMode = canChangeThreadAgentMode({
    historyLoading,
    conversationPresence: historyConversationPresence,
    residentMessageCount: threadMessages.length
  })
  const queuedApprovalCount = Math.max(0, pendingApprovals.length - 1)

  useEffect(() => {
    if (!goalUi.goal) {
      setGoalDetailsOpen(false)
    }
  }, [goalUi.goal])

  const hasRunningCoordinatorWorker = coordinatorWorkers.some(
    (worker) => worker.status === "running"
  )
  const isLoading = streamData.isLoading || scheduledTaskLoading || Boolean(managedTurn?.busy)
  const isHarnessContextReminderEnabled =
    surface === "harness-project" && Boolean(harnessFeatureBinding) && !readOnly
  const agentModeSwitchDisabledReason = !canChangeAgentMode
    ? historyLoading
      ? "会话历史加载中，暂时不能切换执行模式。"
      : historyConversationPresence === "unknown"
        ? "会话消息状态尚未确认，请稍后重试。"
        : "当前线程已有消息，执行模式已锁定，请新开线程切换。"
    : isLoading
      ? "当前请求执行中，结束后才能切换执行模式。"
      : undefined

  const handleAgentModeChange = useCallback(
    (nextMode: ChatAgentMode): void => {
      if (submitInFlightRef.current.has(threadId)) {
        toast.message("消息正在提交，请稍后切换执行模式")
        return
      }
      const requestId = ++agentModeChangeRequestRef.current
      const operation = agentModeChangeChainRef.current.then(async () => {
        if (coordinatorModeDisabledReason && nextMode === "coordinator") {
          toast.error(coordinatorModeDisabledReason)
          return
        }
        if (workflowModeDisabledReason && nextMode === "workflow") {
          toast.error(workflowModeDisabledReason)
          return
        }
        if (historyLoading) {
          toast.error("会话历史加载中，暂时不能切换执行模式。")
          return
        }
        if (
          !canChangeThreadAgentMode({
            historyLoading,
            conversationPresence: historyConversationPresence,
            residentMessageCount: threadMessages.length
          })
        ) {
          if (historyConversationPresence === "unknown") {
            toast.error("会话消息状态尚未确认，请稍后重试。")
            return
          }
          toast.error("当前线程已有消息，不能再切换执行模式。请新开线程选择其他模式。")
          return
        }
        if (nextMode !== "coordinator" && !disableCoordinatorModeOption) {
          const isEnvironmentForcedCoordinator = await window.api.agent
            .isCoordinatorModeForced(threadId)
            .catch(() => false)
          if (requestId !== agentModeChangeRequestRef.current) return
          if (isEnvironmentForcedCoordinator) {
            toast.error("当前环境变量强制开启 Agent Team，不能切换到其他执行模式")
            return
          }
          const workers = await window.api.agent
            .getCoordinatorWorkers(threadId, { subscribeUpdates: false })
            .catch(() => [])
          if (requestId !== agentModeChangeRequestRef.current) return
          const hasPendingNotifications = await window.api.agent
            .hasCoordinatorWorkerNotifications(threadId)
            .catch(() => false)
          if (requestId !== agentModeChangeRequestRef.current) return
          const hasRemoteUnresolvedWorkers = workers.some(
            (worker) => worker.status === "running" || worker.notification_acknowledged === false
          )
          if (hasRemoteUnresolvedWorkers || hasPendingNotifications) {
            toast.error("仍有 Agent Team worker 在运行或结果待处理，请先处理完成后再切换执行模式")
            return
          }
        }

        if (requestId !== agentModeChangeRequestRef.current) return
        agentModeHydratedRef.current = true
        setAgentMode(nextMode)
        const set: Record<string, unknown> = {
          agentMode: nextMode === "multi" ? "normal" : nextMode
        }
        const remove: string[] = []
        if (nextMode === "normal" || nextMode === "multi") {
          set.subagentsEnabled = nextMode === "multi"
        } else {
          remove.push("subagentsEnabled")
        }
        if (nextMode !== "coordinator") {
          remove.push("coordinatorMode")
        }
        await patchThreadMetadata(threadId, { set, remove })
        persistedAgentModeRef.current = nextMode
      })
      // Serialize writes so an older request can never finish after a newer one
      // and overwrite thread metadata with the wrong execution mode.
      agentModeSaveRef.current = operation
      agentModeChangeChainRef.current = operation.catch(() => undefined)
      void operation
        .catch((error) => {
          if (requestId !== agentModeChangeRequestRef.current) return
          console.error("[ChatContainer] Failed to update agent mode:", error)
          agentModeHydratedRef.current = true
          setAgentMode(persistedAgentModeRef.current)
          toast.error("Agent 模式保存失败，请重试")
        })
        .finally(() => {
          if (agentModeSaveRef.current === operation) {
            agentModeSaveRef.current = Promise.resolve()
          }
        })
    },
    [
      coordinatorModeDisabledReason,
      disableCoordinatorModeOption,
      workflowModeDisabledReason,
      historyLoading,
      historyConversationPresence,
      threadId,
      threadMessages,
      patchThreadMetadata
    ]
  )
  const userInputScrollPadding = surface !== "bot" && pendingUserInput
    ? Math.ceil((userInputDialogLayout?.height ?? 320) + 24)
    : undefined

  const handleUserInputDialogLayoutChange = useCallback(
    (layout: UserInputRequestDialogLayout | null): void => {
      setUserInputDialogLayout((prev) => {
        if (!layout) return prev === null ? prev : null

        const next = {
          height: Math.ceil(layout.height),
          top: Math.round(layout.top),
          bottom: Math.round(layout.bottom)
        }
        if (
          prev &&
          prev.height === next.height &&
          prev.top === next.top &&
          prev.bottom === next.bottom
        ) {
          return prev
        }
        return next
      })
    },
    []
  )

  // ── File attachments state ──
  const [managedAttachmentLoading, setAttachmentLoading] = useState(false)
  const managedUpload = Boolean(managedTurn)
  const readBotAttachmentImages = managedTurn?.readAttachmentImages
  const readAttachmentImages = useCallback(async (file: FileAttachment, query: PreviewPixels) => {
    if (file.botInputId) return await readBotAttachmentImages?.(file.botInputId, query) ?? []
    if (managedUpload) return []
    return window.api.file.previewDraftFigures({ threadId, workspacePath: workspacePath ?? null }, query)
  }, [managedUpload, readBotAttachmentImages, threadId, workspacePath])
  const uploadDraft = useMemo(() => ({ threadId, workspacePath, managedUpload }),
    [threadId, workspacePath, managedUpload])
  const uploadDraftRef = useRef(uploadDraft)
  uploadDraftRef.current = uploadDraft
  const attachmentLoading = managedAttachmentLoading
  const [dragOver, setDragOver] = useState(false)
  const attachmentsRef = useRef(attachments)
  const managedAttachmentPendingRef = useRef(false)
  const mentionedFilesRef = useRef(mentionedFiles)
  const activeAtFilePreviewTokensRef = useRef(new Set<string>())

  // Keep ref in sync with state
  useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])
  useEffect(() => {
    mentionedFilesRef.current = mentionedFiles
  }, [mentionedFiles])
  useEffect(() => {
    // The draft and transcript can arrive before the workspace is hydrated.
    if (historyOnly || historyLoading || !workspacePath || !mentionedFilesRef.current.length) return
    setMentionedFiles((current) => {
      const retained = retainMentionedWorkspaceFilesForWorkspace(current, workspacePath)
      if (retained.length === current.length) return current
      mentionedFilesRef.current = retained
      return retained
    })
  }, [workspacePath, historyLoading, historyOnly, mentionedFiles, setMentionedFiles])
  useEffect(
    () => () => {
      // A submitted side question keeps reading its files when its tab is hidden.
      if (surface === "btw" && !isBtwSubmissionBlocked(threadId)) return
      for (const requestToken of activeAtFilePreviewTokensRef.current) {
        void window.api.workspace.cancelFilePreview({
          lanePrefix: AT_FILE_PREVIEW_LANE,
          requestToken
        })
      }
      activeAtFilePreviewTokensRef.current.clear()
    },
    [surface, threadId]
  )

  const totalAttachmentChars = useMemo(
    () => attachments.reduce((sum, a) => sum + a.content.length, 0),
    [attachments]
  )
  const totalMentionedFileChars = useMemo(
    () => mentionedFiles.reduce((sum, file) => sum + (file.contentChars ?? 0), 0),
    [mentionedFiles]
  )
  const totalPendingFileChars = totalAttachmentChars + totalMentionedFileChars
  const sideReferences = useBtwReferences(surface === "btw" ? threadId : undefined)

  const fileJobScope: FileJobScope | null = managedUpload ? managedTurn?.fileJobScope ?? null :
    { kind: "thread", threadId, workspacePath: workspacePath ?? null }
  const desktopImageSurface = THREAD_ATTACHMENT_SURFACES.includes(surface)
  const writeEntry = surface === "bot" ? "bot-private" :
    surface === "harness-project" ? "feature" : surface === "harness-feature-session" ? "project" : "ordinary"
  const v2WriteEnabled = attachmentV2WriteEnabled(writeEntry)
  const fairText = (desktopImageSurface || surface === "bot") && fairTextEnabled(writeEntry)
  const selectionEntry = fairText && surface !== "requirement-session" ? writeEntry : undefined
  const inlineKey = JSON.stringify([surface, threadId, workspacePath, currentThread && threadDraftIncarnation(currentThread)])
  const inline = useMemo(() => new InlineComposerSession(), [inlineKey])
  const manualCompactionRunning = !!contextCompaction?.manualThreadId && contextCompaction.phase === "started"
  const compactDraft = surface !== "btw" && (!(managedTurn || surface === "bot") || managedTurn?.manualCompactionWorkId) &&
    !selectedSkill && !selectedBuiltinBrowser && !draftBotReplyTo && !attachments.length && !mentionedFiles.length &&
    !draftInline?.parts.some(part => part.type !== "text") ? compactDraftText(input) : null
  const editorInput = manualCompactionRunning ? "" : compactDraft ?? input
  const compactTextOnly = compactDraft !== null || manualCompactionRunning
  const inlineEnabled = desktopImageSurface && !managedUpload
  // Keep draft persistence subscribed while editing the plain-text command argument.
  const editInlineParts = inlineEnabled && compactDraft === null
  const setInput = useCallback<typeof writeInput>((value, cursor, files, layout) => {
    const next = inlineEnabled && !layout && !files
      ? inline.replaceText(threadContext.getThreadState(threadId).draftInput, value)
      : layout
    writeInput(value, cursor, files, next)
  }, [inlineEnabled, inline, threadContext, threadId, writeInput])
  const compositionDraft = useRef<{ session: InlineComposerSession; value: string; draft: InlineDraft; start: number; end: number } | null>(null)
  const [compositionText, setCompositionText] = useState<string | null>(null)
  const retainedInlineFiles = useMemo(() => new Map<string, FileAttachment>(), [inline])
  const retainedInlineJobs = useMemo(() => new Map<string, { filename: string; attempt: number }>(), [inline])
  useDraftDocumentLifetime(threadId, attachments, retainedInlineFiles, managedUpload ? queuedMessages : undefined)
  const releaseInlineFiles = useCallback((expired: readonly FileAttachment[]) => {
    const draft = threadContext.getThreadState(threadId).draftAttachments
    releaseDraftDocuments(expired, draft)
    releaseDraftText(expired, draft)
    const visible = new Set(draft.flatMap(file => attachmentImages(file).map(image => image.id)))
    const ids = [...new Set(expired.flatMap(file => attachmentImages(file).map(image => image.id)))].filter(id => !visible.has(id))
    if (ids.length) void window.api.file.updateImageOwners({ action: "discard", threadId,
      workspacePath: workspacePath ?? null, ids }).catch(() => undefined)
  }, [threadContext, threadId, workspacePath])
  useEffect(() => () => {
    releaseInlineFiles([...retainedInlineFiles.values()])
    retainedInlineFiles.clear()
  }, [retainedInlineFiles, releaseInlineFiles])
  const applyInline = (next: InlineDraft, previous: InlineDraft) => {
    const ids = new Set(next.parts.flatMap(part => part.type === "attachment" ? [part.attachmentId] : []))
    const previousIds = new Set(previous.parts.flatMap(part => part.type === "attachment" ? [part.attachmentId] : []))
    const saving = fileJobs.controller.snapshot().some(job => job.state === "saving" && previousIds.has(job.id) && !ids.has(job.id))
    if (saving) {
      next = inline.save(previous)
      toast.info("附件正在保存到草稿，请稍后再移除。")
    }
    const value = inlineDisplay(next.parts)
    const textarea = inputRef.current
    if (textarea) {
      textarea.value = value
      textarea.setSelectionRange(next.start, next.end)
    }

    if (saving) return false
    const current = threadContext.getThreadState(threadId).draftAttachments
    const kept = current.filter(file => !file.attachmentId || !previousIds.has(file.attachmentId) || ids.has(file.attachmentId))
    for (const file of current) if (file.attachmentId && !kept.includes(file)) retainedInlineFiles.set(file.attachmentId, file)
    for (const id of previousIds) if (!ids.has(id)) {
      const pending = fileJobs.controller.snapshot().find(job => job.id === id && job.state !== "ready")
      if (pending) {
        retainedInlineJobs.set(id, pending)
        fileJobs.controller.remove(id)
      }
    }
    const historyIds = inline.historyIds()
    for (const id of retainedInlineJobs.keys()) if (!ids.has(id) && !historyIds.has(id)) retainedInlineJobs.delete(id)
    const expired: FileAttachment[] = []
    for (const [id, file] of retainedInlineFiles) if (!ids.has(id) && !historyIds.has(id)) {
      expired.push(file)
      retainedInlineFiles.delete(id)
    }
    releaseInlineFiles(expired)
    for (const id of ids) {
      const file = retainedInlineFiles.get(id)
      if (file && !kept.some(item => item.attachmentId === id)) kept.push(file)
      const job = retainedInlineJobs.get(id)
      if (job && !kept.some(item => item.attachmentId === id)) fileJobs.controller.restoreUnready(id, job.filename, job.attempt)
    }
    if (kept.length !== current.length || kept.some((file, i) => file !== current[i])) {
      attachmentsRef.current = kept
      setInput(value, undefined, kept, next)
    } else setInput(value, undefined, undefined, next)
    return true
  }
  useLayoutEffect(() => {
    if (!inlineEnabled || !inputRef.current) return
    const fromThread = threadContext.getThreadState(threadId).draftInline
    if (fromThread && inlineDisplay(fromThread.parts) === input && !inline.semanticParts(input)) inline.restore(fromThread)
    if (inline.restoredSelection && inlineDisplay(inline.restoredSelection.parts) === input) {
      const { start, end } = inline.restoredSelection
      inline.restoredSelection = undefined
      inputRef.current.setSelectionRange(start, end)
    }
  }, [inline, inlineEnabled, input, threadContext, threadId])
  const savedFileDraftError = useRef<string | null>(null)
  const importScope: FileJobScope | null = fairText && fileJobScope ? {
    ...fileJobScope, fairText: true, ...(selectionEntry ? { entry: selectionEntry } : {})
  } : fileJobScope
  const fileJobs = useComposerFileJobs({
    deferRecovery: !managedUpload && desktopImageSurface,
    holds: desktopImageSurface || managedUpload
      ? ticket => holdsFileJob(threadContext.getThreadState(threadId).draftAttachments, ticket) : undefined,
    scope: importScope,
    context: () => {
      const state = threadContext.getThreadState(threadId)
      const expanded = inlineEnabled && inline.semanticParts(state.draftInput, state.draftInline)
      const userTextChars = expanded
        ? expanded.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0)
        : state.draftInput.length
      return fileJobScope?.kind === "thread"
        ? { userTextChars, modelId: state.currentModel || undefined, usedInputTokens: state.tokenUsage?.inputTokens }
        : { userTextChars }
    },
    workspacePath,
    key: chatFileJobDraftKey(surface, threadId, workspacePath, fileJobScope, currentThread && threadDraftIncarnation(currentThread)),
    budget: () => ({
      ...draftFigureBudget(attachmentsRef.current, fileJobScope?.kind === "bot"),
      jobIds: attachmentsRef.current.flatMap(file => fileJobId(file) ?? []),
      count: attachmentsRef.current.length + mentionedFilesRef.current.length,
      bytes: attachmentsRef.current.reduce((n, file) => n + file.size, 0),
      chars: attachmentsRef.current.reduce((n, file) => n + file.content.length, 0) +
        mentionedFilesRef.current.reduce((n, file) => n + (file.contentChars ?? 0), 0),
      images: attachmentsRef.current.reduce((n, file) => n + attachmentVisualCount(file), 0),
      imageBytes: attachmentsRef.current.reduce((total, file) => total + (file.previewImageBytes ?? []).reduce<number>((n, x) => n + (x ?? 0), 0), 0)
    }),
    validate: file => {
      if (managedTurnRef.current?.composerReadOnlyReason || !chatViewMountedRef.current ||
          uploadDraftRef.current !== uploadDraft) throw new Error("草稿已更改，请重新选择文件。")
      const imageCount = attachmentVisualCount(file)
      if (surface === "btw" && imageCount) throw new Error("请在主对话发送图片或含图片的文档。")
      if (!managedUpload && !imageCount && !file.fileInfoOnly && !file.deferredDocument && !file.content.trim() &&
        !(file.fairText && file.truncated)) {
        throw new Error(file.filename.toLowerCase().endsWith(".docx") ?
          `文件“${file.filename}”内容为空；若原文件为 .doc，请用 Word 或 WPS 另存为 .docx，直接修改后缀无效。` : `文件“${file.filename}”内容为空`)
      }
      if (!managedUpload && file.image) file.image = { ...file.image, draftWorkspace: normalizeGitWorkspacePathKey(workspacePath ?? "") }
    },
    retract: (id, attempt) => {
      const actions = threadContext.getThreadActions(threadId)
      const files = threadContext.getThreadState(threadId).draftAttachments
      const next = files.filter(file => !matchesDraftJob(file, id, attempt))
      if (next.length !== files.length) {
        if (uploadDraftRef.current === uploadDraft) attachmentsRef.current = next
        actions.setDraftAttachments(next)
      }
    },
    publish: (_file, insert) => {
      if (restoredBotDraftError) throw new Error(restoredBotDraftError)
      const next = insert(threadContext.getThreadState(threadId).draftAttachments)
      attachmentsRef.current = next
      setAttachments(next)
      const error = managedUpload ? managedTurnRef.current?.fileDraftSaveError?.()
        : restoredBotDraft ? restoredBotDraftSaveError?.current : savedFileDraftError.current
      if (error) throw new Error(error)
    }
  })
  const totalPendingFileCount = attachments.length + mentionedFiles.length + fileJobs.rows.filter(row => row.state !== "ready").length
  const hasPendingFilePayload = totalPendingFileCount > 0
  // The editor shows only the command argument. File insertion must never replace
  // the full draft with that visible text, even on the rich Bot editor.
  const guardCompactTransfer = (event: React.ClipboardEvent | React.DragEvent) => {
    const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer
    if (!data.files.length && !Array.from(data.items).some(item => item.kind === "file") &&
        !data.types.some(type => type.startsWith("image/") || type.startsWith("application/x-cmb-")) &&
        data.types.includes("text/plain")) return
    event.preventDefault()
    event.stopPropagation()
    setDragOver(false)
    toast.info("压缩要求只支持文字。")
  }
  const handleAttachmentInputs = async (inputs: ComposerFileInput[], range?: { start: number; end: number }) => {
    if (compactTextOnly) return
    try {
      clearError()
      await fileJobs.add(inputs, undefined, inlineEnabled ? ids => {
        const editor = inputRef.current
        if (!editor || !ids.length) return false
        const old = inline.current(editor.value)
        return applyInline(inline.edit(editor.value, range?.start ?? editor.selectionStart, range?.end ?? editor.selectionEnd,
          ids.map(attachmentId => ({ type: "attachment", attachmentId }))), old)
      } : ids => botInputRef.current?.insertAttachments?.(ids, range))
    } catch (error) { setError(error instanceof Error ? error.message : "文件处理异常") }
  }
  const addManagedAttachments = useCallback(
    async (
      collect: (maxFiles: number, maxChars: number) => Promise<FileAttachment[]>,
      replacement?: FileAttachment
    ) => {
      if (managedAttachmentPendingRef.current || attachmentLoading) return
      const originalDraft = replacement ? threadContext.getThreadState(threadId) : undefined
      const originalTopic = managedTurnRef.current?.workReference
      const originalAttachments = originalDraft?.draftAttachments ?? attachmentsRef.current
      if (replacement && !originalAttachments.includes(replacement)) return
      const existingAttachments = replacement
        ? originalAttachments.filter(file => file !== replacement)
        : originalAttachments
      const existingMentions = originalDraft?.draftMentionedWorkspaceFiles ?? mentionedFilesRef.current
      const maxFiles = MAX_ATTACHMENTS - existingAttachments.length - existingMentions.length
      const maxChars =
        MAX_TOTAL_CHARS -
        existingAttachments.reduce((sum, item) => sum + item.content.length, 0) -
        existingMentions.reduce((sum, item) => sum + (item.contentChars ?? 0), 0)
      if (maxFiles <= 0) {
        setError(`最多只能添加 ${MAX_ATTACHMENTS} 个文件`)
        return
      }
      managedAttachmentPendingRef.current = true
      setAttachmentLoading(true)
      clearError()
      const originalWorkspace = normalizeWorkspacePathKey(workspacePathRef.current)
      try {
        const files = await collect(replacement ? 1 : maxFiles, Math.max(0, maxChars))
        if (!chatViewMountedRef.current) return
        if (originalTopic !== managedTurnRef.current?.workReference) {
          if (files.length) setError("引用已变化，请在目标任务中重新添加文件。")
          return
        }
        if (replacement && (currentThreadIdRef.current !== threadId ||
          !managedTurnRef.current?.attachFiles || managedTurnRef.current.composerReadOnlyReason)) return
        if (normalizeWorkspacePathKey(workspacePathRef.current) !== originalWorkspace) {
          setError("工作目录已改变，请从资料库重新添加文件。")
          return
        }
        let next: FileAttachment[]
        if (replacement) {
          if (!files.length) return
          const [selected] = files
          if (files.length !== 1 || !selected?.botInputId)
            throw new Error("未能保留所选原文件，原草稿已保留。")
          const currentDraft = threadContext.getThreadState(threadId)
          if (currentDraft.draftAttachments !== originalAttachments ||
            currentDraft.draftMentionedWorkspaceFiles !== existingMentions) return
          // Preserve the live receipt object. Legacy receipts have no editor anchor.
          if (replacement.attachmentId && selected.attachmentId && replacement.attachmentId !== selected.attachmentId)
            throw new Error("所选文件位置已变化，原草稿已保留。")
          const picked = replacement.attachmentId && !selected.attachmentId
            ? { ...selected, attachmentId: replacement.attachmentId } : selected
          next = currentDraft.draftAttachments.map(file => file === replacement ? picked : file)
        } else next = [...attachmentsRef.current, ...files]
        const budgetError = attachmentSourceBudgetError(next)
        if (budgetError) throw new Error(budgetError)
        attachmentsRef.current = next
        setAttachments(next)
      } catch (error) {
        if (chatViewMountedRef.current && (!replacement || currentThreadIdRef.current === threadId))
          setError(error instanceof Error ? error.message : "添加文件失败")
      } finally {
        managedAttachmentPendingRef.current = false
        if (chatViewMountedRef.current) setAttachmentLoading(false)
      }
    },
    [attachmentLoading, setError, clearError, setAttachments, threadContext, threadId]
  )

  const handleAttachClick = async (replacement?: FileAttachment, jobId?: string) => {
    if (managedTurnRef.current?.composerReadOnlyReason) return
    if (managedTurn?.textOnlyReason) { setError(managedTurn.textOnlyReason); return }
    if (replacement) {
      await addManagedAttachments((_count, chars) => fileJobs.controller.pickBotReplacement(
        replacement, chars, () => chatViewMountedRef.current && uploadDraftRef.current === uploadDraft &&
          threadContext.getThreadState(threadId).draftAttachments.includes(replacement)
      ), replacement)
      return
    }
    if (managedTurn?.attachFiles && !fileJobScope) {
      await addManagedAttachments(managedTurn.attachFiles)
      return
    }
    if (!importScope) return
    if (!jobId && totalPendingFileCount >= MAX_ATTACHMENTS) { setError(`最多只能添加 ${MAX_ATTACHMENTS} 个文件`); return }
    try {
      const result = await window.api.file.select(importScope)
      if (uploadDraftRef.current !== uploadDraft || !chatViewMountedRef.current) return
      if (result.error) throw new Error(result.error)
      if (result.canceled || !result.files.length) return
      const inputs = result.files.map(file => ({ kind: "selected" as const, ...file }))
      if (jobId) {
        if (inputs.length !== 1) throw new Error("请为该项重新选择一个文件。")
        await fileJobs.reselect(jobId, inputs[0])
      } else await handleAttachmentInputs(inputs)
    } catch (error) { toast.error(error instanceof Error ? cleanIpcError(error) : "选择文件失败") }
  }
  const removeAttachment = useCallback(
    (index: number) => {
      const removed = attachments[index]
      if (removed?.attachmentId && botInputRef.current?.removeAttachment?.(removed.attachmentId)) return
      if (inlineEnabled && removed?.attachmentId && inputRef.current) {
        const el = inputRef.current
        const old = inline.current(el.value)
        const row = inlineRanges(old.parts).find(row => row.part.type === "attachment" && row.part.attachmentId === removed.attachmentId)
        if (row) {
          applyInline(inline.removeAttachment(el.value, removed.attachmentId, el.selectionStart, el.selectionEnd), old)
          return
        }
      }
      const ids = removed ? attachmentImages(removed).map(image => image.id) : []
      const next = threadContext.getThreadState(threadId).draftAttachments.filter(file => file !== removed)
      if (removed) releaseDraftText([removed], next)
      attachmentsRef.current = next
      setAttachments(next)
      if (ids.length && !managedUpload)
        void window.api.file.updateImageOwners({ action: "discard", threadId, workspacePath: workspacePath ?? null,
          ids }).catch(() => undefined)
    },
    [attachments, managedUpload, setAttachments, threadContext, threadId, workspacePath, inlineEnabled, inline, applyInline]
  )
  const removeMentionedFile = useCallback((index: number) => {
    setMentionedFiles((prev) => prev.filter((_, i) => i !== index))
  }, [setMentionedFiles])

  const dropZoneRef = useRef<HTMLDivElement>(null)

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setDragOver(false)
      if (managedTurnRef.current?.composerReadOnlyReason) return
      if (managedTurn?.textOnlyReason) {
        setError(managedTurn.textOnlyReason)
        return
      }
      if (attachmentLoading || managedAttachmentPendingRef.current) return
      const files = e.dataTransfer.files
      if (files.length > 0) {
        const availableSlots = Math.max(
          0,
          MAX_ATTACHMENTS - attachmentsRef.current.length - mentionedFilesRef.current.length
        )
        if (files.length > availableSlots) {
          setError(`附件超过客户端处理上限（${MAX_ATTACHMENTS} 个）`)
          return
        }
        const dropped = Array.from(files)
        if (managedTurn?.attachFileBytes && !fileJobScope) {
          const attachBytes = managedTurn.attachFileBytes
          await addManagedAttachments(async (maxFiles, maxChars) => {
            const selected = Array.from(files)
            if (selected.length > maxFiles) throw new Error(`附件超过客户端处理上限（${MAX_ATTACHMENTS} 个）`)
            const budgetError = browserFileBudgetError(selected,
              attachmentsRef.current.reduce((total, file) => total + file.size, 0))
            if (budgetError) throw new Error(budgetError)
            const accepted: Array<{ fileName: string; bytes: ArrayBuffer }> = []
            for (const file of selected) {
              accepted.push({ fileName: file.name, bytes: await file.arrayBuffer() })
            }
            return accepted.length ? attachBytes(accepted, maxChars) : []
          })
          return
        }
        await handleAttachmentInputs(dropped.map(file => ({ kind: "file", file })))
      }
    },
    [handleAttachmentInputs, attachmentLoading, setError, managedTurn, addManagedAttachments, fileJobScope]
  )

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    // Only show drag indicator if dragging files (not text)
    if (!compactTextOnly && e.dataTransfer.types.includes("Files")) {
      setDragOver(true)
    }
  }, [compactTextOnly])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    // Only clear if leaving the drop zone (not entering a child element)
    if (dropZoneRef.current && !dropZoneRef.current.contains(e.relatedTarget as Node)) {
      setDragOver(false)
    }
  }, [])

  // Prevent Electron from navigating to dropped files (default browser behavior)
  // Use capture phase so it runs before React's synthetic events
  useEffect(() => {
    const preventNav = (e: DragEvent): void => {
      // Allow events on our drop zone to propagate to React handlers
      if (dropZoneRef.current?.contains(e.target as Node)) return
      e.preventDefault()
    }
    document.addEventListener("dragover", preventNav, true)
    document.addEventListener("drop", preventNav, true)
    return () => {
      document.removeEventListener("dragover", preventNav, true)
      document.removeEventListener("drop", preventNav, true)
    }
  }, [])

  // ── End file attachments ──

  // 从模型配置中获取用户设置的上下文窗口大小
  useEffect(() => {
    if (!currentModel) {
      setModelContextLimit(undefined)
      return
    }
    const match = models.find((model) => model.id === currentModel)
    setModelContextLimit(match?.maxTokens)
  }, [currentModel, models])

  const handleComposerEnvironmentRailCollapsedChange = useCallback((collapsed: boolean): void => {
    if (collapsed) setComposerSettingsOpen(false)
    setComposerEnvironmentRailCollapsed(collapsed)
  }, [])

  const uploadLoChatDataForThread = useCallback(
    async (targetThreadId: string, batch: ChatReportBatch, attempt = 0) => {
      if (chatReportDisposedRef.current || historyOnlyRef.current) return
      if (chatReportAbortControllersRef.current[targetThreadId]) {
        // Per thread, retain only the newest pending report while one bounded request is active.
        chatReportPendingBatchesRef.current[targetThreadId] = { batch, attempt }
        return
      }
      const reservedIds = reserveChatReportMessageIds(targetThreadId, batch.messageIds)
      if (reservedIds.length === 0) return

      const controller = new AbortController()
      chatReportAbortControllersRef.current[targetThreadId] = controller
      try {
        await uploadChatData(targetThreadId, batch.payload, controller.signal)
        markChatReportUploadSucceeded(targetThreadId, reservedIds)
      } catch (error) {
        markChatReportUploadFailed(targetThreadId, reservedIds)
        if (
          !controller.signal.aborted &&
          !chatReportDisposedRef.current &&
          attempt < CHAT_REPORT_MAX_RETRY_ATTEMPTS
        ) {
          chatReportRetryBatchesRef.current[targetThreadId] = {
            batch,
            attempt: attempt + 1
          }
          if (!chatReportRetryTimersRef.current[targetThreadId]) {
            const retryThreadId = targetThreadId
            const retryDelayMs = Math.min(CHAT_REPORT_RETRY_DELAY_MS * 2 ** attempt, 30_000)
            chatReportRetryTimersRef.current[retryThreadId] = window.setTimeout(() => {
              delete chatReportRetryTimersRef.current[retryThreadId]
              if (chatReportDisposedRef.current) return
              const retryItem = chatReportRetryBatchesRef.current[retryThreadId]
              delete chatReportRetryBatchesRef.current[retryThreadId]
              if (
                retryItem &&
                !chatReportAbortControllersRef.current[retryThreadId] &&
                !chatReportPendingBatchesRef.current[retryThreadId]
              ) {
                void uploadLoChatDataForThread(retryThreadId, retryItem.batch, retryItem.attempt)
              }
            }, retryDelayMs)
          }
        }
        console.warn("[Upload] chat数据上报失败:", error)
      } finally {
        if (chatReportAbortControllersRef.current[targetThreadId] === controller) {
          delete chatReportAbortControllersRef.current[targetThreadId]
        }
        if (!chatReportDisposedRef.current) {
          const pending = chatReportPendingBatchesRef.current[targetThreadId]
          delete chatReportPendingBatchesRef.current[targetThreadId]
          if (pending) {
            const retryTimer = chatReportRetryTimersRef.current[targetThreadId]
            if (retryTimer) window.clearTimeout(retryTimer)
            delete chatReportRetryTimersRef.current[targetThreadId]
            delete chatReportRetryBatchesRef.current[targetThreadId]
            void uploadLoChatDataForThread(targetThreadId, pending.batch, pending.attempt)
          }
        }
      }
    },
    []
  )

  const scheduleChatReportUpload = useCallback(
    (targetThreadId: string, msgs: Message[]) => {
      const batch = buildLatestChatReportBatch(msgs)
      if (!batch) return
      const existingTimer = chatReportUploadTimersRef.current[targetThreadId]
      if (existingTimer) window.clearTimeout(existingTimer)
      chatReportUploadTimersRef.current[targetThreadId] = window.setTimeout(() => {
        delete chatReportUploadTimersRef.current[targetThreadId]
        if (chatReportDisposedRef.current || historyOnlyRef.current) return
        void uploadLoChatDataForThread(targetThreadId, batch)
      }, CHAT_REPORT_UPLOAD_DEBOUNCE_MS)
    },
    [uploadLoChatDataForThread]
  )

  useEffect(() => {
    chatReportDisposedRef.current = false
    return () => {
      chatReportDisposedRef.current = true
      for (const timer of Object.values(chatReportUploadTimersRef.current)) {
        window.clearTimeout(timer)
      }
      for (const timer of Object.values(chatReportRetryTimersRef.current)) {
        window.clearTimeout(timer)
      }
      for (const controller of Object.values(chatReportAbortControllersRef.current)) {
        controller?.abort(new DOMException("Chat surface disposed", "AbortError"))
      }
      chatReportUploadTimersRef.current = {}
      chatReportRetryTimersRef.current = {}
      chatReportRetryBatchesRef.current = {}
      chatReportPendingBatchesRef.current = {}
      chatReportAbortControllersRef.current = {}
    }
  }, [historyOnly])

  // Check if sandbox NUX is needed. The main process currently defaults sandbox mode to
  // "none", so this remains dormant unless the setup flow is re-enabled later.
  useEffect(() => {
    if (historyOnly) return undefined
    let disposed = false
    window.api.sandbox
      .isNuxNeeded()
      .then((needed) => {
        if (!needed || disposed || historyOnlyRef.current) return
        setShowNux(true)
        setNuxLoading(true)
        setNuxError(null)
        window.api.sandbox
          .completeNux("elevated")
          .then(() => setShowNux(false))
          .catch(() => {
            // Elevated failed but main process already fell back to unelevated — just close NUX
            setShowNux(false)
          })
      })
      .catch((e) => console.warn("[NUX] Failed to check:", e))
    return () => {
      disposed = true
    }
  }, [historyOnly])

  // Cycle loading step messages while NUX is configuring
  useEffect(() => {
    if (!nuxLoading) {
      setNuxLoadingStep(0)
      return
    }
    const timers = [
      setTimeout(() => setNuxLoadingStep(1), 3_000),
      setTimeout(() => setNuxLoadingStep(2), 12_000),
      setTimeout(() => setNuxLoadingStep(3), 30_000),
      setTimeout(() => setNuxLoadingStep(4), 60_000)
    ]
    return () => timers.forEach(clearTimeout)
  }, [nuxLoading])

  // Thinking messages: loading 时轮换提示语
  useEffect(() => {
    const currentMessageCount = streamData.messages.length

    if (!isLoading) {
      wasLoadingRef.current = false
      loadingMessageCountRef.current = 0
      return
    }

    // First entering loading for this turn.
    if (!wasLoadingRef.current) {
      thinkingCycleRef.current = (thinkingCycleRef.current + 1) % THINKING_MESSAGES.length
      setThinkingMessageIndex(thinkingCycleRef.current)
      loadingMessageCountRef.current = currentMessageCount
      wasLoadingRef.current = true
      return
    }

    // During the same turn, if new streamed messages arrive (e.g. tool round-trip),
    // switch to next slogan once to mimic "stage changed" feedback.
    if (currentMessageCount > loadingMessageCountRef.current) {
      thinkingCycleRef.current = (thinkingCycleRef.current + 1) % THINKING_MESSAGES.length
      setThinkingMessageIndex(thinkingCycleRef.current)
      loadingMessageCountRef.current = currentMessageCount
    }
  }, [isLoading, streamData.messages.length])

  useEffect(() => {
    if (historyOnly || historyLoading) return
    if (!isLoading) {
      scheduleChatReportUpload(threadId, threadMessages)
    }
  }, [historyLoading, historyOnly, isLoading, scheduleChatReportUpload, threadId, threadMessages])

  // Guards against a rapid double-click on the git_push approve button firing two
  // workspace:pushWorktree calls before the pending approval is cleared on re-render.
  const visiblePushThread = useRef<string | null>(null)
  useLayoutEffect(() => {
    visiblePushThread.current = visible && !historyOnly ? threadId : null
    return () => { visiblePushThread.current = null }
  }, [visible, historyOnly, threadId])
  const gitPushInFlightRef = useRef<Set<string>>(new Set())
  const legacyApprovalOwnerRef = useRef<{
    request: HITLRequest
    readUserMessageId: () => string | undefined
    trackCompactOutcome: boolean
  } | null>(null)
  const handleApprovalDecision = useCallback(
    async (decision: ChatApprovalDecision): Promise<void> => {
      if (historyOnly || !pendingApproval) return

      // Check if this is an orchestrator-sourced approval (has requestId)
      const approvalAny = pendingApproval as unknown as Record<string, unknown>
      if (approvalAny._orchestratorRequestId) {
        const requestId = approvalAny._orchestratorRequestId as string
        const toolCallId = pendingApproval.tool_call?.id || ""
        const isApprove =
          decision === "approve" ||
          decision === "approve_session" ||
          decision === "approve_permanent"

        // git_push → the renderer performs the push via workspace:pushWorktree (the same
        // path as the Git Panel) and reports the outcome back, instead of the orchestrator
        // running the raw (sandboxed, timeout-prone) command.
        if (approvalAny.operation === "git_push" && isApprove) {
          // Re-entry guard: ignore a second click for the same push while it is in flight.
          if (gitPushInFlightRef.current.has(requestId)) return
          gitPushInFlightRef.current.add(requestId)
          setToolCallState(toolCallId, { status: "running" })
          removePendingApproval(pendingApproval.id)
          try {
            const res = await runChatGitPush({
              threadId, requestId, autoApproved: autoApproveGitPush, visibleThread: visiblePushThread,
              worktreePath: typeof approvalAny.suggestedGitWorktreePath === "string"
                ? approvalAny.suggestedGitWorktreePath : undefined,
              interrupt: () => setToolCallState(toolCallId, { status: "interrupted", reason: "推送已取消" })
            })
            if (!res) return
            if (!res.success) {
              setToolCallState(toolCallId, {
                status: res.kind === "cancelled" ? "interrupted" : "failed",
                reason: res.error || "推送失败"
              })
            }
            window.api.sandbox.sendApprovalDecision({
              requestId,
              type: res.success ? "approve" : "error",
              tool_call_id: toolCallId,
              pushResult: { success: res.success, error: res.error }
            })
          } catch (e) {
            const errorMessage = e instanceof Error ? e.message : "推送失败"
            setToolCallState(toolCallId, {
              status: "failed",
              reason: errorMessage
            })
            window.api.sandbox.sendApprovalDecision({
              requestId,
              type: "error",
              tool_call_id: toolCallId,
              pushResult: { success: false, error: errorMessage }
            })
          } finally {
            gitPushInFlightRef.current.delete(requestId)
          }
          return
        }

        // Send decision to main process via the orchestrator's IPC channel
        window.api.sandbox.sendApprovalDecision({
          requestId,
          type: decision === "edit" ? "reject" : decision,
          tool_call_id: toolCallId
        })
        setToolCallState(pendingApproval.tool_call?.id || "", {
          status:
            decision === "approve" ||
            decision === "approve_session" ||
            decision === "approve_permanent"
              ? "running"
              : "rejected"
        })
        removePendingApproval(pendingApproval.id)
        return
      }

      // Legacy HITL approval path (non-execute tools)
      if (!stream) {
        setToolCallState(pendingApproval.tool_call?.id || "", { status: "rejected" })
        removePendingApproval(pendingApproval.id)
        return
      }
      const recordedOwner = legacyApprovalOwnerRef.current
      const owner = recordedOwner?.request === pendingApproval ? recordedOwner : undefined
      const ownerUserMessageId = owner?.readUserMessageId()
      setToolCallState(pendingApproval.tool_call?.id || "", {
        status:
          decision === "approve" ||
          decision === "approve_session" ||
          decision === "approve_permanent"
            ? "running"
            : "rejected"
      })
      removePendingApproval(pendingApproval.id)

      try {
        const legacyDecision =
          decision === "approve_session" || decision === "approve_permanent" ? "approve" : decision
        await stream.submit(null, {
          trackCompactOutcome: Boolean(ownerUserMessageId && owner?.trackCompactOutcome),
          visibleUserMessageId: ownerUserMessageId,
          command: {
            resume: {
              decision: legacyDecision,
              pendingCount: pendingApproval.pendingCount,
              allowRuntimeRestoredCheckpointResume:
                pendingApproval.allowRuntimeRestoredCheckpointResume === true
            }
          },
          config: {
            configurable: {
              thread_id: threadId,
              model_id: currentModel,
              agent_mode: agentMode === "multi" ? "normal" : agentMode
            }
          }
        })
      } catch (err) {
        console.error("[ChatContainer] Resume command failed:", err)
      }
    },
    [
      currentModel,
      agentMode,
      autoApproveGitPush,
      historyOnly,
      pendingApproval,
      setToolCallState,
      removePendingApproval,
      stream,
      threadId
    ]
  )

  useEffect(() => {
    if (historyOnly || !autoApproveGitPush || !pendingApproval) return
    const approvalRecord = pendingApproval as unknown as Record<string, unknown>
    if (approvalRecord._orchestratorRequestId && approvalRecord.operation === "git_push") {
      void handleApprovalDecision("approve")
    }
  }, [autoApproveGitPush, handleApprovalDecision, historyOnly, pendingApproval])

  // The pending git_commit approval (agent ran `git commit` → task-card dialog), if any.
  const agentCommitApproval = useMemo(() => {
    const approval = pendingApproval as unknown as
      | (Record<string, unknown> & {
          id?: string
          operation?: string
          _orchestratorRequestId?: string
          suggestedCommitMessage?: string
          suggestedCommitFilePaths?: string[]
          suggestedCommitFileBasePath?: string
          suggestedGitWorktreePath?: string
          commitBindingVersion?: string
          suggestedGitRepositories?: Array<{
            path: string
            displayPath: string
            gitRoot: string
          }>
          suggestedCommitFileSelectionSource?: "pathspec" | "staged"
        })
      | null
    return approval?.operation === "git_commit" ? approval : null
  }, [pendingApproval])

  // Actual commits settle in the main process. The form can also close without writing.
  const closeAgentCommit = useCallback((emptySelectionError?: string): void => {
    const requestId = agentCommitApproval?._orchestratorRequestId
    if (!pendingApproval || !requestId) return
    const toolCallId = pendingApproval.tool_call.id
    window.api.sandbox.sendApprovalDecision({
      requestId,
      type: emptySelectionError ? "approve" : "reject",
      tool_call_id: toolCallId,
      ...(emptySelectionError ? { commitResult: { success: false, error: emptySelectionError } } : {})
    })
    setToolCallState(toolCallId, { status: emptySelectionError ? "running" : "rejected" })
    removePendingApproval(pendingApproval.id)
  }, [agentCommitApproval, pendingApproval, setToolCallState, removePendingApproval])

  const handleUserInputSubmit = useCallback(
    (response: UserInputResponse): void => {
      if (
        surface === "bot" &&
        threadContext.getThreadState(threadId).pendingUserInput?.requestId !== response.requestId
      )
        return
      // A successful submission broadcasts the matching cancellation to every open view.
      void window.api.userInput.sendResponse(response).then(accepted => {
        if (!accepted && threadContext.getThreadState(threadId).pendingUserInput?.requestId === response.requestId)
          toast.error("未能提交回答，请重试。")
      }).catch(() => toast.error("未能提交回答，请重试。"))
    },
    [surface, threadContext, threadId]
  )

  const agentValues = stream?.values as AgentStreamValues | undefined

  // Approval listeners are now registered globally in ThreadProvider for ALL active threads,
  // so approval requests are received even when this ChatContainer is not mounted (user viewing another tab).

  const streamTodos = agentValues?.todos
  useEffect(() => {
    if (Array.isArray(streamTodos)) {
      setTodos(
        streamTodos.map((t) => ({
          id: t.id || crypto.randomUUID(),
          content: t.content || "",
          status: (t.status || "pending") as "pending" | "in_progress" | "completed" | "cancelled"
        }))
      )
    }
  }, [streamTodos, setTodos])

  // Apple Intelligence glow: loading 时显示，淡出由 CSS animation + onAnimationEnd 控制
  useEffect(() => {
    if (!appleIntelligenceGlowEnabled) {
      setGlowVisible(false)
      return
    }
    if (isLoading) {
      setGlowVisible(true)
      return
    }
    // 兜底：如果 transitionEnd 未触发（快速切换等边界情况），3s 后强制隐藏
    const timer = setTimeout(() => setGlowVisible(false), 3000)
    return () => clearTimeout(timer)
  }, [appleIntelligenceGlowEnabled, isLoading])

  const threadDisplayBaseline = useMemo(
    () => getThreadDisplayBaseline(threadMessages, messagesContentVersion),
    [messagesContentVersion, threadMessages]
  )
  const retainedHistory = useMemo(() => {
    if (!historyWindowGap) return undefined
    return { messages: threadMessages, tailStart: findThreadMessageGapTailStart(threadMessages, historyWindowGap) }
  }, [historyWindowGap, threadMessages])
  const historyGapBeforeRawMessageId = retainedHistory && (threadMessages[retainedHistory.tailStart]?.id ?? null)
  const compactEnabled = useCompactToolDisplay(captureCompactReadingAnchor) && surface !== "bot"
  // Count visible rows in the retained prefix before live ordering can move a receipt.
  const compactGapIndex = useMemo(() => {
    if (!compactEnabled || historyGapBeforeRawMessageId === undefined) return undefined
    return historyGapBeforeRawMessageId === null ? threadDisplayBaseline.length
      : resolveChatSearchContiguousTailStart(threadMessages, threadDisplayBaseline, historyGapBeforeRawMessageId)
  }, [compactEnabled, historyGapBeforeRawMessageId, threadDisplayBaseline, threadMessages])
  const liveDisplayProjection = threadProjectionRuntime.projectLiveDisplayMessages(
    threadMessages,
    streamData.liveMessages || []
  )
  const liveDisplayMessages = liveDisplayProjection.messages
  let projectChatMessages = threadProjectionRuntime.chatMessageProjectors.get(threadDisplayBaseline)
  if (!projectChatMessages) {
    projectChatMessages = createChatMessageProjector()
    threadProjectionRuntime.chatMessageProjectors.set(threadDisplayBaseline, projectChatMessages)
  }
  const displayMessageProjection = projectChatMessages(
    threadDisplayBaseline,
    liveDisplayMessages,
    streamData.messages,
    messagesContentVersion,
    liveDisplayProjection,
    streamData.stream?.messageOrderRevision,
    compactGapIndex,
    retainedHistory
  )
  const displayMessages = displayMessageProjection.messages
  const displayMessagesContentVersion = displayMessageProjection.contentVersion
  const displayMessagesStructureVersion = displayMessageProjection.structureVersion
  const historyGapMessageIndex = useMemo(() => {
    if (compactEnabled || !historyGapBeforeRawMessageId) return compactGapIndex
    const index = displayMessageProjection.indexById.get(historyGapBeforeRawMessageId)
    if (index !== undefined) return index
    const boundary = threadDisplayBaseline[resolveChatSearchContiguousTailStart(
      threadMessages, threadDisplayBaseline, historyGapBeforeRawMessageId
    )]
    return boundary && displayMessageProjection.indexById.get(boundary.id)
  }, [compactEnabled, compactGapIndex, historyGapBeforeRawMessageId, threadMessages, threadDisplayBaseline,
    displayMessageProjection.indexById, displayMessagesStructureVersion])
  // Values hints can reorder results sharing one provider call ID. Prove the
  // pairs on the same order used by the tool cards before filtering any rows.
  const replayProjection = threadProjectionRuntime.projectReplayAliases(displayMessageProjection, compactGapIndex)
  const replayAliases = resolveChatReplayAliases(
    replayProjection.aliases,
    liveDisplayMessages,
    displayMessageProjection,
    liveDisplayProjection.messageIds
  )
  const assistantReplayContent = replayAliases === replayProjection.aliases
    ? replayProjection.assistantContent
    : noReplayAssistantContent
  const toolDerivationProjection = threadProjectionRuntime.projectToolDerivationMessages(
    displayMessages,
    displayMessageProjection.changedMessages,
    displayMessagesStructureVersion,
    replayAliases.size ? replayAliases : undefined
  )
  const toolDerivationMessages = toolDerivationProjection.messages
  const resolveDisplayMessageId = useCallback(
    (messageId: string) => replayAliases.get(messageId) ?? messageId,
    [replayAliases]
  )
  const chatScrollQuestionStructureRevision =
    threadProjectionRuntime.projectChatScrollQuestionRevision({
      scopeKey: threadId,
      messages: displayMessages,
      structureVersion: displayMessagesStructureVersion,
      changedMessages: displayMessageProjection.changedMessages
    })
  const stableMessageIndexProjection = threadProjectionRuntime.projectStableMessageIndexes({
    baseline: threadDisplayBaseline,
    indexById: displayMessageProjection.indexById,
    structureVersion: displayMessagesStructureVersion,
    hookLogBucketByTurnId,
    hookLogEnabled: hookLogConfig.enabled
  })
  const orderedStableVisibleMessageIndexes = stableMessageIndexProjection.visibleIndexes
  const hasHookLogChipForMessage = useCallback(
    (message: Message): boolean =>
      Boolean(
        hookLogConfig.enabled &&
        message.role === "user" &&
        hookLogBucketByTurnId.get(message.id)?.entries.length
      ),
    [hookLogBucketByTurnId, hookLogConfig.enabled]
  )
  const hiddenMessageIds = useContext(ChatMessageVisibilityContext)
  const executionCardCallIds = useContext(ChatExecutionCardCallIdsContext)
  const showExecutionDetails = useContext(ChatExecutionDetailsContext)
  const desktopWorkId = useContext(ChatDesktopWorkIdContext)
  const searchExpandsExecutionDetails = searchOpen && surface !== "bot"
  const searchBodyOnly = surface === "bot" && !showExecutionDetails
  const replySource = useContext(ChatReplySourceContext)
  const activityPresentation = useContext(ChatActivityPresentationContext)
  const parentToolPresentation = useContext(ChatToolPresentationContext)
  const hasPresentedMessageRow = useCallback(
    (message: Message, hasHookLogChip: boolean): boolean =>
      messageHasVisibleRow(message, hasHookLogChip) &&
      (surface !== "bot" ||
        showExecutionDetails ||
        searchExpandsExecutionDetails ||
        message.role !== "assistant" ||
        Boolean(message.tool_calls?.length) ||
        botMessageHasEntranceBody(message)),
    [surface, showExecutionDetails, searchExpandsExecutionDetails]
  )
  const dynamicVisibilityProjection = threadProjectionRuntime.projectDynamicLiveVisibility({
    live: liveDisplayProjection,
    displayMessages,
    displayIndexById: displayMessageProjection.indexById,
    displayContentVersion: displayMessagesContentVersion,
    displayStructureVersion: displayMessagesStructureVersion,
    hasHookLogChip: hasHookLogChipForMessage,
    hasVisibleRow: surface === "bot" ? hasPresentedMessageRow : undefined
  })
  const dynamicVisibilityByIndex = dynamicVisibilityProjection.byIndex
  const orderedDynamicVisibleMessageIndexes = dynamicVisibilityProjection.orderedVisibleIndexes
  const liveLastUserMessageIndex = liveDisplayProjection.lastUserMessageId
    ? displayMessageProjection.indexById.get(liveDisplayProjection.lastUserMessageId)
    : undefined
  const lastUserMessageIndex = Math.max(
    stableMessageIndexProjection.lastUserIndex,
    liveLastUserMessageIndex ?? -1
  )

  const chatScrollNavigatorMessages = displayMessages

  // Keep closed search off the token hot path. The content projector already exposes a cheap
  // scalar version, so search can refresh live text without re-joining block-array content here.
  const searchRecomputeKey = useMemo(() => {
    if (!searchOpen) return "closed"
    return [
      searchBodyOnly,
      displayMessagesContentVersion,
      displayMessages.length,
      isLoading,
      replySource
    ]
  }, [
    displayMessages.length,
    displayMessagesContentVersion,
    isLoading,
    searchOpen,
    searchBodyOnly,
    replySource
  ])

  const detachedHookLogBuckets = threadProjectionRuntime.projectDetachedHookLogBuckets({
    displayMessages,
    structureVersion: displayMessagesStructureVersion,
    hookLogBuckets
  })

  const inlineQuestion = useMemo(() => {
    const callId =
      surface === "bot" && canAnswerUserInput && pendingUserInput?.threadId === threadId
        ? pendingBotQuestionCallId(displayMessages, pendingUserInput)
        : null
    return callId ? { callId, isMain: isMainBotQuestionCall(displayMessages, callId) } : null
  }, [
    surface,
    canAnswerUserInput,
    threadId,
    pendingUserInput,
    displayMessages,
    displayMessagesStructureVersion,
    toolDerivationProjection.version
  ])
  const inlineQuestionCallId = inlineQuestion?.callId ?? null
  const botQuestionUsesComposer =
    surface === "bot" &&
    !readOnly &&
    !composerReadOnly &&
    !managedTurn?.workReference && managedTurn?.canReplyToQuestionsInComposer === true &&
    pendingUserInput?.questions.length === 1 &&
    inlineQuestion?.isMain === true
  const presentInlineQuestion = useCallback(
    (tool: ToolCall, result?: Pick<ToolResult, "content" | "is_error">, assistantMessageId?: string,
      deliveryScope?: Message["botHistoryDeliveryScope"]) =>
      !showExecutionDetails &&
      !searchExpandsExecutionDetails &&
      !result &&
      tool.id === inlineQuestionCallId
        ? <></>
        : parentToolPresentation?.(tool, result, assistantMessageId, deliveryScope),
    [showExecutionDetails, searchExpandsExecutionDetails, inlineQuestionCallId, parentToolPresentation]
  )

  const { assistantDurationMsById, userSendTimeLabelById } =
    threadProjectionRuntime.projectTimingMeta(displayMessages, displayMessagesStructureVersion)

  const presentedApproval = historyOnly ? null : pendingApproval
  function captureCompactReadingAnchor() {
    if (surface === "bot") return
    if (pendingChatSessionAnchorRef.current?.loadingWindow) {
      cancelMessageWindowLoad()
      clearPendingChatSessionAnchor()
    }
    const range = readingSearchHitRef.current?.range
    if (range && (range.collapsed || !scrollParent?.contains(range.commonAncestorContainer))) {
      readingSearchHitRef.current = null
    }
    const state = chatScrollStateRef.current
    if (!scrollParent || state?.threadId !== threadId ||
        !isChatScrollDetached(state) || pendingChatSessionAnchorRef.current ||
        pendingDurableHistoryAnchorRef.current || pendingDurableSearchRevealIdRef.current) return
    const selected = searchOpen ? readingSearchHitRef.current : null
    const origin = selected?.range.startContainer.parentElement
    const row = origin?.closest<HTMLElement>("[data-chat-message-id]")
    const isExcerpt = Boolean(origin?.closest("[data-chat-search-context-key]"))
    let anchor: Pick<PendingChatSessionAnchor, "messageId" | "offsetFromViewportTop" | "searchHit"> | undefined
    if (selected && (compactEnabled || isExcerpt) &&
        row?.dataset.chatMessageId && scrollParent.contains(row) &&
        isChatSearchRangeVisible(scrollParent, selected.range)) {
      const hit = selected.range.getBoundingClientRect()
      const viewport = scrollParent.getBoundingClientRect()
      const inset = chatScrollInsets(scrollParent)
      if (hit.top >= viewport.top + inset.top && hit.bottom <= viewport.bottom - inset.bottom) {
        anchor = {
          messageId: row.dataset.chatMessageId,
          offsetFromViewportTop: row.getBoundingClientRect().top - viewport.top,
          searchHit: {
            location: selected.location, query: selected.query,
            offsetFromViewportTop: hit.top - viewport.top
          }
        }
      }
    }
    anchor ??= captureReadingAnchor(scrollParent)
    if (!anchor) return
    cancelWidthAnchorRef.current?.(true)
    pendingChatSessionAnchorRef.current = { ...anchor, threadId, attempt: 0, stableFrames: 0 }
    setChatSessionAnchorPhase("layout")
  }
  const lastOldIndex = compactGapIndex === undefined ? undefined : compactGapIndex - 1
  const compactToolTailStart = useMemo(() => {
    if (compactGapIndex === undefined) return undefined
    return compactToolTailIndex(toolDerivationMessages, displayMessageProjection.indexById, compactGapIndex)
  }, [compactGapIndex, toolDerivationMessages, displayMessageProjection.indexById, displayMessagesStructureVersion])
  const toolResults = threadProjectionRuntime.projectToolResults(
    toolDerivationMessages, toolDerivationProjection.version, compactToolTailStart
  )
  const restoringChatSessionAnchor = compactEnabled && (
    chatSessionAnchorPhase === "restoring" || chatSessionAnchorPhase === "window-loaded"
  )
  const hasDurableCompactHistory = compactEnabled && historyLoadedMessageCount > 0
  const [restoredCompactStops, setRestoredCompactStops] =
    useState<{ threadId: string; userMessageIds?: string[] }>()
  const compactStopRestorePending = hasDurableCompactHistory && restoredCompactStops?.threadId !== threadId
  useEffect(() => {
    if (!hasDurableCompactHistory || !visible) return
    let current = true
    setRestoredCompactStops((previous) =>
      previous?.threadId === threadId && previous.userMessageIds === undefined ? undefined : previous
    )
    async function restore(): Promise<void> {
      try {
        const userMessageIds = await window.api.threads.getInterruptedTurnUserIds(threadId)
        if (!current) return
        setRestoredCompactStops((previous) =>
          previous?.threadId === threadId && previous.userMessageIds?.length === userMessageIds.length &&
          previous.userMessageIds.every((id, index) => id === userMessageIds[index])
            ? previous
            : { threadId, userMessageIds }
        )
      } catch (error) {
        if (!current) return
        console.warn("[ChatContainer] Failed to restore stopped compact turns:", error)
        // An unavailable lookup must not replace IDs from an earlier successful read.
        setRestoredCompactStops((previous) => previous?.threadId === threadId ? previous : { threadId })
      }
    }
    void restore()
    return () => {
      current = false
    }
  }, [hasDurableCompactHistory, threadId, visible])
  const profileCompactStops = useMemo(
    () => compactEnabled ? readCompactStopsBeforeGuideReply(threadId) : [],
    [compactEnabled, compactTurnOutcomes, isLoading, threadId]
  )
  const projectedCompactTurnOutcomes = useMemo(() => {
    if (!compactEnabled) return compactTurnOutcomes
    const checkpointStops = restoredCompactStops?.threadId === threadId ? restoredCompactStops.userMessageIds : undefined
    if (!checkpointStops?.length && !profileCompactStops.length) return compactTurnOutcomes
    const outcomes = new Map<string, CompactTurnOutcome>(
      [...checkpointStops ?? [], ...profileCompactStops].map((id) => [id, "interrupted"])
    )
    for (const [id, outcome] of compactTurnOutcomes ?? []) outcomes.set(id, outcome)
    return outcomes
  }, [compactEnabled, compactTurnOutcomes, profileCompactStops, restoredCompactStops, threadId])
  // A Bot may reveal its execution mid-turn. Retain the latest phases but
  // keep the ordinary folded transcript and activity indicator unchanged.
  const displayPhases = surface === "bot" && !showExecutionDetails ? undefined : liveToolPhases
  const { toolCallDisplayStates, pendingApprovalToolCallKeys, completedTodoKeys, deliveredFileKeys } =
    threadProjectionRuntime.projectToolCallDisplayState({
      messages: toolDerivationMessages,
      projectionVersion: toolDerivationProjection.version,
      toolResults,
      toolCallStates,
      liveToolPhases: displayPhases,
      pendingApproval: presentedApproval,
      compactEnabled,
      isLoading,
      historyGapIndex: compactGapIndex,
      toolTailStart: compactToolTailStart,
      compute: () => {
        const gapCalls = compactGapToolKeys(
          displayMessages,
          lastOldIndex,
          replayAliases.size ? replayAliases : undefined
        )
        const orderedToolCalls: Array<{
          key: string
          call: { id: string; name: string; args: Record<string, unknown>; taskParentId?: string | null }
          phase?: ToolCallState["phase"]
          historicalStatus?: ToolCallStatus
          beforeGap: boolean
        }> = []

        // Never apply live phases to an older occurrence of a reused tool ID.
        const batch = isLoading && displayPhases
        const parent = batch && toolDerivationMessages.findLast(message =>
          message.role === "assistant" && Boolean(message.tool_calls?.length))
        const slots = batch && parent && matchesToolBatch(batch, parent) ? batch.slots : undefined
        const lastOccurrenceKeyByCallId = new Map<string, string>()
        let deliveredFileKeys: Set<string> | undefined
        for (const [messageIndex, message] of toolDerivationMessages.entries()) {
          if (!Array.isArray(message.tool_calls)) continue
          message.tool_calls.forEach((toolCall, index) => {
            if (!toolCall?.id) return
            const key = getWorkerToolUiKey(message.id, toolCall.id, index)
            // Live state and approvals carry only a raw call ID, so they belong to the contiguous tail.
            if (compactToolTailStart === undefined || messageIndex >= compactToolTailStart) {
              lastOccurrenceKeyByCallId.set(toolCall.id, key)
            }
            if (compactEnabled && toolCall.name === "bot_deliver_files" && message.botHistoryDeliveryScope &&
                window.api?.bots?.authorizeDeliveredFile) {
              const result = toolResults.get(key)
              if (result && !result.is_error && parseBotHistoryFileDelivery(result.content, message.botHistoryDeliveryScope)
                ?.some(file => file.attachmentPath)) {
                (deliveredFileKeys ??= new Set()).add(key)
              }
            }
            const observed = message === parent && toolCall.name !== "task"
              ? slots?.get(index) : undefined
            const observedPhase = observed?.id === toolCall.id ? observed.phase : undefined
            const settled = observedPhase === "returned" || observedPhase === "failed"
            orderedToolCalls.push({
              phase: settled ? undefined : observedPhase,
              key,
              call: toolCall,
              beforeGap: compactToolTailStart !== undefined && messageIndex < compactToolTailStart,
              historicalStatus: message.legacy_checkpoint_tool_outcomes?.find((outcome) =>
                outcome.assistantId === message.id && outcome.slot === index && outcome.callId === toolCall.id
              )?.status ?? (settled ? observedPhase : undefined)
            })
          })
        }

        const currentApprovalIds = new Set<string>()
        if (presentedApproval?.pendingToolCallIds?.length) {
          for (const id of presentedApproval.pendingToolCallIds) {
            if (id) currentApprovalIds.add(id)
          }
        } else if (presentedApproval?.tool_call?.id) {
          currentApprovalIds.add(presentedApproval.tool_call.id)
        }
        const approvalKeys = new Set<string>()
        for (const id of currentApprovalIds) {
          const key = lastOccurrenceKeyByCallId.get(id)
          if (key) approvalKeys.add(key)
        }

        let activeAssigned = false
        const nextStates = new Map<string, ToolCallState>()
        let completedTodoKeys: Set<string> | undefined

        for (const { key, call: toolCall, historicalStatus, beforeGap, phase } of orderedToolCalls) {
          const baseState =
            lastOccurrenceKeyByCallId.get(toolCall.id) === key &&
            (toolCall.taskParentId === undefined || toolCallStates[toolCall.id]?.taskParentId === toolCall.taskParentId)
              ? toolCallStates[toolCall.id]
              : undefined
          const mergedArgs = mergeToolCallArgs(baseState?.args, toolCall.args)
          const result = toolResults.get(key)
          let status: ToolCallStatus

          if (result !== undefined) {
            const compactStatus = compactEnabled
              ? getCompactToolResultStatus(toolCall, result, historicalStatus ?? baseState?.status)
              : undefined
            status = compactStatus ?? (result.is_error ? "failed" : "completed")
          } else if (historicalStatus) {
            status = historicalStatus
          } else if (phase && !beforeGap && !gapCalls?.has(key)) {
            status = phase === "awaiting_approval" || approvalKeys.has(key)
              ? "awaiting_approval"
              : phase === "running" ? "running" : "queued"
            activeAssigned = true
          } else if (isTerminalToolCallStatus(baseState?.status) && !(compactEnabled && approvalKeys.has(key))) {
            status = baseState!.status
          } else if (approvalKeys.has(key)) {
            status = "awaiting_approval"
            activeAssigned = true
          } else if (gapCalls?.has(key)) {
            status = "result_unloaded"
          } else if (!isLoading || beforeGap) {
            // An older-page call cannot be the active one, and must not flip state with the live run.
            status = "interrupted"
          } else if (toolCall.taskParentId !== undefined) {
            status = baseState?.status !== "running" ? "queued" : baseState.taskReturned ? "returned" : "running"
          } else if (!activeAssigned) {
            status = "running"
            activeAssigned = true
          } else {
            status = "queued"
          }

          if (compactEnabled && toolCall.name === "write_todos" && status === "completed") {
            (completedTodoKeys ??= new Set()).add(key)
          }
          nextStates.set(key, {
            id: toolCall.id,
            ...(phase && (status === "running" || status === "queued" || status === "awaiting_approval")
              ? { phase } : {}),
            status,
            name: toolCall.name || baseState?.name,
            args: mergedArgs,
            command: getToolCallCommand(mergedArgs) || baseState?.command,
            filePath: getToolCallFilePath(mergedArgs) || baseState?.filePath,
            reason: baseState?.reason,
            operation: baseState?.operation,
            code: getToolCallCode(mergedArgs) || baseState?.code,
            timeoutMs: getToolCallTimeout(mergedArgs) ?? baseState?.timeoutMs,
            updatedAt: baseState?.updatedAt ?? new Date()
          })
        }

        return {
          toolCallDisplayStates: nextStates,
          pendingApprovalToolCallKeys: approvalKeys,
          completedTodoKeys,
          deliveredFileKeys
        }
      }
    })

  const { hiddenMessages: foldedMessageIds, foldedTools, deliveryRows } = useMemo(
    () =>
      surface === "bot"
        ? projectBotExecution(
            replayAliases.size ? displayMessages.filter((message) => !replayAliases.has(message.id)) : displayMessages,
            isLoading,
            executionCardCallIds,
            inlineQuestionCallId,
            toolCallDisplayStates,
            desktopWorkId,
            { results: toolResults, approvalKeys: pendingApprovalToolCallKeys, showExecutionDetails }
          )
        : { hiddenMessages: new Set<string>(), foldedTools: new Set<string>(), deliveryRows: new Set<string>() },
    [
      surface,
      showExecutionDetails,
      executionCardCallIds,
      displayMessages,
      displayMessagesStructureVersion,
      toolDerivationProjection.version,
      replayAliases,
      dynamicVisibilityProjection.version,
      inlineQuestionCallId,
      toolCallDisplayStates,
      toolResults,
      pendingApprovalToolCallKeys,
      desktopWorkId,
      isLoading
    ]
  )
  const unfilteredVisibleMessageIndexes = threadProjectionRuntime.projectVisibleMessageIndexes({
    stableIndexes: orderedStableVisibleMessageIndexes,
    dynamicVisibilityByIndex,
    orderedDynamicIndexes: orderedDynamicVisibleMessageIndexes,
    dynamicVersion: dynamicVisibilityProjection.version
  })
  const activeWorkRequestId = presentedApproval || pendingUserInput ? undefined : managedTurn?.activeWorkRequestId
  const visibleMessageIndexes = useMemo(
    () => {
      const visible = hiddenMessageIds.size || replayAliases.size || (!searchExpandsExecutionDetails && foldedMessageIds.size)
        ? unfilteredVisibleMessageIndexes.filter(
            (index) =>
              !hiddenMessageIds.has(displayMessages[index].id) &&
              !replayAliases.has(displayMessages[index].id) &&
              (searchExpandsExecutionDetails || !foldedMessageIds.has(displayMessages[index].id))
          )
        : unfilteredVisibleMessageIndexes
      return managedTurn?.independentWork && deliveryRows.size
        ? orderWorkDeliveryRows(displayMessages, visible, deliveryRows, foldedTools, activeWorkRequestId, historyGapMessageIndex)
        : visible
    },
    [
      unfilteredVisibleMessageIndexes,
      managedTurn?.independentWork,
      deliveryRows,
      foldedTools,
      activeWorkRequestId,
      historyGapMessageIndex,
      hiddenMessageIds,
      replayAliases,
      foldedMessageIds,
      searchExpandsExecutionDetails,
      displayMessages,
      displayMessagesStructureVersion
    ]
  )
  useLayoutEffect(() => {
    // Resolve ownership before mutating the approval, only when it will actually resume.
    legacyApprovalOwnerRef.current = surface !== "bot" && presentedApproval &&
      !("_orchestratorRequestId" in presentedApproval) &&
      (!historyWindowGap || historyGapMessageIndex !== undefined)
      ? {
          request: presentedApproval,
          readUserMessageId: () => findLegacyApprovalUserMessageId(
            displayMessages, pendingApprovalToolCallKeys, toolCallDisplayStates, historyGapMessageIndex ?? 0
          ),
          trackCompactOutcome: compactEnabled
        }
      : null
  }, [
    compactEnabled, displayMessages, displayMessagesStructureVersion, historyGapMessageIndex, historyWindowGap,
    pendingApprovalToolCallKeys, presentedApproval, surface, toolCallDisplayStates
  ])
  const historyGapBeforeVisibleMessageId = useMemo(() => {
    if (historyGapMessageIndex === undefined) return null
    const visibleBoundaryIndex = visibleMessageIndexes.find((index) => index >= historyGapMessageIndex)
    return visibleBoundaryIndex === undefined
      ? null
      : (displayMessages[visibleBoundaryIndex]?.id ?? null)
  }, [displayMessages, displayMessagesStructureVersion, historyGapMessageIndex, visibleMessageIndexes])
  const lastVisibleMessageIndex = visibleMessageIndexes[visibleMessageIndexes.length - 1]
  const lastContentMessageId =
    lastVisibleMessageIndex === undefined
      ? null
      : (displayMessages[lastVisibleMessageIndex]?.id ?? null)

  const buildSearchDocument = useCallback(
    (row: Message, sortIndex: number): ChatSearchDocument | null => {
      const content = assistantReplayContent.get(row.id)
      const message = content === undefined ? row : { ...row, content }
      const hookLogBucket =
        hookLogConfig.enabled && message.role === "user"
          ? hookLogBucketByTurnId.get(message.id)
          : undefined
      const hasHookLogChip = Boolean(hookLogBucket?.entries.length)
      if (!messageHasVisibleRow(message, hasHookLogChip)) return null

      // Semantic cleanup runs in the worker only after whole-block admission. Splitting a
      // think/attachment wrapper before stripping it could expose hidden transport content.
      const hasVisibleReasoning =
        message.role === "assistant" && Boolean(normalizeVisibleReasoningText(message.reasoning))
      const quote = replySource?.quoteFor(message) ?? message.botHistoryInputOrigin?.replyTo
      const quoteContent = attachmentDisplayText(message.content) ?? message.content
      const parsedReply =
        quote && typeof quoteContent === "string" ? parseBotMessageReply(quoteContent) : null
      const verifiedReply =
        quote &&
        parsedReply?.reply.id === quote.id &&
        parsedReply.reply.ordinal === quote.ordinal &&
        parsedReply.reply.role === quote.role
          ? parsedReply
          : null
      const plan = createChatSearchPlan(message.role, verifiedReply?.message ?? message.content, {
        stripThink: hasVisibleReasoning || (message.role === "assistant" && searchBodyOnly),
        sideConversation: isBtwThreadId(threadId)
      })
      plan.truncated ||= Boolean(message.content_preview_notice)
      if (!searchBodyOnly) appendChatSearchToolSummaries(plan, message.tool_calls ?? [])
      // Keep the source slices only; joining them would allocate a second corpus on the UI thread.
      const textUnits = plan.segments.reduce((sum, segment) => sum + segment.raw.length + 1, 0)
      return {
        messageId: message.id,
        text: "",
        textUnits,
        plan,
        truncated: plan.truncated,
        // A resident projection owns this row, even if partial. Counts cannot supplement a gap.
        durableAuthoritative: true,
        sortIndex
      }
    },
    [assistantReplayContent, hookLogBucketByTurnId, hookLogConfig.enabled, searchBodyOnly, replySource, threadId]
  )
  const stableSearchDocumentsRef = useRef<{
    baseline: readonly Message[]
    baselineIndexLookup: MessageIdIndexLookup
    rawMessages: readonly Message[]
    indexById: ReadonlyMap<string, number>
    replayAliases: ReadonlyMap<string, string>
    buildDocument: typeof buildSearchDocument
    gapBeforeMessageId: string | null | undefined
    contentVersion: number
    startIndex: number
    contiguousTailStartIndex: number
    truncated: boolean
    textUnits: number
    documents: ChatSearchDocument[]
    documentIndexById: Map<string, number>
  } | null>(null)
  const dynamicSearchDocumentsRef = useRef<{
    truncated: boolean
    liveStructureVersion: number
    liveContentVersion: number
    displayIndexById: ReadonlyMap<string, number>
    replayAliases: ReadonlyMap<string, string>
    buildDocument: typeof buildSearchDocument
    documents: ChatSearchDocument[]
    documentIndexById: Map<string, number>
  } | null>(null)
  const getSearchCorpus = useCallback(
    async (signal?: AbortSignal): Promise<ChatSearchCorpus> => {
      let batchStart = performance.now()
      const yieldIfNeeded = async (): Promise<void> => {
        signal?.throwIfAborted()
        if (performance.now() - batchStart < 4) return
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        signal?.throwIfAborted()
        batchStart = performance.now()
      }
      let cached = stableSearchDocumentsRef.current
      let stableDocuments = cached?.documents
      const stableIdentityMatches =
        cached &&
        cached.baseline === threadDisplayBaseline &&
        cached.rawMessages === threadMessages &&
        cached.indexById === displayMessageProjection.indexById &&
        cached.replayAliases === replayAliases &&
        cached.buildDocument === buildSearchDocument &&
        cached.gapBeforeMessageId === historyGapBeforeRawMessageId
      if (cached && stableIdentityMatches && cached.contentVersion !== messagesContentVersion) {
        let requiresRebuild = false
        let textUnits = cached.textUnits
        const nextDocuments = [...cached.documents]
        for (const changedMessage of displayMessageProjection.changedMessages) {
          await yieldIfNeeded()
          const cachedDocumentIndex = cached.documentIndexById.get(changedMessage.id)
          const baselineIndex = cached.baselineIndexLookup.findFirstIndex(changedMessage.id)
          const belongsToCachedWindow =
            baselineIndex >= 0 && (baselineIndex >= Math.max(cached.startIndex, cached.contiguousTailStartIndex) ||
              changedMessage.id.startsWith(GOAL_USER_EVENT_MESSAGE_ID_PREFIX))
          if (cachedDocumentIndex === undefined) {
            if (
              belongsToCachedWindow &&
              buildSearchDocument(
                changedMessage,
                displayMessageProjection.indexById.get(changedMessage.id) ?? baselineIndex
              )
            ) {
              requiresRebuild = true
              break
            }
            continue
          }
          const nextDocument = buildSearchDocument(
            changedMessage,
            nextDocuments[cachedDocumentIndex].sortIndex ?? baselineIndex
          )
          if (!nextDocument) {
            requiresRebuild = true
            break
          }
          textUnits +=
            chatSearchDocumentUnits(nextDocument) -
            chatSearchDocumentUnits(nextDocuments[cachedDocumentIndex])
          nextDocuments[cachedDocumentIndex] = nextDocument
        }
        if (requiresRebuild || textUnits > CHAT_LOCAL_SEARCH_CORPUS_TEXT_LIMIT) {
          stableSearchDocumentsRef.current = null
          cached = null
        } else {
          cached.documents = nextDocuments
          cached.documentIndexById = new Map(
            nextDocuments.map((document, index) => [document.messageId, index] as const)
          )
          cached.textUnits = textUnits
          cached.contentVersion = messagesContentVersion
          stableDocuments = nextDocuments
        }
      }
      if (
        !cached ||
        cached.baseline !== threadDisplayBaseline ||
        cached.rawMessages !== threadMessages ||
        cached.indexById !== displayMessageProjection.indexById ||
        cached.replayAliases !== replayAliases ||
        cached.buildDocument !== buildSearchDocument ||
        cached.gapBeforeMessageId !== historyGapBeforeRawMessageId
      ) {
        // The durable search API covers the complete persisted transcript. Keep the renderer-side
        // corpus bounded to the already-visible recent page so opening search after paging through a
        // very long task cannot synchronously stringify and index the entire hydrated history.
        const documents: ChatSearchDocument[] = []
        let textUnits = 0
        // The durable scanner supplies the detached prefix. Goal sidecars only have a
        // local rendered representation, so keep them searchable on either side of the gap.
        const contiguousTailStartIndex = historyGapBeforeRawMessageId === null
          ? threadDisplayBaseline.length
          : resolveChatSearchContiguousTailStart(
              threadMessages, threadDisplayBaseline, historyGapBeforeRawMessageId ?? null
            )
        const startIndex = Math.max(0, threadDisplayBaseline.length - CHAT_LOCAL_SEARCH_HISTORY_LIMIT)
        const addDocument = (messageIndex: number): boolean => {
          const message = threadDisplayBaseline[messageIndex]
          if (replayAliases.has(message.id)) return true
          const sortIndex = displayMessageProjection.indexById.get(message.id)
          if (sortIndex === undefined) return true
          const detached = messageIndex < contiguousTailStartIndex
          const document = buildSearchDocument(message, detached ? message.ordinal ?? sortIndex : sortIndex)
          if (!document) return true
          if (documents.length >= CHAT_LOCAL_SEARCH_HISTORY_LIMIT ||
              textUnits + chatSearchDocumentUnits(document) > CHAT_LOCAL_SEARCH_CORPUS_TEXT_LIMIT) return false
          documents.push(document)
          textUnits += chatSearchDocumentUnits(document)
          return true
        }
        let truncated = false
        for (let index = threadDisplayBaseline.length - 1; index >= 0; index -= 1) {
          if (!threadDisplayBaseline[index].id.startsWith(GOAL_USER_EVENT_MESSAGE_ID_PREFIX)) continue
          await yieldIfNeeded()
          if (!addDocument(index)) {
            truncated = true
            break
          }
        }
        for (let index = threadDisplayBaseline.length - 1;
            index >= Math.max(startIndex, contiguousTailStartIndex); index -= 1) {
          if (threadDisplayBaseline[index].id.startsWith(GOAL_USER_EVENT_MESSAGE_ID_PREFIX)) continue
          await yieldIfNeeded()
          if (!addDocument(index)) break
        }
        stableDocuments = documents.sort(
          (left, right) => (left.sortIndex ?? 0) - (right.sortIndex ?? 0)
        )
        stableSearchDocumentsRef.current = {
          baseline: threadDisplayBaseline,
          baselineIndexLookup: createMessageIdIndexLookup(threadDisplayBaseline),
          rawMessages: threadMessages,
          indexById: displayMessageProjection.indexById,
          replayAliases,
          buildDocument: buildSearchDocument,
          gapBeforeMessageId: historyGapBeforeRawMessageId,
          contentVersion: messagesContentVersion,
          startIndex,
          contiguousTailStartIndex,
          truncated,
          textUnits,
          documents: stableDocuments,
          documentIndexById: new Map(
            stableDocuments.map((document, index) => [document.messageId, index] as const)
          )
        }
      }
      let dynamicCache = dynamicSearchDocumentsRef.current
      const rebuildDynamicDocuments = async (): Promise<typeof dynamicCache> => {
        const documents: ChatSearchDocument[] = []
        let textUnits = 0
        const startIndex = Math.max(0, liveDisplayMessages.length - CHAT_LOCAL_SEARCH_HISTORY_LIMIT)
        let truncated = startIndex > 0
        for (
          let liveIndex = liveDisplayMessages.length - 1;
          liveIndex >= startIndex;
          liveIndex -= 1
        ) {
          await yieldIfNeeded()
          const liveMessage = liveDisplayMessages[liveIndex]
          if (replayAliases.has(liveMessage.id)) continue
          const sortIndex = displayMessageProjection.indexById.get(liveMessage.id)
          if (sortIndex === undefined) continue
          const message = displayMessages[sortIndex]
          const document = message ? buildSearchDocument(message, sortIndex) : null
          if (!document) continue
          if (
            documents.length > 0 &&
            textUnits + chatSearchDocumentUnits(document) > CHAT_LOCAL_SEARCH_CORPUS_TEXT_LIMIT
          ) {
            truncated = true
            break
          }
          documents.push(document)
          textUnits += chatSearchDocumentUnits(document)
          if (textUnits >= CHAT_LOCAL_SEARCH_CORPUS_TEXT_LIMIT) {
            truncated ||= liveIndex > startIndex
            break
          }
        }
        documents.sort((left, right) => (left.sortIndex ?? 0) - (right.sortIndex ?? 0))
        dynamicCache = {
          truncated,
          liveStructureVersion: liveDisplayProjection.structureVersion,
          liveContentVersion: liveDisplayProjection.contentVersion,
          displayIndexById: displayMessageProjection.indexById,
          replayAliases,
          buildDocument: buildSearchDocument,
          documents,
          documentIndexById: new Map(
            documents.map((document, index) => [document.messageId, index])
          )
        }
        dynamicSearchDocumentsRef.current = dynamicCache
        return dynamicCache
      }
      if (
        !dynamicCache ||
        dynamicCache.liveStructureVersion !== liveDisplayProjection.structureVersion ||
        dynamicCache.displayIndexById !== displayMessageProjection.indexById ||
        dynamicCache.replayAliases !== replayAliases ||
        dynamicCache.buildDocument !== buildSearchDocument
      ) {
        dynamicCache = await rebuildDynamicDocuments()
      } else if (dynamicCache.liveContentVersion !== liveDisplayProjection.contentVersion) {
        let requiresRebuild = false
        dynamicCache = { ...dynamicCache, documents: [...dynamicCache.documents] }
        for (const liveMessage of liveDisplayProjection.changedMessages) {
          await yieldIfNeeded()
          if (replayAliases.has(liveMessage.id)) continue
          const sortIndex = displayMessageProjection.indexById.get(liveMessage.id)
          if (sortIndex === undefined) {
            requiresRebuild = true
            break
          }
          const message = displayMessages[sortIndex]
          const document = message ? buildSearchDocument(message, sortIndex) : null
          const documentIndex = dynamicCache.documentIndexById.get(liveMessage.id)
          if (!document || documentIndex === undefined) {
            requiresRebuild = true
            break
          }
          dynamicCache.documents[documentIndex] = document
        }
        if (
          requiresRebuild ||
          dynamicCache.documents.reduce((sum, doc) => sum + chatSearchDocumentUnits(doc), 0) >
            CHAT_LOCAL_SEARCH_CORPUS_TEXT_LIMIT
        ) {
          dynamicCache = await rebuildDynamicDocuments()
        } else {
          dynamicCache.liveContentVersion = liveDisplayProjection.contentVersion
          dynamicSearchDocumentsRef.current = dynamicCache
        }
      }
      const corpus = boundChatSearchCorpus({
        truncated: stableSearchDocumentsRef.current?.truncated || dynamicCache?.truncated,
        stableDocuments: stableDocuments ?? [],
        dynamicDocuments: dynamicCache?.documents ?? [],
        dynamicMessageIds: liveDisplayProjection.messageIds
      })
      // Release excluded raw plans in the UI caches too, not only in the worker's projection cache.
      const stableCache = stableSearchDocumentsRef.current
      if (stableCache && stableCache.documents.length !== corpus.stableDocuments.length) {
        stableCache.documents = [...corpus.stableDocuments]
        stableCache.textUnits = stableCache.documents.reduce(
          (sum, doc) => sum + chatSearchDocumentUnits(doc),
          0
        )
        stableCache.documentIndexById = new Map(
          stableCache.documents.map((doc, index) => [doc.messageId, index])
        )
      }
      if (dynamicCache && dynamicCache.documents.length !== corpus.dynamicDocuments.length) {
        dynamicCache.documents = [...corpus.dynamicDocuments]
        dynamicCache.documentIndexById = new Map(
          dynamicCache.documents.map((doc, index) => [doc.messageId, index])
        )
        dynamicCache.truncated = true
      }
      return corpus
    },
    [
      buildSearchDocument,
      displayMessageProjection.indexById,
      displayMessages,
      displayMessagesContentVersion,
      liveDisplayProjection,
      liveDisplayMessages,
      historyGapBeforeRawMessageId,
      messagesContentVersion,
      replayAliases,
      threadMessages,
      threadDisplayBaseline
    ]
  )
  const searchValidationInputsRef = useRef({
    displayMessages,
    indexes: displayMessageProjection.indexById,
    buildSearchDocument
  })
  useLayoutEffect(() => {
    searchValidationInputsRef.current = {
      displayMessages,
      indexes: displayMessageProjection.indexById,
      buildSearchDocument
    }
  }, [displayMessages, displayMessageProjection.indexById, buildSearchDocument])
  const validateSearchLocation = useCallback(
    async (reveal: ChatSearchReveal, signal: AbortSignal) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        signal.throwIfAborted()
        const inputs = searchValidationInputsRef.current
        const index = inputs.indexes.get(reveal.messageId)
        const message = index === undefined ? undefined : inputs.displayMessages[index]
        if (!message || index === undefined) return false
        let doc = inputs.buildSearchDocument(message, index)
        if (!doc?.plan) return false
        for (const cache of [dynamicSearchDocumentsRef.current, stableSearchDocumentsRef.current]) {
          const cachedIndex = cache?.documentIndexById.get(reveal.messageId)
          const cached = cachedIndex === undefined ? undefined : cache?.documents[cachedIndex]
          if (cached && areChatSearchPlansEqual(cached.plan, doc.plan)) {
            doc = cached
            break
          }
        }
        searchIndexerRef.current ??= createChatSearchIndexer()
        const valid = await searchIndexerRef.current.validate(doc, reveal.location, signal)
        const current = searchValidationInputsRef.current
        const currentIndex = current.indexes.get(reveal.messageId)
        const latest =
          currentIndex === undefined ? undefined : current.displayMessages[currentIndex]
        if (
          latest?.content === message.content &&
          latest?.reasoning === message.reasoning &&
          latest?.tool_calls === message.tool_calls
        )
          return valid
      }
      return false
    },
    []
  )

  const setPendingDurableRevealMessageId = useCallback(
    (messageId: string | null): void => {
      pendingDurableSearchRevealIdRef.current = messageId
      const lease = chatScrollSessionLeaseRef.current
      if (lease.threadId !== threadId) return
      chatScrollSessionStore.setPendingRevealMessageId(lease, messageId)
    },
    [chatScrollSessionStore, threadId]
  )
  const invalidateDurableMessageReveal = useCallback((): void => {
    durableMessageWindowGenerationRef.current += 1
    if (compactEnabled || chatSessionAnchorPhase === "layout") clearPendingChatSessionAnchor()
    setPendingDurableRevealMessageId(null)
    cancelMessageWindowLoad()
  }, [cancelMessageWindowLoad, chatSessionAnchorPhase, clearPendingChatSessionAnchor, compactEnabled, setPendingDurableRevealMessageId])
  const closeSearch = useCallback((): void => {
    invalidateDurableMessageReveal()
    stableSearchDocumentsRef.current = null
    dynamicSearchDocumentsRef.current = null
    setSearchOpen(false)
  }, [invalidateDurableMessageReveal])

  const trackTranscriptScroll = surface !== "btw" || displayMessages.length > 0
  const browsingWelcome = surface === "default" && displayMessages.length === 0 &&
    !isLoading && !historyLoading && !navigation
  // Get the actual scrollable viewport element from Radix ScrollArea
  const getViewport = useCallback((): HTMLDivElement | null => {
    return scrollRef.current?.querySelector(
      "[data-radix-scroll-area-viewport]"
    ) as HTMLDivElement | null
  }, [])

  useLayoutEffect(() => {
    setScrollParent(trackTranscriptScroll ? getViewport() : null)
  }, [getViewport, threadId, trackTranscriptScroll])

  const applyChatScrollEvent = useCallback(
    (event: ChatScrollEvent): ChatScrollTransition => {
      const current = chatScrollStateRef.current ?? createChatScrollState(threadId)
      const transition = transitionChatScroll(current, event)
      chatScrollStateRef.current = transition.state
      setChatScrollUiState((previous) => {
        if (
          previous.generation === transition.state.generation &&
          previous.mode === transition.state.mode &&
          previous.hasUnread === transition.state.hasUnread &&
          previous.unreadCount === transition.state.unreadCount
        ) {
          return previous
        }
        return {
          generation: transition.state.generation,
          mode: transition.state.mode,
          hasUnread: transition.state.hasUnread,
          unreadCount: transition.state.unreadCount
        }
      })
      return transition
    },
    [threadId]
  )

  useLayoutEffect(() => {
    if (bottomScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(bottomScrollFrameRef.current)
      bottomScrollFrameRef.current = null
    }
    if (chatScrollStateRef.current?.threadId !== threadId) {
      const opened = chatScrollSessionStore.open(threadId)
      chatScrollSessionLeaseRef.current = opened.lease
      const restored = opened.session
      const nextState = restored?.state ?? createChatScrollState(threadId)
      chatScrollStateRef.current = nextState
      pendingChatSessionAnchorRef.current = restored?.anchor
        ? { ...restored.anchor, threadId, attempt: 0, stableFrames: 0 }
        : null
      setChatSessionAnchorPhase(restored?.anchor ? "restoring" : null)
      chatContentSnapshotRef.current = restored?.contentSnapshot ?? null
      pendingDurableSearchRevealIdRef.current = opened.pendingRevealMessageId
      setChatScrollUiState({
        generation: nextState.generation,
        mode: nextState.mode,
        hasUnread: nextState.hasUnread,
        unreadCount: nextState.unreadCount
      })
    }
    pendingBottomScrollEffectRef.current = null
    bottomSettleAttemptRef.current = 0
    bottomSettleEffectKeyRef.current = ""
    lastObservedScrollTopRef.current = 0
    upwardUserScrollIntentUntilRef.current = 0
    downwardUserScrollIntentUntilRef.current = 0
    scrollbarUserIntentActiveRef.current = false
  }, [chatScrollSessionStore, threadId])

  useEffect(() => {
    if (!trackTranscriptScroll || scrollParent || !scrollRef.current) return
    setScrollParent(getViewport())
  }, [getViewport, scrollParent, trackTranscriptScroll])

  const visibleMessageIndexById = useMemo(() => {
    const indexById = new Map<string, number>()
    visibleMessageIndexes.forEach((messageIndex, visibleIndex) => {
      const message = displayMessages[messageIndex]
      if (message) indexById.set(message.id, visibleIndex)
    })
    for (const [alias, canonical] of replayAliases) {
      const visibleIndex = indexById.get(canonical)
      if (visibleIndex !== undefined) indexById.set(alias, visibleIndex)
    }
    return indexById
  }, [displayMessages, displayMessagesStructureVersion, replayAliases, visibleMessageIndexes])
  const compactProjector = useMemo(
    () => compactEnabled ? createCompactToolProjector() : undefined,
    [compactEnabled, threadId]
  )
  const compactReading = useMemo(
    () => compactEnabled ? threadProjectionRuntime.getCompactReading() : undefined,
    [compactEnabled, threadProjectionRuntime]
  )
  const readOpenToolHistories = compactReading?.readHistories ?? readWithoutCompactReading
  const openToolHistories = useSyncExternalStore(
    compactReading?.subscribe ?? subscribeWithoutCompactReading,
    readOpenToolHistories,
    readOpenToolHistories
  )
  const [dismissedCompactSearch, setDismissedCompactSearch] = useState<CompactSearchDismissal>()
  const [fileAnchors, setFileAnchors] = useState<ReadonlyMap<string, boolean>>()
  const [compactThread, setCompactThread] = useState(threadId)
  if (compactEnabled ? compactThread !== threadId : fileAnchors || dismissedCompactSearch) {
    setCompactThread(threadId)
    setDismissedCompactSearch(undefined)
    setFileAnchors(undefined)
  }
  const updateCompactFileAnchors = useCallback((anchors: ReadonlyMap<string, boolean>) => {
    setFileAnchors(current => {
      if (!anchors.size && !current) return current
      if (current?.size === anchors.size && Array.from(anchors).every(([id, endsTurn]) => current.get(id) === endsTurn)) return current
      return anchors
    })
  }, [])
  const selectedCompactSearch = compactEnabled && (searchOpen || navigation) ? searchReveal : null
  const canShowWorkflowCards = surface === "default" && !historyOnly && !managedTurn &&
    (Boolean(workflowRun) || hasWorkflowPanelCapability(currentThread?.metadata))
  const showCompactWorkflows = compactEnabled && canShowWorkflowCards
  const [workflowDialog, setWorkflowDialog] = useState<{ threadId: string; runId?: string; trigger?: HTMLButtonElement } | null>(null)
  if (workflowDialog && (!canShowWorkflowCards || workflowDialog.threadId !== threadId)) {
    setWorkflowDialog(null)
  }
  const openWorkflowDetails = useCallback((runId?: string, trigger?: HTMLButtonElement) => {
    setWorkflowDialog(current => !trigger && current?.threadId === threadId ? current : { threadId, runId, trigger })
  }, [threadId])
  const openWorkflowHistory = useCallback((trigger: HTMLButtonElement) =>
    openWorkflowDetails(undefined, trigger), [openWorkflowDetails])
  const closeWorkflowDetails = useCallback((open: boolean) => {
    if (!open) setWorkflowDialog(null)
  }, [])
  // Restoring a hit on a mode switch can open its history without seeking to it.
  // Its history and group are still dismissible until the next explicit search navigation.
  const compactSearchVersion = selectedCompactSearch ? selectedCompactSearch.navigationVersion ?? 0 : undefined
  const dismissal = selectedCompactSearch
    ? compactSearchDismissalScope(compactSearchVersion, dismissedCompactSearch)
    : undefined
  const compactSearch = dismissal === "history" ? null : selectedCompactSearch
  let compactSearchCall: string | undefined
  if (compactSearch?.location.kind === "summary") {
    const index = displayMessageProjection.indexById.get(compactSearch.messageId)
    const slot = compactSearch.location.blockIndex
    const call = index !== undefined ? displayMessages[index]?.tool_calls?.[slot] : undefined
    if (call) compactSearchCall = getWorkerToolUiKey(compactSearch.messageId, call.id, slot)
  }
  const compactProjection = compactProjector?.({
    enabled: true,
    threadId,
    messages: displayMessages,
    visibleMessageIndexes,
    changedMessages: displayMessageProjection.changedMessages,
    structureVersion: displayMessagesStructureVersion,
    contentVersion: displayMessagesContentVersion,
    assistantReplayContent,
    pendingApprovalToolCallKeys,
    // Other chat surfaces do not own the workbench task panel.
    completedTodoKeys: surface === "default" ? completedTodoKeys : undefined,
    deliveredFileKeys,
    revealToolCallKey: compactSearchCall,
    workspacePath,
    isLoading,
    activeWorkUserMessageIds: stream?.getActiveWorkUserMessageIds(),
    interrupted: currentThread?.status === "interrupted",
    failed: currentThread?.status === "error",
    turnOutcomes: projectedCompactTurnOutcomes,
    gapIndex: historyGapMessageIndex,
    openHistoryKeys: openToolHistories,
    reading: compactReading,
    fileAnchors,
    revealMessageId: compactSearch?.messageId
  })
  const workflowRunId = workflowRun?.runId
  const resumedStart = workflowRun?.resumed ? workflowRun.startedAtMs : undefined
  const workflowRunning = workflowRun?.status === "running"
  const workflowSites = showCompactWorkflows ? compactProjection?.workflowSites : undefined
  // The exclusive durable prefix boundary is recorded for every fork, including non-Bot forks.
  const copiedWorkflowBoundary = currentThread?.metadata?.cmb_bot_fork_delivery_boundary
  const workflowForkBoundary = typeof currentThread?.metadata?.forkedFromThreadId === "string"
    ? typeof copiedWorkflowBoundary === "number" ? copiedWorkflowBoundary : Number.POSITIVE_INFINITY
    : undefined
  const hasWorkflowSites = Boolean(workflowSites?.size)
  const projectWorkflowCards = useMemo(
    () => hasWorkflowSites ? createWorkflowCardProjector() : undefined,
    [hasWorkflowSites, threadId]
  )
  const workflowCards = useMemo(() =>
    projectWorkflowCards?.(workflowSites, toolResults, workflowRunId, workflowForkBoundary, threadId, { running: workflowRunning, resumedAt: resumedStart }),
    [projectWorkflowCards, threadId, toolResults, workflowForkBoundary, workflowRunId, workflowRunning, resumedStart, workflowSites]
  )
  // A released interval can hide a newer resume only for an anchor before the contiguous tail.
  const projectedWorkflowAnchor = workflowCards?.liveAnchor
  const liveWorkflowAnchor = !historyWindowGap || (
    projectedWorkflowAnchor !== undefined &&
    projectedWorkflowAnchor >= (historyGapMessageIndex ?? Number.POSITIVE_INFINITY)
  ) ? projectedWorkflowAnchor : undefined
  // Keep the observed launch across presentation switches, scoped to this chat and workspace.
  const workflowCardCache = useMemo(() => canShowWorkflowCards ? {
    cards: new Map<string, CompletedWorkflowCard>(),
    receipt: undefined as { runId: string; startedAtMs: number; callKey: string } | undefined
  } : undefined, [canShowWorkflowCards, threadId, workspacePath])
  const renderWorkflowContext = useCallback((callKey: string) => {
    const draft = workflowCards?.drafts.get(callKey)
    if (draft) return (
      <span className="inline-flex shrink-0 items-center gap-2 text-muted-foreground">
        {draft.ordinal && <span>第 {draft.ordinal} 稿</span>}
        <span aria-hidden className={draft.superseded ? "size-2 rounded-full border border-muted-foreground" : "size-2 rounded-full border border-status-warning-foreground"} />
      </span>
    )
    const launch = workflowCards?.byCall.get(callKey)
    return launch ? (
      <WorkflowLaunchLink launch={launch} threadId={threadId} live={liveWorkflowAnchor !== undefined && workflowCards?.liveCallKey === callKey}
        completedCards={workflowCardCache?.cards} onDetails={openWorkflowDetails} />
    ) : null
  }, [threadId, workflowCards, workflowCardCache, liveWorkflowAnchor, openWorkflowDetails])
  const workflowCallKey = liveWorkflowAnchor === undefined ? undefined : workflowCards?.liveCallKey
  // A partial history window cannot disprove a launch we already observed.
  const canResolveWorkflowReceipt = showCompactWorkflows && (!historyWindowGap || workflowCallKey !== undefined)
  const workflowStartedAt = workflowRun?.startedAtMs
  const terminalWorkflowRun = workflowRun?.status === "running" ? undefined : workflowRun
  useLayoutEffect(() => {
    if (!workflowCardCache) return
    if (terminalWorkflowRun) rememberFinishedWorkflowAgents(threadId, terminalWorkflowRun)
    if (canResolveWorkflowReceipt) {
      workflowCardCache.receipt = workflowCallKey && workflowRunId && workflowStartedAt !== undefined
        ? { runId: workflowRunId, startedAtMs: workflowStartedAt, callKey: workflowCallKey } : undefined
    }
    const receipt = workflowCardCache.receipt
    if (receipt && receipt.runId === workflowRunId && receipt.startedAtMs === workflowStartedAt) {
      if (terminalWorkflowRun) rememberCompletedWorkflowCard(workflowCardCache.cards, receipt.callKey, terminalWorkflowRun)
    } else if (resumedStart !== undefined && workflowRunId && workflowCardCache.cards.get(workflowRunId)?.startedAtMs !== resumedStart) {
      workflowCardCache.cards.delete(workflowRunId)
    }
  }, [workflowCardCache, canResolveWorkflowReceipt, workflowCallKey, workflowRunId, workflowStartedAt, terminalWorkflowRun, resumedStart, threadId])
  const completeHistoryStart = historyWindowGap ? historyGapMessageIndex ?? Infinity : 0
  const requestedCards = useMemo(() => archivedWorkflowCardRequests(workflowCards?.cards, workflowSites,
    completeHistoryStart, workflowRunId, workflowCardCache?.cards),
    [workflowCards, workflowSites, completeHistoryStart, workflowRunId, workflowCardCache])
  const stableRequests = useShallow((requests: Map<string, string>) => requests)(requestedCards)
  const archiveRequests = useMemo(() => Array.from(stableRequests), [stableRequests])
  const archiveReads = useMemo(() => new Map<string, Promise<ArchivedWorkflowCard | undefined>>(),
    [threadId, workspacePath, showCompactWorkflows])
  const [archive, setArchive] = useState<{
    scope: typeof archiveReads
    cards: ReadonlyMap<string, ArchivedWorkflowCard>
  } | null>(null)
  const [archiveRevision, setArchiveRevision] = useState(0)
  const loadArchiveCards = useCallback((missing: [string, string][], afterOverview = false) => {
    const attempts: Record<string, WorkflowCardAttempt> = {}
    for (const [id, key] of missing) {
      const [, , attempt] = JSON.parse(key) as [string, string, WorkflowCardAttempt | null]
      if (attempt) attempts[id] = attempt
    }
    const batch = window.api.workflows.archivedCards(threadId, missing.map(([id]) => id), attempts, afterOverview)
    for (const [id, attempt] of missing) {
      const request = batch.then(cards => cards.find(card => card.runId === id)).catch(() => {
        if (archiveReads.get(attempt) === request) archiveReads.delete(attempt)
        return undefined
      })
      archiveReads.set(attempt, request)
    }
  }, [archiveReads, threadId])
  useEffect(() => {
    if (!visible || deferWorkflowCardReads || !stableRequests.size || !window.api.workflows?.archivedCards) return
    let active = true
    const refreshCard = async (event: Event) => {
      const { threadId: owner, runId } = (event as CustomEvent<{ threadId: string; runId: string }>).detail
      if (owner !== threadId) return
      const attempt = stableRequests.get(runId)
      if (!attempt) return
      const pending = archiveReads.get(attempt)
      if (await pending || !active) return
      const current = archiveReads.get(attempt)
      if (current && current !== pending) return
      loadArchiveCards([[runId, attempt]], true)
      setArchiveRevision(revision => revision + 1)
    }
    window.addEventListener(workflowOverviewLoaded, refreshCard)
    return () => {
      active = false
      window.removeEventListener(workflowOverviewLoaded, refreshCard)
    }
  }, [archiveReads, stableRequests, threadId, visible, deferWorkflowCardReads, loadArchiveCards])
  useEffect(() => {
    for (const key of archiveReads.keys()) {
      if (!archiveRequests.some(([, attempt]) => attempt === key)) archiveReads.delete(key)
    }
    if (!archiveRequests.length) {
      setArchive(null)
      return
    }
    if (!visible || deferWorkflowCardReads || !window.api.workflows?.archivedCards) return
    let active = true
    const missing = archiveRequests.filter(([, attempt]) => !archiveReads.has(attempt))
    if (missing.length) loadArchiveCards(missing)
    void Promise.all(archiveRequests.map(([, attempt]) => archiveReads.get(attempt))).then(results => {
      if (!active) return
      const cards = new Map<string, ArchivedWorkflowCard>()
      results.forEach((card, index) => { if (card) cards.set(archiveRequests[index][1], card) })
      setArchive({ scope: archiveReads, cards })
    })
    return () => { active = false }
  }, [archiveRequests, archiveReads, visible, deferWorkflowCardReads, archiveRevision, loadArchiveCards])
  const visibleArchiveCards = useMemo(() => {
    if (archive?.scope !== archiveReads) return undefined
    return new Map(archiveRequests.flatMap(([id, attempt]) => {
      const card = archive.cards.get(attempt)
      return card ? [[id, card] as const] : []
    }))
  }, [archive, archiveReads, archiveRequests])
  const renderedIndexes = compactProjection?.visibleMessageIndexes ?? visibleMessageIndexes
  const historyGapBeforeRenderedMessageId = useMemo(() => {
    if (renderedIndexes === visibleMessageIndexes) return historyGapBeforeVisibleMessageId
    if (historyGapMessageIndex === undefined) return null
    const visibleBoundaryIndex = renderedIndexes.find((index) => index >= historyGapMessageIndex)
    return visibleBoundaryIndex === undefined
      ? null
      : (displayMessages[visibleBoundaryIndex]?.id ?? null)
  }, [displayMessages, displayMessagesStructureVersion, historyGapMessageIndex, renderedIndexes, visibleMessageIndexes, historyGapBeforeVisibleMessageId])
  const compactSearchGroup = compactSearchCall && compactProjection?.groupByToolKey.get(compactSearchCall)
  const compactSearchMessageIndex = compactSearch && displayMessageProjection.indexById.get(compactSearch.messageId)
  const revealedHistoryKey = compactSearch &&
    (compactSearchCall || (typeof compactSearchMessageIndex === "number" &&
      !compactProjection?.rows.get(compactSearchMessageIndex)?.finalBody))
    ? compactProjection?.historyByMessageId.get(compactSearch.messageId) : undefined
  const toggleToolHistory = useCallback((key: string, open: boolean, messageId: string) => {
    compactReading?.setHistoryOpen(key, open, messageId)
    if (!open && revealedHistoryKey === key && compactSearchVersion !== undefined) {
      setDismissedCompactSearch({ version: compactSearchVersion, scope: "history" })
    }
  }, [compactReading, compactSearchVersion, revealedHistoryKey])
  const dismissCompactSearchGroup = useCallback(() => {
    if (compactSearchVersion !== undefined) {
      setDismissedCompactSearch({ version: compactSearchVersion, scope: "group" })
    }
  }, [compactSearchVersion])
  const getRenderedOwner = useCallback((id: string) => {
    const canonical = replayAliases.get(id) ?? id
    return compactSearchGroup && compactSearch?.messageId === canonical
      ? compactProjection?.ownerByGroupKey.get(compactSearchGroup)
      : compactProjection?.ownerByMessageId.get(canonical)
  }, [compactProjection, compactSearchGroup, compactSearch?.messageId, replayAliases])
  const getRenderedIndex = useCallback((id: string): number | undefined => {
    if (!compactProjection) return visibleMessageIndexById.get(id)
    const owner = getRenderedOwner(id)
    // Only navigation requests a virtual offset. Streaming edits need no new index map.
    return owner === undefined ? undefined : renderedIndexes.indexOf(owner)
  }, [compactProjection, getRenderedOwner, renderedIndexes, visibleMessageIndexById])
  const getRenderedIndexRef = useRef(getRenderedIndex)
  useLayoutEffect(() => {
    getRenderedIndexRef.current = getRenderedIndex
  }, [getRenderedIndex])

  useLayoutEffect(() => {
    if (surface !== "default" || !visible || !scrollParent ||
        chatScrollUiState.mode !== "detached" || typeof ResizeObserver === "undefined") return
    const readingAnchor = trackChatWidthAnchor(
      scrollParent,
      () => chatScrollStateRef.current?.mode === "detached" &&
        !scrollbarUserIntentActiveRef.current &&
        !pendingChatSessionAnchorRef.current &&
        !pendingDurableHistoryAnchorRef.current &&
        !pendingDurableSearchRevealIdRef.current,
      (messageId) => {
        const index = getRenderedIndexRef.current(messageId)
        if (index !== undefined) virtuosoRef.current?.scrollToIndex({ index, align: "start", behavior: "auto" })
      },
      compactEnabled
    )
    cancelWidthAnchorRef.current = readingAnchor.cancel
    return () => {
      cancelWidthAnchorRef.current = undefined
      readingAnchor.disconnect()
    }
  }, [chatScrollUiState.mode, compactEnabled, scrollParent, surface, threadId, visible])
  const getRenderedId = useCallback((id: string): string => {
    const owner = getRenderedOwner(id)
    return owner === undefined ? replayAliases.get(id) ?? id : displayMessages[owner].id
  }, [displayMessages, getRenderedOwner, replayAliases])
  const [releasedHistoryRevealRevision, setReleasedHistoryRevealRevision] = useState(0)
  const isMessageVirtualizationEnabled = shouldVirtualizeChatMessageList(
    renderedIndexes.length
  )
  lastVisibleMessageIndexRef.current = renderedIndexes.length - 1
  messageVirtualizationEnabledRef.current = isMessageVirtualizationEnabled
  useEffect(() => {
    pendingDurableHistoryAnchorRef.current = null
  }, [threadId])

  const getCompactDisclosureDistance = useCallback((): number | null => {
    const disclosure = compactDisclosureRef.current
    if (!disclosure) return null
    const { viewport, row, group } = disclosure
    if (!row.isConnected || (group && !group.isConnected) ||
        viewport.clientHeight !== disclosure.viewportHeight || viewport.clientWidth !== disclosure.viewportWidth) {
      compactDisclosureRef.current = null
      return null
    }
    const direction = disclosure.opening ? 1 : -1
    const rowChanged = direction * (row.offsetHeight - disclosure.rowHeight) > 0
    const countDelta = disclosure.lastRowIndex === undefined ? 0
      : lastVisibleMessageIndexRef.current - disclosure.lastRowIndex
    const changed = group
      ? rowChanged && direction * (group.offsetHeight - disclosure.groupHeight) > 0
      : rowChanged || direction * countDelta > 0
    return changed ? viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight : null
  }, [])

  const scheduleBottomScrollEffect = useCallback(
    (effect: ChatScrollEffect): void => {
      pendingBottomScrollEffectRef.current = mergeChatScrollEffects(
        pendingBottomScrollEffectRef.current,
        effect
      )
      if (bottomScrollFrameRef.current !== null) return

      const run = (): void => {
        bottomScrollFrameRef.current = null
        const pending = pendingBottomScrollEffectRef.current
        pendingBottomScrollEffectRef.current = null
        const state = chatScrollStateRef.current
        if (!pending || !state || pending.generation !== state.generation) return
        if (pending.reason === "content-grown" && getCompactDisclosureDistance() !== null) {
          applyChatScrollEvent({ type: "PROGRAMMATIC_SCROLL_END", generation: pending.generation })
          return
        }

        const viewport = getViewport()
        const lastVisibleIndex = lastVisibleMessageIndexRef.current
        if (!viewport || lastVisibleIndex < 0) {
          applyChatScrollEvent({
            type:
              pending.reason === "content-appended" || pending.reason === "content-grown"
                ? "PROGRAMMATIC_SCROLL_END"
                : "SCROLL_TO_BOTTOM_FAILED",
            generation: pending.generation
          })
          return
        }

        const longSettle =
          pending.reason === "initial-position" ||
          pending.reason === "return-to-bottom" ||
          pending.reason === "restore-complete"
        const settleKey = `${pending.generation}:${pending.reason}`
        if (bottomSettleEffectKeyRef.current !== settleKey) {
          bottomSettleEffectKeyRef.current = settleKey
          bottomSettleAttemptRef.current = 0
        }
        const virtualized = Boolean(messageVirtualizationEnabledRef.current && virtuosoRef.current)
        // Bot rows can appear after hidden reasoning/tool shells. Follow their measured
        // viewport directly; priming the estimated last item first briefly scrolls backwards.
        const writer =
          surface === "bot" && pending.reason === "content-appended"
            ? "viewport"
            : resolveChatBottomScrollWriter(
                virtualized,
                pending.reason,
                bottomSettleAttemptRef.current
              )

        if (writer === "virtual-index" && virtuosoRef.current) {
          virtuosoRef.current.scrollToIndex({
            index: lastVisibleIndex,
            align: "end",
            behavior: "auto"
          })
        } else {
          // The viewport write includes Virtuoso's measured footer (queued rows, approvals, and
          // user-input cards). It deliberately runs on a different frame from virtual tail priming.
          const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
          if (Math.abs(viewport.scrollTop - bottom) > 1) {
            viewport.scrollTo({ top: bottom, behavior: "auto" })
          }
        }

        const distanceToBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
        // A virtual-index write only guarantees that the final message is mounted. The Virtuoso
        // footer sits after that item, so confirm only after the next-frame viewport phase has had
        // a chance to include the measured footer as well.
        if (writer === "viewport" && distanceToBottom <= CHAT_AT_BOTTOM_THRESHOLD_PX) {
          bottomSettleAttemptRef.current = 0
          bottomSettleEffectKeyRef.current = ""
          applyChatScrollEvent({
            type: "BOTTOM_CONFIRMED",
            generation: pending.generation
          })
          return
        }

        const settleLimit = longSettle
          ? CHAT_BOTTOM_SETTLE_MAX_FRAMES
          : CHAT_FOLLOW_SETTLE_MAX_FRAMES
        if (bottomSettleAttemptRef.current < settleLimit) {
          bottomSettleAttemptRef.current += 1
          pendingBottomScrollEffectRef.current = mergeChatScrollEffects(
            pendingBottomScrollEffectRef.current,
            pending
          )
          bottomScrollFrameRef.current = window.requestAnimationFrame(run)
          return
        }

        bottomSettleAttemptRef.current = 0
        bottomSettleEffectKeyRef.current = ""
        applyChatScrollEvent({
          type: longSettle ? "SCROLL_TO_BOTTOM_FAILED" : "PROGRAMMATIC_SCROLL_END",
          generation: pending.generation
        })
      }

      bottomScrollFrameRef.current = window.requestAnimationFrame(run)
    },
    [applyChatScrollEvent, getCompactDisclosureDistance, getViewport, surface]
  )

  const runChatScrollTransition = useCallback(
    (transition: ChatScrollTransition): ChatScrollState => {
      if (transition.state.mode === "restoring" || isChatScrollDetached(transition.state)) {
        pendingBottomScrollEffectRef.current = null
        if (bottomScrollFrameRef.current !== null) {
          window.cancelAnimationFrame(bottomScrollFrameRef.current)
          bottomScrollFrameRef.current = null
        }
      }
      for (const effect of transition.effects) scheduleBottomScrollEffect(effect)
      return transition.state
    },
    [scheduleBottomScrollEffect]
  )

  const dispatchChatScrollEvent = useCallback(
    (event: ChatScrollEvent): ChatScrollState => {
      if (event.type === "USER_DETACH" || event.type === "RETURN_TO_BOTTOM" ||
          event.type === "RESTORE_BEGIN" ||
          (event.type === "BOTTOM_CONFIRMED" && detachedByCompactDisclosureRef.current)) {
        compactDisclosureRef.current = null
        detachedByCompactDisclosureRef.current = false
      }
      let nextState = runChatScrollTransition(applyChatScrollEvent(event))
      // A real user gesture during page-anchor restoration owns the viewport. Cancel the restore
      // session immediately so its next animation frame cannot pull the reader back to the old
      // anchor after wheel/touch/keyboard navigation.
      if (event.type === "USER_DETACH" && pendingDurableHistoryAnchorRef.current) {
        pendingDurableHistoryAnchorRef.current = null
        nextState = runChatScrollTransition(
          applyChatScrollEvent({ type: "RESTORE_END", generation: nextState.generation })
        )
      }
      return nextState
    },
    [applyChatScrollEvent, runChatScrollTransition]
  )

  const waitForTranscriptCommit = useCallback(
    (): Promise<void> =>
      new Promise((resolve) => {
        window.requestAnimationFrame(() => resolve())
      }),
    []
  )
  const consumedSearchNavigation = useRef<number | null>(null)
  const [consumedSearchNavigationId, setConsumedSearchNavigationId] = useState<number | null>(null)
  const historyNavigationAttempt = useRef<number | null>(null)
  const cancelActiveSearchNavigation = useCallback(() => {
    const command = useThreadSearch.getState().navigation
    if (command?.result.threadId === threadId) finishThreadSearchNavigation(command.id)
  }, [threadId])

  const hasTargetedHistoryWindow = historyPageWindows.some((window) =>
    window.reloadCursor && "targetMessageId" in window.reloadCursor)
  const scrollToConversationBottom = useCallback((): void => {
    cancelActiveSearchNavigation()
    const revealGeneration = durableMessageWindowGenerationRef.current + 1
    durableMessageWindowGenerationRef.current = revealGeneration
    setPendingDurableRevealMessageId(null)
    cancelMessageWindowLoad()
    clearPendingChatSessionAnchor()
    // Persist the user's intent before waiting for disk. If the chat unmounts while the latest
    // page is loading (for example, a file tab opens), cleanup must save `following`, not the
    // detached state that existed before the click.
    dispatchChatScrollEvent({ type: "RETURN_TO_BOTTOM" })

    void (async () => {
      if (historyWindowGap || historyPageLoading || hasTargetedHistoryWindow) {
        const restored = await restoreLatestMessageWindow()
        if (
          !chatViewMountedRef.current ||
          durableMessageWindowGenerationRef.current !== revealGeneration
        ) {
          return
        }
        if (!restored) {
          toast.error("恢复最新消息失败，请稍后重试")
          return
        }
        await waitForTranscriptCommit()
      }
      if (
        !chatViewMountedRef.current ||
        durableMessageWindowGenerationRef.current !== revealGeneration
      ) {
        return
      }
      dispatchChatScrollEvent({ type: "RETURN_TO_BOTTOM" })
    })()
  }, [
    cancelActiveSearchNavigation,
    cancelMessageWindowLoad,
    clearPendingChatSessionAnchor,
    dispatchChatScrollEvent,
    hasTargetedHistoryWindow,
    historyPageLoading,
    historyWindowGap,
    restoreLatestMessageWindow,
    setPendingDurableRevealMessageId,
    threadId,
    waitForTranscriptCommit
  ])

  useLayoutEffect(() => {
    chatViewMountedRef.current = true
    const sessionLease = chatScrollSessionLeaseRef.current
    return () => {
      chatViewMountedRef.current = false
      durableMessageWindowGenerationRef.current += 1
      const consumed = consumedSearchNavigation.current
      if (consumed !== null && isCurrentThreadSearchNavigation(consumed)) {
        finishThreadSearchNavigation(consumed)
        cancelMessageWindowLoad()
      } else if (pendingChatSessionAnchorRef.current?.loadingWindow) {
        cancelMessageWindowLoad()
      }
      const state = chatScrollStateRef.current
      if (state?.threadId === threadId) {
        const viewport = getViewport()
        let anchor: ChatScrollSessionAnchor | null = null
        // A durable reveal that is still loading owns the remount destination. Saving the old
        // viewport anchor here would race it and pull the reopened chat back to stale content.
        if (isChatScrollDetached(state) && !pendingDurableSearchRevealIdRef.current) {
          const pendingAnchor = pendingChatSessionAnchorRef.current
          if (pendingAnchor?.threadId === threadId) {
            anchor = {
              messageId: pendingAnchor.messageId,
              offsetFromViewportTop: pendingAnchor.offsetFromViewportTop
            }
          } else if (viewport) {
            const viewportTop = viewport.getBoundingClientRect().top
            let closestDistance = Number.POSITIVE_INFINITY
            for (const candidate of viewport.querySelectorAll<HTMLElement>("[data-chat-message-id]")) {
              const messageId = candidate.dataset.chatMessageId
              if (!messageId) continue
              const offsetFromViewportTop = candidate.getBoundingClientRect().top - viewportTop
              const distance = Math.abs(offsetFromViewportTop)
              if (distance >= closestDistance) continue
              closestDistance = distance
              anchor = { messageId, offsetFromViewportTop }
            }
          }
        }
        chatScrollSessionStore.save(sessionLease, {
          state,
          anchor,
          contentSnapshot: chatContentSnapshotRef.current
        })
      }
      pendingBottomScrollEffectRef.current = null
      if (bottomScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(bottomScrollFrameRef.current)
        bottomScrollFrameRef.current = null
      }
    }
  }, [cancelMessageWindowLoad, chatScrollSessionStore, getViewport, threadId])
  // Sample the old viewport before the floating composer cleanup changes its layout.
  useFloatingChatLayout(chatRootRef, threadId, adjustTextareaHeight)
  const searchDurableMessages = useCallback(
    (query: string, options: DurableChatSearchOptions): Promise<DurableChatSearchPage> => {
      return window.api.threads.searchMessages(threadId, query, {
        ...options,
        bodyOnly: searchBodyOnly
      })
    },
    [threadId, searchBodyOnly]
  )
  const navigationReady =
    !historyLoading &&
    !historyRestorationPending &&
    historyConversationPresence !== "unknown" &&
    Boolean(scrollParent)
  const externalNavigation: DurableSearchNavigation | undefined =
    navigation?.result.navigation === "exact" &&
    (consumedSearchNavigationId === navigation.id || (navigationReady && !historyRestorationFailed))
    ? { ...navigation, target: navigation.result.target } : undefined
  const confirmedProjectTargetAccess = useRef<number | null>(null)
  useEffect(() => {
    if (!navigation) return
    const isNewAttempt = historyNavigationAttempt.current !== navigation.id
    historyNavigationAttempt.current = navigation.id
    if (
      navigation.result.navigation === "exact" && historyRestorationFailed &&
      !historyRestorationPending
    ) {
      if (isNewAttempt) retryHistoryRestoration()
      else finishThreadSearchNavigation(navigation.id, "无法恢复会话历史，请重新搜索")
      return
    }
    if (!navigationReady) return
    if (navigation.result.navigation === "threadOnly") {
      chatRootRef.current?.querySelector<HTMLElement>("textarea")?.focus()
      finishThreadSearchNavigation(navigation.id)
    }
  }, [navigation, navigationReady, historyRestorationFailed, historyRestorationPending, retryHistoryRestoration])

  const revealDurableMessage = useCallback(
    async (
      match: Pick<DurableChatSearchMatch, "messageId" | "ordinal" | "externalNavigation">,
      withWorkReference = false
    ): Promise<string | void> => {
      const request = match.externalNavigation
      if (request) {
        if (!isCurrentThreadSearchNavigation(request.id)) throw new Error("Search navigation superseded")
        consumedSearchNavigation.current = request.id
        setConsumedSearchNavigationId(request.id)
      }
      if (!request && !shouldHydrateDurableSearchMatch(match.messageId, visibleMessageIndexById)) {
        // The overlay's common reveal path mounts/centers this resident virtual row immediately.
        return
      }
      const revealGeneration = durableMessageWindowGenerationRef.current + 1
      durableMessageWindowGenerationRef.current = revealGeneration
      const startReveal = (id: string) => {
        clearPendingChatSessionAnchor()
        setPendingDurableRevealMessageId(id)
        dispatchChatScrollEvent({ type: "USER_DETACH", source: "user-input" })
        pendingBottomScrollEffectRef.current = null
        if (bottomScrollFrameRef.current !== null) {
          cancelAnimationFrame(bottomScrollFrameRef.current)
          bottomScrollFrameRef.current = null
        }
      }
      // A missing source should leave the quoted task and scroll position alone.
      if (!withWorkReference) startReveal(match.messageId)
      const loaded = await loadMessageWindowAround(match, request ? async (residentMessageIds) => {
        const resolved = await window.api.threads.searchTargetWindow({
          ...request.result, target: request.target, navigationTicketId: request.navigationTicketId, residentMessageIds
        })
        if (!chatViewMountedRef.current ||
            durableMessageWindowGenerationRef.current !== revealGeneration ||
            !isCurrentThreadSearchNavigation(request.id)) return null
        if (resolved.status === "projectBecameUnavailable") {
          request.onProjectAccessResolved?.(false)
          finishThreadSearchNavigation(request.id, "项目状态已变化，当前会话只读，请重新搜索定位。")
          return null
        }
        if (resolved.status !== "resolved") return null
        if (request.onProjectAccessResolved) confirmedProjectTargetAccess.current = request.id
        return resolved
      } : undefined, withWorkReference ? startReveal : setPendingDurableRevealMessageId)
      if (
        !chatViewMountedRef.current ||
        durableMessageWindowGenerationRef.current !== revealGeneration
      ) {
        throw new Error("Durable chat reveal was superseded")
      }
      if (!loaded) {
        setPendingDurableRevealMessageId(null)
        throw new Error("Unable to hydrate durable chat search result")
      }
      await waitForTranscriptCommit()
      return loaded
    },
    [
      clearPendingChatSessionAnchor,
      dispatchChatScrollEvent,
      loadMessageWindowAround,
      setPendingDurableRevealMessageId,
      visibleMessageIndexById,
      waitForTranscriptCommit
    ]
  )

  useEffect(() => {
    // Browsing welcome skills must not opt the first conversation turn out of following.
    if (!scrollParent || !trackTranscriptScroll || browsingWelcome) return
    lastObservedScrollTopRef.current = scrollParent.scrollTop

    const confirmOrDetachFromScroll = (): void => {
      const previousTop = lastObservedScrollTopRef.current
      const nextTop = scrollParent.scrollTop
      const distanceToBottom = scrollParent.scrollHeight - nextTop - scrollParent.clientHeight
      lastObservedScrollTopRef.current = nextTop

      const state = chatScrollStateRef.current
      if (!state) return
      const now = performance.now()
      const event = resolveChatViewportScrollEvent({
        distanceToBottom,
        movementDelta: nextTop - previousTop,
        atBottomThreshold: CHAT_AT_BOTTOM_THRESHOLD_PX,
        detached: isChatScrollDetached(state),
        upwardIntentActive: now <= upwardUserScrollIntentUntilRef.current,
        downwardIntentActive: now <= downwardUserScrollIntentUntilRef.current,
        scrollbarPointerActive: scrollbarUserIntentActiveRef.current
      })
      if (!event) return
      if (event.type === "USER_DETACH") upwardUserScrollIntentUntilRef.current = 0
      dispatchChatScrollEvent(event)
    }
    const cancelPendingHistoryAnchorFromUserGesture = (): void => {
      clearPendingChatSessionAnchor()
      cancelWidthAnchorRef.current?.()
      cancelActiveSearchNavigation()
      invalidateDurableMessageReveal()
      const anchor = pendingDurableHistoryAnchorRef.current
      if (!anchor) return
      dispatchChatScrollEvent({
        type: "USER_DETACH",
        source: "user-input",
        generation: anchor.generation
      })
    }
    const detachFromExplicitWheel = (event: WheelEvent): void => {
      if (event.deltaY < 0) {
        downwardUserScrollIntentUntilRef.current = 0
        upwardUserScrollIntentUntilRef.current =
          performance.now() + CHAT_USER_SCROLL_INTENT_WINDOW_MS
        cancelPendingHistoryAnchorFromUserGesture()
      } else if (event.deltaY > 0) {
        upwardUserScrollIntentUntilRef.current = 0
        downwardUserScrollIntentUntilRef.current =
          performance.now() + CHAT_USER_SCROLL_INTENT_WINDOW_MS
        cancelPendingHistoryAnchorFromUserGesture()
      }
    }
    const scrollRoot = scrollRef.current
    const detachFromScrollbarPointer = (event: PointerEvent): void => {
      if (
        event
          .composedPath()
          .some(
            (target) =>
              target instanceof HTMLElement && target.hasAttribute("data-scroll-area-scrollbar")
          )
      ) {
        scrollbarUserIntentActiveRef.current = true
        cancelPendingHistoryAnchorFromUserGesture()
        dispatchChatScrollEvent({ type: "USER_DETACH", source: "user-input" })
      }
    }
    const cancelScrollbarPointerIntent = (): void => {
      scrollbarUserIntentActiveRef.current = false
    }
    const finishScrollbarPointerIntent = (): void => {
      if (!scrollbarUserIntentActiveRef.current) return
      scrollbarUserIntentActiveRef.current = false
      lastObservedScrollTopRef.current = scrollParent.scrollTop
      const distanceToBottom =
        scrollParent.scrollHeight - scrollParent.scrollTop - scrollParent.clientHeight
      if (distanceToBottom <= CHAT_AT_BOTTOM_THRESHOLD_PX) {
        dispatchChatScrollEvent({ type: "BOTTOM_CONFIRMED" })
      }
    }
    let lastTouchY: number | null = null
    const rememberTouchPosition = (event: TouchEvent): void => {
      lastTouchY = event.touches[0]?.clientY ?? null
    }
    const detachFromTouchScroll = (event: TouchEvent): void => {
      const nextTouchY = event.touches[0]?.clientY ?? null
      if (lastTouchY !== null && nextTouchY !== null && nextTouchY > lastTouchY + 1) {
        downwardUserScrollIntentUntilRef.current = 0
        upwardUserScrollIntentUntilRef.current =
          performance.now() + CHAT_USER_SCROLL_INTENT_WINDOW_MS
        cancelPendingHistoryAnchorFromUserGesture()
      } else if (lastTouchY !== null && nextTouchY !== null && nextTouchY < lastTouchY - 1) {
        upwardUserScrollIntentUntilRef.current = 0
        downwardUserScrollIntentUntilRef.current =
          performance.now() + CHAT_USER_SCROLL_INTENT_WINDOW_MS
        cancelPendingHistoryAnchorFromUserGesture()
      }
      lastTouchY = nextTouchY
    }
    const detachFromKeyboardScroll = (event: KeyboardEvent): void => {
      // The listener sees composer keystrokes too. Check for scroll intent before reading layout.
      const movesUp =
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey)
      const movesDown =
        event.key === "ArrowDown" ||
        event.key === "PageDown" ||
        event.key === "End" ||
        (event.key === " " && !event.shiftKey)
      if (!movesUp && !movesDown) return
      const target = event.target
      if (event.key === " " && target instanceof Element && target.closest("button")) return
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return
      }
      if (useAppStore.getState().showCustomizeView) return
      const root = chatRootRef.current
      if (!root || root.offsetParent === null) return
      if (
        !root.contains(document.activeElement) &&
        document.activeElement !== document.body
      ) {
        return
      }
      if (movesUp) {
        downwardUserScrollIntentUntilRef.current = 0
        upwardUserScrollIntentUntilRef.current =
          performance.now() + CHAT_USER_SCROLL_INTENT_WINDOW_MS
        cancelPendingHistoryAnchorFromUserGesture()
      } else {
        upwardUserScrollIntentUntilRef.current = 0
        downwardUserScrollIntentUntilRef.current =
          performance.now() + CHAT_USER_SCROLL_INTENT_WINDOW_MS
        cancelPendingHistoryAnchorFromUserGesture()
      }
    }

    scrollParent.addEventListener("scroll", confirmOrDetachFromScroll, { passive: true })
    scrollParent.addEventListener("wheel", detachFromExplicitWheel, { passive: true })
    scrollRoot?.addEventListener("pointerdown", detachFromScrollbarPointer, {
      capture: true,
      passive: true
    })
    scrollParent.addEventListener("touchstart", rememberTouchPosition, { passive: true })
    scrollParent.addEventListener("touchmove", detachFromTouchScroll, { passive: true })
    window.addEventListener("keydown", detachFromKeyboardScroll, true)
    window.addEventListener("pointerup", finishScrollbarPointerIntent, true)
    window.addEventListener("pointercancel", cancelScrollbarPointerIntent, true)
    window.addEventListener("blur", cancelScrollbarPointerIntent)
    confirmOrDetachFromScroll()
    return () => {
      scrollParent.removeEventListener("scroll", confirmOrDetachFromScroll)
      scrollParent.removeEventListener("wheel", detachFromExplicitWheel)
      scrollRoot?.removeEventListener("pointerdown", detachFromScrollbarPointer, true)
      scrollParent.removeEventListener("touchstart", rememberTouchPosition)
      scrollParent.removeEventListener("touchmove", detachFromTouchScroll)
      window.removeEventListener("keydown", detachFromKeyboardScroll, true)
      window.removeEventListener("pointerup", finishScrollbarPointerIntent, true)
      window.removeEventListener("pointercancel", cancelScrollbarPointerIntent, true)
      window.removeEventListener("blur", cancelScrollbarPointerIntent)
    }
  }, [browsingWelcome, cancelActiveSearchNavigation, clearPendingChatSessionAnchor, dispatchChatScrollEvent,
    invalidateDurableMessageReveal, scrollParent, trackTranscriptScroll])

  const scrollToMessageById = useCallback(
    (messageId: string, behavior?: "smooth" | "auto"): void => {
      const index = getRenderedIndex(messageId)
      if (index === undefined) return
      cancelWidthAnchorRef.current?.(true)
      cancelActiveSearchNavigation()
      invalidateDurableMessageReveal()
      dispatchChatScrollEvent({ type: "USER_DETACH", source: "user-input" })
      const targetElement = contentMessageRefs.current.get(getRenderedId(messageId))
      const viewport = getViewport()
      const topInset = chatScrollInsets(viewport).top
      if (targetElement && viewport) {
        const viewportRect = viewport.getBoundingClientRect()
        const targetRect = targetElement.getBoundingClientRect()
        viewport.scrollTo({
          top: Math.max(0, viewport.scrollTop + targetRect.top - viewportRect.top - topInset - 8),
          behavior: behavior ?? "smooth"
        })
        return
      }
      virtuosoRef.current?.scrollToIndex({ index, align: "start", behavior: behavior ?? "auto", offset: -topInset })
    },
    [cancelActiveSearchNavigation, dispatchChatScrollEvent, getViewport, invalidateDurableMessageReveal, getRenderedId, getRenderedIndex]
  )
  const revealMessage = useCallback(
    (messageId: string): void => {
      const index = getRenderedIndex(messageId)
      if (index === undefined) return
      cancelWidthAnchorRef.current?.(true)
      if (pendingDurableSearchRevealIdRef.current !== messageId) {
        invalidateDurableMessageReveal()
        dispatchChatScrollEvent({ type: "USER_DETACH", source: "user-input" })
      }
      const targetElement = contentMessageRefs.current.get(getRenderedId(messageId))
      if (targetElement?.isConnected) return
      virtuosoRef.current?.scrollToIndex({ index, align: "center", behavior: "auto" })
    },
    [dispatchChatScrollEvent, invalidateDurableMessageReveal, getRenderedId, getRenderedIndex]
  )
  const handledCompactSearchRevealRef = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    if (compactSearch?.navigationVersion === undefined) {
      handledCompactSearchRevealRef.current = undefined
      return
    }
    if (handledCompactSearchRevealRef.current === compactSearch.navigationVersion) return
    const list = virtuosoRef.current
    const index = getRenderedIndex(compactSearch.messageId)
    if (!list || index === undefined || index < 0) return
    handledCompactSearchRevealRef.current = compactSearch.navigationVersion
    // The overlay's first seek can still use the source row. A mixed row may
    // stay mounted while the row containing its grouped tool is offscreen.
    const ownerId = getRenderedId(compactSearch.messageId)
    if (!contentMessageRefs.current.get(ownerId)?.isConnected) {
      list.scrollToIndex({ index, align: "center", behavior: "auto" })
    }
  }, [compactSearch, compactSearchGroup, getRenderedId, getRenderedIndex, scrollParent])
  const replySelection = useRef(0)
  const cancelBotReply = useCallback(() => {
    replySelection.current++
    setDraftBotReplyTo(null)
    ;(botInputRef.current ?? inputRef.current)?.focus()
  }, [setDraftBotReplyTo])
  const revealSourceBody = useCallback((messageId: string): boolean => {
    if (!compactProjection || !compactReading) return false
    const id = resolveDisplayMessageId(messageId)
    const index = displayMessageProjection.indexById.get(id)
    return index !== undefined && compactReading.revealMessageBody(compactProjection, id, index)
  }, [compactProjection, compactReading, displayMessageProjection.indexById, resolveDisplayMessageId])
  const sourceNavigationRef = useRef({ revealSourceBody, scrollToMessageById })
  useLayoutEffect(() => {
    sourceNavigationRef.current = { revealSourceBody, scrollToMessageById }
  }, [revealSourceBody, scrollToMessageById])
  const jumpToBotReply = useCallback(
    (reply: Pick<BotMessageReply, "id" | "ordinal">, withWorkReference = false) => {
      invalidateDurableMessageReveal()
      const revealed = revealDurableMessage({ messageId: reply.id, ordinal: reply.ordinal }, withWorkReference)
      const generation = durableMessageWindowGenerationRef.current
      void revealed
        .then(async (loaded) => {
          // Hydration commits the transcript first; let Virtuoso commit its new item offsets.
          await waitForTranscriptCommit()
          const isCurrent = () => chatViewMountedRef.current && generation === durableMessageWindowGenerationRef.current
          if (!isCurrent()) return
          const id = loaded ?? reply.id
          // A Bot history link can target progress text inside a folded ordinary conversation.
          if (sourceNavigationRef.current.revealSourceBody(id)) await waitForTranscriptCommit()
          // Adding a task reference resizes the composer and can interrupt a smooth scroll.
          if (isCurrent()) sourceNavigationRef.current.scrollToMessageById(id, withWorkReference ? "auto" : undefined)
        })
        .catch((error) => {
          if (
            !withWorkReference && chatViewMountedRef.current &&
            generation === durableMessageWindowGenerationRef.current
          )
            toast.error(error instanceof Error ? error.message : "无法定位原消息")
        })
    },
    [invalidateDurableMessageReveal, revealDurableMessage, waitForTranscriptCommit]
  )
  const historySourceTarget = useChatSourceNavigation((state) => state.target)
  useEffect(() => {
    if (
      !historySourceTarget ||
      historySourceTarget.threadId !== threadId ||
      historyLoading ||
      !scrollParent
    )
      return
    useChatSourceNavigation.getState().clear()
    const { messageId, ordinal, withWorkReference } = historySourceTarget
    jumpToBotReply({ id: messageId, ordinal }, withWorkReference)
  }, [historySourceTarget, threadId, historyLoading, scrollParent, jumpToBotReply])
  const replyInComposer = !historyOnly && allowUserInputInReadOnly ? replySource?.replyInComposer : undefined
  const botReplyActions = useMemo(
    () =>
      surface !== "bot" || !replySource
        ? null
        : {
            canReply: Boolean(replyInComposer) || (!readOnly && !composerReadOnly),
            editReady: replySource.editReady,
            quoteFor: replySource.quoteFor,
            workTopicFor: replySource.workTopicFor,
            setDraftReply: (reply) => {
              if (managedTurnRef.current?.composerReadOnlyReason) return
              setDraftBotReplyTo(reply)
            },
            jump: jumpToBotReply,
            reply: (messageId: string) => {
              if (replyInComposer) return replyInComposer(messageId)
              if (readOnly || managedTurnRef.current?.composerReadOnlyReason) return
              const selection = ++replySelection.current
              void replySource
                .resolve(messageId)
                .then((reply) => {
                  if (
                    !chatViewMountedRef.current ||
                    selection !== replySelection.current ||
                    managedTurnRef.current?.composerReadOnlyReason
                  ) return
                  setDraftBotReplyTo(reply)
                  ;(botInputRef.current ?? inputRef.current)?.focus()
                })
                .catch((error) => {
                  if (chatViewMountedRef.current && selection === replySelection.current &&
                      !managedTurnRef.current?.composerReadOnlyReason)
                    toast.error(error instanceof Error ? error.message : "无法引用原消息")
                })
            }
          },
    [surface, replySource, replyInComposer, jumpToBotReply, readOnly, composerReadOnly, setDraftBotReplyTo]
  )
  const handleScrollToQuestion = useCallback((): void => {
    cancelWidthAnchorRef.current?.(true)
    cancelActiveSearchNavigation()
    invalidateDurableMessageReveal()
    dispatchChatScrollEvent({ type: "USER_DETACH", source: "user-input" })
  }, [cancelActiveSearchNavigation, dispatchChatScrollEvent, invalidateDurableMessageReveal])

  const handleInitialVirtualItemsRendered = useCallback((): void => {
    if (historyLoading) return
    dispatchChatScrollEvent({
      type: "DATA_READY",
      generation: chatScrollUiState.generation,
      messageCount: visibleMessageIndexes.length
    })
  }, [
    chatScrollUiState.generation,
    dispatchChatScrollEvent,
    historyLoading,
    visibleMessageIndexes.length
  ])

  const settleBotViewportBeforePaint = useCallback((): void => {
    const state = chatScrollStateRef.current
    if (
      surface !== "bot" ||
      !state ||
      state.generation !== chatScrollUiState.generation ||
      !shouldFollowChatOutput(state)
    )
      return
    const viewport = getViewport()
    if (!viewport) return
    const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    if (Math.abs(viewport.scrollTop - bottom) > 1) viewport.scrollTop = bottom
  }, [surface, chatScrollUiState.generation, getViewport])

  // Settle streamed-to-committed row replacements before the browser paints an
  // intermediate virtual height. Detached readers remain under the existing controller.
  useLayoutEffect(() => {
    settleBotViewportBeforePaint()
  }, [
    settleBotViewportBeforePaint,
    displayMessagesContentVersion,
    displayMessagesStructureVersion,
    visibleMessageIndexes,
    isLoading
  ])

  const handleCompactDisclosure = useCallback((messageId: string, opening: boolean, groupKey?: string) => {
    // A new click supersedes any close animation still settling.
    compactDisclosureRef.current = null
    const state = chatScrollStateRef.current
    if (state?.mode !== "following" &&
        !(state?.mode === "detached" && !opening && detachedByCompactDisclosureRef.current)) return
    const row = contentMessageRefs.current.get(messageId)
    const viewport = getViewport()
    if (!row || !viewport) return
    const group = groupKey === undefined
      ? null
      : row.querySelector<HTMLElement>(`[data-compact-group="${CSS.escape(groupKey)}"]`)
    if (groupKey !== undefined && !group) return
    compactDisclosureRef.current = {
      opening, row, rowHeight: row.offsetHeight, group, groupHeight: group?.offsetHeight ?? 0, viewport,
      lastRowIndex: group ? undefined : lastVisibleMessageIndexRef.current,
      viewportHeight: viewport.clientHeight,
      viewportWidth: viewport.clientWidth
    }
  }, [getViewport])
  useLayoutEffect(() => {
    compactDisclosureRef.current = null
    detachedByCompactDisclosureRef.current = false
    return () => { compactDisclosureRef.current = null }
  }, [threadId, compactEnabled])
  useLayoutEffect(() => {
    if (chatScrollStateRef.current?.mode === "following") compactDisclosureRef.current = null
  }, [displayMessagesContentVersion, displayMessagesStructureVersion, isLoading, pendingApproval, pendingUserInput])

  // Capped inner lists can change without resizing their transcript row. A
  // resize of an unrelated row or of the viewport must not change follow mode.
  const settleCompactDisclosure = useCallback((): boolean => {
    const distance = getCompactDisclosureDistance()
    if (distance === null) return false
    const disclosure = compactDisclosureRef.current
    if (!disclosure) return false
    const settle = (gap: number): boolean => {
      const mode = chatScrollStateRef.current?.mode
      if (disclosure.opening && gap > CHAT_AT_BOTTOM_THRESHOLD_PX && mode === "following") {
        dispatchChatScrollEvent({ type: "USER_DETACH", source: "user-input" })
        detachedByCompactDisclosureRef.current = true
        return true
      }
      if (!disclosure.opening && gap <= CHAT_AT_BOTTOM_THRESHOLD_PX && mode === "detached") {
        // Resume following, but keep this group’s remaining shrink frames
        // from being treated as new output while it animates through the threshold.
        if (disclosure.group) detachedByCompactDisclosureRef.current = false
        dispatchChatScrollEvent({ type: "BOTTOM_CONFIRMED" })
        return true
      }
      return false
    }
    if (settle(distance)) return true
    if (disclosure.group && (disclosure.opening || chatScrollStateRef.current?.mode !== "detached")) {
      // Keep measuring this disclosure through animated or asynchronously loaded content.
      // Future height changes must include a new change to this same element.
      disclosure.rowHeight = disclosure.row.offsetHeight
      disclosure.groupHeight = disclosure.group.offsetHeight
    } else if (!disclosure.settlingLayout) {
      // Virtuoso can publish the row or count change before the viewport clamps
      // scrollTop. Keep that measurement through the virtual list's next layout.
      disclosure.settlingLayout = true
      let previousHeight = -1
      let stableFrames = 0
      let remainingFrames = disclosure.group ? CHAT_BOTTOM_SETTLE_MAX_FRAMES : CHAT_FOLLOW_SETTLE_MAX_FRAMES
      const checkDisclosureLayout = () => {
        if (compactDisclosureRef.current !== disclosure) return
        const gap = getCompactDisclosureDistance()
        if (gap === null || settle(gap)) return
        const height = disclosure.viewport.scrollHeight
        stableFrames = height === previousHeight ? stableFrames + 1 : 0
        previousHeight = height
        if (stableFrames < CHAT_SESSION_ANCHOR_STABLE_FRAMES && --remainingFrames > 0) {
          requestAnimationFrame(checkDisclosureLayout)
        } else {
          compactDisclosureRef.current = null
        }
      }
      requestAnimationFrame(checkDisclosureLayout)
    }
    return true
  }, [dispatchChatScrollEvent, getCompactDisclosureDistance])

  const handleContentHeightChanged = useCallback((): void => {
    if (settleCompactDisclosure()) return
    const state = chatScrollStateRef.current
    if (
      visibleMessageIndexes.length === 0 ||
      !state ||
      state.generation !== chatScrollUiState.generation ||
      !shouldFollowChatOutput(state)
    ) {
      return
    }
    settleBotViewportBeforePaint()
    dispatchChatScrollEvent({
      type: "CONTENT_GROWN",
      generation: chatScrollUiState.generation
    })
  }, [
    chatScrollUiState.generation,
    dispatchChatScrollEvent,
    settleCompactDisclosure,
    settleBotViewportBeforePaint,
    visibleMessageIndexes.length
  ])

  const handleVirtualAtBottomStateChange = useCallback(
    (atBottom: boolean): void => {
      if (settleCompactDisclosure()) return
      const state = chatScrollStateRef.current
      // Virtuoso may report `true` when a row collapses or a late measurement shortens content.
      // That is layout, not proof that a detached reader intentionally returned to the bottom.
      // Manual downward scrolling is confirmed by the viewport scroll listener; the button changes
      // mode to following before its programmatic settle, so both intentional paths still work.
      if (atBottom && state && !isChatScrollDetached(state)) {
        dispatchChatScrollEvent({
          type: "BOTTOM_CONFIRMED",
          generation: chatScrollUiState.generation
        })
      }
    },
    [chatScrollUiState.generation, dispatchChatScrollEvent, settleCompactDisclosure]
  )

  useLayoutEffect(() => {
    const messageId = pendingDurableSearchRevealIdRef.current
    if (!messageId || historyPageLoading || !scrollParent) return
    const index = getRenderedIndex(messageId)
    if (index === undefined) return
    const visibleId = getRenderedId(messageId)
    // A replacement window has its own measurement cache. Keep the seek
    // alive across its first height measurements until the real row mounts.
    const deadline = performance.now() + 3_000
    let frame = 0
    let previousHeight = -1
    let previousTop = -1
    const seek = () => {
      if (pendingDurableSearchRevealIdRef.current !== messageId) return
      if (performance.now() >= deadline) {
        setPendingDurableRevealMessageId(null)
        return
      }
      const { scrollHeight, scrollTop } = scrollParent
      if (!contentMessageRefs.current.get(visibleId)?.isConnected &&
          (scrollHeight !== previousHeight || scrollTop !== previousTop)) {
        previousHeight = scrollHeight
        previousTop = scrollTop
        virtuosoRef.current?.scrollToIndex({ index, align: "center", behavior: "auto" })
      }
      frame = requestAnimationFrame(seek)
    }
    frame = requestAnimationFrame(seek)
    return () => cancelAnimationFrame(frame)
  }, [
    historyPageLoading,
    historyWindowRevision,
    releasedHistoryRevealRevision,
    getRenderedId,
    scrollParent,
    setPendingDurableRevealMessageId,
    getRenderedIndex
  ])

  useLayoutEffect(() => {
    const anchor = pendingChatSessionAnchorRef.current
    if (!anchor || anchor.threadId !== threadId || !scrollParent) return
    const restoringLayout = chatSessionAnchorPhase === "layout"
    if (historyLoading || historyPageLoading) {
      if (restoringChatSessionAnchor && historyRestorationFailed && !historyRestorationPending) {
        clearPendingChatSessionAnchor()
      }
      return
    }
    const displayMessageId = resolveDisplayMessageId(anchor.messageId)
    const displayId = getRenderedId(displayMessageId)
    const visibleIndex = getRenderedIndex(displayMessageId)
    if (visibleIndex === undefined || visibleIndex < 0) {
      // The first page can publish before the rest of transcript hydration. A
      // targeted window would take over that hydration's transcript update.
      if (restoringChatSessionAnchor && chatSessionAnchorPhase === "restoring" && historyRestorationPending) return
      if (restoringChatSessionAnchor && chatSessionAnchorPhase === "restoring" &&
          !anchor.loadingWindow && surface === "default" &&
          (historyHasMore || historyWindowGap) && !historyRestorationFailed) {
        anchor.loadingWindow = true
        const finishWindowLoad = (loaded: string | false): void => {
          if (!chatViewMountedRef.current || pendingChatSessionAnchorRef.current !== anchor) return
          anchor.loadingWindow = false
          // A durable row can still be omitted by the display projection. Recheck
          // after the transcript update before continuing to hide the message rows.
          if (loaded) setChatSessionAnchorPhase("window-loaded")
          else clearPendingChatSessionAnchor()
        }
        void loadMessageWindowAround({ messageId: anchor.messageId }, undefined, (messageId) => {
          anchor.messageId = messageId
        }).then(finishWindowLoad, () => finishWindowLoad(false))
      } else if (!anchor.loadingWindow) {
        clearPendingChatSessionAnchor()
      }
      return
    }

    let frame: number | null = null
    let lastSeekHeight = -1
    let lastSeekTop = -1
    let searchRange: Range | null = null
    const finish = (): void => {
      if (pendingChatSessionAnchorRef.current === anchor) {
        clearPendingChatSessionAnchor()
      }
    }
    const restore = (): void => {
      if (pendingChatSessionAnchorRef.current !== anchor) return
      const viewport = getViewport()
      const target =
        contentMessageRefs.current.get(displayId) ??
        Array.from(viewport?.querySelectorAll<HTMLElement>("[data-chat-message-id]") ?? []).find(
          (candidate) => candidate.dataset.chatMessageId === displayId
        )
      if (viewport && target) {
        const viewportTop = viewport.getBoundingClientRect().top
        const rect = target.getBoundingClientRect()
        if (anchor.searchHit && (!searchRange || searchRange.collapsed ||
            !target.contains(searchRange.commonAncestorContainer))) {
          searchRange = findChatSearchLocationRange(target, anchor.searchHit.location, anchor.searchHit.query)
        }
        const hit = searchRange?.getBoundingClientRect()
        const useHit = hit && hit.height > 0
        const currentOffset = (useHit ? hit.top : rect.top) - viewportTop
        const inset = useHit ? chatScrollInsets(viewport) : null
        const offset = anchor.searchHit && useHit && inset
          ? Math.max(inset.top, Math.min(anchor.searchHit.offsetFromViewportTop,
            viewport.clientHeight - inset.bottom - hit.height))
          : restoringLayout ? Math.max(anchor.offsetFromViewportTop, 1 - rect.height)
          : anchor.offsetFromViewportTop
        const desiredTop = viewport.scrollTop + currentOffset - offset
        const delta = restoringLayout
          ? Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight, desiredTop)) - viewport.scrollTop
          : currentOffset - offset
        if (Math.abs(delta) > 1) viewport.scrollTop += delta
        anchor.stableFrames = Math.abs(delta) <= 1 ? anchor.stableFrames + 1 : 0
        if (anchor.stableFrames >= CHAT_SESSION_ANCHOR_STABLE_FRAMES) {
          finish()
          return
        }
      } else if (viewport && virtuosoRef.current && (anchor.attempt === 0 || (
          (restoringLayout || restoringChatSessionAnchor) &&
          (viewport.scrollHeight !== lastSeekHeight || viewport.scrollTop !== lastSeekTop)
      ))) {
        lastSeekHeight = viewport.scrollHeight
        lastSeekTop = viewport.scrollTop
        virtuosoRef.current.scrollToIndex({
          index: visibleIndex,
          align: "start",
          behavior: "auto"
        })
      }

      anchor.attempt += 1
      if (anchor.attempt <= CHAT_HISTORY_ANCHOR_MAX_FRAMES) {
        frame = window.requestAnimationFrame(restore)
      } else {
        finish()
      }
    }
    if (restoringLayout || restoringChatSessionAnchor) restore()
    else frame = window.requestAnimationFrame(restore)
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [
    chatSessionAnchorPhase,
    clearPendingChatSessionAnchor,
    getViewport,
    historyHasMore,
    historyLoading,
    historyPageLoading,
    historyRestorationFailed,
    historyRestorationPending,
    historyWindowGap,
    getRenderedId,
    loadMessageWindowAround,
    resolveDisplayMessageId,
    restoringChatSessionAnchor,
    scrollParent,
    surface,
    threadId,
    getRenderedIndex
  ])

  useEffect(() => {
    if (historyLoading || !scrollParent) return
    dispatchChatScrollEvent({
      type: "DATA_READY",
      generation: chatScrollUiState.generation,
      messageCount: visibleMessageIndexes.length
    })
  }, [
    chatScrollUiState.generation,
    dispatchChatScrollEvent,
    historyLoading,
    scrollParent,
    threadId,
    visibleMessageIndexes.length
  ])

  const loadEarlierHistoryPage = useCallback(async (): Promise<void> => {
    if (historyPageLoading || !historyHasMore) return
    clearPendingChatSessionAnchor()
    const generation = chatScrollStateRef.current?.generation
    dispatchChatScrollEvent({ type: "USER_DETACH", source: "user-input", generation })
    dispatchChatScrollEvent({ type: "RESTORE_BEGIN", generation })
    const viewport = getViewport()
    const viewportTop = viewport?.getBoundingClientRect().top ?? 0
    let anchor: HTMLElement | null = null
    let anchorDistance = Number.POSITIVE_INFINITY
    for (const candidate of viewport?.querySelectorAll<HTMLElement>("[data-chat-message-id]") ??
      []) {
      const distance = Math.abs(candidate.getBoundingClientRect().top - viewportTop)
      if (distance < anchorDistance) {
        anchor = candidate
        anchorDistance = distance
      }
    }
    const anchorId = anchor?.dataset.chatMessageId
    const request =
      anchorId && anchor
        ? {
            threadId,
            generation: generation ?? 0,
            messageId: anchorId,
            viewportTop: getChatHistoryAnchorTop(anchor),
            previousMessageCount: displayMessages.length,
            previousLoadedMessageCount: historyLoadedMessageCount,
            attempt: 0,
            stableFrames: 0
          }
        : null
    pendingDurableHistoryAnchorRef.current = request
    try {
      const prependedCount = await loadEarlierMessages()
      if (prependedCount === 0 || !request) {
        if (pendingDurableHistoryAnchorRef.current === request) {
          pendingDurableHistoryAnchorRef.current = null
        }
        dispatchChatScrollEvent({ type: "RESTORE_END", generation })
      }
    } catch (error) {
      if (pendingDurableHistoryAnchorRef.current === request) {
        pendingDurableHistoryAnchorRef.current = null
      }
      dispatchChatScrollEvent({ type: "RESTORE_END", generation })
      toast.error(error instanceof Error ? error.message : "加载更早消息失败")
    }
  }, [
    clearPendingChatSessionAnchor,
    dispatchChatScrollEvent,
    displayMessages.length,
    getViewport,
    historyLoadedMessageCount,
    historyHasMore,
    historyPageLoading,
    loadEarlierMessages,
    threadId
  ])
  const loadReleasedHistoryWindow = useCallback(async (): Promise<void> => {
    const targetMessageId = historyWindowGap?.reloadTargetMessageId
    if (!targetMessageId || historyPageLoading) return
    const revealGeneration = durableMessageWindowGenerationRef.current + 1
    durableMessageWindowGenerationRef.current = revealGeneration
    clearPendingChatSessionAnchor()
    setPendingDurableRevealMessageId(null)
    dispatchChatScrollEvent({ type: "USER_DETACH", source: "user-input" })
    try {
      const loaded = await loadReleasedMessageWindow()
      if (
        !chatViewMountedRef.current ||
        durableMessageWindowGenerationRef.current !== revealGeneration
      ) {
        return
      }
      if (!loaded) {
        setPendingDurableRevealMessageId(null)
        toast.error("继续加载中间消息失败，请稍后重试")
        return
      }
      setPendingDurableRevealMessageId(loaded.revealMessageId)
      if (loaded.revealMessageId) setReleasedHistoryRevealRevision((revision) => revision + 1)
      await waitForTranscriptCommit()
    } catch (error) {
      if (
        chatViewMountedRef.current &&
        durableMessageWindowGenerationRef.current === revealGeneration
      ) {
        setPendingDurableRevealMessageId(null)
        toast.error(error instanceof Error ? error.message : "继续加载中间消息失败")
      }
    }
  }, [
    clearPendingChatSessionAnchor,
    dispatchChatScrollEvent,
    historyPageLoading,
    historyWindowGap?.reloadTargetMessageId,
    loadReleasedMessageWindow,
    setPendingDurableRevealMessageId,
    waitForTranscriptCommit
  ])
  const historyRemainingCount = Math.max(0, historyMessageTotal - historyLoadedMessageCount)

  useLayoutEffect(() => {
    const anchor = pendingDurableHistoryAnchorRef.current
    if (!anchor || anchor.threadId !== threadId || historyPageLoading) return
    if (
      displayMessages.length <= anchor.previousMessageCount &&
      historyLoadedMessageCount <= anchor.previousLoadedMessageCount
    ) {
      return
    }
    const displayId = getRenderedId(resolveDisplayMessageId(anchor.messageId))
    let frame: number | null = null
    const finishRestore = (): void => {
      if (pendingDurableHistoryAnchorRef.current !== anchor) return
      pendingDurableHistoryAnchorRef.current = null
      dispatchChatScrollEvent({ type: "RESTORE_END", generation: anchor.generation })
    }
    const restoreAnchor = (): void => {
      if (pendingDurableHistoryAnchorRef.current !== anchor) return
      const viewport = getViewport()
      const target =
        contentMessageRefs.current.get(displayId) ??
        Array.from(viewport?.querySelectorAll<HTMLElement>("[data-chat-message-id]") ?? []).find(
          (candidate) => candidate.dataset.chatMessageId === displayId
        )
      if (viewport && target) {
        const delta = getChatHistoryAnchorTop(target) - anchor.viewportTop
        if (Math.abs(delta) > 1) viewport.scrollTop += delta
        anchor.stableFrames = Math.abs(delta) <= 1 ? anchor.stableFrames + 1 : 0
        if (anchor.stableFrames >= CHAT_HISTORY_ANCHOR_STABLE_FRAMES) {
          finishRestore()
          return
        }
      }
      const visibleIndex = getRenderedIndex(anchor.messageId)
      if (!target && anchor.attempt === 0 && visibleIndex !== undefined) {
        virtuosoRef.current?.scrollToIndex({
          index: visibleIndex,
          align: "start",
          behavior: "auto"
        })
      }
      anchor.attempt += 1
      if (anchor.attempt <= CHAT_HISTORY_ANCHOR_MAX_FRAMES) {
        frame = window.requestAnimationFrame(restoreAnchor)
      } else {
        finishRestore()
      }
    }
    frame = window.requestAnimationFrame(restoreAnchor)
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [
    dispatchChatScrollEvent,
    displayMessages.length,
    getViewport,
    historyLoadedMessageCount,
    historyPageLoading,
    getRenderedId,
    resolveDisplayMessageId,
    threadId,
    getRenderedIndex
  ])

  useEffect(() => {
    const lastVisibleMessageIndex = visibleMessageIndexes.at(-1)
    const lastVisibleMessage =
      lastVisibleMessageIndex === undefined ? undefined : displayMessages[lastVisibleMessageIndex]
    const nextSnapshot = {
      threadId,
      visibleCount: visibleMessageIndexes.length,
      lastMessageId: lastVisibleMessage?.id ?? null,
      lastMessageIdentity: chatScrollTailMessageIdentity(lastVisibleMessage),
      loadedMessageCount: historyLoadedMessageCount,
      contentVersion: displayMessagesContentVersion,
      structureVersion: displayMessagesStructureVersion
    }
    const previous = chatContentSnapshotRef.current
    if (historyLoading) return
    chatContentSnapshotRef.current = nextSnapshot
    if (!previous || previous.threadId !== threadId) return

    const tailChange = classifyChatScrollTailChange({
      previous,
      current: nextSnapshot,
      displayMessages,
      visibleMessageIndexes,
      visibleMessageIndexById
    })

    if (tailChange.appendedMessageCount > 0) {
      dispatchChatScrollEvent({
        type: "CONTENT_APPENDED",
        unreadMessages: tailChange.unreadMessageCount
      })
      return
    }
    if (
      shouldMarkChatTailContentGrowth({
        change: tailChange,
        currentTail: lastVisibleMessage,
        contentVersionChanged: nextSnapshot.contentVersion !== previous.contentVersion,
        structureVersionChanged: nextSnapshot.structureVersion !== previous.structureVersion,
        changedTail: displayMessageProjection.changedMessages.some(
          (message) => message.id === nextSnapshot.lastMessageId
        )
      })
    ) {
      const state = chatScrollStateRef.current
      if (state && isChatScrollDetached(state)) {
        dispatchChatScrollEvent({ type: "CONTENT_GROWN", generation: state.generation })
      }
    }
  }, [
    dispatchChatScrollEvent,
    displayMessageProjection.changedMessages,
    displayMessages,
    displayMessagesContentVersion,
    displayMessagesStructureVersion,
    historyLoadedMessageCount,
    historyLoading,
    threadId,
    visibleMessageIndexById,
    visibleMessageIndexes,
    visibleMessageIndexes.length
  ])

  const canOpenChatSearch = useCallback(
    () => !useAppStore.getState().showCustomizeView && !useThreadSearch.getState().open,
    []
  )
  useChatSearchShortcut(chatRootRef, canOpenChatSearch, setSearchOpen, surface === "btw")

  useEffect(() => {
    const state = chatScrollStateRef.current
    if (!pendingApproval || !state || !shouldFollowChatOutput(state)) return
    dispatchChatScrollEvent({ type: "CONTENT_GROWN", generation: state.generation })
  }, [dispatchChatScrollEvent, pendingApproval])

  useEffect(() => {
    const state = chatScrollStateRef.current
    if (
      surface === "bot" ||
      !pendingUserInput ||
      !userInputDialogLayout ||
      !state ||
      !shouldFollowChatOutput(state)
    ) {
      return
    }
    const viewport = getViewport()
    if (!viewport) return
    const generation = state.generation
    dispatchChatScrollEvent({ type: "PROGRAMMATIC_SCROLL_BEGIN", generation })

    const frame = requestAnimationFrame(() => {
      const currentState = chatScrollStateRef.current
      if (
        !currentState ||
        currentState.generation !== generation ||
        !shouldFollowChatOutput(currentState)
      ) {
        dispatchChatScrollEvent({ type: "PROGRAMMATIC_SCROLL_END", generation })
        return
      }
      const targetElement = lastContentMessageId
        ? contentMessageRefs.current.get(lastContentMessageId)
        : null
      const viewportRect = viewport.getBoundingClientRect()
      const targetBottom = Math.max(viewportRect.top + 24, userInputDialogLayout.top - 12)

      if (targetElement) {
        const targetRect = targetElement.getBoundingClientRect()
        const scrollDelta = targetRect.bottom - targetBottom
        if (Math.abs(scrollDelta) > 1) {
          viewport.scrollBy({ top: scrollDelta, behavior: "auto" })
        }
      } else {
        viewport.scrollTo({ top: viewport.scrollHeight, behavior: "auto" })
      }
      dispatchChatScrollEvent({ type: "PROGRAMMATIC_SCROLL_END", generation })
    })

    return () => {
      cancelAnimationFrame(frame)
      dispatchChatScrollEvent({ type: "PROGRAMMATIC_SCROLL_END", generation })
    }
  }, [
    dispatchChatScrollEvent,
    getViewport,
    lastContentMessageId,
    pendingUserInput,
    surface,
    userInputDialogLayout?.height,
    userInputDialogLayout?.top
  ])
  // Focus input on mount
  useEffect(() => {
    if (surface !== "btw") (botInputRef.current ?? inputRef.current)?.focus()
  }, [surface, threadId])

  const handleDismissError = (): void => {
    clearError()
  }

  const isLocalSkillDisabled = useCallback(
    (skill: SkillMetadata): boolean => !skill.pluginId && isSkillDisabled(skill, disabledSkillIds),
    [disabledSkillIds]
  )

  const enabledSkillsForSlash = useMemo(
    () => skills.filter((skill) => !isLocalSkillDisabled(skill)),
    [skills, isLocalSkillDisabled]
  )
  const restoredSkill = selectedSkill && (restoredBotDraft || "restored" in selectedSkill)
    ? selectedSkill : null
  const restoredSkillUnavailable = useMemo(
    () => restoredSkill && !skillsLoading && isSkillCatalogFresh(readSkillCatalogCache(), pluginVersion) &&
      !findEnabledSkillSelection(restoredSkill, enabledSkillsForSlash, disabledSkillIds),
    [restoredSkill, skillsLoading, pluginVersion, enabledSkillsForSlash, disabledSkillIds]
  )

  useEffect(() => {
    if (historyOnly) return
    const nextAction = pendingHarnessNextAction
    const userMessage = nextAction?.userMessage?.trim() ?? ""
    const slashSkill = nextAction?.slashSkill?.trim() ?? ""
    const pendingPreferredPlugin = nextAction?.preferredPlugin ?? null

    if (!harnessFeatureBinding && !pendingPreferredPlugin) return
    if (!userMessage && !slashSkill) {
      if (nextAction?.dialogTips) consumePendingHarnessNextAction(threadId)
      return
    }
    if (historyLoading) return
    if (threadMessages.length > 0 || input.trim() || selectedSkill || selectedBuiltinBrowser) {
      consumePendingHarnessNextAction(threadId)
      return
    }

    let nextSkill: SkillMetadata | null = null
    if (slashSkill) {
      if (skillsLoading) return
      const expectedProjectId = harnessFeatureBinding?.projectId ?? null
      if (skillsLoadTargetProjectId !== expectedProjectId) return
      if (skillsHarnessProjectId !== expectedProjectId) return
      nextSkill = selectSkillForSlashName(
        enabledSkillsForSlash,
        slashSkill,
        harnessFeatureBinding ? skillsHarnessPreferredPlugin : pendingPreferredPlugin,
        isProjectModeAgentContext
      )
    }

    if (userMessage) setInput(userMessage)
    if (nextSkill) setSelectedSkill(nextSkill)
    consumePendingHarnessNextAction(threadId)
  }, [
    enabledSkillsForSlash,
    harnessFeatureBinding,
    historyLoading,
    historyOnly,
    input,
    isProjectModeAgentContext,
    pendingHarnessNextAction,
    selectedSkill,
    setInput,
    setSelectedSkill,
    selectedBuiltinBrowser,
    setSelectedBuiltinBrowser,
    skillsHarnessPreferredPlugin,
    skillsHarnessProjectId,
    skillsLoadTargetProjectId,
    skillsLoading,
    threadId,
    threadMessages.length
  ])

  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const insertingContextToken = useRef(false)
  const [menuTokenCaret, setMenuTokenCaret] = useState<{ text: string; offset: number } | null>(null)
  const desktopBtw = useDesktopBtwViewport()
  const sideComposer = surface === "btw"
  const sideQueuePreviews = useMemo(() => sideComposer
    ? new Map(queuedMessages.map(message => [message.id, getQueuedPreview(message, true)]))
    : null, [sideComposer, queuedMessages])
  useEffect(() => {
    if (!sideComposer) return
    resumeVisibleBtwQueue(threadId)
    return () => drainHiddenBtwQueue(threadId, threadContext)
  }, [sideComposer, threadId, threadContext])
  const sideParentAvailable = useAppStore(state =>
    state.mainView === "thread" && state.currentThreadId === threadId && !state.showCustomizeView &&
    state.workerFocusView?.threadId !== threadId &&
    state.subagentFocusView?.threadId !== threadId &&
    state.workflowAgentFocusView?.threadId !== threadId
  )
  // The focus split reserves the right side for the selected agent's record.
  const sideEntryAvailable = desktopBtw && surface === "default" && !managedTurn &&
    !readOnly && Boolean(workspacePath) && sideParentAvailable
  const historyWorkspace = (surface === "default" || surface === "btw") && !managedTurn && !readOnly && workspacePath
    ? normalizeGitWorkspacePathKey(workspacePath) || "/" : null
  const promptHistory = usePromptHistory(historyWorkspace, threadId, input, draftPromptHistoryCursor, setInput)
  const contextReminderPending = isContextReminderPending(
    isHarnessContextReminderEnabled,
    contextReminder
  )
  const firstSideQuestionPending = useBtwChat(state => surface === "btw" &&
    state.tabs.some(tab => tab.id === threadId && tab.firstInput !== undefined))
  const btwAvailable = sideEntryAvailable && !historyLoading &&
    !hasPendingFilePayload && !selectedSkill && !selectedBuiltinBrowser && !draftBotReplyTo &&
    !restoredBotDraft && !restoredBotDraftError && !contextReminderPending && !bizRetryPending
  const isBtwInput = btwAvailable && /^\/(?:btw|side)(?:\s|$)/i.test(input.trim())
  const [sideSelectionEnd, setSideSelectionEnd] = useState<number | null>(null)
  const inputCaret = menuTokenCaret?.text === input ? menuTokenCaret.offset :
    sideComposer ? Math.min(sideSelectionEnd ?? input.length, input.length) : inputRef.current?.selectionStart ?? input.length
  const sideSlash = useMemo(
    () => sideComposer ? findInlineSlashQuery(input, inputCaret) : null,
    [sideComposer, input, inputCaret]
  )
  const slash = useSlashCommands({
    input: manualCompactionRunning || managedTurn?.textOnlyReason || composerReadOnly || promptHistory.browsing ? "" :
      sideComposer ? sideSlash?.query ?? "" : input,
    skills: managedTurn?.textOnlyReason || composerReadOnly ? [] : enabledSkillsForSlash,
    skillSelected: selectedSkill !== null,
    browserSelected: selectedBuiltinBrowser,
    showEmptyResults: !sideComposer,
    generalCommands: managedTurn?.textOnlyReason
      ? []
      : managedTurn || surface === "bot"
        ? managedTurn?.manualCompactionWorkId ? BOT_WORK_SLASH_COMMANDS : []
        : surface === "btw" ? SIDE_COMPOSER_SLASH_COMMANDS : btwAvailable ? BTW_SLASH_COMMANDS : undefined
  })
  const loadMoreWorkspaceMentionFiles = useCallback(
    async (signal: AbortSignal) => {
      if (!workspacePath) return null
      let result: Awaited<ReturnType<typeof resumeWorkspaceFilesDeduped>> | null
      try {
        // Do not bind the shared bounded scan to one transient keystroke. A
        // superseded query stops awaiting it, while the completed segment is
        // still published for the next query and the Files panel.
        result = await awaitWorkspaceMentionLoad(
          resumeWorkspaceFilesDeduped(threadId, workspacePath),
          signal
        )
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw error
        }
        result = null
      }

      // Continuation cursors intentionally expire after an idle window. Reopen
      // one bounded initial scan so @ search can recover without requiring the
      // user to mount or refresh the Files panel first.
      if (!result?.success) {
        result = await awaitWorkspaceMentionLoad(
          loadWorkspaceFilesDeduped(threadId, workspacePath, sideComposer ? { signal } : undefined),
          signal
        )
      }
      if (!result.success) return null
      return {
        files: result.files,
        continuationAvailable: result.continuationAvailable === true
      }
    },
    [sideComposer, threadId, workspacePath]
  )
  const botCaret = botInputRef.current?.selectionStart ?? input.length

  // Requirement sessions accept user-selected files, but do not expose
  // workspace image suggestions or the ordinary message gallery.
  const allowWorkspaceImages = desktopImageSurface && surface !== "requirement-session" && !managedTurn && !readOnly
  const latestModelSelection = useRef(currentModel)
  latestModelSelection.current = currentModel
  const presentedDelivery = useRef<BotAttachmentRecipient[]>(undefined)
  const onDeliveryPresented = useCallback((recipients: BotAttachmentRecipient[] | undefined) => {
    presentedDelivery.current = recipients
  }, [])
  const modelPolicy = useSyncExternalStore(subscribeModelCatalog, readAttachmentModelPolicy, readAttachmentModelPolicy)
  const draftEndpointPolicy = JSON.stringify([modelPolicy, managedSessionModel, managedTurn?.attachmentRecipient?.modelRef,
    currentThread?.metadata?.botWorkModelRoutingMode, currentThread?.metadata?.model])
  const recipientId = managedTurn?.attachmentRecipient?.id ?? ""
  const documentAccess = visible && !deferWorkflowCardReads && !showCustomizeView && !readOnly && !composerReadOnly &&
    selectionEntry && !scheduledTaskLoading && !scheduledTaskId && threadId !== "heartbeat" &&
    (importScope?.kind === "bot"
      ? surface === "bot" && (!importScope.workId ||
          (managedTurn?.userOwnsComposer && importScope.workId === desktopWorkId))
      : desktopImageSurface && !managedTurn && !currentThread?.metadata?.botLocalConversation &&
        !currentThread?.metadata?.botId && !currentThread?.metadata?.botWorkId)
  useDocumentImports(inlineKey, attachments)
  const canUseReader = documentAccess && agentMode !== "coordinator"
  const documentScope = !documentAccess ? null : importScope?.kind === "thread"
    ? { ...importScope, modelId: currentModel || undefined } : importScope
  const botPreflight = managedTurn?.preflightAttachments
  const anchorParts = !v2WriteEnabled ? undefined : inlineEnabled ? inline.parts(input) :
    botPreflight ? loadBotEditorLayout("private:" + threadId, input)?.parts : undefined
  const anchorOrder = JSON.stringify(anchorParts?.flatMap(part => part.type === "attachment" ? [part.attachmentId] : []) ?? [])
  const preflightFiles = useCallback(async (files: FileAttachment[], userText: string, allowTextOnly: boolean,
    displayOnly = false, partsV2?: AttachmentPartV2[]) => {
    if (botPreflight && !displayOnly)
      return botPreflight(botPreflightFiles(files, partsV2), userText, allowTextOnly, displayOnly)
    const orderedIds: string[] = JSON.parse(anchorOrder)
    const rank = new Map(orderedIds.map((id, i) => [id, i]))
    if (displayOnly && rank.size) files = [...files].sort((left, right) =>
      (rank.get(left.attachmentId ?? "") ?? rank.size) - (rank.get(right.attachmentId ?? "") ?? rank.size))
    if (botPreflight) return botPreflight(files, userText, allowTextOnly, displayOnly)
    if (!desktopImageSurface || managedUpload) throw new Error("当前会话无法核对附件发送范围")
    const result = await window.api.file.preflightAttachmentDelivery({
      threadId, workspacePath: workspacePath ?? null, modelId: currentModel,
      usedInputTokens: threadContext.getThreadState(threadId).tokenUsage?.inputTokens,
      files: files.map(ordinarySubmissionFile), userText, allowTextOnly,
      ...(partsV2 ? { partsV2 } : {})
    })
    return [{ botId: "", scope: deliveryScope(result), fileSummaries: result.fileSummaries }]
  }, [botPreflight, desktopImageSurface, managedUpload, threadId, workspacePath, currentModel, anchorOrder, threadContext])
  const inspectBotMention = managedTurn?.inspectWorkspaceMention
  const previewInput = inlineEnabled ? inline.parts(input).map(part => part.type === "text" ? part.text : "").join("") : input
  const splitTokens = useMemo(() => {
    if (!previewInput.includes("@")) return []
    const boundaries: number[] = []
    if (inlineEnabled) {
      let offset = 0
      for (const part of inline.current(input).parts) {
        if (part.type !== "text") boundaries.push(offset)
        if (part.type !== "attachment") offset += part.text.length
        if (part.type === "paste") boundaries.push(offset)
      }
    } else if (surface === "bot") {
      const layout = loadBotEditorLayout("private:" + threadId, input)
      if (layout) botEditorParts(layout.doc, boundaries)
    }
    return splitWorkspaceTokens(previewInput, boundaries)
  }, [previewInput, inlineEnabled, inline, input, surface, threadId, botSelectionRevision, attachments])
  const mentionView = useMemo(() => workspacePath && (allowWorkspaceImages || inspectBotMention)
    ? workspaceMentionDraftView(previewInput, [...(draftBotMentions ?? []), ...splitTokens], mentionedFiles, workspacePath, workspaceFiles, attachments)
    : { paths: [], textEdits: [] },
    [workspacePath, allowWorkspaceImages, inspectBotMention, previewInput, draftBotMentions, splitTokens, mentionedFiles, workspaceFiles, attachments])
  const draftHasVisuals = attachments.some(attachmentVisualCount) ||
    mentionView.paths.some(path => isChatImagePath(path) || isVisualDocumentPath(path))
  const mentionPathKey = JSON.stringify(mentionView.paths)
  const previewUserText = attachmentUserText(previewInput, previewInput, [...mentionView.textEdits, ...(draftBotMentions ?? [])])
  const hasDeferredDraft = attachments.some(file => file.deferredDocument)
  const textPreview = useDraftTextPreview(inlineEnabled && !hasDeferredDraft, attachments, threadId, workspacePath ?? null,
    currentModel, tokenUsage?.inputTokens, Math.max(2048, previewUserText.length), draftEndpointPolicy, selectionEntry)
  const previewAttachments = useMemo(() => botPreflight && !hasDeferredDraft
    ? withBotDocumentScope(attachments, documentAccess ? attachments : [])
    : textPreview?.result ?? attachments, [botPreflight, hasDeferredDraft, documentAccess, attachments, textPreview])
  const previewQuestion = attachments.some(file => file.fairText && file.botInputId)
    ? previewUserText : previewUserText ? "?" : ""
  const mentionOwner = currentThread && threadDraftIncarnation(currentThread)
  const mentionOwnerKey = mentionOwner && threadIncarnationKey(mentionOwner)
  const inspectMentionFiles = useMemo(() => {
    const paths: string[] = JSON.parse(mentionPathKey)
    if (!paths.length || !workspacePath || !mentionOwnerKey) return
    let pending: Promise<import("../../../../shared/file-attachment").WorkspaceMentionInspection[]> | undefined
    return () => pending ??= inspectDraftWorkspaceMentions(attachments, paths, Boolean(inspectBotMention),
      (path, maxLength, existingBytes) => inspectBotMention ? inspectBotMention(path.replace(/^\//, ""), maxLength, existingBytes) :
        window.api.file.inspectMentionAttachment({ threadId, workspacePath, filePath: path, maxLength, existingBytes }, currentModel),
      fairText)
      .catch(error => { pending = undefined; throw error })
  }, [attachments, mentionPathKey, workspacePath, mentionOwnerKey, inspectBotMention, threadId, currentModel, draftEndpointPolicy, fairText])
  const previewDelivery = useCallback(async (allow: boolean) => {
    if (inlineEnabled && previewAttachments.some(file => file.selection) && !textPreview?.result)
      throw new Error(textPreview?.error || "正在核对所选范围…")
    const userText = previewQuestion
    if (!inspectMentionFiles) return preflightFiles(previewAttachments, userText, allow, true)
    const inspected = await inspectMentionFiles()
    if (inspected.some(file => file.deferredDocument)) return []
    if (!inspected.length) return previewAttachments.some(file => file.fileInfoOnly || file.fairText || attachmentVisualCount(file))
      ? preflightFiles(previewAttachments, userText, allow, true) : []
    const files = [...previewAttachments, ...inspected.map(mentionForDisplay)]
    if (!files.some(file => file.fileInfoOnly || attachmentVisualCount(file))) return []
    const scope = planAttachmentDelivery(files, userText, inspected[0].endpoint, allow)
    return [{ botId: recipientId, scope, fileSummaries: summarizeAttachmentFiles(files, scope) }]
  }, [preflightFiles, previewAttachments, previewQuestion, inspectMentionFiles, recipientId, draftEndpointPolicy,
    inlineEnabled, textPreview])
  const imageDraftIdentity = currentThread && threadDraftIncarnation(currentThread)
  const imageDraftBinding = imageDraftIdentity?.token ?? imageDraftIdentity?.legacyCreatedAt
  const imageIncarnation = imageDraftIdentity && threadIncarnationKey(imageDraftIdentity)
  const parentImagePresentation = useContext(ChatUserImagePresentationContext)
  const linkedImageHistory = surface === "bot" && Boolean(desktopWorkId) &&
    currentThread?.metadata?.botLocalConversation === true
  const presentUserImages = useCallback((message: Message, names?: string[], infoPositions?: number[]) => {
    // A re-linked thread may contain inputs owned by an earlier work of the same Bot.
    if (!(linkedImageHistory && message.botHistoryInputOrigin?.hasInputImages) &&
        (!desktopImageSurface || surface === "requirement-session" || managedUpload)) {
      const managedImages = parentImagePresentation?.(message, names, infoPositions)
      if (managedImages != null || surface !== "bot" || !desktopWorkId) return managedImages
    }
    const delivery = message.attachmentDelivery ?? message.botHistoryInputOrigin?.attachmentDelivery
    if (!imageIncarnation || !(names?.length || delivery || message.hasChatImages || message.botHistoryInputOrigin?.hasInputImages)) return null
    const request = { threadId, messageId: message.id, incarnation: imageIncarnation, workspacePath: workspacePath ?? null }
    const status = message.attachmentDeliveryStatus ?? message.botHistoryInputOrigin?.attachmentDeliveryStatus ??
      (message.botHistoryInputOrigin?.attachmentDeliveryConfirmed ? "confirmed" : undefined)
    return {
      receipt: delivery && <AttachmentReceipt scope={delivery} status={status} />,
      gallery: <MessageImageGallery names={names} infoPositions={infoPositions} sourceKey={JSON.stringify([request, desktopWorkId])}
        readDocument={window.api.file.previewMessageDocument && (query => window.api.file.previewMessageDocument(request, query))}
        read={query => window.api.file.previewMessageFigures(request, query)} />
    }
  }, [
    threadId, imageIncarnation, workspacePath, surface, desktopImageSurface, managedUpload,
    desktopWorkId, linkedImageHistory, parentImagePresentation
  ])
  useEffect(() => {
    if (!inlineEnabled || managedTurn || readOnly || historyOnly || restoredBotDraftError || historyLoading || !currentThread ||
        currentThread.metadata?.botId || currentThread.metadata?.botWorkId ||
        currentThread.metadata?.botLocalConversation) return
    const savedWorkspace = currentThread.metadata?.workspacePath
    const root = normalizeGitWorkspacePathKey(workspacePath ?? "")
    const bind = () => {
      // The tab already restored and subscribed to a detached Bot draft.
      const stop = restoredBotDraft ? undefined : bindOrdinaryImageDraft(threadContext, currentThread, workspacePath, error => {
        savedFileDraftError.current = error
        if (error) toast.error(error)
      }, fileJobs.controller, inlineEnabled ? inline : undefined)
      void fileJobs.controller.recoverHandoffs()
      return stop
    }
    if (normalizeGitWorkspacePathKey(typeof savedWorkspace === "string" ? savedWorkspace : "") === root)
      return bind()
    // WorkspacePicker commits on the host before the directory summary catches up.
    if (!workspacePath) return
    let active = true, stop: (() => void) | undefined
    void window.api.workspace.get(threadId).then(path => {
      if (active && normalizeGitWorkspacePathKey(path ?? "") === root &&
          normalizeGitWorkspacePathKey(threadContext.getThreadState(threadId).workspacePath ?? "") === root)
        stop = bind()
    }).catch(() => {
      if (active) toast.error("无法核对当前工作区，附件草稿暂未恢复。")
    })
    return () => { active = false; stop?.() }
  }, [managedTurn, readOnly, historyOnly, restoredBotDraft, restoredBotDraftError, historyLoading, currentThread,
    imageDraftBinding, threadContext, workspacePath, fileJobs.controller, inlineEnabled, inline])
  const atFileMentions = useAtFileMentions({
    allowImages: allowWorkspaceImages || Boolean(inspectBotMention),
    input,
    cursorOffset: managedTurn?.mentionOptions ? botCaret : inputCaret,
    workspaceFiles,
    loadMoreWorkspaceFiles: loadMoreWorkspaceMentionFiles,
    // A side command checks its @ paths before creating a tab. The parent picker
    // would instead claim them as parent attachments when Enter is pressed.
    disabled: compactDraft !== null || composerReadOnly || promptHistory.browsing || Boolean(managedTurn?.textOnlyReason) ||
      isBtwInput || slash.mode.kind === "slash" || !workspacePath ||
      Boolean(managedTurn?.mentionOptions && draftBotMentions?.some((item) => botCaret > item.start && botCaret <= item.end))
  })
  // A bare @ uses the initial file index without advancing the scan cursor.
  const needsSideFileIndex = sideComposer && atFileMentions.mode.kind === "at-file" &&
    workspacePath && !isWorkspaceFileScanSnapshot(workspacePath, workspaceFiles)
  useEffect(() => {
    if (!needsSideFileIndex || !workspacePath || !setWorkspaceFiles) return
    const controller = new AbortController()
    void hydrateInitialWorkspaceFiles(threadId, workspacePath, {
      signal: controller.signal,
      isCurrentWorkspace: () => threadContext.getThreadState(threadId).workspacePath === workspacePath,
      setWorkspaceFiles
    }).catch(error => {
      if (!controller.signal.aborted) console.warn("[ChatContainer] Failed to load workspace files:", error)
    })
    return () => controller.abort()
  }, [needsSideFileIndex, threadId, workspacePath, threadContext, setWorkspaceFiles])
  const slashPopoverKind = slash.mode.kind
  const hasPendingGoalTransportPayload =
    hasPendingFilePayload || selectedSkill !== null || selectedBuiltinBrowser
  const hasActiveGoalRunning = goalUi.goal?.status === "active"
  const goalControlAllowedWhileLoading =
    streamData.isLoading && !scheduledTaskLoading && hasActiveGoalRunning

  const {
    inputDisabled,
    composerControlsDisabled,
    canSubmitGoalCommandWhileLoading,
    allowSubmitWhileLoading,
    goalSendButtonDisabledWhileLoading
  } = resolveGoalRuntimeComposerState({
    input,
    isLoading,
    historyLoading,
    slashModeKind: slashPopoverKind,
    hasActiveGoal: hasActiveGoalRunning,
    hasPendingTransportPayload: hasPendingGoalTransportPayload,
    goalControlAllowedWhileLoading
  })
  // 项目已删除时，会话仅可查看历史：禁用输入框与编辑器控件。
  const sideRestoring = sideComposer && (historyRestorationPending || historyRestorationFailed)
  const effectiveInputDisabled =
    manualCompactionRunning ||
    (managedTurn ? historyLoading : inputDisabled) ||
    firstSideQuestionPending ||
    sideRestoring ||
    contextReminderPending ||
    readOnly ||
    composerReadOnly ||
    bizRetryPending
  const effectiveComposerControlsDisabled =
    manualCompactionRunning || composerControlsDisabled || firstSideQuestionPending || sideRestoring || contextReminderPending || readOnly || composerReadOnly || bizRetryPending
  const attachDisabled = compactDraft !== null || Boolean(managedTurn?.textOnlyReason) ||
    (managedTurn?.attachFiles
      ? effectiveInputDisabled
      : effectiveComposerControlsDisabled) ||
    attachmentLoading ||
    totalPendingFileCount >= MAX_ATTACHMENTS ||
    (sideComposer && totalPendingFileChars >= MAX_TOTAL_CHARS)
  const appliedControlFocusRequest = useRef<number | undefined>(undefined)
  useEffect(() => {
    const request = managedTurn?.controlFocusRequest
    if (!request || appliedControlFocusRequest.current === request.id || historyLoading ||
        (request.target === "composer" ? composerReadOnly : !composerReadOnly)) return
    const frame = requestAnimationFrame(() => {
      const target = request.target === "composer"
        ? botInputRef.current ?? inputRef.current
        : chatRootRef.current?.querySelector<HTMLButtonElement>(".bot-task-control-action:not(:disabled)")
      if (!target) return
      target.focus({ preventScroll: true })
      appliedControlFocusRequest.current = request.id
    })
    return () => cancelAnimationFrame(frame)
  }, [composerReadOnly, managedTurn?.controlFocusRequest, historyLoading])
  const inputPlaceholder = useMemo(() => {
    if (manualCompactionRunning) return ""
    if (compactDraft !== null) return "希望保留哪些内容？（选填）"
    if (managedTurn)
      return botQuestionUsesComposer ? "输入你的回答，或聊点别的" : managedTurn.placeholder
    if (bizRetryPending) return "请在决策入口操作"
    if (resolvedReadOnlyReason) return resolvedReadOnlyReason
    if (contextReminderPending) return "请先处理上下文提醒"
    const goal = goalUi.goal
    if (isLoading) {
      if (streamData.isLoading && !scheduledTaskLoading && hasActiveGoalRunning) {
        return "Goal 运行中：可输入 /goal status、/goal pause、/goal clear"
      }
      if (streamData.isLoading && !scheduledTaskLoading) {
        return "任务运行中，输入消息按回车加入队列，完成后自动发送"
      }
      return "任务运行中，可使用取消按钮停止当前任务"
    }
    if (hasPendingFilePayload) return "输入消息或直接发送文件..."
    if (sideComposer && !goal) return threadMessages.length ? "提出后续修改要求" : "向 CMBDevClaw 提问，使用 @ 添加上下文，使用 / 选择命令或能力"
    if (!goal) return "向 CMBDevClaw 提问，/ 输入命令；@ 引用文件；Shift + Enter 换行"
    if (goal.status === "active") {
      return "输入新消息会暂停当前 Goal；查看详情用 /goal status"
    }
    if (goal.status === "paused") {
      return "补充说明，或点击继续 Goal"
    }
    return "输入新问题，或用 /goal <目标> 开始新的长期任务"
  }, [
    sideComposer, threadMessages.length, bizRetryPending, compactDraft, manualCompactionRunning,
    contextReminderPending,
    managedTurn,
    botQuestionUsesComposer,
    goalUi.goal,
    hasPendingFilePayload,
    hasActiveGoalRunning,
    goalControlAllowedWhileLoading,
    isLoading,
    resolvedReadOnlyReason,
    scheduledTaskLoading,
    streamData.isLoading
  ])
  // Refresh skill list whenever the popover opens so customize-panel
  // enable/disable changes reflect without an app restart.
  useEffect(() => {
    if (slashPopoverKind === "slash") {
      void loadSkills()
    }
  }, [slashPopoverKind, loadSkills])

  // Depend on the stable callback refs, not the whole `slash` object —
  // the hook returns a fresh literal every render, which would re-create
  // applySkillSelection each keystroke and cascade into popover rerenders.
  const slashResetSelection = slash.resetSelection
  const sideCommandInput = sideSlash ? input : ""
  const clearCapabilityQuery = useCallback(() => {
    if (!sideSlash) {
      setInput("")
      return
    }
    const { start, end } = sideSlash
    const nextInput = sideCommandInput.slice(0, start) + sideCommandInput.slice(end)
    const editor = inputRef.current
    if (editor?.value === sideCommandInput) {
      editor.focus({ preventScroll: true })
      editor.value = nextInput
      editor.setSelectionRange(start, start)
    }
    setSideSelectionEnd(start)
    setInput(nextInput)
  }, [sideCommandInput, sideSlash, setInput])
  const applySkillSelection = useCallback(
    (s: SkillMetadata) => {
      setSelectedSkill(s)
      setSelectedBuiltinBrowser(false)
      clearCapabilityQuery()
      slashResetSelection()
    },
    [clearCapabilityQuery, setSelectedBuiltinBrowser, setSelectedSkill, slashResetSelection]
  )

  const ownsDesignHandoffComposer = useAppStore(
    (state) =>
      state.mainView === "thread" &&
      state.currentThreadId === threadId &&
      !state.showCustomizeView
  )
  const designHandoffReady =
    surface === "default" &&
    visible &&
    ownsDesignHandoffComposer &&
    !readOnly &&
    !managedTurn &&
    Boolean(workspacePath) &&
    !historyLoading &&
    !historyRestorationPending &&
    !historyRestorationFailed
  const canUseDesignHandoff =
    designHandoffReady && !isLoading && !pendingUserInput && !pendingApproval
  const canPrefillDesignHandoff =
    canUseDesignHandoff &&
    !input.trim() &&
    !hasPendingFilePayload &&
    !selectedSkill &&
    !selectedBuiltinBrowser &&
    !draftBotReplyTo &&
    !draftBotMentions?.length

  const applyDesignHandoff = useCallback(
    async (
      handoff: DesignComposerHandoff,
      action: "prefill" | "insert" | "prompt",
      isAvailable: () => boolean
    ) => {
      const currentDraft = () => {
        const app = useAppStore.getState()
        const thread = selectThreadSummary(app, threadId)
        const draft = threadContext.getThreadState(threadId)
        if (
          !canUseDesignHandoff ||
          !isAvailable() ||
          !chatViewMountedRef.current ||
          readOnlyRef.current ||
          managedTurnRef.current ||
          app.mainView !== "thread" ||
          app.showCustomizeView ||
          app.currentThreadId !== threadId ||
          !thread ||
          isThreadRetired(threadId) ||
          isThreadDeletionPending(threadId) ||
          handoff.threadId !== threadId ||
          handoff.workspacePath !== draft.workspacePath ||
          thread.metadata?.workspacePath !== handoff.workspacePath ||
          !matchesThreadIncarnationSnapshot(threadDraftIncarnation(thread), handoff.incarnation) ||
          Date.parse(handoff.expiresAt) <= Date.now() ||
          draft.pendingDesignHandoffs?.[handoff.snapshotId] !== handoff ||
          draft.historyLoading ||
          draft.historyRestorationPending ||
          draft.historyRestorationFailed ||
          draft.scheduledTaskLoading ||
          draft.pendingUserInput ||
          draft.pendingApproval ||
          isComposingRef.current ||
          threadContext.getStreamData(threadId).isLoading ||
          liveSubmitPreparingThreads.has(threadId)
        )
          return
        return draft
      }

      const before = currentDraft()
      if (!before) return
      const requestedSkill = action === "prompt" ? undefined : handoff.skill
      const existingSkill = before.draftSkill
      if (
        action === "prefill" &&
        (before.draftInput.trim() ||
          before.draftAttachments.length ||
          before.draftMentionedWorkspaceFiles.length ||
          existingSkill ||
          before.draftBuiltinBrowser ||
          before.draftBotReplyTo ||
          before.draftBotMentions?.length)
      )
        return
      if (
        requestedSkill &&
        (before.draftBuiltinBrowser ||
          (existingSkill &&
            (existingSkill.name !== requestedSkill.name ||
              existingSkill.path !== requestedSkill.path)))
      ) {
        toast.info("当前草稿已有技能或能力。可仅插入设计提示。")
        return
      }

      let skill: NonNullable<typeof selectedSkill> | undefined
      if (requestedSkill) {
        try {
          const catalog = await revalidateSkillCatalog(useAppStore.getState().pluginVersion)
          if (!currentDraft()) return
          if (isSkillCatalogFresh(catalog, useAppStore.getState().pluginVersion)) {
            const { skills, disabledSkillIds } = projectChatSkillCatalog(catalog)
            const match = findDesignHandoffSkill(requestedSkill, skills, disabledSkillIds)
            if (match) skill = { name: match.name, path: match.path, restored: true }
          }
        } catch {
          if (!currentDraft()) return
        }
        if (!skill) {
          toast.info("所选技能暂不可用。可仅插入设计提示，或重试。")
          return
        }
      }

      const latest = currentDraft()
      if (
        !latest ||
        latest.draftInput !== before.draftInput ||
        latest.draftSkill !== before.draftSkill ||
        latest.draftBuiltinBrowser !== before.draftBuiltinBrowser ||
        (action === "prefill" &&
          (latest.draftAttachments.length ||
            latest.draftMentionedWorkspaceFiles.length ||
            latest.draftBotReplyTo ||
            latest.draftBotMentions?.length))
      )
        return
      const previous = latest.draftInline && inlineDisplay(latest.draftInline.parts) === latest.draftInput
        ? latest.draftInline : inline.current(latest.draftInput)
      const next = appendDesignPrompt(previous, handoff.prompt)
      if (next.parts.reduce((n, part) => n + (part.type === "attachment" ? 0 : part.text.length), 0) > MAX_INPUT_CHARS) {
        toast.error("插入后会超过消息长度上限。可复制提示后编辑。")
        return
      }
      const actions = threadContext.getThreadActions(threadId)
      if (inlineEnabled) inline.restore(next)
      actions.setDraftInput(inlineDisplay(next.parts), undefined, undefined, inlineEnabled ? next : undefined)
      if (skill && !existingSkill) actions.setDraftSkill(skill)
      actions.setDesignHandoff(handoff.snapshotId)
    },
    [canUseDesignHandoff, inline, inlineEnabled, threadContext, threadId]
  )

  const confirmDesignHandoff = useCallback((ref: SnapshotRef) => {
    const draft = threadContext.getThreadState(threadId)
    const handoff = draft.pendingDesignHandoffs?.[ref.snapshotId]
    if (handoff && draft.workspacePath &&
      (handoff.workspacePath !== draft.workspacePath || handoff.expiresAt !== ref.expiresAt)) {
      threadContext.getThreadActions(threadId).setDesignHandoff(ref.snapshotId, {
        ...handoff, workspacePath: draft.workspacePath, expiresAt: ref.expiresAt
      })
    }
  }, [threadContext, threadId])

  const [rejectedDesignDraft, setRejectedDesignDraft] = useState<{
    threadId: string
    ids: string[]
    text: string
    queuedId?: string
  }>()

  const visibleRejectedDesignDraft = rejectedDesignDraft?.threadId === threadId &&
    (rejectedDesignDraft.queuedId
      ? queuedMessages.find(message => message.id === rejectedDesignDraft.queuedId)?.text
      : previewInput.trim()) === rejectedDesignDraft.text ? rejectedDesignDraft : undefined
  useEffect(() => {
    if (rejectedDesignDraft && !visibleRejectedDesignDraft) {
      setRejectedDesignDraft(current => current === rejectedDesignDraft ? undefined : current)
    }
  }, [rejectedDesignDraft, visibleRejectedDesignDraft])

  const clearRejectedDesignDraft = useCallback((text: string, queuedId?: string) => {
    setRejectedDesignDraft(current =>
      current?.threadId === threadId && current.text === text && current.queuedId === queuedId
        ? undefined : current
    )
  }, [threadId])

  async function openSideQuestion(question: string, clearComposer = true) {
    if (question.length > MAX_INPUT_CHARS) {
      toast.error(`辅助问题超过 ${MAX_INPUT_CHARS.toLocaleString()} 字符，请精简后发送。`)
      return
    }
    if (question && (!currentModel || !models.some(model => model.id === currentModel && model.available))) {
      toast.error("请先选择可用的模型。")
      return
    }
    if (!question && clearComposer) {
      const app = useAppStore.getState()
      const { selected: selectedTabs, fullSideView } = useBtwChat.getState()
      const selected = selectedTabs[threadId]
      if (selected && !isBtwSubmissionBlocked(selected) && (app.rightModule !== "btw" || app.rightPanelCollapsed)) {
        const completeFocus = prepareBtwComposerFocus(threadId)
        if (fullSideView?.parentId === threadId && fullSideView.showMain) {
          useBtwChat.setState({ fullSideView: { parentId: threadId, showMain: false } })
        }
        useAppStore.setState({ rightModule: "btw", rightPanelCollapsed: false })
        setInput("")
        completeFocus(selected)
        return selected
      }
    }
    const requestKey = JSON.stringify([threadId, question])
    const pending = openingSideRequests.get(requestKey)
    const completeFocus = clearComposer ? prepareBtwComposerFocus(threadId) : undefined
    const history = !pending && question ? preparePromptHistory(historyWorkspace, input) : undefined
    const request = pending ?? openBtw(threadId, currentModel || "", question ? {
      text: question,
      context: threadContext,
      settleHistory: workspace => {
        if (isSameGitWorkspacePath(historyWorkspace, workspace)) history?.accept()
        else history?.discard()
      }
    } : undefined)
      .catch(error => {
        toast.error(error instanceof Error ? error.message : "无法创建辅助对话。")
        return undefined
      })
    if (!pending) openingSideRequests.set(requestKey, request)
    let openedId: string | undefined
    try {
      openedId = await request
      if (openedId && clearComposer && threadContext.getThreadState(threadId).draftInput === input) setInput("")
      return openedId
    } finally {
      if (!openedId) history?.discard()
      if (!pending) openingSideRequests.delete(requestKey)
      completeFocus?.(openedId)
    }
  }

  async function addSideSelection(reference: BtwReference) {
    if (reference.text.length > 8000) {
      toast.error("每条选区最多 8,000 字。")
      return
    }
    const completeFocus = prepareBtwComposerFocus(threadId)
    let focusedId: string | undefined
    try {
      const side = useBtwChat.getState()
      const selected = useAppStore.getState().rightModule === "btw" ? side.selected[threadId] : undefined
      const id = selected && !isBtwSubmissionBlocked(selected) && side.tabs.some(tab => tab.parentId === threadId && tab.id === selected)
        ? selected : await openSideQuestion("", false)
      if (!id || isBtwSubmissionBlocked(id)) return
      const target = threadContext.getThreadState(id)
      if (target.pendingApproval || target.pendingUserInput) {
        toast.error("请先处理辅助对话中的待办请求。")
        return
      }
      addBtwReference(id, reference)
      // A newly created tab already opens through openBtw if navigation stayed current.
      if (id === selected) useAppStore.getState().setRightPanelCollapsed(false)
      focusedId = id
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法添加选区。")
    } finally {
      completeFocus(focusedId)
    }
  }

  const applySlashCommand = (command: SlashCommandItem) => {
    if (command.id === "btw") {
      if (btwAvailable) void openSideQuestion("")
      return
    }
    applyComposerCommand(command)
  }

  const applyComposerCommand = useCallback(
    (command: SlashCommandItem) => {
      if (isBuiltinBrowserCommandSelection(command)) {
        setSelectedSkill(null)
        setSelectedBuiltinBrowser(true)
        clearCapabilityQuery()
        slashResetSelection()
        return
      }

      const nextInput = command.insertText
      setInput(nextInput)
      slashResetSelection()
      requestAnimationFrame(() => {
        const textarea = botInputRef.current ?? inputRef.current
        if (!textarea) return
        const cursor = command.id === "compact" ? 0 : nextInput.length
        if (command.id === "compact") textarea.focus()
        textarea.setSelectionRange(cursor, cursor)
      })
    },
    [clearCapabilityQuery, setInput, setSelectedBuiltinBrowser, setSelectedSkill, slashResetSelection]
  )

  function applyAtFileMention(file: AtFileSuggestion, editorRange?: { start: number; end: number }): void {
    if (managedTurnRef.current?.composerReadOnlyReason) return
    if (atFileMentions.mode.kind !== "at-file" || !workspacePath) return

    try {
      const selection = resolveAtFileSelection({
        allowImages: allowWorkspaceImages || Boolean(inspectBotMention),
        file,
        workspacePath,
        attachments: attachmentsRef.current,
        mentionedFiles: mentionedFilesRef.current,
        maxAttachments: MAX_ATTACHMENTS
      })
      if (selection.kind === "duplicate") {
        setError(`文件"${selection.filename}"已添加，跳过重复`)
        return
      }
      if (selection.kind === "limit") {
        setError(`最多只能添加 ${MAX_ATTACHMENTS} 个文件`)
        return
      }
      if (selection.kind === "unsupported") {
        // 这里直接拦住不支持类型，避免它进入 chip 之后又在发送时悄悄失效。
        setError(`@文件暂不支持 "${selection.filename}" 这种类型`)
        return
      }

      clearError()
      if (fileJobScope && !sideComposer &&
          (allowWorkspaceImages || managedTurn?.attachWorkspaceFile ||
            !isVisualDocumentPath(selection.mentionedFile.workspaceFilePath))) {
        const selected = [workspaceCandidateInput(selection.mentionedFile.workspaceFilePath, fileJobScope)]
        if (inlineEnabled) {
          void handleAttachmentInputs(selected, { start: atFileMentions.mode.startPos, end: atFileMentions.mode.endPos })
          inputRef.current?.focus({ preventScroll: true })
          return
        }
        if (editorRange && botInputRef.current) {
          void handleAttachmentInputs(selected, editorRange)
          return
        }
        void handleAttachmentInputs(selected)
      } else setMentionedFiles((prev) => {
        if (prev.some((candidate) => candidate.absolutePath === selection.mentionedFile.absolutePath)) {
          return prev
        }
        const next = [...prev, selection.mentionedFile]
        mentionedFilesRef.current = next
        return next
      })

      const { nextInput, nextCursor } = removeAtFileTokenFromInput(input, {
        startPos: atFileMentions.mode.startPos,
        endPos: atFileMentions.mode.endPos
      })

      setInput(nextInput)
      // An accessibility click can focus the suggestion that is about to disappear.
      if (sideComposer) inputRef.current?.focus({ preventScroll: true })
      requestAnimationFrame(() => {
        const textarea = botInputRef.current ?? inputRef.current
        if (!textarea) return
        textarea.setSelectionRange(nextCursor, nextCursor)
      })
    } catch {
      setError("@文件暂时不可用，请直接发送消息或改用普通附件。")
    }
  }

  const appendVisibleUserMessageWithTime = useCallback(
    async (
      content: string,
      options: { id?: string; layoutV2?: QueuedMessage["attachmentInputs"]; controls?: Pick<QueuedMessage, "skillBlock" | "builtinBrowser">; hasChatImages?: boolean; attachmentDelivery?: AttachmentDeliveryScope; contextLabel?: "requirement-workbench" } = {}
    ): Promise<Message> => {
      const userStartAt = new Date()
      const userMessage: Message = {
        id: options.id ?? crypto.randomUUID(),
        role: "user",
        ...(options.hasChatImages ? { hasChatImages: true as const } : {}),
        ...(options.attachmentDelivery ? { attachmentDelivery: options.attachmentDelivery } : {}),
        content: options.layoutV2?.partsV2 ? [attachmentDisplayBlock(content, attachmentLabelRanges(content, options.layoutV2), {
          fileInfoPositions: fileInfoPositions(options.layoutV2),
          skill: Boolean(options.controls?.skillBlock?.trim() && options.contextLabel !== "requirement-workbench" &&
            content.trimEnd().endsWith(options.controls.skillBlock.trim())),
          browser: options.controls?.builtinBrowser === true
        })] : content,
        created_at: userStartAt,
        start_at: userStartAt,
        end_at: userStartAt,
        contextLabel: options.contextLabel
      }
      appendMessage(userMessage)
      return userMessage
    },
    [appendMessage]
  )

  const showGoalControlNotice = useCallback((rawMessage?: string): void => {
    const message = formatGoalEventMessage(rawMessage ?? "").trim()
    if (!message) return
    if (message.startsWith("✓ Goal 已完成") || message.startsWith("Goal 已完成")) {
      toast.success(message)
      return
    }
    if (
      message.startsWith("Goal 已暂停") ||
      message.startsWith("Ⅱ Goal 已暂停") ||
      message.startsWith("Goal 等待补充信息")
    ) {
      toast.warning(message)
      return
    }
    toast.info(message)
  }, [])

  const submitGoalResumeCommand = useCallback(async (): Promise<void> => {
    if (managedTurnRef.current?.composerReadOnlyReason) return
    if (!stream || historyLoading || isLoading || scheduledTaskLoading) return
    if (!tryAcquireSubmitInFlightLock(submitInFlightRef, true, threadId)) return
    try {
      const pendingApprovalRecord = pendingApproval as unknown as Record<string, unknown> | null
      if (pendingApproval && !pendingApprovalRecord?._orchestratorRequestId) {
        setError("当前有待审批操作，请先处理审批卡片，再发送 /goal resume。")
        return
      }
      if (threadError) {
        clearError()
      }
      if (!currentModel) {
        setError("请先在下方选择模型后再继续 goal。")
        return
      }
      const selectedModel = models.find((m) => m.id === currentModel)
      if (!selectedModel) {
        setError("当前线程模型不存在，请重新选择模型。")
        return
      }
      if (!selectedModel.available) {
        setError(selectedModel.unavailableReason || QUEUE_MODEL_UNAVAILABLE_ERROR)
        return
      }
      if (!workspacePath) {
        setError("请先选择一个工作区文件夹再继续 goal。")
        return
      }
      setInput("")
      setAttachments([])
      setMentionedFiles([])
      setSelectedSkill(null)
      insertLog("send: /goal resume")
      const userMessage = await appendVisibleUserMessageWithTime("/goal resume")
      await stream.submit(
        {
          messages: [{ type: "human", content: "/goal resume" }]
        },
        {
          trackCompactOutcome: compactEnabled,
          visibleUserMessageId: userMessage.id,
          config: {
            configurable: { thread_id: threadId, model_id: currentModel }
          }
        }
      )
    } finally {
      releaseSubmitInFlightLock(submitInFlightRef, true, threadId)
    }
  }, [
    clearError,
    compactEnabled,
    currentModel,
    historyLoading,
    isLoading,
    models,
    pendingApproval,
    scheduledTaskLoading,
    setError,
    setAttachments,
    setInput,
    setMentionedFiles,
    setSelectedSkill,
    appendVisibleUserMessageWithTime,
    stream,
    threadError,
    threadId,
    workspacePath
  ])

  const applyGoalPanelCommand = useCallback(
    (command: string) => {
      if (managedTurnRef.current?.composerReadOnlyReason) return
      if (historyLoading) {
        toast.warning("线程历史正在恢复，请稍后再操作 Goal。")
        return
      }
      if (command === "/goal resume") {
        if (isLoading || scheduledTaskLoading) {
          toast.warning("当前任务运行中，请等待完成后再继续 Goal。")
          return
        }
        void submitGoalResumeCommand()
        return
      }
      if (isLoading && !goalControlAllowedWhileLoading) {
        toast.warning("当前任务运行中，请等待完成后再操作 Goal。")
        return
      }
      void (async () => {
        const route = resolveGoalControlSubmitRoute({
          isGoalControlCommand: true,
          isLoading,
          historyLoading,
          hasActiveGoal: hasActiveGoalRunning,
          goalControlAllowedWhileLoading
        })
        if (!route.shouldUseGoalControlPlane) {
          toast.warning("当前任务运行中，请等待完成后再操作 Goal。")
          return
        }
        const shouldLockGoalControl = route.shouldUseSubmitLock
        if (!tryAcquireSubmitInFlightLock(submitInFlightRef, shouldLockGoalControl, threadId)) {
          return
        }
        try {
          if (threadError) {
            clearError()
          }
          insertLog("send: " + command)
          const result = await window.api.agent.goalControl(threadId, command)
          if (command === "/goal" || command === "/goal status") {
            setGoalDetailsOpen(true)
          }
          if (!route.isSideChannelGoalControl) {
            showGoalControlNotice(
              (command === "/goal" || command === "/goal status") && result.notice?.goalId
                ? "Goal 状态已刷新。"
                : result.notice?.message
            )
          }
          void refreshGoalUi({ includeEvents: true })
          if (
            pendingApproval &&
            isGoalTerminatingControlCommandInput(command) &&
            result.terminatedCurrentRun
          ) {
            const approvalAny = pendingApproval as unknown as Record<string, unknown>
            if (approvalAny._orchestratorRequestId) {
              window.api.sandbox.sendApprovalDecision({
                requestId: approvalAny._orchestratorRequestId as string,
                type: "reject",
                tool_call_id: pendingApproval.tool_call?.id || ""
              })
            }
            setPendingApproval(null)
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "Goal 控制命令执行失败。"
          setError(message)
        } finally {
          releaseSubmitInFlightLock(submitInFlightRef, shouldLockGoalControl, threadId)
        }
      })()
    },
    [
      clearError,
      hasActiveGoalRunning,
      goalControlAllowedWhileLoading,
      historyLoading,
      isLoading,
      pendingApproval,
      refreshGoalUi,
      setError,
      setPendingApproval,
      showGoalControlNotice,
      submitGoalResumeCommand,
      scheduledTaskLoading,
      threadError,
      threadId
    ]
  )

  const imageReceiptCandidates = useMemo(() => {
    if (managedTurn || historyOnly || !currentThread) return []
    const incarnation = threadIncarnationKey(threadDraftIncarnation(currentThread))
    return queuedMessages.filter(({ imageDelivery, parkedForConversationLink }) =>
      !parkedForConversationLink && imageDelivery?.frozen && imageDelivery.incarnation === incarnation &&
      isSameGitWorkspacePath(imageDelivery.workspacePath, workspacePath))
  }, [currentThread, historyOnly, managedTurn, queuedMessages, workspacePath])
  const imageReceiptKey = imageReceiptCandidates.length
    ? JSON.stringify([threadId, imageReceiptCandidates.map(message => [message.id, message.updated_at.getTime()])
      .sort(([left], [right]) => String(left).localeCompare(String(right)))])
    : ""
  // Unconfirmed deliveries fence the FIFO independently of the dismissible chat error.
  const checkingImageReceipts = imageReceiptKey !== "" && checkedImageReceiptKey !== imageReceiptKey
  const imageReceiptCheckPending = checkingImageReceipts ||
    imageReceiptCandidates.some(message => unconfirmedImageIds.has(message.id))
  const markImageReview = useCallback((id: string, needed: boolean) => {
    setUnconfirmedImageIds(previous => {
      if (previous.has(id) === needed) return previous
      const next = new Set(previous)
      if (needed) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])
  const activeImageReceipt = observedImageReceipt?.threadId === threadId &&
    imageReceiptCandidates.some(message => message.id === observedImageReceipt.id)
      ? observedImageReceipt : null
  const setImageQueueError = useCallback((id: string, message: string, preflightModel?: string) => {
    imageQueueErrors.set(threadId, { id, message, preflightModel })
    setError(message)
  }, [setError, threadId])
  const clearImageQueueError = useCallback((id: string) => {
    markImageReview(id, false)
    const saved = imageQueueErrors.get(threadId)
    if (saved?.id !== id) return
    imageQueueErrors.delete(threadId)
    if (threadContext.getThreadState(threadId).error === saved.message) clearError()
  }, [clearError, markImageReview, threadContext, threadId])
  const reportQueuedImageFailure = useCallback((queuedId: string, attributedId?: string) => {
    const failedId = threadContext.getThreadState(threadId).failedRepetitionMessageId
    if (failedId && (failedId === queuedId || failedId === attributedId)) return
    if (attributedId || compactEnabled) recordCompactTurnOutcome(attributedId ?? queuedId, "failed")
    setError("图片消息已接纳，但本次运行失败，请查看会话记录。")
  }, [compactEnabled, recordCompactTurnOutcome, setError, threadContext, threadId])

  // Submit from the next render so @file positions, preview, and guards all see the edited draft.
  const pendingDesignRetry = useRef<{ threadId: string; source: string; workspace: typeof workspacePath } | null>(null)
  useLayoutEffect(() => {
    const pending = pendingDesignRetry.current
    if (!pending) return
    pendingDesignRetry.current = null
    if (pending.threadId !== threadId || pending.workspace !== workspacePath || readOnly || !visible) return
    const draft = threadContext.getThreadState(threadId)
    if (draft.draftInput !== input || pending.source !== imageComposerSource(draft,
      inlineEnabled ? inline.semanticParts(input, draft.draftInline) : undefined)) return
    inputRef.current?.form?.requestSubmit()
  })

  const [waitingForMention, setWaitingForMention] = useState<AbortController>()
  const [waitingForFiles, setWaitingForFiles] = useState<ReturnType<typeof waitForComposerFiles>>()
  const mayWaitForFiles = window.api.attachmentOnDemand && window.api.file.attachmentQa &&
    documentAccess && (inlineEnabled || importScope?.kind === "bot") && !effectiveInputDisabled && !!stream
  const fileSubmitVersion = () => JSON.stringify([
    inlineKey, currentModel, draftEndpointPolicy, agentMode,
    inlineEnabled ? inline.parts(input) : [input, anchorParts, importScope], mentionedFiles,
    selectedSkill, selectedBuiltinBrowser, draftBotReplyTo, draftBotMentions, sideReferences
  ])
  useLayoutEffect(() => () => waitingForMention?.abort(), [waitingForMention, inlineKey, input, mayWaitForFiles])
  // Use the render after handoff, with the accepted cards, current route and
  // normal submit guards. A cancelled wait leaves the files in the composer.
  useLayoutEffect(() => {
    if (!waitingForFiles) return
    const editor = inputRef.current ?? botInputRef.current
    if (!mayWaitForFiles || !editor || editor.value !== input || compositionDraft.current ||
        ("composing" in editor && editor.composing)) {
      waitingForFiles.cancel()
      setWaitingForFiles(undefined)
      return
    }
    const draft = threadContext.getThreadState(threadId)
    if (draft.draftAttachments !== attachments) return
    const result = waitingForFiles.check(fileJobs.controller.snapshot(), attachments, fileSubmitVersion())
    if (result === "waiting") return
    setWaitingForFiles(undefined)
    if (result === "send") editor.form?.requestSubmit()
  })

  const currentSubmissionWorkspace = workspacePath
  const handleSubmit = async (
    e: Pick<Event, "preventDefault">, defaultText = ""
  ): Promise<void> => {
    e.preventDefault()
    if (submissionBlocked) return
    const liveComposerSource = () => {
      const draft = threadContext.getThreadState(threadId)
      return imageComposerSource(draft, inlineEnabled
        ? inline.semanticParts(draft.draftInput, draft.draftInline) : undefined)
    }
    const shownAtSubmit = presentedDelivery.current
    if (attachments.some(file => file.selection &&
      (!selectionEntry || !fairTextEnabled(file.selection.entry) ||
        (file.selection.entry !== selectionEntry && !(selectionEntry === "bot-private" && file.selection.entry === "bot-new"))))) {
      setError("当前入口无法核实附件发送范围，草稿已保留。请移除后重新添加。")
      return
    }
    if (fileJobs.hasUnresolved()) {
      if (mayWaitForFiles && !defaultText && !liveSubmitPreparingThreads.has(threadId) &&
          !queuedDraftPreparationLock.current.has(threadId) && canAwaitFiles(fileJobs.controller.snapshot())) {
        setWaitingForFiles(waitForComposerFiles(fileJobs.controller.snapshot(), attachments, fileSubmitVersion()))
        return
      }
      toast.info("请等待读取完成，并重试或移除未就绪的文件。")
      return
    }
    if (surface === "btw" && (isBtwSubmissionBlocked(threadId) ||
      sideRestoring || getSideQuestion(threadId) !== undefined || liveSubmitPreparingThreads.has(threadId))) return
    if (managedTurnRef.current?.composerReadOnlyReason) return
    if (restoredBotDraftError) {
      setError(restoredBotDraftError)
      return
    }
    if (!managedTurn && attachments.some(file => file.botInputId &&
      (file.embeddedImageCount || ["image/png", "image/jpeg", "image/webp"].includes(file.mimeType)))) {
      setError("草稿里有 Bot 会话的图片。请移除这些附件，在当前聊天中重新添加后再发送。")
      return
    }
    const submissionParts = inlineEnabled && !defaultText ? inline.parts(input) : undefined
    const trimmedInput = defaultText || (submissionParts
      ? submissionParts.map(part => part.type === "text" ? part.text : "").join("") : input).trim()
    const legacyError = (inlineEnabled || surface === "bot") && !v2WriteEnabled && legacyLiteralAttachmentError(trimmedInput)
    if (legacyError) { setError(legacyError); return }
    const designReferences = referencedDesignSnapshots(trimmedInput)
    const keepDesignDraft = designReferences.length > 0
    if (manualCompactionRunning) return
    const compactInstructions = parseCompactCommand(trimmedInput)
    if (compactInstructions !== null) {
      if (readOnly || composerReadOnly || historyLoading || contextReminderPending) return
      const botWorkId = managedTurn?.manualCompactionWorkId
      if (surface === "btw" || ((managedTurn || surface === "bot") && !botWorkId)) {
        toast.info("此会话暂不支持手动压缩。")
        return
      }
      if (isLoading || pendingApproval || pendingUserInput || approvalQueue.length || queuedMessages.length ||
          imageReceiptCheckPending || activeImageReceipt || submitInFlightRef.current.has(threadId)) {
        toast.info("请等当前任务和队列处理完后再压缩。")
        return
      }
      if (hasPendingFilePayload || selectedSkill || selectedBuiltinBrowser || keepDesignDraft || draftBotReplyTo ||
          submissionParts?.some(part => part.type !== "text")) {
        toast.info("压缩要求只支持文字，请先移除附件、引用或已选功能。")
        return
      }
      try {
        const result = botWorkId
          ? await compactContext(compactInstructions, botWorkId)
          : await compactContext(compactInstructions)
        if ((result === "completed" || result === "empty") && threadContext.getThreadState(threadId).draftInput === input)
          setInput("")
        if (result === "empty" && currentThreadIdRef.current === threadId)
          toast.info("没有新的对话内容需要压缩。")
      } catch (error) {
        if (currentThreadIdRef.current === threadId)
          toast.error(error instanceof Error
            ? error.message.replace(/^Error invoking remote method 'threads:compact': (?:Error: )?/, "")
            : "无法压缩上下文，请稍后重试。")
      }
      return
    }
    if (!defaultText && isBtwInput) {
      void openSideQuestion(trimmedInput.replace(/^\/(?:btw|side)\s*/i, ""))
      return
    }
    const isGoalSlashInput = /^\/goal(?:\s|$)/i.test(trimmedInput)
    const submitsSideReferences = !defaultText && !isGoalSlashInput && sideReferences.length > 0
    if (!managedTurn && !defaultText && !isGoalSlashInput &&
        (draftBotReplyTo || submitsSideReferences) && hasNarrowedAttachmentSelection(attachments)) {
      toast.error(SELECTION_REFERENCE_ERROR + " 草稿已保留。")
      return
    }
    let submittedHistoryWorkspace = defaultText ? null : historyWorkspace
    let workspacePath = currentSubmissionWorkspace
    let selectedBotMentions = !defaultText && managedTurn?.mentionOptions && !managedTurn.mentionOptions.filesOnly
      ? parseBotMessageMentions(trimmedInput, draftBotMentions, input.length - input.trimStart().length)
      : []
    if (
      managedTurn?.textOnlyReason &&
      (hasPendingFilePayload || selectedSkill || selectedBuiltinBrowser)
    ) {
      setError(managedTurn.textOnlyReason)
      return
    }
    if (surface === "btw" && isGoalSlashInput) {
      setError("辅助对话暂不支持 Goal。")
      return
    }
    const queueRestoredDraft = restoredBotDraft && !managedTurn && !defaultText && !isGoalSlashInput
    const shouldOpenGoalDetailsForStatus = /^\/goal(?:\s+status)?\s*$/i.test(trimmedInput)
    // Defense-in-depth: every current trigger already short-circuits while the
    // popover is open — the send button is disabled, and handleKeyDown's
    // popover branch returns before reaching handleSubmit. Kept here so any
    // future invoker (hotkey, programmatic call) can't accidentally ship the
    // literal "/xxx" text as a message.
    if (managedTurn && isGoalSlashInput) {
      setError(
        managedTurn.ownerConversation
          ? "关联任务由同一 Bot 调度。使用 Goal 控制前，请在会话顶部解除任务关联；原消息与设置会保留。"
          : "Bot 工作区暂不支持 Goal 控制命令。请直接描述任务，或在原工作台使用这些命令。"
      )
      return
    }
    if (slash.mode.kind === "slash" && !isBareGoalSlashCommandInput(trimmedInput)) return
    if (readOnly) return
    if (contextReminderPending) return
    if (managedTurn?.submitDraft && queuedMessages.length >= (managedTurn.maxPendingDrafts ?? 32)) {
      setError("待确认消息已满，请先处理已有消息后再发送。")
      return
    }
    // A plain (non-/goal) message submitted while the thread is busy — running,
    // or a tool approval is pending — is parked in the draft queue instead of
    // being blocked (running) or interrupting the run (approval). Every /goal
    // input keeps its existing routing, so goals mode is untouched.
    //
    // A pump-held lock counts as busy before isLoading updates, so a genuinely new
    // message queues behind it. A normal live submit preparing @file attachments
    // does not: a rapid second Enter still sees the original input and must hit the
    // shared lock below instead of enqueuing a duplicate draft.
    const shouldQueueBehindSubmit = shouldQueueBehindInFlightSubmit({
      hasInFlightSubmit: submitInFlightRef.current.has(threadId),
      isLiveSubmitPreparing: liveSubmitPreparingThreads.has(threadId)
    })
    const willEnqueueWhileBusy =
      !managedTurn &&
      !isGoalSlashInput &&
      (isLoading || imageReceiptCheckPending || Boolean(activeImageReceipt) || Boolean(pendingApproval) || approvalQueue.length > 0 || shouldQueueBehindSubmit ||
        (!queueAutoDrainSuppressed && !!editingQueueId && nextOrdinaryQueuedMessage(queuedMessages)?.id === editingQueueId))
    if (
      (!trimmedInput && !hasPendingFilePayload && !sideReferences.length && !selectedSkill && !selectedBuiltinBrowser) ||
      historyLoading ||
      (managedTurn && managedAttachmentPendingRef.current) ||
      (isLoading && !managedTurn && !allowSubmitWhileLoading && !willEnqueueWhileBusy) ||
      !stream
    )
      return

    // 硬上限:正文超过 MAX_INPUT_CHARS 字符时拒绝发送并提示,保留输入不清空。
    if (trimmedInput.length > MAX_INPUT_CHARS) {
      setError(
        `消息长度 ${trimmedInput.length.toLocaleString()} 字符,超过上限 ${MAX_INPUT_CHARS.toLocaleString()} 字符。请精简后再发送,或将长内容作为文件上传。`
      )
      return
    }

    const goalControlWithPendingTransport =
      hasPendingGoalTransportPayload &&
      isGoalSlashTransportSensitiveControlCommandInput(trimmedInput)
    if (goalControlWithPendingTransport) {
      setError(
        "附件、显式技能和内置浏览器模式不会用于 /goal 控制命令。请先移除它们，或改成 /goal <目标/完成条件>。"
      )
      return
    }

    const bypassGoalControlValidation = isGoalSlashControlCommandInput(trimmedInput)
    const goalControlRoute = resolveGoalControlSubmitRoute({
      isGoalControlCommand: bypassGoalControlValidation,
      isLoading,
      historyLoading,
      hasActiveGoal: hasActiveGoalRunning,
      goalControlAllowedWhileLoading
    })
    const isSideChannelGoalControl = goalControlRoute.isSideChannelGoalControl

    if (goalControlRoute.shouldUseGoalControlPlane) {
      const shouldLockGoalControl = goalControlRoute.shouldUseSubmitLock
      if (!tryAcquireSubmitInFlightLock(submitInFlightRef, shouldLockGoalControl, threadId)) return
      const history = preparePromptHistory(submittedHistoryWorkspace, trimmedInput)
      try {
        if (threadError) {
          clearError()
        }
        setInput("")
        if (shouldOpenGoalDetailsForStatus) {
          setGoalDetailsOpen(true)
        }
        insertLog("send: " + trimmedInput)
        const goalControlResult = await window.api.agent.goalControl(threadId, trimmedInput)
        if (goalControlResult.handled && isSameGitWorkspacePath(submittedHistoryWorkspace, threadContext.getThreadState(threadId).workspacePath)) history?.accept()
        if (!isSideChannelGoalControl) {
          showGoalControlNotice(
            shouldOpenGoalDetailsForStatus && goalControlResult.notice?.goalId
              ? "Goal 状态已刷新。"
              : goalControlResult.notice?.message
          )
        }
        void refreshGoalUi({ includeEvents: true })
        if (
          shouldClearPendingApprovalAfterGoalControl({
            hasPendingApproval: Boolean(pendingApproval),
            isTerminatingControlCommand: isGoalTerminatingControlCommandInput(trimmedInput),
            terminatedCurrentRun: goalControlResult.terminatedCurrentRun
          })
        ) {
          const approval = pendingApproval
          if (!approval) return
          const approvalAny = approval as unknown as Record<string, unknown>
          if (approvalAny._orchestratorRequestId) {
            window.api.sandbox.sendApprovalDecision({
              requestId: approvalAny._orchestratorRequestId as string,
              type: "reject",
              tool_call_id: approval.tool_call?.id || ""
            })
          }
          setPendingApproval(null)
        }
      } finally {
        history?.discard()
        releaseSubmitInFlightLock(submitInFlightRef, shouldLockGoalControl, threadId)
      }
      return
    }

    // The submit-in-flight lock is held for the ENTIRE duration of the active run
    // (stream.submit resolves only when the run ends). Enqueuing a draft doesn't
    // call stream.submit, so it must NOT contend for that lock — otherwise a draft
    // submitted mid-run can never acquire it and is silently dropped. (This mirrors
    // how side-channel /goal control commands also bypass the lock.)
    // A queued attachment read may still own the draft after the previous run ends.
    if (queuedDraftPreparationLock.current.has(threadId)) {
      toast.info("上一条消息正在准备附件，请稍后再发送。")
      return
    }
    const shouldLockSubmit =
      shouldUseSubmitInFlightLock({ isSideChannelGoalControl }) && !willEnqueueWhileBusy
    if (!tryAcquireSubmitInFlightLock(submitInFlightRef, shouldLockSubmit, threadId)) return
    if (shouldLockSubmit) liveSubmitPreparingThreads.add(threadId)
    const shouldLockQueuedDraftPreparation = willEnqueueWhileBusy
    if (!tryAcquireSubmitInFlightLock(queuedDraftPreparationLock, shouldLockQueuedDraftPreparation, threadId)) {
      releaseSubmitInFlightLock(submitInFlightRef, shouldLockSubmit, threadId)
      return
    }
    const queuedSubmitFocus = willEnqueueWhileBusy || queueRestoredDraft ? document.activeElement : null
    let history = preparePromptHistory(submittedHistoryWorkspace, trimmedInput)
    const stagedSubmitImages: string[] = []
    let releaseImageSource: (() => void) | undefined
    let unsubmittedOriginals: string[] = []

    try {
      if (keepDesignDraft) {
        const source = liveComposerSource()
        const problem = await validateDesignDraft(threadId, designReferences)
        if (currentThreadIdRef.current !== threadId || liveComposerSource() !== source) return
        if (problem) {
          setRejectedDesignDraft({ threadId, ids: designReferences, text: trimmedInput })
          setError(problem)
          return
        }
        if (!defaultText && threadContext.getThreadState(threadId).draftInput !== input) return
        setRejectedDesignDraft(undefined)
      }
      const pendingApprovalRecord = pendingApproval as unknown as Record<string, unknown> | null
      if (
        pendingApproval &&
        !pendingApprovalRecord?._orchestratorRequestId &&
        isGoalSlashResumeCommandInput(trimmedInput)
      ) {
        setError("当前有待审批操作，请先处理审批卡片，再发送 /goal resume。")
        return
      }

      if (!bypassGoalControlValidation) {
        if (!currentModel) {
          setError(
            managedTurn
              ? "Bot 尚未配置可用模型，请配置模型后再发送。"
              : "请先在下方选择模型后再发送消息。"
          )
          return
        }

        const selectedModel = models.find((m) => m.id === currentModel)
        if (!selectedModel && !(draftHasVisuals && !models.length)) {
          setError("当前线程模型不存在，请重新选择模型。")
          return
        }

        if (selectedModel && !selectedModel.available) {
          setError(selectedModel.unavailableReason || QUEUE_MODEL_UNAVAILABLE_ERROR)
          return
        }

        if (!workspacePath && resolveSubmitWorkspace) {
          const source = liveComposerSource()
          try {
            workspacePath = await resolveSubmitWorkspace()
          } catch (error) {
            setError(error instanceof Error ? error.message : "准备工作区失败")
            return
          }
          if (!chatViewMountedRef.current || currentThreadIdRef.current !== threadId || liveComposerSource() !== source) return
          if (!defaultText && !submittedHistoryWorkspace) {
            submittedHistoryWorkspace = normalizeGitWorkspacePathKey(workspacePath) || "/"
            history = preparePromptHistory(submittedHistoryWorkspace, trimmedInput)
          }
        }
        if (!workspacePath) {
          setError("请先选择一个工作区文件夹再发送消息。")
          return
        }
      }

      // Solo/Multi differ only in thread metadata. Wait before claiming and
      // clearing the composer so a failed mode save cannot send under the old
      // policy or lose the user's draft.
      const pendingModeSave = agentModeSaveRef.current
      try {
        await pendingModeSave
      } catch {
        toast.error("Agent 模式保存失败，消息未发送；再次发送将使用原模式")
        return
      }
      let skill: SkillMetadata | null = null
      if (selectedSkill && (restoredBotDraft || "restored" in selectedSkill)) {
        try {
          const catalog = await revalidateSkillCatalog(useAppStore.getState().pluginVersion)
          const draft = threadContext.getThreadState(threadId)
          if (currentThreadIdRef.current !== threadId || draft.workspacePath !== workspacePath ||
              draft.draftSkill !== selectedSkill || draft.draftInput !== input ||
              draft.draftAttachments !== attachments || draft.draftMentionedWorkspaceFiles !== mentionedFiles ||
              draft.draftBotReplyTo !== draftBotReplyTo || draft.draftBotMentions !== draftBotMentions ||
              draft.draftBuiltinBrowser !== selectedBuiltinBrowser || managedTurnRef.current?.composerReadOnlyReason)
            return
          if (!isSkillCatalogFresh(catalog, useAppStore.getState().pluginVersion)) {
            toast.error("技能目录正在更新，草稿已保留，请稍后重试。")
            return
          }
          const projected = projectChatSkillCatalog(catalog, {
            harnessScoped: surface === "harness-project" || surface === "harness-feature-session" ||
              Boolean(harnessFeatureBinding),
            preferredPlugin: skillsHarnessPreferredPlugin
          })
          skill = findEnabledSkillSelection(selectedSkill, projected.skills, projected.disabledSkillIds) ?? null
          if (!skill) {
            toast.error("原技能已不可用，草稿已保留。可移除该技能选择后继续编辑。")
            return
          }
        } catch {
          toast.error("暂时无法核对原技能，草稿已保留，请重试。")
          return
        }
      } else {
        skill = selectedSkill
      }
      const claimedReply = surface === "bot" || (!defaultText && !isGoalSlashInput)
        ? draftBotReplyTo : undefined
      let replyForSubmission = claimedReply
      if (!managedTurn && claimedReply?.role === "user") {
        const isCurrent = () => {
          const draft = threadContext.getThreadState(threadId)
          return chatViewMountedRef.current && currentThreadIdRef.current === threadId &&
            !readOnlyRef.current && !managedTurnRef.current && draft.workspacePath === workspacePath &&
            draft.draftInput === input && draft.draftBotReplyTo === claimedReply &&
            draft.draftAttachments === attachments && draft.draftMentionedWorkspaceFiles === mentionedFiles &&
            draft.draftSkill === selectedSkill && draft.draftBuiltinBrowser === selectedBuiltinBrowser
        }
        try {
          replyForSubmission = await revalidateOrdinaryBotReply(currentThread, claimedReply)
        } catch {
          if (isCurrent()) toast.error(ORDINARY_BOT_QUOTE_UNAVAILABLE)
          return
        }
        if (!isCurrent()) return
      }
      // Reset both the error message and its structured detail at turn start so
      // no stale diagnostics linger into the new turn.
      if (threadError || errorDetail) {
        clearError()
      }

      // When parking a draft mid-approval we deliberately do NOT reject the
      // pending approval — the run stays alive and the draft drains/steers later.
      if (!managedTurn && !willEnqueueWhileBusy && (pendingApproval || approvalQueue.length > 0)) {
        // P0 fix: notify main process to reject the pending approval instead of silently dropping it.
        // Otherwise the orchestrator's Promise hangs until the 5-minute timeout.
        for (const approval of [pendingApproval, ...approvalQueue].filter(Boolean)) {
          const approvalAny = approval as unknown as Record<string, unknown>
          if (approvalAny._orchestratorRequestId) {
            window.api.sandbox.sendApprovalDecision({
              requestId: approvalAny._orchestratorRequestId as string,
              type: "reject",
              tool_call_id: approval?.tool_call?.id || ""
            })
          }
        }
        if (pendingApproval) {
          setToolCallState(pendingApproval.tool_call?.id || "", { status: "rejected" })
        }
        clearPendingApprovals()
      }

      // Claim the current composer payload before @file IO. A second Enter sees
      // the preparation guard, while text typed during the await goes into a
      // fresh composer and is not cleared when this draft is enqueued.
      const browser = selectedBuiltinBrowser
      let claimedAttachments = attachments
      let claimedMentionedFiles = mentionedFiles
      const leading = previewInput.length - previewInput.trimStart().length
      const protectedRanges = defaultText ? [] : [...selectedBotMentions,
        ...splitTokens.map(({ start, end }) => ({ start: start - leading, end: end - leading }))]
      // Older selected chips and exact @paths typed without the picker use the same
      // item lifecycle as an explicit selection, before any part of the draft is cleared.
      if (fileJobScope && workspacePath && !sideComposer && (trimmedInput.includes("@") || mentionedFiles.length)) {
        const { paths, replacing } = workspaceMentionDraftView(trimmedInput, protectedRanges, mentionedFiles,
          workspacePath, workspaceFiles, attachments, allowWorkspaceImages || Boolean(managedTurn?.attachWorkspaceFile))
        if (paths.length) {
          const current = threadContext.getThreadState(threadId)
          if (!chatViewMountedRef.current || uploadDraftRef.current !== uploadDraft ||
              current.draftInput !== input || current.draftAttachments !== attachments ||
              current.draftMentionedWorkspaceFiles !== mentionedFiles) return
          const replaced = new Set(replacing)
          const pending = fileJobs.add(paths.map(path => workspaceCandidateInput(path, fileJobScope)), {
            replacedCount: replaced.size,
            claim: () => {
              if (!replaced.size) return
              claimedMentionedFiles = mentionedFiles.filter(file => !replaced.has(file))
              mentionedFilesRef.current = claimedMentionedFiles
              setMentionedFiles(claimedMentionedFiles)
            }
          })
          const wait = mayWaitForFiles && fileJobScope.kind === "bot" ? new AbortController() : undefined
          if (wait) setWaitingForMention(wait)
          const ids = wait ? await waitForFilePreparation(pending, wait.signal)
            .finally(() => setWaitingForMention(undefined)) : await pending
          if (!ids || wait?.signal.aborted) return
          const added = new Set<string>(ids)
          const draft = threadContext.getThreadState(threadId)
          if (fileJobs.hasUnresolved() || !chatViewMountedRef.current || uploadDraftRef.current !== uploadDraft ||
              draft.draftInput !== input || draft.draftMentionedWorkspaceFiles !== claimedMentionedFiles ||
              draft.draftSkill !== selectedSkill || draft.draftBotReplyTo !== draftBotReplyTo ||
              draft.draftBotMentions !== draftBotMentions || draft.draftBuiltinBrowser !== selectedBuiltinBrowser ||
              draft.draftAttachments.length !== attachments.length + added.size ||
              !draft.draftAttachments.every(file => attachments.includes(file) || added.has(fileJobId(file) ?? ""))) return
          // A typed @path can become a card only during submit. Let the user see its limits first.
          if (draft.draftAttachments.some(file => file.fileInfoOnly && added.has(fileJobId(file) ?? ""))) {
            toast.info("部分引用文件只能发送文件名和大小。请查看附件卡片，确认后再次发送。")
            return
          }
          if (draft.draftAttachments.some(file => added.has(fileJobId(file) ?? "") && needsTypedSelectionReview(file))) {
            toast.info("引用文件含图片或部分正文。请查看附件卡片，确认后再次发送。")
            return
          }
          claimedAttachments = draft.draftAttachments
        }
      }
      if (!managedTurn && hasNarrowedAttachmentSelection(claimedAttachments) &&
          await coordinatorBlocksSelection(trimmedInput)) {
        toast.error(COORDINATOR_SELECTION_ERROR + " 草稿已保留。")
        return
      }
      const keepImageDraft = claimedAttachments.some(file => attachmentImages(file).length) ||
        (allowWorkspaceImages && (mentionedFiles.some(file => isChatImagePath(file.workspaceFilePath) || isVisualDocumentPath(file.workspaceFilePath)) ||
          extractAtFileMentions(trimmedInput).some(path => isChatImagePath(path) || isVisualDocumentPath(path))))
      // A V1 write can also fail the current model's excerpt budget after a switch.
      const retainTextFiles = inlineEnabled && !submissionParts &&
        (claimedAttachments.some(file => file.content.length || file.fileInfoOnly) ||
          mentionedFiles.length > 0 || trimmedInput.includes("@"))
      const keepComposerDraft = keepDesignDraft || keepImageDraft || retainTextFiles ||
        claimedAttachments.some(file => file.deferredDocument) || Boolean(submissionParts &&
        (claimedAttachments.length || mentionedFiles.length || trimmedInput.includes("@") || /<\/?attachment\b/i.test(trimmedInput)))
      let imageSource: string | undefined
      // A retained text draft can also re-enter through the queue while the
      // live submit is still waiting for user_prompt_accepted.
      if (keepComposerDraft && !managedTurn && !sideComposer) {
        const state = threadContext.getThreadState(threadId)
        if (state.draftAttachments !== claimedAttachments || state.draftMentionedWorkspaceFiles !== claimedMentionedFiles ||
            (!defaultText && state.draftInput.trim() !== input.trim())) return
        imageSource = imageComposerSource(state, inlineEnabled ? inline.semanticParts(state.draftInput) : undefined)
        releaseImageSource = claimImageComposer(threadId, workspacePath, imageSource)
        if (!releaseImageSource) return
      }
      let rawMessage = trimmedInput
      const isFirstMessage = threadMessages.length === 0
      const isPlainWorkbenchSend =
        surface === "default" && !managedTurn && !willEnqueueWhileBusy &&
        !queueRestoredDraft && !isGoalSlashInput && !skill && !browser && !claimedReply &&
        !submitsSideReferences && claimedAttachments.length === 0 &&
        claimedMentionedFiles.length === 0 && !rawMessage.includes("@")
      // Bot drafts stay in the composer during preparation. Only the durable
      // outbox handoff below consumes them; IO or storage failure preserves the draft.
      if (!sideComposer && !managedTurn?.submitDraft && !queueRestoredDraft && !keepComposerDraft) {
        setInput("")
        if (claimedAttachments.length) setAttachments([])
        if (claimedMentionedFiles.length) setMentionedFiles([])
        if (skill) setSelectedSkill(null)
      }
      // The original composer payload is now atomically claimed. Any later
      // Enter belongs to newly typed input and should queue behind this submit
      // while @file IO is still running, rather than being silently ignored.
      // Keep quotes, side references and visual attachments claimed until their handoff commits.
      if (shouldLockSubmit && !sideComposer && !managedTurn?.submitDraft && !claimedReply && !queueRestoredDraft && !keepComposerDraft)
        liveSubmitPreparingThreads.delete(threadId)
      // 统一在 helper 里完成 @文件解析、内容读取、附件去重和文本清洗，
      // 这里仅消费结果，避免发送流程继续堆积细节分支。
      const atFileRequestToken = isPlainWorkbenchSend ? undefined : crypto.randomUUID()
      const atFileWorkspaceKey = normalizeWorkspacePathKey(workspacePath)
      if (atFileRequestToken) activeAtFilePreviewTokensRef.current.add(atFileRequestToken)
      let previewGeneration = 0
      const cancelAtFileReads = (): void => {
        if (!atFileRequestToken) return
        previewGeneration++
        void window.api.workspace.cancelFilePreview({
          lanePrefix: AT_FILE_PREVIEW_LANE,
          requestToken: atFileRequestToken
        })
      }
      const unsubscribePreviewClose = sideComposer && (claimedMentionedFiles.length || rawMessage.includes("@"))
        ? useBtwChat.subscribe((state, previous) => {
          if (state.tabs !== previous.tabs && isBtwSubmissionBlocked(threadId)) cancelAtFileReads()
        })
        : undefined
      let atFileResolution: Awaited<ReturnType<typeof resolveAtFileAttachments>>
      try {
        // A pasted @path can be submitted before the mention picker loads its index.
        let filesForSubmission = workspaceFiles
        if (sideComposer && workspacePath && !isWorkspaceFileScanSnapshot(workspacePath, workspaceFiles)) {
          const mentionPaths = extractAtFileMentions(rawMessage)
          const knownMentions = mentionPaths.length > 0 ? matchedWorkspaceMentions(rawMessage, workspaceFiles) : []
          if (knownMentions.length < mentionPaths.length) {
            const result = await loadBtwWorkspaceFiles(threadId, workspacePath).catch(() => null)
            if (isBtwSubmissionBlocked(threadId)) return
            if (result?.success && normalizeWorkspacePathKey(result.workspacePath) === atFileWorkspaceKey) {
              // Retain matches already reported by tools even if the scan omits them.
              filesForSubmission = [...knownMentions, ...matchedWorkspaceMentions(rawMessage, result.files)]
            }
          }
        }
        const attachWorkspaceFile = managedTurn?.attachWorkspaceFile
        const imageWorkspacePath = workspacePath
        atFileResolution = atFileRequestToken ? await resolveAtFileAttachments({
          rawMessage,
          protectedRanges,
          attachments: claimedAttachments,
          mentionedFiles: claimedMentionedFiles,
          workspacePath,
          workspaceFiles: filesForSubmission,
          maxAttachments: MAX_ATTACHMENTS,
          // File jobs already accounted for their model-specific excerpts. Keep legacy
          // preview-only reads bounded without shrinking the draft's accepted files.
          maxTotalChars: Math.max(DEFAULT_ATTACHMENT_TOTAL_CHARS,
            claimedAttachments.reduce((sum, file) => sum + file.content.length, 0)),
          ...(allowWorkspaceImages && imageWorkspacePath ? {
            readWorkspaceImage: async (filePath: string, maxLength: number) => {
              const assertCurrent = () => {
                if (!chatViewMountedRef.current || currentThreadIdRef.current !== threadId ||
                    normalizeWorkspacePathKey(workspacePathRef.current) !== atFileWorkspaceKey)
                  throw new Error("@图片所属会话或工作区已变更，请重新选择。")
              }
              assertCurrent()
              const attachment = await window.api.file.attachWorkspaceImage({ threadId, workspacePath: imageWorkspacePath, filePath, maxLength })
              stagedSubmitImages.push(...attachmentImages(attachment).map(image => image.id))
              assertCurrent()
              return attachment
            }
          } : {}),
          ...(attachWorkspaceFile ? {
            readWorkspaceAttachment: async (filePath: string, maxChars: number) => {
              const checkWorkspace = () => {
                if (normalizeWorkspacePathKey(workspacePathRef.current) !== atFileWorkspaceKey)
                  throw new Error("@文件所属工作区已变更，请重新选择。")
              }
              checkWorkspace()
              const id = filePath.startsWith("/") ? filePath.slice(1) : filePath
              const attachment = await attachWorkspaceFile(id, maxChars)
              checkWorkspace()
              return attachment
            }
          } : {}),
          readWorkspaceFile: async (filePath, maxChars) => {
            // A workspace can still change before the first user turn is
            // committed. Fence both sides of the async read so content from a
            // newly selected workspace is never attached under the old chip path.
            if (normalizeWorkspacePathKey(workspacePathRef.current) !== atFileWorkspaceKey) {
              return { success: false }
            }
            const generation = previewGeneration
            const result = await readBoundedWorkspaceMentionFile({
              maxChars,
              readPage: async (offset) => {
                // A late page from a timed-out file must not take the next file's preview lane.
                if (generation !== previewGeneration) return { success: false, error: "文件读取已取消。" }
                if (sideComposer && isBtwSubmissionBlocked(threadId)) return { success: false, error: "辅助对话已关闭。" }
                return window.api.workspace.readFilePreview({
                  source: { threadId, filePath },
                  offset,
                  lane: sideComposer ? `${AT_FILE_PREVIEW_LANE}:${atFileRequestToken}` : AT_FILE_PREVIEW_LANE,
                  requestToken: atFileRequestToken
                })
              }
            })
            return normalizeWorkspacePathKey(workspacePathRef.current) === atFileWorkspaceKey
              ? result
              : { success: false }
          },
          cancelWorkspaceFileReads: cancelAtFileReads
        }) : {
          cleanedMessage: rawMessage,
          textEdits: [],
          attachments: [],
          mentionCountLimitHit: false,
          mentionAttachmentLimitHit: false
        }
      } catch (error) {
        setError(error instanceof Error ? error.message : "无法保留所选 @文件，草稿已保留。")
        return
      } finally {
        unsubscribePreviewClose?.()
        if (atFileRequestToken) activeAtFilePreviewTokensRef.current.delete(atFileRequestToken)
        cancelAtFileReads()
      }
      if (isBtwSubmissionBlocked(threadId)) return
      const {
        cleanedMessage,
        attachments: selectedFiles,
        mentionCountLimitHit,
        mentionAttachmentLimitHit,
        warningMessage: atFileWarningMessage
      } = atFileResolution
      if (surface === "bot" && selectedFiles.some(file => file.deferredDocument)) {
        if (!documentAccess) {
          setError("当前聊天无法核实附件发送范围，草稿已保留。")
          return
        }
        try { assertBotDocumentSubmission(selectedFiles, "bot-private") }
        catch (error) {
          setError(error instanceof Error ? error.message : "文档原件已失效，请重新添加。")
          return
        }
      }
      let parsedAttachments = surface === "bot"
        ? withBotDocumentScope(selectedFiles, documentAccess ? attachments : []) : selectedFiles
      if (surface !== "bot" && selectedFiles.some(file => file.botInputId)) {
        try {
          parsedAttachments = selectedFiles.map(ordinarySubmissionFile)
        } catch (error) {
          setError(error instanceof Error ? error.message : "请在当前聊天中重新添加附件。")
          return
        }
      }
      const useOrdered = v2WriteEnabled && submissionParts && surface !== "bot" &&
        (parsedAttachments.length > 0 || /<\/?attachment\b/i.test(rawMessage))
      let resolvedAttachments = useOrdered ? parsedAttachments.map(file => file.attachmentId ? file :
        { ...file, attachmentId: crypto.randomUUID() }) : parsedAttachments
      const ordered = useOrdered ? resolveSubmissionParts(submissionParts!, resolvedAttachments,
        rawMessage, atFileResolution.textEdits) : undefined

      const legacyInput = attachmentUserText(rawMessage, cleanedMessage,
        [...atFileResolution.textEdits, ...selectedBotMentions])
      const botParts = v2WriteEnabled && surface === "bot"
        ? botSubmissionParts("private:" + threadId, input, resolvedAttachments, rawMessage, atFileResolution.textEdits) : undefined
      const fallbackError = surface === "bot" && !botParts && botPreviewFallbackError(resolvedAttachments)
      if (fallbackError) { setError(fallbackError); return }
      if (resolvedAttachments.some(file => file.selection) && !ordered && !botParts) {
        setError("当前消息无法保留附件选区。请返回草稿后重新发送。")
        return
      }
      const botText = botParts?.map(part => part.type === "text" ? part.text : "").join("")
      const authoredInput = ordered ? ordered.map(part => part.type === "text" ? part.text : "").join("") :
        botText?.trim() ?? legacyInput
      if (importScope?.kind === "thread" && resolvedAttachments.some(file => file.draftTextToken || file.fairText)) {
        try {
          assertLiveDeferredImports(resolvedAttachments)
          const coordinator = resolvedAttachments.some(file => file.deferredDocument) &&
            await coordinatorBlocksSelection(authoredInput)
          const allowReader = canUseReader && !coordinator
          const tickets = allowReader ? documentTickets(resolvedAttachments, attachments) : []
          resolvedAttachments = await window.api.file.allocateDraft({
            ...importScope, modelId: currentModel, userTextChars: authoredInput.length,
            documentQuery: authoredInput.slice(0, 2048),
            ...(coordinator ? { directDocumentsOnly: true as const } : {}),
            usedInputTokens: threadContext.getThreadState(threadId).tokenUsage?.inputTokens
          }, resolvedAttachments, tickets.length ? tickets : undefined)
        } catch (cause) {
          setError(cause instanceof Error ? cleanIpcError(cause) : "附件正文无法核实，草稿已保留。")
          return
        }
        unsubmittedOriginals = resolvedAttachments.flatMap(file => file.inlineKey ? [file.inlineKey] : [])
        // Selected figures are staged by allocation. Release the draft owner
        // on every exit, including cancellation. A parked outbox has its own pin.
        const deferredIds = new Set(claimedAttachments.filter(file => file.deferredDocument).map(file => file.attachmentId))
        for (const file of resolvedAttachments) {
          if (deferredIds.has(file.attachmentId))
            stagedSubmitImages.push(...attachmentImages(file).map(image => image.id))
        }
        if (!chatViewMountedRef.current || uploadDraftRef.current !== uploadDraft ||
            latestModelSelection.current !== currentModel ||
            (imageSource !== undefined && liveComposerSource() !== imageSource)) return
      }
      if (importScope?.kind === "thread" && resolvedAttachments.some(hasPartialDirectText))
        toast.warning("附件正文超出本次发送范围，部分内容无法送达。")
      selectedBotMentions = projectBotMentions(selectedBotMentions, atFileResolution.textEdits, botText)
      rawMessage = submitsSideReferences ? appendBtwReferences(cleanedMessage, sideReferences) : cleanedMessage
      if ((sideComposer || queueRestoredDraft || managedTurn?.attachWorkspaceFile) &&
          (mentionCountLimitHit || mentionAttachmentLimitHit || atFileWarningMessage)) {
        setError(sideComposer ? "部分 @文件未能附加。消息未发送，原草稿已保留。" :
          atFileWarningMessage || "部分 @文件超过本次附件限制，原草稿已保留。")
        return
      }

      // These are delivery warnings, not run failures. A thread error blocks the
      // queue pump, so keep the degraded send non-blocking in both live and busy paths.
      if (mentionCountLimitHit) {
        toast.warning(`@文件最多只会带入前 ${MAX_ATTACHMENTS} 个附件`)
      } else if (mentionAttachmentLimitHit) {
        toast.warning("@文件内容总量已达可用额度，部分文件未带入。")
      } else if (atFileWarningMessage) {
        // 非致命失败只做提示，不中断后面的普通发送流程。
        toast.warning(atFileWarningMessage)
      }

      // A stale chip may have been the only composer payload. Once it is
      // rejected, do not emit an empty user turn merely because the pre-read
      // validation originally saw a pending file chip.
      if (!rawMessage && resolvedAttachments.length === 0 && !skill && !browser) return

      const attachmentPayload = resolvedAttachments.length > 0 ? resolvedAttachments : undefined
      if (attachmentPayload?.every(file => file.fileInfoOnly) && !legacyInput.trim()) {
        toast.warning("模型只能看到文件名和大小。请先输入问题，或换成可读取的文件。")
        return
      }
      const fallbackUserText = attachmentPayload && !skill ? attachmentFallbackText(attachmentPayload) : ""
      const visibleUserText = resolveBuiltinBrowserVisibleUserText({
        browserSelected: browser,
        fallbackUserText,
        rawMessage
      })
      // If user only uploaded files without text, add a default prompt.
      // skill-only sends (text empty, no attachments) still fall into this branch
      // because the default prompt requires attachments — for skill-only we let
      // userText stay empty and rely on the trailing skill-use block as the signal.
      // When a skill is active we also skip the default prompt: the skill's own
      // instruction will tell the model what to do with the attachment, and a
      // generic "请分析以下文件内容" would compete with it.
      const hasVisualFiles = resolvedAttachments.some(attachmentVisualCount)
      const hasInfoFiles = resolvedAttachments.some(file => file.fileInfoOnly)
      const userText = botParts ? authoredInput || "📎 附件" : rawMessage || (attachmentPayload && !hasVisualFiles && !keepImageDraft && !skill ? "请分析以下文件内容。" : "")
      if (browser && !sideComposer && !managedTurn?.submitDraft && !queueRestoredDraft && !keepComposerDraft)
        setSelectedBuiltinBrowser(false)
      if (shouldOpenGoalDetailsForStatus) {
        setGoalDetailsOpen(true)
      }
      insertLog(
        (willEnqueueWhileBusy ? "queue: " : "send: ") +
          (visibleUserText || (skill ? `[skill-only: ${skill.name}]` : ""))
      )

      // Keep real user intent visible in the transcript. Goal status/pause/clear
      // are side-channel controls, but `/goal <objective>` and `/goal resume`
      // are user turns and should appear immediately in live UI.
      const shouldAppendVisibleUserMessage = !bypassGoalControlValidation

      // Compose the message parts (text / attachment XML / display prefix / skill
      // block) into a QueuedMessage-shaped draft. The exact same shape is either
      // sent now or parked in the draft queue, so a drained draft is byte-identical
      // to sending it live. Attachment XML is what the model sees; the "📎 name"
      // prefix is what the user's bubble shows.
      let attachmentModelBlocks = ""
      let attachmentDisplayPrefix = ""
      if (!ordered && !botParts && attachmentPayload && attachmentPayload.length > 0) {
        ;({ attachmentModelBlocks, attachmentDisplayPrefix } =
          buildAttachmentMessageParts(attachmentPayload, surface === "bot"))
      }

      // Skill-use block, appended last. The model is told to `read` the SKILL.md
      // itself — we don't inline the body. Hooks/routing/memory see it verbatim.
      const skillBlock = skill
        ? formatSkillUseBlock({
            name: skill.name,
            path: skill.path,
            description: skill.description,
            metadata: skill.metadata,
            allowedTools: skill.allowedTools
          })
        : ""

      const sourceBudgetError = attachmentSourceBudgetError(attachmentPayload ?? [])
      if (sourceBudgetError) { setError(sourceBudgetError); return }
      if ((attachmentPayload ?? []).reduce((count, file) =>
        count + (file.botInputId ? file.embeddedImageCount ??
          (["image/png", "image/jpeg", "image/webp"].includes(file.mimeType) ? 1 : 0) :
          attachmentImages(file).length), 0) > MAX_CHAT_IMAGE_REFERENCES) {
        setError(`图片引用超过客户端处理上限（${MAX_CHAT_IMAGE_REFERENCES} 张，含文档内嵌图片）`)
        return
      }
      const inputFileIds = surface === "bot" ? botInputFileIds(attachmentPayload ?? []) : []
      let deliveryPlan: Awaited<ReturnType<typeof authorizeAttachmentDelivery>> | undefined
      let routeFingerprint: string | undefined
      const checkTextBudget = inlineEnabled && !hasVisualFiles &&
        (hasInfoFiles || resolvedAttachments.some(file => file.content.length || file.truncated || file.selection))
      if (checkTextBudget) {
        try {
          const recipients = await preflightFiles(resolvedAttachments, authoredInput, false, false, ordered)
          if (resolvedAttachments.some(file => file.selection)) {
            assertStableAttachmentRoute(shownAtSubmit, recipients)
            routeFingerprint = requireAttachmentRouteFingerprint(recipients[0]?.scope.routeFingerprint)
          }
        } catch (error) {
          setError(error instanceof Error ? cleanIpcError(error) : "附件正文额度无法核实，草稿已保留。")
          return
        }
      } else if (hasVisualFiles || botParts || (botPreflight && (hasInfoFiles || resolvedAttachments.some(file => file.originalUnavailable)))) {
        try {
          deliveryPlan = await authorizeAttachmentDelivery(
            // Keep selected mentions in ordered text, but never count just an address as a question.
            allow => preflightFiles(resolvedAttachments, botParts && !legacyInput ? "" : authoredInput,
              allow, false, botParts ?? ordered), recipients => {
              assertStableAttachmentRoute(shownAtSubmit, recipients)
              return chatViewMountedRef.current && currentThreadIdRef.current === threadId &&
                latestModelSelection.current === currentModel &&
                confirmTextDelivery(recipients, () => attachmentModelName(recipients[0].scope.modelId, models))
            },
            recipients => botParts && resolvedAttachments.some(file => file.deferredDocument)
              ? reviewBotDocumentDelivery(recipients, () => attachmentModelName(recipients[0].scope.modelId, models))
              : presentDraftDelivery(shownAtSubmit, recipients, toast.warning)
          )
        } catch (error) {
          if (error instanceof AttachmentSendCancelled) return
          setError(error instanceof Error ? cleanIpcError(error) : "附件发送范围无法确认，草稿已保留。")
          return
        }
      }
      if ((hasVisualFiles || botParts || checkTextBudget) && (!chatViewMountedRef.current || latestModelSelection.current !== currentModel || currentThreadIdRef.current !== threadId ||
          managedTurnRef.current?.composerReadOnlyReason)) return
      if (claimedAttachments.some(file => file.selection) &&
          threadContext.getThreadState(threadId).draftAttachments !== claimedAttachments) return
      const composedDraft: QueuedMessage = {
        id: crypto.randomUUID(),
        text: userText,
        ...(surface === "requirement-session" && isFirstMessage
          ? { contextLabel: "requirement-workbench" as const }
          : {}),
        ...(selectedBotMentions.length ? { botMentions: parseBotMessageMentions(userText, selectedBotMentions) } : {}),
        ...(managedTurn?.workReference ? { botWorkReference: managedTurn.workReference } : {}),
        ...(replyForSubmission ? { botReplyTo: replyForSubmission } : {}),
        attachmentModelBlocks,
        ...(deliveryPlan ? surface === "bot"
          ? { botAttachmentSubmission: { userText: authoredInput, ...(botParts ? { parts: botParts } : {}),
              ...deliveryPlan, ...botDraftExcerpts(resolvedAttachments), ...botAttachmentSelections(resolvedAttachments) } }
          : { attachmentInputs: { files: resolvedAttachments, userText: authoredInput, allowTextOnly: deliveryPlan.allowTextOnly,
                ...(ordered ? { partsV2: ordered } : {}) },
              attachmentConsent: deliveryScope(deliveryPlan.recipients[0].scope) }
          : {}),
        ...(!deliveryPlan && (ordered || checkTextBudget) ? { attachmentInputs: { files: resolvedAttachments, userText: authoredInput,
          ...(routeFingerprint ? { routeFingerprint } : {}),
          allowTextOnly: false, ...(ordered ? { partsV2: ordered } : {}) } } : {}),
        chatImages: ordered ? compileAttachmentMessageV2(ordered, resolvedAttachments).chatImages :
          submittedAttachmentImages(attachmentPayload ?? []),
        attachmentDisplayPrefix,
        ...(ordered && submitsSideReferences ? { attachmentSideReferences: sideReferences.map(({ text }) => ({ text })) } : {}),
        ...(inputFileIds.length ? { botInputFileIds: inputFileIds } : {}),
        ...(botParts ? { botAttachmentLabels: botAttachmentLabels(resolvedAttachments) } : {}),
        skillBlock,
        skillName: skill?.name,
        skillDescription: skill?.description,
        ...(surface === "bot" && skill ? { botExplicitSkill: { name: skill.name, path: skill.path } } : {}),
        builtinBrowser: browser,
        modelId: currentModel,
        created_at: new Date(),
        updated_at: new Date()
      }
      const clearSubmittedReply = () => {
        if (submitsSideReferences) clearBtwReferences(threadId, sideReferences)
        if (claimedReply && threadContext.getThreadState(threadId).draftBotReplyTo === claimedReply)
          setDraftBotReplyTo(null)
      }
      const clearClaimedDraft = () => {
        unsubmittedOriginals = []
        const currentDraft = threadContext.getThreadState(threadId)
        // A pending drop changes the layout without changing the visible text.
        // Expanding a long paste changes the visible text without editing the message.
        const unchangedText = imageSource === undefined
          ? currentDraft.draftInput === input : liveComposerSource() === imageSource
        if (!sideComposer && !managedTurn && keepComposerDraft && !defaultText &&
            (!unchangedText || currentDraft.draftAttachments !== claimedAttachments ||
              currentDraft.draftMentionedWorkspaceFiles !== claimedMentionedFiles)) return
        if (!defaultText && unchangedText &&
          (!managedTurn?.mentionOptions || currentDraft.draftBotMentions === draftBotMentions)) {
          if (surface === "bot" && currentDraft.draftAttachments === claimedAttachments)
            clearBotEditorLayout("private:" + threadId)
          if (inlineEnabled) {
            inline.clear()
            releaseInlineFiles([...retainedInlineFiles.values()])
            retainedInlineFiles.clear()
          }
          setInput("")
        }
        if (currentDraft.draftAttachments === claimedAttachments) {
          releaseDraftText(claimedAttachments)
          setAttachments([])
        }
        else if (sideComposer && claimedAttachments.length) {
          setAttachments(currentDraft.draftAttachments.filter(file => !claimedAttachments.includes(file)))
        }
        clearSubmittedReply()
        if (currentDraft.draftMentionedWorkspaceFiles === claimedMentionedFiles) setMentionedFiles([])
        else if (sideComposer && claimedMentionedFiles.length) {
          setMentionedFiles(currentDraft.draftMentionedWorkspaceFiles.filter(file => !claimedMentionedFiles.includes(file)))
        }
        if (selectedSkill && currentDraft.draftSkill === selectedSkill) setSelectedSkill(null)
        if (browser && currentDraft.draftBuiltinBrowser) setSelectedBuiltinBrowser(false)
        if (!managedTurn && currentDraft.draftAttachments === claimedAttachments) {
          // The queue owns only selected images. Release the entire consumed draft, including omissions.
          const ids = claimedAttachments.flatMap(file => attachmentImages(file).map(image => image.id))
          if (ids.length) void window.api.file.updateImageOwners({ action: "discard", threadId,
            workspacePath: workspacePath ?? null, ids }).catch(() => undefined)
        }
      }

      if (managedTurn?.submitDraft) {
        // Preparation can span a control handoff. Keep the original composer
        // untouched if the task became managed again while reading attachments.
        if (managedTurnRef.current?.composerReadOnlyReason) return
        if (managedTurn.workReference !== managedTurnRef.current?.workReference) {
          setError("引用的任务已变化，请核对后发送。")
          return
        }
        const validationError = managedTurn.validateDraft?.(composedDraft)
        if (validationError) {
          setError(validationError)
          return
        }
        let storageError: string | null = "消息未能保存，未发送。"
        addQueuedMessage(composedDraft, (error) => {
          storageError = error
        })
        if (storageError) {
          deleteQueuedMessage(composedDraft.id)
          setError(storageError)
          return
        }
        if (composedDraft.botWorkReference)
          threadContext.getThreadActions(threadId).setDraftBotWorkReference(null)
        clearClaimedDraft()
        // The Host, rather than the native queue pump, serializes execution.
        // Dispatch now even during an approval or another Bot task.
        void managedTurn.submitDraft(composedDraft).catch((error) => {
          setError(error instanceof Error ? error.message : "消息未发送，原内容已保留。")
        })
        requestAnimationFrame(() => (botInputRef.current ?? inputRef.current)?.focus())
        return
      }

      // Busy → park the draft and stop. The auto-drain effect sends it once the
      // thread is idle again, or the user can steer it into the running turn.
      if (willEnqueueWhileBusy || queueRestoredDraft || composedDraft.chatImages?.length) {
        if (queueRestoredDraft || keepComposerDraft) {
          const images = composedDraft.chatImages ?? []
          if (images.length) {
            if (!currentThread || !workspacePath || !imageSource || !chatViewMountedRef.current ||
                uploadDraftRef.current !== uploadDraft || liveComposerSource() !== imageSource) return
            composedDraft.imageDelivery = {
              workspacePath, incarnation: threadIncarnationKey(threadDraftIncarnation(currentThread)),
              source: imageSource,
              ...(!willEnqueueWhileBusy && !queuedMessages.length && !hasActiveGoalRunning
                ? { immediate: true as const } : {})
            }
          }
          const persist = () => {
            let error: string | null = "消息未能保存，未发送。"
            addQueuedMessage(composedDraft, result => { error = result })
            return error
          }
          if (composedDraft.imageDelivery) {
            const { workspacePath, incarnation } = composedDraft.imageDelivery
            const scope = { threadId, workspacePath, incarnation, messageId: composedDraft.id }
            parkingImageIds.add(composedDraft.id)
            try {
              const parked = await parkImageOutbox({ persist,
                pin: () => window.api.file.updateImageOwners({ action: "pin", ...scope, ids: images.map(image => image.id) }),
                unpin: () => window.api.file.updateImageOwners({ action: "unpin", ...scope }),
                rollback: () => deleteQueuedMessage(composedDraft.id), consume: clearClaimedDraft,
                isCurrent: () => getQueuedMessage(composedDraft.id) === composedDraft &&
                  liveComposerSource() === imageSource })
              if (!parked) return
            } catch (error) {
              setError(error instanceof Error ? error.message : "图片排队失败，原草稿已保留。")
              return
            } finally {
              parkingImageIds.delete(composedDraft.id)
              setQueuePumpTick(tick => tick + 1)
            }
          } else {
            const error = persist()
            if (error) { deleteQueuedMessage(composedDraft.id); setError(error); return }
            clearClaimedDraft()
          }
        } else {
          addQueuedMessage(composedDraft)
          if (sideComposer) clearClaimedDraft()
          else clearSubmittedReply()
        }
        if (history && getQueuedMessage(composedDraft.id) && isSameGitWorkspacePath(submittedHistoryWorkspace, threadContext.getThreadState(threadId).workspacePath)) history.accept()
        // An actual enqueue is unambiguous renewed intent to keep going — lift
        // any Stop-driven pause so this (and any earlier still-queued) draft can
        // auto-drain once idle. Cleared here (not merely "past the guards") so a
        // FAILED submit attempt right after Stop can't accidentally un-suppress.
        if (repetitionPause && !queuedMessages.length) resumeRepetitionQueue(repetitionPause)
        else setQueueAutoDrainSuppressed(false)
        if (sideComposer && !chatViewMountedRef.current) drainHiddenBtwQueue(threadId, threadContext)
        requestAnimationFrame(() => {
          // Attachment preparation can finish after the user moves to the other chat.
          if ((sideComposer || getVisibleBtwPane()) && document.activeElement !== queuedSubmitFocus) return
          (botInputRef.current ?? inputRef.current)?.focus()
        })
        return
      }

      // fullMessage is the model payload (attachment XML inlined); displayContent
      // is the user's bubble (📎 names). Note: the *checkpointed* message is
      // fullMessage, so after a reload MessageBubble renders raw attachment XML
      // rather than 📎 names — a pre-existing attachment-pipeline limitation.
      const fullMessage = getQueuedModelContent(composedDraft, managedTurn ? "bot" : "workbench")
      const displayContent = guardCoordinatorPlainText(getQueuedDisplayContent(composedDraft, !managedTurn))

      const coordinatorPrefixed =
        !managedTurn &&
        !disableCoordinatorModeOption &&
        canChangeAgentMode &&
        /^\s*(?:\[coordinator\]|#coordinator)\s*[:-]?/i.test(fullMessage)
      let submitAgentMode: ChatAgentMode = disableCoordinatorModeOption
        ? "normal"
        : coordinatorPrefixed
          ? "coordinator"
          : persistedAgentModeRef.current
      if (disableWorkflowModeOption && submitAgentMode === "workflow") {
        submitAgentMode = "normal"
      }
      if (!coordinatorPrefixed && !agentModeHydratedRef.current) {
        submitAgentMode = await loadResolvedAgentMode()
          .then((resolvedMode) => {
            persistedAgentModeRef.current = resolvedMode
            return resolvedMode
          })
          .catch((error) => {
            console.warn("[ChatContainer] Failed to resolve submit agent mode:", error)
            return agentMode
          })
        if (disableWorkflowModeOption && submitAgentMode === "workflow") {
          submitAgentMode = "normal"
        }
        agentModeHydratedRef.current = true
        if (submitAgentMode !== agentMode) {
          setAgentMode(submitAgentMode)
        }
      }
      if (
        (disableCoordinatorModeOption && agentMode === "coordinator") ||
        (disableWorkflowModeOption && agentMode === "workflow")
      ) {
        agentModeHydratedRef.current = true
        setAgentMode("normal")
      } else if (
        !coordinatorPrefixed &&
        submitAgentMode === "coordinator" &&
        agentMode !== "coordinator"
      ) {
        agentModeHydratedRef.current = true
        setAgentMode("coordinator")
      }

      if (isBtwSubmissionBlocked(threadId)) return
      const deferredUserMessageId = (sideComposer || keepDesignDraft) && shouldAppendVisibleUserMessage
        ? crypto.randomUUID() : undefined
      let visibleUserMessage: Message | null = null
      if (shouldAppendVisibleUserMessage && !sideComposer && !keepDesignDraft) {
        // 同步维护顺序数组，支持 app 重启后按消息顺序恢复历史耗时。user message 在前端先 append，
        // checkpoint 恢复时 id 可能不一定完全一致；因此仍需要顺序数组作为兜底。
        const visibleUserMessagePromise = appendVisibleUserMessageWithTime(displayContent, {
          controls: composedDraft.attachmentInputs?.partsV2 ? composedDraft : undefined, layoutV2: composedDraft.attachmentInputs,
          contextLabel:
            surface === "requirement-session" && isFirstMessage
              ? "requirement-workbench"
              : undefined
        })
        visibleUserMessage = await visibleUserMessagePromise
      }
      const hookTurnId = deferredUserMessageId ?? visibleUserMessage?.id

      const shouldGenerateTitleForGoalSet =
        isGoalSlashInput &&
        !isGoalSlashControlCommandInput(userText) &&
        !isGoalSlashResumeCommandInput(userText)
      const shouldGenerateTitleForFirstMessage =
        isFirstMessage &&
        shouldAppendVisibleUserMessage &&
        (!isGoalSlashInput || shouldGenerateTitleForGoalSet)

      if (shouldGenerateTitleForFirstMessage) {
        if (hasDefaultTitle) {
          // skill-only sends have empty userText. Fall back to the skill name so
          // the sidebar shows something meaningful instead of the raw thread id.
          const goalTitleSource = isGoalSlashInput
            ? splitGoalTransportPayload(userText)
                .commandText.replace(/^\/goal\b/i, "")
                .trim()
            : ""
          let titleSource = isGoalSlashInput ? goalTitleSource : visibleUserText
          if (!titleSource && skill) {
            titleSource = `使用 ${skill.name}`
          }
          if (!titleSource) {
            titleSource = getBuiltinBrowserTitleSource(browser)
          }
          if (titleSource) {
            generateTitleForFirstMessage(threadId, titleSource, skill?.name, skill?.description)
          }
        }
      }

      const startTime = Date.now()
      setActiveTurnStartTime(startTime)
      // A finished workflow panel belongs to the previous turn; drop it when a
      // new message goes out so it doesn't linger forever in the transcript.
      clearFinishedWorkflowRun()
      // Every validation above (length, lock, model, workspace) has passed and
      // we're committed to sending — this is the actual "renewed intent" signal
      // that should lift a Stop-driven pause, not merely having reached past the
      // early-return guards (a later failed attempt, e.g. MAX_INPUT_CHARS or a
      // held lock, would otherwise un-suppress without anything having sent).
      if (!sideComposer && !keepDesignDraft) clearSubmittedReply()
      if (repetitionPause && !queuedMessages.length) resumeRepetitionQueue(repetitionPause)
      else setQueueAutoDrainSuppressed(false)
      // Payload preparation and the optimistic bubble are committed. A later
      // Enter is now new input and should queue behind the held run lock even
      // before useStream propagates isLoading.
      if (shouldLockSubmit && !sideComposer && !keepDesignDraft) liveSubmitPreparingThreads.delete(threadId)
      let sidePromptAccepted = false
      let designPromptAccepted = false
      const pendingFileDraft = (() => {
        if (sideComposer || keepDesignDraft || managedTurn || defaultText || !keepComposerDraft ||
            !claimedAttachments.length || imageSource === undefined || liveComposerSource() !== imageSource) return
        const current = threadContext.getThreadState(threadId)
        if (current.draftAttachments !== claimedAttachments ||
            current.draftMentionedWorkspaceFiles !== claimedMentionedFiles) return
        if (inlineEnabled) {
          inline.clear()
          releaseInlineFiles([...retainedInlineFiles.values()])
          retainedInlineFiles.clear()
        }
        return detachFileDraft(() => threadContext.getThreadState(threadId),
          threadContext.getThreadActions(threadId), releaseInlineFiles)
      })()
      try {
        history?.preview()
        await stream.submit(
          {
            messages: [{ type: "human", content: fullMessage }]
          },
          {
            trackCompactOutcome: compactEnabled,
            onSubmitError: keepDesignDraft ? () => {
              if (!designPromptAccepted && currentThreadIdRef.current === threadId) {
                setRejectedDesignDraft({ threadId, ids: designReferences, text: trimmedInput })
              }
            } : undefined,
            onPromptAccepted: (sideComposer || keepComposerDraft || history) ? acceptedWorkspace => {
              if (keepDesignDraft) {
                designPromptAccepted = true
                clearRejectedDesignDraft(trimmedInput)
              }
              if (deferredUserMessageId && !isBtwSubmissionBlocked(threadId)) {
                sidePromptAccepted = true
                void appendVisibleUserMessageWithTime(displayContent, { id: deferredUserMessageId,
                  controls: composedDraft.attachmentInputs?.partsV2 ? composedDraft : undefined, layoutV2: composedDraft.attachmentInputs })
                clearClaimedDraft()
                liveSubmitPreparingThreads.delete(threadId)
              } else if (keepComposerDraft) {
                if (pendingFileDraft) {
                  unsubmittedOriginals = []
                  pendingFileDraft(true)
                } else clearClaimedDraft()
                releaseImageSource?.()
                releaseImageSource = undefined
              }
              if (isSameGitWorkspacePath(submittedHistoryWorkspace, acceptedWorkspace)) history?.accept()
              else history?.discard()
            } : undefined,
            config: {
              configurable: {
                thread_id: threadId,
                model_id: currentModel,
                chat_images: composedDraft.chatImages,
                ...(composedDraft.attachmentInputs?.partsV2 ? { attachment_inputs: composedDraft.attachmentInputs,
                  attachment_delivery: composedDraft.attachmentConsent } : {}),
                ...(keepDesignDraft ? { referenced_design_snapshot_ids: designReferences } : {}),
                agent_mode: submitAgentMode === "multi" ? "normal" : submitAgentMode,
                ...(hookTurnId ? { hook_turn_id: hookTurnId } : {})
              }
            }
          }
        )
      } finally {
        pendingFileDraft?.(false)
        setActiveTurnStartTime(null)
        if (sideComposer && deferredUserMessageId && !sidePromptAccepted && !isBtwSubmissionBlocked(threadId)) {
          // Stop can drop the receipt after the user row was committed. Stream
          // settlement syncs the row, so consume only this draft after checking its ID.
          const durable = await confirmBtwMessageDurable(threadId, deferredUserMessageId)
          if (!isBtwSubmissionBlocked(threadId)) {
            if (durable) {
              clearClaimedDraft()
              if (isSameGitWorkspacePath(submittedHistoryWorkspace, threadContext.getThreadState(threadId).workspacePath)) history?.accept()
            } else if (durable === undefined) {
              setError("无法确认辅助消息是否已发送。重发前请先核对对话记录。")
            }
          }
        }
      }
    } finally {
      releaseImageSource?.()
      if (unsubmittedOriginals.length)
        void window.api.file.releaseDraftText(unsubmittedOriginals).catch(() => undefined)
      for (let offset = 0; offset < stagedSubmitImages.length; offset += MAX_CHAT_IMAGE_REFERENCES) {
        void window.api.file.updateImageOwners({ action: "discard", threadId, workspacePath: workspacePath ?? null,
          ids: stagedSubmitImages.slice(offset, offset + MAX_CHAT_IMAGE_REFERENCES) }).catch(() => undefined)
      }
      history?.discard()
      if (shouldLockSubmit) liveSubmitPreparingThreads.delete(threadId)
      releaseSubmitInFlightLock(queuedDraftPreparationLock, shouldLockQueuedDraftPreparation, threadId)
      // `done` can flip isLoading to false before stream.submit's promise
      // continuation releases this mutable lock. The idle-rendered pump then
      // observes the lock, returns, and otherwise has no reactive reason to
      // try again. Publish a wake only after the lock is actually gone.
      releaseSubmitInFlightLock(submitInFlightRef, shouldLockSubmit, threadId)
    }
  }

  const startEditingQueuedMessage = useCallback((message: QueuedMessage, edited?: ReturnType<typeof editDesignDraftText>): void => {
    if (editingQueueId) {
      toast.message("请先保存或取消正在编辑的消息。")
      return
    }
    if (getQueuedMessage(message.id) !== message || queueSendPhases.has(message.id) ||
        guidingQueuedMessageIdsRef.current.has(message.id)) return
    // Keep the ordered parts and mention offsets with the draft across tab switches.
    const parts = edited?.attachmentInputs?.partsV2 ?? message.attachmentInputs?.partsV2 ?? message.botAttachmentSubmission?.parts
    const body = parts ? submissionText(parts)
      : edited?.text ?? (sideComposer ? readBtwReferences(message.text).body : message.text)
    const leading = body.length - body.trimStart().length
    queueSelection.current = undefined
    const layout = parts ? {
      parts: [...parts],
      mentions: message.botMentions?.map(item => ({
        ...item, start: item.start + leading, end: item.end + leading
      }))
    } : undefined
    setQueueEdit({ id: message.id, text: body, layout })
  }, [editingQueueId, getQueuedMessage, setQueueEdit, sideComposer])

  const resumeParkedQueuedMessage = async (draft: QueuedMessage): Promise<void> => {
    const stillParked = () => !managedTurnRef.current && !readOnly &&
      getQueuedMessage(draft.id) === draft && canResumeParkedQueuedMessage(draft)
    if (!stillParked()) return
    let patch: Partial<QueuedMessage> = { parkedForConversationLink: false }
    if (draft.botExplicitSkill) {
      try {
        const catalog = await revalidateSkillCatalog(useAppStore.getState().pluginVersion)
        if (!stillParked()) return
        if (hasUnresolvedQueuedHandoff(threadContext.getThreadState(threadId).queuedMessages)) {
          toast.info("请先核对待确认消息，再继续发送这份技能草稿。")
          return
        }
        const { skills, disabledSkillIds } = projectChatSkillCatalog(catalog)
        const resume = isSkillCatalogFresh(catalog, useAppStore.getState().pluginVersion)
          ? prepareParkedSkillResume(draft, skills, disabledSkillIds) : undefined
        if (!resume) {
          toast.error("原技能选择已变化或不可用，草稿已保留。")
          return
        }
        patch = resume
      } catch {
        toast.error("暂时无法核对原技能，草稿已保留。")
        return
      }
    }
    updateQueuedMessage(draft.id, patch, error => {
      if (error) {
        updateQueuedMessage(draft.id, {
          parkedForConversationLink: true,
          ...(draft.botExplicitSkill ? { botExplicitSkill: draft.botExplicitSkill, skillBlock: draft.skillBlock } : {})
        })
        setError(error)
        return
      }
      setQueueAutoDrainSuppressed(false)
    })
  }

  const changeEditingQueueText = useCallback((text: string, caret: number) => {
    if (!queueEdit) return
    // Each native edit has its own unchanged suffix. The final string alone
    // cannot identify edits on opposite sides of a hidden attachment.
    const layout = queueEdit.layout && editQueueLayout(queueEdit.layout, text, caret, queueSelection.current)
    setQueueEdit({ id: queueEdit.id, text, layout })
    queueSelection.current = undefined
  }, [queueEdit, setQueueEdit])

  const cancelEditingQueuedMessage = useCallback((): void => {
    setQueueEdit(undefined)
  }, [setQueueEdit])

  const replaceImageDraft = useCallback(async (message: QueuedMessage, updated: QueuedMessage, requireRejection = false) => {
    if (!message.imageDelivery || managedTurnRef.current || readOnlyRef.current) return
    if (parkingImageIds.has(message.id) || queueSendPhases.has(message.id) || editingImageIds.has(message.id)) {
      toast.message("图片消息正在发送，请稍后编辑。")
      return
    }
    const { workspacePath, incarnation } = message.imageDelivery
    const scope = { threadId, workspacePath, incarnation, messageId: message.id }
    editingImageIds.add(message.id)
    setQueuePumpTick(tick => tick + 1)
    try {
      const replaced = await replaceEditableImageOutbox(message, updated, requireRejection, {
        status: () => window.api.file.chatImageSubmissionStatus(scope),
        current: () => chatViewMountedRef.current && currentThreadIdRef.current === threadId &&
          !managedTurnRef.current && !readOnlyRef.current && getQueuedMessage(message.id) === message &&
          isSameGitWorkspacePath(workspacePath, workspacePathRef.current),
        pin: async id => { await window.api.file.updateImageOwners({ action: "pin", ...scope, messageId: id,
          previousMessageId: message.id, ids: (message.chatImages ?? []).map(image => image.id) }) },
        unpin: async id => { await window.api.file.updateImageOwners({ action: "unpin", ...scope, messageId: id }) },
        replace: entry => replaceQueuedDraft(message, entry, editingQueueId === message.id)
      })
      if (replaced) {
        clearImageQueueError(message.id)
        if (rejectedDesignDraft?.queuedId === message.id && !referencedDesignSnapshots(updated.text).length) {
          setRejectedDesignDraft(undefined)
          clearError()
        }
        setQueueAutoDrainSuppressed(false)
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : "图片草稿恢复失败。")
    } finally {
      editingImageIds.delete(message.id)
      setQueuePumpTick(tick => tick + 1)
    }
  }, [clearError, clearImageQueueError, getQueuedMessage, rejectedDesignDraft?.queuedId, setError,
    setQueueAutoDrainSuppressed, editingQueueId, replaceQueuedDraft, threadId])

  const releaseQueuedOriginals = (message: QueuedMessage) => {
    const keys = message.attachmentInputs?.files.flatMap(file => file.inlineKey ? [file.inlineKey] : [])
    if (keys?.length) void window.api.file.releaseDraftText(keys).catch(() => undefined)
  }

  const removeQueuedSelectionReferences = async (message: QueuedMessage) => {
    if (managedTurnRef.current || readOnlyRef.current || getQueuedMessage(message.id) !== message ||
        message.handoffRequestedAt || !message.attachmentInputs || !hasQueuedSelectionReferences(message)) return
    const patch = {
      botReplyTo: undefined,
      attachmentSideReferences: undefined,
      // The queue label can contain the same side references as the structured field.
      ...(message.attachmentSideReferences?.length ? { text: message.attachmentInputs.userText } : {})
    }
    if (message.imageDelivery) {
      await replaceImageDraft(message, { ...message, ...patch })
      return
    }
    updateQueuedMessage(message.id, patch, error => {
      if (error) setError(error)
    })
  }

  const saveEditingQueuedMessage = useCallback(async (): Promise<void> => {
    if (!editingQueueId) return
    const message = getQueuedMessage(editingQueueId)
    if (!message) {
      setQueueEdit(undefined)
      return
    }
    if ((message.botHandoffTarget && !(managedTurn?.submitDraft && message.botAttachmentSubmission && !message.handoffRequestedAt)) ||
        (managedTurn?.submitDraft && message.handoffRequestedAt)) {
      toast.message("发送结果待确认，请先重试核对回执，不能修改原消息。")
      return
    }
    if ((!managedTurn || managedTurn.manualCompactionWorkId) && parseCompactCommand(editingQueueText) !== null) {
      toast.error("请在会话空闲时从主输入框发送 /compact。")
      return
    }
    if (guidingQueuedMessageIdsRef.current.has(message.id)) {
      toast.message("该消息正在提交引导，请稍后再编辑")
      return
    }
    const parts = message.attachmentInputs?.partsV2 ?? message.botAttachmentSubmission?.parts
    const nextBody = parts ? editingQueueText : editingQueueText.trim()
    // A guided draft can return to the ordinary queue if the run never consumed it.
    if (!managedTurn && isGoalSlashCommandInput(nextBody) &&
        !isGoalSlashCommandInput(message.text)) {
      toast.message("请从主输入框发送 /goal 命令。")
      return
    }
    const quotes = sideComposer ? readBtwReferences(message.text).quotes : []
    // A reference, attachment, or skill can supply the entire draft payload.
    const hasNonTextPayload =
      quotes.length > 0 || Boolean(message.chatImages?.length) || Boolean(message.attachmentInputs?.files.length) ||
      Boolean(message.attachmentModelBlocks?.trim()) || Boolean(message.skillBlock?.trim())
    if (!nextBody.trim() && !hasNonTextPayload && !parts?.some(part => part.type === "attachment")) return
    // Mirror handleSubmit's hard cap. A freshly-composed draft is already checked
    // there before it can enter the queue, but the edit textarea has no length
    // limit of its own — without this, editing an already-queued draft is the one
    // path that could push arbitrarily long text past the limit and into the model.
    // Uses a toast, not setError: a queued draft is typically being edited WHILE
    // the thread is busy, and the error card is gated on !isLoading — setError
    // here would be invisible until the run ends, and threadError also gates the
    // auto-drain pump (see below), so a stale error from this purely local
    // validation would silently stall the ENTIRE queue (not just this item) once
    // the thread goes idle, until the user notices and dismisses it.
    if (nextBody.length > MAX_INPUT_CHARS) {
      toast.error(
        `消息长度 ${nextBody.length.toLocaleString()} 字符，超过上限 ${MAX_INPUT_CHARS.toLocaleString()} 字符。请精简后再保存。`
      )
      return
    }
    const edited = appendBtwReferences(nextBody, quotes.map(text => ({ text })))
    const layout = parts ? queueEdit?.layout : undefined
    const nextParts = layout?.parts
    if (parts && (!nextParts || submissionText(nextParts) !== nextBody)) {
      toast.error("附件位置已变化，请重新打开编辑。")
      return
    }
    const leading = nextBody.length - nextBody.trimStart().length
    const mentions = layout?.mentions?.map(item => ({
      ...item, start: item.start - leading, end: item.end - leading
    }))
    const changed = parts ? JSON.stringify(parts) !== JSON.stringify(nextParts) ||
      JSON.stringify(mentions) !== JSON.stringify(message.botMentions) : edited !== message.text
    const nextText = !changed ? message.text
      : message.botAttachmentSubmission?.parts ? nextBody.trim() || "📎 附件" : edited
    const updatedMessage = { ...message, text: nextText,
      ...(changed && mentions ? { botMentions: mentions } : {}),
      ...(message.attachmentInputs && changed ? { attachmentInputs: { ...message.attachmentInputs, userText: nextBody, allowTextOnly: false,
        ...(message.attachmentInputs.partsV2 ? { partsV2: nextParts } : {}) },
        attachmentConsent: message.attachmentConsent?.routeFingerprint ? message.attachmentConsent : undefined } : {}),
      ...(message.botAttachmentSubmission && changed ? { botAttachmentSubmission: {
        ...message.botAttachmentSubmission, userText: nextBody.trim(), allowTextOnly: false,
        ...(message.botAttachmentSubmission.parts ? { parts: nextParts } : {}) } } : {}) }

    if (message.imageDelivery) {
      await replaceImageDraft(message, updatedMessage)
      return
    }
    if (!message.handoffRequestedAt) {
      const error = replaceQueuedDraft(message, { ...updatedMessage, updated_at: new Date() })
      if (error) toast.error(error)
      return
    }

    setQueueEdit(undefined)
    const requestId = ++queuedEditRequestRef.current
    const originalUpdatedAt = message.updated_at.getTime()
    const isCurrentRequest = (): boolean => requestId === queuedEditRequestRef.current
    const getUnchangedGuidedMessage = (): QueuedMessage | undefined => {
      const current = getQueuedMessage(message.id)
      return current?.handoffRequestedAt && current.updated_at.getTime() === originalUpdatedAt
        ? current
        : undefined
    }
    const reconcile = (): Promise<{
      pendingIds: string[]
      injectedIds: string[]
      durableIds: string[]
    }> => window.api.agent.reconcileCurrentRunQueuedMessages(threadId, [message.id])
    const finishDurable = (durableIds: string[]): boolean => {
      if (!durableIds.includes(message.id)) return false
      if (!threadMessages.some((item) => item.id === message.id)) {
        appendMessage({
          id: message.id,
          role: "user",
          content: guardCoordinatorPlainText(getQueuedDisplayContent(message, true)),
          created_at: new Date()
        })
      }
      deleteQueuedMessage(message.id)
      toast.message("该消息已被模型接收，编辑未生效，已从队列移除")
      return true
    }

    try {
      const beforeEdit = await reconcile()
      if (!isCurrentRequest() || !getUnchangedGuidedMessage()) return
      if (finishDurable(beforeEdit.durableIds)) return

      if (classifyGuidedMessage(message.id, beforeEdit) === "unconsumed") {
        updateQueuedMessage(message.id, { text: nextText, handoffRequestedAt: undefined })
        return
      }

      const result = await window.api.agent.queueCurrentRunMessage(threadId, {
        id: message.id,
        content: getQueuedModelContent(updatedMessage),
        displayContent: guardCoordinatorPlainText(getQueuedDisplayContent(updatedMessage, true))
      })
      if (!isCurrentRequest() || !getUnchangedGuidedMessage()) return
      if (result.queued) {
        updateQueuedMessage(message.id, { text: nextText })
        return
      }

      // The run can finish between reconciliation and the update IPC. Reconcile
      // again before deciding whether this is an unconsumed draft or an already
      // durable user turn; never downgrade from handoff based on no_active_run.
      const afterRejection = await reconcile()
      if (!isCurrentRequest() || !getUnchangedGuidedMessage()) return
      if (finishDurable(afterRejection.durableIds)) return
      if (classifyGuidedMessage(message.id, afterRejection) === "unconsumed") {
        updateQueuedMessage(message.id, { text: nextText, handoffRequestedAt: undefined })
      } else {
        toast.error("该引导消息正在提交，暂时无法编辑")
      }
    } catch (err) {
      console.error("[ChatContainer] Failed to reconcile edited guided message:", err)
      // Ambiguous transport failure is not evidence that the run rejected the
      // message. Preserve the original handoff to prevent a duplicate fresh turn.
      if (isCurrentRequest() && getUnchangedGuidedMessage()) {
        toast.error("无法确认引导消息状态，原消息保持不变")
      }
    }
  }, [
    clearImageQueueError,
    appendMessage,
    deleteQueuedMessage,
    editingQueueId,
    editingQueueText,
    replaceImageDraft,
    queueEdit,
    setQueueEdit,
    replaceQueuedDraft,
    clearError,
    setError,
    setQueueAutoDrainSuppressed,
    getQueuedMessage,
    managedTurn,
    sideComposer,
    threadId,
    threadMessages,
    updateQueuedMessage
  ])

  const moveQueuedMessage = useCallback(
    (sourceId: string, targetId: string, placement: "before" | "after"): void => {
      if (sourceId === targetId) return
      const source = getQueuedMessage(sourceId)
      const target = getQueuedMessage(targetId)
      if (!source || !target || source.handoffRequestedAt || target.handoffRequestedAt) return
      const ids = queuedMessages.map((message) => message.id)
      const sourceIndex = ids.indexOf(sourceId)
      const targetIndex = ids.indexOf(targetId)
      if (sourceIndex < 0 || targetIndex < 0) return
      ids.splice(sourceIndex, 1)
      const adjustedTargetIndex = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex
      ids.splice(placement === "after" ? adjustedTargetIndex + 1 : adjustedTargetIndex, 0, sourceId)
      reorderQueuedMessages(ids)
    },
    [getQueuedMessage, queuedMessages, reorderQueuedMessages]
  )

  const handleDeleteQueuedMessage = useCallback(
    async (message: QueuedMessage, acknowledge = false): Promise<void> => {
      if (acknowledge && (!unconfirmedImageIds.has(message.id) ||
          !imageReceiptCandidates.includes(message) || readOnlyRef.current || managedTurnRef.current)) return
      if (managedTurn?.submitDraft) {
        managedTurn.discardDraft?.(message)
        return
      }
      if (message.imageDelivery) {
        if (editingImageIds.has(message.id)) return
        const phase = queueSendPhases.get(message.id)
        if (phase === "submitted" || phase === "accepted") {
          toast.message("图片消息已开始发送，可停止生成。")
          return
        }
        // The pin operation will see the missing record and release its ownership.
        if (parkingImageIds.has(message.id)) {
          if (getQueuedMessage(message.id) === message) {
            deleteQueuedMessage(message.id, error => {
              if (error) setError(error)
              else clearImageQueueError(message.id)
            })
          }
          return
        }
        const { workspacePath: savedWorkspace, incarnation } = message.imageDelivery
        const scope = { threadId, workspacePath: savedWorkspace, incarnation, messageId: message.id }
        editingImageIds.add(message.id)
        try {
          const staleWorkspace = !isSameGitWorkspacePath(scope.workspacePath, workspacePath)
          if (staleWorkspace) {
            await window.api.file.updateImageOwners({ action: "abandon", ...scope })
          } else {
            const status = await window.api.file.chatImageSubmissionStatus(scope)
            if (getQueuedMessage(message.id) !== message) return
            if (acknowledge) {
              if (!chatViewMountedRef.current || currentThreadIdRef.current !== threadId ||
                  readOnlyRef.current || managedTurnRef.current ||
                  !isSameGitWorkspacePath(savedWorkspace, workspacePathRef.current)) return
              if (!canDismissImageReview(status)) {
                // A late receipt belongs to normal reconciliation, including rejection and stop.
                if (status !== "accepted") {
                  setCheckedImageReceiptKey("")
                  markImageReview(message.id, false)
                }
                toast.message("投递状态已变化，请查看最新会话记录。")
                return
              }
            } else if (status === "unknown" && message.imageDelivery.frozen) {
              markImageReview(message.id, true)
              return
            }
            if (isActiveImageReceipt(status) || status === "accepted") {
              toast.message("图片消息已开始处理，请在会话中停止或继续。")
              return
            }
          }
          if (getQueuedMessage(message.id) !== message) return
          let removed = false
          deleteQueuedMessage(message.id, error => {
            if (error) setError(error)
            else {
              removed = true
              releaseQueuedOriginals(message)
              clearImageQueueError(message.id)
            }
          })
          if (removed && !staleWorkspace) {
            await window.api.file.updateImageOwners({ action: "unpin", ...scope })
            // A review only owns its queue pin. History and any new draft retain their assets.
            if (acknowledge) return
            const resident = new Set(threadContext.getThreadState(threadId).draftAttachments.flatMap(attachmentImages).map(image => image.id))
            const ids = (message.chatImages ?? []).map(ref => ref.id).filter(id => !resident.has(id))
            if (ids.length) await window.api.file.updateImageOwners({ action: "discard", ...scope, ids })
          }
        } catch (error) {
          if (acknowledge) toast.error("无法更新附件状态，请稍后再试。")
          else setError(error instanceof Error ? error.message : "图片消息移除失败。")
        } finally {
          editingImageIds.delete(message.id)
          setQueuePumpTick(tick => tick + 1)
        }
        return
      }
      // Main only needs a withdrawal tombstone for a handoff that is queued or
      // still inside async hook preparation. Ordinary local drafts never entered
      // main and deleting them must not poison the same id in another window.
      if (message.handoffRequestedAt || guidingQueuedMessageIdsRef.current.has(message.id)) {
        void window.api.agent.deleteCurrentRunQueuedMessage(threadId, message.id)
      }
      deleteQueuedMessage(message.id, error => {
        if (!error) releaseQueuedOriginals(message)
        if (!error && message.chatImages?.length)
          void window.api.file.updateImageOwners({ action: "unpin", threadId, workspacePath: workspacePath ?? null,
            messageId: message.id }).catch(() => undefined)
      })
    },
    [clearImageQueueError, deleteQueuedMessage, getQueuedMessage, imageReceiptCandidates,
      markImageReview, setError, threadContext, threadId, unconfirmedImageIds, workspacePath,
      managedTurn?.submitDraft, managedTurn?.discardDraft]
  )

  const handleGuideQueuedMessage = useCallback(
    async (message: QueuedMessage): Promise<void> => {
      if (isBtwSubmissionBlocked(threadId)) return
      if (hasActiveGoalRunning) {
        toast.message("Active Goal 运行中，请先暂停 Goal 再引导消息")
        return
      }
      const current = getQueuedMessage(message.id)
      if (!current || current.handoffRequestedAt || current.botExplicitSkill || current.imageDelivery ||
          current.attachmentInputs || current.botAttachmentSubmission || current.chatImages?.length) return
      if (parseCompactCommand(current.text) !== null) {
        toast.info("请在会话空闲时从主输入框发送 /compact。")
        return
      }
      const ids = referencedDesignSnapshots(current.text)
      if (ids.length) {
        const problem = await validateDesignDraft(threadId, ids)
        if (getQueuedMessage(current.id) !== current || threadContext.getThreadState(threadId).queueEdit?.id === current.id) return
        if (problem) {
          setRejectedDesignDraft({ threadId, ids, text: current.text, queuedId: current.id })
          setError(problem)
          return
        }
      }
      // Claim ownership before crossing the IPC boundary. This synchronously
      // blocks local editing, reordering, and auto-drain while main is deciding
      // whether it can accept the steer.
      guidingQueuedMessageIdsRef.current.add(current.id)
      updateQueuedMessage(current.id, { handoffRequestedAt: new Date() })
      try {
        const result = await window.api.agent.queueCurrentRunMessage(threadId, {
          id: current.id,
          content: getQueuedModelContent(current),
          displayContent: guardCoordinatorPlainText(getQueuedDisplayContent(current, true))
        })
        if (result.queued) {
          toast.success("已提交给当前运行，会在下一次模型调用前接收")
          return
        }
        // The user can delete the draft while its async hook preparation is in
        // flight. Main records a withdrawal tombstone; no fallback UI is needed.
        if (!getQueuedMessage(current.id)) return
        if (result.reason === "withdrawn") {
          deleteQueuedMessage(current.id)
          return
        }
        if (result.reason === "already_injected") {
          // Main is authoritative: this id already reached the model loop and
          // was durably persisted before injection. Never clear the handoff or
          // promote it into the ordinary queue, which would submit it twice.
          try {
            const reconciliation = await window.api.agent.reconcileCurrentRunQueuedMessages(
              threadId,
              [current.id]
            )
            if (classifyGuidedMessage(current.id, reconciliation) === "durable") {
              if (!threadMessages.some((item) => item.id === current.id)) {
                appendMessage({
                  id: current.id,
                  role: "user",
                  content: guardCoordinatorPlainText(getQueuedDisplayContent(current, true)),
                  created_at: new Date()
                })
              }
              deleteQueuedMessage(current.id)
            }
          } catch (error) {
            console.warn("[ChatContainer] Failed to reconcile already-injected draft:", error)
          }
          toast.message("该消息已由当前运行接收，正在同步记录")
          return
        }
        if (getQueuedMessage(current.id)?.handoffRequestedAt) {
          updateQueuedMessage(current.id, { handoffRequestedAt: undefined })
        }
        if (result.reason === "active_goal") {
          toast.message("Active Goal 运行中，请先暂停 Goal 再引导消息")
          return
        }
        if (result.reason === "hook_blocked") {
          toast.error(result.message || "该消息被 Hook 策略拦截，已保留在队列中")
          return
        }
        if (result.reason === "run_not_ready") {
          toast.message("当前运行仍在准备中，请稍后重试引导")
          return
        }
        // No steerable foreground run (e.g. background workflow/worker) — surface
        // it to the front of the queue so it drains first once the thread is idle.
        // Clicking 引导 is explicit renewed intent, so it must also resume a
        // Stop-paused queue; the pump's normal idle/goal/approval gates still
        // decide when it may actually submit.
        setQueueAutoDrainSuppressed(false)
        promoteQueuedMessage(current.id)
        toast.message("当前没有可插队的运行，已提到队首")
      } catch (err) {
        console.error("[ChatContainer] Failed to guide queued message:", err)
        if (getQueuedMessage(current.id)?.handoffRequestedAt) {
          updateQueuedMessage(current.id, { handoffRequestedAt: undefined })
        }
        setQueueAutoDrainSuppressed(false)
        promoteQueuedMessage(current.id)
        toast.error("插队失败，已提到队首")
      } finally {
        guidingQueuedMessageIdsRef.current.delete(current.id)
      }
    },
    [
      appendMessage,
      deleteQueuedMessage,
      getQueuedMessage,
      hasActiveGoalRunning,
      promoteQueuedMessage,
      setQueueAutoDrainSuppressed,
      setError,
      threadContext,
      threadMessages,
      threadId,
      updateQueuedMessage
    ]
  )

  const submitQueuedMessage = useCallback(
    async (queued: QueuedMessage): Promise<false | void> => {
      if (isBtwSubmissionBlocked(threadId) || managedTurnRef.current?.composerReadOnlyReason) return
      if (managedTurn?.submitDraft) {
        if (managedTurn.manualCompactionWorkId && !queued.handoffRequestedAt &&
            parseCompactCommand(queued.text) !== null) {
          toast.info("请在任务空闲时从主输入框发送 /compact。")
          return
        }
        await managedTurn.submitDraft(queued)
        return
      }
      if (queued.botHandoffTarget || queued.botExplicitSkill || queued.botWorkReference || queued.botAttachmentSubmission) {
        setError(
          "此草稿曾交给 Bot 任务，请先核对原任务记录。不要重复发送；确认后可删除旧草稿并明确发送新消息。"
        )
        return
      }
      if (!queued.imageDelivery?.frozen && parseCompactCommand(queued.attachmentInputs?.userText ?? queued.text) !== null) {
        setError("排队消息已保留，请从主输入框发送 /compact 命令。")
        return
      }
      if (!stream) return
      // Editing and reordering can start while model or attachment checks await IPC.
      const stillHead = (entry: QueuedMessage) => {
        const state = threadContext.getThreadState(threadId)
        return state.queueEdit?.id !== entry.id && nextOrdinaryQueuedMessage(state.queuedMessages) === entry
      }
      const designReferences = referencedDesignSnapshots(queued.text)
      const validateQueuedDesign = async () => {
        const problem = await validateDesignDraft(threadId, designReferences)
        if (getQueuedMessage(queued.id) !== queued) return false
        if (!problem) {
          setRejectedDesignDraft(previous => previous?.queuedId === queued.id ? undefined : previous)
          return true
        }
        setRejectedDesignDraft({ threadId, ids: designReferences, text: queued.text, queuedId: queued.id })
        setError(problem)
        return false
      }
      let delivery = queued.imageDelivery
      const queueImageIds = queued.chatImages?.map(ref => ref.id)
      if (queueImageIds?.length && !delivery) {
        if (!currentThread || !workspacePath) return
        delivery = { workspacePath, incarnation: threadIncarnationKey(threadDraftIncarnation(currentThread)), source: "" }
        updateQueuedMessage(queued.id, { imageDelivery: delivery }, error => { if (error) setError(error) })
        return
      }
      const scope = delivery && { threadId, workspacePath: delivery.workspacePath, incarnation: delivery.incarnation, messageId: queued.id }
      let alreadyAccepted = false
      const checkDelivery = async () => {
        if (!scope) return true
        const status = await window.api.file.chatImageSubmissionStatus(scope)
        if (getQueuedMessage(queued.id) !== queued) return false
        switch (imageDeliveryAction(status)) {
          case "finish":
            deleteQueuedMessage(queued.id)
            if (status === "failed") reportQueuedImageFailure(queued.id)
            return false
          case "review":
            if (status === "unknown" && delivery?.frozen) markImageReview(queued.id, true)
            else setImageQueueError(queued.id, status === "rejected" ? REJECTED_IMAGE_QUEUE_ERROR : LEGACY_IMAGE_RECEIPT_ERROR)
            return false
          case "wait":
            if (isActiveImageReceipt(status)) setObservedImageReceipt({ threadId, id: queued.id, status })
            return false
          case "send":
            alreadyAccepted = status === "accepted"
            if (status === "accepted" && !delivery?.frozen) {
              setImageQueueError(queued.id, "图片消息已接纳，但缺少原始提交内容，请先核对会话记录。")
              return false
            }
            if (status === "missing" && queueImageIds?.length) {
              await window.api.file.updateImageOwners({ action: "pin", ...scope, ids: queueImageIds })
              if (getQueuedMessage(queued.id) !== queued) {
                if (!getQueuedMessage(queued.id))
                  await window.api.file.updateImageOwners({ action: "unpin", ...scope })
                return false
              }
              if (editingImageIds.has(queued.id)) return false
              await window.api.file.updateImageOwners({ action: "discard", ...scope, ids: queueImageIds })
            }
            return true
        }
      }
      if (scope && (!isSameGitWorkspacePath(scope.workspacePath, workspacePath) || !currentThread ||
          scope.incarnation !== threadIncarnationKey(threadDraftIncarnation(currentThread)))) {
        setImageQueueError(queued.id, IMAGE_QUEUE_WORKSPACE_MISMATCH)
        return
      }
      const sendFrozenImage = async (entry: QueuedMessage, imageScope: NonNullable<typeof scope>) => {
        const canSend = () => {
          const current = getQueuedMessage(entry.id)
          const liveThread = useAppStore.getState().threads.find(thread => thread.thread_id === threadId)
          return current === entry && canClaimQueuedMessage(entry, current) && stillHead(entry) && !editingImageIds.has(entry.id) &&
            chatViewMountedRef.current && currentThreadIdRef.current === threadId &&
            !readOnlyRef.current && !managedTurnRef.current &&
            isSameGitWorkspacePath(imageScope.workspacePath, workspacePathRef.current) &&
            Boolean(liveThread && imageScope.incarnation === threadIncarnationKey(threadDraftIncarnation(liveThread)))
        }
        if (!canSend()) return
        const setPhase = (phase: ImageSendPhase) => {
          queueSendPhases.set(entry.id, phase)
          setQueuePumpTick(tick => tick + 1)
        }
        let acknowledged = false
        let workUserMessageId: string | undefined
        try {
          const status = await runFrozenImageOutbox(entry, {
            status: () => window.api.file.chatImageSubmissionStatus(imageScope),
            canSend,
            send: async (request, id) => {
              if (designReferences.length) {
                const problem = await validateDesignDraft(threadId, designReferences)
                if (!canSend()) return
                if (problem) {
                  setRejectedDesignDraft({ threadId, ids: designReferences, text: entry.text, queuedId: entry.id })
                  setError(problem)
                  throw new Error(problem)
                }
              }
              setPhase("submitted")
              setActiveTurnStartTime(Date.now())
              clearFinishedWorkflowRun()
              let transportError: Error | undefined
              await stream.submit({ messages: [{ type: "human", content: request.message }] }, {
                trackCompactOutcome: compactEnabled,
                onCompactWorkFinished: id => { workUserMessageId = id },
                onSubmitError: error => {
                  transportError = error instanceof Error ? error : new Error(String(error))
                  if (!acknowledged && designReferences.length && currentThreadIdRef.current === threadId) {
                    setRejectedDesignDraft({ threadId, ids: designReferences, text: entry.text, queuedId: entry.id })
                    setError(transportError.message)
                  }
                },
                onPromptAccepted: () => {
                  if (acknowledged) return
                  acknowledged = true
                  if (designReferences.length) clearRejectedDesignDraft(entry.text, entry.id)
                  setPhase("accepted")
                  const display = guardCoordinatorPlainText(getQueuedDisplayContent(entry, true))
                  void appendVisibleUserMessageWithTime(display, { id, controls: entry.attachmentInputs?.partsV2 ? entry : undefined, layoutV2: entry.attachmentInputs,
                    hasChatImages: Boolean(entry.chatImages?.length), attachmentDelivery: request.attachmentDelivery })
                  if (!threadMessages.length && hasDefaultTitle) {
                    const title = entry.text.trim() || entry.skillName
                    if (title) generateTitleForFirstMessage(threadId, title, entry.skillName, entry.skillDescription)
                  }
                },
                config: { configurable: { thread_id: threadId, hook_turn_id: id, chat_images: entry.chatImages,
                  attachment_delivery: request.attachmentDelivery, attachment_inputs: entry.attachmentInputs,
                  legacy_frozen_image_replay: !request.attachmentDelivery || undefined,
                  model_id: request.modelId, agent_mode: request.mode,
                  ...(designReferences.length ? { referenced_design_snapshot_ids: designReferences } : {}) } }
              })
              if (transportError) throw transportError
            },
            finish: failed => {
              if (getQueuedMessage(entry.id) !== entry) return
              deleteQueuedMessage(entry.id)
              if (entry.imageDelivery?.frozen?.attachmentDelivery) void syncDurableTranscript()
              if (failed) reportQueuedImageFailure(entry.id, workUserMessageId)
            }
          })
          if (isActiveImageReceipt(status)) {
            setObservedImageReceipt({ threadId, id: entry.id, status })
          } else if (status === "unknown") {
            if (getQueuedMessage(entry.id) === entry) markImageReview(entry.id, true)
          } else if (status === "rejected" || status === "missing") {
            setImageQueueError(entry.id, status === "rejected" ? REJECTED_IMAGE_QUEUE_ERROR : "图片消息未获接纳，原输入已保留在队列中。")
          }
        } finally {
          setActiveTurnStartTime(null)
        }
      }
      if (!await checkDelivery()) return
      if (!alreadyAccepted && queued.attachmentInputs?.files.some(file => file.onDemand)) {
        const blocked = await coordinatorBlocksSelection(queued.attachmentInputs.userText)
        if (getQueuedMessage(queued.id) !== queued) return
        if (blocked || !window.api.file.attachmentQa || !selectionEntry || !fairTextEnabled(selectionEntry) ||
            queued.attachmentInputs.files.some(file => file.onDemand && file.selection?.entry !== selectionEntry)) {
          setError("当前入口或模式无法按需读取文档。消息已保留在队列中，请切回原入口和模式，或重新添加附件。")
          return
        }
      }
      if (!alreadyAccepted && queued.attachmentInputs && hasNarrowedAttachmentSelection(queued.attachmentInputs.files)) {
        // Only a durable acceptance can resume an immutable request with its original quote.
        if (hasQueuedSelectionReferences(queued)) {
          setError(SELECTION_REFERENCE_ERROR)
          return
        }
        const blocked = await coordinatorBlocksSelection(queued.attachmentInputs.userText)
        if (getQueuedMessage(queued.id) !== queued) return
        if (blocked) {
          setError(COORDINATOR_SELECTION_ERROR + " 消息已保留在队列中。")
          return
        }
      }
      const currentSelectedModel = models.find(model => model.id === currentModel && model.available)
      const replacementVisionModel = currentSelectedModel?.inputModalities?.includes("image")
        ? currentSelectedModel : undefined
      if (scope && delivery?.frozen) {
        if (!delivery.frozen.attachmentDelivery && !canReplayLegacyImageModel(delivery.frozen.modelId, alreadyAccepted, models)) {
          setImageQueueError(queued.id, alreadyAccepted ? "已接纳的旧图片提交缺少原模型标识，请先核对原记录。" : LEGACY_FROZEN_MODEL_ERROR)
          return
        }
        await sendFrozenImage(queued, scope)
        return
      }
      let draftForSubmission = queued
      if (queued.botReplyTo?.role === "user") {
        const isCurrent = () => {
          const current = getQueuedMessage(queued.id)
          return chatViewMountedRef.current && currentThreadIdRef.current === threadId &&
            !readOnlyRef.current && !managedTurnRef.current && current === queued &&
            canClaimQueuedMessage(queued, current)
        }
        if (!isCurrent()) return
        try {
          const botReplyTo = await revalidateOrdinaryBotReply(currentThread, queued.botReplyTo)
          if (!isCurrent()) return
          draftForSubmission = { ...queued, botReplyTo }
        } catch {
          if (isCurrent()) setError(ORDINARY_BOT_QUOTE_UNAVAILABLE)
          return
        }
      }
      let frozenScope: AttachmentDeliveryScope | undefined
      let frozenInputs = queued.attachmentInputs
      let verifiedLayout: AttachmentPreflightResult["compiledV2"]
      if (scope && queued.attachmentInputs) {
        const inputs = queued.attachmentInputs
        let verified: AttachmentPreflightResult | undefined
        const outcome = await authorizeAttachmentDelivery(async allowTextOnly => {
          verified = await window.api.file.preflightAttachmentDelivery({
            ...inputs, threadId, workspacePath: scope.workspacePath, messageId: queued.id,
            usedInputTokens: threadContext.getThreadState(threadId).tokenUsage?.inputTokens,
            modelId: currentModel || queued.modelId, allowTextOnly
          })
          const recipients = [{ botId: "", scope: verified, fileSummaries: verified.fileSummaries }]
          if (queued.attachmentConsent)
            assertStableAttachmentRoute([{ botId: "", scope: queued.attachmentConsent }], recipients)
          return recipients
        }, recipients => getQueuedMessage(queued.id) === queued && chatViewMountedRef.current &&
          currentThreadIdRef.current === threadId && (inputs.allowTextOnly &&
          sameDeliveryScope(queued.attachmentConsent, recipients[0].scope) || confirmTextDelivery(recipients)),
          async recipients => {
            if (queued.attachmentConsent && getQueuedMessage(queued.id) === queued && chatViewMountedRef.current &&
                currentThreadIdRef.current === threadId)
              await reviewAttachmentChange([{ botId: "", scope: queued.attachmentConsent }], recipients, undefined, false)
          }).catch(cause => {
          if (getQueuedMessage(queued.id) === queued) setImageQueueError(queued.id,
            cause instanceof Error ? cause.message : "附件发送范围无法确认，请保留草稿。", currentModel)
          return undefined
        })
        if (!outcome || !verified || getQueuedMessage(queued.id) !== queued || editingImageIds.has(queued.id)) return
        frozenScope = deliveryScope(verified)
        frozenInputs = { ...inputs, allowTextOnly: outcome.allowTextOnly }
        if (inputs.partsV2) {
          verifiedLayout = verified.compiledV2
          if (!verifiedLayout) { setImageQueueError(queued.id, "附件顺序未核实，请保留草稿。"); return }
          draftForSubmission = { ...draftForSubmission, attachmentConsent: frozenScope, chatImages: verifiedLayout.chatImages }
        }
        else if (frozenScope.mode === "text") draftForSubmission = { ...draftForSubmission,
          attachmentModelBlocks: verified.textAttachmentBlocks ?? compileTextAttachmentParts(inputs.files) }
      }
      const fullMessage = getQueuedModelContent(draftForSubmission, "workbench", verifiedLayout?.message)
      // Older drafts can predate the edit guard. Image goals use this queue intentionally.
      const commandText = frozenInputs?.partsV2 ? frozenInputs.userText : fullMessage
      if (!delivery && isGoalSlashCommandInput(commandText)) {
        setError("排队消息已保留，请从主输入框发送 /goal 命令。")
        return
      }
      if (!fullMessage.trim()) {
        deleteQueuedMessage(queued.id)
        return
      }
      // A persisted draft can outlive its selected model, credentials, or
      // workspace. Keep it queued and surface the same local validation as a
      // live send instead of creating an optimistic bubble that can only fail
      // in the backend.
      const queuedModel = queued.modelId
        ? models.find((model) => model.id === queued.modelId)
        : undefined
      const pinnedLegacy = delivery && !frozenScope && await window.api.routing.getMode() === "pinned"
      if (pinnedLegacy && !replacementVisionModel) {
        setImageQueueError(queued.id, LEGACY_IMAGE_QUEUE_SCOPE_ERROR)
        return
      }
      const selectedModel = frozenScope ? { id: frozenScope.modelId } : pinnedLegacy ? replacementVisionModel : delivery
        ? (queuedModel?.available && queuedModel.inputModalities?.includes("image") ? queuedModel : replacementVisionModel) ??
          models.find(model => model.available && model.inputModalities?.includes("image"))
        : queuedModel?.available ? queuedModel : currentSelectedModel
      if (!selectedModel) {
        if (delivery) {
          setImageQueueError(queued.id, IMAGE_QUEUE_MODEL_REQUIRED_ERROR)
          return
        }
        if (!queued.modelId && !currentModel) {
          setError(QUEUE_MODEL_REQUIRED_ERROR)
        } else if (queuedModel || currentSelectedModel) {
          setError((queuedModel || currentSelectedModel)?.unavailableReason || QUEUE_MODEL_UNAVAILABLE_ERROR)
        } else {
          setError(QUEUE_MODEL_MISSING_ERROR)
        }
        return
      }
      const queuedModelId = selectedModel.id
      if (!workspacePath) {
        // The draft remains queued on this validation return, so persist a
        // successful stale-model fallback now. In the send path the draft is
        // claimed and removed instead; its failure handler re-parks it with the
        // same resolved model id.
        if (queued.modelId !== queuedModelId && !queued.attachmentInputs?.routeFingerprint) {
          updateQueuedMessage(queued.id, { modelId: queuedModelId })
        }
        setError(QUEUE_WORKSPACE_REQUIRED_ERROR)
        return
      }
      if (!scope && queued.attachmentInputs &&
          queued.attachmentInputs.files.some(file => file.content.length || file.fileInfoOnly || file.selection)) {
        try {
          const verified = await window.api.file.preflightAttachmentDelivery({
            ...queued.attachmentInputs, threadId, workspacePath, modelId: queuedModelId,
            usedInputTokens: threadContext.getThreadState(threadId).tokenUsage?.inputTokens
          })
          if (queued.attachmentInputs.files.some(file => file.selection) &&
              requireAttachmentRouteFingerprint(queued.attachmentInputs.routeFingerprint) !== verified.routeFingerprint)
            throw new Error("附件接收端已变化，请重新核对附件后发送。")
        } catch (cause) {
          if (getQueuedMessage(queued.id) === queued)
            setError(cause instanceof Error ? cleanIpcError(cause) : "附件正文额度无法核实，消息已保留在队列中。")
          return
        }
        if (getQueuedMessage(queued.id) !== queued || !chatViewMountedRef.current ||
            currentThreadIdRef.current !== threadId || readOnlyRef.current || managedTurnRef.current ||
            latestModelSelection.current !== currentModel) return
      }
      const displayContent = guardCoordinatorPlainText(getQueuedDisplayContent(draftForSubmission, true))
      // A queued message is a fresh turn: resolve agent_mode from the user's
      // current selection (plus a [coordinator] text prefix), matching handleSubmit
      // exactly — including the async hydration below. A draft can auto-drain before
      // the live send path ever ran (e.g. the very first turn on a coordinator/workflow
      // thread was composed, queued while busy, and the run finishes before the user
      // ever hits a live send), so `agentModeHydratedRef` may still be unresolved here.
      // Skipping this hydration would route that turn through the wrong mode.
      const pendingModeSave = agentModeSaveRef.current
      try {
        await pendingModeSave
      } catch {
        return
      }
      const coordinatorPrefixed =
        !managedTurn &&
        !disableCoordinatorModeOption &&
        canChangeAgentMode &&
        /^\s*(?:\[coordinator\]|#coordinator)\s*[:-]?/i.test(fullMessage)
      let submitAgentMode: ChatAgentMode = disableCoordinatorModeOption
        ? "normal"
        : coordinatorPrefixed
          ? "coordinator"
          : persistedAgentModeRef.current
      if (disableWorkflowModeOption && submitAgentMode === "workflow") {
        submitAgentMode = "normal"
      }
      if (!coordinatorPrefixed && !agentModeHydratedRef.current) {
        submitAgentMode = await loadResolvedAgentMode()
          .then((resolvedMode) => {
            persistedAgentModeRef.current = resolvedMode
            return resolvedMode
          })
          .catch((error) => {
            console.warn("[ChatContainer] Failed to resolve queued draft agent mode:", error)
            return agentMode
          })
        if (disableWorkflowModeOption && submitAgentMode === "workflow") {
          submitAgentMode = "normal"
        }
        agentModeHydratedRef.current = true
        if (submitAgentMode !== agentMode) {
          setAgentMode(submitAgentMode)
        }
      }
      if (
        (disableCoordinatorModeOption && agentMode === "coordinator") ||
        (disableWorkflowModeOption && agentMode === "workflow")
      ) {
        agentModeHydratedRef.current = true
        setAgentMode("normal")
      } else if (
        !coordinatorPrefixed &&
        submitAgentMode === "coordinator" &&
        agentMode !== "coordinator"
      ) {
        agentModeHydratedRef.current = true
        setAgentMode("coordinator")
      }
      // Agent-mode hydration above is asynchronous. The user may edit, delete,
      // or guide this draft while it is awaiting that result. Claim it only if
      // the authoritative queue still contains the exact same version and it
      // has not been handed to the active run. No await occurs between this
      // check and deletion, so the claim is atomic on the renderer event loop.
      if (designReferences.length && !await validateQueuedDesign()) return
      const currentQueued = getQueuedMessage(queued.id)
      if (isBtwSubmissionBlocked(threadId) || !canClaimQueuedMessage(queued, currentQueued) || !stillHead(queued)) return
      if (draftForSubmission !== queued && (currentQueued !== queued || !chatViewMountedRef.current ||
          currentThreadIdRef.current !== threadId || readOnlyRef.current || managedTurnRef.current)) return
      const isFirstMessage = threadMessages.length === 0
      if (scope && delivery) {
        if (currentQueued !== queued || editingImageIds.has(queued.id) ||
          (frozenScope && latestModelSelection.current !== currentModel)) return
        const frozen = { message: fullMessage, modelId: queuedModelId, ...(frozenScope ? { attachmentDelivery: frozenScope } : {}), mode: submitAgentMode === "multi" ? "normal" as const : submitAgentMode }
        let persistError: string | null = "图片消息未能保存"
        updateQueuedMessage(queued.id, { ...(frozenInputs ? { attachmentInputs: frozenInputs } : {}),
          ...(verifiedLayout ? { chatImages: verifiedLayout.chatImages } : {}), imageDelivery: { ...delivery, frozen } }, error => { persistError = error })
        if (persistError) {
          setImageQueueError(queued.id, persistError)
          return
        }
        const saved = getQueuedMessage(queued.id)
        if (saved?.imageDelivery?.frozen === frozen) await sendFrozenImage(saved, scope)
        return
      }
      if (!designReferences.length) deleteQueuedMessage(queued.id)
      else queueSendPhases.set(queued.id, "submitted") // Kept visible until the design is accepted.
      // Reuse the draft's own id for the optimistic bubble. If stream.submit below
      // throws, the catch re-parks this same draft and the pump retries it — without
      // a stable id, each retry would call appendMessage with a FRESH uuid and leave
      // a new orphaned "ghost" user bubble behind every attempt (appendMessage upserts
      // by id, so re-using queued.id makes a retry replace the same bubble instead).
      const appendQueued = () => appendVisibleUserMessageWithTime(displayContent, {
        id: queued.id,
        controls: queued.attachmentInputs?.partsV2 ? queued : undefined, layoutV2: queued.attachmentInputs,
        contextLabel: queued.contextLabel
      })
      if (!designReferences.length) await appendQueued()
      if (isBtwSubmissionBlocked(threadId)) {
        removeLocalMessage(queued.id)
        prependQueuedMessage(queued)
        return
      }
      if (isFirstMessage) {
        const titleSource = queued.text.trim() || (queued.skillBlock ? "使用技能" : "")
        if (hasDefaultTitle && titleSource) {
          generateTitleForFirstMessage(
            threadId,
            titleSource,
            queued.skillName,
            queued.skillDescription
          )
        }
      }
      const startTime = Date.now()
      setActiveTurnStartTime(startTime)
      clearFinishedWorkflowRun()
      const previousOutcome = projectedCompactTurnOutcomes?.get(queued.id)
      const retryingAbnormalTurn = previousOutcome === "interrupted" || previousOutcome === "failed"
      let promptAccepted = false
      try {
        await stream.submit({ messages: [{ type: "human", content: fullMessage }] }, {
          trackCompactOutcome: compactEnabled,
          onSubmitError: designReferences.length ? () => {
            if (!promptAccepted && currentThreadIdRef.current === threadId) {
              setRejectedDesignDraft({ threadId, ids: designReferences, text: queued.text, queuedId: queued.id })
            }
          } : undefined,
          onPromptAccepted: () => {
            promptAccepted = true
            if (designReferences.length) {
              clearRejectedDesignDraft(queued.text, queued.id)
              if (getQueuedMessage(queued.id) === queued) {
                deleteQueuedMessage(queued.id)
                void appendQueued()
              }
            }
            // Queued sends can reuse the ID of a previous run, even after a mode switch.
            const stoppedGuideIds = forgetCompactStopBeforeGuideReply(threadId, queued.id)
            const clearPreviousOutcome = retryingAbnormalTurn || compactStopRestorePending || stoppedGuideIds.length > 0
            if (clearPreviousOutcome) {
              // A pending history read may still see the old interruption.
              const retriedIds = new Set([queued.id, ...stoppedGuideIds])
              for (const id of retriedIds) recordCompactTurnOutcome(id, "retried")
              setRestoredCompactStops((previous) =>
                previous?.threadId === threadId && previous.userMessageIds?.some((id) => retriedIds.has(id))
                  ? { threadId, userMessageIds: previous.userMessageIds.filter((id) => !retriedIds.has(id)) }
                  : previous
              )
            }
          },
          config: {
            configurable: {
              thread_id: threadId,
              model_id: queuedModelId,
              chat_images: draftForSubmission.chatImages,
              ...(draftForSubmission.attachmentInputs?.partsV2 ? { attachment_inputs: draftForSubmission.attachmentInputs,
                attachment_delivery: draftForSubmission.attachmentConsent } : {}),
              ...(designReferences.length ? { referenced_design_snapshot_ids: designReferences } : {}),
              agent_mode: submitAgentMode === "multi" ? "normal" : submitAgentMode,
              hook_turn_id: queued.id
            }
          }
        })
      } finally {
        setActiveTurnStartTime(null)
      }
      // The stream may resolve on Stop or report an error without rejecting.
      if (sideComposer && !promptAccepted) return false
    },
    [
      agentMode,
      compactEnabled,
      projectedCompactTurnOutcomes,
      compactStopRestorePending,
      recordCompactTurnOutcome,
      appendVisibleUserMessageWithTime,
      canChangeAgentMode,
      coordinatorBlocksSelection,
      selectionEntry,
      clearFinishedWorkflowRun,
      clearRejectedDesignDraft,
      currentModel,
      currentThread,
      deleteQueuedMessage,
      disableCoordinatorModeOption,
      disableWorkflowModeOption,
      generateTitleForFirstMessage,
      hasDefaultTitle,
      getQueuedMessage,
      loadResolvedAgentMode,
      managedTurn,
      models,
      prependQueuedMessage,
      removeLocalMessage,
      reportQueuedImageFailure,
      syncDurableTranscript,
      setActiveTurnStartTime,
      setError,
      markImageReview,
      setImageQueueError,
      sideComposer,
      stream,
      threadContext,
      threadId,
      threadMessages.length,
      updateQueuedMessage,
      workspacePath
    ]
  )

  // Queue validation errors are recoverable configuration prompts. Once the
  // selected model and workspace are usable, clear only those known errors so
  // the parked draft can resume; unrelated run failures still block auto-drain.
  useEffect(() => {
    if (historyOnly || !threadError) return
    const head = nextOrdinaryQueuedMessage(queuedMessages)
    if (threadError === SELECTION_REFERENCE_ERROR && (!head || !hasQueuedSelectionReferences(head))) {
      clearError()
      return
    }
    const blocked = imageQueueErrors.get(threadId)
    if (blocked?.id === head?.id && blocked?.message === threadError && blocked.preflightModel !== undefined &&
        blocked.preflightModel !== currentModel) {
      clearImageQueueError(blocked.id)
      return
    }
    if (threadError === IMAGE_QUEUE_WORKSPACE_MISMATCH) {
      if (head?.imageDelivery && currentThread && isSameGitWorkspacePath(head.imageDelivery.workspacePath, workspacePath) &&
          head.imageDelivery.incarnation === threadIncarnationKey(threadDraftIncarnation(currentThread)))
        clearImageQueueError(head.id)
      return
    }
    if (!workspacePath) return
    const selectedModel = models.find(model => model.id === currentModel && model.available)
    if (threadError === LEGACY_FROZEN_MODEL_ERROR && head && canReplayLegacyImageModel(head.imageDelivery?.frozen?.modelId, false, models)) {
      clearImageQueueError(head.id)
    } else if (threadError === LEGACY_IMAGE_QUEUE_SCOPE_ERROR && selectedModel?.inputModalities?.includes("image") && head) {
      clearImageQueueError(head.id)
    } else if (threadError === IMAGE_QUEUE_MODEL_REQUIRED_ERROR) {
      const originalModelId = head?.imageDelivery?.frozen?.modelId ?? head?.modelId
      if (head?.imageDelivery && models.some(model => model.available &&
          (model.id === currentModel || model.id === originalModelId) && model.inputModalities?.includes("image")))
        clearImageQueueError(head.id)
    } else if (selectedModel && RECOVERABLE_QUEUE_ERRORS.has(threadError)) {
      clearError()
    }
  }, [clearError, clearImageQueueError, currentModel, currentThread, historyOnly, models,
    queuedMessages, threadError, threadId, workspacePath])

  // A receipt can outlive the renderer and queue order. Keep the thread fenced
  // until its frozen requests have been checked, even if a plain draft moves ahead.
  useEffect(() => {
    if (!imageReceiptKey) {
      setCheckedImageReceiptKey("")
      return
    }
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const reconcile = async () => {
      let retry = false
      let deferred = false
      let live: typeof observedImageReceipt = null
      const isLocal = (id: string) => queueSendPhases.has(id) || editingImageIds.has(id)
      for (const entry of imageReceiptCandidates) {
        if (disposed) return
        if (getQueuedMessage(entry.id) !== entry) continue
        if (isLocal(entry.id)) { deferred = true; continue }
        const delivery = entry.imageDelivery!
        const scope = { threadId, workspacePath: delivery.workspacePath, incarnation: delivery.incarnation, messageId: entry.id }
        try {
          const status = await window.api.file.chatImageSubmissionStatus(scope)
          if (disposed) return
          if (getQueuedMessage(entry.id) !== entry) continue
          if (isLocal(entry.id)) { deferred = true; continue }
          if (isActiveImageReceipt(status)) {
            live ??= { threadId, id: entry.id, status }
            retry = true
          } else if (imageDeliveryAction(status) === "finish") {
            deleteQueuedMessage(entry.id, error => {
              if (error) setImageQueueError(entry.id, error)
              else {
                clearImageQueueError(entry.id)
                if (delivery.frozen?.attachmentDelivery) void syncDurableTranscript()
                if (status === "failed") reportQueuedImageFailure(entry.id)
              }
            })
          } else if (status === "unknown") {
            markImageReview(entry.id, true)
          } else if (status === "rejected") {
            if (unconfirmedImageIds.has(entry.id)) markImageReview(entry.id, false)
            const state = threadContext.getThreadState(threadId)
            if (!state.error && nextOrdinaryQueuedMessage(state.queuedMessages)?.id === entry.id)
              setImageQueueError(entry.id, REJECTED_IMAGE_QUEUE_ERROR)
          }
        } catch {
          // A temporary read failure does not make the in-flight request retryable.
          deferred = true
        }
      }
      if (disposed) return
      if (!deferred) {
        setCheckedImageReceiptKey(imageReceiptKey)
        setObservedImageReceipt(current => current?.threadId === live?.threadId &&
          current?.id === live?.id && current?.status === live?.status ? current : live)
      } else if (live) {
        setObservedImageReceipt(live)
      }
      if (retry || deferred) {
        const settling = live && live.id === stoppingImage?.id && live.status !== "awaiting"
        timer = setTimeout(() => void reconcile(), settling ? 150 : 1000)
      }
    }
    void reconcile()
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
    }
  }, [clearImageQueueError, deleteQueuedMessage, getQueuedMessage, imageReceiptCandidates, imageReceiptKey,
    markImageReview, reportQueuedImageFailure, setImageQueueError, stoppingImage, submitReleaseVersion,
    syncDurableTranscript, threadContext, threadId, unconfirmedImageIds])

  // Reconcile handed-off drafts against main-process state instead of guessing
  // from an idle transition. Durable messages leave the draft queue, messages
  // still owned by the run stay handed off, and only unconsumed messages return
  // to normal auto-drain. This also repairs a lost injection event or reload.
  useEffect(() => {
    if (historyOnly || managedTurn?.submitDraft) return
    if (isLoading || pendingApproval || historyLoading) return
    const handedOff = queuedMessages.filter(
      (queued) => queued.handoffRequestedAt && !queued.botHandoffTarget && !queued.botExplicitSkill
    )
    if (handedOff.length === 0) return

    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const canReconcile = (): boolean =>
      !cancelled && !historyOnlyRef.current && !isReadOnlyProjectSearchThread(threadId) &&
      !isBtwSubmissionBlocked(threadId)
    if (!canReconcile()) return
    const scheduleRetry = (): void => {
      retryTimer = setTimeout(() => {
        if (canReconcile()) setQueuePumpTick((tick) => tick + 1)
      }, 1000)
    }
    void window.api.agent
      .reconcileCurrentRunQueuedMessages(
        threadId,
        handedOff.map((queued) => queued.id)
      )
      .then(async ({ pendingIds, injectedIds, durableIds }) => {
        if (!canReconcile()) return
        const pending = new Set([...pendingIds, ...injectedIds])
        const durable = new Set(durableIds)
        const visibleIds = new Set(threadMessages.map((message) => message.id))
        const missingDurableIds = handedOff
          .filter((queued) => durable.has(queued.id) && !visibleIds.has(queued.id))
          .map((queued) => queued.id)
        const missingDurableIdSet = new Set(missingDurableIds)
        if (missingDurableIds.length > 0) {
          const synced = await syncDurableTranscript(missingDurableIds, canReconcile)
          if (!canReconcile()) return
          if (!synced) {
            scheduleRetry()
            return
          }
        }
        let shouldRetry = false
        for (const queued of handedOff) {
          if (durable.has(queued.id)) {
            // Missing durable messages and their handed-off drafts are committed
            // atomically by syncDurableTranscript. A separately queued delete
            // could otherwise run after its lifecycle fence became stale.
            if (!missingDurableIdSet.has(queued.id)) deleteQueuedMessage(queued.id)
          } else if (pending.has(queued.id)) {
            shouldRetry = true
          } else {
            updateQueuedMessage(queued.id, { handoffRequestedAt: undefined })
          }
        }
        // A renderer reload can lose the original queue IPC callback while main
        // is still inside a slow Hook. Poll only while main still owns a handoff;
        // auto-drain remains blocked until it becomes durable or unconsumed.
        if (shouldRetry) scheduleRetry()
      })
      .catch((error) => {
        if (!canReconcile()) return
        console.warn("[ChatContainer] Failed to reconcile guided drafts:", error)
        // A transient IPC failure must not strand an ambiguous handoff forever.
        // Keep it blocked from auto-drain, then retry authoritative reconciliation.
        scheduleRetry()
      })

    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [
    deleteQueuedMessage,
    historyLoading,
    historyOnly,
    isLoading,
    managedTurn,
    pendingApproval,
    queuePumpTick,
    queuedMessages,
    syncDurableTranscript,
    threadId,
    threadMessages,
    updateQueuedMessage
  ])

  // Auto-drain the queue head once the thread is idle. Gated on !hasActiveGoalRunning
  // so a draft never slips into the gap between two goal legs (it waits for the goal
  // to complete/pause). Serializes on submitInFlightRef — the SAME lock handleSubmit's
  // live-send path uses (see willEnqueueWhileBusy above) — rather than a second,
  // pump-only ref: the pump holds this lock for the duration of its own submit
  // (below), so checking it here covers BOTH "another live send is in flight" and
  // "the pump itself is already mid-flight" with one shared source of truth. This is
  // a UX ordering guard, not a data-safety one — useStream's own client-side queue
  // already fully serializes submit() calls on this stream instance (see the longer
  // note by willEnqueueWhileBusy), so nothing is ever lost either way. What a second,
  // uncoordinated lock WOULD produce: a live "/goal resume" (unconditionally excluded
  // from willEnqueueWhileBusy — goal commands must never be silently parked in the
  // queue) could slip in ahead of the pump's own stream.submit and end up silently
  // queued behind it inside the SDK with no visible indication why, while the pump's
  // optimistic UI (bubble already appended, draft already removed from the queue)
  // sits there looking "sent." Failing fast here avoids that. The shared release
  // version forces a re-check after each settle, including across component remounts.
  useEffect(() => {
    if (managedTurn?.submitDraft) return
    if (isBtwSubmissionBlocked(threadId)) return
    if (sideRestoring) return
    if (queueAutoDrainSuppressed) return
    if (submitInFlightRef.current.has(threadId)) return
    if (isLoading || pendingApproval || threadError || !stream) return
    if (historyLoading || readOnly || contextReminderPending || bizRetryPending) return
    if (hasActiveGoalRunning) return
    // Reconciliation owns transcript ordering for every handed-off draft, not
    // only the queue head. Draining any ordinary item first could append it
    // before a previously injected guided turn whose acknowledgement is late.
    const next = nextOrdinaryQueuedMessage(queuedMessages)
    if (!next || next.id === editingQueueId || activeImageReceipt || imageReceiptCheckPending ||
        parkingImageIds.has(next.id) || editingImageIds.has(next.id)) return

    if (!tryAcquireSubmitInFlightLock(submitInFlightRef, true, threadId)) return
    if (next.chatImages?.length) {
      queueSendPhases.set(next.id, "preparing")
      setQueuePumpTick(tick => tick + 1)
    }
    const recoverQueuedSubmission = async (message?: string) => {
      if (isBtwSubmissionBlocked(threadId)) return
      if (next.chatImages?.length) {
        if (message !== undefined) setImageQueueError(next.id, message)
        return
      }
      if (message !== undefined) setError(message)
      let durable: boolean | undefined
      try {
        const reconciliation = await window.api.agent.reconcileCurrentRunQueuedMessages(
          threadId,
          [next.id]
        )
        durable = reconciliation.durableIds.includes(next.id)
      } catch (reconcileError) {
        console.warn(
          "[ChatContainer] Failed to reconcile queued submission after stream error:",
          reconcileError
        )
      }
      // Main may have durably accepted the user turn before the model/runtime
      // failed. Keep that failed turn visible and never retry its side effects.
      if (durable === true) return
      if (isBtwSubmissionBlocked(threadId)) return
      if (message === undefined) {
        const state = threadContext.getThreadState(threadId)
        if (!state.error) {
          if (durable === undefined) {
            setError("无法确认排队消息是否已发送，正在核对对话记录。")
          } else if (!state.queueAutoDrainSuppressed) {
            setError("排队消息未确认，已保留在队列中。")
          }
        }
      }

      // No durable turn exists, or transport failure made that ambiguous. Remove
      // the optimistic bubble and restore the draft. Ambiguous drafts are marked
      // handed-off so normal drain waits for the existing reconcile effect.
      removeLocalMessage(next.id)
      // Restore the failed head at the front so transient failures do not
      // reorder a FIFO queue (A,B must not become B,A).
      const savedModelStillAvailable = models.some(
        (model) => model.id === next.modelId && model.available
      )
      const currentModelAvailable = models.some(
        (model) => model.id === currentModel && model.available
      )
      prependQueuedMessage({
        ...next,
        ...(!savedModelStillAvailable && currentModelAvailable && currentModel
          ? { modelId: currentModel }
          : {}),
        ...(durable === undefined ? { handoffRequestedAt: new Date() } : {}),
        updated_at: new Date()
      })
    }
    submitQueuedMessage(next)
      .then(
        accepted => accepted === false ? recoverQueuedSubmission() : undefined,
        error => recoverQueuedSubmission(error instanceof Error ? error.message : String(error))
      )
      .finally(() => {
        queueSendPhases.delete(next.id)
        releaseSubmitInFlightLock(submitInFlightRef, true, threadId)
      })
  }, [
    activeImageReceipt,
    imageReceiptCheckPending,
    editingQueueId,
    bizRetryPending,
    contextReminderPending,
    currentModel,
    hasActiveGoalRunning,
    historyLoading,
    isLoading,
    models,
    managedTurn,
    pendingApproval,
    prependQueuedMessage,
    queueAutoDrainSuppressed,
    queuePumpTick,
    queuedMessages,
    readOnly,
    removeLocalMessage,
    setError,
    setImageQueueError,
    sideRestoring,
    stream,
    submitReleaseVersion,
    submitQueuedMessage,
    submitInFlightRef,
    threadError,
    threadContext,
    threadId
  ])

  const reconcileBotDrafts = managedTurn?.reconcileDrafts
  const botDraftReceiptRevision = managedTurn?.draftReceiptRevision
  useEffect(() => {
    if (historyOnly || !reconcileBotDrafts || historyLoading) return
    const reconcile = (): void => {
      if (!historyOnlyRef.current) void reconcileBotDrafts(queuedMessages)
    }
    reconcile()
    window.addEventListener("focus", reconcile)
    return () => window.removeEventListener("focus", reconcile)
  }, [reconcileBotDrafts, botDraftReceiptRevision, queuedMessages, historyLoading, historyOnly])

  const handleKeyDown = (e: React.KeyboardEvent | KeyboardEvent): void => {
    if (managedTurnRef.current?.composerReadOnlyReason) return
    // IME composing (Chinese/Japanese/Korean) should not trigger submit on Enter
    const isComposing = ("nativeEvent" in e ? e.nativeEvent.isComposing : e.isComposing) || isComposingRef.current
    if (isComposing) return

    // Slash popover nav takes over keys while open.
    if (slash.mode.kind === "slash") {
      if (e.key === "Enter" && !e.shiftKey && (isBareGoalSlashCommandInput(input) || parseCompactCommand(input) === "")) {
        e.preventDefault()
        const form = (e.target as HTMLElement).closest("form")
        form?.requestSubmit()
        return
      }
      if (e.key === "ArrowDown") {
        e.preventDefault()
        slash.moveSelection(1)
        return
      }
      if (e.key === "ArrowUp") {
        e.preventDefault()
        slash.moveSelection(-1)
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        clearCapabilityQuery()
        return
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        const command = slash.mode.commands[slash.selectedIdx]
        if (command) {
          e.preventDefault()
          applySlashCommand(command)
          return
        }

        const skillIdx = slash.selectedIdx - slash.mode.commands.length
        const s = slash.mode.skills[skillIdx]
        if (s) {
          e.preventDefault()
          applySkillSelection(s)
          return
        }
        // No match: swallow. Letting "/xxx" submit as literal text is almost
        // never what the user meant when they opened the picker.
        e.preventDefault()
        return
      }
    }

    if (!managedTurn?.mentionOptions && atFileMentions.mode.kind === "at-file") {
      if (e.key === "ArrowDown") {
        e.preventDefault()
        atFileMentions.moveSelection(1)
        return
      }
      if (e.key === "ArrowUp") {
        e.preventDefault()
        atFileMentions.moveSelection(-1)
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        atFileMentions.dismiss()
        return
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        const selected = atFileMentions.mode.suggestions[atFileMentions.selectedIdx]
        if (selected) {
          e.preventDefault()
          applyAtFileMention(selected)
          return
        }
      }
    }

    if (e.key === "Backspace" && compactDraft === "") {
      e.preventDefault()
      setInput("")
      return
    }
    if (compactDraft === null && promptHistory.navigate("nativeEvent" in e ? e.nativeEvent : e)) return

    // Backspace at start of empty input removes the selected skill/browser chip.
    // Skip while IME is composing — there Backspace edits the pinyin buffer,
    // not the textarea, and the user doesn't intend to drop the chip.
    if (e.key === "Backspace" && !isComposing && input.length === 0 && mentionedFiles.length > 0) {
      e.preventDefault()
      setMentionedFiles((prev) => prev.slice(0, -1))
      return
    }

    if (e.key === "Backspace" && !isComposing && selectedSkill && input.length === 0) {
      e.preventDefault()
      setSelectedSkill(null)
      return
    }

    if (
      shouldRemoveBuiltinBrowserChipWithBackspace({
        browserSelected: selectedBuiltinBrowser,
        inputLength: input.length,
        isComposing,
        key: e.key
      })
    ) {
      e.preventDefault()
      setSelectedBuiltinBrowser(false)
      return
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit(e)
    }
  }

  // Auto-resize textarea based on content
  useEffect(() => {
    if (!visible) return
    if (textareaResizeFrameRef.current !== null) {
      cancelAnimationFrame(textareaResizeFrameRef.current)
    }
    textareaResizeFrameRef.current = requestAnimationFrame(() => {
      textareaResizeFrameRef.current = null
      adjustTextareaHeight()
    })
    return () => {
      if (textareaResizeFrameRef.current !== null) {
        cancelAnimationFrame(textareaResizeFrameRef.current)
        textareaResizeFrameRef.current = null
      }
    }
  }, [adjustTextareaHeight, input, composerReadOnly, visible])

  useEffect(() => {
    if (surface !== "btw" || !stream || effectiveInputDisabled || !workspacePath) return
    const root = chatRootRef.current
    const pane = root?.closest<HTMLElement>("[data-btw-pane]")
    const active = document.activeElement
    if (pane && (active === root || active === pane || active === pane.querySelector("[data-btw-active-tab]"))) {
      inputRef.current?.focus({ preventScroll: true })
    }
  }, [surface, Boolean(stream), effectiveInputDisabled, workspacePath])

  const handleCancel = async (e: Pick<Event, "preventDefault" | "stopPropagation">): Promise<void> => {
    e.preventDefault()
    e.stopPropagation()

    if (managedTurn) {
      try {
        await managedTurn.cancel()
      } catch {
        toast.error("停止失败，请重试")
      }
      return
    }
    if (scheduledTaskLoading && scheduledTaskId) {
      try {
        await window.api.scheduledTasks.cancel(scheduledTaskId)
      } catch (err) {
        console.error("[ChatContainer] Failed to cancel scheduled task:", err)
      }
      // 取消是发信号等收敛;若主进程实际无任务在跑(渲染态因丢 done 冻结),
      // 上面的调用是空操作且不会再有事件回来解锁——立即用权威态校正自愈。
      threadContext.reconcileScheduledRunStates()
    } else if (scheduledTaskLoading && threadId === "heartbeat") {
      try {
        await window.api.heartbeat.cancel()
      } catch (err) {
        console.error("[ChatContainer] Failed to cancel heartbeat:", err)
      }
      threadContext.reconcileScheduledRunStates()
    } else if (scheduledTaskLoading) {
      // Cancel through IM's queue so its event, replies and runtime settle
      // together. The managed stream terminal clears loading after cleanup.
      try {
        await window.api.builtinRobot.cancelThread(threadId)
      } catch (err) {
        console.error("[ChatContainer] Failed to cancel remote task:", err)
        toast.error("停止远程任务失败，请重试")
      }
    } else {
      // Match Claude Code coordinator semantics: the main stop button stops the
      // foreground turn only. Durable background workers are stopped explicitly
      // via the separate background-worker stop control.
      threadContext.suppressCoordinatorNotificationAutoRun(threadId)
      // Stop must actually stop: don't let a queued draft immediately fire a new
      // run right behind the one being cancelled. Lives in thread-context (not a
      // local ref) because TabbedPanel unmounts ChatContainer entirely when the
      // user switches to a file tab — a local ref would silently reset to false
      // the moment they glance at an open file and back, undoing the suppression.
      setQueueAutoDrainSuppressed(true)
      // Capture the exact request before stream.stop() releases the local send
      // phase. A recovered receipt can also be stopped without a local stream.
      const imageId = isLoading
        ? imageReceiptCandidates.find(entry => {
            const phase = queueSendPhases.get(entry.id)
            return phase === "submitted" || phase === "accepted"
          })?.id
        : activeImageReceipt?.id
      const restoreImage = imageId ? markImageStopping(imageId) : undefined
      try {
        const trackCompactStop = compactEnabled || Boolean(stream?.getActiveUserMessageId())
        let stoppedBeforeGuideReplyOrigin: string | undefined
        // Preserve the normal unsubscribe-before-cancel order. Only protected
        // streams need to start and await the same IPC before unsubscribing.
        let cancellation: Promise<boolean | void> | undefined
        const cancel = () => (cancellation ??= window.api.agent.cancel(
          threadId, trackCompactStop ? { reportForeground: true } : undefined
        ))
        const [stoppedUserMessageId, cancelled] = await Promise.all([
          trackCompactStop
            ? stream?.stopWithOutcome((_id, originId) => { stoppedBeforeGuideReplyOrigin = originId }, cancel)
            : stream?.stop(cancel),
          cancel()
        ])
        if (cancelled && stoppedUserMessageId) {
          // A guide without a reply has no forkable checkpoint to restore this label.
          if (stoppedBeforeGuideReplyOrigin) {
            rememberCompactStopBeforeGuideReply(threadId, stoppedUserMessageId, stoppedBeforeGuideReplyOrigin)
          }
          recordCompactTurnOutcome(stoppedUserMessageId, "interrupted")
        }
        if (isManagedRunSessionActive) {
          toast.success("已退出托管模式", { duration: 1200 })
        }
      } catch (error) {
        if (!restoreImage) throw error
        restoreImage()
        toast.error("停止失败，请重试")
      } finally {
        if (goalUi.goal) {
          void refreshGoalUi({ includeEvents: true })
        }
      }
    }
  }

  const cancelFocusedTurn = useRef(handleCancel)
  useLayoutEffect(() => { cancelFocusedTurn.current = handleCancel })
  const ownsEscape = useCallback((event: KeyboardEvent): boolean => {
    const app = useAppStore.getState()
    if (app.mainView !== "thread" || app.showCustomizeView) return false
    if (surface === "default" && app.currentThreadId !== threadId) return false
    if (surface === "default" && !getVisibleBtwPane()) return true
    return ownsChatPaneEscape(event, chatRootRef.current, false)
  }, [surface, threadId])

  useEffect(() => {
    if ((surface !== "default" && surface !== "btw") || managedTurn || readOnly || showCustomizeView || !isLoading || pendingUserInput) return
    function stopOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || getChatEscapeOverlay(event)) return
      if (surface === "default" && !getVisibleBtwPane()) return
      if (!ownsEscape(event)) return
      void cancelFocusedTurn.current(event).catch(() => toast.error("停止失败，请重试"))
    }
    window.addEventListener("keydown", stopOnEscape)
    return () => window.removeEventListener("keydown", stopOnEscape)
  }, [surface, managedTurn, readOnly, showCustomizeView, isLoading, pendingUserInput, ownsEscape])

  const stopGenerationButton = (
    <button
      type="button"
      onClick={handleCancel}
      aria-label={managedTurn?.stopLabel ?? "停止生成"}
      title={managedTurn?.stopLabel ?? "停止生成"}
      className="flex size-8 shrink-0 items-center justify-center rounded-full bg-destructive text-destructive-foreground transition-colors hover:bg-destructive/90"
    >
      <Square className="size-3 fill-current" />
    </button>
  )

  const modelAndModeControls = (
    <>
      <ModelSwitcher threadId={threadId} triggerRef={modelTrigger} />
      <AgentModeSwitcher
        showWorkflow
        mode={
          (disableCoordinatorModeOption && agentMode === "coordinator") ||
          (disableWorkflowModeOption && agentMode === "workflow")
            ? "normal"
            : agentMode
        }
        locked={isLoading || !canChangeAgentMode}
        lockedReason={agentModeSwitchDisabledReason}
        disabledModes={{
          coordinator: Boolean(coordinatorModeDisabledReason),
          workflow: Boolean(workflowModeDisabledReason)
        }}
        disabledModeReasons={{
          coordinator: coordinatorModeDisabledReason,
          workflow: workflowModeDisabledReason
        }}
        onChange={handleAgentModeChange}
      />
    </>
  )

  const handleCancelBackgroundWorkers = async (): Promise<void> => {
    try {
      await window.api.agent.cancel(threadId, { cancelWorkers: true })
    } catch (err) {
      console.error("[ChatContainer] Failed to cancel coordinator workers:", err)
    }
  }

  useEffect(() => {
    if (historyOnly) return
    void loadSkills()
    return () => {
      skillsLoadRequestIdRef.current += 1
      if (surface !== "btw") void window.api.harnessBoard.cancelCatalogRequests("chat-binding").catch(() => undefined)
    }
  }, [historyOnly, loadSkills, pluginVersion, harnessFeatureBinding?.projectId, surface])

  // One application-lifetime bridge translates skills:changed into one cache
  // revision. ChatContainer and RightPanel then share the same refresh promise.
  useEffect(() => {
    const unsubscribe = subscribeSkillCatalogInvalidation(() => {
      void loadSkills()
    })
    ensureSkillsChangedInvalidationSource((listener) => window.api.skills.onChanged(listener))
    ensureDisabledSkillsChangedInvalidationSource((listener) =>
      window.api.hooks.onChanged(listener)
    )
    return unsubscribe
  }, [loadSkills])

  // ── Skill creation human-confirmation listener ──────────
  useEffect(() => {
    if (surface === "btw") return
    console.log("[ChatContainer] Registering skill confirm listener")
    const cleanup = window.api.skillEvolution.onConfirmRequest((req) => {
      // Ignore events that belong to a different thread (stale background run)
      if (req.threadId ? req.threadId !== threadId : threadId !== useAppStore.getState().currentThreadId) return
      console.log("[ChatContainer] Received skill confirm request:", req.requestId, req.name)
      setSkillConfirmRequest(req)
      // Mark generation as done — RightPanel will switch the card to "completed"
      setSkillGenerationPhase("done", undefined, threadId)
    })
    return cleanup
  }, [surface, threadId, setSkillGenerationPhase])

  const handleSkillApprove = useCallback((requestId: string, content: string): void => {
    if (surface === "btw") {
      void respondBtwSkillConfirmation(threadId, requestId, true, content)
      return
    }
    console.log("[ChatContainer] Approving skill confirm request:", requestId)
    void window.api.skillEvolution.confirmResponse(requestId, true, content)
    setSkillConfirmRequest(null)
  }, [surface, threadId])

  const handleSkillReject = useCallback((requestId: string): void => {
    if (surface === "btw") {
      void respondBtwSkillConfirmation(threadId, requestId, false)
      return
    }
    console.log("[ChatContainer] Rejecting skill confirm request:", requestId)
    void window.api.skillEvolution.confirmResponse(requestId, false)
    setSkillConfirmRequest(null)
  }, [surface, threadId])

  // ── Skill intent banner listener (Mode A: "Want to save as skill?") ──
  useEffect(() => {
    if (surface === "btw") return
    console.log("[ChatContainer] Registering skill intent listener")
    const cleanup = window.api.skillEvolution.onIntentRequest((req) => {
      // Ignore events that belong to a different thread (stale background run)
      if (req.threadId ? req.threadId !== threadId : threadId !== useAppStore.getState().currentThreadId) return
      console.log(
        "[ChatContainer] Received skill intent request:",
        req.requestId,
        req.mode,
        req.turnCount,
        req.toolCallCount
      )
      setSkillIntentRequest(req)
    })
    return cleanup
  }, [surface, threadId])

  const handleSkillIntentYes = useCallback((): void => {
    if (!skillIntentRequest) return
    if (surface === "btw") {
      void respondBtwSkillIntent(threadId, skillIntentRequest.requestId, true)
      return
    }
    console.log("[ChatContainer] Accepting skill intent request:", skillIntentRequest.requestId)
    // Cache the proposal context so the user can retry if generation hangs or fails
    setSkillRetryContext({
      context: skillIntentRequest.context,
      intentMode: skillIntentRequest.mode
    }, threadId)
    setSkillGenerationPhase("generating", undefined, threadId)
    setSkillIntentRequest(null)
    void window.api.skillEvolution.intentResponse(skillIntentRequest.requestId, true)
  }, [surface, threadId, skillIntentRequest, setSkillGenerationPhase, setSkillRetryContext])

  const handleSkillIntentNo = useCallback((): void => {
    if (!skillIntentRequest) return
    if (surface === "btw") {
      void respondBtwSkillIntent(threadId, skillIntentRequest.requestId, false)
      return
    }
    console.log("[ChatContainer] Skipping skill intent request:", skillIntentRequest.requestId)
    setSkillIntentRequest(null)
    void window.api.skillEvolution.intentResponse(skillIntentRequest.requestId, false)
  }, [surface, threadId, skillIntentRequest])

  // ── Skill generation streaming progress — update global store so RightPanel shows progress ──
  useEffect(() => {
    if (surface === "btw") return
    const cleanup = window.api.skillEvolution.onGenerating((evt) => {
      // Ignore events that belong to a different thread (stale background run)
      if (evt.threadId ? evt.threadId !== threadId : threadId !== useAppStore.getState().currentThreadId) return
      if (evt.phase === "start") {
        setSkillGenerationPhase("generating", undefined, threadId)
      } else if (evt.phase === "token") {
        appendSkillGenerationToken(evt.text, threadId)
      } else if (evt.phase === "done") {
        // confirmRequest will arrive shortly — keep phase as "generating" until then
      } else if (evt.phase === "error") {
        setSkillGenerationPhase("error", evt.text || "生成失败", threadId)
      }
    })
    return cleanup
  }, [surface, threadId, setSkillGenerationPhase, appendSkillGenerationToken])
  // ────────────────────────────────────────────────────────

  const getSkillId = useCallback((skill: SkillMetadata): string => {
    const idSegments = getSkillMetadataId(skill).split("/").filter(Boolean)
    const fromId = idSegments.length > 0 ? idSegments[idSegments.length - 1] : undefined
    const fromPath = skill?.path?.replace(/\\/g, "/").split("/").slice(-2, -1)[0]
    return (fromId || fromPath || skill.name || "").toLowerCase()
  }, [])

  const buildSkillPrompt = useCallback(
    (skill: SkillMetadata): string => {
      const skillId = getSkillId(skill)

      // For custom skills, use the skill's description if available
      if (skill.source === "user") {
        const skillName = skill.name || skillId
        return [
          `请使用 ${skillName} 技能帮我处理相关任务。`,
          "需求说明：<请补充>",
          "输出：结果、关键改动、验证方式。"
        ].join("\n")
      }

      // Existing prompt mapping for built-in skills
      const promptMap: Record<string, string> = {
        "algorithmic-art": [
          "请帮我生成一套算法艺术方案。",
          "主题与风格：<请补充>",
          "输出：创意说明、实现步骤、可直接运行的代码。"
        ].join("\n"),
        "brand-guidelines": [
          "请按品牌规范统一这份内容的视觉风格。",
          "品牌调性：<请补充>",
          "输出：改造方案、关键规范、最终可用结果。"
        ].join("\n"),
        "canvas-design": [
          "请设计一张视觉海报。",
          "场景与受众：<请补充>",
          "输出：版式思路、配色建议、成稿方案。"
        ].join("\n"),
        docx: [
          "请帮我处理 Word 文档。",
          "具体需求：<新建/修改/排版/提取内容>",
          "输出：处理结果与修改要点。"
        ].join("\n"),
        "doc-coauthoring": [
          "请和我一起协作完善这份文档。",
          "文档类型与目标：<请补充>",
          "输出：结构优化建议和可直接使用的正文。"
        ].join("\n"),
        "frontend-design": [
          "请帮我设计并实现前端界面。",
          "页面目标与风格：<请补充>",
          "输出：页面方案、关键代码、验证方式。"
        ].join("\n"),
        "internal-comms": [
          "请帮我撰写内部沟通稿。",
          "沟通对象与目的：<请补充>",
          "输出：清晰版本正文与可选精简版。"
        ].join("\n"),
        "mcp-builder": [
          "请帮我搭建一个 MCP 服务。",
          "目标能力与外部系统：<请补充>",
          "输出：实现步骤、核心代码、联调说明。"
        ].join("\n"),
        pdf: [
          "请帮我处理 PDF 文档。",
          "具体操作：<提取/合并/拆分/转换/校对>",
          "输出：处理结果与关键说明。"
        ].join("\n"),
        pptx: [
          "请帮我制作或优化演示文稿。",
          "主题与页数预期：<请补充>",
          "输出：大纲、页面建议、可交付稿件。"
        ].join("\n"),
        "skill-creator": [
          "请使用skill-creator技能帮我创建一个新技能包。",
          "技能用途与触发场景：<请补充>",
          "输出：技能结构、说明文档、示例。"
        ].join("\n"),
        "slack-gif-creator": [
          "请帮我制作一个用于 Slack 的动图。",
          "内容主题：<请补充>",
          "输出：制作方案、参数建议、成品要求。"
        ].join("\n"),
        "theme-factory": [
          "请帮我应用统一主题风格。",
          "应用对象：<文档/页面/演示稿>",
          "输出：主题方案与落地结果。"
        ].join("\n"),
        "web-app-testing": [
          "请帮我测试这个 Web 应用。",
          "重点流程：<请补充>",
          "输出：测试步骤、问题清单、修复建议。"
        ].join("\n"),
        "webapp-testing": [
          "请帮我测试这个 Web 应用。",
          "重点流程：<请补充>",
          "输出：测试步骤、问题清单、修复建议。"
        ].join("\n"),
        "security-review": [
          "请使用 security-review 技能对当前分支变更做安全审查。",
          "要求：仅输出高置信度（>=8/10）的中高危漏洞，避免误报。",
          "输出：按 漏洞标题/严重级别/影响文件与位置/利用路径/修复建议 的结构化报告。"
        ].join("\n"),
        "web-artifacts-builder": [
          "请帮我构建一个交互页面。",
          "功能目标：<请补充>",
          "输出：页面结构、实现代码、使用说明。"
        ].join("\n"),
        xlsx: [
          "请帮我处理表格数据。",
          "任务内容：<清洗/计算/格式化/分析>",
          "输出：处理结果、公式或规则说明。"
        ].join("\n"),
        "code-review-expert": [
          "请使用 code-review-expert 技能对当前 git 变更做结构化代码审查。",
          "审查范围：SOLID 原则、安全漏洞、性能问题、错误处理、边界条件。",
          "输出：按 P0-P3 严重级别分类的结构化报告，完成后询问是否修复。"
        ].join("\n"),
        "vercel-react-best-practices": [
          "请基于 React 最佳实践审查/优化当前组件代码。",
          "关注点：渲染性能、组合模式、状态管理、异步处理、打包优化。",
          "输出：问题列表、优化建议、改造代码。"
        ].join("\n"),
        "audit-website": [
          "请对以下网站做全面安全审计。",
          "目标网址：<请补充>",
          "输出：漏洞清单、风险等级、修复建议。"
        ].join("\n"),
        "supabase-postgres-best-practices": [
          "请基于 PostgreSQL 最佳实践审查当前数据库设计或查询。",
          "关注点：索引优化、RLS 安全策略、连接池、N+1 查询、分区策略。",
          "输出：问题诊断、优化建议、改进 SQL。"
        ].join("\n"),
        "typescript-advanced-types": [
          "请帮我优化 TypeScript 类型定义，运用高级类型技巧。",
          "目标文件或模块：<请补充>",
          "输出：类型改进方案、重构代码、类型安全提升说明。"
        ].join("\n"),
        "api-design-principles": [
          "请基于 API 设计原则审查/设计当前接口。",
          "API 类型：<REST / GraphQL>",
          "输出：设计规范建议、接口定义、示例代码。"
        ].join("\n"),
        "architecture-patterns": [
          "请基于架构模式对当前项目结构提出改进方案。",
          "关注点：Clean Architecture、六边形架构、DDD 领域驱动设计。",
          "输出：架构诊断、重构方案、目录结构建议。"
        ].join("\n"),
        "error-handling-patterns": [
          "请审查当前代码的错误处理策略并提出改进。",
          "关注点：异常层次、重试机制、熔断器、优雅降级。",
          "输出：问题清单、模式建议、改进代码。"
        ].join("\n"),
        "planning-with-files": [
          "请使用文件驱动规划方式管理当前复杂任务。",
          "任务目标：<请补充>",
          "输出：task_plan.md、findings.md、progress.md 三份规划文档。"
        ].join("\n"),
        "scheduler-assistant": [
          "请帮我设置一个定时提醒或周期任务。",
          '需求：<请补充，如"5分钟后提醒我喝水"、"每天早上9点提醒我看邮件">',
          "输出：任务创建结果、下次执行时间。"
        ].join("\n")
      }
      return (
        promptMap[skillId] ||
        [
          "请帮我处理该技能相关任务。",
          "需求说明：<请补充>",
          "输出：结果、关键改动、验证方式。"
        ].join("\n")
      )
    },
    [getSkillId]
  )

  const handleOpenMarketBySecondaryCategory = useCallback(
    (secondaryCategory: string): void => {
      useAppStore.setState({
        marketInitialSkillCategory: secondaryCategory,
        marketInitialSkillFilters: ["featured", "certified"],
        marketInitialSkillSearchQuery: null,
        marketInitialSkillDetailName: null
      })
      setShowCustomizeView(true, "market")
    },
    [setShowCustomizeView]
  )

  const handleOpenMarketBySkill = useCallback(
    (skillName: string): void => {
      useAppStore.setState({
        marketInitialSkillCategory: null,
        marketInitialSkillFilters: null,
        marketInitialSkillSearchQuery: null,
        marketInitialSkillDetailName: skillName
      })
      setShowCustomizeView(true, "market")
    },
    [setShowCustomizeView]
  )

  const handleOpenOrganizationSkillMarket = useCallback(
    (skillName?: string): void => {
      useAppStore.setState({
        marketInitialTab: "orgSkill",
        marketInitialSkillCategory: null,
        marketInitialSkillFilters: null,
        marketInitialSkillSearchQuery: null,
        marketInitialSkillDetailName: skillName || null
      })
      setShowCustomizeView(true, "market")
    },
    [setShowCustomizeView]
  )

  const handleUseSkillPrompt = useCallback(
    (skill: SkillMetadata, customPrompt?: string): void => {
      const prompt = buildSkillPrompt(skill)
      const nextInput = customPrompt || prompt
      setInput(nextInput)
      requestAnimationFrame(() => {
        const textarea = botInputRef.current ?? inputRef.current
        if (!textarea) return
        textarea.focus()
        const cursor = nextInput.length
        textarea.setSelectionRange(cursor, cursor)
      })
    },
    [buildSkillPrompt, setInput]
  )

  const welcomePane = useMemo(() => {
    if (displayMessages.length !== 0 || isLoading || historyLoading) return null

    return (
      <div className="pt-6">
        {(shouldShowHarnessDialogTips || shouldShowNextActionDialogTips) && harnessDialogTips ? (
          <DialogTipsMarkdown content={harnessDialogTips} />
        ) : !shouldShowWelcomeHeadline || harnessFeatureBinding ? null : (
          <RotatingHeadline />
        )}
      </div>
    )
  }, [
    displayMessages.length,
    harnessDialogTips,
    harnessFeatureBinding,
    historyLoading,
    isLoading,
    shouldShowHarnessDialogTips,
    shouldShowNextActionDialogTips,
    shouldShowWelcomeHeadline
  ])

  const extractMessageText = useCallback((content: Message["content"]): string => {
    return getMessageText(content)
  }, [])

  const handleEditUserMessage = useCallback(
    (message: Message): void => {
      if (managedTurnRef.current?.composerReadOnlyReason || replySource?.editReady === false) return
      const original = extractMessageText(message.content)
      // Strip the trailing <CMBDEVCLAW-SKILL-USE-V1> block first so the raw tag
      // doesn't leak into the composer. Restore the chip by looking the skill
      // up in the current skills list — if the skill was removed since that
      // message was sent, drop the chip and surface a notice; sending the raw
      // name as text is never useful.
      const controls = displayControls(message.content)
      const skillParsed = controls?.skill === false ? null : parseSkillUseBlock(original)
      // Bot sends keep the selected skill in their Host-verified origin instead
      // of the visible body. Ordinary chats retain their existing marker path.
      if (surface === "bot" && replySource?.workTopicFor) {
        const ref = replySource.workTopicFor(message.id)?.reference ?? null
        const draft = threadContext.getThreadState(threadId)
        if (draft.draftBotWorkReference?.workId !== ref?.workId &&
            (draft.draftInput || draft.draftAttachments.length || draft.draftMentionedWorkspaceFiles.length ||
             draft.draftBotReplyTo || draft.draftSkill || draft.draftBuiltinBrowser)) {
          toast.info("切换任务前，请先处理当前草稿。")
          return
        }
        threadContext.getThreadActions(threadId).setDraftBotWorkReference(ref)
      }
      const originSkill = replySource?.skillFor?.(message.id) ?? (surface === "default" ? message.botHistoryInputOrigin?.explicitSkill : undefined)
      if (surface === "default" && message.botHistoryInputOrigin?.replyTo) setDraftBotReplyTo(null)
      const bodyAfterSkill = skillParsed ? skillParsed.rest : original
      const browserParsed = controls?.browser === false
        ? { browserSelected: false, visibleText: bodyAfterSkill }
        : parseBuiltinBrowserEditDraft(bodyAfterSkill)
      const bodyAfterBrowser = browserParsed.visibleText
      let missingSkillName: string | null = null
      // Only touch selectedSkill when the edited message itself carried a skill
      // ref. Editing an unrelated old message must NOT silently wipe whatever
      // skill the user has currently picked in the composer — that's user
      // intent for the next send, unrelated to the message being edited.
      if (originSkill) {
        // Preserve the exact selection while the catalog loads; the existing
        // restored-draft flow revalidates availability before sending.
        setSelectedSkill({ ...originSkill, restored: true })
        setSelectedBuiltinBrowser(false)
      } else if (skillParsed) {
        // Match by path first, fall back to name. Path is the more stable
        // identifier when a plugin and a custom skill happen to share a name —
        // without it we'd silently restore the chip to "the wrong foo".
        const hit =
          skills.find((s) => s.path === skillParsed.skillPath) ??
          skills.find((s) => s.name === skillParsed.skillName)
        if (hit) {
          setSelectedSkill(hit)
        } else {
          setSelectedSkill(null)
          missingSkillName = skillParsed.skillName
        }
      }
      if (browserParsed.browserSelected) {
        setSelectedSkill(null)
        setSelectedBuiltinBrowser(true)
      }
      // MessageBubble already removed known V2 label ranges. Only legacy rows use header lines.
      const nextInput = attachmentDisplayText(message.content) !== undefined ? bodyAfterBrowser :
        bodyAfterBrowser.replace(/^(?:📎[^\n]*\n)+(?:\n)?/u, "").trim()
      setInput(nextInput)

      requestAnimationFrame(() => {
        const textarea = botInputRef.current ?? inputRef.current
        if (!textarea) return
        textarea.focus()
        const cursor = nextInput.length
        textarea.setSelectionRange(cursor, cursor)
      })
      if (missingSkillName) {
        toast.warning(`原消息使用的技能「${missingSkillName}」当前不可用，已从草稿中移除`)
      }
      if (!missingSkillName) {
        toast.success("已填充到输入框，编辑后可重新发送")
      }
    },
    [
      extractMessageText,
      setInput,
      setSelectedBuiltinBrowser,
      skills,
      replySource,
      threadContext,
      threadId,
      surface,
      setDraftBotReplyTo,
      setSelectedSkill
    ]
  )

  const handleSetGoalFromMessage = useCallback(
    (text: string): void => {
      const body = text.trim()
      if (!body) {
        toast.error("这条消息没有可设置为 Goal 的内容")
        return
      }
      const nextInput = /^\/goal(?:\s|$)/i.test(body) ? body : `/goal ${body}`
      setInput(nextInput)
      requestAnimationFrame(() => {
        const textarea = botInputRef.current ?? inputRef.current
        if (!textarea) return
        textarea.focus()
        textarea.setSelectionRange(nextInput.length, nextInput.length)
      })
      toast.success("已填入 Goal 草稿，确认后发送")
    },
    [setInput]
  )

  const handleForkFromMessage = useCallback(
    async (message: Message): Promise<void> => {
      if (isLoading || forkingMessageId) return
      const sourceThreadId = threadId
      const requestId = messageForkRequestIdRef.current + 1
      messageForkRequestIdRef.current = requestId
      setForkingMessageId(message.id)
      try {
        const checkpoint = await window.api.threads.resolveForkCheckpointForMessage({
          threadId: sourceThreadId,
          messageId: message.id,
          message: {
            id: message.id,
            role: message.role,
            content: message.content,
            tool_calls: message.tool_calls
          }
        })
        if (
          messageForkRequestIdRef.current !== requestId ||
          currentThreadIdRef.current !== sourceThreadId
        ) {
          return
        }
        if (!checkpoint) {
          toast.error(getMessageForkCheckpointHint())
          return
        }
        setForkDestinationMode("local")
        setForkWorkspacePath(null)
        setMessageForkTarget({
          sourceThreadId,
          sourceWorkspacePath: currentForkWorkspacePath,
          message,
          checkpoint
        })
      } catch (error) {
        if (
          messageForkRequestIdRef.current !== requestId ||
          currentThreadIdRef.current !== sourceThreadId
        ) {
          return
        }
        toast.error(
          getMessageForkCheckpointHint(
            error instanceof Error ? error.message : "读取 fork checkpoint 失败"
          )
        )
      } finally {
        if (messageForkRequestIdRef.current === requestId) {
          setForkingMessageId(null)
        }
      }
    },
    [currentForkWorkspacePath, forkingMessageId, isLoading, threadId]
  )

  const handleSelectForkWorkspace = useCallback(async (): Promise<string | null> => {
    if (selectingForkWorkspace) return forkWorkspacePath
    setSelectingForkWorkspace(true)
    try {
      const path = await window.api.workspace.select()
      if (path) {
        setForkDestinationMode("workspace")
        setForkWorkspacePath(path)
      }
      return path
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "选择工作区失败")
      return null
    } finally {
      setSelectingForkWorkspace(false)
    }
  }, [forkWorkspacePath, selectingForkWorkspace])

  const resetMessageForkDialog = useCallback((): void => {
    messageForkRequestIdRef.current += 1
    setMessageForkTarget(null)
    setForkDestinationMode("local")
    setForkWorkspacePath(null)
    setSelectingForkWorkspace(false)
  }, [])

  useEffect(() => {
    messageForkRequestIdRef.current += 1
    setMessageForkTarget(null)
    setForkingMessageId(null)
    setForkDestinationMode("local")
    setForkWorkspacePath(null)
    setSelectingForkWorkspace(false)
  }, [threadId])

  const handleConfirmMessageFork = useCallback(async (): Promise<void> => {
    if (!messageForkTarget || forkingMessageId) return
    if (messageForkTarget.sourceThreadId !== currentThreadIdRef.current) {
      toast.error("当前会话已切换，请回到目标会话后重新点击 fork。")
      resetMessageForkDialog()
      return
    }

    let selectedWorkspacePath = forkWorkspacePath
    if (forkDestinationMode === "workspace" && !selectedWorkspacePath) {
      selectedWorkspacePath = await handleSelectForkWorkspace()
      if (!selectedWorkspacePath) return
    }

    const overrides: ThreadForkOverrides | undefined =
      forkDestinationMode === "workspace" ? { workspacePath: selectedWorkspacePath } : undefined

    const resolvedMessageId =
      messageForkTarget.checkpoint.messageForkMode === "checkpoint"
        ? undefined
        : (messageForkTarget.checkpoint.resolvedMessageId ?? messageForkTarget.message.id)
    const preserveHarnessView =
      surface === "harness-project" || surface === "harness-feature-session"
    setForkingMessageId(messageForkTarget.message.id)
    try {
      const forkedThread = await forkThread(
        {
          sourceThreadId: messageForkTarget.sourceThreadId,
          checkpointId: messageForkTarget.checkpoint.checkpointId,
          ...(resolvedMessageId ? { messageId: resolvedMessageId } : {}),
          overrides
        },
        preserveHarnessView ? { preserveView: true } : undefined
      )
      if (preserveHarnessView) {
        onHarnessSessionCreated?.(forkedThread.thread_id)
      }
      toast.success("已从这条消息创建新会话")
      resetMessageForkDialog()
    } catch (error) {
      toast.error(
        getMessageForkCheckpointHint(error instanceof Error ? error.message : "Fork 会话失败")
      )
    } finally {
      setForkingMessageId(null)
    }
  }, [
    forkDestinationMode,
    forkThread,
    forkWorkspacePath,
    forkingMessageId,
    handleSelectForkWorkspace,
    messageForkTarget,
    onHarnessSessionCreated,
    resetMessageForkDialog,
    surface
  ])

  const handleEditGoal = useCallback((): void => {
    if (managedTurnRef.current?.composerReadOnlyReason) return
    const objective = goalUi.goal?.objective?.trim()
    if (!objective) return
    const nextInput = `/goal ${objective}`
    setInput(nextInput)
    setGoalDetailsOpen(false)
    requestAnimationFrame(() => {
      const textarea = botInputRef.current ?? inputRef.current
      if (!textarea) return
      textarea.focus()
      textarea.setSelectionRange(nextInput.length, nextInput.length)
    })
    toast.success("已填入当前 Goal，可编辑后重新设置")
  }, [goalUi.goal?.objective, setInput])
  // Inlined as JSX (not components) to avoid React remounting on every parent render —
  // declaring a component inside the parent creates a new function reference each render,
  // which causes children to lose focus/animation state.
  const skillIntentBanner = historyOnly || !skillIntentRequest ? null : (
    <div data-chat-notice className="shrink-0 flex items-center gap-3 px-4 py-2.5 bg-violet-500/10 border-b border-violet-500/20 text-xs">
      <Sparkles className="size-3.5 text-violet-500 shrink-0" />
      <div className="flex-1 text-violet-700 dark:text-violet-300 leading-snug">
        {skillIntentRequest.mode === "mode_b_llm" ? (
          <>
            <div>
              大模型判断这段流程具有复用价值，建议将它沉淀为可复用的技能。本次累计{" "}
              <strong>{skillIntentRequest.turnCount}</strong> 轮对话、{" "}
              <strong>{skillIntentRequest.toolCallCount}</strong> 次工具调用。
            </div>
            {skillIntentRequest.recommendationReason ? (
              <div className="mt-0.5 text-[11px] text-violet-600/80 dark:text-violet-200/80">
                推荐依据：{skillIntentRequest.recommendationReason}
              </div>
            ) : null}
          </>
        ) : (
          <div>
            本次累计 <strong>{skillIntentRequest.turnCount}</strong> 轮对话、{" "}
            <strong>{skillIntentRequest.toolCallCount}</strong>{" "}
            次工具调用，是否将它沉淀为可复用的技能？
          </div>
        )}
      </div>
      <button
        className="shrink-0 rounded px-2.5 py-1 bg-violet-500 text-white hover:bg-violet-600 transition-colors font-medium"
        onClick={handleSkillIntentYes}
      >
        创建技能
      </button>
      <button
        className="shrink-0 rounded px-2.5 py-1 text-muted-foreground hover:text-foreground transition-colors"
        onClick={handleSkillIntentNo}
      >
        跳过
      </button>
    </div>
  )

  const nuxDialog = !showNux ? null : (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center">
      <div className="bg-background border border-border rounded-xl shadow-2xl p-6 max-w-md w-full mx-4 space-y-5">
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-5 text-primary" />
          <h2 className="text-lg font-bold">设置 Agent 沙箱环境</h2>
        </div>

        <div className="flex items-start gap-2.5 rounded-md border border-amber-500/30 bg-amber-500/8 p-3 text-sm text-amber-700 dark:text-amber-400">
          <Info className="size-4 shrink-0 mt-0.5" />
          <span>当前默认关闭沙箱。需要隔离执行时，可在设置中手动启用沙箱模式。</span>
        </div>

        {nuxLoading ? (
          <div className="flex flex-col items-center gap-4 py-6">
            <div className="relative size-14">
              <div className="absolute inset-0 size-14 rounded-full border-4 border-primary/15" />
              <div className="absolute inset-0 size-14 rounded-full border-4 border-primary border-t-transparent animate-spin" />
              <div className="absolute inset-0 flex items-center justify-center">
                <ShieldCheck className="size-5 text-primary" />
              </div>
            </div>
            <div className="text-center space-y-1.5">
              <div className="text-sm font-medium transition-all duration-500">
                {nuxLoadingMessage}
              </div>
              <div className="text-xs text-muted-foreground">
                首次配置可能需要 1&ndash;3 分钟，请勿关闭窗口
              </div>
            </div>
            <div className="flex gap-1.5">
              {NUX_LOADING_STEPS.map((_, i) => (
                <div
                  key={i}
                  className={`size-1.5 rounded-full transition-all duration-500 ${
                    i <= nuxLoadingStep ? "bg-primary" : "bg-primary/20"
                  }`}
                />
              ))}
            </div>
          </div>
        ) : null}

        {nuxError ? (
          <div className="rounded-md border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400 space-y-2">
            <p className="font-medium">强隔离沙箱配置失败</p>
            <p className="text-xs opacity-80">{nuxError}</p>
            <p className="text-xs">可重试或选择受限沙箱模式继续使用。</p>
            <div className="flex gap-2 mt-1">
              <button
                className="px-3 py-1.5 text-xs bg-button text-button-foreground rounded-md hover:bg-button/90 transition-colors"
                onClick={() => {
                  setNuxError(null)
                  setNuxLoading(true)
                  window.api.sandbox
                    .completeNux("elevated")
                    .then(() => setShowNux(false))
                    .catch(() => {
                      setShowNux(false)
                    })
                }}
              >
                重试强隔离模式
              </button>
              <button
                className="px-3 py-1.5 text-xs border border-border rounded-md hover:bg-accent transition-colors"
                onClick={() => {
                  window.api.sandbox
                    .completeNux("unelevated")
                    .then(() => setShowNux(false))
                    .catch(() => setShowNux(false))
                }}
              >
                使用受限沙箱模式
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )

  const isMessageForkBusy =
    Boolean(messageForkTarget && forkingMessageId === messageForkTarget.message.id) ||
    selectingForkWorkspace
  const messageForkPreview = messageForkTarget
    ? getForkMessagePreview(messageForkTarget.message)
    : ""
  const messageForkUsesCheckpointBoundary =
    messageForkTarget?.checkpoint.messageForkMode === "checkpoint"
  const messageForkSourceWorkspacePath =
    messageForkTarget?.sourceWorkspacePath ?? currentForkWorkspacePath
  const currentForkWorkspaceLabel = getForkWorkspaceLabel(messageForkSourceWorkspacePath)
  const selectedForkWorkspaceLabel = getForkWorkspaceLabel(forkWorkspacePath)
  const remoteLifecycleState = currentThread?.metadata?.remoteState
  const remoteThreadStatus = pendingApproval
    ? "等待桌面审批"
    : pendingUserInput
      ? "等待桌面补充输入"
      : remoteLifecycleState === "historical"
        ? "接管前历史"
        : remoteLifecycleState === "waiting_desktop"
          ? "等待桌面处理"
          : remoteLifecycleState === "suspended"
            ? "绑定已暂停"
            : remoteLifecycleState === "outcome_unknown"
              ? "执行结果未知"
              : remoteLifecycleState === "rejected"
                ? "远程能力不支持"
                : remoteLifecycleState === "failed"
                  ? "执行失败"
                  : isLoading
                    ? "任务执行中"
                    : currentThread?.status === "error"
                      ? "执行失败"
                      : currentThread?.status === "interrupted"
                        ? "已中止"
                        : "空闲"
  const interruptionNotice = hookInterruption
    ? interruptionNoticeCopy(hookInterruption.event, hookInterruption.action)
    : null
  const remoteThreadTipLabel = remoteThreadInfo?.kind === "inbox" ? "招乎默认聊天" : "远程会话"
  const handleDismissRemoteThreadTip = useCallback(() => {
    setDismissedRemoteTipThreadIds((current) => {
      const next = new Set(current)
      next.add(threadId)
      persistRemoteThreadTipDismissals(next)
      return next
    })
  }, [threadId])
  const retryInLoadingSlot =
    modelRetry?.retryKind === "repetition" &&
    isLoading &&
    !activityPresentation &&
    contextCompaction?.phase !== "started"
  const loadingLabel = retryInLoadingSlot
    ? modelRetry.reason
    : THINKING_MESSAGES[thinkingMessageIndex]
  const chatMessageListFooter = (
    <div
      data-chat-message-footer
      className="space-y-4 pt-4 pb-4"
    >
      {contextCompaction && <ContextCompactionCard compaction={contextCompaction} surface={surface === "bot" ? "bot" : "chat"} />}
      {modelRetry &&
        !retryInLoadingSlot &&
        (modelRetry.retryKind === "completion_gate" || modelRetry.retryKind === "repetition" ? (
          <div className="flex items-start gap-2 rounded-md border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-xs text-status-warning-foreground">
            <span className="mt-0.5 inline-block size-3 shrink-0 animate-spin rounded-full border-2 border-status-warning border-t-transparent" />
            <span>{modelRetry.reason}</span>
          </div>
        ) : (
          <ModelRetryProgress retry={modelRetry} surface={surface === "bot" ? "bot" : "chat"} />
        ))}
      {surface === "bot" && canAnswerUserInput && (
        <UserInputRequestDialog
          key={pendingUserInput?.requestId ?? "idle"}
          request={pendingUserInput}
          onSubmit={handleUserInputSubmit}
          presentation="bot"
          draft={userInputDraft}
          onDraftChange={
            pendingUserInput
              ? (update) => setUserInputDraft(pendingUserInput.requestId, update)
              : undefined
          }
          useComposerForSingleAnswer={botQuestionUsesComposer}
        />
      )}
      {isLoading && (
        <div className="space-y-3">
          {contextCompaction?.phase !== "started" &&
            (activityPresentation ?? (
              <div className="flex items-center gap-2 text-sm">
                <div className="rainbow-spinner" />
                <span className="thinking-shimmer-text" data-text={loadingLabel}>
                  {loadingLabel}
                </span>
                {streamData.isLoading && (
                  <ProcessingDuration
                    key={threadId}
                    startTime={activeTurnStartTime}
                    text="已处理"
                  />
                )}
              </div>
            ))}
          {todos.length > 0 && (surface !== "bot" || showExecutionDetails) && (
            <ChatTodos todos={todos} />
          )}
        </div>
      )}
      {historyOnly ? null : managedTurn && !showExecutionDetails ? (
        workflowRun ? (
          <BackgroundTaskStatus
            run={workflowRun}
            latestUserTime={
              displayMessages[lastUserMessageIndex]
                ? getCreatedTime(displayMessages[lastUserMessageIndex])
                : null
            }
          />
        ) : null
      ) : workflowRun ? (
        liveWorkflowAnchor !== undefined ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {workflowRun.status === "running" && (
              <button
                type="button"
                title="查看或取消当前工作流"
                className="max-w-full truncate rounded-md px-2 py-1 text-xs text-foreground hover:bg-muted focus-visible:outline-foreground"
                onClick={(event) => openWorkflowDetails(workflowRun.runId, event.currentTarget)}
              >
                工作流运行中 · {workflowRun.name}
              </button>
            )}
            <WorkflowHistoryButton threadId={threadId} onOpen={openWorkflowHistory} />
          </div>
        ) : (
          showCompactWorkflows ? (
            <WorkflowCompactCard
              threadId={threadId}
              runId={workflowRun.runId}
              name={workflowRun.name}
              live
              showHistory
              onOpen={openWorkflowDetails}
            />
          ) : (
            <WorkflowRunPanel threadId={threadId} run={workflowRun} />
          )
        )
      ) : hasWorkflowPanelCapability(currentThread?.metadata) ? (
        <WorkflowHistoryButton threadId={threadId} onOpen={showCompactWorkflows ? openWorkflowHistory : undefined} />
      ) : null}
      {!historyOnly && hookInterruption && !isLoading && (
        <div className="flex items-start gap-3 rounded-md border border-status-warning/30 bg-status-warning/10 p-4">
          <ShieldCheck className="mt-0.5 size-5 shrink-0 text-status-warning-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-status-warning-foreground">
              {interruptionNotice?.title}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-status-warning-foreground/80">
              <span className="rounded border border-status-warning/40 px-1.5 py-0.5 font-mono">
                {hookInterruption.event}
              </span>
              <span title={HOOK_TIME_ZONE_LABEL}>
                {formatHookClockTime(hookInterruption.timestamp) ?? "时间无效"}
              </span>
            </div>
            <div className="mt-2 break-words text-sm text-status-warning-foreground">
              {hookInterruption.reason}
            </div>
            {hookInterruption.systemMessage && (
              <div className="mt-2 break-words text-xs text-status-warning-foreground/80">
                {hookInterruption.systemMessage}
              </div>
            )}
            <div className="mt-2 text-xs text-muted-foreground">
              {interruptionNotice?.explanation}
            </div>
          </div>
          <button
            onClick={clearHookInterruption}
            className="shrink-0 rounded p-1 transition-colors hover:bg-status-warning/20"
            aria-label="Dismiss hook notice"
          >
            <X className="size-4 text-muted-foreground" />
          </button>
        </div>
      )}
      {!historyOnly && threadError && !isLoading && (
        <>
          <ChatErrorCard error={threadError} detail={errorDetail} onDismiss={handleDismissError} />
          {visibleRejectedDesignDraft && (
            <button type="button" className="mx-4 mb-3 self-start rounded-full border px-4 py-2 text-sm hover:bg-muted"
              onClick={() => {
                const { ids, text, queuedId } = visibleRejectedDesignDraft
                if (queuedId) {
                  const queued = getQueuedMessage(queuedId)
                  if (!queued || queued.text !== text) return
                  const edited = editDesignDraftText(text, ids, queued.attachmentInputs)
                  if (queued.imageDelivery || queued.id === editingQueueId) {
                    startEditingQueuedMessage(queued, edited)
                    return
                  }
                  if (edited.text || queued.attachmentInputs?.files.length || queued.attachmentModelBlocks ||
                    queued.skillBlock || queued.builtinBrowser || queued.chatImages?.length) {
                    updateQueuedMessage(queued.id, edited)
                  } else deleteQueuedMessage(queued.id)
                } else {
                  const draft = threadContext.getThreadState(threadId)
                  if (draft.draftInput !== input || previewInput.trim() !== text) return
                  const current = inlineEnabled ? inline.current(input).parts : [{ type: "text" as const, text: input }]
                  const parts = withoutDesignDirectives(current, ids)
                  const value = inlineDisplay(parts)
                  const next: InlineDraft = { version: 2, parts, start: value.length, end: value.length }
                  if (inlineEnabled) inline.restore(next)
                  if (value.trim() || hasPendingFilePayload) {
                    pendingDesignRetry.current = {
                      threadId, workspace: workspacePath,
                      source: imageComposerSource({ ...draft, draftInput: value },
                        inlineEnabled ? inline.semanticParts(value, next) : undefined)
                    }
                  }
                  writeInput(value, undefined, undefined, inlineEnabled ? next : undefined)
                }
                setRejectedDesignDraft(undefined)
                clearError()
              }}>移除引用后发送</button>
          )}
          {managedTurn?.configureModel &&
            !models.some((model) => model.id === currentModel && model.available) && (
              <button
                type="button"
                className="mx-4 mb-3 self-start rounded-full border px-4 py-2 text-sm hover:bg-muted"
                onClick={managedTurn.configureModel}
              >
                配置 Bot 模型
              </button>
            )}
        </>
      )}
    </div>
  )

  const canPresentImmediateImage = !sideComposer && !managedTurn && !queueAutoDrainSuppressed && !threadError &&
    !pendingApproval && !readOnly && !historyLoading && !hasActiveGoalRunning && !bizRetryPending &&
    !contextReminderPending && Boolean(stream)
  const immediateQueueHead = canPresentImmediateImage && !isLoading
    ? nextOrdinaryQueuedMessage(queuedMessages)
    : undefined
  const presentedQueue = queuedMessages.map(message => {
    // The durable Bot copy survives until transport confirmation. It is not
    // another waiting message once the host is already running this request.
    if (managedTurn?.submitDraft && message.botInputFileIds?.length) {
      if (managedTurn.activeAttachmentDraftId === message.id)
        return { message, presentation: "hidden" }
      if (managedTurn.sendingDraftIds?.has(message.id) && !managedTurn.queuedVisualDraftIds?.has(message.id))
        return { message, presentation: "submitting-attachment" }
    }
    const receipt = message.imageDelivery?.frozen && imageReceiptCandidates.includes(message)
      ? unconfirmedImageIds.has(message.id) ? "review" : checkingImageReceipts ? "checking" : undefined
      : undefined
    return {
      message,
      presentation: activeImageReceipt?.id === message.id ? "hidden" : imageQueuePresentation(
        message, managedTurn ? undefined : queueSendPhases.get(message.id), message === immediateQueueHead && message.id !== editingQueueId, receipt)
    }
  })
  const pendingImage = presentedQueue.find(item =>
    item.presentation === "preparing" || item.presentation === "sending")
  const visibleQueuedMessages = presentedQueue.filter(item => item.presentation === "queued").map(item => item.message)

  function insertContextMenuToken(symbol: "@" | "/"): void {
    insertingContextToken.current = true
    setContextMenuOpen(false)
    const editor = inputRef.current
    if (!editor) return
    let before = input.slice(0, editor.selectionStart)
    let after = input.slice(editor.selectionEnd)
    if (before && !/\s$/u.test(before)) before += " "
    if (after && !/^\s/u.test(after)) after = " " + after
    const offset = before.length + 1
    const text = before + symbol + after
    const token = { text, offset }
    setMenuTokenCaret(token)
    setInput(text)
    requestAnimationFrame(() => {
      if (inputRef.current === editor && editor.value === text) {
        editor.focus()
        editor.setSelectionRange(offset, offset)
        setSideSelectionEnd(offset)
      }
      setMenuTokenCaret(current => current === token ? null : current)
    })
  }
  return React.createElement(
    ChatReplyActionsContext.Provider,
    { value: botReplyActions },
    <div
      ref={chatRootRef}
      data-chat-thread-id={threadId}
      data-chat-surface={surface}
      data-work-results={managedTurn?.independentWork && !showExecutionDetails || undefined}
      data-chat-workspace-read-preview={(surface === "default" || surface === "harness-project" ||
        surface === "harness-feature-session") && !readOnly && !managedTurn &&
        !restoredBotDraft && Boolean(currentThread) && !currentThread?.metadata?.botId &&
        !currentThread?.metadata?.botWorkId && !currentThread?.metadata?.botLocalConversation || undefined}
      tabIndex={surface === "btw" ? -1 : undefined}
      style={{ "--chat-question-inset": `${userInputScrollPadding ?? 0}px` } as React.CSSProperties}
      className="relative flex flex-1 flex-col min-h-0 overflow-hidden"
    >
      {sideComposer && historyRestorationFailed && !historyRestorationPending && (
        <div data-chat-notice className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2 text-xs">
          <p role="status">辅助对话加载失败。</p>
          <button type="button" className="rounded-md border px-2 py-1 hover:bg-muted" onClick={() => {
            chatRootRef.current?.focus({ preventScroll: true })
            retryHistoryRestoration()
          }}>
            重试加载
          </button>
        </div>
      )}
      {sideEntryAvailable && !pendingApproval && !pendingUserInput && (
        <BtwSelection root={chatRootRef} parentId={threadId} onAddToSide={addSideSelection} />
      )}
      {remoteThreadInfo && !dismissedRemoteTipThreadIds.has(threadId) ? (
        <div data-chat-notice className="flex shrink-0 items-start gap-2 border-b border-status-info/20 bg-status-info/5 px-4 py-2 text-xs">
          <Info className="mt-0.5 size-3.5 shrink-0 text-status-info" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="rounded bg-status-info/15 px-1.5 py-0.5 font-medium text-status-info-foreground">
                {remoteThreadInfo.kind === "inbox" ? "招乎默认聊天" : "远程会话"}
              </span>
              {remoteThreadInfo.kind === "feature" && remoteThreadInfo.featureLabel ? (
                <span className="font-medium">{remoteThreadInfo.featureLabel}</span>
              ) : null}
              <span className="text-muted-foreground">{remoteThreadStatus}</span>
            </div>
            <p className="text-muted-foreground">
              {remoteThreadInfo.kind === "inbox"
                ? remoteThreadInfo.historical
                  ? "此 Thread 已停用，仅保留历史，不会接收新消息。"
                  : "这是招乎的默认聊天，桌面仅用于查看。要在招乎继续其他会话，请先在“接入招乎”中开启，再发送 /会话 切换。"
                : remoteThreadInfo.historical
                  ? "此远程会话已停用，仅保留历史；请重新绑定。"
                  : isLoading
                    ? "当前任务占用远程运行租约，结束后可在桌面继续。"
                    : "可在桌面继续处理。"}
            </p>
          </div>
          <button
            type="button"
            onClick={handleDismissRemoteThreadTip}
            className="ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-status-info/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-status-info/50"
            aria-label={`关闭${remoteThreadTipLabel}提示`}
            title="关闭提示"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}
      {/* In-session keyword search (Ctrl/Cmd+F) */}
      <ChatSearchOverlay
        sideConversation={surface === "btw"}
        validateSearchLocation={validateSearchLocation}
        resolveDisplayMessageId={resolveDisplayMessageId}
        onCancelLocalSearch={cancelLocalSearch}
        searchLocalCorpus={searchLocalCorpus}
        compactSearch={compactEnabled}
        readingHitRef={readingSearchHitRef}
        onRevealSearchContext={setSearchReveal}
        externalNavigation={externalNavigation}
        onExternalNavigationFinished={(id, success) => {
          if (!isCurrentThreadSearchNavigation(id)) return
          const current = useThreadSearch.getState().navigation
          if (current?.id === id) {
            current.onProjectAccessResolved?.(confirmedProjectTargetAccess.current === id)
          }
          setSearchOpen(true)
          finishThreadSearchNavigation(id, success === false ? "命中内容已变化，或无法定位。请重新搜索" : "")
        }}
        open={searchOpen || Boolean(externalNavigation)}
        onClose={() => {
          if (externalNavigation) finishThreadSearchNavigation(externalNavigation.id)
          if (surface === "btw" && chatRootRef.current?.contains(document.activeElement)) {
            chatRootRef.current.focus({ preventScroll: true })
          }
          closeSearch()
        }}
        getViewport={getViewport}
        getSearchCorpus={getSearchCorpus}
        onRevealMessage={revealMessage}
        searchDurableMessages={searchDurableMessages}
        onRevealDurableMessage={revealDurableMessage}
        onDurableRevealFinished={(messageId) => {
          if (pendingDurableSearchRevealIdRef.current === messageId) setPendingDurableRevealMessageId(null)
        }}
        onCancelDurableReveal={invalidateDurableMessageReveal}
        recomputeKey={searchRecomputeKey}
      />

      {visible && !historyOnly && agentCommitApproval?._orchestratorRequestId && (
        <AgentGitCommitDialog
          key={agentCommitApproval._orchestratorRequestId}
          requestId={agentCommitApproval._orchestratorRequestId}
          open={!showCustomizeView}
          independentWork={managedTurn?.independentWork}
          threadId={threadId}
          workspacePath={workspacePath}
          suggestedMessage={agentCommitApproval.suggestedCommitMessage}
          suggestedFilePaths={agentCommitApproval.suggestedCommitFilePaths}
          suggestedFileBasePath={agentCommitApproval.suggestedCommitFileBasePath}
          suggestedGitWorktreePath={agentCommitApproval.suggestedGitWorktreePath}
          commitBindingVersion={agentCommitApproval.commitBindingVersion}
          reviewReason={typeof agentCommitApproval.reason === "string" ? agentCommitApproval.reason : undefined}
          suggestedGitRepositories={agentCommitApproval.suggestedGitRepositories}
          suggestedFileSelectionSource={agentCommitApproval.suggestedCommitFileSelectionSource}
          onDismiss={closeAgentCommit}
        />
      )}

      {/* Skill creation confirmation dialog */}
      <SkillCreateConfirmDialog
        request={skillConfirmRequest}
        visible={visible && !historyOnly && !showCustomizeView}
        onApprove={handleSkillApprove}
        onReject={handleSkillReject}
      />

      <YoloEnableConfirmDialog
        open={!historyOnly && yoloEnableConfirmOpen}
        pending={yoloModePending}
        onOpenChange={setYoloEnableConfirmOpen}
        onConfirm={() => void handleConfirmEnableYoloMode()}
      />

      <Dialog
        open={!isRequirementChat && !historyOnly && !!messageForkTarget && !showCustomizeView}
        onOpenChange={(open) => {
          if (!open && !isMessageForkBusy) resetMessageForkDialog()
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-base">
              {messageForkUsesCheckpointBoundary ? "从 checkpoint fork" : "Fork 这条消息"}
            </DialogTitle>
            <DialogDescription>
              {messageForkUsesCheckpointBoundary
                ? "创建一个新会话，历史保留到最近的稳定 checkpoint。"
                : "创建一个新会话，历史只保留到这条消息所在节点。"}
            </DialogDescription>
          </DialogHeader>
          {messageForkTarget ? (
            <div className="space-y-4">
              <div className="rounded-sm border border-border bg-muted/25 px-3 py-2">
                <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>
                    checkpoint {formatForkCheckpointTime(messageForkTarget.checkpoint.createdAt)}
                  </span>
                  <span>{messageForkTarget.checkpoint.messageCount} 条消息</span>
                </div>
                <div className="line-clamp-3 text-sm text-foreground">{messageForkPreview}</div>
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  disabled={isMessageForkBusy}
                  onClick={() => setForkDestinationMode("local")}
                  className={cn(
                    "rounded-sm border px-3 py-2 text-left transition-colors",
                    forkDestinationMode === "local"
                      ? "border-primary bg-primary/10"
                      : "border-border hover:bg-accent"
                  )}
                >
                  <div className="text-sm font-medium">派生到本地</div>
                  <div className="mt-1 truncate text-xs text-muted-foreground">
                    {currentForkWorkspaceLabel}
                  </div>
                </button>
                <button
                  type="button"
                  disabled={isMessageForkBusy}
                  onClick={() => setForkDestinationMode("workspace")}
                  className={cn(
                    "rounded-sm border px-3 py-2 text-left transition-colors",
                    forkDestinationMode === "workspace"
                      ? "border-primary bg-primary/10"
                      : "border-border hover:bg-accent"
                  )}
                >
                  <div className="text-sm font-medium">派生到其他工作区</div>
                  <div className="mt-1 truncate text-xs text-muted-foreground">
                    {forkWorkspacePath ? selectedForkWorkspaceLabel : "选择一个本地工作区路径"}
                  </div>
                </button>
              </div>

              {forkDestinationMode === "workspace" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isMessageForkBusy}
                  onClick={() => void handleSelectForkWorkspace()}
                  className="w-full justify-start"
                >
                  {selectingForkWorkspace ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <FolderOpen className="size-4" />
                  )}
                  {forkWorkspacePath ? forkWorkspacePath : "选择工作区文件夹"}
                </Button>
              ) : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isMessageForkBusy}
              onClick={resetMessageForkDialog}
            >
              取消
            </Button>
            <Button
              type="button"
              disabled={isMessageForkBusy || !messageForkTarget}
              onClick={() => void handleConfirmMessageFork()}
            >
              {isMessageForkBusy ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <GitFork className="size-4" />
              )}
              {isMessageForkBusy
                ? selectingForkWorkspace
                  ? "选择中"
                  : "正在 fork"
                : forkDestinationMode === "workspace" && !forkWorkspacePath
                  ? "选择工作区并 Fork"
                  : "Fork"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {skillIntentBanner}
      {canShowWorkflowCards && workflowDialog?.threadId === threadId && (
        <WorkflowRunsDialog
          threadId={threadId}
          open
          suspended={!visible || deferWorkflowCardReads || showCustomizeView}
          compact={compactEnabled}
          initialRunId={workflowDialog.runId}
          returnFocusTarget={workflowDialog.trigger}
          fallbackFocusRef={inputRef}
          liveDetails={workflowRun?.status === "running" && workflowRun.runId === workflowDialog.runId
            ? <WorkflowRunPanel
                threadId={threadId}
                run={workflowRun}
                hideHistory
                onOpenAgent={() => closeWorkflowDetails(false)}
              /> : undefined}
          onOpenChange={closeWorkflowDetails}
        />
      )}
      {nuxDialog}

      <ChatScrollNavigator
        sideComposer={sideComposer}
        messages={chatScrollNavigatorMessages}
        questionStructureRevision={chatScrollQuestionStructureRevision}
        historyGapBeforeMessageId={historyGapBeforeVisibleMessageId}
        canLoadReleasedHistory={Boolean(historyWindowGap?.reloadTargetMessageId)}
        onLoadReleasedHistoryWindow={loadReleasedHistoryWindow}
        onRevealMessage={revealMessage}
        scrollContainerRef={scrollRef}
        rightPanelCollapsed={rightPanelCollapsed}
        onScrollToQuestion={handleScrollToQuestion}
        scrollToMessageById={scrollToMessageById}
      >
        {({ reserveLeftSpace, setMessageRef, virtualRangeRef }) => (
          <>
            <ScrollArea
              data-chat-scroll
              className={cn(
                "flex-1 min-h-0",
                surface === "bot" && "bot-chat-scroll",
                restoringChatSessionAnchor && "[&_:is([data-chat-message-row],[data-workflow-card-run-id])]:invisible"
              )}
              ref={scrollRef}
            >
              <div data-chat-message-inset className={cn("px-4 pt-4", reserveLeftSpace && !sideComposer && "md:pl-[20px]")}>
                <div className="max-w-3xl mx-auto space-y-4">
                  {historyLoading && displayMessages.length === 0 && (
                    <div
                      className="flex min-h-[42vh] items-center justify-center px-4"
                      aria-live="polite"
                      aria-busy="true"
                    >
                      <div className="flex flex-col items-center gap-3 text-center">
                        <div className="history-loading-icon">
                          <Clock className="size-5" />
                        </div>
                        <div className="space-y-1">
                          <div className="text-sm font-medium text-foreground">
                            正在加载会话历史
                          </div>
                          <div className="text-xs text-muted-foreground">
                            内容较多时可能需要几秒钟...
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                  {welcomePane}
                  {!sideComposer && displayMessages.length === 0 && !isLoading && !historyLoading && !composerReadOnly && (
                    <WelcomeSkills
                      skills={skills}
                      skillsLoading={skillsLoading}
                      enabledSkillsForSlash={enabledSkillsForSlash}
                      shouldShowWelcomeSkillTabs={shouldShowWelcomeSkillTabs}
                      isLocalSkillDisabled={isLocalSkillDisabled}
                      onSkillsInstalled={loadSkills}
                      onUseSkillPrompt={handleUseSkillPrompt}
                      onOpenMarketByCategory={handleOpenMarketBySecondaryCategory}
                      onOpenOrganizationSkillMarket={handleOpenOrganizationSkillMarket}
                      onOpenMarketBySkill={handleOpenMarketBySkill}
                    />
                  )}
                  <ChatExecutionDetailsContext.Provider
                    value={showExecutionDetails || searchExpandsExecutionDetails}
                  >
                    <ChatFoldedToolCallsContext.Provider value={foldedTools}>
                    <ChatUserImagePresentationContext.Provider value={presentUserImages}>
                    <ChatToolPresentationContext.Provider value={presentInlineQuestion}>
                      <ChatMessageVirtualList
                        compactionAnchors={compactionAnchors}
                        turnFileMode={surface === "default" || surface === "btw"
                          ? (readOnly ? "readonly" : "editable")
                          : undefined}
                        turnFileBusy={Boolean(pendingApproval || pendingUserInput)}
                        turnFilePassiveRun={scheduledTaskLoading && !streamData.isLoading}
                        turnFileAwaitingSidePrompt={
                          sideComposer && streamData.isLoading && liveSubmitPreparingThreads.has(threadId)
                        }
                        turnFileHistoryGapIndex={historyGapMessageIndex}
                        historyWindowRevision={historyWindowRevision}
                        historyReady={!historyLoading && !historyPageLoading}
                        mountWhenEmpty={
                          surface === "default" &&
                          historyConversationPresence === "empty" &&
                          !historyLoading &&
                          !historyRestorationPending
                        }
                        canAnimateMessages={chatScrollUiState.mode === "following"}
                        messageAttempts={streamData.messageAttempts}
                        searchReveal={!dismissal && (searchOpen || externalNavigation) ? searchReveal : null}
                        messages={displayMessages}
                        assistantReplayContent={assistantReplayContent}
                        visibleMessageIndexes={visibleMessageIndexes}
                        compactViews={compactProjection ? compactToolViews : undefined}
                        compactProjection={compactProjection}
                        workflowCards={workflowCards?.cards}
                        renderWorkflowContext={workflowCards ? renderWorkflowContext : undefined}
                        onOpenWorkflowDetails={showCompactWorkflows ? openWorkflowDetails : undefined}
                        liveWorkflowAnchor={liveWorkflowAnchor}
                        liveWorkflowRunId={workflowRunId}
                        completedWorkflowCards={workflowCardCache?.cards}
                        archivedWorkflowCards={visibleArchiveCards}
                        completedWorkflowTailStart={completeHistoryStart}
                        compactReading={compactReading}
                        businessIndexById={compactProjection ? visibleMessageIndexById : undefined}
                        compactSearchCall={!dismissal && compactSearchGroup ? compactSearchCall : undefined}
                        compactSearchGroup={dismissal ? undefined : compactSearchGroup}
                        onDismissCompactSearchGroup={dismissCompactSearchGroup}
                        onCompactDisclosure={handleCompactDisclosure}
                        onToggleToolHistory={toggleToolHistory}
                        onCompactFileAnchors={compactEnabled ? updateCompactFileAnchors : undefined}
                        lastUserMessageIndex={lastUserMessageIndex}
                        contentVersion={displayMessagesContentVersion}
                        onLoadEarlierHistoryPage={loadEarlierHistoryPage}
                        historyHasMore={historyHasMore}
                        historyPageLoading={historyPageLoading}
                        historyRemainingCount={historyRemainingCount}
                        historyGapBeforeMessageId={historyGapBeforeRenderedMessageId}
                        showReleasedHistoryAtEnd={Boolean(historyWindowGap && !historyGapBeforeRenderedMessageId)}
                        canLoadReleasedHistory={Boolean(historyWindowGap?.reloadTargetMessageId)}
                        onLoadReleasedHistoryWindow={loadReleasedHistoryWindow}
                        onRestoreLatestHistoryWindow={scrollToConversationBottom}
                        hookLoggingEnabled={hookLogConfig.enabled}
                        hookLogBucketByTurnId={hookLogBucketByTurnId}
                        detachedHookLogBuckets={detachedHookLogBuckets}
                        contentMessageRefs={contentMessageRefs}
                        setMessageRef={setMessageRef}
                        isLoading={isLoading}
                        toolResults={toolResults}
                        toolCallStates={toolCallDisplayStates}
                        pendingApprovalToolCallKeys={pendingApprovalToolCallKeys}
                        pendingApproval={presentedApproval}
                        autoApproveGitPush={autoApproveGitPush}
                        onApprovalDecision={handleApprovalDecision}
                        onEditUserMessage={composerReadOnly || surface === "btw" ? undefined : handleEditUserMessage}
                        onSetGoalFromMessage={historyOnly || managedTurn || surface === "btw" ? undefined : handleSetGoalFromMessage}
                        onForkFromMessage={
                          isRequirementChat || historyOnly || surface === "btw" || (managedTurn && !managedTurn.ownerConversation)
                            ? undefined
                            : handleForkFromMessage
                        }
                        forkingMessageId={forkingMessageId}
                        onOpenHookLogBucket={handleOpenHookLogBucket}
                        threadId={threadId}
                        assistantDurationMsById={assistantDurationMsById}
                        userSendTimeLabelById={userSendTimeLabelById}
                        customScrollParent={scrollParent}
                        viewportVisible={visible}
                        virtuosoRef={virtuosoRef}
                        navigatorVirtualRangeRef={virtualRangeRef}
                        initialTopMostItemIndex={
                          pendingDurableSearchRevealIdRef.current &&
                          getRenderedIndex(pendingDurableSearchRevealIdRef.current) !== undefined
                            ? { index: getRenderedIndex(pendingDurableSearchRevealIdRef.current)!,
                                align: "center", behavior: "auto" }
                            : chatScrollUiState.mode === "initializing" ||
                          chatScrollUiState.mode === "following"
                            ? { index: "LAST", align: "end", behavior: "auto" }
                            : undefined
                        }
                        onInitialVirtualItemsRendered={handleInitialVirtualItemsRendered}
                        onContentHeightChanged={handleContentHeightChanged}
                        onAtBottomStateChange={handleVirtualAtBottomStateChange}
                        footer={chatMessageListFooter}
                      />
                    </ChatToolPresentationContext.Provider>
                    </ChatUserImagePresentationContext.Provider>
                    </ChatFoldedToolCallsContext.Provider>
                  </ChatExecutionDetailsContext.Provider>
                </div>
              </div>
            </ScrollArea>
            {restoringChatSessionAnchor && !historyLoading && (
              <div
                className="pointer-events-none absolute inset-x-0 top-1/3 flex items-center justify-center gap-2 text-sm text-muted-foreground"
                role="status"
              >
                <Clock className="size-4" />
                正在恢复阅读位置
              </div>
            )}
            <div data-chat-footer className="contents">
            <div className="relative">
              <ChatScrollToBottomButton
                visible={composerReadOnly
                  ? chatScrollUiState.mode === "detached" || (historyOnly && hasTargetedHistoryWindow)
                  : (chatScrollUiState.mode === "detached" || hasTargetedHistoryWindow) &&
                    (!sideComposer || (slash.mode.kind === "closed" && atFileMentions.mode.kind === "closed"))}
                hasUnread={chatScrollUiState.hasUnread}
                unreadCount={chatScrollUiState.unreadCount}
                onScrollToBottom={scrollToConversationBottom}
              />
            </div>
            {!historyOnly && bizRetry && (
              <div className={cn("px-4 pb-2", reserveLeftSpace && "md:pl-[20px]")}>
                <div className="mx-auto w-full max-w-3xl">
                  <BizRetryDecisionCard
                    key={bizRetry.notificationId}
                    notificationId={bizRetry.notificationId}
                    message={bizRetry.message}
                    humanGatePending={bizRetryHumanGatePending}
                    className="mb-0 rounded-md px-3 py-2.5"
                  />
                </div>
              </div>
            )}
            {!historyOnly && humanGate && (
              <div className={cn("px-4 pb-2", reserveLeftSpace && "md:pl-[20px]")}>
                <div className="mx-auto flex w-full max-w-3xl items-center gap-3 rounded-md border border-status-warning/40 bg-status-warning/10 px-3 py-2.5">
                  <PauseCircle className="size-4 shrink-0 text-status-warning" />
                  <div className="min-w-0 flex-1 text-left">
                    <div className="text-sm font-medium text-status-warning-foreground">
                      等待人工确认
                    </div>
                    <div className="truncate text-xs text-status-warning-foreground/80">
                      {humanGate.message}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={Boolean(humanGateDecisionBusy)}
                    onClick={() => void decideHumanGate("reject")}
                  >
                    拒绝
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={Boolean(humanGateDecisionBusy)}
                    onClick={() => void decideHumanGate("approve")}
                  >
                    批准推进
                  </Button>
                </div>
              </div>
            )}
            {/* Orchestrator approval bar — placed outside ScrollArea so it's always visible */}
            {!historyOnly && pendingApproval &&
              Boolean(
                (pendingApproval as unknown as Record<string, unknown>)._orchestratorRequestId
              ) &&
              (pendingApproval as unknown as Record<string, unknown>).operation !== "git_commit" &&
              !(
                autoApproveGitPush &&
                (pendingApproval as unknown as Record<string, unknown>).operation === "git_push"
              ) && (
                <div className={cn("px-4 pb-2", reserveLeftSpace && "md:pl-[20px]")}>
                  {(() => {
                    const approval = pendingApproval as unknown as Record<string, unknown>
                    const operation = approval.operation
                    const isFileApproval = operation === "write_file" || operation === "edit_file"
                    const isCodeExecApproval = operation === "code_exec"
                    const isSaveCodeExecToolApproval = operation === "save_code_exec_tool"
                    // Dynamic workflow launch approval: the backend sends
                    // tool_call.name="workflow" with name/description/phases/
                    // scriptPreview/argsPreview in args (no `operation`/`command`),
                    // so without a dedicated branch it falls through to the generic
                    // "command" card and shows nothing useful.
                    const isWorkflowApproval = pendingApproval.tool_call?.name === "workflow"
                    const workflowArgs = (pendingApproval.tool_call?.args ?? {}) as Record<
                      string,
                      unknown
                    >
                    // Backend sends phases as a string[] (meta.phases.map(p =>
                    // p.title)); tolerate an object form too in case that changes.
                    const workflowPhases: string[] = Array.isArray(workflowArgs.phases)
                      ? (workflowArgs.phases as unknown[]).map((phase, phaseIndex) =>
                          typeof phase === "string"
                            ? phase
                            : String(
                                (phase as Record<string, unknown> | null)?.title ??
                                  `phase ${phaseIndex + 1}`
                              )
                        )
                      : []
                    const approvalParams =
                      approval.params ?? pendingApproval.tool_call?.args?.params ?? {}
                    const hasApprovalParams =
                      approvalParams &&
                      typeof approvalParams === "object" &&
                      !Array.isArray(approvalParams) &&
                      Object.keys(approvalParams as Record<string, unknown>).length > 0
                    const approvalTypes = Array.isArray(approval._approvalTypes)
                      ? (approval._approvalTypes as Array<
                          "approve" | "approve_session" | "approve_permanent" | "reject"
                        >)
                      : ["approve", "approve_session", "approve_permanent", "reject"]

                    return (
                      <div
                        data-chat-approval
                        data-bot-approval={surface === "bot" ? true : undefined}
                        className={`max-w-3xl mx-auto rounded-lg border-2 p-4 space-y-3 ${
                          isFileApproval
                            ? "border-blue-500/50 bg-blue-500/5"
                            : isCodeExecApproval || isSaveCodeExecToolApproval
                              ? "border-emerald-500/50 bg-emerald-500/5"
                              : isWorkflowApproval
                                ? "border-violet-500/50 bg-violet-500/5"
                                : "border-amber-500/50 bg-amber-500/5"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          {isFileApproval ? (
                            <FilePenLine className="size-4 text-blue-500" />
                          ) : isCodeExecApproval ? (
                            <Code2 className="size-4 text-emerald-500" />
                          ) : isSaveCodeExecToolApproval ? (
                            <Wrench className="size-4 text-emerald-500" />
                          ) : isWorkflowApproval ? (
                            <Workflow className="size-4 text-violet-500" />
                          ) : (
                            <ShieldCheck className="size-4 text-amber-500" />
                          )}
                          <span className="text-sm font-medium">
                            {operation === "write_file"
                              ? "写入文件需要审批"
                              : operation === "edit_file"
                                ? "编辑文件需要审批"
                                : isCodeExecApproval
                                  ? "编程式工具调用"
                                  : isSaveCodeExecToolApproval
                                    ? "编程式工具调用"
                                    : isWorkflowApproval
                                      ? managedTurn
                                        ? "确认后台任务"
                                        : "运行动态工作流需要审批"
                                      : "命令需要审批"}
                          </span>
                          {queuedApprovalCount > 0 && (
                            <span className="text-xs text-muted-foreground">
                              还有 {queuedApprovalCount} 条待审批
                            </span>
                          )}
                        </div>
                        {isCodeExecApproval || isSaveCodeExecToolApproval ? (
                          <>
                            {isSaveCodeExecToolApproval && (
                              <div className="grid gap-2 md:grid-cols-2">
                                <div className="rounded-md bg-muted/30 px-3 py-2 text-xs overflow-auto">
                                  <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                                    工具 ID
                                  </div>
                                  <div className="font-mono break-all">
                                    {String(
                                      approval.savedToolId ||
                                        pendingApproval.tool_call?.args?.toolId ||
                                        "-"
                                    )}
                                  </div>
                                </div>
                              </div>
                            )}
                            <div className="overflow-hidden rounded-md border border-border bg-background shadow-sm">
                              <div className="border-b border-border bg-muted/60 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                                脚本内容
                              </div>
                              <div className="max-h-36 overflow-auto px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all">
                                {String(
                                  approval.code || pendingApproval.tool_call?.args?.code || ""
                                )}
                              </div>
                            </div>
                            {hasApprovalParams && (
                              <div className="rounded-md bg-muted/30 px-3 py-2 text-xs overflow-auto">
                                <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                                  params
                                </div>
                                <pre className="whitespace-pre-wrap break-all font-mono">
                                  {JSON.stringify(approvalParams, null, 2)}
                                </pre>
                              </div>
                            )}
                          </>
                        ) : isWorkflowApproval ? (
                          <div className="space-y-2">
                            <div className="rounded-md bg-muted/30 px-3 py-2 text-xs">
                              <div className="font-medium break-all">
                                {String(workflowArgs.name ?? "(unnamed workflow)")}
                              </div>
                              {Boolean(workflowArgs.description) && (
                                <div className="mt-0.5 text-muted-foreground break-all">
                                  {String(workflowArgs.description)}
                                </div>
                              )}
                            </div>
                            {workflowPhases.length > 0 && (
                              <div className="rounded-md bg-muted/30 px-3 py-2 text-xs">
                                <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                                  阶段（{workflowPhases.length}）
                                </div>
                                <ul className="space-y-0.5">
                                  {workflowPhases.map((phase, phaseIndex) => (
                                    <li key={phaseIndex} className="font-mono break-all">
                                      {phase}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            {Boolean(workflowArgs.scriptPreview) && (
                              <div className="overflow-hidden rounded-md border border-border bg-background shadow-sm">
                                <div className="border-b border-border bg-muted/60 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                                  脚本预览
                                </div>
                                <div className="max-h-36 overflow-auto px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all">
                                  {String(workflowArgs.scriptPreview)}
                                </div>
                              </div>
                            )}
                            {Boolean(workflowArgs.argsPreview) &&
                              String(workflowArgs.argsPreview) !== "(none)" && (
                                <div className="overflow-auto rounded-md bg-muted/30 px-3 py-2 text-xs">
                                  <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                                    {managedTurn ? "任务参数" : "args"}
                                  </div>
                                  <pre className="whitespace-pre-wrap break-all font-mono">
                                    {String(workflowArgs.argsPreview)}
                                  </pre>
                                </div>
                              )}
                          </div>
                        ) : (
                          <pre className="rounded-md bg-muted/50 px-3 py-2 font-mono text-sm whitespace-pre-wrap break-words overflow-auto max-h-40">
                            {isFileApproval
                              ? `${operation === "write_file" ? "写入" : "编辑"}: ${String(approval.filePath || pendingApproval.tool_call?.args?.filePath || "unknown")}`
                              : approval.command
                                ? String(approval.command)
                                : pendingApproval.tool_call?.args?.command
                                  ? String(pendingApproval.tool_call.args.command)
                                  : "unknown command"}
                          </pre>
                        )}
                        {Boolean(approval._retryReason) && (
                          <div className="text-xs text-amber-600 dark:text-amber-400">
                            {String(approval._retryReason)}
                          </div>
                        )}
                        {Boolean(approval.reason) && (
                          <div className="text-xs text-muted-foreground">
                            {`原因：${String(approval.reason)}`}
                          </div>
                        )}
                        <div className="flex items-center gap-2" data-approval-actions>
                          {approval._retryReason ? (
                            <>
                              <button
                                data-approval-decision="retry"
                                className="rounded-md bg-amber-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-amber-700"
                                onClick={() => handleApprovalDecision("approve")}
                              >
                                无沙箱重试
                              </button>
                              <button
                                data-approval-decision="reject"
                                className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-2 text-sm font-semibold text-destructive transition-colors hover:bg-destructive/15"
                                onClick={() => handleApprovalDecision("reject")}
                              >
                                拒绝
                              </button>
                            </>
                          ) : (
                            <>
                              {approvalTypes.includes("approve") && (
                                <button
                                  data-approval-decision="approve"
                                  className="rounded-md bg-button px-4 py-2 text-sm font-semibold text-button-foreground shadow-sm transition-colors hover:bg-button/90"
                                  onClick={() => handleApprovalDecision("approve")}
                                >
                                  {isFileApproval
                                    ? "允许"
                                    : isCodeExecApproval
                                      ? "执行脚本"
                                      : isSaveCodeExecToolApproval
                                        ? "保存草稿"
                                        : isWorkflowApproval
                                          ? managedTurn
                                            ? "开始任务"
                                            : "运行工作流"
                                          : "运行"}
                                </button>
                              )}
                              {approvalTypes.includes("approve_session") && (
                                <button
                                  data-approval-decision="approve_session"
                                  className="rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700"
                                  onClick={() => handleApprovalDecision("approve_session")}
                                >
                                  本会话允许
                                </button>
                              )}
                              {approvalTypes.includes("approve_permanent") && (
                                <button
                                  data-approval-decision="approve_permanent"
                                  className="rounded-md bg-green-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-green-700"
                                  onClick={() => handleApprovalDecision("approve_permanent")}
                                >
                                  始终允许
                                </button>
                              )}
                              {approvalTypes.includes("reject") && (
                                <button
                                  data-approval-decision="reject"
                                  className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-2 text-sm font-semibold text-destructive transition-colors hover:bg-destructive/15"
                                  onClick={() => handleApprovalDecision("reject")}
                                >
                                  拒绝
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    )
                  })()}
                </div>
              )}
            {!historyOnly && <ContextReminderController
              enabled={isHarnessContextReminderEnabled}
              isLoading={isLoading}
              historyLoading={historyLoading}
              hasPendingApproval={Boolean(pendingApproval)}
              hasQueuedApprovals={approvalQueue.length > 0}
              hasPendingUserInput={Boolean(pendingUserInput)}
              tokenUsage={tokenUsage}
              currentModel={currentModel}
              modelContextLimit={modelContextLimit}
              contextReminder={contextReminder}
              setContextReminder={setContextReminder}
              harnessFeatureBinding={harnessFeatureBinding}
              workspacePath={workspacePath}
              currentThreadMetadata={currentThread?.metadata}
              createThread={createThread}
              reserveLeftSpace={reserveLeftSpace}
              onHarnessSessionCreated={onHarnessSessionCreated}
            />}
            {goalUi.goal && (
              <div className={cn("px-4 pb-1", reserveLeftSpace && "md:pl-[20px]")}>
                <GoalStatusPanel
                  goalUi={goalUi}
                  open={goalDetailsOpen}
                  readOnly={composerReadOnly}
                  onOpenChange={setGoalDetailsOpen}
                  onCommand={applyGoalPanelCommand}
                  onEditGoal={handleEditGoal}
                />
              </div>
            )}
            {/* Input */}
            <div
              className={cn(
                sideComposer ? "px-[22px] pb-4" : "px-4 pb-4",
                goalUi.goal ? "pt-1" : "pt-0",
                reserveLeftSpace && "md:pl-[20px]",
                isDraftCreation && "absolute inset-0 flex flex-col overflow-y-auto py-6"
              )}
            >
              <ComposerFrame {...(isDraftCreation ? { className: "my-auto w-full" } : {})}>
              {draftCreation?.header}
              {!historyOnly && <GitChangeNotice threadId={threadId} />}
              {composerReadOnly ? (
                <div className="bot-task-readonly-footer max-w-3xl mx-auto relative">
                  {historyOnly ? (
                    <p
                      role="status"
                      className="rounded-md border border-border bg-muted px-3 py-2 text-sm leading-relaxed"
                    >
                      {resolvedReadOnlyReason ?? "仅可查看历史会话"}
                    </p>
                  ) : managedTurn?.composerHeader}
                </div>
              ) : (
              <form onSubmit={handleSubmit} className="max-w-3xl mx-auto relative">
                <SlashCommandPopover
                  mode={slash.mode}
                  selectedIdx={slash.selectedIdx}
                  onHoverIdx={slash.setSelectedIdx}
                  onSelectCommand={applySlashCommand}
                  onSelectSkill={applySkillSelection}
                  skillsLoading={skillsLoading}
                />
                <AtFileMentionPopover
                  mode={managedTurn?.mentionOptions ? { kind: "closed" } : atFileMentions.mode}
                  selectedIdx={atFileMentions.selectedIdx}
                  onHoverIdx={atFileMentions.setSelectedIdx}
                  onSelectFile={applyAtFileMention}
                />
                <div className="flex flex-col gap-2">
                  {composerNotice}
                  {textPreview?.error && <div role="status" className="text-xs text-status-warning">{textPreview.error}</div>}
                  {(botReplyActions || !managedTurn) && draftBotReplyTo && (
                    <div className="bot-group-reply-draft">
                      <button
                        type="button"
                        className="bot-group-reply-preview"
                        aria-label="跳转到被回复的消息"
                        onClick={() => jumpToBotReply(draftBotReplyTo)}
                      >
                        <Reply size={15} />
                        <span>“{botReplyDisplayText(draftBotReplyTo)}”</span>
                      </button>
                      <button
                        type="button"
                        className="bot-icon-button"
                        aria-label="取消回复"
                        onClick={cancelBotReply}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  )}
                  {activeImageReceipt && !isLoading &&
                    (activeImageReceipt.id !== stoppingImage?.id || activeImageReceipt.status === "awaiting") && (
                    <div className="flex items-center justify-between gap-2 px-1 py-1 text-xs text-muted-foreground">
                      <span role="status">{activeImageReceipt.status === "awaiting" ? "图片消息等待继续" : "图片消息正在处理…"}</span>
                      {activeImageReceipt.status !== "awaiting" && (
                        <button type="button" className="shrink-0 rounded-md px-2 py-1 hover:bg-muted hover:text-foreground"
                          onClick={handleCancel}>停止生成</button>
                      )}
                    </div>
                  )}
                  {pendingImage && pendingImage.message.id !== stoppingImage?.id && (
                    <div className="flex items-center justify-between gap-2 px-1 py-1 text-xs text-muted-foreground">
                      <span role="status">正在发送图片消息…</span>
                      {pendingImage.presentation === "preparing" && (
                        <button
                          type="button"
                          className="shrink-0 rounded-md px-2 py-1 hover:bg-muted hover:text-foreground"
                          onClick={() => void handleDeleteQueuedMessage(pendingImage.message)}
                        >
                          取消发送
                        </button>
                      )}
                    </div>
                  )}
                  {presentedQueue.some(item => item.presentation === "submitting-attachment") && (
                    <div role="status" className="flex items-center gap-2 px-1 py-1 text-xs text-muted-foreground">
                      <Loader2 className="size-3.5 animate-spin" />
                      正在提交附件…
                    </div>
                  )}
                  {presentedQueue.some(item => item.presentation === "checking" &&
                    item.message.id !== stoppingImage?.id) && (
                    <div role="status" className="px-1 py-1 text-xs text-muted-foreground">
                      正在核对附件状态…
                    </div>
                  )}
                  {presentedQueue.filter(item => item.presentation === "review").map(({ message }) => (
                    <div key={message.id} data-attachment-review
                      className="flex items-center gap-2 rounded-md bg-amber-500/10 px-2 py-1.5 text-xs">
                      <CircleAlert className="size-3.5 shrink-0 text-amber-600" />
                      <span role="status" className="min-w-0 flex-1">
                        未收到模型确认，连接可能已中断。请核对会话，本条不会自动重发。
                        {visibleQueuedMessages.length > 0 && "后续消息已暂停。"}
                      </span>
                      <button type="button" disabled={readOnly || historyLoading}
                        className="shrink-0 rounded-md px-2 py-1 hover:bg-muted disabled:opacity-50"
                        onClick={() => void handleDeleteQueuedMessage(message, true)}>
                        不重发，继续
                      </button>
                    </div>
                  ))}
                  {visibleQueuedMessages.length > 0 && (
                    <div className="rounded-2xl border border-border bg-background-elevated p-2 shadow-sm">
                      <div className="flex items-center gap-2 pb-1 text-[11px] text-muted-foreground">
                        <ListEnd className="size-3.5" />
                        <span>
                          {managedTurn?.submitDraft && !visibleQueuedMessages.every(message =>
                            managedTurn.queuedVisualDraftIds?.has(message.id)) ? "待确认" : "排队中"} {visibleQueuedMessages.length}{" "}
                          条
                        </span>
                        {repetitionPause && !readOnly && !managedTurn && (
                          <button
                            type="button"
                            className="ml-auto rounded-md px-2 py-1 font-medium text-foreground enabled:hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                            disabled={visibleQueuedMessages.some(message => message.id === editingQueueId)}
                            onClick={() => resumeRepetitionQueue(repetitionPause)}
                          >
                            继续队列
                          </button>
                        )}
                      </div>
                      <div data-chat-queued-list className="space-y-1.5">
                        {visibleQueuedMessages.map((queued) => {
                          const isEditing = editingQueueId === queued.id
                          const isGuided = Boolean(queued.handoffRequestedAt)
                          const retainedReply = !managedTurn ? queued.botReplyTo : undefined
                          const canRemoveReferences = !managedTurn && !readOnly && !isGuided &&
                            !queued.botHandoffTarget && !queued.botAttachmentSubmission &&
                            hasQueuedSelectionReferences(queued)
                          const canResumeParked = !managedTurn && !readOnly && canResumeParkedQueuedMessage(queued)
                          const botVisualQueued = managedTurn?.queuedVisualDraftIds?.has(queued.id)
                          const ordinaryImageInBot = Boolean(managedTurn && (queued.imageDelivery || queued.chatImages?.length))
                          return (
                            <div
                              key={queued.id}
                              draggable={!isEditing && !isGuided}
                              onDragStart={() => {
                                if (!isGuided) setDraggingQueueId(queued.id)
                              }}
                              onDragOver={(e) => {
                                if (!isGuided) e.preventDefault()
                              }}
                              onDrop={(e) => {
                                e.preventDefault()
                                if (isGuided) {
                                  setDraggingQueueId(null)
                                  return
                                }
                                if (draggingQueueId) {
                                  const rect = e.currentTarget.getBoundingClientRect()
                                  const placement =
                                    e.clientY > rect.top + rect.height / 2 ? "after" : "before"
                                  moveQueuedMessage(draggingQueueId, queued.id, placement)
                                }
                                setDraggingQueueId(null)
                              }}
                              onDragEnd={() => setDraggingQueueId(null)}
                              className={cn(
                                "rounded-xl bg-status-warning/5 px-2.5 py-2 transition-colors",
                                draggingQueueId === queued.id && "opacity-50",
                                !isEditing && "hover:bg-status-warning/10"
                              )}
                            >
                              {isEditing ? (
                                <div className="space-y-2">
                                  <textarea
                                    value={editingQueueText}
                                    disabled={editingImageIds.has(queued.id)}
                                    onSelect={({ currentTarget: el }) => {
                                      queueSelection.current = { start: el.selectionStart, end: el.selectionEnd }
                                    }}
                                    onChange={(e) => changeEditingQueueText(e.target.value, e.target.selectionEnd)}
                                    onKeyDown={(e) => {
                                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                        e.preventDefault()
                                        saveEditingQueuedMessage()
                                      }
                                      if (e.key === "Escape") {
                                        e.preventDefault()
                                        cancelEditingQueuedMessage()
                                      }
                                    }}
                                    className="min-h-20 w-full resize-none rounded-md border border-border bg-background px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                                    autoFocus
                                  />
                                  <div className="flex justify-end gap-1.5">
                                    <button
                                      type="button"
                                      onClick={cancelEditingQueuedMessage}
                                      disabled={editingImageIds.has(queued.id)}
                                      className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted"
                                    >
                                      <X className="size-3.5" />
                                      取消
                                    </button>
                                    <button
                                      type="button"
                                      onClick={saveEditingQueuedMessage}
                                      disabled={editingImageIds.has(queued.id)}
                                      className="flex h-7 items-center gap-1 rounded-md bg-button px-2 text-xs text-button-foreground hover:bg-button/90"
                                    >
                                      <Check className="size-3.5" />
                                      保存
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <GripVertical className="size-4 shrink-0 cursor-grab text-muted-foreground/50" />
                                  {retainedReply ? (
                                    <button
                                      type="button"
                                      aria-label="跳转到排队消息引用的原消息"
                                      title={botReplyDisplayText(retainedReply).slice(0, 160)}
                                      className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
                                      onClick={() => jumpToBotReply(retainedReply)}
                                    >
                                      <Reply className="size-3.5" />
                                    </button>
                                  ) : <CornerDownRight className="size-4 shrink-0 text-muted-foreground/70" />}
                                  <div className="min-w-0 flex-1 truncate text-sm text-foreground/80">
                                    {queued.botWorkReference && <span className="font-medium">「{queued.botWorkReference.title}」</span>}
                                    {sideQueuePreviews?.get(queued.id) ?? getQueuedPreview(queued)}
                                  </div>
                                  {canRemoveReferences && (
                                    <button type="button"
                                      className="shrink-0 rounded-md px-2 py-1 text-xs hover:bg-muted"
                                      onClick={() => void removeQueuedSelectionReferences(queued)}>
                                      移除引用并继续排队
                                    </button>
                                  )}
                                  {!managedTurn && !readOnly && queued.attachmentInputs &&
                                    imageQueueErrors.get(threadId)?.id === queued.id &&
                                    imageQueueErrors.get(threadId)?.message === REJECTED_IMAGE_QUEUE_ERROR && (
                                      <button type="button" className="shrink-0 rounded-md px-2 py-1 text-xs hover:bg-muted"
                                        onClick={() => void replaceImageDraft(queued, { ...queued, modelId: currentModel,
                                          attachmentConsent: undefined, attachmentInputs: { ...queued.attachmentInputs!, allowTextOnly: false } }, true)}>
                                        按当前模型重新发送
                                      </button>
                                    )}
                                  {!managedTurn && !readOnly && queued.imageDelivery?.frozen && !queued.imageDelivery.frozen.attachmentDelivery &&
                                    imageQueueErrors.get(threadId)?.id === queued.id &&
                                    [LEGACY_FROZEN_MODEL_ERROR, REJECTED_IMAGE_QUEUE_ERROR].includes(imageQueueErrors.get(threadId)!.message) && (
                                      <button type="button" className="shrink-0 rounded-md px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                                        disabled={!canReplayLegacyImageModel(currentModel, false, models)}
                                        onClick={() => void replaceImageDraft(queued, { ...queued, modelId: currentModel })}>
                                        按当前视觉模型作为新提交发送
                                      </button>
                                    )}
                                  {canResumeParked && (
                                    <button
                                      type="button"
                                      onClick={() => void resumeParkedQueuedMessage(queued)}
                                      className="flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                                    >
                                      继续发送
                                    </button>
                                  )}
                                  {botVisualQueued && <span className="shrink-0 text-xs text-muted-foreground">排队中</span>}
                                  {ordinaryImageInBot && <span className="shrink-0 text-xs text-muted-foreground">请回到普通聊天处理</span>}
                                  {managedTurn?.submitDraft && !botVisualQueued && !ordinaryImageInBot && (
                                    <button
                                      type="button"
                                      onClick={() => void submitQueuedMessage(queued)}
                                      disabled={managedTurn.sendingDraftIds?.has(queued.id)}
                                      className="flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-60"
                                    >
                                      {managedTurn.sendingDraftIds?.has(queued.id)
                                        ? "正在发送"
                                        : queued.botExplicitSkill && !queued.botSkillTarget && !queued.handoffRequestedAt
                                          ? "继续发送"
                                          : "重试发送"}
                                    </button>
                                  )}
                                  {!managedTurn?.submitDraft && !queued.botExplicitSkill && !queued.botAttachmentSubmission && !queued.attachmentInputs && !queued.chatImages?.length && CURRENT_RUN_GUIDE_UI_ENABLED && (
                                    <button
                                      type="button"
                                      onClick={() => void handleGuideQueuedMessage(queued)}
                                      disabled={isGuided}
                                      aria-disabled={isGuided || hasActiveGoalRunning}
                                      title={
                                        isGuided
                                          ? "已提交给当前运行"
                                          : hasActiveGoalRunning
                                            ? "Active Goal 运行中，请先暂停 Goal 再引导消息"
                                            : "提交给当前运行，下次模型调用前接收"
                                      }
                                      className={cn(
                                        "flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-default disabled:opacity-60",
                                        hasActiveGoalRunning && "opacity-60"
                                      )}
                                    >
                                      <CornerDownRight className="size-3.5" />
                                      {isGuided ? "已引导" : "引导"}
                                    </button>
                                  )}
                                  {!ordinaryImageInBot && <QueuedMessageActions
                                    botState={
                                      managedTurn?.submitDraft
                                        ? botVisualQueued
                                          ? "host-queued"
                                          : managedTurn.sendingDraftIds?.has(queued.id)
                                            ? "sending"
                                            : isGuided
                                              ? "unconfirmed"
                                              : "queued"
                                        : undefined
                                    }
                                    onChooseSkillTarget={queued.botExplicitSkill && !queued.botSkillTarget && !queued.handoffRequestedAt && !queued.botHandoffTarget && !queued.botWorkReference && managedTurn?.chooseSkillTarget
                                      ? () => managedTurn.chooseSkillTarget!(queued) : undefined}
                                    onEdit={() => startEditingQueuedMessage(queued)}
                                    onDelete={() => handleDeleteQueuedMessage(queued)}
                                  />}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                  {managedTurn?.composerHeader}
                  {/* Composer environment rail, visually tucked behind the primary input card. */}
                  {showComposerEnvironment && (
                  <div
                    data-composer-environment
                    aria-hidden={composerEnvironmentRailCollapsed}
                    className={cn(
                      "relative z-0 mx-3 -mb-4 flex min-w-0 items-center gap-1 rounded-t-[28px] bg-background-interactive pb-[13px] pl-3 pr-2 pt-[5px]",
                      composerEnvironmentRailCollapsed && "hidden"
                    )}
                  >
                    {/* Scrollable environment context. */}
                    <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                      {draftCreation?.workspacePicker ?? <WorkspacePicker
                        threadId={threadId}
                        environmentRailCollapsed={composerEnvironmentRailCollapsed}
                        workspaceLockedReason={managedTurn?.userOwnsComposer ? "任务沿用已绑定的工作目录。" : undefined}
                        onGitStatusChange={setGitWorkspaceStatus}
                      />}
                      <TaskCommitBindingControl
                        surface={surface}
                        threadId={threadId}
                        workspacePath={workspacePath}
                        readOnly={readOnly}
                        metadata={currentThread?.metadata}
                        conversationSettings={{
                          container: commitSettingsContainer,
                          trigger: composerSettingsTriggerRef,
                          close: () => {
                            openingCommitSettingsRef.current = true
                            setComposerSettingsOpen(false)
                          }
                        }}
                      />
                      <GitBranchSwitcher
                        key={workspacePath}
                        workspacePath={workspacePath}
                        environmentRailCollapsed={composerEnvironmentRailCollapsed}
                      />
                      {tokenUsage && !composerEnvironmentRailCollapsed && (
                        <ContextUsageIndicator
                          tokenUsage={tokenUsage}
                          modelId={currentModel}
                          contextLimit={modelContextLimit}
                          className="h-7 bg-transparent hover:bg-muted/60"
                        />
                      )}
                    </div>
                    {/* Fixed safety and environment actions. */}
                    <div className="ml-auto flex shrink-0 items-center gap-1">
                      {yoloModeLoadFailed ? (
                        <TooltipProvider delayDuration={180}>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span
                                role="status"
                                aria-label="YOLO 状态读取失败"
                                className="inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-full bg-status-warning/15 px-1 text-[10px] font-normal leading-none text-status-warning"
                              >
                                <CircleAlert className="size-2.5" />
                                YOLO?
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top" sideOffset={6}>
                              无法确认全局 YOLO 状态，请重新读取
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : yoloMode ? (
                        <TooltipProvider delayDuration={180}>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span
                                role="status"
                                aria-label="YOLO 模式已开启"
                                className="inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-full bg-status-warning/15 px-1 text-[10px] font-normal leading-none text-status-warning"
                              >
                                <Zap className="size-2.5" />
                                YOLO
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top" sideOffset={6}>
                              全局 YOLO 已开启；关闭后将立即恢复审批
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : null}
                      {remoteAccess?.enabled && !composerEnvironmentRailCollapsed && (
                        <ThreadRemoteAccessBadge />
                      )}
                      <ConversationSettingsPopover
                        composerSettingsOpen={composerSettingsOpen}
                        setComposerSettingsOpen={setComposerSettingsOpen}
                        composerSettingsTriggerRef={composerSettingsTriggerRef}
                        openingCommitSettingsRef={openingCommitSettingsRef}
                        yolo={yolo}
                        sessionControls={<>
                                {documentScope && (documentScope.kind === "thread" || showBotTaskComposerControls) && (
                                  <AttachmentArchive scope={documentScope} />
                                )}
                                <MemorySessionSwitcher
                                  threadId={showBotTaskComposerControls ? threadId : undefined}
                                  onOpenSettings={handleOpenMemorySettings}
                                />
                                {(agentMode === "normal" || agentMode === "multi") && (
                                  <OutputStyleSwitcher threadId={threadId} disabled={isLoading} />
                                )}
                                {remoteAccess && (
                                  <ThreadRemoteAccessSwitcher
                                    key={threadId}
                                    access={remoteAccess}
                                    onOpenSettings={handleOpenRobotSettings}
                                  />
                                )}
                                {surface === "default" && (
                                  <div className="contents" ref={setCommitSettingsContainer} />
                                )}
                        </>}
                        promptControls={showComposerPromptSection && <>
                                  {showSystemPromptPreviewButton && (
                                    <SystemPromptPreviewButton threadId={threadId} />
                                  )}
                                  {showSystemConstraintsButton && (
                                    <SystemConstraintsPreviewPopover
                                      preview={systemConstraintsPromptPreview}
                                      align="start"
                                      side="left"
                                      sideOffset={8}
                                    >
                                      <button
                                        type="button"
                                        className={cn(
                                          "flex h-9 w-full items-center gap-1.5 rounded-md px-2 text-xs transition-colors hover:opacity-80",
                                          systemConstraintsLoadFailed
                                            ? "bg-status-warning/15 text-status-warning"
                                            : "bg-status-nominal/15 text-status-nominal"
                                        )}
                                        title={systemConstraintsTitle}
                                        aria-label={systemConstraintsTitle}
                                        onClick={handleOpenSystemConstraints}
                                      >
                                        <ShieldCheck className="size-3.5" />
                                        <span>{systemConstraintsLabel}</span>
                                      </button>
                                    </SystemConstraintsPreviewPopover>
                                  )}
                        </>}
                      />
                      <TooltipProvider delayDuration={180}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              aria-label="隐藏环境栏"
                              aria-expanded="true"
                              onClick={() => handleComposerEnvironmentRailCollapsedChange(true)}
                              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/50 transition-colors hover:bg-muted/40 hover:text-muted-foreground"
                            >
                              <ChevronDown className="size-3.5" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent side="top" sideOffset={6}>
                            隐藏环境栏
                          </TooltipContent>
                        </Tooltip>
                      </TooltipProvider>
                    </div>
                  </div>
                  )}
                  {/* Composer environment rail end. */}
                  <div className="relative z-10 flex items-end gap-2">
                    <div
                      ref={dropZoneRef}
                      data-side-composer={sideComposer || undefined}
                      data-bot-composer={managedTurn ? true : undefined}
                      data-bot-owner-composer={managedTurn?.ownerConversation ? true : undefined}
                      data-bot-user-control={showBotTaskComposerControls || undefined}
                      style={managedTurn?.controlColor ? { borderColor: managedTurn.userOwnsComposer ? managedTurn.controlColor : undefined } : undefined}
                      className={cn(
                        "relative flex-1 min-w-0 flex flex-col rounded-[28px] border border-border/80 shadow-sm transition-colors duration-300",
                        managedTurn?.mentionOptions ? "overflow-visible" : "overflow-hidden",
                        pendingUserInput
                          ? "border-primary/25 bg-background"
                          : appleIntelligenceGlowEnabled && glowVisible
                            ? "bg-background-elevated/80"
                            : "bg-background-elevated",
                        dragOver && "border-primary"
                      )}
                      onDropCapture={compactTextOnly ? guardCompactTransfer : undefined}
                      onPasteCapture={compactTextOnly ? guardCompactTransfer : undefined}
                      onDrop={handleDrop}
                      onDragOver={handleDragOver}
                      onDragLeave={handleDragLeave}
                    >
                      {showComposerEnvironment && composerEnvironmentRailCollapsed && (
                        <TooltipProvider delayDuration={180}>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                aria-label={[
                                  yoloModeLoadFailed ? "YOLO 状态读取失败" : yoloMode && "YOLO 模式已开启",
                                  remoteAccess?.enabled && "当前会话已接入招乎",
                                  "显示环境栏"
                                ].filter(Boolean).join("，")}
                                aria-expanded={false}
                                onClick={() => handleComposerEnvironmentRailCollapsedChange(false)}
                                className="absolute right-3 top-2.5 z-20 inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                              >
                                {showYoloBadge && (
                                  <span className="inline-flex h-[18px] items-center gap-0.5 rounded-full bg-status-warning/15 px-1 text-[10px] font-normal leading-none text-status-warning hover:bg-status-warning/20">
                                    {yoloModeLoadFailed ? <CircleAlert className="size-2.5" /> : <Zap className="size-2.5" />}
                                    {yoloModeLoadFailed ? "YOLO?" : "YOLO"}
                                    {!remoteAccess?.enabled && <ChevronUp className="size-2.5" />}
                                  </span>
                                )}
                                {remoteAccess?.enabled && <ThreadRemoteAccessBadge collapsed />}
                                {!showYoloBadge && !remoteAccess?.enabled && <ChevronUp className="size-3.5" />}
                              </button>
                            </TooltipTrigger>
                            <TooltipContent side="top" sideOffset={6}>
                              显示环境栏
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      )}
                      {/* Selected chips sit above the textarea inside the composer shell. */}
                      {selectedSkill && (
                        <div
                          className={cn(
                            "flex flex-wrap items-center gap-1.5 px-3 pt-2.5",
                            !sideComposer && composerRightClearanceClass
                          )}
                        >
                          <SkillChip
                            label={getSkillDisplayLabel(selectedSkill.name)}
                            onRemove={() => setSelectedSkill(null)}
                          />
                          {restoredSkillUnavailable && (
                            <span role="status" className="text-xs text-status-warning">
                              原技能已不可用，草稿已保留。
                            </span>
                          )}
                        </div>
                      )}
                      {sideReferences.length > 0 && (
                        <div aria-label="已选引用" className="flex flex-wrap gap-1 px-3 pt-2">
                          {sideReferences.map((ref, index) => <span key={index} title={ref.text} className="inline-flex max-w-full items-center gap-1 rounded-lg border bg-background px-2 py-1 text-xs">
                            <span className="max-w-[16rem] truncate">{ref.text}</span>
                            <button type="button" aria-label={`移除引用 ${index + 1}`} onClick={() => clearBtwReferences(threadId, [ref])}><X className="size-3" /></button>
                          </span>)}
                        </div>
                      )}
                      {(selectedBuiltinBrowser || (compactDraft !== null && !manualCompactionRunning)) && (
                        <div
                          className={cn(
                            "flex items-center gap-1.5 px-3 pt-2.5",
                            composerRightClearanceClass
                          )}
                        >
                          {selectedBuiltinBrowser
                            ? <BuiltinBrowserChip onRemove={() => setSelectedBuiltinBrowser(false)} />
                            : <SkillChip label="压缩上下文" icon={<Minimize2 className="size-3.5" />}
                                removeLabel="移除压缩命令" onRemove={() => setInput(compactDraft ?? "")} />}
                        </div>
                      )}
                      {appleIntelligenceGlowEnabled && glowVisible && !pendingUserInput && (
                        <div
                          className={cn(
                            "siri-bg-glow rounded-xl",
                            !isLoading && "siri-bg-glow-out"
                          )}
                          onAnimationEnd={(e) => {
                            if (
                              e.animationName === "siri-fade-out" &&
                              e.target === e.currentTarget &&
                              !isLoading
                            )
                              setGlowVisible(false)
                          }}
                        />
                      )}
                      {dragOver && (
                        <div className="absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-primary/5">
                          <span className="text-sm text-primary">拖放文件到这里</span>
                        </div>
                      )}
                      {/* File chips inside input box */}
                      {hasPendingFilePayload && (
                        <div
                          className={cn(
                            "flex flex-col gap-1 px-3 pt-2.5",
                            composerRightClearanceClass
                          )}
                        >
                          <ul
                            className="flex max-h-64 flex-wrap items-start gap-2 overflow-y-auto p-0.5"
                            aria-label="附件"
                            onClick={managedTurn?.mentionOptions && !effectiveInputDisabled ? event => {
                              if (event.target === event.currentTarget) botInputRef.current?.focus()
                            } : undefined}
                          >
                            {mentionedFiles.map((file, idx) => (
                              <li key={file.absolutePath}>
                                <MentionFileChip
                                  label={file.displayPath}
                                  popoverText={file.absolutePath}
                                  onRemove={() => removeMentionedFile(idx)}
                                />
                              </li>
                            ))}
                            {orderedComposerFileRows(attachments, fileJobs.rows).map(row => {
                              if ("job" in row) return <FileJobChip key={row.job.id} job={row.job} controller={inlineEnabled ? {
                                cancel: fileJobs.controller.cancel, retry: fileJobs.controller.retry,
                                remove: id => {
                                  retainedInlineJobs.set(id, row.job)
                                  fileJobs.controller.remove(id)
                                  if (fileJobs.controller.snapshot().some(item => item.id === id)) return
                                  const el = inputRef.current
                                  if (!el) return
                                  const old = inline.current(el.value)
                                  const range = inlineRanges(old.parts).find(item => item.part.type === "attachment" && item.part.attachmentId === id)
                                  if (range) applyInline(inline.removeAttachment(el.value, id, el.selectionStart, el.selectionEnd), old)
                                }
                              } : fileJobs.controller}
                                onReselect={id => void handleAttachClick(undefined, id)} />
                              const { file: att, index: idx } = row
                              return <DraftAttachmentCard key={att.attachmentId ?? att.filename + idx}
                                file={att} deferredBatch={hasDeferredDraft}
                                position={idx + 1}
                                scope={selectionEntry && fileJobScope ? fileJobScope : undefined}
                                restoreFocus={() => (botInputRef.current ?? inputRef.current)?.focus()}
                                read={readAttachmentImages} onRemove={() => removeAttachment(idx)}
                                reselectDisabled={attachmentLoading}
                                onReselect={surface === "bot" && managedTurn?.attachFiles && !managedTurn.textOnlyReason
                                  ? () => void handleAttachClick(att) : undefined} />
                            })}
                            {attachmentLoading && (
                              <li>
                                <Loader2 className="size-4 animate-spin self-center text-muted-foreground" />
                              </li>
                            )}
                          </ul>
                          {totalPendingFileCount >= MAX_ATTACHMENTS && (
                            <span className="text-xs text-status-warning">已达到附件数量上限（{MAX_ATTACHMENTS} 个）</span>
                          )}
                        </div>
                      )}
                      {(waitingForFiles || waitingForMention) && <div role="status" className="flex items-center gap-2 px-1 pb-1 text-xs text-muted-foreground">
                        文件准备完成后发送，编辑草稿会取消本次发送。
                        <button type="button" className="shrink-0 text-primary hover:underline" onClick={() => {
                          waitingForFiles?.cancel()
                          waitingForMention?.abort()
                          setWaitingForMention(undefined)
                          setWaitingForFiles(undefined)
                        }}>停止等待</button>
                      </div>}
                      {!hasDeferredDraft && (draftHasVisuals || attachments.some(file => file.selection || file.fileInfoOnly || (file.fairText && file.botInputId))) && <AttachmentDeliveryNotice onPresented={onDeliveryPresented} check={previewDelivery}
                        documents={documentAccess ? attachments : undefined}
                        onChangeModel={!managedTurn && surface !== "bot" ? () => modelTrigger.current?.click() : undefined}
                        models={models} selectedModel={surface === "bot" ? undefined : currentModel} />}
                      {surface === "default" && !managedTurn && workspacePath && (
                        <DesignAttachmentChips
                          key={JSON.stringify([threadId, workspacePath])}
                          threadId={threadId}
                          running={isLoading}
                          input={input}
                          setInput={setInput}
                          handoffs={pendingDesignHandoffs}
                          prefillReady={designHandoffReady}
                          canPrefill={canPrefillDesignHandoff}
                          canApplyHandoff={canUseDesignHandoff}
                          onApplyHandoff={applyDesignHandoff}
                          onClearHandoff={setDesignHandoff}
                          onConfirmAttachment={confirmDesignHandoff}
                          className={composerRightClearanceClass ?? undefined}
                        />
                      )}
                      {/* Textarea */}
                      {managedTurn?.mentionOptions ? (
                        <React.Suspense fallback={<div className="p-4 text-sm text-muted-foreground">正在载入输入框…</div>}>
                        <BotPrivateMentionInput key={threadId} layoutKey={"private:" + threadId} attachments={attachments}
                          pendingAttachmentIds={fileJobs.rows.filter(row => row.state !== "ready").map(row => row.id)}
                          updateAttachments={files => { attachmentsRef.current = files; setAttachments(files) }}
                          pendingRemoved={id => { const row = fileJobs.controller.snapshot().find(item => item.id === id)
                            if (row) fileJobs.remove(id)
                            return row?.filename }}
                          pendingRestored={(id, name) => fileJobs.controller.restoreUnready(id, name)}
                          text={editorInput}
                          mentions={managedTurn.mentionOptions.filesOnly ? [] : draftBotMentions ?? []}
                          members={managedTurn.mentionOptions.bots}
                          inputRef={botInputRef}
                          placeholder={draftBotReplyTo ? "回复…" : inputPlaceholder}
                          onEdit={({ text, mentions }) => setDraftBotInput(compactDraft === null ? text : COMPACT_COMMAND_PREFIX + text, mentions)}
                          onCancelReply={() => {
                            if (!draftBotReplyTo) return false
                            setDraftBotReplyTo(null)
                            return true
                          }}
                          onPasteInputs={fileJobScope ? handleAttachmentInputs : undefined}
                          onPasteError={setError}
                          onPasteFiles={(files) => {
                            const attach = managedTurn.attachFileBytes
                            if (!attach) return
                            void addManagedAttachments(async (maxFiles, maxChars) => {
                              if (files.length > maxFiles) throw new Error(`附件超过客户端处理上限（${MAX_ATTACHMENTS} 个）`)
                              const budgetError = browserFileBudgetError(files,
                                attachmentsRef.current.reduce((total, file) => total + file.size, 0))
                              if (budgetError) throw new Error(budgetError)
                              const bytes = [] as Array<{ fileName: string; bytes: ArrayBuffer }>
                              for (const file of files) {
                                bytes.push({ fileName: file.name, bytes: await file.arrayBuffer() })
                              }
                              return attach(bytes, maxChars)
                            })
                          }}
                          privateChat={{
                            groups: managedTurn.mentionOptions.groups,
                            filesOnly: managedTurn.mentionOptions.filesOnly,
                            disabled: effectiveInputDisabled,
                            files: atFileMentions.mode.kind === "at-file" ? atFileMentions.mode.suggestions : [],
                            onSelectFile: applyAtFileMention,
                            onKeyDown: handleKeyDown,
                            onCaret: () => setBotSelectionRevision((revision) => revision + 1),
                            className: composerRightClearanceClass ?? undefined
                          }}
                        />
                        </React.Suspense>
                      ) : (
                      <textarea
                        ref={inputRef}
                        aria-label={surface === "btw" ? "辅助对话输入框" : undefined}
                        title={editInlineParts && inline.current(input).parts.some(part => part.type === "paste")
                          ? "双击折叠文本，或将光标移入后按 Alt+Enter 展开全文" : undefined}
                        value={editInlineParts && compositionDraft.current?.session === inline ? compositionText ?? editorInput : editorInput}
                        onBlur={promptHistory.cancelPending}
                        onSelect={e => {
                          if (sideComposer) setSideSelectionEnd(e.currentTarget.selectionStart)
                          if (editInlineParts) inline.rememberSelection(e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd)
                        }}
                        onChange={(e) => {
                          if (sideComposer) setSideSelectionEnd(e.target.selectionStart)
                          promptHistory.cancelPending()
                          if (compactDraft !== null) setInput(COMPACT_COMMAND_PREFIX + e.target.value)
                          else if (!editInlineParts) setInput(e.target.value)
                          else if (isComposingRef.current) setCompositionText(e.target.value)
                          else if (e.target.value === input) return
                          else {
                            const old = inline.current(input)
                            applyInline(inline.change(input, e.target.value, e.target.selectionEnd), old)
                          }
                        }}
                        onBeforeInput={event => {
                          if (!editInlineParts || isComposingRef.current) return
                          const data = (event.nativeEvent as InputEvent).data
                          if (!data) return
                          const el = event.currentTarget
                          const old = inline.current(el.value)
                          event.preventDefault()
                          applyInline(inline.edit(el.value, el.selectionStart, el.selectionEnd,
                            [{ type: "text", text: data }]), old)
                        }}
                        onCopy={event => {
                          if (!editInlineParts) return
                          const el = event.currentTarget
                          event.clipboardData.setData("text/plain", inline.copied(el.value, el.selectionStart, el.selectionEnd))
                          event.preventDefault()
                        }}
                        onPaste={event => {
                          if (compactTextOnly) return
                          if (managedTurn?.textOnlyReason) {
                            if (event.clipboardData.files.length) setError(managedTurn.textOnlyReason)
                            return
                          }
                          if (!fileJobScope) return
                          const moved = editInlineParts && inline.takeCut(event.clipboardData.getData("application/x-cmb-composer-cut"),
                            id => (retainedInlineFiles.has(id) || retainedInlineJobs.has(id)) &&
                              !attachmentsRef.current.some(file => file.attachmentId === id) &&
                              !inline.current(event.currentTarget.value).parts.some(part => part.type === "attachment" && part.attachmentId === id))
                          if (moved) {
                            const el = event.currentTarget, old = inline.current(el.value)
                            event.preventDefault()
                            applyInline(inline.edit(el.value, el.selectionStart, el.selectionEnd, moved), old)
                            return
                          }
                          const el = event.currentTarget
                          if (editInlineParts && el.selectionStart !== el.selectionEnd &&
                              (event.clipboardData.files.length || event.clipboardData.types.some(t => t.startsWith("image/"))) &&
                              fileJobs.controller.snapshot().some(job => job.state === "saving" &&
                                inlineRanges(inline.current(el.value).parts).some(row => row.part.type === "attachment" &&
                                  row.part.attachmentId === job.id && row.start >= el.selectionStart && row.start <= el.selectionEnd))) {
                            event.preventDefault()
                            toast.info("附件正在保存到草稿，请稍后再替换。")
                            return
                          }
                          const paste = readComposerPaste(event.clipboardData, event.nativeEvent.isTrusted)
                          const pasted = paste.text
                          const fold = editInlineParts && pasted.length > 1000 && pasteCharacterCount(pasted) > 1000
                          const editingInline = editInlineParts && Boolean(pasted && inline.semanticParts(el.value))
                          if (!paste.handled && !fold && !editingInline) return
                          event.preventDefault()
                          if (editInlineParts && pasted) {
                            const start = el.selectionStart, end = el.selectionEnd
                            const insert = (ids: string[]) => {
                              const old = inline.current(el.value)
                              return applyInline(inline.edit(el.value, start, end, [
                                { type: fold ? "paste" : "text", text: pasted },
                                ...ids.map(attachmentId => ({ type: "attachment" as const, attachmentId }))
                              ]), old)
                            }
                            if (!paste.handled) { insert([]); return }
                            // Admission reserves all IDs before reading bytes. Keep text and atoms in
                            // one undo step, including when a file fails later and needs reselection.
                            let admitted = false
                            clearError()
                            void paste.inputs.then(inputs => fileJobs.add(inputs, undefined, ids => {
                              admitted = true
                              return insert(ids)
                            })).catch(error => {
                              if (!admitted && inputRef.current === el) insert([])
                              setError(error instanceof Error ? error.message : "读取剪贴板失败")
                            })
                            return
                          }
                          if (pasted) {
                            el.setRangeText(pasted, el.selectionStart, el.selectionEnd, "end")
                            setInput(el.value)
                          }
                          void paste.inputs.then(handleAttachmentInputs).catch(error =>
                            setError(error instanceof Error ? error.message : "读取剪贴板失败"))
                        }}
                        onCut={event => {
                          if (!editInlineParts) return
                          const el = event.currentTarget
                          const old = inline.current(el.value)
                          const token = inline.cutToken(el.value, el.selectionStart, el.selectionEnd)
                          if (token) event.clipboardData.setData("application/x-cmb-composer-cut", token)
                          event.clipboardData.setData("text/plain", inline.copied(el.value, el.selectionStart, el.selectionEnd))
                          event.preventDefault()
                          applyInline(inline.edit(el.value, el.selectionStart, el.selectionEnd, [], true), old)
                        }}
                        onDoubleClick={event => {
                          if (!editInlineParts) return
                          const el = event.currentTarget
                          const old = inline.current(el.value)
                          const row = inlineRanges(old.parts).find(row => row.part.type === "paste" &&
                            row.start <= el.selectionStart && row.end >= el.selectionEnd)
                          if (row?.part.type === "paste") applyInline(inline.edit(el.value, row.start, row.end,
                            [{ type: "text", text: row.part.text }]), old)
                        }}
                        onCompositionStart={(event) => {
                          promptHistory.cancelPending()
                          isComposingRef.current = true
                          if (editInlineParts) compositionDraft.current = { session: inline,
                            value: event.currentTarget.value, draft: inline.current(event.currentTarget.value),
                            start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }
                        }}
                        onCompositionEnd={(event) => {
                          isComposingRef.current = false
                          const committed = compositionDraft.current
                          compositionDraft.current = null
                          setCompositionText(null)
                          if (committed?.session === inline) {
                            const value = event.currentTarget.value
                            if (value === committed.value && !event.data) return
                            const prefix = committed.value.slice(0, committed.start), suffix = committed.value.slice(committed.end)
                            const next = value.startsWith(prefix) && value.endsWith(suffix) && value.length >= prefix.length + suffix.length
                              ? inline.edit(committed.value, committed.start, committed.end, [
                                  { type: "text", text: value.slice(prefix.length, value.length - suffix.length) }])
                              : inline.change(committed.value, value, event.currentTarget.selectionEnd)
                            applyInline(next, committed.draft)
                          }
                        }}
                        onKeyDown={event => {
                          if (editInlineParts && !isComposingRef.current && event.altKey && event.key === "Enter") {
                            const el = event.currentTarget, old = inline.current(el.value)
                            const row = inlineRanges(old.parts).find(item => item.part.type === "paste" &&
                              item.start <= el.selectionStart && item.end >= el.selectionEnd)
                            if (row?.part.type === "paste") {
                              event.preventDefault()
                              applyInline(inline.edit(el.value, row.start, row.end, [{ type: "text", text: row.part.text }]), old)
                              return
                            }
                          }
                          if (editInlineParts && !isComposingRef.current && (event.ctrlKey || event.metaKey) &&
                            !event.altKey && ["z", "y"].includes(event.key.toLowerCase())) {
                            const old = inline.current(event.currentTarget.value)
                            const next = inline.undo(event.currentTarget.value, event.shiftKey || event.key.toLowerCase() === "y")
                            if (next) {
                              event.preventDefault()
                              applyInline(next, old)
                              return
                            }
                          }
                          handleKeyDown(event)
                        }}
                        placeholder={draftBotReplyTo ? "回复…" : inputPlaceholder}
                        disabled={effectiveInputDisabled}
                        className={cn(
                          "composer-textarea relative z-[1] mr-2 w-[calc(100%-0.5rem)] resize-none overflow-y-auto bg-transparent",
                          "p-4 text-sm placeholder:text-muted-foreground",
                          "focus:outline-none disabled:opacity-70",
                          hasPendingFilePayload && "pt-1.5",
                          composerRightClearanceClass
                        )}
                        rows={managedTurn && !showBotTaskComposerControls ? 1 : 2}
                        style={{ minHeight: isDraftCreation ? "120px" : "44px", maxHeight: "200px" }}
                      />
                      )}
                      {/* Bottom bar: primary execution controls left, send button right */}
                      <div
                        ref={mainComposerActionsRef}
                        data-composer-actions
                        className="flex items-center justify-between gap-2 px-3 pb-2 w-full"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                          {sideComposer ? (
                            <Popover open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
                              <PopoverTrigger asChild>
                                <button type="button" aria-label="添加上下文" disabled={effectiveInputDisabled}
                                  className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted">
                                  <Plus className="size-4" />
                                </button>
                              </PopoverTrigger>
                              <PopoverContent side="top" align="start"
                                className="w-48 p-1"
                                onCloseAutoFocus={event => {
                                  if (insertingContextToken.current) event.preventDefault()
                                  insertingContextToken.current = false
                                }}>
                                <button type="button" disabled={attachDisabled} className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-40"
                                  onClick={() => { setContextMenuOpen(false); void handleAttachClick() }}>添加文件</button>
                                {(["@", "/"] as const).map(symbol => <button key={symbol} type="button" className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-muted"
                                  onClick={() => insertContextMenuToken(symbol)}>{symbol === "@" ? "使用 @ 添加上下文" : "使用 / 选择能力"}</button>)}
                              </PopoverContent>
                            </Popover>
                          ) : (
                          <IconPopoverButton
                            icon={<Plus className="size-4" />}
                            popoverContent={ATTACH_FILE_POPOVER_CONTENT}
                            popoverClassName="max-w-64 leading-relaxed"
                            disabled={attachDisabled}
                            aria-label="添加文件"
                            className="size-7 rounded-md p-0 text-muted-foreground hover:bg-muted/50 disabled:opacity-40 disabled:cursor-not-allowed"
                            onClick={() => void handleAttachClick()}
                          />
                          )}
                          {!effectiveInputDisabled && managedTurn?.composerAction}
                          {sideComposer && (
                            <span title="沿用现有全局审批设置" className="inline-flex h-7 items-center gap-1.5 px-1.5 text-xs text-muted-foreground">
                              <Hand className="size-4" />{yoloModeLoaded ? (yoloMode ? "自动批准" : "变更前确认") : "审批设置"}
                            </span>
                          )}
                          {showComposerEnvironment && !managedTurn?.textOnlyReason && (
                            <SandboxModeSwitcher onOpenSettings={handleOpenSandboxSettings} />
                          )}
                          {surface === "default" && !sideComposer && !managedTurn && !composerReadOnly && currentModel && (
                            <FileProgram key={JSON.stringify([threadId, currentModel])} model={currentModel} />
                          )}
                          {!sideComposer && !managedTurn && modelAndModeControls}
                        </div>
                        <div className={cn("ml-auto flex items-center justify-end gap-1.5", sideComposer ? "min-w-0 max-w-[65%]" : "shrink-0")}>
                          {sideComposer && <ModelSwitcher threadId={threadId} triggerRef={modelTrigger} />}
                          {!effectiveInputDisabled && managedTurn?.composerSendAction}
                          <BackgroundShellStopButton key={threadId} threadId={threadId} />
                          {isLoading || managedTurn?.stopLabel ? (
                            <>
                              {((managedTurn &&
                                (surface !== "bot" || input.trim() || totalPendingFileCount > 0)) ||
                                canSubmitGoalCommandWhileLoading || isBtwInput) && (
                                <button
                                  type="submit"
                                  disabled={
                                    !stream || (fileJobs.blocked && (!mayWaitForFiles || !canAwaitFiles(fileJobs.rows) || !!waitingForFiles)) ||
                                    (managedTurn
                                      ? !input.trim() && totalPendingFileCount === 0
                                      : !isBtwInput && goalSendButtonDisabledWhileLoading)
                                  }
                                  title={!stream || submissionBlocked ? "会话准备中，请稍后发送" : undefined}
                                  aria-label={
                                    managedTurn
                                      ? (managedTurn.busySubmitLabel ?? "加入待办")
                                      : isBtwInput ? "发送辅助问题" : "发送 goal 命令"
                                  }
                                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-button text-button-foreground transition-colors hover:bg-button/90 disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  <ArrowUp className="size-5" strokeWidth={1.75} />
                                </button>
                              )}
                              {isManagedRunSessionActive ? (
                                <TooltipProvider delayDuration={180}>
                                  <Tooltip>
                                    <TooltipTrigger asChild>{stopGenerationButton}</TooltipTrigger>
                                    <TooltipContent side="top" sideOffset={6}>
                                      手动终止会话将退出托管模式
                                    </TooltipContent>
                                  </Tooltip>
                                </TooltipProvider>
                              ) : (
                                stopGenerationButton
                              )}
                            </>
                          ) : (
                            <>
                              {hasRunningCoordinatorWorker && (
                                <TooltipProvider delayDuration={0}>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <button
                                        type="button"
                                        onClick={handleCancelBackgroundWorkers}
                                        aria-label="停止后台子代理"
                                        className="flex items-center justify-center size-7 rounded-md border border-red-300 bg-red-50 text-red-600 shadow-sm transition-colors hover:border-red-400 hover:bg-red-100 hover:text-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/50 dark:border-red-900/70 dark:bg-red-950/35 dark:text-red-300 dark:hover:border-red-800 dark:hover:bg-red-950/55 dark:hover:text-red-200"
                                      >
                                        <Square className="size-3 fill-current" />
                                      </button>
                                    </TooltipTrigger>
                                    <TooltipContent side="top" sideOffset={6}>
                                      停止后台子代理
                                    </TooltipContent>
                                  </Tooltip>
                                </TooltipProvider>
                              )}
                              <button
                                type="submit"
                                aria-label="发送消息"
                                disabled={
                                  !stream || submissionBlocked || (fileJobs.blocked && (!mayWaitForFiles || !canAwaitFiles(fileJobs.rows) || !!waitingForFiles)) ||
                                  effectiveInputDisabled ||
                                  (!input.trim() &&
                                    !hasPendingFilePayload && !sideReferences.length &&
                                    !selectedSkill &&
                                    !selectedBuiltinBrowser) ||
                                  (slash.mode.kind === "slash" && !isBtwInput &&
                                    !isBareGoalSlashCommandInput(input) && parseCompactCommand(input) !== "")
                                }
                                title={!stream ? "会话准备中，请稍后发送" : undefined}
                                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-button text-button-foreground transition-colors hover:bg-button/90 disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                <ArrowUp className="size-5" strokeWidth={1.75} />
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                    </div>
                    {/* Keep the upward-opening request panel outside the composer's clipped shell. */}
                    {surface !== "bot" && (
                      <UserInputRequestDialog
                        request={pendingUserInput}
                        draft={userInputDraft}
                        onDraftChange={
                          pendingUserInput
                            ? (update) => setUserInputDraft(pendingUserInput.requestId, update)
                            : undefined
                        }
                        onSubmit={handleUserInputSubmit}
                        onLayoutChange={handleUserInputDialogLayoutChange}
                        ownsEscape={surface === "default" || surface === "btw" ? ownsEscape : undefined}
                      />
                    )}
                  </div>
                </div>
              </form>
              )}
              {draftCreation?.footer}
              </ComposerFrame>
            </div>
            </div>
          </>
        )}
      </ChatScrollNavigator>
      <HookLogModal
        bucket={openHookLogBucket}
        open={openHookLogBucketId !== null}
        onOpenChange={(open) => {
          if (!open) setOpenHookLogBucketId(null)
        }}
      />
    </div>
  )
}
