/* eslint-disable react-refresh/only-export-components -- standalone browser fixture, not a Fast Refresh module */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { Virtuoso } from "react-virtuoso"
import {
  ChatMessageVirtualList,
  type ChatMessageVirtualListProps
} from "../../src/renderer/src/components/chat/ChatMessageVirtualList"
import { ChatSearchOverlay } from "../../src/renderer/src/components/chat/ChatSearchOverlay"
import { StreamingMarkdown } from "../../src/renderer/src/components/chat/StreamingMarkdown"
import { TurnFilePreview } from "../../src/renderer/src/components/panels/TurnFilePreview"
import { TurnFileCard } from "../../src/renderer/src/components/chat/TurnFileCard"
import { onOpenResourcePreview, type OpenResourcePreviewDetail } from "../../src/renderer/src/lib/resource-preview-events"
import { OverlayDrawer } from "../../src/renderer/src/components/panels/OverlayDrawer"
import type { ChatSearchCorpus } from "../../src/renderer/src/lib/chat-search-matches"
import { createChatSearchPlan } from "../../src/shared/chat-search-plan"
import type { ChatSearchReveal } from "../../src/shared/chat-search-types"
import { createChatSearchIndexer } from "../../src/renderer/src/lib/chat-search-indexer"

type SearchCase = "occurrences" | "folded" | "delayed" | "dense" | "tail" | "inline"
interface Metrics {
  renders: number
  started: number
  beforeParent?: { renders: number; milliseconds: number }
  reveals: boolean[]
}

declare global {
  interface Window {
    chatSearchWorkerUrl: string
    codeHighlightWorkerUrl: string
    chatNavigationMetrics: Metrics
    chatNavigationFixture: {
      mountList(count: number, viewportHeight?: number, initiallyVisible?: boolean): void
      setListVisible?: (visible: boolean) => void
      mountSearch(kind: SearchCase): void
      mountFileLinks(): void
      mountPreviewDrawer(historical: boolean): void
      mountTurnTabs(workspacePath?: string, withDirectory?: boolean, compact?: boolean, withPendingReview?: boolean): void
      hideRow?: () => void
      tick?: () => void
      finishHydration?: () => void
      stressSearch(): Promise<{
        preparationMs: number
        searchMs: number
        inputUnits: number
        maxPacketBytes: number
        matches: number
      }>
    }
  }
}

const noop = (): void => {}
const emptyCorpus: ChatSearchCorpus = {
  stableDocuments: [],
  dynamicDocuments: [],
  dynamicMessageIds: new Set()
}
const durablePage = {
  matches: [
    {
      messageId: "message",
      ordinal: 1,
      role: "assistant" as const,
      createdAt: 1,
      occurrenceCount: 2,
      preview: "needle"
    }
  ],
  beforeOrdinal: null,
  beforeMessageId: null,
  hasMore: false
}
const searchDurable = async (): Promise<typeof durablePage> => durablePage

