import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { ChatPresentationContext, ChatUserHeadingContext } from "./chat-presentation-context"
import { ContextCompactionMarker } from "./ContextCompactionCard"
import { botMessageDate } from "@/lib/bot-message-date"
import { botMessageHasEntranceBody } from "@/lib/bot-message-entrance"
import { useBotMessageEntrances } from "@/lib/use-bot-message-entrances"
import { BotMessageEntrance } from "../bots/BotMessageEntrance"
import { Loader2 } from "lucide-react"
import {
  Virtuoso,
  type FlatIndexLocationWithAlign,
  type ListRange,
  type VirtuosoHandle
} from "react-virtuoso"
import type { HookLogBucket } from "@/lib/thread-context"
import { getAssistantStartTime } from "@/lib/message-bubble-timing"
import {
  areMessageRenderFieldsEqual,
  areMessageToolRenderInputsEqual,
  areToolRenderInputsForKeyEqual
} from "@/lib/message-render-stability"
import { getWorkerToolUiKey } from "@/lib/worker-tool-result-key"
import type { HITLRequest, Message, ToolCallState } from "@/types"
import { HookLogChip } from "./HookLogViews"
import { TurnFileCard } from "./TurnFileCard"
import type { ArchivedWorkflowCard } from "../../../../shared/workflow-card"
import type { CompletedWorkflowCard, WorkflowLaunchView } from "@/lib/workflow-run-view"
import { resolveTurnFileAnchors, type CompletedTurnFileAnchor } from "@/lib/turn-file-anchor"
import type { TurnFileSummary } from "../../../../shared/turn-file-changes"
import { MessageBubble, type CompactBubblePresentation } from "./MessageBubble"
import type { CompactMessageLayout, CompactToolProjection, CompactGroup } from "@/lib/compact-tool-projection"
import {
  CompactToolReadingStore,
  readWithoutCompactReading,
  subscribeWithoutCompactReading,
  type CompactGroupReadingState
} from "@/lib/compact-tool-reading"
import { ChatSearchContext } from "./ChatSearchContext"
import { ReasoningExpansionContext, ReasoningExpansionStore } from "./reasoning-expansion-context"
import { subscribeToMessageDiscard, type MessageAttempts } from "@/lib/message-discard-events"
import type { ChatSearchLocation, ChatSearchReveal } from "../../../../shared/chat-search-types"
import type {
  ChatScrollVirtualRangeRef,
  ChatScrollVirtualRangeSnapshot
} from "./ChatScrollNavigator"

type CompactViews = {
  [K in "CompactToolGroup" | "CompactWorkedHeader"]: React.ComponentType<
    React.ComponentProps<typeof import("./CompactToolGroup")[K]>
  >
} & {
  WorkflowCompactCard?: typeof import("./WorkflowRunPanel").WorkflowCompactCard
}

export type ChatApprovalDecision =
  | "approve"
  | "approve_session"
  | "approve_permanent"
  | "reject"
  | "edit"

export interface ChatToolResultInfo {
  content: string | unknown
  is_error?: boolean
}

export const CHAT_MESSAGE_VIRTUALIZATION_THRESHOLD = 100
const DETACHED_HOOK_LOG_WINDOW_SIZE = 80
const emptyCompactSourceMessages: readonly Message[] = []

// eslint-disable-next-line react-refresh/only-export-components
export function getChatHistoryAnchorTop(row: HTMLElement): number {
  // A prepended Bot page can remove the row's date separator. Anchor its bubble,
  // not the display:contents entrance wrapper; workbench rows keep their original top.
  const bubble = row.querySelector<HTMLElement>(
    ":scope > .bot-message-entrance > [data-message-bubble]"
  )
  return (bubble ?? row).getBoundingClientRect().top
}

export type ChatMessageVirtualInitialLocation = FlatIndexLocationWithAlign | number

// eslint-disable-next-line react-refresh/only-export-components
export const shouldVirtualizeChatMessageList = (
  visibleMessageCount: number,
  mountWhenEmpty = false
): boolean => {
  // Keep one list implementation for the whole lifetime of a non-empty conversation. Switching
  // from plain DOM to Virtuoso at message 101 loses the user's anchor while streaming or paging.
  return visibleMessageCount > 0 || mountWhenEmpty
}

function clampVirtualItemIndex(index: number, itemCount: number): number {
  const lastIndex = Math.max(0, Math.floor(itemCount) - 1)
  if (!Number.isFinite(index)) return lastIndex
  return Math.min(lastIndex, Math.max(0, Math.floor(index)))
}

// eslint-disable-next-line react-refresh/only-export-components
export const resolveChatMessageVirtualInitialLocation = (
  location: ChatMessageVirtualInitialLocation | undefined,
  itemCount: number
): ChatMessageVirtualInitialLocation | undefined => {
  if (location === undefined || itemCount <= 0) return undefined
  if (typeof location === "number") return clampVirtualItemIndex(location, itemCount)
  if (location.index === "LAST") return location

  const index = clampVirtualItemIndex(location.index, itemCount)
  return index === location.index ? location : { ...location, index }
}

// eslint-disable-next-line react-refresh/only-export-components
export function resolveChatScrollVirtualRangeSnapshot(
  messages: readonly Message[],
  visibleMessageIndexes: readonly number[],
  { startIndex, endIndex }: ListRange
): ChatScrollVirtualRangeSnapshot | null {
  const firstMessageIndex = visibleMessageIndexes[startIndex]
  const lastMessageIndex = visibleMessageIndexes[endIndex]
  const firstMessage = messages[firstMessageIndex]
  return firstMessageIndex === undefined || lastMessageIndex === undefined
    ? null
    : {
        firstMessageIndex,
        firstMessageIdentity: firstMessage
          ? [
              firstMessage.role,
              firstMessage.id,
              firstMessage.tool_call_id ?? "",
              firstMessage.provider_source_id ?? "",
              firstMessage.provider_occurrence ?? ""
            ].join(":")
          : "",
        lastMessageIndex
      }
}

type TurnHeaderCache = {
  threadId: string
  sidecarsRecovered: boolean
  leadingMessageId?: string
  rows: Map<string, TurnFileSummary | null>
}

function turnHeadersForWindow(cache: TurnHeaderCache | null, leadingMessageId: string | undefined) {
  if (!cache) return undefined
  const previousLeadingId = cache.leadingMessageId
  if (!previousLeadingId || previousLeadingId === leadingMessageId) return cache.rows
  const summary = cache.rows.get(previousLeadingId)
  if (!summary) return cache.rows

  // If the original prompt enters the window, keep the same card and its state
  // on the first render, before the summary effect reconciles the window.
  const rows = new Map(cache.rows)
  rows.delete(previousLeadingId)
  const userId = summary.anchorUserId ?? summary.turnId
  if (!rows.has(userId)) rows.set(userId, summary)
  return rows
}

