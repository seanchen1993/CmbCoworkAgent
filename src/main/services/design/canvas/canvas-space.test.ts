import { describe, expect, it } from "vitest"
import { locateCanvasLayout } from "./canvas-space"
import type { CanvasLayoutPlan, CanvasViewPlanItem } from "../../../../shared/design-canvas-plan"

const screen: CanvasViewPlanItem = {
  id: "login", title: "01 | 登录页 / 默认", kind: "screen", dedupeKey: "screen:login",
  width: 1440, height: 900, presentation: "artboard"
}

describe("native canvas batch layout", () => {
  function assertNoTitleBandOverlap(shells: CanvasLayoutPlan["shells"]) {
    const rects = shells.map((shell) => ({
      id: shell.viewId,
      x: shell.x,
      y: shell.y - 56,
      width: shell.width,
      height: shell.height + 56
    }))
    for (let left = 0; left < rects.length; left++) {
      for (let right = left + 1; right < rects.length; right++) {
        const a = rects[left]
        const b = rects[right]
        const overlapWidth = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
        const overlapHeight = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
        expect(overlapWidth > 0 && overlapHeight > 0, `${a.id}:${b.id} overlaps`).toBe(false)
      }
    }
  }

  it("places overlay and state matrix in separate lanes using the real page id", () => {
    const result = locateCanvasLayout([], [
      screen,
      { id: "matrix", title: "01 | 登录页 / 状态与交互说明", kind: "state_matrix", baseScreenId: "login", dedupeKey: "matrix:login", width: 760, height: 360, presentation: "artboard" },
      { id: "matrix-2", title: "状态补充", kind: "state_matrix", baseScreenId: "login", dedupeKey: "matrix:2", width: 800, height: 120, presentation: "artboard" },
      { id: "dialog", title: "01 | 登录页 / 弹窗：重置密码（触发：忘记密码）", kind: "dialog", baseScreenId: "login", triggerLabel: "忘记密码", dedupeKey: "dialog:reset", width: 560, height: 420, presentation: "artboard" },
      { id: "menu", title: "01 | 登录页 / 菜单：语言（触发：语言选择）", kind: "menu", baseScreenId: "login", triggerLabel: "语言选择", dedupeKey: "menu:language", width: 320, height: 240, presentation: "artboard" }
    ], "real-page-id", 7)!
    const main = result.shells.find((item) => item.viewId === "login")!
    const matrix = result.shells.find((item) => item.viewId === "matrix")!
    const dialog = result.shells.find((item) => item.viewId === "dialog")!
    expect(main.parentId).toBe("real-page-id")
    expect(matrix.y).toBe(main.y + main.height + 152)
    expect(dialog.x).toBe(main.x + main.width + 96)
    expect(result.shells.find((item) => item.viewId === "menu")!.y).toBe(dialog.y + dialog.height + 152)
    expect(result.shells.find((item) => item.viewId === "matrix-2")!.y).toBe(matrix.y + matrix.height + 152)
    expect(main.contentBounds).toEqual({ x: main.x, y: main.y, width: main.width, height: main.height })
    assertNoTitleBandOverlap(result.shells)
  })

  it("moves a new batch outside existing occupied bounds", () => {
    const result = locateCanvasLayout([{ x: 0, y: 0, width: 1440, height: 900 }], [screen], "page", 3)!
    expect(result.bounds.x).toBeGreaterThanOrEqual(1536)
  })

  it("keeps two screen rows, overlay lanes, matrices and modules disjoint", () => {
    const items: CanvasViewPlanItem[] = Array.from({ length: 4 }, (_, index) => ({
      id: `screen-${index}`,
      title: `主屏 ${index}`,
      kind: "screen",
      dedupeKey: `screen:${index}`,
      width: 400,
      height: 300,
      presentation: "artboard"
    }))
    for (let index = 0; index < 4; index++) {
      items.push({
        id: `dialog-${index}`,
        title: `弹窗 ${index}`,
        kind: "dialog",
        baseScreenId: `screen-${index}`,
        triggerLabel: "打开",
        dedupeKey: `dialog:${index}`,
        width: 220,
        height: index === 3 ? 1_200 : 180,
        presentation: "artboard"
      })
      items.push({
        id: `matrix-${index}`,
        title: `状态 ${index}`,
        kind: "state_matrix",
        baseScreenId: `screen-${index}`,
        dedupeKey: `matrix:${index}`,
        width: index === 0 ? 800 : 320,
        height: 120,
        presentation: "artboard"
      })
    }
    items.push({ id: "module", title: "模块", kind: "module", dedupeKey: "module", width: 500, height: 180, presentation: "artboard" })
    const result = locateCanvasLayout([], items, "page", 1)!
    expect(result.shells).toHaveLength(items.length)
    const [first, second, third, fourth] = result.shells
    expect([first.y, second.y, third.y]).toEqual([0, 0, 0])
    expect(fourth.y).toBeGreaterThan(first.y + first.height)
    assertNoTitleBandOverlap(result.shells)
  })

  it("returns no plan when the coordinate limit leaves no safe space", () => {
    expect(locateCanvasLayout([{ x: 0, y: 0, width: 100_000, height: 100_000 }], [screen], "page", 1))
      .toBeNull()
  })
})
