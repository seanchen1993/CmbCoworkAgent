import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AIMessage, AIMessageChunk, HumanMessage, type BaseMessage } from "@langchain/core/messages"
import { FakeListChatModel } from "@langchain/core/utils/testing"
import { MemorySaver } from "@langchain/langgraph"
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint"
import { createAgent, createMiddleware, FakeToolCallingModel } from "langchain"
import { describe, expect, it, vi } from "vitest"
import { SqlJsSaver } from "../checkpointer/sqljs-saver"
import { createCmbSummarizationMiddleware } from "./context-summarization-middleware"
import { compactIdleThread, type ManualCompactionOptions } from "./manual-compaction"
import {
  buildVisibleForkableCheckpointList,
  describeCheckpointForkability,
  getForkBoundaryMarker,
  readForkDurableTail
} from "../../shared/checkpoint-forkability"

const threadId = "manual-compaction"
const config = { configurable: { thread_id: threadId, checkpoint_ns: "" } }
const controller = () => new AbortController()

function fixture() {
  const model = new FakeListChatModel({ responses: ["保留目标和接口约定", "第二次摘要"] })
  const invoke = vi.spyOn(model, "invoke")
  const rollback = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const write = vi
    .fn<(path: string, content: string) => Promise<() => Promise<void>>>()
    .mockResolvedValue(rollback)
  const options: ManualCompactionOptions = {
    model,
    backend: { stageInternalArtifact: write } as never,
    trigger: { type: "tokens", value: 100_000 },
    keep: { type: "tokens", value: 10_000 }
  }
  return { options, invoke, write, rollback }
}

async function seed(saver: MemorySaver, extra: Record<string, unknown> = {}) {
  const cp = emptyCheckpoint()
  cp.channel_values = {
    messages: [new HumanMessage("任务"), new AIMessage("完成的工作")],
    ...extra
  }
  await saver.put(config, cp, { source: "loop", step: 1, parents: {} })
  return cp.id
}

