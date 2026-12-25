import { it, expect, vi } from "vitest"
import { AIMessage } from "@langchain/core/messages"
import { fileProgramMiddleware, planMaterials, type FileTurn } from "./graph"
import { createSessionDocuments } from "../desktop-reader/inline"
import { ApprovalDecisionBroker } from "../agent/approval-decision-broker"
import type { ApprovalRequest } from "../types"
import type { BoundTask } from "./ipc"
const execute = vi.hoisted(() => vi.fn())
vi.mock("./ipc", () => ({ executeTask: execute, runtimeAvailable: () => true }))
const signal = new AbortController().signal
function fixture() {
  const check = vi.fn()
  const original = vi.fn(async () => Buffer.from("hello"))
  const turn: FileTurn = {
    threadId: "t",
    modelId: "m",
    source: "desktop",
    question: "compare",
    hasInputs: true,
    check,
    owner: { webContents: { id: 41 }, isDestroyed: () => false } as FileTurn["owner"]
  }
  const docs = createSessionDocuments(
    ["now", "then"].map((submission) => ({
      submission,
      threadId: "t",
      modelId: "m",
      source: "desktop" as const,
      vision: false,
      routeFingerprint: "r",
      files: [
        {
          position: 1,
          name: "demo.csv",
          unscanned: true as const,
          size: 5,
          imageCount: 0,
          load: original
        }
      ],
      assertCurrent: check
    }))
  )!
  const scope = { listed: new Set([1, 2]), projections: [{ position: 2, text: "selected" }] }
  return { turn, check, original, docs, scope }
}
it("binds prior versions to the listed positions, rejects an empty or hidden batch", async () => {
  const { turn, docs, scope, original, check } = fixture()
  for (const positions of [[], [3], [1, 1]])
    expect(() => planMaterials(turn, docs, scope, positions)).toThrow()
  expect(() => planMaterials(turn, undefined, undefined, [])).toThrow()
  expect(() => planMaterials(turn, docs, { ...scope, listed: new Set([1]) }, [2])).toThrow()
  expect(() => planMaterials({ ...turn, threadId: "fork" }, docs, scope, [2])).toThrow()
  const inputs = planMaterials(turn, docs, scope, [2, 1])
  expect(inputs.originals).toEqual([docs.files[1], docs.files[0]])
  expect(original).not.toHaveBeenCalled()
  expect(await inputs.load(signal)).toHaveLength(2)
  expect(original).toHaveBeenCalledTimes(2)
  check.mockImplementation(() => {
    throw Error("revoked")
  })
  await expect(inputs.load(signal)).rejects.toThrow()
  expect(original).toHaveBeenCalledTimes(2)
})
it("grants Bot and legacy material only as read projections, never the underlying file", async () => {
  const { turn, docs, scope, original } = fixture()
  for (const source of ["desktop", "bot"] as const) {
    const bound = {
      ...docs,
      source,
      files: docs.files.map((f) => ({
        ...f,
        unscanned: source === "bot" ? (true as const) : undefined
      }))
    }
    expect(() => planMaterials({ ...turn, source }, bound, scope, [1])).toThrow()
    const plan = planMaterials({ ...turn, source }, bound, scope, [2])
    expect(plan.originals).toEqual([])
    const [item] = await plan.load(signal)
    expect(Buffer.from(item.bytes).toString()).toBe('["selected"]')
  }
  expect(original).not.toHaveBeenCalled()
})
it("issues a single root grant bound to returned arguments, never exposes private output", async () => {
  const { turn, docs, scope } = fixture()
  const approve = vi.fn(async (req: ApprovalRequest) => ({
    type: "approve" as const,
    tool_call_id: req.id
  }))
  const load = vi.fn(async () => {})
  const middleware = fileProgramMiddleware({
    skills: { text: "", load },
    turn,
    docs,
    scope: () => scope,
    check: turn.check,
    approve,
    model: { ref: "m" } as never
  })
  const op = middleware.tools![0] as {
    name: string
    invoke: (v: unknown) => Promise<{ content: string }>
  }
  const args = {
    title: "count",
    positions: [1],
    source: "pass",
    outputs: [{ key: "summary", format: "json", save: true }]
  }
  const issue = async (id: string, advertised = true) => {
    const call = { name: op.name, id, args, type: "tool_call" as const }
    await (
      middleware.wrapModelCall as (r: unknown, f: () => Promise<AIMessage>) => Promise<unknown>
    )(
      { messages: [], tools: advertised ? [op] : [] },
      async () => new AIMessage({ content: "", tool_calls: [call] })
    )
    return call
  }
  execute.mockImplementation(async (_w, _r, _valid, task: BoundTask) => {
    expect(await task.confirm("consent", "scope", signal)).toBe(true)
    expect(await task.inputs(signal)).toHaveLength(1)
    await task.loadInputSkills?.()
    task.direct.report("private evidence")
    return "receipt"
  })
  await op.invoke(await issue("x", false))
  await op.invoke({ ...(await issue("y")), args: { ...args, positions: [2] } })
  expect(execute).not.toHaveBeenCalled()
  const call = await issue("z")
  const receipt = await op.invoke(call)
  expect(receipt.content).toContain("receipt")
  expect(receipt.content).not.toContain("private evidence")
  await (
    middleware.wrapModelCall as (
      r: unknown,
      f: (r: { messages: { content: string }[] }) => Promise<AIMessage>
    ) => Promise<unknown>
  )({ messages: [receipt], tools: [op] }, async (r) => {
    expect(r.messages[0].content).toContain("private evidence")
    return new AIMessage("done")
  })
  expect(receipt.content).not.toContain("private evidence")
  await op.invoke(call)
  expect(load.mock.calls).toEqual([[[docs.files[0]]]])
  expect(approve).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(1)
})
it("excludes other windows and remote approval without consuming the grant", () => {
  const broker = new ApprovalDecisionBroker()
  const resolve = vi.fn()
  broker.register({
    request: { id: "req", tool_call: { id: "x" } } as ApprovalRequest,
    threadId: "t",
    runtimeThreadId: "t",
    desktopOwnerId: 41,
    resolve
  })
  const decide = (source: Parameters<typeof broker.decide>[0]["source"]) =>
    broker.decide({ requestId: "req", decision: { type: "approve", tool_call_id: "x" }, source })
  expect(decide({ kind: "desktop", webContentsId: 42 }).accepted).toBe(false)
  expect(decide({ kind: "im", principalId: "i", conversationKey: "c" }).accepted).toBe(false)
  expect(decide({ kind: "desktop", webContentsId: 41 }).accepted).toBe(true)
  expect(resolve).toHaveBeenCalledTimes(1)
})

it("preflights aggregate bytes before loading any original for every file family", async () => {
  const { turn, docs, scope, original } = fixture()
  for (const name of [
    "a.docx",
    "a.xlsx",
    "a.pptx",
    "a.pdf",
    "a.png",
    "a.txt",
    "archive.zip",
    "README"
  ]) {
    const files = docs.files.map((f) => ({ ...f, name, size: 256 * 1024 ** 2 }))
    expect(() => planMaterials(turn, { ...docs, files }, scope, [1, 2])).not.toThrow()
    files[1].size++
    expect(() => planMaterials(turn, { ...docs, files }, scope, [1, 2])).toThrow(/512 MiB/)
  }
  expect(original).not.toHaveBeenCalled()
})
