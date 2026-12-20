import { z } from "zod"
import type { Questions } from "./client"

const text = z.string().trim().min(1)
const question = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("noul"),
    instructions: text,
    criteria: z.strictObject({ true: text, false: text }).optional()
  }),
  z.strictObject({
    type: z.literal("choice"),
    instructions: text,
    criteria: z.record(text, text).refine((entries) => Object.keys(entries).length > 0)
  }),
  z.strictObject({ type: z.literal("score"), instructions: text, criteria: z.array(text).min(1) })
])

export const questionsSchema = z.record(text, question).refine((questions) => {
  const count = Object.keys(questions).length
  return count >= 1 && count <= 12
}, "Expected 1 to 12 questions") satisfies z.ZodType<Questions>
