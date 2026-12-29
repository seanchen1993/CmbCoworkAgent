import { useId, useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import type { DesignQuestionRound } from "./types"
import { answeredQuestionCount, questionRoundAnswer } from "./question-round-summary-utils"

export function QuestionRoundSummary({ round }: { round: DesignQuestionRound }) {
  const [expanded, setExpanded] = useState(false)
  const panelId = `design-question-round-${useId().replace(/:/g, "")}`
  const answeredCount = answeredQuestionCount(round)
  const total = round.questions.length
  const label = round.skipped
    ? answeredCount === 0
      ? "已跳过问答"
      : `已回答 ${answeredCount}/${total} 个问题（已跳过其余）`
    : `已回答 ${answeredCount} 个问题`

  return (
    <div style={{ marginTop: 6, maxWidth: "min(85%, 620px)" }}>
      <button
        type="button"
        data-testid="design-question-round-summary"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((current) => !current)}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          padding: "7px 11px",
          borderRadius: 999,
          border: "1px solid color-mix(in srgb, var(--primary) 28%, var(--border))",
          background: "color-mix(in srgb, var(--primary) 8%, var(--background-elevated))",
          color: "var(--primary)",
          fontSize: 12,
          fontWeight: 600,
          cursor: "pointer",
          fontFamily: "inherit"
        }}
      >
        {expanded ? (
          <ChevronDown size={14} aria-hidden="true" />
        ) : (
          <ChevronRight size={14} aria-hidden="true" />
        )}
        {label}
      </button>
      {expanded && (
        <div
          id={panelId}
          role="region"
          aria-label="问答记录"
          style={{
            display: "grid",
            gap: 8,
            marginTop: 8,
            padding: "10px 12px",
            border: "1px solid var(--border)",
            borderRadius: 10,
            background: "var(--background-secondary)",
            color: "var(--foreground)"
          }}
        >
          {round.questions.map((question) => {
            return (
              <div key={question.id} style={{ display: "grid", gap: 2, minWidth: 0 }}>
                <strong style={{ fontSize: 12, lineHeight: 1.4 }}>{question.label}</strong>
                <span
                  style={{
                    color: "var(--muted-foreground)",
                    fontSize: 12,
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere"
                  }}
                >
                  {questionRoundAnswer(round, question)}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
