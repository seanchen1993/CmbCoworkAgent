import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { isMaodouSwitchNotice } from "../../../shared/model-switch-notice"
import { ForegroundHydrationGeneration, isThreadHistoryHydrationAttemptActive } from "./thread-hydration"
import { createDehydratedThreadStatePatch } from "./thread-dehydration"

describe("thread context navigation isolation", () => {
  const source = readFileSync(
    fileURLToPath(new URL("./thread-context.tsx", import.meta.url)),
    "utf8"
  )

  it("clears an interrupted stream's compaction but keeps an independent /compact running", () => {
    const start = source.indexOf("const clearRunningContextCompactionForStoppedStream =")
    const end = source.indexOf("const publishThreadLoadingStates =", start)
    const code = ts.transpileModule(source.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const states = {
      manual: { contextCompaction: { phase: "started", manualThreadId: "manual" } },
      automatic: { contextCompaction: { phase: "started" } }
    }
    const stop = runInNewContext(code + "\nclearRunningContextCompactionForStoppedStream", {
      useCallback: (fn: unknown) => fn,
      threadStatesRef: { current: states },
      updateThreadState: (id: keyof typeof states, patch: () => object) => Object.assign(states[id], patch())
    })
    stop("manual")
    stop("automatic")
    expect(states.manual.contextCompaction).toMatchObject({ phase: "started" })
    expect(states.automatic.contextCompaction).toBeNull()
  })

  it("does not navigate when live or restored background approvals arrive", () => {
    expect(source).not.toContain("Auto-switching to thread")
    expect(source).not.toMatch(
      /onApprovalRequest[\s\S]{0,1800}useAppStore\.getState\(\)\.selectThread/
    )
    expect(source).not.toMatch(
      /getPendingApprovals[\s\S]{0,2400}useAppStore\.getState\(\)\.selectThread/
    )
  })

  it("routes persisted Bot reminders to resident threads without the conversation view or stream", () => {
    const conversation = readFileSync(
      fileURLToPath(new URL("../components/bots/BotConversation.tsx", import.meta.url)),
      "utf8"
    )
    const subscription = source.match(
      /return window\.api\.bots\?\.subscribe\(\(\{ hostId, reminder \}\) => \{([\s\S]*?)\n {4}\}\)/
    )?.[1]
    expect(conversation).not.toMatch(/subscribe\([^]*?\breminder\b/)
    expect(subscription).toContain("hostId !== LOCAL_BOT_HOST_ID || !reminder")
    expect(subscription).toContain("acceptLiveDurableNotice(threadId, message)")
    expect(subscription).toContain('message: Message = { id, role: "assistant"')
    expect(subscription).toContain("getThreadActions(threadId).appendMessage(message)")
    expect(subscription).not.toMatch(/initializeThread|loadThreadHistory|\bdone\b/)
  })

  it("keeps evicted transcripts empty and applies reminders and model switch notices once", () => {
    const ast = ts.createSourceFile("thread-context.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    let subscription = ""
    let acceptNotice = ""
    let routingResult = ""
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === "window.api.bots?.subscribe" &&
          node.arguments[0]?.getText(ast).includes("{ hostId, reminder }")) {
        subscription = node.arguments[0].getText(ast)
      }
      if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "acceptLiveDurableNotice" &&
          node.initializer && ts.isCallExpression(node.initializer)) {
        acceptNotice = node.initializer.arguments[0].getText(ast)
      }
      if (ts.isCaseClause(node) && node.expression.getText(ast) === '"routing_result"') {
        routingResult = node.getText(ast)
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
    expect(subscription).not.toBe("")
    expect(acceptNotice).not.toBe("")
    expect(routingResult).not.toBe("")
    type Record = { id: string; role: string; content: string }
    const states = {
      cold: createDehydratedThreadStatePatch(),
      resident: { ...createDehydratedThreadStatePatch(), dehydrated: false },
      reopening: { ...createDehydratedThreadStatePatch(), historyLoading: true }
    }
    const ids: { [key: string]: Set<string> } = {}
    const appended: { [key: string]: Record[] } = {}
    const initialized = new Set(["resident", "reopening"])
    const foreground = new ForegroundHydrationGeneration("reopening")
    const reopening = { loadGeneration: 1, foregroundToken: foreground.capture("reopening"), durableNotices: [] as Record[] }
    const { handle, route } = runInNewContext(ts.transpileModule(`
      const acceptLiveDurableNotice = ${acceptNotice}
      const handle = ${subscription}
      const route = (threadId, data) => { switch (data.type) { ${routingResult} } }
      ;({ handle, route })
    `, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText, {
      threadHistoryHydrationAttemptsRef: { current: { reopening } },
      threadHistoryLoadGenerationRef: { current: { reopening: 1 } },
      foregroundHydrationGeneration: foreground, isThreadHistoryHydrationAttemptActive,
      LOCAL_BOT_HOST_ID: "local", threadStatesRef: { current: states },
      initializedThreadsRef: { current: initialized }, knownDurableMessageIdsRef: { current: ids },
      isThreadDeletionPending: () => false,
      isMaodouSwitchNotice,
      isBtwThreadId: () => false,
      normalizePersistedThreadMessages: (messages: Record[]) => messages,
      rememberDurableMessageIds: (threadId: string, messages: Record[]) => {
        const known = ids[threadId] ??= new Set()
        messages.forEach(message => known.add(message.id))
      },
      getThreadActions: (threadId: string) => {
        const messages = appended[threadId] ??= []
        return { appendMessage: (message: Record) => messages.push(message) }
      },
      updateThreadState: (threadId: string, apply: (state: { messages: Record[] }) => { messages?: Record[] }) => {
        const patch = apply({ messages: appended[threadId] ?? [] })
        if (patch.messages) appended[threadId] = patch.messages
      }
    }) as { handle: (event: unknown) => void; route: (threadId: string, event: unknown) => void }
    for (const threadId of Object.keys(states)) {
      for (const id of ["first", "second", "second"]) {
        handle({ hostId: "local", reminder: { threadId, id, content: id, createdAt: 1 } })
      }
    }
    expect(appended.cold).toBeUndefined()
    expect(ids.cold).toBeUndefined()
    expect(appended.resident.map(message => message.id)).toEqual(["first", "second"])
    expect(appended.reopening.map(message => message.id)).toEqual(["first", "second"])
    expect(reopening.durableNotices.map(message => message.id)).toEqual(["first", "second"])
    // Reopening registers the holder before history hydration clears dehydrated.
    initialized.add("cold")
    handle({ hostId: "local", reminder: { threadId: "cold", id: "new", content: "new", createdAt: 2 } })
    expect(appended.cold.map(message => message.id)).toEqual(["new"])
    const event = {
      type: "routing_result",
      resolvedModelId: "custom:default",
      resolvedTier: "premium",
      modelSwitchNotice: { id: "maodou-switch:turn-id", role: "system", content: "已切换到默认模型" }
    }
    route("reopening", event)
    route("reopening", event)
    expect(appended.reopening.filter(message => message.id === event.modelSwitchNotice.id))
      .toEqual([event.modelSwitchNotice])
    expect(reopening.durableNotices.filter(message => message.id === event.modelSwitchNotice.id))
      .toEqual([event.modelSwitchNotice])
  })
})
