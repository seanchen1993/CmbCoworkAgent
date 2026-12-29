import type { AnswerValue, DesignQuestionRound, QuestionDef } from "./types"

function answerValues(value: AnswerValue | undefined): string[] {
  if (Array.isArray(value)) return value.filter((item) => item.trim())
  return typeof value === "string" && value.trim() ? [value] : []
}

export function formatQuestionAnswer(
  question: QuestionDef,
  value: AnswerValue | undefined
): string {
  const values = answerValues(value)
  if (!values.length) return ""
  return values
    .map((item) => {
      if (question.type === "direction-cards")
        return (
          question.cards?.find((card) => card.id === item)?.label ??
          question.optionLabels?.[item] ??
          item
        )
      if (question.type === "chips") return question.optionLabels?.[item] ?? item
      return item
    })
    .join("、")
}

export function answeredQuestionCount(round: DesignQuestionRound): number {
  return round.questions.filter((question) => answerValues(round.answers[question.id]).length > 0)
    .length
}

export function questionRoundAnswer(round: DesignQuestionRound, question: QuestionDef): string {
  return (
    formatQuestionAnswer(question, round.answers[question.id]) ||
    (round.skipped ? "已跳过" : "未填写")
  )
}
