import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const virtuosoProbe = vi.hoisted(() => ({
  latestProps: null as Record<string, unknown> | null,
  renderCount: 0
}))

vi.mock("react-virtuoso", () => ({
  Virtuoso: (props: Record<string, unknown>) => {
    virtuosoProbe.latestProps = props
    virtuosoProbe.renderCount += 1
    return null
  }
}))

vi.mock("lucide-react", () => ({
  ChevronDown: () => null,
  Loader2: () => null
}))

vi.mock("./HookLogViews", () => ({
  HookLogChip: () => null
}))

vi.mock("./MessageBubble", () => ({
  MessageBubble: ({ compact }: { compact?: { beforeContent?: React.ReactNode } }) =>
    compact?.beforeContent ?? null
}))

import {
  ChatMessageVirtualList,
  type ChatMessageVirtualListProps
} from "./ChatMessageVirtualList"
import { ChatScrollToBottomButton } from "./ChatScrollToBottomButton"
import {
  compactSearchDismissalScope,
  createCompactToolProjector,
  setCompactHistoryOpen,
  type CompactMessageLayout,
  type CompactSearchDismissal
} from "@/lib/compact-tool-projection"
import { getWorkerToolUiKey } from "@/lib/worker-tool-result-key"
import type { ChatSearchReveal } from "../../../../shared/chat-search-types"
import {
  createChatScrollState,
  isChatScrollDetached,
  shouldFollowChatOutput,
  transitionChatScroll,
  type ChatScrollEffect,
  type ChatScrollEvent,
  type ChatScrollState
} from "../../../../shared/chat-scroll-controller"

interface CapturedVirtuosoProps {
  data: readonly number[]
  itemContent: (visibleIndex: number, messageIndex: number) => React.ReactElement<{
    children: React.ReactNode
  }>
  alignToBottom: boolean
  followOutput: false
  initialTopMostItemIndex?: {
    index: number | "LAST"
    align?: "start" | "center" | "end"
    behavior?: "auto" | "smooth"
  }
  itemsRendered: () => void
  atBottomStateChange: (atBottom: boolean) => void
  totalListHeightChanged: () => void
}

class ChatScrollRuntimeHarness {
  state: ChatScrollState = createChatScrollState("thread-runtime")
  readonly scrollCommands: ChatScrollEffect[] = []

  dispatch(event: ChatScrollEvent): void {
    const transition = transitionChatScroll(this.state, event)
    this.state = transition.state
    this.scrollCommands.push(...transition.effects)
  }

  dataReady(messageCount: number): void {
    this.dispatch({ type: "DATA_READY", messageCount })
  }

  contentHeightChanged(): void {
    if (!shouldFollowChatOutput(this.state)) return
    this.dispatch({ type: "CONTENT_GROWN", generation: this.state.generation })
  }

  atBottomStateChanged(atBottom: boolean): void {
    // Mirrors ChatContainer: Virtuoso's transient false notification is observational only.
    if (atBottom && !isChatScrollDetached(this.state)) {
      this.dispatch({ type: "BOTTOM_CONFIRMED" })
    }
  }

  returnToBottom(): void {
    this.dispatch({ type: "RETURN_TO_BOTTOM" })
  }
}

function makeMessages(messageCount: number): ChatMessageVirtualListProps["messages"] {
  return Array.from({ length: messageCount }, (_, index) => ({
    id: `message-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message body ${index}`
  })) as ChatMessageVirtualListProps["messages"]
}