function SearchFixture({ kind }: { kind: SearchCase }): React.JSX.Element {
  const indexer = useRef<ReturnType<typeof createChatSearchIndexer> | null>(null)
  const searchLocal = useCallback((corpus: ChatSearchCorpus, query: string) => {
    indexer.current ??= createChatSearchIndexer(() => new Worker(window.chatSearchWorkerUrl))
    return indexer.current.search(corpus, query)
  }, [])
  const cancelLocal = useCallback(() => indexer.current?.cancel(), [])
  useEffect(() => () => indexer.current?.dispose(), [])
  const [searchReveal, setSearchReveal] = useState<ChatSearchReveal | null>(null)
  const [visible, setVisible] = useState(kind !== "delayed")
  const [revision, setRevision] = useState(0)
  const [open, setOpen] = useState(true)
  const [scrollParent, setScrollParent] = useState<HTMLDivElement | null>(null)
  const hydrationResolve = useRef<(() => void) | null>(null)
  const text = useMemo(
    () =>
      kind === "dense"
        ? `needle\n\n${"A **formatted** paragraph with `code`.\n\n".repeat(13_100)}`
        : kind === "tail"
          ? `HEAD_TARGET\n\n${"x".repeat(300_000)}\n\nneedle`
          : kind === "inline"
            ? "before alpha **needle** omega after"
            : kind === "folded"
              ? `${"x".repeat(20_000)}\n\nneedle\n\n${"y".repeat(80_000)}`
              : [
                  "needle",
                  ...Array.from({ length: 78 }, (_, index) => `paragraph ${index}`),
                  "needle"
                ].join("\n\n"),
    [kind]
  )
  const corpus = useMemo<ChatSearchCorpus>(
    () => ({
      stableDocuments: [
        {
          messageId: "message",
          text,
          plan: createChatSearchPlan("assistant", text),
          truncated: createChatSearchPlan("assistant", text).truncated,
          durableAuthoritative: true
        }
      ],
      dynamicDocuments: [],
      dynamicMessageIds: new Set()
    }),
    [text]
  )
  const getCorpus = useCallback(
    () => (kind === "delayed" && !visible ? emptyCorpus : corpus),
    [corpus, kind, visible]
  )
  const getViewport = useCallback(() => document.getElementById("viewport"), [])
  const revealDurable = useCallback(
    () =>
      new Promise<void>((resolve) => {
        hydrationResolve.current = resolve
        window.chatNavigationFixture.finishHydration = () => setVisible(true)
      }),
    []
  )

  useLayoutEffect(() => {
    window.chatNavigationFixture.hideRow = () => setVisible(false)
    window.chatNavigationFixture.tick = () => setRevision((value) => value + 1)
    if (visible) {
      // Resolve after React has committed a new onRevealMessage closure and the row.
      requestAnimationFrame(() => {
        hydrationResolve.current?.()
        hydrationResolve.current = null
      })
    }
  }, [visible])

  return (
    <>
      <div
        id="viewport"
        ref={setScrollParent}
        style={{ height: 400, overflow: "auto", width: 700, marginTop: 80 }}
      >
        {kind !== "folded" && <div style={{ height: 500 }} />}
        {visible && kind === "folded" && scrollParent && (
          <Virtuoso
            data={["Earlier context", text]}
            customScrollParent={scrollParent}
            initialTopMostItemIndex={{ index: "LAST", align: "end" }}
            alignToBottom
            defaultItemHeight={112}
            followOutput={() => false}
            itemContent={(index, content) => (
              <div data-chat-message-id={index === 1 ? "message" : "context"}>
                <StreamingMarkdown
                  searchLocation={index === 1 ? searchReveal?.location : undefined}
                >
                  {content}
                </StreamingMarkdown>
              </div>
            )}
          />
        )}
        {visible && kind !== "folded" && (
          <div data-chat-message-id="message">
            <StreamingMarkdown
              searchLocation={searchReveal?.location}
              isStreaming={kind === "tail" && revision === 0}
            >
              {text}
            </StreamingMarkdown>
          </div>
        )}
        {kind !== "folded" && <div style={{ height: 500 }} />}
      </div>
      <ChatSearchOverlay
        searchLocalCorpus={searchLocal}
        onCancelLocalSearch={cancelLocal}
        onRevealSearchContext={setSearchReveal}
        open={open}
        onClose={() => setOpen(false)}
        getViewport={getViewport}
        getSearchCorpus={getCorpus}
        onRevealMessage={() => {
          window.chatNavigationMetrics.reveals.push(visible)
        }}
        searchDurableMessages={kind === "delayed" ? searchDurable : undefined}
        onRevealDurableMessage={revealDurable}
        recomputeKey={`${revision}:${visible}`}
      />
    </>
  )
}

