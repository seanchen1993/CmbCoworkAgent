import { z } from "zod"
import { taskSchema } from "./journal"
import { referenceSchema, scopeSchema } from "./vault"

export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
const source = {
  operation: z.uuid(),
  sha256: digestSchema,
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\\/:\p{Cc}\p{Cf}]+$/u),
  allowPdfTextLayer: z.boolean(),
  allowUncroppedSlides: z.boolean(),
  sheetRange: z
    .strictObject({ sheet: z.int().positive(), range: z.string().min(1).max(21) })
    .optional()
}

export const parseSchema = z.strictObject({
  type: z.literal("parse"),
  ...source,
  original: z.string().max(70_000_000)
})
export const parsedSchema = z.strictObject({
  type: z.literal("parsed"),
  missing: z.array(z.string().max(512)).max(32),
  snapshot: z.strictObject({
    parserVersion: z.literal("protected-1"),
    completeTail: z.boolean(),
    passages: z
      .array(
        z.strictObject({
          number: z.int().positive(),
          location: z.string().min(1).max(256),
          text: z.string().min(1).max(8192)
        })
      )
      .max(100000),
    figures: z
      .array(
        z.strictObject({
          number: z.int().positive(),
          webp: z.string().max(2800000)
        })
      )
      .max(256)
  })
})

export const commandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("ask"), task: taskSchema }),
  z.strictObject({
    action: z.literal("review"),
    scope: scopeSchema,
    ref: referenceSchema,
    question: z.string().trim().min(1).max(8192),
    start: z.int().positive().max(100256).optional(),
    step: z.strictObject({ task: digestSchema, retry: z.boolean() }).optional()
  }),
  z.strictObject({ action: z.literal("catalog"), scope: scopeSchema }),
  z.strictObject({ action: z.literal("clear"), scope: scopeSchema }),
  z.strictObject({ action: z.literal("progress"), scope: scopeSchema, ref: referenceSchema }),
  z.strictObject({
    action: z.literal("outline"),
    scope: scopeSchema,
    ref: referenceSchema,
    start: z.int().positive().max(100000)
  }),
  z.strictObject({ action: z.literal("revoke"), scope: scopeSchema, ref: referenceSchema }),
  z.strictObject({ action: z.literal("status"), scope: scopeSchema, submission: z.uuid() }),
  z.strictObject({
    action: z.literal("import"),
    scope: scopeSchema,
    consent: z.literal(true),
    ...source
  })
])
export type ReaderCommand = z.infer<typeof commandSchema>
export type ParseRequest = z.infer<typeof parseSchema>
export const protocolVersion = "cmb-attachment-reader/2"

export const readySchema = z.strictObject({
  type: z.literal("ready"),
  binding: digestSchema
})
