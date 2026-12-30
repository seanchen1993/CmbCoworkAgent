import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { createAgent, tool } from "langchain"
import { z } from "zod"
import { expect, it, vi } from "vitest"
import { registerBotTools } from "./bot-tool-admission"
import { createGradedToolConcurrencyMiddleware, withToolFileWriteLock } from "./runtime"
import { createToolHookMiddleware } from "./tool-hooks"
import { createHookScope } from "../hooks/scope"
import * as hooks from "../hooks/required-skill"

class ScheduleModel extends BaseChatModel {
  constructor(private readonly calls: NonNullable<AIMessage["tool_calls"]>) { super({}) }
  _llmType() { return "bot-schedule-test" }
  bindTools() { return this }
  async _generate() {
    const message = this.calls.length
      ? new AIMessage({ content: "", tool_calls: this.calls.splice(0) })
      : new AIMessage("done")
    return { generations: [{ text: "", message }] }
  }
}

function scheduleRun(ids: string[], save: (id: string, value: number) => Promise<string>) {
  const name = "bot_schedule"
  const tools = registerBotTools([tool(async ({ id, value }) => save(id, value), {
    name, description: "schedule", schema: z.object({ id: z.string(), value: z.number(), action: z.literal("save") })
  })])
  const model = new ScheduleModel(ids.map((id, value) => ({
    id: "call-" + value, name, args: { action: "save", id, value }
  })))
  const agent = createAgent({
    model, tools,
    middleware: [
      createGradedToolConcurrencyMiddleware("workspace:bot-order", undefined, { userInputWithoutToolLock: true }),
      createToolHookMiddleware({
        threadId: "test", workspacePath: ".", hookScope: createHookScope(), resolveHooksForContext: () => []
      })
    ]
  })
  return agent.invoke({ messages: [new HumanMessage("test")] })
}

it.each([1, 2])("distinguishes a lone wait from a batch of %i calls before starting a tool", async size => {
  const seen: boolean[] = []
  let single: boolean | undefined
  const name = "request_user_input"
  const model = new ScheduleModel(Array.from({ length: size }, (_, i) => ({ id: "ask-" + i, name, args: {} })))
  const agent = createAgent({
    model,
    tools: [tool(async () => {
      expect(single).toBeDefined()
      seen.push(single!)
      return "ok"
    }, { name, description: "question", schema: z.object({}) })],
    middleware: [createGradedToolConcurrencyMiddleware("group-wait", undefined, {
      userInputWithoutToolLock: true, onBotWaitBatch: value => { single = value }
    })]
  })
  await agent.invoke({ messages: [new HumanMessage("test")] })
  expect(seen).toEqual(Array.from({ length: size }, () => size === 1))
})

it("dispatches through the registered LangChain instance while ordered effects only exclude the same target", async () => {
  const hold = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const writer = withToolFileWriteLock("workspace:bot-order", () => {
    entered.resolve()
    return hold.promise
  })
  await entered.promise
  const release = Promise.withResolvers<void>()
  const seen: string[] = []
  const run = scheduleRun(["a", "a", "b"], async (id, value) => {
    seen.push(id + value)
    if (!value) await release.promise
    return "ok"
  })
  try {
    await vi.waitFor(() => expect(seen).toEqual(["a0", "b2"]), { timeout: 2000 })
    release.resolve()
    const output = await run
    expect(seen).toEqual(["a0", "b2", "a1"])
    expect(output.messages.filter(ToolMessage.isInstance).map(m => m.tool_call_id).sort())
      .toEqual(["call-0", "call-1", "call-2"])
  } finally {
    release.resolve()
    hold.resolve()
    await Promise.allSettled([writer, run])
  }
})

it("refuses a hook switching the reserved schedule but accepts edits within it", async () => {
  let target = "b"
  const hook = vi.spyOn(hooks, "runHooksEnriched").mockImplementation(async (_hooks, event) =>
    event === "PreToolUse" ? { exitCode: 0, stdout: "", stderr: "", blocked: false,
      updatedInput: { id: target, value: 5 } } : null)
  const save = vi.fn(async () => "ok")
  try {
    const denied = await scheduleRun(["a"], save)
    expect(denied.messages.find(ToolMessage.isInstance)?.status).toBe("error")
    expect(save).not.toHaveBeenCalled()
    target = "a"
    await scheduleRun(["a"], save)
    expect(save).toHaveBeenCalledExactlyOnceWith("a", 5)
  } finally {
    hook.mockRestore()
  }
})
