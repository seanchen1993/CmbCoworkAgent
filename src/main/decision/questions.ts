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

function strictFields<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Unknown field(s) ${issue.keys.join(", ")}. Allowed fields: ${Object.keys(shape).join(", ")}.`
        : undefined
  })
}

function buildQuestions(target: "api" | "tool") {
  const tool = target === "tool"
  const common = {
    name: tool
      ? z.string().max(64).regex(/\S/, "Use a non-blank name or omit it.").optional()
      : z.string().max(64).optional(),
    instructions: tool
      ? z
          .string({ error: "Use a plain string for the criterion." })
          .regex(/\S/, "State a non-empty criterion.")
          .describe("State the criterion to evaluate.")
      : content
  }
  const description = z.string().optional()
  const choices = z
    .array(
      strictFields({
        value: tool
          ? z.string({ error: "Use a string value. For yes/no questions use predicate." })
          : z.union([z.string(), z.boolean()]),
        description
      })
    )
    .min(2)
    .max(255)
    .refine((items) => new Set(items.map((c) => c.value)).size === items.length, {
      message: "Use distinct values for all choices."
    })
    .describe("Provide 2–255 mutually exclusive options. Describe when each applies.")
  const question = z.discriminatedUnion("type", [
    strictFields({ ...common, type: z.literal("predicate") }),
    strictFields({ ...common, type: z.literal("choice"), choices }),
    strictFields({
      ...common,
      type: z.literal("score"),
      levels: z
        .array(strictFields({ label: z.string(), description }))
        .min(2)
        .max(10)
        .describe("List 2–10 levels from lowest to highest. Describe each level's criteria.")
    })
  ])
  return z.array(question).min(1).max(400)
}

export const questionsSchema = buildQuestions("api")
export const decisionToolSchema = strictFields({
  input: inputSchema,
  questions: buildQuestions("tool")
    .superRefine((items, ctx) => {
      const names = new Set<string>()
      items.forEach(({ name }, index) => {
        if (name === undefined) return
        if (names.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: [index, "name"],
            message: "Use a unique name for each question or omit it."
          })
        }
        names.add(name)
      })
    })
    .describe("Ask 1–400 questions about the same input. Prefer unique names for multiple items.")
})

export type Questions = z.infer<typeof questionsSchema>
export type DecisionInput = z.infer<typeof inputSchema>
