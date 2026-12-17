import { createServer, type Server } from "http"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const bridge = vi.hoisted(() => {
  const consumed = new Set<string>()
  return {
    consumed,
    apiGetThreadMessages: vi.fn(),
    apiCreateThread: vi.fn(),
    apiCancelThread: vi.fn(),
    runApiAgentTurn: vi.fn<() => Promise<void>>(),
    apiGetThread: vi.fn((threadId: string) =>
      threadId === "thread-a" || threadId === "thread-b"
        ? { thread_id: threadId, status: "idle" }
        : null
    ),
    apiGetThreadRuntime: vi.fn(() => ({ state: "finished" })),
    apiDecideThreadApproval: vi.fn(
      (threadId: string, approvalId: string, action: "approve" | "reject") => {
        if (approvalId === "foreign") {
          return {
            accepted: false as const,
            status: 409,
            error: "approval_thread_mismatch",
            message: "审批不属于指定会话"
          }
        }
        if (consumed.has(approvalId)) {
          return {
            accepted: false as const,
            status: 404,
            error: "approval_not_found",
            message: "审批不存在、已处理或已失效"
          }
        }
        consumed.add(approvalId)
        return {
          accepted: true as const,
          thread_id: threadId,
          approval_id: approvalId,
          action
        }
      }
    )
  }
})

vi.mock("./agent-bridge", () => ({
  apiCreateThread: bridge.apiCreateThread,
  apiGetThread: bridge.apiGetThread,
  apiGetThreadRuntime: bridge.apiGetThreadRuntime,
  apiGetThreadMessages: bridge.apiGetThreadMessages,
  apiCancelThread: bridge.apiCancelThread,
  apiDecideThreadApproval: bridge.apiDecideThreadApproval,
  runApiAgentTurn: bridge.runApiAgentTurn
}))

import { createApiGatewayRequestHandler } from "./http-gateway"
import { forwardAgentStreamToSinks, hasAgentStreamSink } from "../agent/agent-stream-sinks"
import { WorkspaceValidationError } from "../services/workspace-validation"
import type { ApiGatewayConfig } from "./config"

const config = (token = ""): ApiGatewayConfig => ({
  enabled: true,
  host: "127.0.0.1",
  port: 0,
  token
})

