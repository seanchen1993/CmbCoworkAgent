import { convertToOpenAITool } from "@langchain/core/utils/function_calling"
import { afterEach, expect, it, vi } from "vitest"
import { recentDecisions } from "../../decision/policy"
import { decisionCheckSchema } from "../../decision/check"
import { mockDecisionTurn } from "../../decision/test-fixtures"
import { createDecisionCheckTool } from "./decision-check-tool"

const predicate = { name: "check", type: "predicate", instructions: "Valid?" }
const questions = [
  predicate,
  {
    name: "category",
    type: "choice",
    instructions: "Classify",
    choices: [{ value: false }, { value: "false" }]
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
  expect(definition.parameters).toMatchObject({
    properties: {
      input: { description: expect.stringContaining("array") },
      questions: { description: expect.stringContaining("same input") }
    }
  })
  const example = definition.description?.split("Example: ")[1]
  expect(decisionCheckSchema.parse(JSON.parse(example!)).input).toEqual(expect.any(String))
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
    expect(decisionCheckSchema.safeParse({ ...args, input }).success).toBe(true)
  }
})

it("validates supported Decisions questions without timeout or vendor overrides", () => {
  const valid = (fields: object) => decisionCheckSchema.safeParse({ ...input, ...fields }).success
  expect(valid({ questions: Array(400).fill(predicate) })).toBe(true)
  expect(
    valid({ input: [{ role: "user", content: [{ type: "input_json", data: { a: 1 } }] }] })
  ).toBe(true)
  for (const fields of [
    { input: [] },
    { input: false },
    { input: " " },
    { questions: [] },
    { input: [{ role: "user", content: [{ type: "input_image", image_url: "x" }] }] },
    { questions: Array(401).fill(predicate) },
    { questions: [{ ...questions[1], choices: [{ value: true }, { value: true }] }] },
    { questions: [{ ...questions[2], levels: Array(11).fill({ label: "A" }) }] },
    { questions: [{ ...predicate, name: "a".repeat(65) }] },
    { timeoutMs: 200 },
    { question_mode: "joint" }
  ])
    expect(valid(fields)).toBe(false)
})

it.each(["active", "shadow", "off"] as const)(
  "returns ordered answers and safe telemetry in %s",
  async (mode) => {
    mockDecisionTurn(mode)
    const answers = [
      { type: "predicate", name: "check", probability: 0.9 },
      {
        type: "choice",
        name: "category",
        choice: false,
        confidence: 0.8,
        probabilities: [
          { value: false, probability: 0.9 },
          { value: "false", probability: 0.1 }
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
    const send = vi.fn().mockResolvedValue(Response.json({ model: "flash", answers }))
    vi.stubGlobal("fetch", send)
    const tool = createDecisionCheckTool()
    expect(tool.name).toBe("decision_check")
    expect(JSON.parse(await tool.invoke(decisionCheckSchema.parse(input)))).toEqual({
      ok: true,
      model: "flash",
      answers,
      latencyMs: expect.any(Number)
    })
    expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject(input)
    const event = recentDecisions().at(-1)
    expect(event).toMatchObject({ policyId: "decision_check", source: "model", mode: "explicit" })
    expect(JSON.stringify(event)).not.toContain("secret")
  }
)

it("returns disabled when only hooks are enabled", async () => {
  mockDecisionTurn().features.tool = false
  const send = vi.fn()
  vi.stubGlobal("fetch", send)
  const result = await createDecisionCheckTool().invoke(decisionCheckSchema.parse(input))
  expect(JSON.parse(result)).toMatchObject({ ok: false, reason: "disabled" })
  expect(send).not.toHaveBeenCalled()
})