export interface ChatMessageVirtualListProps {
  compactViews?: CompactViews
  compactProjection?: CompactToolProjection
  renderWorkflowContext?: (callKey: string) => React.ReactNode
  archivedWorkflowCards?: ReadonlyMap<string, ArchivedWorkflowCard>
  completedWorkflowTailStart?: number
  completedWorkflowCards?: ReadonlyMap<string, CompletedWorkflowCard>
  workflowCards?: ReadonlyMap<number, WorkflowLaunchView[]>
  onOpenWorkflowDetails?: (runId: string | undefined, trigger?: HTMLButtonElement) => void
  liveWorkflowAnchor?: number
  liveWorkflowRunId?: string
  compactReading?: CompactToolReadingStore
  businessIndexById?: ReadonlyMap<string, number>
  compactSearchCall?: string
  compactSearchGroup?: string
  onDismissCompactSearchGroup?: () => void
  onCompactDisclosure?: (messageId: string, opening: boolean, groupKey?: string) => void
  onToggleToolHistory?: (key: string, open: boolean, messageId: string) => void
  onCompactFileAnchors?: (anchors: ReadonlyMap<string, boolean>) => void
  turnFileMode?: "editable" | "readonly"
  turnFileBusy?: boolean
  turnFilePassiveRun?: boolean
  turnFileAwaitingSidePrompt?: boolean
  turnFileHistoryGapIndex?: number
  /** Bot-only entry presentation. Ordinary workbench rows retain their existing rendering. */
  historyReady?: boolean
  /** Mount the virtual list on a confirmed empty workbench thread before the first send. */
  mountWhenEmpty?: boolean
  canAnimateMessages?: boolean
  messageAttempts?: MessageAttempts
  searchReveal?: ChatSearchReveal | null
  messages: Message[]
  compactionAnchors?: readonly string[]
  assistantReplayContent?: ReadonlyMap<string, Message["content"]>
  visibleMessageIndexes: readonly number[]
  lastUserMessageIndex: number
  contentVersion: number
  historyWindowRevision: number
  historyHasMore: boolean
  historyPageLoading: boolean
  historyRemainingCount: number
  onLoadEarlierHistoryPage: () => void
  historyGapBeforeMessageId: string | null
  showReleasedHistoryAtEnd?: boolean
  canLoadReleasedHistory: boolean
  onLoadReleasedHistoryWindow: () => void
  onRestoreLatestHistoryWindow: () => void
  hookLoggingEnabled: boolean
  hookLogBucketByTurnId: Map<string, HookLogBucket>
  detachedHookLogBuckets: HookLogBucket[]
  contentMessageRefs: React.RefObject<Map<string, HTMLDivElement>>
  setMessageRef: (messageId: string, role: Message["role"]) => (node: HTMLDivElement | null) => void
  isLoading: boolean
  toolResults: Map<string, ChatToolResultInfo>
  toolCallStates: Map<string, ToolCallState>
  pendingApprovalToolCallKeys: Set<string>
  pendingApproval: HITLRequest | null
  autoApproveGitPush: boolean
  onApprovalDecision: (decision: ChatApprovalDecision) => void
  onEditUserMessage?: (message: Message) => void
  onSetGoalFromMessage?: (text: string) => void
  onForkFromMessage?: (message: Message) => void
  forkingMessageId: string | null
  onOpenHookLogBucket: (turnId: string) => void
  threadId: string
  assistantDurationMsById: Map<string, number>
  userSendTimeLabelById: Map<string, string>
  customScrollParent: HTMLDivElement | null
  viewportVisible?: boolean
  virtuosoRef: React.RefObject<VirtuosoHandle | null>
  navigatorVirtualRangeRef: ChatScrollVirtualRangeRef
  /**
   * Initial location in the projected `visibleMessageIndexes` list. React Virtuoso reads this
   * only when its virtual list mounts; subsequent follow/restore decisions belong to the parent.
   */
  initialTopMostItemIndex?: ChatMessageVirtualInitialLocation
  onInitialVirtualItemsRendered: () => void
  onContentHeightChanged: () => void
  onAtBottomStateChange: (atBottom: boolean) => void
  footer: React.ReactNode
}

interface CompactRowState {
  renderWorkflowContext?: ChatMessageVirtualListProps["renderWorkflowContext"]
  views: CompactViews
  layout: CompactMessageLayout
  startsFlowBlock: boolean
  messages: readonly Message[]
  assistantReplayContent?: ReadonlyMap<string, Message["content"]>
  groupContentVersion?: number
  groupChoices?: ReadonlyMap<string, CompactGroupReadingState>
  reading: CompactToolReadingStore
  onDisclosure?: ChatMessageVirtualListProps["onCompactDisclosure"]
  toggleHistory?: ChatMessageVirtualListProps["onToggleToolHistory"]
  dismissSearchGroup?: () => void
  revealGroup?: string
  revealCall?: string
  search?: ChatSearchReveal
}

interface ChatMessageRowProps {
  compact?: CompactRowState
  entering: boolean
  onEntered(id: string): void
  messageGeneration: number
  messageRevision: number
  searchLocation?: ChatSearchLocation
  message: Message
  previousMessage: Message | null
  isLastMessage: boolean
  hasUserAfterHead: boolean
  showAssistantMeta: boolean
  hookLogBucket?: HookLogBucket
  fileSummary?: TurnFileSummary
  compactFileSummary: boolean
  onFileDisclosure: ChatMessageVirtualListProps["onCompactDisclosure"]
  fileReadOnly: boolean
  fileBusy: boolean
  fileCardVisible: boolean
  refreshFiles: (userId: string) => void
  contentMessageRefs: React.RefObject<Map<string, HTMLDivElement>>
  setMessageRef: ChatMessageVirtualListProps["setMessageRef"]
  isLoading: boolean
  toolResults: Map<string, ChatToolResultInfo>
  toolCallStates: Map<string, ToolCallState>
  pendingApprovalToolCallKeys: Set<string>
  pendingApproval: HITLRequest | null
  autoApproveGitPush: boolean
  onApprovalDecision: ChatMessageVirtualListProps["onApprovalDecision"]
  onEditUserMessage: ChatMessageVirtualListProps["onEditUserMessage"]
  onSetGoalFromMessage: ChatMessageVirtualListProps["onSetGoalFromMessage"]
  onForkFromMessage: ChatMessageVirtualListProps["onForkFromMessage"]
  forkingMessageId: string | null
  onOpenHookLogBucket: ChatMessageVirtualListProps["onOpenHookLogBucket"]
  threadId: string
  assistantDurationMs?: number
  userSendTimeLabel: string | null
}

