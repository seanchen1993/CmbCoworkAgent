import { PulsingDot } from "./common"
import { S } from "./styles"
import type { AnswerValue, QuestionDef } from "./types"
import type { DesignGateStage } from "../../../../shared/design-gates"

export function QuestionsPanel({
  questions,
  answers,
  isLoading,
  submitting,
  onAnswer,
  onContinue,
  onSkip,
  gateStage,
  gateQuestions,
  gateAnswers,
  onGateAnswer,
  onGateSubmit,
}: {
  questions: QuestionDef[]
  answers: Record<string, AnswerValue>
  isLoading: boolean
  submitting?: boolean
  onAnswer: (id: string, value: AnswerValue) => void
  onContinue: () => void
  onSkip: () => void
  gateStage?: DesignGateStage
  gateQuestions?: Array<{ id: string; header: string; question: string; options: Array<{ label: string; value?: string; description: string }>; allowMultiple?: boolean }>
  gateAnswers?: Record<string, string | string[]>
  onGateAnswer?: (id: string, value: string | string[]) => void
  onGateSubmit?: () => void
}) {
  function isAnswered(q: QuestionDef): boolean {
    const v = answers[q.id]
    if (!v) return false
    if (Array.isArray(v)) return v.length > 0
    return v.trim().length > 0
  }

  const answeredCount = questions.filter(isAnswered).length
  const requiredQuestions = questions.filter((q) => q.required)
  const allAnswered = requiredQuestions.length > 0 ? requiredQuestions.every(isAnswered) : true
  const canContinue = !submitting && !isLoading && allAnswered
  const visibleGateQuestions = gateQuestions ?? []
  const gateReady = visibleGateQuestions.length > 0 && visibleGateQuestions.every((q) => {
    const value = gateAnswers?.[q.id]
    return Array.isArray(value) ? value.length > 0 : Boolean(value)
  })

  function toggleChip(qId: string, opt: string, multi: boolean) {
    if (!multi) {
      onAnswer(qId, opt)
      return
    }
    const current = answers[qId]
    const arr: string[] = Array.isArray(current) ? current : (current ? [current as string] : [])
    const q = questions.find((item) => item.id === qId)
    const nextRaw = arr.includes(opt) ? arr.filter((v) => v !== opt) : [...arr, opt]
    const next = q?.maxSelections ? nextRaw.slice(-q.maxSelections) : nextRaw
    onAnswer(qId, next)
  }

  function isChipSelected(qId: string, opt: string): boolean {
    const v = answers[qId]
    if (Array.isArray(v)) return v.includes(opt)
    return v === opt
  }

  return (
    <div style={S.questionsContainer}>
      <fieldset disabled={submitting} style={{ ...S.questionsInner, border: 0, minWidth: 0 }}>
        <h2 style={S.questionsTitle}>
          {!isLoading && questions.length === 0 ? "确认设计需求" : "告诉我更多关于这个设计"}
        </h2>

        {visibleGateQuestions.map((gate) => {
          const value = gateAnswers?.[gate.id]
          const selected = (option: string) => Array.isArray(value) ? value.includes(option) : value === option
          return (
            <div key={`gate-${gate.id}`} style={{ ...S.questionBlock, border: "1px solid var(--border)", padding: 12 }}>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>{gateStage === "stage-minus-one" ? "Stage -1 · 输出模式" : "Stage 2 · 页面选择"}</div>
              <div style={{ color: "var(--muted-foreground)", marginBottom: 8 }}>{gate.question}</div>
              <div style={S.chipsRow}>
                {gate.options.map((option) => {
                  const optionValue = option.value ?? option.label
                  return (
                  <button key={option.label} type="button" onClick={() => {
                    if (!onGateAnswer) return
                    if (optionValue === "__keep_all_pages__") {
                      onGateAnswer(gate.id, optionValue)
                      return
                    }
                    const next = gate.allowMultiple
                      ? (Array.isArray(value) ? value : value ? [value] : []).includes(optionValue)
                        ? (Array.isArray(value) ? value : [value]).filter((item) => item !== optionValue)
                        : [...(Array.isArray(value) ? value : value ? [value] : []), optionValue]
                      : optionValue
                    onGateAnswer(gate.id, Array.isArray(next) ? next.filter((item): item is string => typeof item === "string") : next)
                  }} style={{ ...S.chip, background: selected(optionValue) ? "var(--foreground)" : "var(--background-elevated)", color: selected(optionValue) ? "var(--background)" : "var(--foreground)" }}>
                    {option.label}
                  </button>
                  )
                })}
              </div>
              <button type="button" disabled={!gateReady || submitting} onClick={onGateSubmit} style={{ ...S.continueBtn, marginTop: 10, opacity: gateReady ? 1 : 0.5 }}>确认门控</button>
            </div>
          )
        })}

        {questions.map((q) => {
          const answered = isAnswered(q)
          // Old saved sessions may still contain choice questions with no usable options.
          const options = Array.isArray(q.options)
            ? q.options.filter((option) => typeof option === "string" && option.trim()) : []
          const inputId = `design-question-${q.id}`
          const labelId = `${inputId}-label`
          const answer = answers[q.id]
          const textAnswer = Array.isArray(answer) ? answer.join("、") : answer ?? ""
          return (
            <div key={q.id} style={{ ...S.questionBlock, opacity: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                <label id={labelId} htmlFor={inputId} style={S.questionLabel}>{q.label}</label>
                {q.type === "chips" && q.multi && options.length > 0 && (
                  <span style={{ fontSize: 11, color: "var(--muted-foreground)", background: "var(--background-secondary)", padding: "2px 7px", borderRadius: 999, fontWeight: 500 }}>
                    可多选
                  </span>
                )}
                {answered && (
                  <span style={{ fontSize: 11, color: "var(--status-nominal)", marginLeft: "auto" }}>✓</span>
                )}
              </div>
              {q.hint && <p style={S.questionHint}>{q.hint}</p>}

              {q.type === "direction-cards" && options.length > 0 ? (
                <div role="group" aria-labelledby={labelId} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 10 }}>
                  {options.map((opt) => {
                    const selected = isChipSelected(q.id, opt)
                    const card = q.cards?.find((item) => item.id === opt)
                    return (
                      <button
                        key={opt}
                        type="button"
                        onClick={() => toggleChip(q.id, opt, false)}
                        style={{
                          textAlign: "left",
                          padding: 12,
                          borderRadius: 10,
                          border: selected ? "1px solid var(--foreground)" : "1px solid var(--border)",
                          background: selected ? "var(--background-elevated)" : "var(--background-elevated)",
                          boxShadow: selected ? "0 4px 18px rgba(0,0,0,0.10)" : "none",
                          cursor: "pointer",
                          fontFamily: "inherit",
                        }}
                      >
                        <div style={{ display: "flex", gap: 4, marginBottom: 9 }}>
                          {(card?.palette ?? []).slice(0, 6).map((color, index) => (
                            <span key={`${color}-${index}`} style={{
                              width: 22,
                              height: 16,
                              borderRadius: 4,
                              background: color,
                              border: "1px solid var(--border)",
                            }} />
                          ))}
                        </div>
                        <div style={{ fontFamily: card?.displayFont, fontSize: 15, fontWeight: 700, color: "var(--foreground)", marginBottom: 4 }}>
                          {card?.label ?? q.optionLabels?.[opt] ?? opt}
                        </div>
                        {card?.mood && <div style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.45 }}>{card.mood}</div>}
                        {card?.references && card.references.length > 0 && (
                          <div style={{ fontSize: 10, color: "var(--muted-foreground)", marginTop: 8 }}>
                            {card.references.slice(0, 4).join(" · ")}
                          </div>
                        )}
                      </button>
                    )
                  })}
                </div>
              ) : q.type === "chips" && options.length > 0 ? (
                <div role="group" aria-labelledby={labelId} style={S.chipsRow}>
                  {options.map((opt) => {
                    const selected = isChipSelected(q.id, opt)
                    return (
                      <button
                        key={opt}
                        type="button"
                        onClick={() => toggleChip(q.id, opt, q.multi ?? false)}
                        style={{
                          ...S.chip,
                          background: selected ? "var(--foreground)" : "var(--background-elevated)",
                          color: selected ? "var(--background)" : "var(--foreground)",
                          border: selected ? "1px solid var(--foreground)" : "1px solid var(--border)",
                        }}
                      >
                        {q.multi && selected && <span aria-hidden="true" style={{ fontSize: 11, lineHeight: 1 }}>✓</span>}
                        <span>{q.optionLabels?.[opt] ?? opt}</span>
                      </button>
                    )
                  })}
                </div>
              ) : q.type === "textarea" ? (
                <textarea
                  id={inputId}
                  value={textAnswer}
                  onChange={(e) => onAnswer(q.id, e.target.value)}
                  placeholder="输入你的回答..."
                  rows={3}
                  className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
                  style={S.questionTextarea}
                />
              ) : (
                <input
                  id={inputId}
                  type="text"
                  value={textAnswer}
                  onChange={(e) => onAnswer(q.id, e.target.value)}
                  placeholder="输入你的回答..."
                  className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
                  style={S.questionInput}
                />
              )}
            </div>
          )
        })}
        {isLoading && (
          <div role="status" style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--muted-foreground)", fontSize: 13 }}>
            <PulsingDot /> 正在补充问题，可以先填写已显示的问题
          </div>
        )}
      </fieldset>

      <div style={{ ...S.questionsFooter, flexWrap: "wrap", gap: 12 }}>
        <span style={{ fontSize: 13, color: "var(--muted-foreground)" }}>
          {isLoading ? `已回答 ${answeredCount} 题，正在补充问题` : allAnswered
            ? "可以生成"
            : `已回答 ${answeredCount} / ${questions.length}`}
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginInlineStart: "auto" }}>
          <button
            type="button"
            onClick={onSkip}
            disabled={submitting || visibleGateQuestions.length > 0}
            style={{
              ...S.cancelBtn,
              color: submitting ? "var(--muted-foreground)" : "var(--foreground)",
              cursor: submitting ? "default" : "pointer"
            }}
          >
            跳过并生成
          </button>
          <button
            type="button"
            onClick={onContinue}
            disabled={!canContinue || visibleGateQuestions.length > 0}
            style={{
              ...S.continueBtn,
              background: canContinue ? "var(--foreground)" : "var(--border)",
              color: canContinue ? "var(--background)" : "var(--muted-foreground)",
              cursor: canContinue ? "pointer" : "default"
            }}
          >
            确认并生成
          </button>
        </div>
      </div>
    </div>
  )
}
