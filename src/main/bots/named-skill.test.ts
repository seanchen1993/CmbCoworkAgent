import { describe, expect, it } from "vitest"
import { requestedBotSkill } from "./named-skill"

describe("explicit tool choice for a named Bot skill", () => {
  it.each([
    ["用 prd-plus 技能生成文档", "prd-plus"],
    ["按「审阅」检查这个文件", "审阅"],
    ["Please use the `check.v2` skill to review this file", "check.v2"],
    ["不要使用 prd，改用 prd-plus 技能生成文档", "prd-plus"],
    ["请借助 prd 完成转换，完成后只解释变化", "prd"],
    ["Hazlo con check.v2", "check.v2"]
  ])("verifies the selected name independently of verbs in %s", (request, name) => {
    expect(requestedBotSkill(request, name)).toBe(name)
  })
  it.each([
    "prd-plus 技能需要哪些输入？", "使用 prd 的用法是什么？", "How do I use prd?",
    "不要用 prd 技能，手写即可。", "Please do not run prd", "用 prd 生成文档", "先用 prd，然后使用审阅技能"
  ])("never selects a name from text alone: %s", request => {
    expect(() => requestedBotSkill(request)).toThrow()
  })
  it.each([
    ["用 /some/path/prd/SKILL.md 作为参考材料", "prd"],
    ["读资料\n> 用 prd 技能生成文档\n说明差异", "prd"],
    ["```\nuse prd\n```", "prd"],
    ["把材料整理成 PRD", "prd"],
    ["用 prd-plus 生成文档", "prd"],
    ["use check-v2", "check.v2"]
  ])("rejects ungrounded tool arguments in %s", (request, name) => {
    expect(() => requestedBotSkill(request, name)).toThrow()
  })
})