describe("HTTP message SSE lifecycle", () => {
  let server: Server | null = null
  let origin = ""
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const clients = new Set<AbortController>()

  beforeEach(async () => {
    bridge.apiCancelThread.mockReset()
    bridge.runApiAgentTurn.mockReset().mockResolvedValue(undefined)
    const listening = await listen()
    server = listening.server
    origin = listening.origin
  })

  afterEach(async () => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const client of clients) client.abort()
    clients.clear()
    server?.closeAllConnections()
    if (server) await close(server)
    server = null
  })

  function later(callback: () => void): void {
    timers.add(setTimeout(callback, 30))
  }

  function emit(payload: unknown): void {
    forwardAgentStreamToSinks("thread-a", "agent:stream:thread-a", payload)
  }

  function send(format: "openai" | "raw"): Promise<Response> {
    const client = new AbortController()
    clients.add(client)
    const deadline = setTimeout(() => client.abort(), 2000)
    timers.add(deadline)
    return fetch(`${origin}/v1/threads/thread-a/messages?format=${format}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ message: "hello" }),
      signal: client.signal
    })
  }

  it.each(["openai", "raw"] as const)(
    "timestamps each %s JSON event without changing the original stream payload",
    async (format) => {
      const start = "2026-07-17T07:33:26.569Z"
      const end = "2026-07-17T07:33:41.009Z"
      const payload = {
        type: "stream",
        mode: "messages",
        data: [{ id: ["AIMessageChunk"], kwargs: { content: "hello" } }, {}]
      }
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        vi.setSystemTime(new Date(start))
        bridge.runApiAgentTurn.mockImplementationOnce(async () => {
          emit(payload)
          vi.setSystemTime(new Date(end))
          emit({ type: "done" })
        })
        const body = await (await send(format)).text()
        const frames = body
          .split("\n")
          .filter((line) => line.startsWith("data: {"))
          .map((line) => JSON.parse(line.slice(6)))
        if (format === "openai") {
          expect(frames.map((frame) => frame.created_at)).toEqual([start, end])
          expect(frames.map((frame) => frame.created)).toEqual([1784273606, 1784273606])
          expect(body.endsWith("data: [DONE]\n\n")).toBe(true)
        } else {
          expect(frames).toEqual([
            { threadId: "thread-a", created_at: start },
            { ...payload, created_at: start },
            { type: "done", created_at: end }
          ])
        }
        expect(payload).not.toHaveProperty("created_at")
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it("pages child history within the requested thread and validates cursors", async () => {
    const result = { messages: [], subagents: [{ id: "task", status: "completed" }] }
    bridge.apiGetThreadMessages.mockReturnValueOnce(result)
    const path = origin + "/v1/threads/thread-a/messages"
    expect(await (await fetch(path + "?subagent_id=task&subagent_before=9")).json()).toEqual(result)
    expect(bridge.apiGetThreadMessages).toHaveBeenCalledWith("thread-a", { id: "task", before: 9 })
    for (const suffix of [
      "?subagent_before=9",
      "?subagent_id=task&subagent_before=-1",
      "?subagent_after=other&subagent_id=task"
    ]) {
      expect((await fetch(path + suffix)).status).toBe(400)
    }
    expect((await fetch(origin + "/v1/threads/missing/messages")).status).toBe(404)
    expect(bridge.apiGetThreadMessages).toHaveBeenCalledOnce()
  })

  it("streams parallel child messages and errors separately from the main answer", async () => {
    bridge.runApiAgentTurn.mockImplementationOnce(async () => {
      const push = (cls: string, kwargs: object, meta = {}) =>
        emit({ type: "stream", mode: "messages", data: [{ id: [cls], kwargs }, meta] })
      const child = (id: string) => ({
        cmb_subagent_owner_tool_call_id: id,
        checkpoint_ns: "tools:n"
      })
      push("AIMessageChunk", { id: "m", additional_kwargs: { reasoning_content: "summary" } })
      push("AIMessage", {
        id: "m",
        tool_calls: ["a", "b"].map((id) => ({ id, name: "task", args: {} }))
      })
      push(
        "AIMessageChunk",
        { id: "c", content: "child", reasoning: "updated" },
        { ...child("a"), cmb_stream_message_reasoning_mode: "snapshot" }
      )
      push(
        "AIMessageChunk",
        { tool_call_chunks: [{ id: "same", name: "read", args: "{" }] },
        child("b")
      )
      push(
        "AIMessageChunk",
        { tool_call_chunks: [{ id: "same", name: "read", args: "{}" }] },
        child("a")
      )
      push(
        "ToolMessage",
        { tool_call_id: "same", content: "failed", additional_kwargs: { is_error: true } },
        child("a")
      )
      push("ToolMessage", { tool_call_id: "same", content: "ok" }, child("b"))
      push(
        "ToolMessage",
        { tool_call_id: "a", name: "read", content: "unowned" },
        { checkpoint_ns: "tools:unknown" }
      )
      push("ToolMessage", { tool_call_id: "a", status: "rejected", content: "no" })
      push(
        "ToolMessage",
        { tool_call_id: "b", name: "task", content: "yes" },
        { checkpoint_ns: "tools:parent" }
      )
      push("AIMessageChunk", { content: "unowned" }, { checkpoint_ns: "tools:unknown" })
      push("SystemMessage", { content: "hidden" })
      push("AIMessageChunk", { content: "answer" })
      emit({ type: "done" })
    })
    const body = await (await send("openai")).text()
    expect(body).not.toMatch(/unowned|hidden|unfinished_tool_calls/)
    const deltas = body
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)).choices[0].delta)
    expect(deltas[0]).toMatchObject({
      message_id: "m",
      reasoning_content: "summary",
      reasoning_mode: "delta"
    })
    expect(deltas[1].tool_calls[1]).toMatchObject({
      id: "b",
      status: "running",
      arguments_mode: "snapshot"
    })
    expect(deltas[2]).toMatchObject({
      subagent: {
        tool_call_id: "a",
        status: "running",
        delta: { content: "child", reasoning_content: "updated", reasoning_mode: "snapshot" }
      }
    })
    expect(deltas[2].content).toBeUndefined()
    expect(deltas[5].subagent.delta.tool_status).toBe("failed")
    expect(deltas[6].subagent.delta.tool_status).toBe("completed")
    expect(deltas[7].subagent).toEqual({ tool_call_id: "a", status: "rejected" })
    expect(deltas[8].subagent.status).toBe("completed")
    expect(deltas[9].content).toBe("answer")
    expect(body.trimEnd()).toMatch(/data: \[DONE\]$/)
  })

  it("streams each root result once across tools nodes and Command snapshots", async () => {
    bridge.runApiAgentTurn.mockImplementationOnce(async () => {
      const push = (msg: object, ns = "") =>
        emit({ type: "stream", mode: "messages", data: [msg, { langgraph_checkpoint_ns: ns }] })
      const values = (messages: object[], valuesSnapshotKind = "append") =>
        emit({
          type: "stream",
          mode: "values",
          valuesSnapshotKind,
          data: { messages, files: "hidden" }
        })
      const tool = (tool_call_id: string, name: string, content: string, status = "success") => ({
        id: ["langchain_core", "messages", "ToolMessage"],
        kwargs: { id: "result-" + tool_call_id, tool_call_id, name, content, status }
      })
      const calls = {
        id: ["AIMessageChunk"],
        kwargs: {
          tool_calls: ["write_file", "task", "execute"].map((name, i) => ({ name, id: String(i) }))
        }
      }
      const write = tool("0", "write_file", "saved")
      const task = tool("1", "task", "checked")
      const execute = tool("2", "execute", "exit 1", "error")
      push(calls)
      push(tool("0", "write_file", "hidden"), "tools:child|tools:nested")
      push(tool("0", "write_file", "hidden"), "tools:__worker__1")
      push(write, "tools:node-a")
      values([write, tool("1", "read_file", "hidden"), tool("other", "task", "hidden")])
      push(execute, "tools:node-b")
      values([task])
      values([calls, write, task, execute], "full")
      push(task)
      emit({ type: "done" })
    })
    const body = await (await send("openai")).text()
    expect(body).not.toMatch(/hidden|unfinished_tool_calls/)
    const results = body
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)).choices[0].delta)
      .filter((delta) => delta.role === "tool")
    expect(results).toMatchObject([
      { name: "write_file", tool_call_id: "0", tool_status: "completed", content: "saved" },
      { name: "execute", tool_call_id: "2", tool_status: "failed", content: "exit 1" },
      {
        name: "task",
        tool_call_id: "1",
        message_id: "result-1",
        tool_status: "completed",
        content: "checked",
        subagent: { tool_call_id: "1", status: "completed" }
      }
    ])
  })

  it("ignores old and child results while a reused root call ID is pending", async () => {
    bridge.runApiAgentTurn.mockImplementationOnce(async () => {
      const call = { id: ["AIMessage"], kwargs: { tool_calls: [{ id: "a", name: "task" }] } }
      const result = { type: "tool", tool_call_id: "a", id: "first", content: "once" }
      const start = () => emit({ type: "stream", mode: "messages", data: [call] })
      const values = (...messages: object[]) =>
        emit({ type: "stream", mode: "values", data: { messages } })
      start()
      values(result)
      start()
      values(result)
      values({ ...result, id: "old", content: "hidden" }, call)
      values({
        ...result,
        id: "nested",
        content: "hidden",
        cmb_subagent_owner_tool_call_id: "child"
      })
      values({ ...result, id: "second", content: "denied", status: "rejected" })
      emit({ type: "done" })
    })
    const body = await (await send("openai")).text()
    expect(body).not.toMatch(/hidden|unfinished_tool_calls/)
    expect(body.match(/"role":"tool"/g)).toHaveLength(2)
    expect(body.match(/"content":"once"/g)).toHaveLength(1)
    expect(body).toContain('"content":"denied","tool_status":"rejected"')
    expect(body).toContain('"subagent":{"tool_call_id":"a","status":"rejected"}')
  })

  it("marks pending calls interrupted when the turn fails", async () => {
    bridge.runApiAgentTurn.mockImplementationOnce(async () => {
      emit({
        type: "stream",
        mode: "messages",
        data: [
          { id: ["AIMessageChunk"], kwargs: { tool_call_chunks: [{ id: "open", name: "task" }] } }
        ]
      })
      emit({ type: "error", error: "cancelled" })
    })
    const body = await (await send("openai")).text()
    expect(body).toContain(
      '"unfinished_tool_calls":[{"id":"open","name":"task","status":"interrupted"}]'
    )
    expect(body).toContain("[error] cancelled")
  })

  it.each([
    { format: "openai" as const, lateRequestClose: false },
    { format: "raw" as const, lateRequestClose: false },
    { format: "openai" as const, lateRequestClose: true },
    { format: "raw" as const, lateRequestClose: true }
  ])(
    "keeps $format open after POST completion (late request close: $lateRequestClose)",
    async ({ format, lateRequestClose }) => {
      if (lateRequestClose) {
        // Request completion may be observed after the route's await resumes.
        // It must not be confused with disconnecting the still-open response.
        server!.on("request", (request) => {
          request.on("end", () => queueMicrotask(() => request.emit("close")))
        })
      }
      bridge.runApiAgentTurn.mockImplementationOnce(async () => {
        later(() => {
          emit({
            type: "stream",
            mode: "messages",
            data: [
              {
                id: ["langchain_core", "messages", "AIMessageChunk"],
                kwargs: { content: "delayed answer" }
              },
              { ls_model_name: "test-model" }
            ]
          })
          emit({ type: "done" })
        })
      })

      const response = await send(format)
      const body = await response.text()
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain("text/event-stream")
      expect(body).toContain("delayed answer")
      expect(body).toContain(format === "openai" ? "data: [DONE]" : '"type":"done"')
      expect(bridge.apiCancelThread).not.toHaveBeenCalled()
      expect(hasAgentStreamSink("thread-a")).toBe(false)
    }
  )

  it.each(["openai", "raw"] as const)(
    "streams delayed startup failures in %s format",
    async (format) => {
      bridge.runApiAgentTurn.mockImplementationOnce(
        () => new Promise((_resolve, reject) => later(() => reject(new Error("model unavailable"))))
      )

      const response = await send(format)
      const body = await response.text()
      expect(body).toContain("model unavailable")
      const failure = body.split("\n").find((line) => line.includes("model unavailable"))
      const { created_at } = JSON.parse(failure!.slice(6))
      expect(new Date(created_at).toISOString()).toBe(created_at)
      expect(body).toContain(format === "openai" ? "data: [DONE]" : '"type":"error"')
      expect(bridge.apiCancelThread).not.toHaveBeenCalled()
      expect(hasAgentStreamSink("thread-a")).toBe(false)
    }
  )

  it.each(["openai", "raw"] as const)(
    "reports the %s stream deadline and cancels a stalled turn",
    async (format) => {
      const realSetTimeout = globalThis.setTimeout
      const deadline = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation((callback, delay, ...args) =>
          realSetTimeout(callback, delay === 15 * 60 * 1000 ? 30 : delay, ...args)
        )
      try {
        const response = await send(format)
        const body = await response.text()
        expect(body).toContain("Agent turn timed out after 15 minutes")
        expect(body).toContain(format === "openai" ? "data: [DONE]" : '"type":"error"')
        expect(bridge.apiCancelThread).toHaveBeenCalledExactlyOnceWith("thread-a")
        expect(hasAgentStreamSink("thread-a")).toBe(false)
      } finally {
        deadline.mockRestore()
      }
    }
  )

  it.each(["openai", "raw"] as const)(
    "opens %s immediately and cancels exactly once when the client disconnects",
    async (format) => {
      const response = await send(format)
      const reader = response.body!.getReader()
      const first = await reader.read()
      expect(first.done).toBe(false)
      expect(hasAgentStreamSink("thread-a")).toBe(true)
      expect(bridge.apiCancelThread).not.toHaveBeenCalled()

      await reader.cancel()
      await vi.waitFor(() => {
        expect(bridge.apiCancelThread).toHaveBeenCalledExactlyOnceWith("thread-a")
        expect(hasAgentStreamSink("thread-a")).toBe(false)
      })
      expect(() => emit({ type: "done" })).not.toThrow()
    }
  )
})

async function listen(token = ""): Promise<{ server: Server; origin: string }> {
  const server = createServer(createApiGatewayRequestHandler(config(token)))
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("ephemeral HTTP port unavailable")
  return { server, origin: `http://127.0.0.1:${address.port}` }
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
}

describe("HTTP approval route", () => {
  let server: Server | null = null
  let origin = ""

  beforeEach(() => {
    bridge.consumed.clear()
    bridge.apiDecideThreadApproval.mockClear()
    bridge.apiGetThreadRuntime.mockClear()
  })

  afterEach(async () => {
    if (server) await close(server)
    server = null
  })

  async function start(token = ""): Promise<void> {
    const listening = await listen(token)
    server = listening.server
    origin = listening.origin
  }

  const decide = (
    threadId: string,
    approvalId: string,
    init: RequestInit = {}
  ): Promise<Response> =>
    fetch(`${origin}/v1/threads/${threadId}/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json", ...init.headers },
      body: JSON.stringify({ action: "approve" }),
      ...init
    })

  it("enforces a configured token before reaching approval logic", async () => {
    await start("secret")
    expect((await decide("thread-a", "auth-missing")).status).toBe(401)
    expect(
      (await decide("thread-a", "auth-wrong", { headers: { authorization: "Bearer wrong" } }))
        .status
    ).toBe(401)
    expect(bridge.apiDecideThreadApproval).not.toHaveBeenCalled()

    const response = await decide("thread-a", "auth-ok", {
      headers: { authorization: "Bearer secret" }
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ accepted: true, approval_id: "auth-ok" })
  })

  it("returns 409 for a cross-thread approval id", async () => {
    await start()
    const response = await decide("thread-a", "foreign")
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: "approval_thread_mismatch" })
  })

  it("accepts exactly one of two concurrent decisions", async () => {
    await start()
    const responses = await Promise.all([decide("thread-a", "once"), decide("thread-a", "once")])
    expect(responses.map((response) => response.status).sort()).toEqual([200, 404])
    const duplicate = responses.find((response) => response.status === 404)
    expect(duplicate).toBeDefined()
    expect(await duplicate!.json()).toMatchObject({ error: "approval_not_found" })
  })

  it("returns structured errors for malformed and oversized JSON", async () => {
    await start()
    const malformed = await fetch(`${origin}/v1/threads/thread-a/approvals/malformed/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{"
    })
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toMatchObject({ error: "invalid_json" })

    const oversized = await fetch(`${origin}/v1/threads/thread-a/approvals/large/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve", padding: "x".repeat(1024 * 1024) })
    })
    expect(oversized.status).toBe(413)
    expect(await oversized.json()).toMatchObject({ error: "payload_too_large" })

    const oversizedMessage = await fetch(`${origin}/v1/threads/thread-a/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x".repeat(1024 * 1024) })
    })
    expect(oversizedMessage.status).toBe(413)
    expect(await oversizedMessage.json()).toMatchObject({ error: "payload_too_large" })

    const malformedMessage = await fetch(`${origin}/v1/threads/thread-a/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{"
    })
    expect(malformedMessage.status).toBe(400)
    expect(await malformedMessage.json()).toMatchObject({ error: "invalid_json" })
  })

  it("does not expose unexpected server error messages", async () => {
    await start()
    bridge.apiGetThreadRuntime.mockImplementationOnce(() => {
      throw new Error("database failed at /Users/private/internal.sqlite")
    })
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await fetch(`${origin}/v1/threads/thread-a`)
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: "internal_error" })
    } finally {
      consoleError.mockRestore()
    }
  })

  it.each([
    { workspacePath: "/Users/demo/project" },
    { metadata: { workspacePath: "/Users/demo/project" } }
  ])("returns 400 when thread creation rejects a workspace: %j", async (body) => {
    await start()
    bridge.apiCreateThread.mockRejectedValueOnce(
      new WorkspaceValidationError("/Users/demo/project", "不存在或不可访问")
    )
    const response = await fetch(`${origin}/v1/threads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: "invalid_workspace_path",
      message: expect.stringContaining("/Users/demo/project")
    })
    expect(bridge.apiCreateThread).toHaveBeenLastCalledWith({
      workspacePath: "/Users/demo/project"
    })
  })
})
