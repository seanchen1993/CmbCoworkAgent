import { describe, expect, it } from "vitest"
import { assertRemoteImReplyV1 } from "../../../shared/im-gateway-contract"
import { buildBotGroupMention, planBotGroupMention } from "./bot-group-mention"

describe("Bot group mention formatting", () => {
  const table = "| 任务 | 状态 |\n| --- | --- |\n| 联调 | 完成 |"

  it.each([
    ["你好 👋", "你好 👋"],
    ["## **发布结果**", "发布结果"],
    ["请看 **进度** 和 `report.txt`", "请看 进度 和 report.txt"],
    ["#123 进度 https://example.test/path", "#123 进度 https://example.test/path"],
    ["第一行\n\n第二行", "第一行\n\n第二行"]
  ])("uses one native text for %s", (input, visible) => {
    const plan = planBotGroupMention(input, undefined, true)
    expect(buildBotGroupMention("id", "group", plan).map(item => item.message))
      .toEqual([{ type: "text", content: visible }])
  })

  it.each([
    ["## **任务清单**\n\n" + table, "任务清单"],
    ["请核对\n\n- 前端\n  - 登录\n- 后端", "请核对"],
    ["[文档](https://example.test)", "文档"],
    [table, "请看下方的详细内容。"],
    ["```ts\nconst n = 1\n```", "请看下方的详细内容。"]
  ])("preserves rich content and derives a short introduction for %s", (body, lead) => {
    const plan = planBotGroupMention(body, undefined, true)
    const messages = buildBotGroupMention("msg", "group", plan)
    expect(messages.map(item => item.message))
      .toEqual([{ type: "text", content: lead }, { type: "markdown", content: body }])
    expect(messages[0].idempotencyKey).not.toBe(messages[1].idempotencyKey)
    const retry = { ...plan, segments: plan.segments.slice(1), firstSegmentAccepted: true as const }
    expect(buildBotGroupMention("msg", "group", retry)).toEqual(messages.slice(1))
  })

  it("keeps native recipient labels out of the body without changing quotes, other names or private handoffs", () => {
    const render = (text: string) => planBotGroupMention(text, undefined, true, ["王", "王宁", "王宁 二", "小张"]).segments
    expect(render("@王宁 二 @小张 评审时间有变")).toEqual(["评审时间有变"])
    expect(render("@王宁 请转告 @王宁")).toEqual(["请转告 @王宁"])
    expect(render("@王宁三 请确认")).toEqual(["@王宁三 请确认"])
    expect(render("“@王宁 你好”")).toEqual(["“@王宁 你好”"])
    expect(render("@王宁")).toEqual(["@王宁"])
    expect(render("@王宁 请确认\n\n" + table)).toEqual(["请确认", "请确认\n\n" + table])
    expect(planBotGroupMention("@王宁 请确认", undefined, true).segments).toEqual(["@王宁 请确认"])
  })

  it("honors an explicit public lead and avoids duplicating identical text", () => {
    expect(planBotGroupMention(table, "**请核对**", true).segments).toEqual(["请核对", table])
    expect(planBotGroupMention("请核对", "请核对", true).segments).toEqual(["请核对"])
    expect(planBotGroupMention("补充材料", "请核对", true).segments).toEqual(["请核对", "补充材料"])
  })

  it("does not add a generated reminder in text mode", () => {
    expect(planBotGroupMention(table, undefined, false)).toMatchObject({ mentionLayout: "text", segments: [table] })
  })

  it("bounds preview by Unicode code point without taking a segment away from long bodies", () => {
    const body = "# " + "🙂".repeat(100) + "\n\n" + "字".repeat(40000)
    const messages = buildBotGroupMention("long", "group", planBotGroupMention(body, undefined, true))
    expect(messages[0].message.content).toBe("🙂".repeat(63) + "…")
    expect(messages).toHaveLength(9)
    messages.forEach(item => assertRemoteImReplyV1(item))
  })
})
