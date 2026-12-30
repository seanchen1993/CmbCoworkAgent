import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { QuestionsPanel } from "./QuestionsPanel"

describe("QuestionsPanel option controls", () => {
  const common = {
    answers: {},
    isLoading: false,
    onAnswer: () => undefined,
    onContinue: () => undefined,
    onSkip: () => undefined
  }

  it("uses symmetric flex chips for single and multi-select options", () => {
    const markup = renderToStaticMarkup(
      <QuestionsPanel
        {...common}
        questions={[
          { id: "single", type: "chips", label: "范围", options: ["只读整页"] },
          { id: "multi", type: "chips", label: "规则", options: ["必填校验失败"], multi: true }
        ]}
        answers={{ multi: ["必填校验失败"] }}
        gateQuestions={[
          {
            id: "gate",
            header: "模式",
            question: "选择模式",
            options: [{ label: "保留全部", description: "" }]
          }
        ]}
        gateAnswers={{ gate: "保留全部" }}
      />
    )

    expect(markup).toContain("display:inline-flex")
    expect(markup).toContain("padding:7px 16px")
    expect(markup).toContain("text-align:center")
    expect(markup).toContain('type="button"')
    expect(markup).toContain('aria-hidden="true"')
    expect(markup).not.toContain("padding-left")
  })

  it("keeps direction cards left-aligned while using button semantics", () => {
    const markup = renderToStaticMarkup(
      <QuestionsPanel
        {...common}
        questions={[
          {
            id: "direction",
            type: "direction-cards",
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
        ]}
      />
    )
    expect(markup).toContain("text-align:left")
    expect(markup).toContain('type="button"')
  })
})
