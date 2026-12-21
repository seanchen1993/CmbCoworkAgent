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

export const inputSchema = z.union([
  text,
  z
    .array(
      z.strictObject({
        role: z.literal("user"),
        type: z.literal("message").optional(),
        content
      })
    )
    .min(1)
])

const common = { name: z.string().max(64).optional(), instructions: content }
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
  })
])

export const questionsSchema = z.array(question).min(1).max(400)
export type Questions = z.infer<typeof questionsSchema>
export type DecisionInput = z.infer<typeof inputSchema>