function ChatMessageRowImpl({
  compact,
  entering,
  onEntered,
  messageGeneration,
  messageRevision,
  message,
  previousMessage,
  isLastMessage,
  hasUserAfterHead,
  showAssistantMeta,
  hookLogBucket,
  fileSummary,
  compactFileSummary,
  onFileDisclosure,
  fileReadOnly,
  fileBusy,
  fileCardVisible,
  refreshFiles,
  contentMessageRefs,
  setMessageRef,
  isLoading,
  toolResults,
  toolCallStates,
  pendingApprovalToolCallKeys,
  pendingApproval,
  autoApproveGitPush,
  onApprovalDecision,
  onEditUserMessage,
  onSetGoalFromMessage,
  onForkFromMessage,
  forkingMessageId,
  onOpenHookLogBucket,
  threadId,
  assistantDurationMs,
  userSendTimeLabel,
  searchLocation
}: ChatMessageRowProps): React.JSX.Element {
  const presentation = useContext(ChatPresentationContext)
  const userHeading = useContext(ChatUserHeadingContext)
  const dateSeparator = presentation === "bot" ? botMessageDate(message, previousMessage) : null
  const navigatorRef = useMemo(
    () => setMessageRef(message.id, message.role),
    [message.id, message.role, setMessageRef]
  )
  const contentMessageRefMap = contentMessageRefs.current
  const combinedRef = useCallback(
    (node: HTMLDivElement | null): void => {
      navigatorRef(node)
      if (node && message.role !== "tool") {
        contentMessageRefMap.set(message.id, node)
        return
      }
      contentMessageRefMap.delete(message.id)
    },
    [contentMessageRefMap, message.id, message.role, navigatorRef]
  )
  const handleOpenHookLogBucket = useCallback(() => {
    if (hookLogBucket) onOpenHookLogBucket(hookLogBucket.turnId)
  }, [hookLogBucket, onOpenHookLogBucket])
  const handleFileDisclosure = useCallback((opening: boolean, key: string) => {
    onFileDisclosure?.(message.id, opening, key)
  }, [message.id, onFileDisclosure])

  const fileCard = fileSummary ? (
    <TurnFileCard
      key={JSON.stringify([threadId, fileSummary.turnId])}
      thread={threadId}
      summary={fileSummary}
      compact={compactFileSummary}
      onDisclosure={handleFileDisclosure}
      readOnly={fileReadOnly}
      busy={fileBusy}
      visible={fileCardVisible}
      refresh={refreshFiles}
    />
  ) : undefined
  let compactBubble: CompactBubblePresentation | undefined
  if (compact) {
    const { layout, messages: sourceMessages } = compact
    const { CompactToolGroup, CompactWorkedHeader } = compact.views
    const history = layout.history
    const renderGroup = (group: CompactGroup) => {
      const revealed = compact.revealGroup === group.key
      const readingState = compact.groupChoices?.get(group.key)
      const sourceKey = () => readingState?.sourceKey ??
        (group.items.some((item) => item.key === group.key) ? group.key : group.items[0].key)
      return (
        <React.Suspense key={group.key} fallback={null}>
          <CompactToolGroup
            group={group}
            messages={sourceMessages}
            assistantReplayContent={compact.assistantReplayContent}
            threadId={threadId}
            toolStates={toolCallStates}
            toolResults={toolResults}
            expanded={revealed || Boolean(readingState?.expanded)}
            readingState={readingState}
            onDetailsChange={(openDetails) => {
              compact.onDisclosure?.(message.id, openDetails.size > (readingState?.openDetails.size ?? 0), group.key)
              compact.reading.setGroupDetails(group.key, sourceKey(), openDetails)
            }}
            onExpandedChange={(open, openDetails) => {
              const opening = group.items.length === 1 ? openDetails.has(group.items[0].key) : open
              compact.onDisclosure?.(message.id, opening, group.key)
              compact.reading.setGroupOpen(group.key, sourceKey(), open, openDetails)
              if (revealed && !open) compact.dismissSearchGroup?.()
            }}
            revealKey={revealed ? compact.revealCall : undefined}
            searchLocation={revealed && !compact.search?.expandHistoryOnly ? compact.search?.location : undefined}
            revealVersion={revealed ? compact.search?.navigationVersion : undefined}
          />
        </React.Suspense>
      )
    }
    const slots = new Map<number, React.ReactNode>()
    const toolOrder = layout.afterBody.map(block => {
      if (block.kind === "original") return block.slot
      const slot = block.items[0].slot
      slots.set(slot, renderGroup(block))
      return slot
    })
    compactBubble = {
      renderWorkflowContext: compact.renderWorkflowContext,
      finalBody: layout.finalBody,
      beforeContent: history || layout.beforeBody.length ? (
        <>
          {history && (
            <React.Suspense fallback={null}>
              <CompactWorkedHeader
                expanded={history.open}
                durationMs={history.durationMs}
                interrupted={history.interrupted}
                onToggle={history.collapsible ? () => {
                  compact.onDisclosure?.(message.id, !history.open)
                  compact.toggleHistory?.(history.key, !history.open, message.id)
                } : undefined}
              />
            </React.Suspense>
          )}
          {layout.beforeBody.map(renderGroup)}
        </>
      ) : undefined,
      hideBody: !layout.showBody,
      hideReasoning: layout.hideReasoning,
      hideAssistantHead: !layout.preserveAssistantHead,
      tools: toolOrder.length ? slots : "hide",
      toolOrder
    }
  }
  const bubble = (
    <MessageBubble
      compact={compactBubble}
      rememberMarkdownExpansion={Boolean(compact)}
      fileCard={message.role === "assistant" ? fileCard : undefined}
      messageGeneration={messageGeneration}
      messageRevision={messageRevision}
      searchLocation={message.role === "assistant" && searchLocation?.kind === "body"
        ? searchLocation : undefined}
      message={message}
      previousMessage={previousMessage}
      isStreaming={isLastMessage && isLoading}
      showAssistantMeta={showAssistantMeta}
      toolResults={toolResults}
      toolCallStates={toolCallStates}
      pendingApprovalToolCallKeys={pendingApprovalToolCallKeys}
      pendingApproval={pendingApproval}
      autoApproveGitPush={autoApproveGitPush}
      onApprovalDecision={onApprovalDecision}
      onEditUserMessage={onEditUserMessage}
      onSetGoalFromMessage={onSetGoalFromMessage}
      onForkFromMessage={onForkFromMessage}
      forkingMessageId={forkingMessageId}
      threadId={threadId}
      isLoading={isLoading}
      hasUserAfterHead={hasUserAfterHead}
      assistantDurationMs={assistantDurationMs}
      userSendTimeLabel={userSendTimeLabel}
    />
  )
  return (
    <div
      ref={combinedRef}
      data-chat-message-row=""
      className={compact?.startsFlowBlock ? "pt-1" : undefined}
      data-chat-message-id={message.id}
      data-message-role={message.role}
    >
      {dateSeparator && <time className="bot-message-date">{dateSeparator}</time>}
      {presentation === "bot" ? (
        <BotMessageEntrance
          key={message.id}
          id={message.id}
          entering={entering}
          active={botMessageHasEntranceBody(message)}
          onEntered={onEntered}
        >
          {message.role === "user" && userHeading?.(message.id,
            !dateSeparator && previousMessage?.role === "user" ? previousMessage.id : undefined)}
          {bubble}
        </BotMessageEntrance>
      ) : (
        bubble
      )}
      {message.role !== "assistant" && fileCard}
      {(message.role !== "assistant" || searchLocation?.kind !== "body") &&
        <ChatSearchContext location={searchLocation} />}
      {hookLogBucket && hookLogBucket.entries.length > 0 && (
        <div className="mt-1 ml-12">
          <HookLogChip bucket={hookLogBucket} onClick={handleOpenHookLogBucket} />
        </div>
      )}
    </div>
  )
}

function areCompactLayoutsEqual(previous: CompactMessageLayout, next: CompactMessageLayout): boolean {
  if (previous === next) return true
  if (previous.beforeBody.length || previous.afterBody.length || next.beforeBody.length || next.afterBody.length) {
    return false
  }
  const oldHistory = previous.history
  const history = next.history
  return previous.showBody === next.showBody &&
    previous.hideReasoning === next.hideReasoning && previous.finalBody === next.finalBody &&
    previous.preserveAssistantHead === next.preserveAssistantHead &&
    (oldHistory === history || Boolean(oldHistory && history &&
      oldHistory.key === history.key && oldHistory.headMessageIndex === history.headMessageIndex &&
      oldHistory.open === history.open && oldHistory.collapsible === history.collapsible &&
      oldHistory.durationMs === history.durationMs && oldHistory.interrupted === history.interrupted))
}

