import { z } from "zod"

const text = z.string().refine((value) => value.trim().length > 0)
const parts = z
  .array(
    z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("input_text"), text: z.string() }),
      z.strictObject({
        type: z.literal("input_json"),
        data: z.union([
          z.record(z.string(), z.unknown()),
          z.array(z.record(z.string(), z.unknown()))
        ])
      })
    ])
  )
  .min(1)
  .refine((items) => items.some((p) => p.type === "input_json" || p.text.trim()))
const content = z.union([text, parts])

const messages = z
  .array(
    z.strictObject({
      role: z.literal("user"),
      type: z.literal("message").optional(),
      content
    })
  )
  .min(1)
const inputHint =
  'Use a non-empty string or an array of user messages. Wrap a single message like [{"role":"user","content":"..."}].'
export const inputSchema = z.union([text, messages], { error: inputHint }).describe(inputHint)

const common = {
  name: z.string().max(64).optional(),
  instructions: content.describe("State the criterion to evaluate, preferably as a plain string.")
}
const description = z.string().optional()
const choices = z
  .array(
    z.strictObject({
      value: z.union([z.string(), z.boolean()]),
      description
    })
  )
  .min(2)
  .max(255)
  .refine((items) => new Set(items.map((c) => c.value)).size === items.length)
  .describe("Provide 2–255 options with distinct values.")
const question = z.discriminatedUnion("type", [
  z.strictObject({ ...common, type: z.literal("predicate") }),
  z.strictObject({ ...common, type: z.literal("choice"), choices }),
  z.strictObject({
    ...common,
    type: z.literal("score"),
    levels: z
      .array(z.strictObject({ label: z.string(), description }))
      .min(2)
      .max(10)
      .describe("List 2–10 rating levels from lowest to highest.")
  })
])

export const questionsSchema = z
  .array(question)
  .min(1)
  .max(400)
  .describe("Ask 1–400 questions about the same input in one call.")
export type Questions = z.infer<typeof questionsSchema>
export type DecisionInput = z.infer<typeof inputSchema>
