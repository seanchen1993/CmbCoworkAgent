import { z } from "zod"
import { questionsSchema } from "../decision/questions"
import type { EvaluationFields } from "./types"

const contextCommand = z.string().trim().min(1).optional()
const decisionFields = z.object({
  questions: questionsSchema.optional(),
  minConfidence: z.number().positive().max(1).optional(),
  includeDiff: z.boolean().optional(),
  files: z.array(z.string().trim().min(1)).min(1).optional(),
  contextCommand
})

// Shared by the catalog worker and the runtime file readers.
export function parseEvaluationFields(
  type: string,
  raw: { prompt?: unknown; contextCommand?: unknown }
): EvaluationFields | null {
  if (type === "prompt") {
    const command = contextCommand.safeParse(raw.contextCommand)
    return command.success ? { contextCommand: command.data } : null
  }
  if (type !== "decision") return {}
  const parsed = decisionFields.safeParse(raw)
  if (!parsed.success) return null
  if (!parsed.data.questions && !(typeof raw.prompt === "string" && raw.prompt.trim())) return null
  return parsed.data
}
