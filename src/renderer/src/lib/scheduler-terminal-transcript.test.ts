import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { expect, it, vi } from "vitest"

// Execute the actual hook callback without mounting the provider's unrelated
// workspace services. Its storage-failure branch must keep the live transcript.
const source = ts.createSourceFile(
  "thread-context.tsx",
  readFileSync(new URL("./thread-context.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
)
let callback = ""
function visit(node: ts.Node): void {
  if (
    ts.isVariableDeclaration(node) &&
    node.name.getText(source) === "processSchedulerEvent" &&
    node.initializer &&
    ts.isCallExpression(node.initializer)
  ) {
    callback = node.initializer.arguments[0].getText(source)
  }
  ts.forEachChild(node, visit)
}
visit(source)

function createSchedulerCallback(
  updateThreadState: (id: string, update: (state: unknown) => object) => void,
  loadThreadHistory = vi.fn()
) {
  expect(callback).not.toBe("")
  return runInNewContext(
    ts.transpileModule(`(${callback})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
      .outputText,
    {
      clearSchedulerStreamingForThread: vi.fn(),
      finalizeRunningSubagentsForStoppedStream: vi.fn(),
      updateThreadState,
      loadThreadHistory
    }
  )
}

it("drops a previous 485 at the next IM turn start, never at the end of a failed run", () => {
  const failure = { error: "485", errorDetail: { status: 485 } }
  const states: Record<string, object> = {}
  const processEvent = createSchedulerCallback((id, update) => {
    states[id] = { ...states[id], ...update(states[id]) }
  })
  processEvent("thread", { type: "started" })
  processEvent("thread", { type: "error", ...failure })
  processEvent("thread", { type: "done" }) // managed transport cleanup
  expect(states.thread).toMatchObject(failure)

  processEvent("other", { type: "started" })
  processEvent("thread", { type: "started", internalNotificationTurn: true })
  processEvent("thread", { type: "done" })
  expect(states.thread).toMatchObject(failure)

  processEvent("thread", { type: "started" })
  expect(states.thread).toEqual({ scheduledTaskLoading: true, error: null, errorDetail: null })
  processEvent("thread", { type: "done" })
  expect(states.thread).toEqual({ scheduledTaskLoading: false, error: null, errorDetail: null })

  processEvent("thread", { type: "started" })
  processEvent("thread", { type: "error", error: "504", errorDetail: { status: 504 } })
  processEvent("thread", { type: "done" })
  expect(states.thread).toMatchObject({ error: "504", errorDetail: { status: 504 } })
})

it.each(["done", "error", "persistence-error"])(
  "settles %s without discarding unsaved visible messages",
  (ending) => {
    const live = [{ id: "a", content: "visible answer", reasoning: "visible reasoning" }]
    let state = { messages: live, scheduledTaskLoading: true }
    const reload = vi.fn(() => {
      state = { ...state, messages: [] }
    })
    const processEvent = createSchedulerCallback((_id, update) => {
      state = { ...state, ...update(state) }
    }, reload)
    processEvent("thread", {
      type: ending === "done" ? "done" : "error",
      error: "failure",
      ...(ending === "persistence-error" ? { transcriptPersisted: false } : {})
    })
    expect(state.scheduledTaskLoading).toBe(false)
    expect(reload).toHaveBeenCalledTimes(ending === "persistence-error" ? 0 : 1)
    if (ending === "persistence-error") expect(state.messages).toEqual(live)
  }
)