function areCompactRowToolInputsEqual(
  layout: CompactMessageLayout,
  previous: ChatMessageRowProps,
  next: ChatMessageRowProps
): boolean {
  const previousChoices = previous.compact?.groupChoices
  const nextChoices = next.compact?.groupChoices
  const sameToolMaps = previous.toolCallStates === next.toolCallStates &&
    previous.toolResults === next.toolResults &&
    previous.pendingApprovalToolCallKeys === next.pendingApprovalToolCallKeys
  if (sameToolMaps && previousChoices === nextChoices) return true

  // A compact row can own tools from several source messages, and a closed work
  // history can render only its header. Compare the blocks this row actually renders.
  const sameBlock = (block: CompactMessageLayout["afterBody"][number]): boolean => {
    if (block.kind === "original") {
      if (sameToolMaps) return true
      const call = next.message.tool_calls?.[block.slot]
      return !call || areToolRenderInputsForKeyEqual(
        getWorkerToolUiKey(next.message.id, call.id, block.slot), previous, next
      )
    }
    return previousChoices?.get(block.key) === nextChoices?.get(block.key) &&
      (sameToolMaps || block.items.every(item =>
        item.slot < 0 || areToolRenderInputsForKeyEqual(item.key, previous, next)
      ))
  }
  return layout.beforeBody.every(sameBlock) && layout.afterBody.every(sameBlock)
}

function areChatMessageRowPropsEqual(
  previous: Readonly<ChatMessageRowProps>,
  next: Readonly<ChatMessageRowProps>
): boolean {
  const prior = previous.compact
  const compact = next.compact
  if (prior !== compact && (!prior || !compact ||
      !areCompactLayoutsEqual(prior.layout, compact.layout) || prior.startsFlowBlock !== compact.startsFlowBlock ||
      prior.messages !== compact.messages ||
      prior.assistantReplayContent !== compact.assistantReplayContent ||
      prior.groupContentVersion !== compact.groupContentVersion ||
      prior.renderWorkflowContext !== compact.renderWorkflowContext ||
      prior.onDisclosure !== compact.onDisclosure || prior.reading !== compact.reading || prior.toggleHistory !== compact.toggleHistory ||
      prior.dismissSearchGroup !== compact.dismissSearchGroup ||
      prior.revealGroup !== compact.revealGroup || prior.revealCall !== compact.revealCall ||
      prior.search !== compact.search)) return false
  return (
    previous.entering === next.entering &&
    previous.onEntered === next.onEntered &&
    previous.messageGeneration === next.messageGeneration &&
    previous.messageRevision === next.messageRevision &&
    areMessageRenderFieldsEqual(previous.message, next.message) &&
    (previous.message === next.message ||
      getAssistantStartTime(previous.message) === getAssistantStartTime(next.message)) &&
    (previous.previousMessage?.role ?? null) === (next.previousMessage?.role ?? null) &&
    (next.message.role !== "user" || previous.previousMessage?.id === next.previousMessage?.id) &&
    previous.isLastMessage === next.isLastMessage &&
    previous.hasUserAfterHead === next.hasUserAfterHead &&
    previous.showAssistantMeta === next.showAssistantMeta &&
    previous.fileSummary === next.fileSummary &&
    (!next.fileSummary || (previous.compactFileSummary === next.compactFileSummary &&
      previous.onFileDisclosure === next.onFileDisclosure && previous.fileReadOnly === next.fileReadOnly &&
      previous.fileBusy === next.fileBusy && previous.fileCardVisible === next.fileCardVisible &&
      previous.refreshFiles === next.refreshFiles)) &&
    previous.hookLogBucket === next.hookLogBucket &&
    previous.contentMessageRefs === next.contentMessageRefs &&
    previous.setMessageRef === next.setMessageRef &&
    previous.isLoading === next.isLoading &&
    previous.pendingApproval === next.pendingApproval &&
    previous.autoApproveGitPush === next.autoApproveGitPush &&
    previous.onApprovalDecision === next.onApprovalDecision &&
    previous.onEditUserMessage === next.onEditUserMessage &&
    previous.onSetGoalFromMessage === next.onSetGoalFromMessage &&
    previous.onForkFromMessage === next.onForkFromMessage &&
    previous.forkingMessageId === next.forkingMessageId &&
    previous.onOpenHookLogBucket === next.onOpenHookLogBucket &&
    previous.threadId === next.threadId &&
    previous.assistantDurationMs === next.assistantDurationMs &&
    previous.userSendTimeLabel === next.userSendTimeLabel &&
    previous.searchLocation === next.searchLocation &&
    (compact
      ? areCompactRowToolInputsEqual(compact.layout, previous, next)
      : areMessageToolRenderInputsEqual(previous.message, previous, next))
  )
}

const ChatMessageRow = React.memo(ChatMessageRowImpl, areChatMessageRowPropsEqual)

// Virtuoso measures item boxes, excluding margins. Put spacing inside each measured item;
// space-y-* on the list makes the DOM taller than the virtual offsets and causes scroll jumps.
// flow-root 同时阻止系统通知等子元素的顶部 margin 穿透 item，确保混合消息也能完整测量。
const VirtuosoMessageListWrapper = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<"div">
>(({ className, style, children, ...props }, ref) => (
  <div
    ref={ref}
    className={["[&>[data-item-index]]:flow-root [&>[data-item-index]]:pb-4", className]
      .filter(Boolean)
      .join(" ")}
    style={style}
    {...props}
  >
    {children}
  </div>
))
VirtuosoMessageListWrapper.displayName = "VirtuosoMessageListWrapper"

interface ChatVirtualListContext {
  header: React.ReactNode
  footer: React.ReactNode
  anchorUpwardResize: true
  viewportVisible: boolean
}

function ChatVirtualListHeader({
  context
}: {
  context?: ChatVirtualListContext
}): React.JSX.Element {
  return <>{context?.header}</>
}

function ChatVirtualListFooter({
  context
}: {
  context?: ChatVirtualListContext
}): React.JSX.Element {
  return <>{context?.footer}</>
}

const chatVirtualListComponents = {
  Header: ChatVirtualListHeader,
  List: VirtuosoMessageListWrapper,
  Footer: ChatVirtualListFooter
}