function ListFixture({ count, viewportHeight, initiallyVisible }: {
  count: number
  viewportHeight: number
  initiallyVisible: boolean
}): React.JSX.Element {
  const [parent, setParent] = useState<HTMLDivElement | null>(null)
  const [visible, setVisible] = useState(initiallyVisible)
  const viewportRef = useRef<HTMLDivElement>(null)
  const props = useMemo<ChatMessageVirtualListProps>(
    () => ({
      messages: Array.from({ length: count }, (_, index) => ({
        id: `message-${index}`,
        role: "assistant",
        created_at: new Date(index),
        content: `paragraph ${index} **bold** and code.\n\n`.repeat(80)
      })),
      visibleMessageIndexes: Array.from({ length: count }, (_, index) => index),
      lastUserMessageIndex: -1,
      contentVersion: 0,
      historyHasMore: false,
      historyPageLoading: false,
      historyRemainingCount: 0,
      onLoadEarlierHistoryPage: noop,
      historyGapBeforeMessageId: null,
      canLoadReleasedHistory: false,
      onLoadReleasedHistoryWindow: noop,
      onRestoreLatestHistoryWindow: noop,
      hookLoggingEnabled: false,
      hookLogBucketByTurnId: new Map(),
      detachedHookLogBuckets: [],
      contentMessageRefs: { current: new Map() },
      setMessageRef: () => noop,
      isLoading: false,
      toolResults: new Map(),
      toolCallStates: new Map(),
      pendingApprovalToolCallKeys: new Set(),
      pendingApproval: null,
      autoApproveGitPush: false,
      onApprovalDecision: noop,
      onEditUserMessage: noop,
      onSetGoalFromMessage: noop,
      onForkFromMessage: noop,
      forkingMessageId: null,
      onOpenHookLogBucket: noop,
      threadId: `fixture-${count}`,
      assistantDurationMsById: new Map(),
      userSendTimeLabelById: new Map(),
      customScrollParent: null,
      virtuosoRef: { current: null },
      navigatorVirtualRangeRef: { current: null },
      initialTopMostItemIndex: { index: "LAST", align: "end" },
      onInitialVirtualItemsRendered: noop,
      onContentHeightChanged: noop,
      onAtBottomStateChange: noop,
      footer: null
    }),
    [count]
  )
  useLayoutEffect(() => {
    window.chatNavigationFixture.setListVisible = setVisible
    const metrics = window.chatNavigationMetrics
    metrics.beforeParent = {
      renders: metrics.renders,
      milliseconds: performance.now() - metrics.started
    }
    // Match ChatContainer's mount order to detect pre-Virtuoso Markdown work.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setParent(viewportRef.current)
  }, [])
  return (
    <div ref={viewportRef} data-chat-navigation-viewport style={{ display: visible ? undefined : "none", height: viewportHeight, overflow: "auto", width: 700 }}>
      <ChatMessageVirtualList {...props} customScrollParent={parent} viewportVisible={visible} />
    </div>
  )
}

function FileLinkFixture(): React.JSX.Element {
  return (
    <div data-testid="file-link-fixture">
      <StreamingMarkdown threadId="file-link-thread">
        {`无代码片段的文件链接：

[drive](C:/workspace/src/index.ts:12)

[custom](codex-file:///C:/workspace/src/data.json)`}
      </StreamingMarkdown>
    </div>
  )
}

function PreviewDrawerFixture({ historical }: { historical: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [trigger, setTrigger] = useState<WeakRef<HTMLButtonElement>>()
  const close = () => setOpen(false)
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={(event) => {
          setTrigger(new WeakRef(event.currentTarget))
          setOpen(true)
        }}
      >
        打开预览
      </button>
      <OverlayDrawer open={open} title="文件预览" onClose={close}>
        {historical ? (
          <TurnFilePreview
            request={{ threadId: "thread", filePath: "report.txt", intentId: 1, workspacePathKind: "relative", turnFile: { turn: "turn", id: 1, currentPath: "C:/workspace/report.txt", trigger } }}
            workspacePath="C:/workspace"
            renderNavigation={() => null}
            onClose={close}
          />
        ) : <p>当前文件</p>}
      </OverlayDrawer>
    </>
  )
}

const twoFileTurn = { turnId: "turn", files: 2, added: 2, removed: 2, unknown: 0, reverted: false }
const pendingReviewTurn = { ...twoFileTurn, turnId: "pending-turn", files: 1, added: 1, removed: 0 }
function PreviewDirectoryFixture() {
  const [expanded, setExpanded] = useState(false)
  const [page, setPage] = useState(1)
  return <>
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>非活动目录</button>
    {expanded && <>
      <button type="button" onClick={() => setPage(page + 1)}>下一页</button>
      <div data-testid="preview-directory-scroll" style={{ height: 100, overflow: "auto" }}>
        <div style={{ height: 400 }}>第 {page} 页</div>
      </div>
    </>}
  </>
}

