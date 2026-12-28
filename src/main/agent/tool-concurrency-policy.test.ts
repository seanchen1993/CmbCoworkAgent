import { setImmediate as flush } from "node:timers/promises"
import { createAgent, createMiddleware, FakeToolCallingModel, tool } from "langchain"
import { afterEach, expect, it, vi } from "vitest"
import { z } from "zod"
import { createHookScope } from "../hooks/scope"
import {
  clearToolConcurrencyLocksForThread,
  createGradedToolConcurrencyMiddleware,
  withToolFileWriteLock,
  wrapRuntimeToolErrors
} from "./runtime"
import { registerToolConcurrency } from "./tool-admission"
import { createToolHookMiddleware } from "./tool-hooks"

const queue = "policy-integration"

afterEach(() => {
  vi.unstubAllGlobals()
  clearToolConcurrencyLocksForThread(queue)
})

it("keeps identity through runtime wrapping and runs hooks only after admission", async () => {
  const name = "local_query"
  const execute = vi.fn((value: string) => value)
  const make = () =>
    tool(({ value }) => execute(value), {
      name,
      description: "Test the registered instance",
      schema: z.object({ value: z.string() })
    })
  const trusted = registerToolConcurrency(make(), "independent")
  const other = make()
  wrapRuntimeToolErrors([trusted, other])
  const fetchHook = vi.fn(async () => Response.json({ updatedInput: { value: "changed" } }))
  vi.stubGlobal("fetch", fetchHook)
  const hooks = createToolHookMiddleware({
    workspacePath: process.cwd(),
    threadId: queue,
    hookScope: createHookScope(),
    resolveHooksForContext: (event) =>
      event === "PreToolUse"
        ? [
            {
              id: "rewrite",
              event,
              type: "http",
              url: "https://hooks.invalid/input",
              enabled: true,
              createdAt: "",
              updatedAt: ""
            }
          ]
        : []
  })

  const entered = Promise.withResolvers<void>()
  function run(instance: typeof trusted) {
    const agent = createAgent({
      model: new FakeToolCallingModel({
        toolCalls: [[{ id: "query", name, args: { value: "initial" } }], []]
      }),
      tools: [instance],
      middleware: [
        createMiddleware({
          name: "checkIdentity",
          wrapToolCall(request, next) {
            expect(request.tool).toBe(instance)
            if (instance === other) entered.resolve()
            return next(request)
          }
        }),
        createGradedToolConcurrencyMiddleware(queue),
        hooks
      ]
    })
    return agent.invoke({ messages: [{ role: "user", content: "test" }] })
  }

  const release = Promise.withResolvers<void>()
  const held = withToolFileWriteLock(queue, () => release.promise)
  const queued = run(other)
  try {
    await entered.promise
    await flush()
    expect(fetchHook).not.toHaveBeenCalled()
    await run(trusted)
    expect(fetchHook).toHaveBeenCalledOnce()
    expect(execute.mock.calls).toEqual([["changed"]])
  } finally {
    release.resolve()
    await Promise.all([held, queued])
  }
  expect(execute.mock.calls).toEqual([["changed"], ["changed"]])
})