export const ChatMessageVirtualList = React.memo(function ChatMessageVirtualList({
  turnFileMode,
  turnFileBusy = false,
  turnFilePassiveRun = false,
  turnFileAwaitingSidePrompt = false,
  turnFileHistoryGapIndex,
  historyReady = true,
  mountWhenEmpty = false,
  canAnimateMessages = true,
  messageAttempts,
  messages,
  compactionAnchors,
  assistantReplayContent,
  visibleMessageIndexes,
  compactProjection,
  workflowCards,
  completedWorkflowCards,
  archivedWorkflowCards,
  completedWorkflowTailStart = 0,
  renderWorkflowContext,
  onOpenWorkflowDetails,
  liveWorkflowAnchor,
  liveWorkflowRunId,
  compactReading,
  compactViews,
  businessIndexById,
  compactSearchCall,
  compactSearchGroup,
  onDismissCompactSearchGroup,
  onCompactDisclosure,
  onToggleToolHistory,
  onCompactFileAnchors,
  lastUserMessageIndex,
  contentVersion,
  historyHasMore,
  historyPageLoading,
  historyRemainingCount,
  onLoadEarlierHistoryPage,
  historyGapBeforeMessageId,
  showReleasedHistoryAtEnd,
  canLoadReleasedHistory,
  onLoadReleasedHistoryWindow,
  onRestoreLatestHistoryWindow,
  hookLoggingEnabled,
  hookLogBucketByTurnId,
  detachedHookLogBuckets,
  contentMessageRefs,
  setMessageRef,
  isLoading,
  toolResults,
  toolCallStates,
  pendingApprovalToolCallKeys,
  pendingApproval,
  autoApproveGitPush,
  onApprovalDecision,
  onEditUserMessage,
  onSetGoalFromMessage,
  onForkFromMessage,
  forkingMessageId,
  onOpenHookLogBucket,
  threadId,
  assistantDurationMsById,
  userSendTimeLabelById,
  searchReveal,
  customScrollParent,
  viewportVisible = true,
  virtuosoRef,
  navigatorVirtualRangeRef,
  initialTopMostItemIndex,
  historyWindowRevision,
  onInitialVirtualItemsRendered,
  onContentHeightChanged,
  onAtBottomStateChange,
  footer
}: ChatMessageVirtualListProps): React.JSX.Element | null {
  const presentation = useContext(ChatPresentationContext)
  const renderedIndexes = compactProjection?.visibleMessageIndexes ?? visibleMessageIndexes
  const compactionRows = useMemo(() => new Set(compactionAnchors?.map(id =>
    compactProjection?.ownerByMessageId.get(id) ?? id
  )), [compactProjection, compactionAnchors])
  const compactActive = Boolean(compactProjection)
  const reading = useMemo(
    () => compactActive ? compactReading ?? new CompactToolReadingStore() : undefined,
    [compactActive, compactReading, threadId]
  )
  const readCompactGroupChoices = reading?.readGroups ?? readWithoutCompactReading
  const compactGroupChoices = useSyncExternalStore(
    reading?.subscribe ?? subscribeWithoutCompactReading,
    readCompactGroupChoices,
    readCompactGroupChoices
  )
  const entranceIds = useMemo(
    () =>
      presentation === "bot"
        ? visibleMessageIndexes.flatMap((index) => {
            const message = messages[index]
            return message && (message.role === "user" || message.role === "assistant")
              ? [message.id]
              : []
          })
        : [],
    [presentation, visibleMessageIndexes, messages]
  )
  const { entering: enteringMessages, retire: retireMessage } = useBotMessageEntrances(
    presentation === "bot" ? threadId : null,
    entranceIds,
    presentation === "bot" && historyReady && canAnimateMessages
  )
  const shouldVirtualize = shouldVirtualizeChatMessageList(renderedIndexes.length, mountWhenEmpty)
  const reasoningExpansion = useMemo<{
    threadId: string
    choices: NonNullable<React.ContextType<typeof ReasoningExpansionContext>>
  }>(() => ({ threadId, choices: new ReasoningExpansionStore() }), [threadId])
  useLayoutEffect(
    () =>
      subscribeToMessageDiscard(threadId, (messageIds, revision) =>
        reasoningExpansion.choices.discardMessages(threadId, messageIds, revision)
      ),
    [reasoningExpansion, threadId]
  )
  const initialVirtualItemsRenderedThreadRef = useRef<string | null>(null)
  const [detachedHookLogOffsetFromTail, setDetachedHookLogOffsetFromTail] = useState(0)

  useEffect(() => {
    if (shouldVirtualize && customScrollParent) return
    initialVirtualItemsRenderedThreadRef.current = null
  }, [customScrollParent, shouldVirtualize])

  const resolvedInitialTopMostItemIndex = useMemo(
    () =>
      resolveChatMessageVirtualInitialLocation(
        initialTopMostItemIndex,
        renderedIndexes.length
      ),
    [initialTopMostItemIndex, renderedIndexes.length]
  )

  const handleVirtualRangeChanged = useCallback(
    (range: ListRange): void => {
      navigatorVirtualRangeRef.current = resolveChatScrollVirtualRangeSnapshot(
        messages,
        renderedIndexes,
        range
      )
    },
    [messages, navigatorVirtualRangeRef, renderedIndexes]
  )

  const handleItemsRendered = (): void => {
    if (!renderedIndexes.length || initialVirtualItemsRenderedThreadRef.current === threadId) return
    initialVirtualItemsRenderedThreadRef.current = threadId
    onInitialVirtualItemsRendered()
  }

  const releasedHistory = useMemo(() => (
    <div
      data-chat-history-boundary="released-middle"
      className="mb-4 flex flex-col items-center gap-1 rounded-md border border-dashed border-border/70 bg-muted/20 px-3 py-2 text-center text-xs text-muted-foreground"
    >
      <span>为控制内存，中间消息当前未驻留</span>
      <div className="flex flex-wrap items-center justify-center gap-1.5">
        {canLoadReleasedHistory && (
          <button
            type="button"
            onClick={onLoadReleasedHistoryWindow}
            disabled={historyPageLoading}
            className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background px-2.5 py-0.5 text-foreground transition-colors hover:bg-muted disabled:cursor-wait disabled:opacity-60"
          >
            {historyPageLoading && <Loader2 className="size-3 animate-spin" />}
            {historyPageLoading ? "正在读取中间消息" : "继续读取中间消息"}
          </button>
        )}
        <button
          type="button"
          onClick={onRestoreLatestHistoryWindow}
          disabled={historyPageLoading}
          className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background px-2.5 py-0.5 text-foreground transition-colors hover:bg-muted disabled:cursor-wait disabled:opacity-60"
        >
          {historyPageLoading && !canLoadReleasedHistory && <Loader2 className="size-3 animate-spin" />}
          返回最新消息
        </button>
      </div>
    </div>
  ), [canLoadReleasedHistory, historyPageLoading, onLoadReleasedHistoryWindow, onRestoreLatestHistoryWindow])

  const [turnHeaders, setTurnHeaders] = useState<TurnHeaderCache | null>(null)
  const turnHeaderCache = useRef<TurnHeaderCache | null>(null)
  const [sidecarsRecovered, setSidecarsRecovered] = useState(false)
  const [fileRefresh, setFileRefresh] = useState<{ threadId: string; userId: string } | null>(null)
  const lastFileRefresh = useRef<typeof fileRefresh>(null)
  const refreshFiles = useCallback((userId: string) => setFileRefresh({ threadId, userId }), [threadId])
  const historyMessages = useRef(messages)
  useLayoutEffect(() => { historyMessages.current = messages }, [messages])
  const firstMessage = messages[0]
  const firstHistoryId = firstMessage?.id
  // Only send durable IDs accepted by the summary endpoint. An invalid optional
  // page lookup must not reject the batch of visible prompts.
  const leadingMessageId =
    firstMessage?.ordinal !== undefined &&
    firstMessage.role !== "user" &&
    firstMessage.id.length > 0 &&
    firstMessage.id.length <= 512 &&
    !firstMessage.id.includes("\0")
      ? firstMessage.id : undefined
  const lastUserId = messages[lastUserMessageIndex]?.id
  const fileTurnInProgress = isLoading || turnFileBusy
  // A new side-chat prompt enters the transcript after main admits it.
  const tailIncomplete = fileTurnInProgress && (!turnFileAwaitingSidePrompt || turnFilePassiveRun)
  const canLoadLeadingSummary = !tailIncomplete || lastUserId !== undefined
  const activeUserId = tailIncomplete && !turnFilePassiveRun ? lastUserId : undefined
  const turnFilesEnabled = Boolean(
    turnFileMode && typeof window !== "undefined" && window.api?.turnFiles
  )
  if (turnHeaders && (!turnFilesEnabled || !firstHistoryId)) setTurnHeaders(null)
  type CompletedTail = { threadId: string; anchor: CompletedTurnFileAnchor }
  const [tailOwnership, setTailOwnership] = useState<{
    completedTail?: CompletedTail
    passiveTail?: CompletedTail
  }>({})
  const { completedTail, passiveTail } = tailOwnership
  const priorTail = passiveTail ?? (turnFilePassiveRun ? completedTail : undefined)
  // Once the run settles, an evicted prompt no longer has a card to refresh.
  // Release it so the next passive run can hold its own completed reply.
  const heldTail =
    priorTail?.threadId === threadId &&
    priorTail.anchor.userId !== activeUserId &&
    (turnFilePassiveRun || priorTail.anchor.userId === lastUserId ||
      messages.some(({ id, role }) => role === "user" && id === priorTail.anchor.userId))
      ? priorTail : undefined

  useEffect(() => {
    if (turnFilesEnabled) {
      return window.api.turnFiles.onRecovered?.(() => setSidecarsRecovered(true))
    }
    return undefined
  }, [turnFilesEnabled])

  useEffect(() => {
    if (!turnFilesEnabled || !firstHistoryId) {
      turnHeaderCache.current = null
      return
    }
    const previous = turnHeaderCache.current
    let validCache = previous?.threadId === threadId && previous.sidecarsRecovered === sidecarsRecovered
      ? previous : null
    const previousLeadingId = validCache?.leadingMessageId
    if (
      turnFilePassiveRun && lastUserId && validCache && previousLeadingId &&
      previousLeadingId !== leadingMessageId && heldTail?.anchor.userId !== lastUserId &&
      !validCache.rows.has(lastUserId)
    ) {
      const summary = validCache.rows.get(previousLeadingId)
      if (summary && !summary.notificationBoundary && (summary.anchorUserId ?? summary.turnId) === lastUserId) {
        // Pagination exposed the passive run's prompt before we knew its cutoff.
        // Invalidate now so a pending lookup or hidden viewport can't retain it.
        const rows = new Map(validCache.rows)
        rows.delete(previousLeadingId)
        validCache = publish(rows)
      }
    }
    // Keep measured rows in a hidden side chat and wait to read until it returns.
    if (!viewportVisible) {
      // A run can finish while hidden. Discard its leading summary so the next
      // visible lookup picks up the settled notification boundary or file count.
      if (leadingMessageId && !canLoadLeadingSummary && validCache?.rows.has(leadingMessageId)) {
        const rows = new Map(validCache.rows)
        rows.delete(leadingMessageId)
        publish(rows)
      }
      return
    }
    const cached = turnHeadersForWindow(validCache, leadingMessageId)
    let current = true
    const refreshUserId = fileRefresh !== lastFileRefresh.current && fileRefresh?.threadId === threadId
      ? fileRefresh.userId : undefined
    // Read the durable cutoff once the passive run has settled.
    const passiveUserId = turnFilePassiveRun ? undefined : heldTail?.anchor.userId
    const rows = new Map<string, TurnFileSummary | null>()
    const pending: string[] = []
    function queueSummary(id: string) {
      const summary = cached?.get(id)
      if (id === activeUserId && !summary?.notificationBoundary) return
      if (summary !== undefined) rows.set(id, summary)
      const refreshId = summary?.anchorUserId ?? summary?.turnId ?? id
      if (summary === undefined || refreshId === refreshUserId ||
        (id === passiveUserId && !summary?.notificationBoundary)) pending.push(id)
    }
    // A page boundary is for display only; it never owns an active or passive run.
    if (leadingMessageId && canLoadLeadingSummary) queueSummary(leadingMessageId)
    for (const { id, role } of historyMessages.current) {
      if (role === "user") queueSummary(id)
    }
    function publish(rows: TurnHeaderCache["rows"]) {
      const cache = { threadId, sidecarsRecovered, leadingMessageId, rows }
      turnHeaderCache.current = cache
      for (const summary of rows.values()) {
        if (summary) {
          setTurnHeaders(cache)
          return cache
        }
      }
      // Pure conversation history only needs the negative cache, never a second list render.
      setTurnHeaders(null)
      return cache
    }
    // If work resumed on a previously cached prompt, invalidate its result before later guides arrive.
    if (activeUserId && cached?.has(activeUserId)) publish(new Map(rows))
    async function load() {
      for (let offset = 0; current && offset < pending.length; offset += 256) {
        const ids = pending.slice(offset, offset + 256)
        const batch = leadingMessageId && ids[0] === leadingMessageId
          ? await window.api.turnFiles.summaries(threadId, ids.slice(1), leadingMessageId)
          : await window.api.turnFiles.summaries(threadId, ids)
        for (const id of ids) {
          if (!turnFilePassiveRun || id !== lastUserId || rows.has(id)) rows.set(id, null)
        }
        for (const row of batch) {
          const id = row.leadingMessageId ?? row.anchorUserId ?? row.turnId
          // A cold view may query before the hidden input has its durable
          // ordinal. Read again at settlement so its reply cannot own the card.
          if (!turnFilePassiveRun || id !== lastUserId || row.notificationBoundary ||
            id === heldTail?.anchor.userId) rows.set(id, row)
        }
      }
      if (current) {
        if (passiveUserId && pending.includes(passiveUserId)) {
          setTailOwnership((previous) => previous.passiveTail === heldTail
            ? { completedTail: previous.completedTail } : previous)
        }
        lastFileRefresh.current = fileRefresh
        publish(rows)
      }
    }
    void load().catch(() => { if (current) publish(rows) })
    return () => { current = false }
  }, [threadId, turnFilesEnabled, firstHistoryId, leadingMessageId, canLoadLeadingSummary, lastUserId, activeUserId, historyWindowRevision,
    fileRefresh, turnFilePassiveRun, heldTail, sidecarsRecovered, viewportVisible])

  const turnSummaries = useMemo(
    () => turnFileMode && turnHeaders?.threadId === threadId
      ? turnHeadersForWindow(turnHeaders, leadingMessageId) : undefined,
    [turnFileMode, turnHeaders, threadId, leadingMessageId]
  )
  const turnFileAnchors = useMemo(() => {
    if (!turnSummaries) return undefined
    return resolveTurnFileAnchors(
      messages,
      visibleMessageIndexes,
      turnFileHistoryGapIndex,
      tailIncomplete || Boolean(showReleasedHistoryAtEnd),
      turnSummaries,
      heldTail?.anchor
    )
  }, [
    turnSummaries,
    messages,
    visibleMessageIndexes,
    turnFileHistoryGapIndex,
    tailIncomplete,
    showReleasedHistoryAtEnd,
    heldTail
  ])

  useLayoutEffect(() => {
    if (!onCompactFileAnchors) return
    const anchors = new Map<string, boolean>()
    turnFileAnchors?.forEach((turn, index) => {
      const summary = turnSummaries?.get(turn)
      const id = messages[index]?.id
      if (summary && id) anchors.set(id, Boolean(summary.notificationBoundary) || id === heldTail?.anchor.messageId)
    })
    onCompactFileAnchors(anchors)
  }, [messages, onCompactFileAnchors, turnFileAnchors, turnSummaries, heldTail])

  const completedMessageId = useMemo(() => {
    if (tailIncomplete || !lastUserId || !turnSummaries?.get(lastUserId)) return undefined
    for (let index = messages.length - 1; index >= lastUserMessageIndex; index -= 1) {
      if (turnFileAnchors?.get(index) === lastUserId) return messages[index]?.id
    }
    return undefined
  }, [turnSummaries, tailIncomplete, lastUserId, lastUserMessageIndex, turnFileAnchors, messages])

  // Remember the last rendered completed turn and keep it stable through the
  // passive stream and the first durable lookup. A foreground resume still
  // invalidates a card for the user message it actually owns.
  const nextPassiveTail = turnFilesEnabled && heldTail &&
    !turnSummaries?.get(heldTail.anchor.userId)?.notificationBoundary ? heldTail : undefined
  const nextCompletedTail = !turnFilesEnabled ? undefined
    : turnFilePassiveRun ? heldTail
    : completedMessageId && lastUserId
      ? (completedTail?.threadId === threadId &&
        completedTail.anchor.userId === lastUserId &&
        completedTail.anchor.messageId === completedMessageId
        ? completedTail : { threadId, anchor: { userId: lastUserId, messageId: completedMessageId } })
      : undefined
  if (completedTail !== nextCompletedTail || passiveTail !== nextPassiveTail) {
    setTailOwnership({ completedTail: nextCompletedTail, passiveTail: nextPassiveTail })
  }

  const renderMessage = useCallback(
    (renderedIndex: number, messageIndex: number): React.JSX.Element | null => {
      const row = messages[messageIndex]
      if (!row) return null
      const WorkflowCompactCard = compactViews?.WorkflowCompactCard
      const content = assistantReplayContent?.get(row.id)
      const message = content === undefined ? row : { ...row, content }
      const visibleIndex = businessIndexById?.get(message.id) ?? renderedIndex
      const layout = compactProjection?.rows.get(messageIndex)
      // Virtual items already contribute 16px. Only the outer flow boundary needs 4px more.
      const previousRendered = renderedIndexes[renderedIndex - 1]
      const previousLayout = layout && compactProjection?.rows.get(previousRendered)
      const startsFlowBlock = Boolean(layout && renderedIndex > 0 && (
        layout.history || (layout.finalBody && !layout.beforeBody.length) ||
        (previousLayout?.finalBody && !previousLayout.afterBody.length) ||
        messages[previousRendered]?.role === "user"
      ))
      const ownsSearchGroup =
        compactSearchGroup !== undefined &&
        compactProjection?.ownerByGroupKey.get(compactSearchGroup) === messageIndex
      const startsAfterReleasedHistory = message.id === historyGapBeforeMessageId
      const previousMessageIndex = visibleMessageIndexes[visibleIndex - 1]
      const previousMessage =
        startsAfterReleasedHistory || previousMessageIndex === undefined
          ? null
          : (messages[previousMessageIndex] ?? null)
      const nextMessageIndex = layout ? renderedIndexes[renderedIndex + 1] : visibleMessageIndexes[visibleIndex + 1]
      const nextMessage =
        nextMessageIndex === undefined ? null : (messages[nextMessageIndex] ?? null)
      const hookLogBucket =
        hookLoggingEnabled && message.role === "user"
          ? hookLogBucketByTurnId.get(message.id)
          : undefined

      const turnId = turnFileAnchors?.get(layout?.fileSummarySourceIndex ?? messageIndex)
      const fileSummary = turnId ? turnSummaries?.get(turnId) ?? undefined : undefined
      return (
        <>
          {startsAfterReleasedHistory && releasedHistory}
          <ChatMessageRow
            compact={
              layout && compactViews && reading ? {
                renderWorkflowContext: message.tool_calls?.some(call => call.name === "workflow") ? renderWorkflowContext : undefined,
                views: compactViews,
                layout,
                startsFlowBlock,
                messages: layout.beforeBody.length || layout.afterBody.length
                  ? messages : emptyCompactSourceMessages,
                assistantReplayContent,
                groupContentVersion: compactProjection?.groupContentVersions.get(messageIndex),
                onDisclosure: onCompactDisclosure,
                toggleHistory: onToggleToolHistory,
                groupChoices: compactGroupChoices,
                reading,
                dismissSearchGroup: ownsSearchGroup ? onDismissCompactSearchGroup : undefined,
                revealGroup: ownsSearchGroup ? compactSearchGroup : undefined,
                revealCall: ownsSearchGroup ? compactSearchCall : undefined,
                search: ownsSearchGroup ? searchReveal ?? undefined : undefined
              } : undefined
            }
            entering={enteringMessages.has(message.id)}
            onEntered={retireMessage}
            messageGeneration={messageAttempts?.generations.get(message.id) ?? 0}
            messageRevision={messageAttempts?.revision ?? 0}
            searchLocation={
              !compactSearchGroup && !searchReveal?.expandHistoryOnly && searchReveal?.messageId === message.id
                ? searchReveal.location : undefined
            }
            message={message}
            previousMessage={previousMessage}
            isLastMessage={visibleIndex === visibleMessageIndexes.length - 1}
            hasUserAfterHead={messageIndex < lastUserMessageIndex}
            showAssistantMeta={
              Boolean(fileSummary) || message.role !== "assistant" || nextMessage?.role !== "assistant"
            }
            fileSummary={fileSummary}
            compactFileSummary={Boolean(compactProjection)}
            onFileDisclosure={onCompactDisclosure}
            fileReadOnly={turnFileMode !== "editable"}
            fileBusy={fileTurnInProgress}
            fileCardVisible={viewportVisible}
            refreshFiles={refreshFiles}
            hookLogBucket={hookLogBucket}
            contentMessageRefs={contentMessageRefs}
            setMessageRef={setMessageRef}
            isLoading={isLoading}
            toolResults={toolResults}
            toolCallStates={toolCallStates}
            pendingApprovalToolCallKeys={pendingApprovalToolCallKeys}
            pendingApproval={pendingApproval}
            autoApproveGitPush={autoApproveGitPush}
            onApprovalDecision={onApprovalDecision}
            onEditUserMessage={onEditUserMessage}
            onSetGoalFromMessage={onSetGoalFromMessage}
            onForkFromMessage={onForkFromMessage}
            forkingMessageId={forkingMessageId}
            onOpenHookLogBucket={onOpenHookLogBucket}
            threadId={threadId}
            assistantDurationMs={assistantDurationMsById.get(message.id)}
            userSendTimeLabel={userSendTimeLabelById.get(message.id) ?? null}
          />
          {WorkflowCompactCard && onOpenWorkflowDetails && workflowCards?.get(messageIndex)?.map((launch) => (
            <WorkflowCompactCard
              key={launch.runId}
              threadId={threadId}
              runId={launch.runId}
              name={launch.name}
              completedCard={messageIndex < completedWorkflowTailStart || launch.superseded || liveWorkflowRunId === launch.runId
                ? undefined : completedWorkflowCards?.get(launch.runId)}
              completedCards={messageIndex >= completedWorkflowTailStart && !launch.superseded ? completedWorkflowCards : undefined}
              archivedCard={launch.archiveAttempt && !launch.superseded && messageIndex >= completedWorkflowTailStart &&
                liveWorkflowRunId !== launch.runId ? archivedWorkflowCards?.get(launch.runId) : undefined}
              callKey={launch.callKey}
              superseded={launch.superseded}
              ended={launch.ended}
              live={liveWorkflowAnchor === messageIndex && liveWorkflowRunId === launch.runId}
              onOpen={onOpenWorkflowDetails}
            />
          ))}
          {(compactionRows.has(messageIndex) || compactionRows.has(message.id)) && <ContextCompactionMarker />}
        </>
      )
    },
    [
      businessIndexById, compactProjection, compactViews, compactSearchGroup, compactSearchCall, compactGroupChoices,
      compactionRows,
      renderedIndexes,
      onCompactDisclosure, onDismissCompactSearchGroup, onToggleToolHistory, reading,
      turnFileMode,
      fileTurnInProgress,
      viewportVisible,
      turnFileAnchors,
      turnSummaries,
      refreshFiles,
      assistantDurationMsById,
      assistantReplayContent,
      autoApproveGitPush,
      contentMessageRefs,
      contentVersion,
      enteringMessages,
      forkingMessageId,
      historyGapBeforeMessageId,
      hookLogBucketByTurnId,
      hookLoggingEnabled,
      isLoading,
      lastUserMessageIndex,
      liveWorkflowAnchor,
      liveWorkflowRunId,
      onOpenWorkflowDetails,
      workflowCards,
      completedWorkflowCards, archivedWorkflowCards,
      completedWorkflowTailStart,
      renderWorkflowContext,
      messages,
      messageAttempts,
      onApprovalDecision,
      onEditUserMessage,
      onForkFromMessage,
      onOpenHookLogBucket,
      onSetGoalFromMessage,
      pendingApproval,
      pendingApprovalToolCallKeys,
      retireMessage,
      releasedHistory,
      setMessageRef,
      threadId,
      toolCallStates,
      toolResults,
      userSendTimeLabelById,
      searchReveal,
      visibleMessageIndexes
    ]
  )

  const detachedHookLogEnd = Math.max(
    0,
    detachedHookLogBuckets.length - detachedHookLogOffsetFromTail
  )
  const detachedHookLogStart = Math.max(0, detachedHookLogEnd - DETACHED_HOOK_LOG_WINDOW_SIZE)
  const renderedDetachedHookLogBuckets = detachedHookLogBuckets.slice(
    detachedHookLogStart,
    detachedHookLogEnd
  )
  const historyHeader = historyHasMore ? (
    <button
      type="button"
      data-chat-history-boundary="older"
      onClick={onLoadEarlierHistoryPage}
      disabled={historyPageLoading}
      className="mx-auto mb-4 flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/30 px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-wait disabled:opacity-60"
    >
      {historyPageLoading && <Loader2 className="size-3 animate-spin" />}
      {historyPageLoading
        ? "正在加载更早消息"
        : `加载更早的 ${Math.max(1, Math.min(500, historyRemainingCount))} 条消息`}
    </button>
  ) : null
  const footerContent = (
    <>
      {showReleasedHistoryAtEnd && releasedHistory}
      {hookLoggingEnabled && detachedHookLogBuckets.length > 0 ? (
        <div className="mt-1 space-y-2 pt-4">
          <div className="flex flex-wrap justify-start gap-2">
            {renderedDetachedHookLogBuckets.map((bucket) => (
              <HookLogChip
                key={bucket.turnId}
                bucket={bucket}
                onClick={() => onOpenHookLogBucket(bucket.turnId)}
              />
            ))}
          </div>
          <div className="flex justify-center gap-2 text-xs text-muted-foreground">
            {detachedHookLogStart > 0 && (
              <button
                type="button"
                onClick={() =>
                  setDetachedHookLogOffsetFromTail((offset) =>
                    Math.min(detachedHookLogBuckets.length, offset + DETACHED_HOOK_LOG_WINDOW_SIZE)
                  )
                }
                className="rounded-full border border-border/70 px-2 py-0.5 hover:bg-muted"
              >
                更早的 Hook 日志
              </button>
            )}
            {detachedHookLogOffsetFromTail > 0 && (
              <button
                type="button"
                onClick={() =>
                  setDetachedHookLogOffsetFromTail((offset) =>
                    Math.max(0, offset - DETACHED_HOOK_LOG_WINDOW_SIZE)
                  )
                }
                className="rounded-full border border-border/70 px-2 py-0.5 hover:bg-muted"
              >
                更新的 Hook 日志
              </button>
            )}
          </div>
        </div>
      ) : null}
      {footer}
    </>
  )

  useEffect(() => {
    if (shouldVirtualize || !customScrollParent) return
    const content = customScrollParent.firstElementChild
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onContentHeightChanged)
    if (content) resizeObserver?.observe(content)
    return () => resizeObserver?.disconnect()
  }, [customScrollParent, onContentHeightChanged, shouldVirtualize])

  if (!shouldVirtualize || !customScrollParent) {
    // The scroll parent arrives in the container's first layout effect. Mounting rows here
    // would parse every Markdown bubble before paint, then remount them inside Virtuoso.
    // Keep the initial commit cheap for cached threads as well as cold history loads.
    return (
      <VirtuosoMessageListWrapper>
        {historyHeader}
        {footerContent}
      </VirtuosoMessageListWrapper>
    )
  }

  return (
    <ReasoningExpansionContext.Provider value={reasoningExpansion.choices}>
      <Virtuoso<number, ChatVirtualListContext>
        key={`${threadId}:${historyWindowRevision}`}
        ref={virtuosoRef}
        data={renderedIndexes}
        customScrollParent={customScrollParent}
        initialTopMostItemIndex={resolvedInitialTopMostItemIndex}
        // A compact disclosure changes the measured list height. Flex bottom alignment
        // would put the temporary difference above the clicked row.
        alignToBottom={!compactProjection}
        atBottomThreshold={32}
        followOutput={false}
        atBottomStateChange={onAtBottomStateChange}
        defaultItemHeight={112}
        increaseViewportBy={{ top: 600, bottom: 900 }}
        computeItemKey={(_index, messageIndex) => {
          const message = messages[messageIndex]
          return message ? `${message.role}:${message.id}` : messageIndex
        }}
        itemsRendered={handleItemsRendered}
        rangeChanged={handleVirtualRangeChanged}
        totalListHeightChanged={onContentHeightChanged}
        context={{ header: historyHeader, footer: footerContent, anchorUpwardResize: true, viewportVisible }}
        components={chatVirtualListComponents}
        itemContent={(visibleIndex, messageIndex) => renderMessage(visibleIndex, messageIndex)}
      />
    </ReasoningExpansionContext.Provider>
  )
})
