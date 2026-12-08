import { normalizeQuestionDef } from "../../../shared/managed-design-session"

export function parseDesignQuestionnaire(text: string): {
  questions: unknown[]
  validEmpty: boolean
} {
  let body = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "").trim()
  const form = /^<question-form\b[^>]*>([\s\S]*)<\/question-form>$/i.exec(body)
  if (form) body = form[1].trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body)
  if (fenced) body = fenced[1].trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error("未能解析澄清问卷，可以重试或跳过并生成。")
  }
  const questions = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && "questions" in parsed
      ? parsed.questions
      : null
  if (!Array.isArray(questions) || questions.some((question) => !normalizeQuestionDef(question)))
    throw new Error("澄清问卷格式无效，可以重试或跳过并生成。")
  return { questions, validEmpty: !Array.isArray(parsed) && questions.length === 0 }
}

/** Read only closed top-level question objects; partial JSON never reaches the UI. */
export function readCompleteDesignQuestions(text: string): unknown[] {
  let body = text.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, "").trim()
  const form = /<question-form\b[^>]*>/i.exec(body)
  if (form) body = body.slice(form.index + form[0].length)
  body = body.replace(/^```(?:json)?\s*/i, "").trimStart()
  const field = /"questions"\s*:\s*\[/.exec(body)
  const start = field ? field.index + field[0].length - 1 : body.startsWith("[") ? 0 : -1
  if (start < 0) return []
  const questions: unknown[] = []
  let depth = 1,
    objectStart = -1,
    inString = false,
    escaped = false
  for (let i = start + 1; i < body.length; i++) {
    const ch = body[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (inString && ch === "\\") {
      escaped = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === "{" || ch === "[") {
      if (depth === 1 && ch === "{") objectStart = i
      depth++
    } else if (ch === "}" || ch === "]") {
      depth--
      if (depth === 0) break
      if (depth === 1 && ch === "}" && objectStart >= 0) {
        try {
          const question: unknown = JSON.parse(body.slice(objectStart, i + 1))
          if (normalizeQuestionDef(question)) questions.push(question)
        } catch {
          /* The final compatibility parser may repair malformed JSON. */
        }
        objectStart = -1
      }
    }
  }
  return questions
}

export class DesignQuestionStream {
  private text = ""
  private readonly seen = new Set<string>()
  readonly questions: unknown[] = []

  push(token: string): unknown[] {
    this.text += token
    const added: unknown[] = []
    for (const question of readCompleteDesignQuestions(this.text)) {
      const id = normalizeQuestionDef(question)!.id
      if (this.seen.has(id)) continue
      this.seen.add(id)
      this.questions.push(question)
      added.push(question)
    }
    return added
  }
}
