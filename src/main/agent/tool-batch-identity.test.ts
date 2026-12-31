import { AIMessage, ToolMessage } from "@langchain/core/messages"
import { MemorySaver } from "@langchain/langgraph"
import { createAgent, createMiddleware, FakeToolCallingModel, tool } from "langchain"
import { describe, expect, it } from "vitest"
import { z } from "zod"

// Stage 0 characterizes SDK identity, never using it as a lock key. Recheck on SDK upgrades.
describe("tool dispatch identity", () => {
  const input = { messages: [{ role: "user" as const, content: "test" }] }
  const config = { configurable: { thread_id: "batch-probe" } }
  const calls = (batch: number) =>
    [1, 2].map((i) => ({ id: `${batch}-${i}`, name: "probe", args: {} }))

  function fixture(version: "v1" | "v2", checkpointer?: MemorySaver) {
    const messages = new Map<string, AIMessage>()
    const probe = createMiddleware({
      name: "dispatchIdentity",
      wrapToolCall(request, next) {
        const ai = request.state.messages.findLast(AIMessage.isInstance)
        if (!ai || !request.toolCall.id) throw new Error("Missing dispatch context")
        expect(messages.has(request.toolCall.id)).toBe(false)
        messages.set(request.toolCall.id, ai)
        return next(request)
      }
    })
    const makeAgent = (batches: ReturnType<typeof calls>[]) =>
      createAgent({
        version,
        checkpointer,
        model: new FakeToolCallingModel({ toolCalls: [...batches, []] }),
        tools: [tool(() => "ok", { name: "probe", description: "probe", schema: z.object({}) })],
        middleware: [probe]
      })
    return { messages, makeAgent }
  }

  it.each(["invoke", "stream"])("observes two consecutive v2 batches via %s", async (mode) => {
    const { messages, makeAgent } = fixture("v2")
    const agent = makeAgent([calls(1), calls(2)])
    if (mode === "invoke") {
      await agent.invoke(input)
    } else {
      for await (const state of await agent.stream(input)) {
        expect(state).toBeDefined()
      }
    }
    expect([...messages.keys()].sort()).toEqual(["1-1", "1-2", "2-1", "2-2"])
    expect(messages.get("1-1")).toBe(messages.get("1-2"))
    expect(messages.get("2-1")).toBe(messages.get("2-2"))
    expect(messages.get("1-1")).not.toBe(messages.get("2-1"))
  })

  it.each(["v1", "v2"] as const)(
    "checks %s identity on resume and graph recreation",
    async (version) => {
      for (const rebuild of [false, true]) {
        const { messages, makeAgent } = fixture(version, new MemorySaver())
        const agent = makeAgent([calls(1)])
        const pause = { ...config, interruptBefore: ["tools"] }
        for await (const state of await agent.stream(input, pause)) {
          expect(state).toBeDefined()
        }
        expect(messages.size).toBe(0)
        const resumed = rebuild ? makeAgent([]) : agent
        let history: unknown[] = []
        for await (const state of await resumed.stream(null, { ...config, streamMode: "values" })) {
          history = state.messages
        }
        expect([...messages.keys()].sort()).toEqual(["1-1", "1-2"])
        const first = messages.get("1-1")!
        const second = messages.get("1-2")!
        expect(first.tool_calls?.map((call) => call.id)).toEqual(["1-1", "1-2"])
        expect(first.tool_calls).toEqual(second.tool_calls)
        expect(first === second).toBe(version === "v1")
        expect(
          history
            .filter(ToolMessage.isInstance)
            .map((m) => m.tool_call_id)
            .sort()
        ).toEqual(["1-1", "1-2"])
      }
    }
  )
})
