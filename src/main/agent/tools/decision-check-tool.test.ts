import { convertToOpenAITool } from "@langchain/core/utils/function_calling"
import { afterEach, expect, it, vi } from "vitest"
import { recentDecisions } from "../../decision/policy"
import { decisionCheckSchema } from "../../decision/check"
import { decisionToolSchema } from "../../decision/questions"
import { mockDecisionTurn } from "../../decision/test-fixtures"
import { createDecisionCheckTool } from "./decision-check-tool"

const predicate = { name: "check", type: "predicate", instructions: "Valid?" }
const questions = [
  predicate,
  {
    name: "category",
    type: "choice",
    instructions: "Classify",
    choices: [{ value: "approve" }, { value: "block" }]
  },
  {
    name: "quality",
    type: "score",
    instructions: "Rate",
    levels: [{ label: "poor" }, { label: "good" }]
  }
]
const input = { input: "secret body", questions }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it("shows the model how to pass input and provides a valid example", () => {
  const definition = convertToOpenAITool(createDecisionCheckTool()).function
  expect(definition.description).toContain("plain string")
  expect(definition.description).toContain("zero-based")
  expect(definition.description).toContain("input_too_large")
  expect(definition.parameters).toMatchObject({
    properties: {
      input: { description: expect.stringContaining("array") },
      questions: { description: expect.stringContaining("same input") }
    }
  })
  const example = definition.description?.split("Example: ")[1]
  expect(decisionToolSchema.parse(JSON.parse(example!)).input).toEqual(expect.any(String))
})

it("explains how to correct a single message before calling the service", async () => {
  mockDecisionTurn()
  const send = vi.fn()
  vi.stubGlobal("fetch", send)
  const tool = createDecisionCheckTool()
  const message = { role: "user", content: "Test connectivity: is this a simple yes/no check?" }
  const args = { input: message, questions: [predicate] }
  await expect(tool.invoke({ type: "tool_call", name: tool.name, args })).rejects.toThrow(
    /string.*array.*single message/
  )
  expect(send).not.toHaveBeenCalled()
  for (const input of [message.content, [message]]) {
    expect(decisionToolSchema.safeParse({ ...args, input }).success).toBe(true)
  }
})

it("validates supported Decisions questions without timeout or vendor overrides", () => {
  const valid = (fields: object) => decisionToolSchema.safeParse({ ...input, ...fields }).success
  const unnamed = { type: "predicate", instructions: "Valid?" }
  expect(valid({ questions: Array(400).fill(unnamed) })).toBe(true)
  expect(
    valid({ input: [{ role: "user", content: [{ type: "input_json", data: { a: 1 } }] }] })
  ).toBe(true)
  for (const fields of [
    { input: [] },
    { input: false },
    { input: " " },
    { questions: [] },
    { input: [{ role: "user", content: [{ type: "input_image", image_url: "x" }] }] },
    { questions: Array(401).fill(unnamed) },
    { questions: [{ ...questions[1], choices: [{ value: "a" }, { value: "a" }] }] },
    { questions: [{ ...questions[2], levels: Array(11).fill({ label: "A" }) }] },
    { questions: [{ ...predicate, name: "a".repeat(65) }] },
    { timeoutMs: 200 },
    { question_mode: "joint" }
  ])
    expect(valid(fields)).toBe(false)
})

it("keeps structured instructions and boolean choices available to hooks only", () => {
  const structured = [{ type: "input_text", text: "Classify" }]
  for (const question of [
    { ...predicate, instructions: structured },
    { ...questions[1], choices: [{ value: true }, { value: false }] }
  ]) {
    const args = { input: "test", questions: [question] }
    expect(decisionCheckSchema.safeParse(args).success).toBe(true)
    expect(decisionToolSchema.safeParse(args).success).toBe(false)
  }
})

it("reports invalid fields and names before calling the decision service", async () => {
  mockDecisionTurn()
  const send = vi.fn()
  vi.stubGlobal("fetch", send)
  const tool = createDecisionCheckTool()
  const invoke = (fields: object) =>
    tool.invoke({ type: "tool_call", name: tool.name, args: { ...input, ...fields } })
  await expect(invoke({ cool: true })).rejects.toThrow(/cool.*input, questions/)
  await expect(invoke({ questions: [{ ...predicate, cool: true }] })).rejects.toThrow(
    /cool.*instructions.*type/
  )
  await expect(invoke({ questions: [predicate, predicate] })).rejects.toThrow(
    /unique name[\s\S]*questions\[1\]\.name/
  )
  await expect(invoke({ questions: [{ ...predicate, name: " " }] })).rejects.toThrow(/non-blank/)
  expect(send).not.toHaveBeenCalled()
})

it.each(["active", "shadow", "off"] as const)(
  "returns only ordered answers and keeps telemetry internal in %s",
  async (mode) => {
    mockDecisionTurn(mode)
    const answers = [
      { type: "predicate", name: "check", probability: 0.9 },
      {
        type: "choice",
        name: "category",
        choice: "approve",
        confidence: 0.8,
        probabilities: [
          { value: "approve", probability: 0.9 },
          { value: "block", probability: 0.1 }
        ]
      },
      {
        type: "score",
        name: "quality",
        score: 0.75,
        confidence: 0.9,
        probabilities: [
          { value: 0, label: "poor", probability: 0.25 },
          { value: 1, label: "good", probability: 0.75 }
        ]
      }
    ]
    const usage = { total_tokens: 783 }
    const send = vi.fn().mockResolvedValue(Response.json({ model: "flash", answers, usage }))
    vi.stubGlobal("fetch", send)
    const tool = createDecisionCheckTool()
    expect(tool.name).toBe("decision_check")
    expect(JSON.parse(await tool.invoke(decisionToolSchema.parse(input)))).toEqual({
      ok: true,
      answers
    })
    expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject(input)
    const event = recentDecisions().at(-1)
    expect(event).toMatchObject({ policyId: "decision_check", source: "model", mode: "explicit" })
    expect(JSON.stringify(event)).not.toContain("secret")
  }
)

it("returns only the failure reason and marks subsequent skipped requests", async () => {
  mockDecisionTurn()
  const send = vi.fn().mockResolvedValue(new Response("", { status: 429 }))
  vi.stubGlobal("fetch", send)
  const tool = createDecisionCheckTool()
  const ask = async () => JSON.parse(await tool.invoke(decisionToolSchema.parse(input)))
  expect(await ask()).toEqual({ ok: false, reason: "http_429" })
  expect(await ask()).toEqual({ ok: false, reason: "http_429", skipped: true })
  expect(send).toHaveBeenCalledOnce()
})

it("returns disabled when only hooks are enabled", async () => {
  mockDecisionTurn().features.tool = false
  const send = vi.fn()
  vi.stubGlobal("fetch", send)
  const result = await createDecisionCheckTool().invoke(decisionToolSchema.parse(input))
  expect(JSON.parse(result)).toMatchObject({ ok: false, reason: "disabled" })
  expect(send).not.toHaveBeenCalled()
})
