import { expect, it } from "vitest"
import { parseCreateZhaohuGroup } from "./bot-group-creation"
import { defaultZhaohuOpening } from "../../shared/bots/im-create-group"

const valid = {
  operationId: "create-op",
  expectedScope: "test",
  botId: "bot",
  groupName: "协作群",
  members: [{ openId: "MEMBER1", name: "测试" }],
  selection: { mode: "independent" }
}

it("keeps the optional group background separate from the welcome and uses no file link by default", () => {
  const context = {
    title: "客户经营分析报表优化",
    description: "内部背景",
    links: ["https://example.test/a"]
  }
  expect(
    parseCreateZhaohuGroup({ ...valid, businessContext: context }).openingMessage
  ).toBeUndefined()
  const greeting = defaultZhaohuOpening("客户经营助手", context.title, "product_mode")
  expect(greeting).toBe(
    "大家好，我是客户经营助手 👋\n\n本群用于协作推进「客户经营分析报表优化」需求。\n\n可以直接 @我，协助大家分析需求、梳理待办、跟进研发进度。"
  )
  expect(
    parseCreateZhaohuGroup({ ...valid, openingMessage: greeting }).businessContext
  ).toBeUndefined()
  expect(
    parseCreateZhaohuGroup({ ...valid, businessContext: context, openingMessage: "自定义" })
  ).toMatchObject({ businessContext: context, openingMessage: "自定义" })
})

it("pins a project group to the open conversation and accepts an explicit old grant only", () => {
  const project = { ...valid, expectedProjectThreadId: "main",
    selection: { mode: "space_connect", projectId: "alpha", spaceId: "space", replaceBindingId: "prior" } }
  expect(parseCreateZhaohuGroup(project)).toEqual(project)
  expect(() => parseCreateZhaohuGroup({ ...project, businessContext: { title: "other" } })).toThrow()
  expect(() => parseCreateZhaohuGroup({ ...project, selection: { ...project.selection, includeWorkspaceFiles: true } })).toThrow()
  expect(() => parseCreateZhaohuGroup({ ...valid, expectedProjectThreadId: "main" })).toThrow()
})

it.each([
  { members: [{ name: "仅工号", employeeId: "100" }] },
  { members: [{ name: "无效", openId: "  " }] },
  { members: [...valid.members, ...valid.members] },
  { members: Array.from({ length: 101 }, (_, i) => ({ name: "A", openId: "id" + i })) },
  { creatorOpenId: "fake-owner" },
  { groupOpenId: "fake-existing" },
  { groupName: "\n" },
  { openingMessage: "a".repeat(2801) },
  { businessContext: { title: "x", links: ["file:///private/path"] } },
  { businessContext: { title: "x", links: ["invalid"] } },
  { selection: { mode: "space_connect", projectId: "x", spaceId: "y" } },
  { selection: { mode: "reconnect", previousBindingId: "other" } },
  { selection: { mode: "connect_current", workIds: ["x"] } }
])("rejects malformed or unauthorized creation fields %#", (overrides) => {
  expect(() => parseCreateZhaohuGroup({ ...valid, ...overrides })).toThrow()
})

it("accepts only bounded, normalized local business roles on invitees", () => {
  const withRoles = (businessRoles: unknown) => ({ ...valid, members: [{ ...valid.members[0], businessRoles }] })
  expect(parseCreateZhaohuGroup(withRoles([" 产品 ", "产品", "联合验收"])).members[0].businessRoles)
    .toEqual(["产品", "联合验收"])
  for (const bad of [[""], ["a".repeat(21)], ["开发\n产品"], ["<测试>"], Array(9).fill("a"), "产品", [null]])
    expect(() => parseCreateZhaohuGroup(withRoles(bad))).toThrow("业务角色")
  expect(() => parseCreateZhaohuGroup({ ...valid, members: [{ ...valid.members[0], role: "owner" }] })).toThrow()
})
