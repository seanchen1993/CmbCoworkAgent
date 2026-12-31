import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { QuestionRoundSummary } from "./QuestionRoundSummary"
import {
  answeredQuestionCount,
  formatQuestionAnswer,
  questionRoundAnswer
} from "./question-round-summary-utils"

describe("QuestionRoundSummary", () => {
  it("shows a skipped summary with accessible expansion state", () => {
    const markup = renderToStaticMarkup(
      <QuestionRoundSummary
        round={{
          id: "round-1",
          skipped: true,
          questions: [
            { id: "scope", type: "chips", label: "范围", options: ["首页"] },
            { id: "note", type: "text", label: "补充", options: [] }
          ],
          answers: { scope: "首页" }
        }}
      />
    )
    expect(markup).toContain("已回答 1/2 个问题（已跳过其余）")
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).toContain('data-testid="design-question-round-summary"')
  })

  it("resolves direction cards, option labels, multi-select values and raw text", () => {
    const direction = {
      id: "direction",
      type: "direction-cards" as const,
      label: "方向",
      options: ["dashboard"],
      cards: [
        {
          id: "dashboard",
          label: "数据看板",
          mood: "",
          references: [],
          palette: [],
          displayFont: "",
          bodyFont: ""
        }
      ]
    }
    const chips = {
      id: "rules",
      type: "chips" as const,
      label: "规则",
      options: ["required", "submit"],
      optionLabels: { required: "必填校验失败", submit: "提交失败保留内容" },
      multi: true
    }
    expect(formatQuestionAnswer(direction, "dashboard")).toBe("数据看板")
    expect(formatQuestionAnswer(chips, ["required", "submit"])).toBe(
      "必填校验失败、提交失败保留内容"
    )
    expect(formatQuestionAnswer({ id: "note", type: "textarea", label: "备注" }, "保留原文")).toBe(
      "保留原文"
    )
  })

  it("counts answered questions and labels skipped or unanswered entries", () => {
    const round = {
      id: "round-2",
      skipped: true,
      questions: [
        { id: "answered", type: "text" as const, label: "已答" },
        { id: "empty", type: "text" as const, label: "未答" }
      ],
      answers: { answered: "内容" }
    }
    expect(answeredQuestionCount(round)).toBe(1)
    expect(questionRoundAnswer(round, round.questions[0])).toBe("内容")
    expect(questionRoundAnswer(round, round.questions[1])).toBe("已跳过")
    expect(questionRoundAnswer({ ...round, skipped: false }, round.questions[1])).toBe("未填写")
  })
})