function TurnTabsFixture({ workspacePath, withDirectory, compact, withPendingReview }: {
  workspacePath: string; withDirectory: boolean; compact: boolean; withPendingReview: boolean
}) {
  const [owner] = useState(() => ({}))
  const [reloadToken, setReloadToken] = useState(0)
  const [request, setRequest] = useState<OpenResourcePreviewDetail | null>(null)
  const [visible, setVisible] = useState(true)
  const [fullscreen, setFullscreen] = useState(false)
  useEffect(() => onOpenResourcePreview(next => { setRequest(next); setVisible(true) }), [])
  return <>
    {!fullscreen && <TurnFileCard thread="thread" summary={twoFileTurn} compact={compact} busy={false} readOnly refresh={noop} />}
    {!fullscreen && withPendingReview && <TurnFileCard thread="thread" summary={pendingReviewTurn} compact={compact} busy={false} readOnly refresh={noop} />}
    <button type="button" data-turn-file-focus-fallback onClick={() => setVisible(!visible)}>切换文件面板</button>
    <div data-testid="preview-width" style={{ width: 680 }}>
      {visible && request && <TurnFilePreview request={request} owner={owner} workspacePath={workspacePath} restoreThreadPreview={compact}
        onReload={() => setReloadToken(value => value + 1)} reloadToken={reloadToken}
        onClose={() => setVisible(false)} onFullscreenChange={setFullscreen} renderNavigation={(_, select) => withDirectory ? (
          <PreviewDirectoryFixture />
        ) : (
          <button type="button" onClick={() => select("b.txt")}>文件树 b.txt</button>
        )} />}
    </div>
  </>
}

let root: Root | undefined
function mount(component: React.ReactNode): void {
  root?.unmount()
  window.chatNavigationMetrics = { renders: 0, started: performance.now(), reveals: [] }
  delete window.chatNavigationFixture.finishHydration
  root = createRoot(document.getElementById("root")!)
  root.render(component)
}
window.chatNavigationFixture = {
  mountList: (count, viewportHeight = 400, initiallyVisible = true) => mount(
    <ListFixture count={count} viewportHeight={viewportHeight} initiallyVisible={initiallyVisible} />
  ),
  mountSearch: (kind) => mount(<SearchFixture kind={kind} />),
  mountFileLinks: () => mount(<FileLinkFixture />),
  mountPreviewDrawer: (historical) => mount(<PreviewDrawerFixture historical={historical} />),
  mountTurnTabs: (workspacePath = "C:/workspace", withDirectory = false, compact = false, withPendingReview = false) => mount(
    <TurnTabsFixture workspacePath={workspacePath} withDirectory={withDirectory} compact={compact} withPendingReview={withPendingReview} />
  ),
  async stressSearch() {
    const body = `needle\n\n${"A **formatted** paragraph with `code`.\n\n".repeat(8000)}`
    const blocks = Array.from({ length: 32 }, () => ({ type: "text", text: body }))
    const start = performance.now()
    const plan = createChatSearchPlan("assistant", blocks)
    const text = plan.segments.map((segment) => segment.raw).join("\n")
    const preparationMs = performance.now() - start
    let maxPacketBytes = 0
    const indexer = createChatSearchIndexer(() => {
      const worker = new Worker(window.chatSearchWorkerUrl)
      const send = worker.postMessage.bind(worker)
      worker.postMessage = (data: unknown): void => {
        maxPacketBytes = Math.max(
          maxPacketBytes,
          new TextEncoder().encode(JSON.stringify(data)).length
        )
        send(data)
      }
      return worker
    })
    try {
      const searchStart = performance.now()
      const matches = await indexer.search(
        {
          stableDocuments: [{ messageId: "stress", text, plan }],
          dynamicDocuments: [],
          dynamicMessageIds: new Set()
        },
        "needle"
      )
      return {
        preparationMs,
        searchMs: performance.now() - searchStart,
        inputUnits: text.length,
        maxPacketBytes,
        matches: matches.length
      }
    } finally {
      indexer.dispose()
    }
  }
}
