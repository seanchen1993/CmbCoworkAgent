import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { EfficiencyGroupFilter } from "../components/dashboard/EfficiencyGroupFilter"
import { EfficiencyPanel } from "../components/dashboard/panels/EfficiencyPanel"
import { FeatureDeliveryOverview } from "../components/dashboard/panels/FeatureDeliveryOverview"

const range = { from: "2026-12-11", to: "2026-12-11" }

describe("feature tracking", () => {
  it("shows feature tracking beside organization efficiency", () => {
    const html = renderToStaticMarkup(
      createElement(EfficiencyPanel, {
        view: "feature",
        onViewChange: vi.fn(),
        data: null,
        loading: false,
        error: null,
        pluginFilter: { scope: "dev" },
        onPluginFilterChange: vi.fn(),
        range,
        upperOrgLv1: [],
        selectedGroups: [],
        featureGroups: [],
        dateBasis: "developmentCompleted",
        onDateBasisChange: vi.fn(),
        projectMetricRefreshKey: 0
      })
    )
    expect(html.indexOf("组织效能")).toBeLessThan(html.indexOf("特性跟踪"))
    expect(html.indexOf("特性跟踪")).toBeLessThan(html.indexOf("个人效能"))
    expect(html).toContain("按特性审批通过时间")
    expect(html).not.toContain("项目视角")
    expect(html).not.toContain("特性视角")
    expect(html.indexOf('aria-label="特性类型"')).toBeLessThan(html.indexOf("交付概况"))
    const searchIndex = html.indexOf('aria-label="搜索项目或特性编号、名称"')
    expect(searchIndex).toBeGreaterThan(html.indexOf(">特性明细<"))
    expect(searchIndex).toBeLessThan(html.indexOf('aria-label="特性进展"'))
    expect(html.indexOf('aria-label="特性进展"')).toBeGreaterThan(html.indexOf(">特性明细<"))
  })

  it("enables the feature group picker when all rooms are selected", () => {
    const props = {
      range,
      granularity: "day" as const,
      upperOrgLv1: [],
      value: [],
      onChange: vi.fn(),
      refreshKey: 0
    }
    const featureHtml = renderToStaticMarkup(
      createElement(EfficiencyGroupFilter, {
        ...props,
        featureOptions: { data: [{ roomName: "测试 1 部", groupName: "示例开发组1" }] }
      })
    )
    const projectHtml = renderToStaticMarkup(createElement(EfficiencyGroupFilter, props))
    expect(featureHtml).not.toContain('disabled=""')
    expect(projectHtml).toContain('disabled=""')
  })

  it("keeps counts clickable and places the delivery rules and phase ranges in tooltips", () => {
    const html = renderToStaticMarkup(
      createElement(FeatureDeliveryOverview, {
        summary: {
          counts: { 待立项: 3, 开发中: 2, 测试中: 1, 待上线: 0, 已交付: 2 },
          durations: {
            pendingDays: { mean: 7.75, p90: 8, sampleCount: 8 },
            developmentDays: { mean: 1, p90: 1.2, sampleCount: 5 },
            testingDays: { mean: 2.5, p90: 3, sampleCount: 3 },
            releaseDays: { mean: null, p90: null, sampleCount: 0 }
          },
          completedDurations: {
            pendingDays: { mean: 0, p90: 0, sampleCount: 5 },
            developmentDays: { mean: 1.2, p90: 1.4, sampleCount: 3 },
            testingDays: { mean: 2.5, p90: 3, sampleCount: 2 },
            releaseDays: { mean: null, p90: null, sampleCount: 0 }
          },
          total: 8
        },
        detailState: "待上线",
        onSelectState: vi.fn(),
        onRetry: vi.fn(),
        exporting: false,
        onExport: vi.fn()
      })
    )
    const buttons = html.match(/<button[^>]*aria-label="筛选[^>]*>/g) ?? []
    expect(buttons).toHaveLength(5)
    expect(buttons.find((button) => button.includes('aria-pressed="true"'))).toContain(
      "筛选待上线特性"
    )
    expect(html.match(/lucide-x/g)).toHaveLength(1)
    expect(html).not.toContain("点击数字筛选下方明细")
    expect(html).not.toContain("口径说明")
    const tooltipTriggers = html.match(/<button[^>]*data-slot="tooltip-trigger"[^>]*>/g) ?? []
    expect(tooltipTriggers).toHaveLength(5)
    for (const label of [
      "交付概况",
      "等待立项耗时",
      "开发耗时",
      "测试耗时",
      "测试完成到上线耗时"
    ]) {
      expect(
        tooltipTriggers.some((trigger) => trigger.includes(`aria-label="查看${label}口径"`))
      ).toBe(true)
    }
    expect(html).toContain("耗时统计：")
    expect(html).not.toContain('aria-label="耗时统计范围"')
    expect(html).toContain(">仅统计已完成该阶段特性<")
    expect(html).toContain(">全部特性<")
    expect(html).not.toContain("特性审批通过 → 项目立项")
    expect(html).not.toContain("项目立项 → 首次发起测试")
    expect(html).not.toContain("首次发起测试 → 同一测试结束")
    expect(html).not.toContain("测试结束 → 首次上线")
    expect(html.match(/>平均</g)).toHaveLength(4)
    expect(html.match(/>P90</g)).toHaveLength(4)
    expect(html).toContain(">0.00<")
    expect(html).toContain(">2.50<")
    expect(html).toContain(">—<")
    expect(html).toContain("7.75")
    expect(html).toContain("8.00")
    expect(html).not.toContain("条样本")
    expect(html).not.toContain("<table")
  })

  it("toggles off or clears the selected state filter when clicked again", () => {
    const onSelectState = vi.fn()
    const tree = FeatureDeliveryOverview({
      summary: {
        counts: { 待立项: 3, 开发中: 2, 测试中: 1, 待上线: 0, 已交付: 2 },
        durations: {
          pendingDays: { mean: 7.75, p90: 8, sampleCount: 8 },
          developmentDays: { mean: 1, p90: 1.2, sampleCount: 5 },
          testingDays: { mean: 2.5, p90: 3, sampleCount: 3 },
          releaseDays: { mean: null, p90: null, sampleCount: 0 }
        },
        completedDurations: {
          pendingDays: { mean: 0, p90: 0, sampleCount: 5 },
          developmentDays: { mean: 1.2, p90: 1.4, sampleCount: 3 },
          testingDays: { mean: 2.5, p90: 3, sampleCount: 2 },
          releaseDays: { mean: null, p90: null, sampleCount: 0 }
        },
        total: 8
      },
      detailState: "待上线",
      onSelectState,
      onRetry: vi.fn(),
      exporting: false,
      onExport: vi.fn()
    })
    const buttons: Array<{ "aria-label"?: string; onClick?: () => void }> = []
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return
      if (Array.isArray(node)) {
        node.forEach(walk)
        return
      }
      const element = node as { type?: unknown; props?: Record<string, unknown> }
      if (element.type === "button" && element.props) {
        buttons.push(element.props as { "aria-label"?: string; onClick?: () => void })
      }
      if (element.props?.children) walk(element.props.children)
    }
    walk(tree)
    buttons.find((btn) => btn["aria-label"]?.startsWith("筛选待上线特性"))?.onClick?.()
    buttons.find((btn) => btn["aria-label"]?.startsWith("筛选待立项特性"))?.onClick?.()
    expect(onSelectState.mock.calls).toEqual([[undefined], ["待立项"]])
  })
})
