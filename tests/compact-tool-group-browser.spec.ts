// Exercise the compact list, terminal details and react-window with isolated file actions.
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"
import { DEFAULT_THEME_ID, THEME_DEFINITIONS } from "../src/renderer/src/lib/theme-registry"

declare global {
  interface Window {
    fixture: (
      count: number,
      running: boolean,
      reveal: number,
      changes?: boolean,
      prepend?: number,
      revealVersion?: number,
      editPreview?: boolean
    ) => void
    readEditScrollAnchor: () => { key: string; offset: number } | undefined
    sampleReferenceRows: (missingRead?: boolean, commandFailure?: string) => void
    sampleBtwReplay: (finished?: boolean, reasoning?: string) => void
    sampleTimedReasoning: (finished?: boolean, mounted?: boolean) => void
    applyTestTheme: (id: string) => void
    sampleLiveCode: (failed: boolean, closedPending?: boolean) => void
    sampleCommandBatch: (secondStatus: "queued" | "running" | "completed") => void
    sampleRetriedEdit: (completed: boolean, sameFileOnly?: boolean, legacy?: boolean, running?: boolean) => void
    sampleRedirectedEdits: (sameTarget: boolean, workspacePath?: string, useBatch?: boolean, deferBatch?: boolean, singleEdit?: boolean) => void
    sampleStandaloneFile: (tool: "edit_file" | "write_file", confirmed: boolean) => void
    standaloneFileReviews: string[][]
    finishStandaloneFileReview?: () => void
    trustedEditPaths?: Record<string, string>
    compactTargetQueries: string[][][]
    finishCompactTargetQuery?: () => void
    sampleReadAndEdit: () => void
    sampleWorkflowValidation: (compact?: boolean, pending?: boolean) => void
    sampleWorkflowFiles: (transcript?: "worker" | "subagent") => void
    workflowFilePreview: { filePath: string; trigger: string | null }[]
    workflowAuthorizationCalls: string[]
    sampleIcons: (paths: string[]) => void
    sampleSearchMode: (compact: boolean, folded?: boolean, restoringLayout?: boolean) => void
    sampleGlobalToolSearch: (interrupt?: boolean) => void
    sampleThreadReading: (threadId: string, searchCall?: string) => void
    samplePreferenceChange: () => void
    preferenceSnapshots: string[]
    copiedFailure?: string
    worked?: boolean
    openedFile?: string[]
    openedLegacyReplacement?: { before: string; after: string; occurrences: number }
  }
}
async function main() {
  const root = process.cwd()
  const result = await build({
    bundle: true,
    write: false,
    jsx: "automatic",
    platform: "browser",
    alias: { "@": resolve(root, "src/renderer/src") },
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
    plugins: [
      {
        name: "isolated-tool-actions",
        setup(build) {
          build.onResolve({ filter: /(?:^|\/)code-highlight-client$/ }, () => ({ path: "highlight", namespace: "plain-code-fixture" }))
          build.onLoad({ filter: /.*/, namespace: "plain-code-fixture" }, () => ({
            contents: "export const requestCodeHighlight = () => ({ promise: Promise.reject(new Error('plain code fixture')), cancel() {} })"
          }))
          build.onResolve({ filter: /^\.\/(compact-edit-detail|StreamingMarkdown|MessageBubble)$/ }, (args) => ({
            path: args.path,
            namespace: "tool-fixture"
          }))
          build.onLoad({ filter: /.*/, namespace: "tool-fixture" }, (args) => ({
            resolveDir: root,
            contents: args.path.endsWith("compact-edit-detail")
              ? `import { createElement } from "react";
                 export const CompactEditDetail = ({ threadId }) => threadId === "edit-scroll-fixture"
                   ? createElement("div", { "data-edit-scroll-preview": "", style: { height: 240 } })
                   : null;
                 export const readCompactFileReview = async (thread, message, call) => {
                   if (thread.startsWith("standalone-")) {
                     window.standaloneFileReviews.push([thread, message, call]);
                     await new Promise(resolve => { window.finishStandaloneFileReview = resolve });
                     const path = window.trustedEditPaths?.[message];
                     return path ? { path } : null;
                   }
                   const path = window.trustedEditPaths?.[message];
                   return call === "attempt-2" ? { path, counts: { added: 1, removed: 0 } } : path ? { path } : null;
                 };
                 export const openCompactFileForTool = (thread, message, call, requested, trigger, options) => {
                   const actual = window.trustedEditPaths?.[message];
                   options?.onResolvedPath?.(actual);
                   if (!options?.expectedPath || options.expectedPath === actual) {
                     window.openedFile = [thread, message, call, actual ?? requested];
                     window.openedLegacyReplacement = options?.replacement;
                   }
                 };`
              : args.path.endsWith("MessageBubble")
                ? "export const MessageBubble = ({message, compact}) => [compact?.beforeContent, !compact?.hideBody && message.content, ...(compact?.tools instanceof Map ? compact.tools.values() : [])]"
                : "export const StreamingMarkdown = ({children}) => children; export const useThrottledStreamingText = text => text"
          }))
        }
      }
    ],
    stdin: {
      loader: "tsx",
      resolveDir: root,
      contents: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { MessageBubble as RealMessageBubble } from "./src/renderer/src/components/chat/MessageBubble"
      import { CompactToolGroup, CompactWorkedHeader } from "./src/renderer/src/components/chat/CompactToolGroup"
      import { applyThemePreference } from "./src/renderer/src/lib/theme-preference"
      window.applyTestTheme = applyThemePreference
      import { CompactFileIcon } from "./src/renderer/src/components/chat/CompactFileIcon"
      import { ChatSearchOverlay } from "./src/renderer/src/components/chat/ChatSearchOverlay"
      import { ChatSearchContext } from "./src/renderer/src/components/chat/ChatSearchContext"
      import { createCompactToolProjector } from "./src/renderer/src/lib/compact-tool-projection"
      import { ChatMessageVirtualList } from "./src/renderer/src/components/chat/ChatMessageVirtualList"
      import { getChatThreadProjectionRuntime } from "./src/renderer/src/lib/chat-thread-projection-cache"
      import { getWorkerToolUiKey } from "./src/renderer/src/lib/worker-tool-result-key"
      import { getCompactToolResultStatus } from "./src/renderer/src/lib/tool-call-display-state"
      import { appendChatSearchToolSummaries, createChatSearchPlan } from "./src/shared/chat-search-plan"
      import { findChatSearchLocations, projectChatSearchPlan, validateChatSearchLocation } from "./src/shared/chat-search-index"
      import { chatSearchLocationKey } from "./src/shared/chat-search-types"
      import { reserveThreadSearchNavigation } from "./src/renderer/src/lib/thread-search-navigation"
      import { setCompactToolDisplay, useCompactToolDisplay } from "./src/renderer/src/lib/compact-tool-preference"
      const root = createRoot(document.querySelector("#root"))
      function PreferenceFixture() {
        const compact = useCompactToolDisplay(() => {
          window.preferenceSnapshots.push(document.getElementById("reading-position").textContent)
        })
        return <button id="reading-position" onClick={() => setCompactToolDisplay(!compact)}>
          {compact ? "compact" : "classic"}
        </button>
      }
      window.samplePreferenceChange = () => {
        window.preferenceSnapshots = []
        root.render(<PreferenceFixture />)
      }
      const searchNeedle = "unique-tool-command"
      const repeatedSearchNeedle = "preserved-search-hit"
      const localOnlySearchNeedle = "local-only-search-hit"
      const searchViewport = () => document.getElementById("mode-search-viewport")
      const noop = () => {}
      const readingViews = { CompactWorkedHeader, CompactToolGroup }
      const indexes = Array.from({ length: 72 }, (_, index) => index)
      const calls = indexes.slice(0, 70).map(index => ({
        id: "run-" + index, role: "assistant", content: "", tool_calls: [{
          id: "call-" + index, name: "execute", args: { command: "command-" + index }
        }]
      }))
      const results = new Map(calls.map(({id, tool_calls}) => [
        getWorkerToolUiKey(id, tool_calls[0].id, 0), { content: "output for " + id }
      ]))
      const emptyMap = new Map()
      const emptySet = new Set()
      function ThreadReadingFixture({ threadId, searchCall }) {
        const [viewport, setViewport] = React.useState(null)
        const [reading] = React.useState(() => getChatThreadProjectionRuntime(threadId).getCompactReading())
        const [project] = React.useState(createCompactToolProjector)
        const histories = React.useSyncExternalStore(reading.subscribe, reading.readHistories)
        const messages = React.useMemo(() => [
          {id: "shared-user", role: "user", content: "Question for " + threadId},
          ...calls,
          {id: "answer", role: "assistant", content: "Answer for " + threadId}
        ], [threadId])
        const toggleHistory = React.useCallback((key, open, id) => reading.setHistoryOpen(key, open, id), [reading])
        const projection = project({
          enabled: true, threadId, messages, visibleMessageIndexes: indexes, changedMessages: [],
          structureVersion: 1, isLoading: false, reading, openHistoryKeys: histories
        })
        return <div id="reading-thread" ref={setViewport} style={{ height: 790, overflow: "auto" }}>
          <ChatMessageVirtualList
            threadId={threadId} messages={messages} visibleMessageIndexes={indexes}
            compactProjection={projection} compactViews={readingViews} compactReading={reading}
            compactSearchGroup={searchCall && projection.ownerByGroupKey.keys().next().value}
            compactSearchCall={searchCall} onDismissCompactSearchGroup={() => window.sampleThreadReading(threadId)}
            onToggleToolHistory={toggleHistory} customScrollParent={viewport}
            contentMessageRefs={React.useRef(new Map())} virtuosoRef={React.useRef(null)}
            navigatorVirtualRangeRef={React.useRef(null)}
            lastUserMessageIndex={0} contentVersion={1} historyWindowRevision={1}
            historyHasMore={false} historyPageLoading={false} historyRemainingCount={0}
            onLoadEarlierHistoryPage={noop} historyGapBeforeMessageId={null}
            canLoadReleasedHistory={false} onLoadReleasedHistoryWindow={noop} onRestoreLatestHistoryWindow={noop}
            hookLoggingEnabled={false} hookLogBucketByTurnId={emptyMap} detachedHookLogBuckets={[]}
            setMessageRef={() => noop} isLoading={false} toolResults={results} toolCallStates={emptyMap}
            pendingApprovalToolCallKeys={emptySet} pendingApproval={null} autoApproveGitPush={false}
            onApprovalDecision={noop} forkingMessageId={null} onOpenHookLogBucket={noop}
            assistantDurationMsById={emptyMap} userSendTimeLabelById={emptyMap}
            onInitialVirtualItemsRendered={noop} onContentHeightChanged={noop} onAtBottomStateChange={noop}
            footer={null}
          />
        </div>
      }
      window.sampleThreadReading = (threadId, searchCall) => root.render(
        <ThreadReadingFixture key={threadId} threadId={threadId} searchCall={searchCall}/>)
      function SearchModeFixture({ compact, folded, restoringLayout }) {
        const [reveal, setReveal] = React.useState(null)
        const readingHitRef = React.useRef(null)
        const body = repeatedSearchNeedle + " first / " + repeatedSearchNeedle + " second / " + localOnlySearchNeedle
        const cancelDurableReveal = React.useCallback(() => {
          if (restoringLayout) setReveal(null)
        }, [restoringLayout])
        const getCorpus = React.useCallback(() => {
          const plan = createChatSearchPlan("assistant", "")
          appendChatSearchToolSummaries(plan, [{ name: "execute", args: { command: searchNeedle } }])
          return {
            stableDocuments: [],
            dynamicDocuments: [
              { messageId: "live", text: "", plan, sortIndex: 2 },
              { messageId: "body", text: body, plan: createChatSearchPlan("assistant", body), sortIndex: 3 }
            ],
            dynamicMessageIds: new Set(["live", "body"])
          }
        }, [body])
        const searchDurableMessages = React.useMemo(() => async (query) => ({
          matches: query === localOnlySearchNeedle ? [] : [{
            messageId: "durable", ordinal: 1, role: "assistant", createdAt: 0,
            occurrenceCount: 1, preview: query
          }],
          beforeOrdinal: null, beforeMessageId: null, hasMore: false, scanned: 1
        }), [])
        return <>
          <div id="mode-search-viewport" data-search-mode={compact ? "compact" : "classic"}>
            <div data-chat-message-id="durable"><span data-chat-search-text>{searchNeedle} {repeatedSearchNeedle}</span></div>
            <div data-chat-message-id="live">{searchNeedle}</div>
            {(!compact || reveal?.messageId === "body") && <div data-chat-message-id="body" data-chat-search-block-index="0">
              {folded
                ? <ChatSearchContext location={reveal?.messageId === "body" && !reveal.expandHistoryOnly
                    ? reveal.location : undefined} />
                : <span data-chat-search-text data-chat-search-source-start="0"
                    data-chat-search-source-end={body.length}>{body}</span>}
            </div>}
          </div>
          <ChatSearchOverlay compactSearch={compact} readingHitRef={readingHitRef}
            open onClose={noop} getViewport={searchViewport}
            getSearchCorpus={getCorpus} onRevealMessage={noop} searchDurableMessages={searchDurableMessages}
            onCancelDurableReveal={cancelDurableReveal} onRevealSearchContext={setReveal} recomputeKey={0} />
        </>
      }
      window.sampleSearchMode = (compact, folded = false, restoringLayout = false) => root.render(
        <SearchModeFixture key={String(folded)} compact={compact} folded={folded} restoringLayout={restoringLayout}/>
      )
      function GlobalToolSearchFixture({ interrupt }) {
        const [reveal, setReveal] = React.useState(null)
        const [finished, setFinished] = React.useState(false)
        const [compactMode, setCompactMode] = React.useState(!interrupt)
        const [revealCount, setRevealCount] = React.useState(0)
        const releaseReveal = React.useRef(null)
        const revealMessage = React.useCallback(async () => {
          setRevealCount(count => count + 1)
          if (interrupt && !compactMode) await new Promise(resolve => { releaseReveal.current = resolve })
          return "matched-tool"
        }, [interrupt, compactMode])
        const [fixture] = React.useState(() => {
          const query = "fixture-match-dir"
          const calls = [{ name: "ls", args: { path: "./" + query } }]
          const plan = createChatSearchPlan("assistant", "")
          appendChatSearchToolSummaries(plan, calls)
          const projected = projectChatSearchPlan(plan)
          const [location] = findChatSearchLocations(projected, query)
          const navigation = {
            id: reserveThreadSearchNavigation(), query,
            target: { kind: "durableMessage", messageId: "matched-tool", ordinalHint: 2, location }
          }
          return {
            query, navigation,
            validate: async ({ location }) => validateChatSearchLocation(projected, location),
            getCorpus: () => ({
              stableDocuments: [
                { messageId: "earlier-message", text: query, plan: createChatSearchPlan("user", query), sortIndex: 1 },
                { messageId: "matched-tool", text: "", plan, sortIndex: 2 }
              ],
              dynamicDocuments: [], dynamicMessageIds: new Set()
            })
          }
        })
        return <>
          {interrupt && <button onClick={() => setCompactMode(true)}>Use compact tools</button>}
          {interrupt && <button onClick={() => releaseReveal.current?.()}>Finish old reveal</button>}
          <div id="mode-search-viewport" data-global-search-finished={finished || undefined} data-reveal-count={revealCount}>
            <div data-chat-message-id="earlier-message">{fixture.query}</div>
            <div data-chat-message-id="matched-tool">
              {reveal && !reveal.expandHistoryOnly && <span data-chat-search-context-key={chatSearchLocationKey(reveal.location)}>
                <span data-chat-search-context-hit>{fixture.query}</span>
              </span>}
            </div>
          </div>
          <ChatSearchOverlay compactSearch={compactMode} open onClose={noop} getViewport={searchViewport}
            externalNavigation={finished ? undefined : fixture.navigation}
            onExternalNavigationFinished={(_id, outcome) => setFinished(outcome)}
            getSearchCorpus={fixture.getCorpus} validateSearchLocation={fixture.validate}
            onRevealMessage={noop} onRevealDurableMessage={revealMessage}
            onRevealSearchContext={setReveal} recomputeKey={0} />
        </>
      }
      window.sampleGlobalToolSearch = (interrupt = false) => root.render(<GlobalToolSearchFixture key={String(interrupt)} interrupt={interrupt} />)
      window.sampleIcons = paths => root.render(paths.map(path => <CompactFileIcon key={path} path={path}/>))
      const editReading = { sourceKey: "m0:0", expanded: true, openDetails: new Set(), scroll: {} }
      window.readEditScrollAnchor = () => editReading.scroll.anchor
      window.fixture = (count, running = false, reveal = -1, changes=false, prepend=0, revealVersion=0, editPreview=false) => {
        const messages = Array.from({length:count+prepend}, (_, index) => {
          const i=index-prepend
          return ({
          id:"m"+i, tool_calls:[{id:"t"+i,name:changes?"edit_file":i%2?"read_file":"execute",
            args:changes||i%2?{path:"/sample/file-"+i+".ts"}:{command:"command-"+i}}]
          })
        })
        const items = messages.map((m,i) => ({key:m.id+":0", messageIndex:i,
          slot:0, category:changes?"change":i%2?"explore":"run"}))
        const group = {key:"same",kind:"group",items,running,statistics:"工具统计",representative:items[0],changeFiles:changes?items.map(item=>[item]):undefined}
        const results = new Map(items.map(item => [item.key, {content: !changes && item.key === "m0:0"
          ? "output\\n[Command succeeded with exit code 0]\\n[Command succeeded with exit code 0]\\n[Output was truncated due to size limits]"
          : "output"}]))
        root.render(<><CompactWorkedHeader durationMs={95000} expanded={false} onToggle={() => window.worked=true}/>
          <CompactToolGroup key={String(editPreview)} group={group} messages={messages} toolResults={results}
          threadId={editPreview ? "edit-scroll-fixture" : "fixture"} readingState={editPreview ? editReading : undefined}
          revealKey={items[reveal]?.key} revealVersion={revealVersion} searchLocation={reveal < 0 ? undefined : {
            kind:"summary",blockIndex:0,sourceStart:0,sourceEnd:3,revision:"v",
            start:0,end:3,segmentOccurrence:0,context:"hit here",contextStart:0,contextEnd:3
          }}/><span hidden data-fixture-count={count}/></>)
      }
      window.sampleReferenceRows = (missingRead = true, commandFailure) => {
        const names=["read_file","read_file","grep","glob","ls","web_search","web_fetch"]
        const messages=names.map((name,i)=>({id:"r"+i, role:"assistant",content:"",
          tool_calls:[{name,id:"c"+i,args:name==="read_file"?{path:"src/doc-"+i+".ts"}:
            name==="web_fetch"?{url:"https://example.test/report"}:name==="ls"?{path:"docs"}:{query:"find-"+i}}]}))
        messages.push(
          {id:"r7",role:"assistant",content:"",reasoning:"reasoning body"},
          ...["successful", "rejected"].map((outcome,i)=>({id:"r"+(8+i),role:"assistant",content:"",
            tool_calls:[{name:"execute",id:"cmd-"+outcome,args:{command:i===0 && commandFailure
              ? "rg -n export " + "src/renderer/components/".repeat(24) + "index.ts"
              : "terminal-"+outcome}}]}))
        )
        const items=messages.map((m,i)=>({key:m.id,messageIndex:i,slot:i===7?-1:0,category:i===7?"reasoning":i>7?"run":"explore"}))
        const group={key:"reference",kind:"group",items,running:false,statistics:"已查阅 7 项，已执行 2 命令",representative:items[0]}
        const results=new Map(items.filter(item=>item.slot>=0).map((item,i)=>[item.key,missingRead&&i===1?{content:"fixture missing file",is_error:true}:{content:"result"}]))
        if (commandFailure) results.set("r8", {content:commandFailure,is_error:true})
        const toolStates = new Map([["r9",{status:"rejected"}]])
        Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text => {window.copiedFailure=text}}})
        root.render(<CompactToolGroup group={group} messages={messages} threadId="fixture" expanded={true}
          toolResults={results} toolStates={toolStates}/>)
      }
      window.sampleLiveCode = (failed, closedPending = false) => {
        const messages = [{id:"read",tool_calls:[{id:"read",name:"read_file",args:{path:"a.ts"}}]},
          {id:"code",tool_calls:[{id:"code",name:"code_exec",args:{code:"return 1"}}]}]
        const items=messages.map((m,i)=>({key:m.id,messageIndex:i,slot:0,category:i?"run":"explore"}))
        const group={key:"live-code",kind:"group",items,running:!closedPending,statistics:closedPending ? "已查阅 1 项，已执行 1 命令" : "查阅 1 项，执行 1 命令",representative:items[1]}
        const results=new Map([["read",{content:"result"}]])
        if (failed) results.set("code",{content:"script failed",is_error:true})
        root.render(<CompactToolGroup group={group} messages={messages} threadId="fixture" expanded={false} toolResults={results} toolStates={closedPending ? new Map([["code",{status:"running"}]]) : undefined}/>)
      }
      window.sampleCommandBatch = secondStatus => {
        const calls = ["first", "second"].map(id => ({ id, name: "execute", args: { command: id } }))
        const messages = [{ id: "batch", role: "assistant", content: "", tool_calls: calls }]
        const items = calls.map((call, slot) => ({ key: getWorkerToolUiKey("batch", call.id, slot), messageIndex: 0, slot, category: "run" }))
        const group = { key: "batch", kind: "group", items, running: secondStatus !== "completed",
          statistics: "执行 2 命令", representative: items[0] }
        const toolStates = new Map([[items[0].key, { status: secondStatus === "queued" ? "running" : "completed" }],
          [items[1].key, { status: secondStatus }]])
        const results = new Map()
        if (secondStatus !== "queued") results.set(items[0].key, { content: "" })
        if (secondStatus === "completed") results.set(items[1].key, { content: "" })
        root.render(<CompactToolGroup group={group} messages={messages} threadId="batch" expanded toolStates={toolStates} toolResults={results} />)
      }
      const editMessages = [
        {id:"u",role:"user",content:"edit files"},
        {id:"failed",role:"assistant",content:"",tool_calls:[{id:"attempt-1",name:"edit_file",args:{path:"retry.ts"}}]},
        {id:"other",role:"assistant",content:"",tool_calls:[{id:"other-edit",name:"edit_file",args:{path:"other.ts"}}]},
        {id:"retry",role:"assistant",content:"",tool_calls:[{id:"attempt-2",name:"edit_file",args:{path:"/repo/./retry.ts"}}]}
      ]
      const editGroup = createCompactToolProjector()({
        enabled:true, threadId:"fixture", messages:editMessages, visibleMessageIndexes:[0,1,2,3],
        changedMessages:[], workspacePath:"/repo", structureVersion:1, isLoading:false
      }).rows.get(1).afterBody[0]
      window.sampleRetriedEdit = (completed, sameFileOnly = false, legacy = false, running = false) => {
        const [failed, other, retry] = editGroup.items
        const group = sameFileOnly ? {
          ...editGroup,
          key: "one-file-edit",
          items: [failed, retry],
          changeFiles: [[failed, retry]],
          statistics: "已修改 2 次"
        } : editGroup
        const results = new Map([[failed.key,{content:"Error editing file 'retry.ts': no match"}],[other.key,{content:"success"}]])
        if (legacy) results.set(failed.key,{content:"legacy result"})
        if (completed) results.set(retry.key,{content:"Successfully replaced 0 occurrence(s) in '/repo/./retry.ts'"})
        const toolStates = new Map(group.items.flatMap(item => {
          const result = results.get(item.key)
          const call = editMessages[item.messageIndex].tool_calls[item.slot]
          return result ? [[item.key, {status:getCompactToolResultStatus(call, result) ?? "completed"}]] : []
        }))
        if (running) {
          results.delete(other.key)
          toolStates.set(other.key, {
            status: "running",
            args: { path: "other.ts", old_string: "old\\nshared", new_string: "new\\nshared" }
          })
        }
        window.trustedEditPaths = { retry: "/repo/./retry.ts" }
        root.render(<CompactToolGroup key={running ? "live-edit" : group.key} group={{ ...group, running }} messages={editMessages}
          threadId="fixture" toolResults={results} toolStates={toolStates}/>)
      }
      window.compactTargetQueries = []
      window.sampleRedirectedEdits = (sameTarget, workspacePath = "/repo", useBatch = false, deferBatch = false, singleEdit = false) => {
        const messages = [{id:"redirect-user", role:"user", content:"Edit the requested file"},
          ...(singleEdit ? [1] : [1,2]).map(n => ({id:"redirect-"+n, role:"assistant", content:"",
            reasoning:singleEdit ? "Check the requested edit" : undefined, tool_calls:[{
            id:"edit-"+n, name:"edit_file", args:{path:"requested.ts", old_string:"old-"+n, new_string:"new-"+n}
          }]}))]
        const threadId = sameTarget ? "redirect-same" : "redirect-separate"
        const row = createCompactToolProjector()({ enabled:true, threadId, messages,
          visibleMessageIndexes:messages.map((_,i) => i), changedMessages:[], workspacePath, structureVersion:1,
          isLoading:false }).rows.get(1)
        const group = row.beforeBody[0] ?? row.afterBody[0]
        const results = new Map(group.items.map(item => [item.key,{
          content:"Successfully replaced 1 occurrence(s) in 'requested.ts'"
        }]))
        window.trustedEditPaths = workspacePath === "C:/Repo"
          ? {"redirect-1":"C:/Repo/Report.ts", "redirect-2":"C:/Repo/report.ts"}
          : {"redirect-1":"/repo/actual-a.ts", "redirect-2":sameTarget ? "/repo/actual-a.ts" : "/repo/actual-b.ts"}
        window.api = { turnFiles: { compactWriteTargets: async (_thread, calls) => {
          if (!useBatch) return []
          window.compactTargetQueries.push(calls)
          if (deferBatch) await new Promise(resolve => { window.finishCompactTargetQuery = resolve })
          return calls.map(([message]) => window.trustedEditPaths[message])
        } } }
        window.openedFile = undefined
        root.render(<CompactToolGroup key={threadId + (useBatch ? "-batch" : "") + (singleEdit ? "-single" : "")}
          group={group} messages={messages} threadId={threadId} toolResults={results}/>)
      }
      window.sampleStandaloneFile = (tool, confirmed) => {
        const threadId = "standalone-" + tool + "-" + confirmed
        const message = {id:"file-owner", role:"assistant", content:"", tool_calls:[
          {id:"file-call",name:tool,args:{path:"requested.ts",old_string:"old",new_string:"new"}}
        ]}
        const item = {key:"file-owner:0",messageIndex:0,slot:0,category:"change"}
        const group = {key:"standalone",kind:"group",items:[item],running:false,
          statistics:"已修改 1 次",representative:item,workspacePath:"/repo",changeFiles:[[item]]}
        const result = tool === "write_file" ? "Successfully wrote to 'actual.ts'" :
          "Successfully replaced 1 occurrence(s) in 'actual.ts'"
        window.trustedEditPaths = confirmed ? {"file-owner":"/repo/actual.ts"} : {}
        window.openedFile = undefined
        window.compactTargetQueries = []
        window.standaloneFileReviews = []
        window.finishStandaloneFileReview = undefined
        root.render(<CompactToolGroup key={threadId} group={group} messages={[message]} threadId={threadId}
          toolResults={new Map([[item.key,{content:result}]])}/>)
      }
      window.sampleReadAndEdit = () => {
        const messages = [{id:"read",tool_calls:[{id:"read",name:"read_file",args:{path:"sample.ts"}}]},
          {id:"edit",tool_calls:[{id:"edit",name:"edit_file",args:{path:"sample.ts"}}]}]
        const items = messages.map((m,i)=>({key:m.id,messageIndex:i,slot:0,category:i?"change":"explore"}))
        const group = {key:"read-and-edit",kind:"group",items,running:false,
          statistics:"已查阅 1 项，已修改 1 次",representative:items[1]}
        const results = new Map([["read",{content:"before"}],
          ["edit",{content:"Successfully replaced 1 occurrence(s) in 'sample.ts'"}]])
        window.openedFile = undefined
        root.render(<CompactToolGroup key={group.key} group={group} messages={messages}
          threadId="fixture" toolResults={results}/>)
      }
      window.sampleWorkflowValidation = (compact = true, pending = false) => {
        const calls = [
          {id:"draft", name:"workflow", args:{script:"export const meta = {}"}},
          {id:"bad", name:"structured_output", args:{v:3}},
          {id:"success", name:"structured_output", args:{v:1}},
          {id:"other", name:"fixture_inspect", args:{query:"summary"}},
          {id:"launched", name:"workflow", args:{script:"return 764", source:"original launch"}},
          {id:"incomplete", name:"structured_output", args:{}},
          {id:"runtime-error", name:"workflow", args:{script:"return 0"}}
        ]
        const contents = ["Tool execution failed: invalid meta: description: Invalid input; phases: Invalid input\\nPlease adjust your approach and try again if appropriate.", "StructuredOutput schema mismatch:\\n$.v: number is above maximum 1", "Recorded", "Inspection complete",
          '{"status":"launched","runId":"wf_764","scriptPath":"archived.workflow.js"}',
          "[This tool call did not complete. Call structured_output again, exactly once, by itself, with input matching the required JSON Schema.]",
          "Tool execution failed: a workflow is already running"]
        const message = {id:"validation", role:"assistant", content:"", tool_calls:calls}
        const results = new Map(calls.map((c, i) => [getWorkerToolUiKey(message.id,c.id,i),{content:contents[i],is_error:c.id==="runtime-error"}]))
        const launchKey = getWorkerToolUiKey(message.id, "launched", 4)
        root.render(<RealMessageBubble key={String(compact)+String(pending)} compact={compact ? {hideAssistantHead:true,
          renderWorkflowContext:key => key === launchKey ? <button>查看工作流实例</button> : null} : undefined}
          message={message} threadId="fixture" isLoading={false} isStreaming={false} showAssistantMeta={false}
          pendingApproval={pending ? {pendingToolCallIds:["other"],pendingCount:1} : undefined} toolResults={results} />)
      }
      window.sampleWorkflowFiles = (transcript) => {
        const calls = [
          {id:"reused",name:"write_file",args:{path:"/repo/exact.ts"}},
          {id:"reused",name:"edit_file",args:{path:"relative.ts",old_string:"old",new_string:"new"}},
          {id:"reused",name:"write_file",args:{path:"/worktree/outside.ts"}},
          {id:"read",name:"read_file",args:{path:"./read.ts"}},
          {id:"read",name:"read_file",args:{path:"/repo/absolute.ts"}},
          {id:"managed",name:"read_file",args:{path:"/large_tool_results/output.txt"}}
        ]
        const messages = [
          {id:"workflow-user",role:"user",content:"read and edit"},
          ...calls.map((call, i) => ({id:"workflow-"+i,role:"assistant",content:"",tool_calls:[call]})),
          {id:"workflow-end",role:"assistant",content:"done"}
        ]
        const projection = createCompactToolProjector()({enabled:true, threadId:"workflow-parent", messages,
          visibleMessageIndexes:messages.map((_, i) => i), changedMessages:[], workspacePath:"/repo",
          structureVersion:1, isLoading:false, openHistoryKeys:new Set(["history:workflow-user"])})
        const groups = [...projection.rows.values()].flatMap(row => [...row.beforeBody, ...row.afterBody])
        const results = new Map([
          "Successfully wrote to '/repo/exact.ts'",
          "Successfully replaced 1 occurrence(s) in 'relative.ts'",
          "Successfully wrote to '/worktree/outside.ts'",
          "child read result",
          "absolute read result",
          "managed tool result"
        ].map((content,i) => [getWorkerToolUiKey(messages[i+1].id,calls[i].id,0), {content}]))
        window.workflowFilePreview = []
        window.workflowAuthorizationCalls = []
        const openAgentFile = (filePath, trigger) => {
          window.workflowFilePreview.push({filePath, trigger:trigger?.getAttribute("aria-label")})
        }
        window.api = {workspace: {authorizeToolFilePreview: async ({toolCallId}) => {
          window.workflowAuthorizationCalls.push(toolCallId)
          return {success:true,external:false,filePath:"/repo/unrelated-parent-file.ts"}
        }}}
        root.render(<>{groups.map(group => group.kind === "group" &&
          <CompactToolGroup key={group.key} group={group} messages={messages} expanded
            threadId="workflow-parent" toolResults={results} onOpenAgentFile={transcript ? undefined : openAgentFile}
            transcriptFilePreview={transcript === "subagent" ? "tool" : transcript === "worker" ? "workspace" : undefined}/>)}</>)
      }
      let replayTiming
      window.sampleBtwReplay = (finished = false, reasoning = "Checking the final detail") => {
        if (finished) replayTiming.endedAt = performance.now()
        else replayTiming = { startedAt: performance.now() }
        const message = {id:"replay", role:"assistant", content:"<think>Checking"}
        const assistantReplayContent = new Map([[message.id, "<think>"+reasoning+"</think>Progress"]])
        const item = {key:"replay-reasoning", messageIndex:0, slot:-1, category:"reasoning", reasoningTiming:replayTiming}
        const group = {key:item.key, kind:"group", items:[item], running:!finished, statistics:"思考", representative:item}
        root.render(<CompactToolGroup key={group.key} group={group} messages={[message]}
          assistantReplayContent={assistantReplayContent}
          threadId="btw-01234567-89ab-4def-8123-456789abcdef-01234567-89ab-4def-8123-456789abcdef"/>)
      }
      const projectTimedReasoning = createCompactToolProjector()
      const timedIndexes = [0, 1, 2]
      const timedRead = {id:"timed-read", role:"assistant", content:"", tool_calls:[{
        id:"read", name:"read_file", args:{path:"src/sample.ts"}
      }]}
      const timedResults = new Map([[getWorkerToolUiKey(timedRead.id, "read", 0), {content:"read result"}]])
      window.sampleTimedReasoning = (finished = false, mounted = true) => {
        const reasoning = {id:"timed-reasoning", role:"assistant", content:"", reasoning:"Checking timing"}
        const messages = [{id:"timed-question", role:"user", content:"Check timing"}, timedRead, reasoning]
        const projection = projectTimedReasoning({
          enabled:true, threadId:"timed", messages, visibleMessageIndexes:timedIndexes,
          changedMessages:[reasoning], structureVersion:1, isLoading:!finished
        })
        const group = projection.rows.get(1).afterBody[0]
        root.render(mounted ? <CompactToolGroup group={group} messages={messages} toolResults={timedResults} threadId="timed"/> : null)
      }
      window.fixture(2)
    `
    }
  })
  const browser = await chromium.launch({
    headless: true,
    ...(!existsSync(chromium.executablePath()) ? { channel: "chrome" } : {})
  })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 820 } })
    const errors: string[] = []
    page.on("pageerror", (err) => errors.push(err.message))
    await page.setContent(
      '<style>*{box-sizing:border-box}button{font:inherit;padding:0;border:none;background:none}body{font:16px system-ui}svg{width:16px;height:16px}</style><main id="root"></main>'
    )
    await page.addStyleTag({
      content: readFileSync("src/renderer/src/components/chat/compact-tool-group.css", "utf8")
    })
    await page.addStyleTag({
      content: `
        .text-status-nominal-foreground { color: var(--status-nominal-foreground); }
        .text-status-critical-foreground { color: var(--status-critical-foreground); }
        .mb-2 { margin-bottom: 0.5rem; }
        /* Model the positioned chat viewport and Tailwind's hidden call-record buttons. */
        #root { position: relative; }
        .compact-item-list .sr-only:not(:focus) {
          position: absolute; width: 1px; height: 1px; margin: -1px;
          overflow: hidden; white-space: nowrap; clip-path: inset(50%);
        }
      `
    })
    await page.addScriptTag({ content: result.outputFiles[0].text })
    await page.evaluate(id => window.applyTestTheme(id), DEFAULT_THEME_ID)
    const render = (n: number, running = false, reveal = -1, prepend = 0, revealVersion = 0) =>
      page.evaluate(
        ([n, running, reveal, prepend, revealVersion]) =>
          window.fixture(n, running, reveal, false, prepend, revealVersion),
        [n, running, reveal, prepend, revealVersion] as const
      )
    const summary = page.getByRole("button", { name: "工具统计", exact: true })
    assert.deepEqual(
      await summary
        .locator("svg")
        .evaluateAll((nodes) =>
          nodes.map((node) => [getComputedStyle(node).strokeWidth, getComputedStyle(node).width])
        ),
      [
        ["1.5px", "16px"],
        ["1.5px", "16px"]
      ]
    )
    assert.equal(await summary.locator(".compact-chevron path").getAttribute("d"), "m9 18 6-6-6-6")
    await page.evaluate(() => {
      document.addEventListener("animationstart", event => {
        if (event.target instanceof Element && event.target.matches(".compact-details")) {
          document.body.dataset.lastGroupAnimation = event.animationName
        }
      })
    })
    await summary.click()
    await page.waitForFunction(() => document.body.dataset.lastGroupAnimation === "compact-details-in")
    await page.mouse.move(360, 760)
    await page.waitForFunction(
      () =>
        getComputedStyle(document.querySelector(".compact-summary-toggle .compact-chevron")!)
          .opacity === "0"
    )
    await summary.press("Shift+Tab")
    await page.keyboard.press("Tab")
    await page.waitForFunction(
      () =>
        getComputedStyle(document.querySelector(".compact-summary-toggle .compact-chevron")!)
          .opacity === "1"
    )
    await summary.press("Enter")
    await page.locator(".compact-details").waitFor({ state: "detached" })
    await page.getByRole("button", { name: "已工作 1 分 35 秒" }).press("Enter")
    assert.ok(await page.evaluate(() => window.worked))
    await summary.press("Space")
    const entry = (n: number) => page.locator('[data-compact-call-key="m' + n + ':0"]')
    await entry(0).getByRole("button", { name: /查看详情/ }).press("Enter")
    await entry(0).getByText("command-0", { exact: true }).waitFor()
    const success = "[Command succeeded with exit code 0]"
    const truncated = "[Output was truncated due to size limits]"
    assert.equal(await entry(0).getByLabel("命令输出").innerText(), `output\n${success}\n${truncated}`)
    assert.equal(
      await entry(0).getByLabel("命令输出").evaluate((el) => getComputedStyle(el).maskImage),
      "none"
    )
    assert.equal(await entry(0).locator(".compact-entry-toggle").getByText("command-0").count(), 0)
    assert.equal(
      await entry(0)
        .getByText(/RAW (ARGUMENTS|RESULT)/)
        .count(),
      0
    )
    await entry(1).getByRole("button", { name: "预览 /sample/file-1.ts" }).press("Enter")
    assert.deepEqual(await page.evaluate(() => window.openedFile), [
      "fixture",
      "m1",
      "t1",
      "/sample/file-1.ts"
    ])
    await entry(0).getByRole("button", { name: "查看原始调用记录" }).press("Enter")
    await page.getByRole("dialog").getByText("RAW ARGUMENTS", { exact: true }).waitFor()
    await page.getByRole("dialog").getByText("RAW RESULT", { exact: true }).waitFor()
    const rawResult = page.getByRole("dialog").getByText("RAW RESULT", { exact: true })
    assert.equal(await rawResult.locator("..").locator("pre").textContent(), `output\n${success}\n${success}\n${truncated}`)
    await page.keyboard.press("Escape")
    await page.evaluate(() => { delete document.body.dataset.lastGroupAnimation })
    await summary.click()
    await page.waitForFunction(() => document.body.dataset.lastGroupAnimation === "compact-details-out")
    await render(4, true)
    await summary.getByText("file-3.ts").waitFor()
    await render(5, true)
    await summary.locator("[data-leaving]").getByText("file-3.ts").waitFor()
    await summary.getByText("command-4").waitFor()
    await summary.locator("[data-leaving]").waitFor({ state: "detached" })
    await summary.click()
    await summary.getByText("工具统计").waitFor()
    await render(500)
    await entry(499).waitFor()
    assert.equal(await entry(499).getAttribute("data-compact-source-message-id"), "m499")
    assert.equal(
      await page.locator(".compact-virtual-items").evaluate((el) => el.clientHeight),
      await page
        .locator(".compact-virtual-items")
        .evaluate((el) => 16 * parseFloat(getComputedStyle(el).lineHeight) + 120)
    )
    assert.ok((await page.locator("[data-compact-call-key]").count()) < 65)
    await render(500, false, 240)
    await entry(240).locator("[data-chat-search-context-hit]").getByText("hit").waitFor()
    assert.equal(await page.locator("[data-chat-message-id]").count(), 0)
    assert.equal(await page.locator("[data-compact-search-hit]").count(), 1)
    assert.equal(await entry(240).getAttribute("data-compact-search-hit"), "")
    assert.equal(await entry(240).getAttribute("data-compact-source-message-id"), "m240")
    const viewport = page.locator(".compact-virtual-items")
    await viewport.hover()
    await page.mouse.wheel(0, -3000)
    await entry(240).waitFor({ state: "detached" })
    const searchScrollTop = await viewport.evaluate((el) => el.scrollTop)
    await render(501, false, 240)
    await page.locator('[data-fixture-count="501"]').waitFor({ state: "attached" })
    assert.ok(Math.abs((await viewport.evaluate((el) => el.scrollTop)) - searchScrollTop) < 50)
    await render(501, false, 240, 0, 1)
    await entry(240).locator("[data-chat-search-context-hit]").waitFor()
    await render(500, false, 0)
    await entry(0).locator("[data-chat-search-context-hit]").waitFor()
    await render(500)
    await viewport.locator("[data-compact-search-hit]").waitFor({ state: "detached" })
    // Let the expanded first row update the estimated list height before jumping to the end.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await viewport.evaluate((el) => (el.scrollTop = el.scrollHeight))
    await entry(499).waitFor()
    await viewport.hover()
    await page.mouse.wheel(0, -1400)
    await page.waitForFunction(() => {
      const el = document.querySelector(".compact-virtual-items")!
      return el.scrollHeight - el.clientHeight - el.scrollTop > 1000
    })
    const at = await viewport.evaluate((el) => el.scrollTop)
    await render(501)
    await page.waitForFunction(() => !document.querySelector('[data-compact-call-key="m500:0"]'))
    assert.ok(Math.abs((await viewport.evaluate((el) => el.scrollTop)) - at) < 50)
    await summary.press("Enter")
    await page.locator(".compact-virtual-items").waitFor({ state: "detached" })

    await render(63, true)
    await summary.press("Enter")
    await entry(62).waitFor()
    const shortViewport = page.locator(".compact-item-list:not(.compact-virtual-items)")
    assert.ok(
      await page.locator("#root").evaluate(el => el.scrollHeight <= el.clientHeight + 1),
      "Expanded tool rows must not add blank scroll space below the transcript"
    )
    assert.equal(await entry(0).locator(".compact-entry-toggle").getAttribute("aria-expanded"), "true")
    await entry(0).getByLabel("命令输出").waitFor()
    await shortViewport.evaluate((el) => (el.scrollTop = 340))
    await page
      .locator(".compact-item-list:not(.compact-virtual-items)[data-fade-top][data-fade-bottom]")
      .waitFor()
    const visibleAnchor = (el: Element) => {
      const top = el.getBoundingClientRect().top
      const row = Array.from(el.querySelectorAll("[data-compact-call-key]")).find(
        (candidate) => candidate.getBoundingClientRect().bottom > top
      )
      return (
        row && {
          key: row.getAttribute("data-compact-call-key"),
          offset: row.getBoundingClientRect().top - top
        }
      )
    }
    const shortAnchor = await shortViewport.evaluate(visibleAnchor)
    assert.ok(shortAnchor?.key)
    await render(64, true)
    await viewport.locator(`[data-compact-call-key="${shortAnchor.key}"]`).waitFor()
    const windowedAnchor = await viewport.evaluate(visibleAnchor)
    assert.equal(windowedAnchor?.key, shortAnchor.key)
    assert.ok(Math.abs(windowedAnchor.offset - shortAnchor.offset) < 2)

    await viewport.evaluate((el) => (el.scrollTop = 670))
    await page.waitForFunction(() => {
      const el = document.querySelector(".compact-virtual-items")
      const row = el?.querySelector('[data-compact-call-key="m23:0"]')
      return row && el.scrollTop === 670
    })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const beforePrepend = await viewport.evaluate(visibleAnchor)
    assert.ok(beforePrepend?.key)
    await render(64, true, -1, 20)
    await viewport.locator(`[data-compact-call-key="${beforePrepend.key}"]`).waitFor()
    const afterPrepend = await viewport.evaluate(visibleAnchor)
    assert.equal(afterPrepend?.key, beforePrepend.key)
    assert.ok(Math.abs(afterPrepend.offset - beforePrepend.offset) < 2)

    await summary.press("Enter")
    await viewport.waitFor({ state: "detached" })

    await render(40)
    await summary.press("Enter")
    const shortTailIsPinned = () => {
      const el = document.querySelector(".compact-item-list:not(.compact-virtual-items)")
      return el && el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 3
    }
    await page.waitForFunction(shortTailIsPinned)
    await render(40, false, -1, 5)
    await entry(-5).waitFor({ state: "attached" })
    await page.waitForFunction(shortTailIsPinned)
    await shortViewport.evaluate(el => { el.style.maxHeight = "none" })
    await page.waitForFunction(() => {
      const el = document.querySelector(".compact-item-list:not(.compact-virtual-items)")
      return el && el.scrollHeight === el.clientHeight &&
        !el.hasAttribute("data-fade-top") && !el.hasAttribute("data-fade-bottom")
    })
    await shortViewport.evaluate(el => { el.style.maxHeight = "" })
    await page.waitForFunction(shortTailIsPinned)

    await render(63, true)
    await entry(62).waitFor()
    await page.waitForFunction(shortTailIsPinned)
    await render(64, true)
    // Check the first virtual frame, without waiting for a later scroll event to repair it.
    const firstFrame = await page.waitForFunction(() => {
      const list = document.querySelector(".compact-virtual-items")
      if (!list) return
      const tail = list.querySelector('[data-compact-call-key="m63:0"]')?.getBoundingClientRect()
      const bounds = list.getBoundingClientRect()
      return { visible: !!tail && tail.top < bounds.bottom && tail.bottom > bounds.top }
    })
    assert.ok((await firstFrame.jsonValue())?.visible, "The pinned tail must be visible on the first virtual frame")

    await render(3)
    await entry(2).getByRole("button", { name: /查看详情/ }).press("Enter")
    await entry(2).locator(".compact-entry-detail").waitFor()
    // Include the last expanded detail's bottom margin in the scrollable content.
    await shortViewport.evaluate(el => {
      el.style.maxHeight = "none"
      el.style.maxHeight = (el.scrollHeight - 4) + "px"
    })
    await page.waitForFunction(() => {
      const el = document.querySelector(".compact-item-list:not(.compact-virtual-items)")
      return el && el.scrollHeight - el.clientHeight === 4 && el.scrollTop === 4 &&
        el.hasAttribute("data-fade-top")
    })
    await summary.press("Enter")
    await shortViewport.waitFor({ state: "detached" })

    for (const count of [40, 80]) {
      await page.evaluate((count) => window.fixture(count, false, -1, true, 0, 0, true), count)
      await page.locator(`[data-fixture-count="${count}"]`).waitFor({ state: "attached" })
      await summary.click()
      const list = count === 40 ? shortViewport : viewport
      await list.locator(`[data-compact-source-message-id="m${count - 1}"]`).waitFor()
      await page.waitForFunction(() => {
        const el = document.querySelector(".compact-item-list")
        return el && el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 3
      })
      const row = entry(count - 6)
      const disclosure = row.locator(".compact-file-disclosure")
      const readPosition = () => disclosure.evaluate((button) => {
        const list = button.closest(".compact-item-list")!
        return {
          top: list.scrollTop,
          height: list.scrollHeight,
          y: button.getBoundingClientRect().top - list.getBoundingClientRect().top
        }
      })
      const before = await readPosition()
      await disclosure.click()
      const preview = row.locator("[data-edit-scroll-preview]")
      await preview.waitFor()
      await page.waitForFunction((height) =>
        document.querySelector(".compact-item-list")!.scrollHeight >= height + 200, before.height
      )
      const open = await readPosition()
      assert.ok(Math.abs(open.top - before.top) <= 1, `expanding an edit in a pinned ${count}-row group`)
      assert.ok(Math.abs(open.y - before.y) <= 1, "the opened edit stays in place")
      await disclosure.click()
      await preview.waitFor({ state: "detached" })
      await page.waitForFunction((height) =>
        document.querySelector(".compact-item-list")!.scrollHeight <= height + 1, before.height
      )
      const closed = await readPosition()
      assert.ok(Math.abs(closed.y - before.y) <= 1, "the closed edit stays in place")
      await page.evaluate((count) => window.fixture(count + 1, true, -1, true, 0, 0, true), count)
      await list.locator(`[data-compact-source-message-id="m${count}"]`).waitFor()
      await page.waitForFunction((height) => {
        const el = document.querySelector(".compact-item-list")!
        return el.scrollHeight > height && el.scrollHeight - el.clientHeight - el.scrollTop < 3
      }, closed.height)
      await summary.click()
      await list.waitFor({ state: "detached" })
    }

    const searchEdits = (reveal: number) => page.evaluate(
      index => window.fixture(64, false, index, true, 0, 0, true), reveal
    )
    await searchEdits(-1)
    await page.locator('[data-fixture-count="64"]').waitFor({ state: "attached" })
    await summary.click()
    await entry(63).waitFor()
    // Measure the virtual rows before searching, so the search jump has no pending row resize.
    await viewport.evaluate(async el => {
      for (let top = 0; top < el.scrollHeight - el.clientHeight; top += 250) {
        el.scrollTop = top
        for (let frame = 0; frame < 6; frame++) await new Promise(requestAnimationFrame)
      }
      el.scrollTop = 270
    })
    const detachedEdit = entry(12).locator(".compact-file-disclosure")
    const detachedPreview = entry(12).locator("[data-edit-scroll-preview]")
    const collapsedHeight = await viewport.evaluate(el => el.scrollHeight)
    await detachedEdit.click()
    await detachedPreview.waitFor()
    await page.waitForFunction(height => document.querySelector(".compact-virtual-items")!.scrollHeight >= height + 200, collapsedHeight)
    await detachedEdit.click()
    await detachedPreview.waitFor({ state: "detached" })
    await page.waitForFunction(height => document.querySelector(".compact-virtual-items")!.scrollHeight <= height + 1, collapsedHeight)
    const detachedAnchor = await page.evaluate(() => window.readEditScrollAnchor())
    assert.ok(detachedAnchor?.key)
    await searchEdits(63)
    const editSearchHit = entry(63).and(page.locator("[data-compact-search-hit]"))
    await editSearchHit.waitFor()
    await searchEdits(-1)
    await editSearchHit.waitFor({ state: "detached" })
    assert.deepEqual(await page.evaluate(() => window.readEditScrollAnchor()), detachedAnchor,
      "closing a detached edit does not let a later search overwrite the saved reading position")
    await summary.click()
    await viewport.waitFor({ state: "detached" })

    await page.evaluate(() => window.fixture(24, false, -1, true))
    const overflow = page.getByRole("button", { name: /展开其余/ })
    await overflow.waitFor()
    await page.setViewportSize({ width: 1000, height: 820 })
    await page.waitForFunction(
      () => document.querySelectorAll(".compact-files .compact-file").length > 4
    )
    const wide = await page.locator(".compact-files .compact-file").count()
    const requestChip = (index: number) => page.getByRole("button", { name: `查看 /sample/file-${index}.ts 的调用`, exact: true })
    assert.equal(await requestChip(0).innerText(), "请求 file-0.ts")
    assert.equal(await requestChip(1).innerText(), "请求 file-1.ts")
    await page.evaluate(() => { window.openedFile = undefined })
    await requestChip(0).press("Enter")
    await entry(0).getByRole("button", { name: "查看 /sample/file-0.ts 的原始调用", exact: true }).press("Enter")
    await page.getByRole("dialog", { name: "原始调用记录" }).waitFor()
    assert.equal(await page.evaluate(() => window.openedFile), undefined)
    await page.keyboard.press("Escape")
    await page.getByRole("dialog", { name: "原始调用记录" }).waitFor({ state: "detached" })
    await summary.press("Enter")
    await requestChip(1).waitFor()
    await page.setViewportSize({ width: 260, height: 820 })
    await page.waitForFunction(
      (previous) => document.querySelectorAll(".compact-files .compact-file").length < previous,
      wide
    )
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    )
    await overflow.press("Enter")
    await entry(23).waitFor()
    assert.equal(await summary.evaluate((el) => el === document.activeElement), true)

    await page.setViewportSize({ width: 650, height: 820 })
    await page.evaluate(() => window.sampleRetriedEdit(true, true, true))
    await page.getByRole("button", { name: "尝试修改 2 次", exact: true }).waitFor()
    await page.evaluate(() => window.sampleRetriedEdit(false))
    const chipBar = page.locator(".compact-files")
    const chips = chipBar.locator(".compact-file")
    await chipBar.getByRole("button", { name: "查看 other.ts 的调用", exact: true }).waitFor()
    await chipBar.getByRole("button", { name: "查看 retry.ts 的调用", exact: true }).waitFor()
    const failedEdit = page.locator('[data-compact-source-message-id="failed"]')
    const multiFileIssue = page.getByRole("button", { name: "尝试修改 3 次（含异常）", exact: true })
    assert.equal(await multiFileIssue.innerText(), "尝试修改 3 次（含异常）")
    await multiFileIssue.press("Enter")
    await failedEdit.getByRole("button", { name: "执行失败", exact: true }).waitFor()
    assert.equal(await failedEdit.getByRole("button", { name: /^查看详情|^预览/ }).count(), 0)
    await multiFileIssue.press("Enter")
    await failedEdit.waitFor({ state: "detached" })
    await page.evaluate(() => window.sampleRetriedEdit(true))
    await chipBar.getByRole("button", { name: "查看 other.ts 的调用", exact: true }).waitFor()
    assert.deepEqual(await chips.allTextContents(), ["请求 retry.ts", "请求 other.ts"])
    await page.evaluate(() => { window.openedFile = undefined })
    await chipBar.getByRole("button", { name: "查看 retry.ts 的调用" }).press("Enter")
    assert.equal(await page.evaluate(() => window.openedFile), undefined)
    const retryStats = page.locator('[data-compact-source-message-id="retry"] .compact-stats')
    await retryStats.getByText("+1", { exact: true }).waitFor()
    assert.equal(await retryStats.innerText(), "+1")
    const retryRow = page.locator('[data-compact-source-message-id="retry"]')
    const toggleEdit = retryRow.locator(".compact-file-disclosure")
    await retryRow.locator(".compact-static-label").click()
    assert.equal(await toggleEdit.getAttribute("aria-expanded"), "true")
    await retryStats.getByText("+1", { exact: true }).click()
    assert.equal(await toggleEdit.getAttribute("aria-expanded"), "false")
    assert.equal(await page.evaluate(() => window.openedFile), undefined)
    const line = retryRow.locator(".compact-line")
    const heading = line.locator("..")
    const bounds = (await heading.boundingBox())!
    const blank = { position: { x: bounds.width - 2, y: bounds.height / 2 } }
    await heading.click(blank)
    assert.equal(await toggleEdit.getAttribute("aria-expanded"), "false")
    assert.equal(await line.evaluate(el => el.matches(":hover")), false)
    await heading.click({ ...blank, button: "right" })
    const editRecord = page.getByRole("dialog", { name: "原始调用记录" })
    await editRecord.waitFor()
    await page.keyboard.press("Escape")
    await editRecord.waitFor({ state: "detached" })
    await retryRow.getByRole("button", { name: "预览 /repo/./retry.ts", exact: true }).click()
    assert.equal(await toggleEdit.getAttribute("aria-expanded"), "false")
    assert.deepEqual(await page.evaluate(() => window.openedFile), [
      "fixture", "retry", "attempt-2", "/repo/./retry.ts"
    ])
    await page.evaluate(() => window.sampleRetriedEdit(true, true))
    const singleFileIssue = page.getByRole("button", { name: "尝试修改 2 次（含异常）", exact: true })
    assert.equal(await singleFileIssue.innerText(), "尝试修改 2 次（含异常）")
    await chipBar.getByRole("button", { name: "查看 retry.ts 的调用" }).waitFor()
    await singleFileIssue.press("Enter")
    await failedEdit.getByRole("button", { name: "执行失败", exact: true }).waitFor()
    await singleFileIssue.press("Enter")
    await failedEdit.waitFor({ state: "detached" })
    await chipBar.getByRole("button", { name: "查看 retry.ts 的调用" }).waitFor()

    await page.evaluate(() => window.sampleRetriedEdit(true, false, false, true))
    const liveGroup = page.locator("[data-summary-group-trigger]")
    await liveGroup.getByText("正在编辑", { exact: true }).waitFor()
    const estimate = liveGroup.locator('[title="预计变更行数（按请求内容）"]')
    await estimate.getByText("+1", { exact: true }).waitFor()
    await estimate.getByText("−1", { exact: true }).waitFor()
    const editContrast = await estimate.evaluate((stats, themes) => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!
      const priorTheme = document.documentElement.dataset.theme
      const colors = themes.map(({ id, background }) => {
        window.applyTestTheme(id)
        return {
          id,
          colors: [background, ...[...stats.children].map(child => getComputedStyle(child).color)]
            .map(color => {
              ctx.fillStyle = color
              ctx.fillRect(0, 0, 1, 1)
              return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3)
            })
        }
      })
      if (priorTheme) window.applyTestTheme(priorTheme)
      return colors
    }, THEME_DEFINITIONS.map(({ id, palette }) => ({ id, background: palette.background })))
    for (const { id, colors: [background, ...counts] } of editContrast) {
      for (const count of counts) {
        const [dark, light] = [luminance(background), luminance(count)].sort((a, b) => a - b)
        const contrast = (light + 0.05) / (dark + 0.05)
        assert.ok(contrast >= 4.5, `${id} edit count contrast: ${contrast}`)
      }
    }
    await liveGroup.press("Enter")
    await page.locator('[data-compact-source-message-id="retry"] .compact-stats').getByText("+1", { exact: true }).waitFor()
    const pendingEdit = page.locator('[data-compact-source-message-id="other"]')
    await pendingEdit.locator('[title="预计变更行数（按请求内容）"]').getByText("−1", { exact: true }).waitFor()
    assert.equal(await pendingEdit.getByRole("button", { name: /^预览|^查看详情/ }).count(), 0)

    await page.setViewportSize({ width: 900, height: 820 })
    for (const sameTarget of [false, true]) {
      await page.evaluate((same) => window.sampleRedirectedEdits(same), sameTarget)
      const redirectSummary = page.locator("[data-summary-group-trigger]")
      const requests = chipBar.getByRole("button", { name: "查看 requested.ts 的调用" })
      await requests.waitFor()
      await page.getByRole("button", { name: "已修改 2 次", exact: true }).waitFor()
      if (!sameTarget) {
        await requests.hover()
        await page.getByRole("tooltip").filter({ hasText: "requested.ts" }).waitFor()
        await page.mouse.move(2, 2)
      }
      await requests.press("Enter")
      assert.equal(await page.evaluate(() => window.openedFile), undefined)
      for (const occurrence of [1, 2]) {
        const row = page.locator(`[data-compact-source-message-id="redirect-${occurrence}"]`)
        const positions = await row.evaluate(element => {
          const label = element.querySelector(".compact-static-label")!.getBoundingClientRect()
          const file = element.querySelector(".compact-file")!.getBoundingClientRect()
          const arrow = element.querySelector(".compact-file-disclosure")!.getBoundingClientRect()
          return { gap: file.left - label.right, arrowAfterFile: arrow.left >= file.right }
        })
        assert.ok(positions.gap >= 0 && positions.gap <= 12, "the hidden chevron consumes no space before the filename")
        assert.equal(positions.arrowAfterFile, true)
        const target = occurrence === 1 || sameTarget ? "actual-a" : "actual-b"
        await row.getByRole("button", { name: `预览 /repo/${target}.ts`, exact: true }).press("Enter")
        assert.deepEqual(await page.evaluate(() => window.openedFile), [
          sameTarget ? "redirect-same" : "redirect-separate", `redirect-${occurrence}`, `edit-${occurrence}`, `/repo/${target}.ts`
        ])
      }
      await redirectSummary.press("Enter")
      const chipNames = sameTarget ? ["actual-a.ts"] : ["actual-a.ts", "actual-b.ts"]
      await chips.getByText(chipNames.at(-1)!, { exact: true }).waitFor()
      assert.deepEqual(await chips.allTextContents(), chipNames)
      assert.equal(await redirectSummary.getAttribute("aria-label"), `已修改 ${chipNames.length} 文件`)
      await chipBar.getByRole("button", { name: `预览 /repo/${chipNames.at(-1)}` }).press("Enter")
      assert.equal((await page.evaluate(() => window.openedFile))?.at(-1), `/repo/${chipNames.at(-1)}`)
      const replacement = await page.evaluate(() => window.openedLegacyReplacement)
      assert.equal(replacement?.before, sameTarget ? "old-1" : "old-2")
      assert.equal(replacement?.after, sameTarget ? "new-1" : "new-2")
      assert.equal(replacement?.occurrences, 1)
      if (sameTarget) {
        await page.evaluate(() => window.sampleRedirectedEdits(true, "/different-root"))
        await requests.waitFor()
        await page.getByRole("button", { name: "已修改 2 次", exact: true }).waitFor()
      }
    }

    for (const sameTarget of [false, true]) {
      const names = sameTarget ? ["actual-a.ts"] : ["actual-a.ts", "actual-b.ts"]
      await page.evaluate(same => {
        window.compactTargetQueries = []
        window.sampleRedirectedEdits(same, "/repo", true, true)
      }, sameTarget)
      const pending = page.getByRole("button", { name: "已修改文件", exact: true })
      await pending.waitFor()
      await page.waitForFunction(() => Boolean(window.finishCompactTargetQuery))
      assert.equal(await chipBar.getByText("requested.ts", { exact: true }).count(), 0,
        "the pending summary must not offer the requested path as the completed file")
      assert.equal(await page.getByRole("button", { name: "已修改 2 次", exact: true }).count(), 0)
      await page.evaluate(() => {
        window.finishCompactTargetQuery?.()
        window.finishCompactTargetQuery = undefined
      })
      const collapsed = page.getByRole("button", { name: `已修改 ${names.length} 文件`, exact: true })
      await collapsed.waitFor()
      assert.equal(await collapsed.getAttribute("aria-expanded"), "false")
      await chips.getByText(names.at(-1)!, { exact: true }).waitFor()
      assert.deepEqual(await chips.allTextContents(), names)
      await page.evaluate(same => window.sampleRedirectedEdits(same, "/repo", true), sameTarget)
      assert.deepEqual(await page.evaluate(() => window.compactTargetQueries), [
        [["redirect-1", "edit-1"], ["redirect-2", "edit-2"]]
      ])
    }

    await page.evaluate(() => {
      window.compactTargetQueries = []
      window.sampleRedirectedEdits(false, "/repo", true)
    })
    const lostTarget = chipBar.getByRole("button", { name: "预览 /repo/actual-a.ts", exact: true })
    await lostTarget.waitFor()
    await page.evaluate(() => { delete window.trustedEditPaths?.["redirect-1"] })
    await lostTarget.press("Enter")
    const lostRequest = chipBar.getByRole("button", { name: "查看 requested.ts 的调用", exact: true })
    await lostRequest.waitFor()
    assert.equal(await lostRequest.innerText(), "请求 requested.ts")
    assert.equal(await page.evaluate(() => window.openedFile), undefined)
    const retainedTarget = chipBar.getByRole("button", { name: "预览 /repo/actual-b.ts", exact: true })
    await retainedTarget.press("Enter")
    assert.equal((await page.evaluate(() => window.openedFile))?.at(-1), "/repo/actual-b.ts")
    assert.equal(await page.evaluate(() => window.compactTargetQueries.length), 1)

    await page.evaluate(() => {
      window.compactTargetQueries = []
      window.sampleRedirectedEdits(false, "/repo", true, false, true)
    })
    await chipBar.getByRole("button", { name: "预览 /repo/actual-a.ts", exact: true }).waitFor({ timeout: 3000 })
    assert.deepEqual(await page.evaluate(() => window.compactTargetQueries), [[["redirect-1", "edit-1"]]])

    for (const tool of ["write_file", "edit_file"] as const) {
      await page.evaluate(name => window.sampleStandaloneFile(name, true), tool)
      const row = page.locator('[data-compact-source-message-id="file-owner"]')
      await row.waitFor()
      await page.waitForFunction(() => Boolean(window.finishStandaloneFileReview))
      assert.equal(await row.getByText("requested.ts", { exact: true }).count(), 0)
      assert.equal(await row.getByRole("button", { name: /^预览 / }).count(), 0)
      const rawRecord = row.getByRole("button", { name: "查看原始调用记录", exact: true })
      await rawRecord.focus()
      await page.evaluate(() => window.finishStandaloneFileReview?.())
      const filename = row.getByRole("button", { name: "预览 /repo/actual.ts", exact: true })
      await filename.waitFor()
      assert.equal(await rawRecord.evaluate(el => el === document.activeElement), true, "resolving the filename preserves keyboard focus")
      assert.equal(await row.locator(".compact-stats").count(), 0, "a path is sufficient without line counts")
      assert.deepEqual(await page.evaluate(() => window.standaloneFileReviews), [
        ["standalone-" + tool + "-true", "file-owner", "file-call"]
      ])
      assert.deepEqual(await page.evaluate(() => window.compactTargetQueries), [])
      await filename.press("Enter")
      assert.deepEqual(await page.evaluate(() => window.openedFile), [
        "standalone-" + tool + "-true", "file-owner", "file-call", "/repo/actual.ts"
      ])
    }

    await page.evaluate(() => window.sampleStandaloneFile("edit_file", false))
    await page.waitForFunction(() => Boolean(window.finishStandaloneFileReview))
    await page.evaluate(() => window.finishStandaloneFileReview?.())
    const original = page.getByRole("button", { name: "查看 requested.ts 的原始调用", exact: true })
    assert.equal(await original.innerText(), "请求 requested.ts")
    await original.press("Enter")
    await page.getByRole("dialog", { name: "原始调用记录" }).waitFor()
    assert.equal(await page.getByRole("button", { name: "预览 requested.ts", exact: true }).count(), 0)
    assert.equal(await page.evaluate(() => window.openedFile), undefined)
    await page.keyboard.press("Escape")
    await page.getByRole("dialog", { name: "原始调用记录" }).waitFor({ state: "detached" })

    await page.evaluate(() => window.sampleRedirectedEdits(false, "C:/Repo", true))
    const caseAliases = page.getByRole("button", { name: "已修改 2 次", exact: true })
    await caseAliases.waitFor()
    assert.equal(await chips.count(), 0, "uncertain case aliases do not claim two distinct files")
    await caseAliases.press("Enter")
    await page.getByRole("button", { name: "预览 C:/Repo/Report.ts", exact: true }).waitFor()
    await page.getByRole("button", { name: "预览 C:/Repo/report.ts", exact: true }).waitFor()

    await page.setViewportSize({ width: 650, height: 820 })
    await page.evaluate(() => window.sampleReadAndEdit())
    const singleConfirmedEdit = page.getByRole("button", { name: "已查阅 1 项，已修改 1 文件", exact: true })
    await singleConfirmedEdit.waitFor({ timeout: 3000 })
    assert.equal(await singleConfirmedEdit.getAttribute("aria-expanded"), "false")
    await singleConfirmedEdit.press("Enter")
    assert.equal(await singleConfirmedEdit.getAttribute("aria-expanded"), "true")
    const compactFileRows = page.locator('[data-compact-call-key="read"], [data-compact-call-key="edit"]')
    assert.equal(await compactFileRows.count(), 2)
    for (const row of await compactFileRows.all()) {
      assert.equal(await row.locator(".compact-static-label").isVisible(), true)
    }
    const mixedRead = compactFileRows.first().getByRole("button", { name: "预览 sample.ts" })
    const mixedRequest = compactFileRows.last().getByRole("button", { name: "查看 sample.ts 的原始调用" })
    assert.equal(await mixedRequest.innerText(), "请求 sample.ts")
    await mixedRequest.press("Enter")
    await page.getByRole("dialog", { name: "原始调用记录" }).waitFor()
    assert.equal(await page.evaluate(() => window.openedFile), undefined)
    await page.keyboard.press("Escape")
    await page.getByRole("dialog", { name: "原始调用记录" }).waitFor({ state: "detached" })
    await page.setViewportSize({ width: 320, height: 820 })
    for (const row of await compactFileRows.all()) {
      assert.equal(await row.locator(".compact-static-label").isVisible(), false)
    }
    assert.equal(await mixedRead.isVisible(), true)
    assert.equal(await mixedRequest.isVisible(), true)
    await page.setViewportSize({ width: 650, height: 820 })
    for (const row of await compactFileRows.all()) {
      assert.equal(await row.locator(".compact-static-label").isVisible(), true)
    }
    assert.equal(await singleConfirmedEdit.getAttribute("aria-expanded"), "true")

    await page.evaluate(() => window.sampleWorkflowFiles())
    const exactWorkflowFile = page.getByRole("button", { name: "打开请求路径 /repo/exact.ts" })
    assert.equal(await exactWorkflowFile.innerText(), "请求 exact.ts")
    await exactWorkflowFile.press("Enter")
    await page.locator('[data-compact-source-message-id="workflow-0"]')
      .getByRole("button", { name: "查看原始调用记录" }).press("Enter")
    const workflowRecord = page.getByRole("dialog", { name: "原始调用记录" })
    await workflowRecord.locator("pre").filter({ hasText: "Successfully wrote to '/repo/exact.ts'" }).waitFor()
    const movedFocus = await workflowRecord.getByRole("button", { name: "Close", exact: true })
      .evaluate((element) => new Promise<boolean>((resolve) => {
        const close = element as HTMLButtonElement
        const next = document.querySelector<HTMLButtonElement>('button[aria-label="查看 relative.ts 的原始调用"]')!
        const dialog = close.closest('[role="dialog"]')!
        const observer = new MutationObserver(() => {
          if (dialog.isConnected) return
          observer.disconnect()
          next.focus()
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.activeElement === next)))
        })
        observer.observe(document.body, { childList: true, subtree: true })
        close.click()
      }))
    assert.equal(movedFocus, true, "closing a record keeps focus that has already moved to the next tool")
    await workflowRecord.waitFor({ state: "detached" })
    for (const [path, result] of [
      ["relative.ts", "Successfully replaced 1 occurrence(s) in 'relative.ts'"],
      ["/worktree/outside.ts", "Successfully wrote to '/worktree/outside.ts'"]
    ]) {
      await page.getByRole("button", { name: `查看 ${path} 的原始调用` }).press("Enter")
      const record = page.getByRole("dialog", { name: "原始调用记录" })
      await record.locator("pre").filter({ hasText: result }).waitFor()
      await page.keyboard.press("Escape")
      await record.waitFor({ state: "detached" })
    }
    assert.deepEqual(await page.evaluate(() => window.workflowAuthorizationCalls), [])
    assert.deepEqual(await page.evaluate(() => window.workflowFilePreview), [
      { filePath: "/repo/exact.ts", trigger: "打开请求路径 /repo/exact.ts" }
    ])
    await page.getByRole("button", { name: "查看 ./read.ts 的原始调用" }).press("Enter")
    await workflowRecord.getByText("child read result", { exact: true }).first().waitFor()
    await workflowRecord.getByRole("button", { name: "在父工作区打开请求路径" }).click()
    await workflowRecord.waitFor({ state: "detached" })
    const workflowRead = page.getByRole("button", { name: "打开请求路径 /repo/absolute.ts" })
    assert.equal(await workflowRead.innerText(), "absolute.ts")
    await workflowRead.press("Enter")
    assert.deepEqual(await page.evaluate(() => window.workflowAuthorizationCalls), [])
    assert.deepEqual(await page.evaluate(() => window.workflowFilePreview), [
      { filePath: "/repo/exact.ts", trigger: "打开请求路径 /repo/exact.ts" },
      { filePath: "/repo/read.ts", trigger: "查看 ./read.ts 的原始调用" },
      { filePath: "/repo/absolute.ts", trigger: "打开请求路径 /repo/absolute.ts" }
    ])

    await page.evaluate(() => window.sampleWorkflowFiles("worker"))
    await page.getByRole("button", { name: "预览 relative.ts", exact: true }).waitFor()
    const externalWorkerFile = page.getByRole("button", { name: "查看 /worktree/outside.ts 的原始调用" })
    await externalWorkerFile.press("Enter")
    await workflowRecord.locator("pre").filter({ hasText: "Successfully wrote to '/worktree/outside.ts'" }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.workflowAuthorizationCalls), [])
    await page.keyboard.press("Escape")
    await workflowRecord.waitFor({ state: "detached" })

    await page.evaluate(() => window.sampleWorkflowFiles("subagent"))
    await page.getByRole("button", { name: "查看 /large_tool_results/output.txt 的原始调用" }).click()
    await workflowRecord.getByText("managed tool result", { exact: true }).first().waitFor()
    assert.deepEqual(await page.evaluate(() => window.workflowAuthorizationCalls), [])
    await page.keyboard.press("Escape")
    await workflowRecord.waitFor({ state: "detached" })

    await page.evaluate(() => window.sampleReferenceRows(false))
    const commandRejectedSummary = "已查阅 7 项，尝试执行 2 命令（含异常）"
    await page.getByRole("button", { name: commandRejectedSummary, exact: true }).waitFor()
    await page.evaluate(() => window.sampleReferenceRows())
    const reference = (index: number) => page.locator('[data-compact-call-key="r' + index + '"]')
    await reference(0).waitFor()
    const mixedIssueSummary = "尝试查阅 7 项，尝试执行 2 命令（含异常）"
    assert.equal(await page.getByRole("button", { name: mixedIssueSummary, exact: true }).innerText(), mixedIssueSummary)
    await reference(8).getByText("已执行", { exact: true }).waitFor()
    await reference(9).getByText("执行", { exact: true }).waitFor()
    await reference(9).getByText("已拒绝", { exact: true }).waitFor()
    assert.equal(await reference(9).getByText("已执行", { exact: true }).count(), 0)
    // The desktop opens the group over 300ms. Wait for its actual animation before
    // aiming at the second row; the moving clip can otherwise scroll under the pointer.
    await page.locator(".compact-details").evaluate(async (panel) => {
      await Promise.all(panel.getAnimations().map((animation) => animation.finished))
    })
    for (const index of [0, 1]) {
      await reference(index).getByText(index === 0 ? "已读取" : "读取", { exact: true }).waitFor()
      assert.equal(await reference(index).locator("button[aria-expanded]").count(), 0)
      await reference(index)
        .getByRole("button", { name: "预览 src/doc-" + index + ".ts" })
        .press("Enter")
      assert.deepEqual(await page.evaluate(() => window.openedFile), [
        "fixture",
        `r${index}`,
        index === 0 ? "c0" : undefined,
        "src/doc-" + index + ".ts"
      ])
    }
    await reference(1).getByText("执行失败").hover()
    await page.getByRole("tooltip").getByText("fixture missing file").waitFor()
    await page.locator(".compact-failure-tooltip > button").click()
    assert.equal(await page.evaluate(() => window.copiedFailure), "fixture missing file")
    await page.mouse.move(250, 760)
    await page.evaluate(() => { window.copiedFailure = undefined })
    await reference(1).getByText("执行失败").press("Space")
    await page.waitForFunction(() => window.copiedFailure === "fixture missing file")
    const failedOutput = Array.from({ length: 40 }, (_, i) => `output-${i + 1}`).join("\n")
    const failedRawResult = `${failedOutput}\n[stderr] test error\n[Command failed with exit code 7]\n${truncated}`
    await page.evaluate((result) => window.sampleReferenceRows(true, result), failedRawResult)
    const failure = reference(8).getByRole("button", { name: "执行失败", exact: true })
    await failure.waitFor()
    const previousViewport = page.viewportSize()!
    await page.setViewportSize({ width: 320, height: previousViewport.height })
    assert.ok(await reference(8).locator(".compact-target > span").evaluate(
      (command) => command.scrollWidth > command.clientWidth
    ), "the long command should truncate")
    assert.ok(await failure.evaluate((button) => {
      const range = document.createRange()
      range.selectNodeContents(button)
      const text = range.getBoundingClientRect()
      return text.right <= Math.min(button.getBoundingClientRect().right, button.parentElement!.getBoundingClientRect().right)
    }), "the failure label should fit inside the compact row")
    await page.setViewportSize(previousViewport)
    await reference(8).getByRole("button", { name: /查看详情/ }).press("Enter")
    const terminalOutput = reference(8).getByLabel("命令输出")
    assert.equal(
      await terminalOutput.innerText(),
      `Exit code 7\n${failedOutput}\n[stderr] test error\n${truncated}`
    )
    const topEdge = terminalOutput.and(page.locator("[data-fade-top]"))
    const bottomEdge = terminalOutput.and(page.locator("[data-fade-bottom]"))
    await bottomEdge.waitFor({ timeout: 1500 })
    assert.match(
      await terminalOutput.evaluate((el) => getComputedStyle(el).maskImage),
      /transparent|rgba\(0, 0, 0, 0\)/
    )
    assert.equal(await topEdge.count(), 0)
    await terminalOutput.evaluate((el) => { el.scrollTop = el.clientHeight })
    await topEdge.waitFor()
    await bottomEdge.waitFor()
    await terminalOutput.evaluate((el) => { el.scrollTop = el.scrollHeight })
    await bottomEdge.waitFor({ state: "detached" })
    assert.equal(await topEdge.count(), 1)
    await terminalOutput.evaluate((el) => { el.scrollTop = 0 })
    await topEdge.waitFor({ state: "detached" })
    assert.equal(await bottomEdge.count(), 1)
    await reference(8).getByRole("button", { name: "执行失败", exact: true }).press("Space")
    await page.waitForFunction((result) => window.copiedFailure === result, failedRawResult)
    await page.evaluate(() => window.sampleReferenceRows())
    for (const index of [2, 3, 4, 5, 6]) {
      assert.equal(await reference(index).locator(".compact-entry-toggle").count(), 0)
    }
    await reference(4).getByText("列出 docs", { exact: true }).waitFor()
    await reference(2).locator(".compact-static-label").click({ button: "right" })
    const callRecord = page.getByRole("dialog", { name: "原始调用记录" })
    await callRecord.getByText("RAW RESULT", { exact: true }).waitFor()
    await callRecord.getByText("RAW ARGUMENTS", { exact: true }).waitFor()
    await page.keyboard.press("Escape")
    await callRecord.waitFor({ state: "detached" })
    await reference(2).getByRole("button", { name: "查看原始调用记录" }).press("Enter")
    await callRecord.getByText("RAW RESULT", { exact: true }).waitFor()
    await page.keyboard.press("Escape")
    const tsIcon = reference(0).locator("img")
    assert.equal(
      await tsIcon.evaluate((el) => (el as HTMLImageElement).src.split("#").at(-1)),
      "typescript"
    )
    assert.ok(
      await tsIcon.evaluate(async (el) => {
        await (el as HTMLImageElement).decode()
        return (el as HTMLImageElement).naturalWidth === 16
      })
    )
    await reference(6).getByText("https://example.test/report").waitFor()
    await reference(7).getByText("持续了几秒").waitFor()
    await reference(7).getByRole("button").press("Space")
    await reference(7).getByText("reasoning body").waitFor()
    const themeColors = await reference(0).evaluate((element, themes) => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!
      return themes.map(({ id, palette }) => {
        window.applyTestTheme(id)
        const [background, label, foreground, expected, panel, expectedPanel] = [
          palette.background,
          getComputedStyle(element.querySelector(".compact-static-label")!).color,
          getComputedStyle(element.querySelector(".compact-file")!).color, palette.foreground,
          getComputedStyle(element).getPropertyValue("--compact-panel"), palette.backgroundElevated
        ].map(color => {
          ctx.fillStyle = color
          ctx.fillRect(0, 0, 1, 1)
          return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3)
        })
        return { id, background, label, foreground, expected, panel, expectedPanel }
      })
    }, THEME_DEFINITIONS.map(({ id, palette }) => ({ id, palette })))
    function luminance(color: number[]): number {
      return color.reduce((sum, channel, index) => {
        const c = channel / 255
        return sum + [0.2126, 0.7152, 0.0722][index] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      }, 0)
    }
    for (const theme of themeColors) {
      assert.deepEqual(theme.foreground, theme.expected, theme.id)
      assert.deepEqual(theme.panel, theme.expectedPanel, theme.id)
      for (const surface of [theme.background, theme.panel]) {
        const [dark, light] = [luminance(surface), luminance(theme.label)].sort((a, b) => a - b)
        const contrast = (light + 0.05) / (dark + 0.05)
        assert.ok(contrast >= 4.5, `${theme.id} secondary text contrast: ${contrast}`)
      }
    }
    await page.evaluate(() => window.sampleLiveCode(false, true))
    await page.getByRole("button", { name: "已查阅 1 项，执行 1 命令", exact: true }).waitFor()
    await page.evaluate(() => window.sampleLiveCode(false))
    const liveCode = page.locator("[data-summary-group-trigger]")
    await liveCode.getByText("正在执行").waitFor()
    await liveCode.getByText("return 1").waitFor()
    await page.evaluate(() => window.sampleLiveCode(true))
    await liveCode.getByText("执行失败").waitFor()
    await page.evaluate(() => window.sampleCommandBatch("queued"))
    const commands = page.locator('[data-compact-source-message-id="batch"]')
    await commands.first().getByText("正在执行", { exact: true }).waitFor()
    const second = commands.nth(1)
    await second.getByRole("button", { name: /查看详情 · 等待执行 second/ }).click()
    assert.equal(await second.getByText("没有输出。").count(), 0)
    await page.evaluate(() => window.sampleCommandBatch("running"))
    await second.getByText("正在执行", { exact: true }).waitFor()
    assert.equal(await second.getByText("没有输出。").count(), 0)
    await page.evaluate(() => window.sampleCommandBatch("completed"))
    await second.getByText("已执行", { exact: true }).waitFor()
    await second.getByText("没有输出。", { exact: true }).waitFor()
    await page.evaluate(() => window.sampleBtwReplay())
    const replayReasoning = page.locator('[data-compact-call-key="replay-reasoning"]')
    await replayReasoning.getByText("Checking the final detail", { exact: true }).waitFor()
    await replayReasoning.getByRole("button").press("Enter")
    assert.equal(await replayReasoning.locator(".compact-entry-detail").innerText(), "Checking the final detail")
    const longThought = Array.from({ length: 80 }, (_, i) => `**step ${i}**`).join("\n")
    await page.evaluate(text => window.sampleBtwReplay(false, text), longThought)
    const thought = replayReasoning.getByLabel("思考内容")
    await thought.locator(".compact-reasoning-text").filter({ hasText: "**step 79**" }).waitFor()
    await page.waitForFunction(() => {
      const el = document.querySelector(".compact-reasoning-body")!
      return el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 3
    })
    assert.ok(await thought.evaluate(el => el.clientHeight <= 240))
    await thought.evaluate(el => { el.scrollTop = 0 })
    await thought.and(page.locator("[data-fade-bottom]")).waitFor()
    await page.evaluate(text => window.sampleBtwReplay(false, text + "\nnext"), longThought)
    await thought.getByText(/next/).waitFor()
    assert.equal(await thought.evaluate(el => el.scrollTop), 0)
    const duration = replayReasoning.getByText(/^持续了 \d+ 秒$/)
    const firstTime = await duration.innerText()
    await replayReasoning.getByText(firstTime, { exact: true }).waitFor({ state: "hidden" })
    await page.evaluate(() => window.sampleBtwReplay(true))
    await replayReasoning.getByRole("button").press("Enter")
    await duration.waitFor()
    await page.evaluate(() => window.sampleBtwReplay(true, "**literal**" + "x".repeat(70000) + "**end**"))
    if (!await thought.isVisible()) await replayReasoning.getByRole("button").first().click()
    await replayReasoning.getByRole("button", { name: "展开全文" }).click()
    assert.equal(await thought.locator(".compact-reasoning-text").textContent(), "**literal**" + "x".repeat(70000) + "**end**")
    assert.equal(await thought.evaluate(el => el.scrollTop), 0)
    await replayReasoning.getByRole("button", { name: "收起长内容" }).click()
    assert.ok((await thought.textContent())!.length < 65536)


    await page.evaluate(() =>
      window.sampleIcons([
        "C:\\project\\README.md",
        "tsconfig.base.json",
        ".env.local",
        "app.vue",
        "file.jenkins",
        "misc.unrecognized",
        "file.txt"
      ])
    )
    const iconSamples = page.locator("#root > .compact-file-icon")
    await iconSamples.first().waitFor()
    assert.deepEqual(
      await iconSamples.evaluateAll((nodes) =>
        nodes.map((el) => (el as HTMLImageElement).src.split("#").at(-1))
      ),
      ["readme", "tsconfig", "settings", "vue", "i-jenkins", "i-unrecognized", "document"]
    )
    const fallbackImages = await iconSamples.evaluateAll(async (nodes) => {
      const [unknown, documentIcon] = nodes.slice(-2) as HTMLImageElement[]
      await Promise.all([unknown.decode(), documentIcon.decode()])
      return [unknown, documentIcon].map((icon) => {
        const canvas = document.createElement("canvas")
        canvas.width = canvas.height = 16
        canvas.getContext("2d")!.drawImage(icon, 0, 0, 16, 16)
        return canvas.toDataURL()
      })
    })
    assert.equal(fallbackImages[0], fallbackImages[1])
    await render(1, true)
    await entry(0).locator(".compact-entry-toggle").press("Enter")
    await entry(0).locator(".compact-entry-detail").waitFor()
    await render(2, true)
    assert.equal(await summary.getAttribute("aria-expanded"), "false")
    await summary.press("Enter")
    await entry(0).locator(".compact-entry-detail").waitFor()
    await summary.press("Enter")
    await page.locator(".compact-details").waitFor({ state: "detached" })
    await summary.press("Enter")
    await entry(0).locator(".compact-entry-detail").waitFor()
    // Settings leave search mounted with the same query and no new transcript frame.
    await page.evaluate(() => window.sampleSearchMode(false))
    const search = page.getByPlaceholder("在当前会话中搜索")
    await search.fill("unique-tool-command")
    await page.getByText(/^[12]\/2$/).waitFor()
    await page.evaluate(() => window.sampleSearchMode(true))
    await page.locator('[data-search-mode="compact"]').waitFor()
    await page.getByText(/^[12]\/2$/).waitFor()
    assert.equal(await search.inputValue(), "unique-tool-command")
    await page.evaluate(() => window.sampleSearchMode(false))
    await page.locator('[data-search-mode="classic"]').waitFor()
    await page.getByText(/^[12]\/2$/).waitFor()
    await search.fill("local-only-search-hit")
    await page.getByText("1/1", { exact: true }).waitFor()
    await page.evaluate(() => window.sampleSearchMode(true, false, true))
    await page.locator('[data-search-mode="compact"]').waitFor()
    await page.getByText("1/1", { exact: true }).waitFor()
    await page.evaluate(() => window.sampleSearchMode(true))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.locator("[data-chat-search-overlay] [aria-live]").innerText(), "1/1",
      "settling the reading anchor must preserve matches found only in the local transcript")
    await page.evaluate(() => window.sampleSearchMode(false))
    await page.locator('[data-search-mode="classic"]').waitFor()
    await search.fill("preserved-search-hit")
    const nextHit = page.getByRole("button", { name: "下一个匹配" })
    const previousHit = page.getByRole("button", { name: "上一个匹配" })
    const expectBodyHit = (occurrence: number) => page.waitForFunction((offset) =>
      [...CSS.highlights.values()].some(highlight => highlight.priority === 1 &&
        [...highlight].some(range => range.startOffset === offset &&
          range.startContainer.parentElement?.closest('[data-chat-message-id="body"]'))), occurrence)
    const searchStatus = page.locator("[data-chat-search-overlay] [aria-live]")
    await page.getByText(/^[123]\/3$/).waitFor()
    const initialMatch = await searchStatus.innerText()
    if (initialMatch === "1/3") await nextHit.click()
    if (initialMatch === "3/3") await previousHit.click()
    await page.getByText("2/3", { exact: true }).waitFor()
    await expectBodyHit(0)
    await page.evaluate(() => window.sampleSearchMode(true))
    await page.locator('[data-search-mode="compact"]').waitFor()
    await page.getByText(/^[123]\/3$/).waitFor()
    assert.equal(await searchStatus.innerText(), "2/3")
    await expectBodyHit(0)
    await page.evaluate(() => window.sampleSearchMode(false))
    await page.locator('[data-search-mode="classic"]').waitFor()
    await page.getByText(/^[123]\/3$/).waitFor()
    assert.equal(await searchStatus.innerText(), "2/3")
    await expectBodyHit(0)
    await nextHit.click()
    await page.getByText("3/3", { exact: true }).waitFor()
    await expectBodyHit("preserved-search-hit first / ".length)
    await previousHit.click()
    await page.getByText("2/3", { exact: true }).waitFor()
    await expectBodyHit(0)
    await page.evaluate(() => window.sampleSearchMode(true, true))
    await page.locator('[data-search-mode="compact"]').waitFor()
    await search.fill("preserved-search-hit")
    await page.getByText(/^[123]\/3$/).waitFor()
    const foldedMatch = await searchStatus.innerText()
    if (foldedMatch === "1/3") await nextHit.click()
    if (foldedMatch === "3/3") await previousHit.click()
    const excerpt = page.locator("[data-chat-search-context-hit]")
    const expectExcerptHighlight = () => page.waitForFunction(() =>
      [...CSS.highlights.values()].some(highlight => highlight.priority === 1 &&
        [...highlight].some(range => range.startContainer instanceof Element &&
          range.startContainer.matches("[data-chat-search-context-hit]"))))
    await excerpt.waitFor()
    assert.equal(await excerpt.textContent(), "preserved-search-hit")
    await expectExcerptHighlight()
    await page.evaluate(() => window.sampleSearchMode(false, true))
    await page.locator('[data-search-mode="classic"]').waitFor()
    await page.getByText("2/3", { exact: true }).waitFor()
    await excerpt.waitFor()
    assert.equal(await excerpt.textContent(), "preserved-search-hit")
    await expectExcerptHighlight()
    await page.evaluate(() => window.sampleSearchMode(true, true))
    await page.locator('[data-search-mode="compact"]').waitFor()
    await page.getByText("2/3", { exact: true }).waitFor()
    await excerpt.waitFor()
    await expectExcerptHighlight()
    await search.fill("no-such-search-hit")
    await excerpt.waitFor({ state: "detached" })
    await page.evaluate(() => window.sampleGlobalToolSearch())
    await page.locator('[data-global-search-finished="true"]').waitFor()
    await page.getByText("2/2", { exact: true }).waitFor()
    await page.waitForFunction(() => [...CSS.highlights.values()].some(highlight =>
      highlight.priority === 1 && [...highlight].some(range =>
        range.startContainer.parentElement?.closest('[data-chat-message-id="matched-tool"]'))))
    await page.evaluate(() => window.sampleGlobalToolSearch(true))
    await page.locator('[data-reveal-count="1"]').waitFor()
    await page.getByRole("button", { name: "Use compact tools" }).click()
    await page.locator('[data-global-search-finished="cancelled"][data-reveal-count="1"]').waitFor()
    await page.getByRole("button", { name: "Finish old reveal" }).click()
    await page.getByText(/^[12]\/2$/).waitFor()
    assert.equal(await page.locator("#mode-search-viewport").getAttribute("data-global-search-finished"), "cancelled")
    assert.equal(await search.inputValue(), "fixture-match-dir")
    const showThread = async (threadId: string) => {
      await page.evaluate((id) => window.sampleThreadReading(id), threadId)
      await page.getByText("Answer for " + threadId).waitFor()
    }
    await page.emulateMedia({ reducedMotion: "reduce" })
    await showThread("A")
    const worked = page.getByRole("button", { name: /^已工作/ })
    const commandGroup = page.locator("[data-summary-group-trigger]")
    await worked.press("Enter")
    await commandGroup.press("Enter")
    const inner = page.locator("#reading-thread .compact-virtual-items")
    const lastCommand = inner.locator('[data-compact-source-message-id="run-69"]')
    await lastCommand.locator(".compact-entry-toggle").press("Enter")
    await lastCommand.getByLabel("命令输出").waitFor()
    await inner.evaluate((el) => { el.scrollTop = 850 })
    await lastCommand.waitFor({ state: "detached" })
    // Leave a rendered range to which the new window can resolve the reading anchor.
    await page.waitForFunction(() => {
      const scroller = document.querySelector("#reading-thread .compact-virtual-items")
      if (!scroller) return false
      const viewport = scroller.getBoundingClientRect()
      return [...scroller.querySelectorAll("[data-compact-call-key]")].some(el => {
        const row = el.getBoundingClientRect()
        return row.bottom > viewport.top && row.top < viewport.bottom
      })
    })
    const firstVisible = (element: HTMLElement) => {
      const viewport = element.getBoundingClientRect()
      const row = [...element.querySelectorAll<HTMLElement>("[data-compact-call-key]")]
        .find(el => {
          const bounds = el.getBoundingClientRect()
          return bounds.bottom > viewport.top && bounds.top < viewport.bottom
        })
      const bounds = row?.getBoundingClientRect()
      return bounds ? { key: row?.dataset.compactCallKey, offset: bounds.top - viewport.top, height: bounds.height } : null
    }
    const savedInner = await inner.evaluate(firstVisible)
    assert.ok(savedInner?.key && savedInner.offset > -savedInner.height && savedInner.height < 40)
    await page.emulateMedia({ reducedMotion: "no-preference" })
    const panel = page.locator("#reading-thread .compact-details")
    // Dismissing a temporary search reveal must preserve the preceding manual reading position.
    await page.evaluate(() => window.sampleThreadReading("A", "run-4::cmb-tool-call:0:call-4"))
    await inner.locator('[data-compact-source-message-id="run-4"]').waitFor()
    await panel.evaluate(el => el.addEventListener("animationstart", event => {
      if (event.target !== el || event.animationName !== "compact-details-out") return
      document.querySelector<HTMLButtonElement>("#reading-thread [data-summary-group-trigger]")!.click()
    }, { once: true }))
    await commandGroup.press("Enter")
    await page.waitForFunction(() =>
      document.querySelector("#reading-thread [data-summary-group-trigger]")?.getAttribute("aria-expanded") === "true")
    await panel.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)))
    assert.deepEqual(await inner.evaluate(firstVisible), savedInner, "reopening during search dismissal preserves the reading anchor")
    // Switching to a full-width side pane hides the mounted conversation even during a close.
    await page.evaluate(() => {
      const controller = new AbortController()
      document.addEventListener("animationstart", event => {
        if (event.animationName !== "compact-details-out") return
        controller.abort()
        document.getElementById("reading-thread")!.style.display = "none"
      }, { signal: controller.signal })
    })
    await commandGroup.press("Enter")
    await panel.waitFor({ state: "detached", timeout: 3000 })
    assert.equal(await page.locator("#reading-thread").evaluate(el => getComputedStyle(el).display), "none")
    await page.evaluate(() => { document.getElementById("reading-thread")!.style.display = "" })
    await commandGroup.press("Enter")
    await panel.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)))
    assert.deepEqual(await inner.evaluate(firstVisible), savedInner, "hiding the closing list preserves its reading position")
    await showThread("B")
    assert.equal(await worked.getAttribute("aria-expanded"), "false")
    await worked.press("Enter")
    assert.equal(await commandGroup.getAttribute("aria-expanded"), "false")
    await commandGroup.press("Enter")
    assert.equal(await lastCommand.locator(".compact-entry-toggle").getAttribute("aria-expanded"), "false")
    // Evict A's transcript projection before returning to the same open detail and scroll anchor.
    for (const threadId of ["C", "D", "E", "F", "G"]) await showThread(threadId)
    await showThread("A")
    assert.equal(await worked.getAttribute("aria-expanded"), "true")
    assert.equal(await commandGroup.getAttribute("aria-expanded"), "true")
    await inner.waitFor()
    assert.equal(await panel.evaluate(el => getComputedStyle(el).animationName), "none",
      "restoring an open group should not grow it from zero height again")
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const restored = await inner.evaluate(firstVisible)
      if (restored?.key === savedInner.key && Math.abs(restored.offset - savedInner.offset) <= 2) break
      if (attempt === 29) assert.deepEqual(restored, savedInner)
      await page.evaluate(() => new Promise(requestAnimationFrame))
    }
    await inner.evaluate((el) => { el.scrollTop = el.scrollHeight })
    await lastCommand.waitFor()
    assert.equal(await lastCommand.locator(".compact-entry-toggle").getAttribute("aria-expanded"), "true")
    await lastCommand.getByLabel("命令输出").waitFor()

    await page.clock.install()
    await page.evaluate(() => window.sampleTimedReasoning())
    const timedGroup = page.locator("[data-compact-group]")
    const timedSummary = timedGroup.locator("[data-summary-group-trigger]")
    const timedReasoning = timedGroup.locator('[data-compact-source-message-id="timed-reasoning"]')
    const timedDuration = timedReasoning.getByText(/^持续了 \d+ 秒$/)
    const elapsedSeconds = async () => Number((await timedDuration.innerText()).match(/\d+/)![0])
    await timedSummary.getByText("正在思考", { exact: true }).waitFor()
    await page.clock.fastForward(3_500)
    await timedSummary.press("Enter")
    await timedReasoning.getByRole("button").press("Enter")
    assert.ok(await elapsedSeconds() >= 4, "opening reasoning includes time spent in the collapsed group")

    await page.evaluate(() => window.sampleTimedReasoning(false, false))
    await timedGroup.waitFor({ state: "detached" })
    await page.clock.fastForward(2_000)
    await page.evaluate(() => window.sampleTimedReasoning())
    await timedSummary.press("Enter")
    await timedReasoning.getByRole("button").press("Enter")
    assert.ok(await elapsedSeconds() >= 6, "remounting preserves the beginning of the same reasoning")

    await page.evaluate(() => window.sampleTimedReasoning(true))
    await timedReasoning.getByRole("button", { name: /^收起详情 · 思考 持续了几秒$/ }).waitFor()
    const completedSeconds = await elapsedSeconds()
    await page.clock.fastForward(5_000)
    assert.equal(await elapsedSeconds(), completedSeconds, "completed reasoning stops updating")

    await page.route("http://compact-tools.test/", (route) => route.fulfill({
      contentType: "text/html", body: '<main id="root"></main>'
    }))
    await page.goto("http://compact-tools.test/")
    await page.addScriptTag({ content: result.outputFiles[0].text })
    await page.evaluate(() => window.samplePreferenceChange())
    await page.getByRole("button", { name: "compact", exact: true }).click()
    await page.reload()
    await page.addScriptTag({ content: result.outputFiles[0].text })
    await page.evaluate(() => window.samplePreferenceChange())
    await page.getByRole("button", { name: "classic", exact: true }).click()
    await page.getByRole("button", { name: "compact", exact: true }).click()
    await page.getByRole("button", { name: "classic", exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.preferenceSnapshots), ["classic", "compact"],
      "capture the previous layout before either presentation change commits")

    await page.evaluate(() => window.sampleWorkflowValidation())
    await page.getByRole("button", { name: "展开工作流草稿调用" }).click()
    await page.getByText("编译反馈", { exact: true }).waitFor()
    await page.getByText("2 处待修正", { exact: true }).waitFor()
    await page.locator("pre").filter({ hasText: "Tool execution failed: invalid meta: description:" }).waitFor()
    await page.locator("[data-source-line-number='1']").first().waitFor()
    await page.getByText("提交被驳回", { exact: true }).waitFor()
    await page.getByText("提交已停止", { exact: true }).waitFor()
    await page.getByRole("button", { name: "失败", exact: true }).first().hover()
    await page.getByRole("tooltip").filter({ hasText: "number is above maximum 1" }).first().waitFor()
    assert.equal(await page.getByRole("button", { name: "展开提交被驳回调用" }).count(), 0)
    const records = page.getByRole("button", { name: "查看原始调用记录", exact: true })
    const workflowOriginal = page.getByRole("dialog", { name: "原始调用记录" })
    await page.getByRole("button", { name: "查看工作流实例" }).waitFor()
    assert.equal(await records.count(), 6)
    await records.last().press("Enter")
    await workflowOriginal.getByText("错误", { exact: true }).waitFor()
    await workflowOriginal.locator("pre").filter({ hasText: "a workflow is already running" }).waitFor()
    await workflowOriginal.getByRole("button", { name: "Close" }).click()
    await workflowOriginal.waitFor({ state: "detached" })
    await records.nth(3).press("Enter")
    await workflowOriginal.locator("pre").filter({ hasText: "original launch" }).waitFor()
    await workflowOriginal.locator("pre").filter({ hasText: "archived.workflow.js" }).waitFor()
    await page.keyboard.press("Escape")
    await workflowOriginal.waitFor({ state: "detached" })
    await records.nth(1).press("Enter")
    await workflowOriginal.locator("pre").filter({ hasText: '"v": 3' }).waitFor()
    await workflowOriginal.locator("pre").filter({ hasText: "number is above maximum 1" }).waitFor()
    await workflowOriginal.getByRole("button", { name: "Close" }).click()
    await workflowOriginal.waitFor({ state: "detached" })
    await page.getByRole("button", { name: "展开已提交结果调用" }).click()
    await page.getByText("提交内容", { exact: true }).waitFor()
    assert.equal(await page.getByText(/^(OK|RAW ARGUMENTS|RAW RESULT)$/i).count(), 0)
    await page.getByRole("button", { name: /fixture_inspect/ }).click()
    await page.getByText("参数", { exact: true }).waitFor()
    await page.getByText("Inspection complete", { exact: true }).waitFor()
    assert.equal(await page.getByText("Inspection complete", { exact: true }).count(), 1)
    await page.evaluate(() => window.sampleWorkflowValidation(true, true))
    await page.getByRole("button", { name: "拒绝", exact: true }).waitFor()
    await page.evaluate(() => window.sampleWorkflowValidation(false))
    await page.getByRole("button", { name: /fixture_inspect/ }).click()
    await page.getByText("OK", { exact: true }).first().waitFor()
    assert.equal(await page.getByText("提交被驳回", { exact: true }).count(), 0)
    assert.deepEqual(errors, [])
    console.log(
      "Verified compact tools, search and 500-item scrolling, including thread-switch restoration of expansions and the inner reading anchor."
    )
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
