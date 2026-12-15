import { z } from "zod"

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const thread = z.string().min(1).max(256)

/** A topic in the parent conversation, never an instruction or delivery grant. */
export const botWorkReferenceSchema = z.object({
  botId: id,
  workId: id,
  threadId: thread,
  parentThreadId: thread,
  title: z.string().min(1).max(160),
  group: z.object({ id, version: z.number().int().positive() }).optional()
})
export type BotWorkReference = z.infer<typeof botWorkReferenceSchema>
