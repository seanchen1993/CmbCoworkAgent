import { canSkipBlankQuestions } from "../../shared/user-input-options"
import type { UserInputRequest, UserInputResponse } from "../types"
import type { WorkInputProgress } from "../services/im/bot-interaction-route"

type WorkUserInputState = "pending" | "answered_pending_resume" | "resumed" | "revoked"

export interface WorkUserInput {
  requestId: string
  workId: string
  taskId: string
  expectedBoardEpoch: number
  bindingId: string | null
  request: UserInputRequest
  state: WorkUserInputState
  response: UserInputResponse | null
  imProgress?: WorkInputProgress
  createdAt: number
}

export function workUserInputFromRow(row: Record<string, unknown>): WorkUserInput {
  return {
    requestId: String(row.request_id),
    workId: String(row.work_id),
    taskId: String(row.task_id),
    expectedBoardEpoch: Number(row.expected_board_epoch),
    bindingId: row.binding_id == null ? null : String(row.binding_id),
    request: JSON.parse(String(row.payload_json)),
    state: row.state as WorkUserInputState,
    response: row.response_json == null ? null : JSON.parse(String(row.response_json)),
    ...(row.im_progress_json ? { imProgress: JSON.parse(String(row.im_progress_json)) } : {}),
    createdAt: Number(row.created_at)
  }
}

export function validWorkUserInputResponse(request: UserInputRequest, response: UserInputResponse): boolean {
  const count = Object.keys(response.answers).length
  if (response.ignored) return count === 0
  return count === request.questions.length && request.questions.every(question => {
    const answer = response.answers[question.id]
    if (!answer || answer.questionId !== question.id) return false
    if (answer.type === "skipped") return canSkipBlankQuestions(request)
    if (answer.type === "other") return Boolean(answer.text.trim())
    const matches = (option: { optionIndex: number; label: string; description: string }) => {
      const saved = question.options[option.optionIndex]
      return saved?.label === option.label && saved.description === option.description
    }
    if (answer.type === "options")
      return Boolean(question.allowMultiple && answer.options.length && answer.options.every(matches) &&
        new Set(answer.options.map(option => option.optionIndex)).size === answer.options.length)
    return !question.allowMultiple && matches(answer)
  })
}
