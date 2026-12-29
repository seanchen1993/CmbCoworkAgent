import { createElement, type PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it, vi } from "vitest"
import { ProjectIndicators, type ProjectReviewState } from "./ProjectIndicators"

vi.mock("@radix-ui/react-popover", () => {
  const render = ({ children }: PropsWithChildren) => children
  return { Root: render, Trigger: render, Portal: render, Content: render, Close: render }
})

function render(phase: string, reviewState: ProjectReviewState = { kind: "idle" }, projectCode = "P1") {
  return renderToStaticMarkup(createElement(ProjectIndicators, {
    phase, projectCode, reviewState, onSettings: vi.fn(), onOpenWorkspace: vi.fn()
  }))
}

it.each([
  ["ST中", 2], ["上线中", 5], ["上线完成", 6], ["结项中", 6], ["结项完成", 7]
] as const)("项目流程在 %s 时只标记已完成的里程碑", (phase, completed) => {
  const html = render(phase)
  expect(html).toContain(`项目流程 · ${phase}`)
  expect(html.match(/aria-current="step"/g)).toHaveLength(1)
  expect(html.match(/aria-label="已完成"/g)).toHaveLength(completed)
})

it("评审摘要和记录只显示当前项目的数据", () => {
  const review = { title: "设计评审", type: "详设", creator: "张三", members: "李四", start_time: "", end_time: "" }
  const state: ProjectReviewState = { kind: "loaded", projectCode: "P1", result: { tokenConfigured: true, reviews: [review] } }
  const html = render("", state)
  expect(html).toContain("项目度量信息 · 1 条评审")
  expect(html).toContain("设计评审")
  expect(html).not.toContain('aria-current="step"')
  const switched = render("", state, "P2")
  expect(switched).toContain("查询中")
  expect(switched).not.toContain("设计评审")
  expect(render("", state, "")).toContain("填写项目编号")
})

it("未配置平台和未发起评审分别提供对应的操作入口", () => {
  const details = (tokenConfigured: boolean) => render("开发中", {
    kind: "loaded", projectCode: "P1", result: { tokenConfigured, reviews: [] }
  })
  expect(details(false)).toContain("配置精益平台 Token")
  expect(details(false)).not.toContain("发起项目评审流程")
  expect(details(true)).toContain("发起项目评审流程")
})