function makeVirtualListProps(
  messageCount: number,
  runtime: ChatScrollRuntimeHarness
): ChatMessageVirtualListProps {
  const messages = makeMessages(messageCount)
  return {
    messages,
    visibleMessageIndexes: messages.map((_message, index) => index),
    lastUserMessageIndex: messageCount > 0 ? messageCount - 1 : -1,
    contentVersion: 0,
    historyWindowRevision: 0,
    historyHasMore: false,
    historyPageLoading: false,
    historyRemainingCount: 0,
    onLoadEarlierHistoryPage: vi.fn(),
    historyGapBeforeMessageId: null,
    canLoadReleasedHistory: false,
    onLoadReleasedHistoryWindow: vi.fn(),
    onRestoreLatestHistoryWindow: vi.fn(),
    hookLoggingEnabled: false,
    hookLogBucketByTurnId: new Map(),
    detachedHookLogBuckets: [],
    contentMessageRefs: {
      current: new Map()
    } as ChatMessageVirtualListProps["contentMessageRefs"],
    setMessageRef: () => () => undefined,
    isLoading: false,
    toolResults: new Map(),
    toolCallStates: new Map(),
    pendingApprovalToolCallKeys: new Set(),
    pendingApproval: null,
    autoApproveGitPush: false,
    onApprovalDecision: vi.fn(),
    onEditUserMessage: vi.fn(),
    onSetGoalFromMessage: vi.fn(),
    onForkFromMessage: vi.fn(),
    forkingMessageId: null,
    onOpenHookLogBucket: vi.fn(),
    threadId: "thread-runtime",
    assistantDurationMsById: new Map(),
    userSendTimeLabelById: new Map(),
    customScrollParent: {} as HTMLDivElement,
    virtuosoRef: {
      current: null
    } as ChatMessageVirtualListProps["virtuosoRef"],
    navigatorVirtualRangeRef: { current: null },
    initialTopMostItemIndex: { index: "LAST", align: "end", behavior: "auto" },
    onInitialVirtualItemsRendered: () => runtime.dataReady(messageCount),
    onContentHeightChanged: () => runtime.contentHeightChanged(),
    onAtBottomStateChange: (atBottom) => runtime.atBottomStateChanged(atBottom),
    footer: null
  }
}

function renderVirtualList(
  messageCount: number,
  runtime: ChatScrollRuntimeHarness,
  mountWhenEmpty = false
): CapturedVirtuosoProps | null {
  virtuosoProbe.latestProps = null
  renderToStaticMarkup(
    React.createElement(ChatMessageVirtualList, {
      ...makeVirtualListProps(messageCount, runtime),
      mountWhenEmpty
    })
  )
  return virtuosoProbe.latestProps as unknown as CapturedVirtuosoProps | null
}

function clickReturnToBottom(runtime: ChatScrollRuntimeHarness): void {
  const button = ChatScrollToBottomButton({
    visible: true,
    hasUnread: runtime.state.hasUnread,
    unreadCount: runtime.state.unreadCount,
    onScrollToBottom: () => runtime.returnToBottom()
  })
  expect(React.isValidElement(button)).toBe(true)
  const onClick = (button as React.ReactElement<{ onClick: () => void }>).props.onClick
  onClick()
}

function hydrateAndConfirmBottom(runtime: ChatScrollRuntimeHarness): CapturedVirtuosoProps {
  const virtuoso = renderVirtualList(500, runtime)
  expect(virtuoso).not.toBeNull()
  virtuoso?.itemsRendered()
  virtuoso?.atBottomStateChange(true)
  expect(runtime.state.mode).toBe("following")
  return virtuoso as CapturedVirtuosoProps
}

