import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { projectRangeBounds } from "../../../shared/project-metric-calendar"
import { PersonalEfficiencySection } from "../components/dashboard/panels/PersonalEfficiencySection"
import { ProjectMetricsSection } from "../components/dashboard/panels/ProjectMetricsSection"
import {
  getDefaultRange,
  navigateRange,
  type TimeRange
} from "../components/dashboard/use-dashboard"

function renderPersonalEfficiency(range: TimeRange): string {
  return renderToStaticMarkup(createElement(PersonalEfficiencySection, { range, refreshKey: 0 }))
}

describe("efficiency dashboard date ranges", () => {
  beforeEach(() => vi.setSystemTime(new Date("2026-12-04T12:00:00+08:00")))
  afterEach(() => vi.useRealTimers())

  it.each(["day", "week", "month"] as const)("shows no data for the next %s", (granularity) => {
    const current = getDefaultRange(granularity)
    const next = navigateRange(granularity, current.from, "next")
    const html = renderPersonalEfficiency(next)

    expect(new Date(next.from).getTime()).toBeGreaterThan(Date.now())
    expect(() => projectRangeBounds(next)).not.toThrow()
    expect(html).toContain("当前范围内无符合条件的人员")
    expect(html).not.toContain("加载个人使用情况")
  })

  it("shows no project metrics for the next month", () => {
    const current = getDefaultRange("month")
    const next = navigateRange("month", current.from, "next")
    const html = renderToStaticMarkup(
      createElement(ProjectMetricsSection, {
        range: next,
        upperOrgLv1: [],
        selectedGroups: [],
        refreshKey: 0,
        dateBasis: "created"
      })
    )

    expect(html).toContain("当前范围内暂无项目数据")
    expect(html).not.toContain("导出组织效能明细")
  })

  it("shows no data for a custom range entirely in the future", () => {
    const html = renderPersonalEfficiency({
      from: "2027-01-01 00:00:00",
      to: "2027-01-31 23:59:59"
    })

    expect(html).toContain("当前范围内无符合条件的人员")
  })

  it("loads the current month after navigating back from the next month", () => {
    const current = getDefaultRange("month")
    const next = navigateRange("month", current.from, "next")
    const back = navigateRange("month", next.from, "prev")
    const html = renderPersonalEfficiency(back)

    expect(back).toEqual(current)
    expect(html).toContain("加载个人使用情况")
  })
})