describe("manual /compact", () => {
  it.each([
    "input", "__start__", "branch:to:tools", "branch:to:model_request", "join:tools",
    "__pregel_tasks", "pending_sends", "tool_calls"
  ])("refuses unfinished %s even before any pending writes", async (kind) => {
    const saver = new MemorySaver()
    const { options, invoke, write } = fixture()
    const cp = emptyCheckpoint()
    cp.channel_values = { messages: [new HumanMessage("目标"), new AIMessage("上轮回答")] }
    if (kind === "__pregel_tasks") cp.channel_values[kind] = [[], [{ node: "tools" }]]
    else if (kind === "tool_calls")
      cp.channel_values.messages = [new AIMessage({ content: "", tool_calls: [{ name: "read", args: {}, id: "1" }] })]
    else if (kind !== "input" && kind !== "pending_sends") cp.channel_values[kind] = null
    await saver.put(config, cp, { source: kind === "input" ? "input" : "loop", step: 2, parents: {} })
    if (kind === "pending_sends") {
      // Current savers drop this legacy top-level field on put. Simulate reading an older row.
      const legacy = (await saver.getTuple(config))!
      Object.assign(legacy.checkpoint, { pending_sends: [{ node: "tools" }] })
      vi.spyOn(saver, "getTuple").mockResolvedValueOnce(legacy)
    }
    await expect(
      compactIdleThread(saver, threadId, "", controller().signal, async () => options)
    ).rejects.toThrow("尚未结束")
    expect(invoke).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect((await saver.getTuple(config))?.checkpoint.id).toBe(cp.id)
  })

  it("rechecks graph activity before committing an already staged summary", async () => {
    const saver = new MemorySaver()
    const id = await seed(saver)
    const { options, write, rollback } = fixture()
    write.mockImplementationOnce(async () => {
      const { checkpoint } = (await saver.getTuple(config))!
      checkpoint.channel_values.__start__ = { messages: [new HumanMessage("继续")] }
      await saver.put(config, checkpoint, { source: "input", step: 2, parents: {} })
      return rollback
    })
    await expect(
      compactIdleThread(saver, threadId, "", controller().signal, async () => options)
    ).rejects.toThrow("已变化")
    expect(rollback).toHaveBeenCalledOnce()
    expect((await saver.getTuple(config))?.checkpoint.id).toBe(id)
  })

  it("keeps a completed turn forkable at the new SQLite checkpoint without duplicating the turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "manual-fork-"))
    const saver = new SqlJsSaver(join(dir, "checkpoint.db"))
    const { options } = fixture()
    try {
      const cp = emptyCheckpoint()
      cp.channel_values = {
        messages: [
          new HumanMessage({ id: "u", content: "目标" }),
          new AIMessage({ id: "a", content: "结果" })
        ]
      }
      const marker = {
        kind: "turn_complete",
        checkpointId: cp.id,
        lastVisibleMessageId: "a",
        boundaryId: "turn-1"
      }
      const tail = [{ id: "replay", key: "record" }]
      const metadata = {
        source: "loop" as const,
        step: 1,
        parents: {},
        cmb_fork_boundary: marker,
        cmb_fork_durable_tail: tail
      }
      await saver.put(config, cp, metadata)
      const before = (await saver.getTuple(config))!
      await compactIdleThread(saver, threadId, "", controller().signal, async () => options)
      const after = (await saver.getTuple(config))!
      expect(after.checkpoint.id).not.toBe(cp.id)
      expect(getForkBoundaryMarker(after)).toEqual({ ...marker, checkpointId: after.checkpoint.id })
      expect(readForkDurableTail(after.metadata)).toEqual(tail)
      expect(
        describeCheckpointForkability(after, { allowLegacyLatestFallback: false })
      ).toMatchObject({ isStableTurnBoundary: true, stableTurnId: "turn-1" })
      expect(
        buildVisibleForkableCheckpointList([after, before], {
          activeRun: false,
          pendingApproval: false
        })
      ).toMatchObject([{ checkpointId: after.checkpoint.id }])
    } finally {
      await saver.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("recovers a settled provider error and starts exactly one new turn using the summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "manual-error-"))
    const saver = new SqlJsSaver(join(dir, "checkpoint.db"))
    const { options, invoke } = fixture()
    const model = new FakeToolCallingModel({ toolCalls: [[], []] })
    const generate = vi.spyOn(FakeToolCallingModel.prototype, "_generate")
    try {
      const agent = createAgent({ checkpointer: saver, model, tools: [] })
      await agent.invoke({ messages: [new HumanMessage("目标")] }, config)
      generate.mockRejectedValueOnce(new Error("context_length_exceeded"))
      await expect(
        agent.invoke({ messages: [new HumanMessage("继续实现")] }, config)
      ).rejects.toThrow("context_length_exceeded")
      const failed = (await saver.getTuple(config))!
      expect(failed.pendingWrites?.map((w) => w[1])).toEqual(["__error__"])
      expect(
        await compactIdleThread(saver, threadId, "", controller().signal, async () => options)
      ).toBe("completed")
      expect(invoke).toHaveBeenCalledOnce()
      expect(JSON.stringify(invoke.mock.calls[0][0])).toContain("继续实现")
      const after = (await saver.getTuple(config))!
      expect(after.pendingWrites).toEqual([])
      expect(after.checkpoint.channel_values).not.toHaveProperty("branch:to:model_request")
      expect(getForkBoundaryMarker(after)).toBeNull()
      generate.mockClear()
      const resumed = createAgent({
        checkpointer: saver,
        model,
        tools: [],
        middleware: [createCmbSummarizationMiddleware(options)]
      })
      await resumed.invoke({ messages: [new HumanMessage("现在继续")] }, config)
      expect(generate).toHaveBeenCalledOnce()
      expect(generate.mock.calls[0][0].map((m) => m.text)).toEqual([
        expect.stringContaining("保留目标和接口约定"),
        "现在继续"
      ])
    } finally {
      generate.mockRestore()
      await saver.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(["tools", "interrupt", "queued", "mixed", "changed"])(
    "does not bypass %s writes on model failure",
    async (kind) => {
      const saver = new MemorySaver()
      const { options, invoke, write } = fixture()
      await seed(saver, {
        "branch:to:model_request": null,
        ...(kind === "tools" && { "branch:to:tools": null }),
        ...(kind === "interrupt" && { __interrupt__: [{ id: "input" }] }),
        ...(kind === "queued" && { __pregel_tasks: [[{ node: "tools" }], []] })
      })
      const target = (await saver.getTuple(config))!.config
      await saver.putWrites(target, [["__error__", { message: "model failed" }]], "failure")
      const addWrite = () => saver.putWrites(target, [["messages", []]], "pending")
      if (kind === "mixed") await addWrite()
      if (kind === "changed")
        invoke.mockImplementationOnce(async () => {
          await addWrite()
          return new AIMessageChunk("有效摘要")
        })
      await expect(
        compactIdleThread(saver, threadId, "", controller().signal, async () => options)
      ).rejects.toThrow(kind === "changed" ? "已变化" : "尚未结束")
      expect(invoke).toHaveBeenCalledTimes(kind === "changed" ? 1 : 0)
      expect(write).not.toHaveBeenCalled()
    }
  )

  it("persists a standalone handoff in the real saver, leaves raw history intact and uses the handoff after reopening", async () => {
    const dir = await mkdtemp(join(tmpdir(), "manual-compaction-"))
    const file = join(dir, "checkpoint.db")
    let saver = new SqlJsSaver(file)
    const { options, invoke, write } = fixture()
    const outer: string[][] = []
    const agent = () =>
      createAgent({
        checkpointer: saver,
        tools: [],
        model: new FakeToolCallingModel({ toolCalls: [[], []] }),
        middleware: [
          createCmbSummarizationMiddleware(options),
          createMiddleware({
            name: "observeAgentRequest",
            wrapModelCall(request, handler) {
              outer.push(request.messages.map((m) => m.text))
              return handler(request)
            }
          })
        ]
      })
    const compact = (focus = "") =>
      compactIdleThread(saver, threadId, focus, controller().signal, async () => options)
    try {
      await agent().invoke(
        {
          messages: [
            new HumanMessage("项目目标"),
            new AIMessage("早期的完整记录"),
            new HumanMessage("实现接口")
          ]
        },
        config
      )
      expect(invoke).not.toHaveBeenCalled()
      const before = await saver.getTuple(config)
      const focus = "只强调接口与待办 {conversation}"
      expect(await compact(focus)).toBe("completed")
      expect(outer).toHaveLength(1)
      expect(invoke).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(invoke.mock.calls[0][0])).toContain(focus)
      expect(write.mock.calls[0][1]).toContain("早期的完整记录")
      expect(write.mock.calls[0][1]).not.toContain(focus)

      await saver.close()
      saver = new SqlJsSaver(file)
      const after = await saver.getTuple(config)
      expect(after?.checkpoint.id).not.toBe(before?.checkpoint.id)
      expect(after?.checkpoint.channel_values.messages).toEqual(
        before?.checkpoint.channel_values.messages
      )
      expect(after?.checkpoint.channel_values._summarizationEvent).toMatchObject({ cutoffIndex: 4 })
      expect(await compact()).toBe("empty")
      expect(invoke).toHaveBeenCalledTimes(1)
      await agent().invoke({ messages: [new HumanMessage("继续下一步")] }, config)
      expect(outer).toHaveLength(2)
      expect(outer[1]).toEqual([expect.stringContaining("保留目标和接口约定"), "继续下一步"])
      expect(outer[1].join("")).not.toContain(focus)
      expect(await compact()).toBe("completed")
      const second = JSON.stringify(invoke.mock.calls[1][0])
      expect(second).toContain("保留目标和接口约定")
      expect(second).toContain("继续下一步")
      expect(second).not.toContain(focus)
      expect(second).not.toContain("早期的完整记录")
    } finally {
      await saver.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("skips empty history and rejects interrupted requests before invoking a model", async () => {
    const saver = new MemorySaver()
    const { options, invoke } = fixture()
    const compact = () =>
      compactIdleThread(saver, threadId, "", controller().signal, async () => options)
    expect(await compact()).toBe("empty")
    await seed(saver, { __interrupt__: [{ id: "approval" }] })
    await expect(compact()).rejects.toThrow("尚未结束")
    expect(invoke).not.toHaveBeenCalled()
  })

  it("checks the summary budget before creating a transcript", async () => {
    const saver = new MemorySaver()
    const id = await seed(saver)
    const { options, write } = fixture()
    await expect(
      compactIdleThread(saver, threadId, "", controller().signal, async () => ({
        ...options,
        postCompactionInputBudgetTokens: 1
      }))
    ).rejects.toThrow("摘要超过模型上下文预算")
    expect(write).not.toHaveBeenCalled()
    expect((await saver.getTuple(config))?.checkpoint.id).toBe(id)
  })

  it("keeps the same focus on quality retries and respects attachment omissions in the prompt and archive", async () => {
    const saver = new MemorySaver()
    await seed(saver)
    const { options, invoke, write } = fixture()
    invoke.mockResolvedValueOnce(new AIMessageChunk(""))
    const omit = (messages: BaseMessage[]) => messages.filter((m) => m.text !== "完成的工作")
    const result = await compactIdleThread(
      saver,
      threadId,
      "保留未完成事项",
      controller().signal,
      async () => ({ ...options, projectSummaryHistory: omit, projectArchiveHistory: omit })
    )
    expect(result).toBe("completed")
    expect(invoke).toHaveBeenCalledTimes(2)
    for (const [input] of invoke.mock.calls) {
      expect(JSON.stringify(input)).toContain("保留未完成事项")
      expect(JSON.stringify(input)).not.toContain("完成的工作")
    }
    expect(write.mock.calls[0][1]).not.toContain("完成的工作")
  })

  it.each(["cancel", "failure", "archive", "changed"])(
    "never overwrites the active checkpoint on %s",
    async (scenario) => {
      const saver = new MemorySaver()
      let expected = await seed(saver)
      const { options, invoke, write } = fixture()
      const abort = controller()
      invoke.mockImplementationOnce(async () => {
        if (scenario === "cancel") abort.abort()
        if (scenario === "failure") throw new Error("model failed")
        if (scenario === "changed") expected = await seed(saver, { changed: true })
        return new AIMessageChunk("有效摘要")
      })
      if (scenario === "archive") write.mockRejectedValueOnce(new Error("no space"))
      await expect(
        compactIdleThread(saver, threadId, "", abort.signal, async () => options)
      ).rejects.toThrow()
      expect((await saver.getTuple(config))?.checkpoint.id).toBe(expected)
      if (scenario !== "archive") expect(write).not.toHaveBeenCalled()
    }
  )
})