describe("chat scroll render/runtime harness", () => {
  beforeEach(() => {
    virtuosoProbe.latestProps = null
    virtuosoProbe.renderCount = 0
  })

  it("mounts the confirmed empty workbench list without announcing rendered messages", () => {
    const runtime = new ChatScrollRuntimeHarness()
    const virtuoso = renderVirtualList(0, runtime, true)

    expect(virtuoso?.data).toEqual([])
    expect(virtuoso?.followOutput).toBe(false)
    expect(virtuoso?.initialTopMostItemIndex).toBeUndefined()
    virtuoso?.itemsRendered()
    expect(runtime.state).toMatchObject({ mode: "initializing", dataReady: false })
    expect(runtime.scrollCommands).toEqual([])
  })

  it("hydrates 0 to 500 rows at LAST and survives out-of-order layout callbacks", async () => {
    const runtime = new ChatScrollRuntimeHarness()

    expect(renderVirtualList(0, runtime)).toBeNull()
    expect(runtime.state).toMatchObject({ mode: "initializing", dataReady: false })

    await Promise.resolve()
    const virtuoso = renderVirtualList(500, runtime)
    expect(virtuoso).not.toBeNull()
    expect(virtuoso?.data).toHaveLength(500)
    expect(virtuoso?.alignToBottom).toBe(true)
    expect(virtuoso?.followOutput).toBe(false)
    expect(virtuoso?.initialTopMostItemIndex).toEqual({
      index: "LAST",
      align: "end",
      behavior: "auto"
    })

    // Virtuoso can report a transient non-bottom state and a height change before items mount.
    virtuoso?.atBottomStateChange(false)
    virtuoso?.totalListHeightChanged()
    expect(runtime.scrollCommands).toEqual([])

    virtuoso?.itemsRendered()
    expect(runtime.state).toMatchObject({
      mode: "initializing",
      dataReady: true,
      programmaticScrollGuard: true
    })
    expect(runtime.scrollCommands).toEqual([
      { type: "scroll-to-bottom", reason: "initial-position", generation: 0 }
    ])

    virtuoso?.atBottomStateChange(false)
    virtuoso?.totalListHeightChanged()
    expect(runtime.state.mode).toBe("initializing")
    expect(runtime.scrollCommands.at(-1)).toMatchObject({
      type: "scroll-to-bottom",
      reason: "initial-position"
    })

    virtuoso?.atBottomStateChange(true)
    expect(runtime.state).toMatchObject({
      mode: "following",
      programmaticScrollGuard: false
    })
  })

  it("emits no scroll command for 100 append/height events after explicit detach", () => {
    const runtime = new ChatScrollRuntimeHarness()
    const virtuoso = hydrateAndConfirmBottom(runtime)
    runtime.dispatch({ type: "USER_DETACH", source: "user-input" })
    // Virtuoso's resize and viewport-shrink listeners only disable their own tail writes
    // for the literal false. A callback returning false only disables following appended rows.
    expect(virtuoso.followOutput).toBe(false)
    const commandCountAtDetach = runtime.scrollCommands.length

    for (let eventIndex = 0; eventIndex < 100; eventIndex += 1) {
      if (eventIndex % 2 === 0) {
        runtime.dispatch({ type: "CONTENT_APPENDED", unreadMessages: 1 })
      } else {
        virtuoso.totalListHeightChanged()
      }
      virtuoso.atBottomStateChange(false)
    }

    // A late row collapse can make Virtuoso report bottom without user intent. It must not clear
    // the detached state or unread marker.
    virtuoso.atBottomStateChange(true)

    expect(runtime.scrollCommands).toHaveLength(commandCountAtDetach)
    expect(runtime.state).toMatchObject({
      mode: "detached",
      hasUnread: true,
      unreadCount: 50,
      programmaticScrollGuard: false
    })
  })

  it("keeps unread on a failed button scroll and clears it only after confirmation", () => {
    const runtime = new ChatScrollRuntimeHarness()
    const virtuoso = hydrateAndConfirmBottom(runtime)
    runtime.dispatch({ type: "USER_DETACH", source: "user-input" })
    runtime.dispatch({ type: "CONTENT_APPENDED", unreadMessages: 3 })
    const commandCountBeforeClick = runtime.scrollCommands.length

    clickReturnToBottom(runtime)
    expect(runtime.scrollCommands).toHaveLength(commandCountBeforeClick + 1)
    expect(runtime.scrollCommands.at(-1)).toMatchObject({
      type: "scroll-to-bottom",
      reason: "return-to-bottom"
    })
    expect(runtime.state).toMatchObject({
      mode: "following",
      hasUnread: true,
      unreadCount: 3,
      programmaticScrollGuard: true
    })

    virtuoso.atBottomStateChange(false)
    runtime.dispatch({ type: "SCROLL_TO_BOTTOM_FAILED" })
    expect(runtime.state).toMatchObject({
      mode: "detached",
      hasUnread: true,
      unreadCount: 3,
      programmaticScrollGuard: false
    })

    clickReturnToBottom(runtime)
    expect(runtime.state.hasUnread).toBe(true)
    virtuoso.atBottomStateChange(true)
    expect(runtime.state).toMatchObject({
      mode: "following",
      hasUnread: false,
      unreadCount: 0,
      programmaticScrollGuard: false
    })
  })

  it("updates a compact row only for the tool blocks and groups it renders", () => {
    const base = makeVirtualListProps(7, new ChatScrollRuntimeHarness())
    const { messages, visibleMessageIndexes } = base
    for (const [index, name] of [[1, "read_file"], [4, "read_file"], [5, "execute"], [6, "custom_tool"]] as const) {
      messages[index] = {
        ...messages[index],
        role: "assistant",
        content: "",
        tool_calls: [{ id: `tool-${index}`, name, args: {} }]
      }
    }
    messages[2] = { ...messages[2], role: "assistant" }
    messages[3] = { ...messages[3], role: "user" }
    const projection = createCompactToolProjector()({
      enabled: true,
      threadId: base.threadId,
      messages,
      visibleMessageIndexes,
      changedMessages: messages,
      structureVersion: 1,
      isLoading: true
    })!
    renderToStaticMarkup(React.createElement(ChatMessageVirtualList, {
      ...base,
      compactProjection: projection,
      compactViews: { CompactToolGroup: () => null, CompactWorkedHeader: () => null }
    }))
    const virtuoso = virtuosoProbe.latestProps as unknown as CapturedVirtuosoProps
    type RowProps = {
      compact: {
        layout: CompactMessageLayout
        messages: readonly unknown[]
        groupChoices?: ReadonlyMap<string, object>
        revealCall?: string
      }
    }
    function rowAt(sourceIndex: number) {
      const row = virtuoso.itemContent(virtuoso.data.indexOf(sourceIndex), sourceIndex)
      return React.Children.toArray(row.props.children)[0] as React.ReactElement<RowProps> & {
        type: { compare: (previous: RowProps, next: RowProps) => boolean }
      }
    }
    const key = (index: number) => getWorkerToolUiKey(messages[index].id, `tool-${index}`, 0)
    const shell = rowAt(1)
    const answer = rowAt(2)
    const group = rowAt(4)
    const original = rowAt(6)
    const laterTool = { toolResults: new Map([[key(5), { content: "changed" }]]) }
    expect(shell.type.compare(shell.props, { ...shell.props, ...laterTool })).toBe(true)
    expect(answer.type.compare(answer.props, { ...answer.props, ...laterTool })).toBe(true)
    expect(group.type.compare(group.props, { ...group.props, ...laterTool })).toBe(false)
    expect(original.type.compare(original.props, { ...original.props, ...laterTool })).toBe(true)
    const originalApproval = { pendingApprovalToolCallKeys: new Set([key(6)]) }
    expect(original.type.compare(original.props, { ...original.props, ...originalApproval })).toBe(false)

    const groupKey = projection.groupByToolKey.get(key(5))!
    const expanded = (props: RowProps): RowProps => ({
      ...props,
      compact: { ...props.compact, groupChoices: new Map([[groupKey, {}]]) }
    })
    expect(shell.type.compare(shell.props, expanded(shell.props))).toBe(true)
    expect(group.type.compare(group.props, expanded(group.props))).toBe(false)

    const { layout } = shell.props.compact
    const history = layout.history!
    expect(shell.props.compact.messages).toHaveLength(0)
    expect(answer.props.compact.messages).toBe(shell.props.compact.messages)
    expect(group.props.compact.messages).toBe(messages)
    const rebuiltShell = (overrides: Partial<typeof history>): RowProps => ({
      ...shell.props,
      compact: {
        ...shell.props.compact,
        layout: { ...layout, beforeBody: [], afterBody: [], history: { ...history, ...overrides } }
      }
    })
    expect(shell.type.compare(shell.props, rebuiltShell({}))).toBe(true)
    expect(shell.type.compare(shell.props, rebuiltShell({ open: !history.open }))).toBe(false)
    expect(shell.type.compare(shell.props, rebuiltShell({ interrupted: true }))).toBe(false)
    expect(group.type.compare(group.props, {
      ...group.props,
      compact: { ...group.props.compact, messages: [...messages] }
    })).toBe(false)
    expect(group.type.compare(group.props, {
      ...group.props,
      compact: { ...group.props.compact, revealCall: key(5) }
    })).toBe(false)
  })

  it("notifies the scroll owner for manual compact disclosures and preserves the next search reveal", () => {
    const base = makeVirtualListProps(3, new ChatScrollRuntimeHarness())
    const { messages, visibleMessageIndexes } = base
    messages[1] = {
      ...messages[1],
      content: "",
      reasoning: "working",
      tool_calls: [{ id: "read", name: "read_file", args: { path: "needle" } }]
    }
    messages[2] = { ...messages[2], role: "assistant", content: "final answer" }
    const readKey = getWorkerToolUiKey(messages[1].id, "read", 0)
    const project = createCompactToolProjector()
    const disclosureEvents: string[] = []
    let dismissal: CompactSearchDismissal | undefined
    let manuallyOpenHistories: ReadonlySet<string> | undefined

    function render(version?: number) {
      const headers: {
        history?: { expanded: boolean; onToggle?: () => void }
        group?: {
          expanded?: boolean
          onDetailsChange?: (openDetails: ReadonlySet<string>) => void
          onExpandedChange?: (open: boolean, openDetails: ReadonlySet<string>) => void
        }
      } = {}
      const scope = compactSearchDismissalScope(version, dismissal)
      const activelyRevealed = version !== undefined && scope !== "history"
      const search: ChatSearchReveal | null = version !== undefined && !scope ? {
        messageId: messages[1].id,
        navigationVersion: version,
        location: {
          kind: "summary", blockIndex: 0, sourceStart: 0, sourceEnd: 6, revision: "r",
          start: 0, end: 6, segmentOccurrence: 0, context: "needle", contextStart: 0, contextEnd: 6
        }
      } : null
      const projection = project({
        enabled: true,
        threadId: base.threadId,
        messages,
        visibleMessageIndexes,
        changedMessages: messages,
        structureVersion: 1,
        isLoading: false,
        openHistoryKeys: manuallyOpenHistories,
        revealMessageId: activelyRevealed ? messages[1].id : undefined,
        revealToolCallKey: activelyRevealed ? readKey : undefined
      })!
      const historyKey = projection.rows.get(1)!.history!.key
      renderToStaticMarkup(React.createElement(ChatMessageVirtualList, {
        ...base,
        compactProjection: projection,
        compactViews: {
          CompactToolGroup: props => { headers.group = props; return null },
          CompactWorkedHeader: props => { headers.history = props; return null }
        },
        compactSearchCall: search ? readKey : undefined,
        compactSearchGroup: search ? projection.groupByToolKey.get(readKey) : undefined,
        searchReveal: search,
        onDismissCompactSearchGroup: () => {
          if (version !== undefined) dismissal = { version, scope: "group" }
        },
        onCompactDisclosure: () => disclosureEvents.push("disclosure"),
        onToggleToolHistory: (key, open) => {
          disclosureEvents.push(open ? "open history" : "close history")
          manuallyOpenHistories = setCompactHistoryOpen(manuallyOpenHistories, key, open)
          if (!open && activelyRevealed && key === historyKey) {
            dismissal = { version, scope: "history" }
          }
        }
      }))
      const virtuoso = virtuosoProbe.latestProps as unknown as CapturedVirtuosoProps
      expect(virtuoso.alignToBottom).toBe(false)
      renderToStaticMarkup(virtuoso.itemContent(virtuoso.data.indexOf(1), 1))
      return headers
    }

    const firstReveal = render(1)
    expect(firstReveal.history?.expanded).toBe(true)
    expect(firstReveal.group?.expanded).toBe(true)
    expect(render().history?.expanded).toBe(false)
    expect(disclosureEvents).toEqual([])

    firstReveal.group?.onDetailsChange?.(new Set([readKey]))
    expect(disclosureEvents.splice(0)).toEqual(["disclosure"])

    render(2).group?.onExpandedChange?.(false, new Set())
    expect(disclosureEvents.splice(0)).toEqual(["disclosure"])
    const groupClosed = render(2)
    expect(groupClosed.history?.expanded).toBe(true)
    expect(groupClosed.group?.expanded).toBe(false)
    groupClosed.history?.onToggle?.()
    expect(disclosureEvents.splice(0)).toEqual(["disclosure", "close history"])
    expect(render(2).history?.expanded).toBe(false)
    expect(manuallyOpenHistories).toBeUndefined()
    expect(render().history?.expanded).toBe(false)

    const nextReveal = render(3)
    expect(nextReveal.history?.expanded).toBe(true)
    expect(nextReveal.group?.expanded).toBe(true)
    nextReveal.history?.onToggle?.()
    expect(disclosureEvents.splice(0)).toEqual(["disclosure", "close history"])
    const historyClosed = render(3)
    expect(historyClosed.history?.expanded).toBe(false)
    expect(historyClosed.group).toBeUndefined()
    historyClosed.history?.onToggle?.()
    expect(disclosureEvents.splice(0)).toEqual(["disclosure", "open history"])
    expect(render().history?.expanded).toBe(true)
    expect(render(4).group?.expanded).toBe(true)
    expect(render().history?.expanded).toBe(true)
    render(5).history?.onToggle?.()
    expect(render(5).history?.expanded).toBe(false)
    expect(render().history?.expanded).toBe(false)
  })

  it("updates a mixed group's owner when another source message changes in place", () => {
    const base = makeVirtualListProps(4, new ChatScrollRuntimeHarness())
    const { messages, visibleMessageIndexes } = base
    messages[1] = {
      ...messages[1],
      content: "",
      tool_calls: [{ id: "first", name: "read_file", args: { path: "first.ts" } }]
    }
    messages[2] = {
      ...messages[2],
      role: "assistant",
      reasoning: "first thinking frame",
      tool_calls: [
        { id: "workflow", name: "workflow", args: {} },
        { id: "task", name: "task", args: {} }
      ]
    }
    const project = createCompactToolProjector()
    const source = {
      enabled: true,
      threadId: base.threadId,
      messages,
      visibleMessageIndexes,
      structureVersion: 1,
      isLoading: true
    }
    const views = { CompactToolGroup: () => null, CompactWorkedHeader: () => null }
    type Props = { compact: { groupContentVersion?: number } }
    function rowAt(index: number, contentVersion: number) {
      const projection = project({ ...source, contentVersion, changedMessages: [messages[2]] })
      renderToStaticMarkup(React.createElement(ChatMessageVirtualList, {
        ...base,
        contentVersion,
        compactProjection: projection,
        compactViews: views
      }))
      const virtuoso = virtuosoProbe.latestProps as unknown as CapturedVirtuosoProps
      const row = virtuoso.itemContent(virtuoso.data.indexOf(index), index)
      return React.Children.toArray(row.props.children)[0] as React.ReactElement<Props> & {
        type: { compare: (previous: Props, next: Props) => boolean }
      }
    }
    const owner = rowAt(1, 1)
    expect(owner.props.compact.groupContentVersion).toBeUndefined()

    messages[2] = { ...messages[2], content: "more body tokens" }
    expect(rowAt(1, 2).props.compact.groupContentVersion).toBeUndefined()

    messages[2] = { ...messages[2], reasoning: "next thinking frame" }
    const refreshedOwner = rowAt(1, 3)
    expect(refreshedOwner.props.compact.groupContentVersion).toBe(1)
    expect(owner.type.compare(owner.props, {
      ...owner.props,
      compact: { ...owner.props.compact, groupContentVersion: refreshedOwner.props.compact.groupContentVersion }
    })).toBe(false)
    expect(rowAt(2, 3).props.compact.groupContentVersion).toBeUndefined()
  })
})
