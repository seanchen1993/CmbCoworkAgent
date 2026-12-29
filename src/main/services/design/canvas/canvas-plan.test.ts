import { describe, expect, it } from "vitest"
import { normalizeCanvasViewPlan } from "../../../../shared/design-canvas-plan"

describe("native canvas view plans", () => {
  it("merges triggers and validates overlay ownership", () => {
    const plan = normalizeCanvasViewPlan({
      profile: "requirement-prototype",
      items: [
        { id: "login", title: "登录页", kind: "screen", dedupeKey: "screen:login", width: 1440, height: 900 },
        {
          id: "reset",
          title: "密码重置",
          kind: "dialog",
          baseScreenId: "login",
          triggerLabel: "忘记密码",
          dedupeKey: "dialog:reset",
          width: 560,
          height: 420
        },
        {
          id: "reset-copy",
          title: "密码重置",
          kind: "dialog",
          baseScreenId: "login",
          triggerLabel: "帮助入口",
          dedupeKey: "dialog:reset",
          width: 560,
          height: 420
        }
      ]
    })
    expect(plan.items).toHaveLength(2)
    expect(plan.items[1].triggerLabel).toBe("忘记密码、帮助入口")
  })

  it("allows side drawers and bottom sheets but rejects full-page overlays", () => {
    const base = { id: "screen", title: "主屏", kind: "screen" as const, width: 1440, height: 900 }
    expect(normalizeCanvasViewPlan({
      profile: "requirement-prototype",
      items: [
        base,
        { id: "drawer", title: "侧边抽屉", kind: "drawer", baseScreenId: "screen", triggerLabel: "打开", width: 480, height: 900 },
        { id: "sheet", title: "底部抽屉", kind: "drawer", baseScreenId: "screen", triggerLabel: "打开", width: 1440, height: 400 }
      ]
    }).items).toHaveLength(3)

    expect(() => normalizeCanvasViewPlan({
      profile: "requirement-prototype",
      items: [{ id: "dialog", title: "弹窗", kind: "dialog", triggerLabel: "打开", width: 560, height: 420 }]
    })).toThrow("baseScreenId")

    expect(() => normalizeCanvasViewPlan({
      profile: "requirement-prototype",
      items: [
        base,
        { id: "dialog", title: "弹窗", kind: "dialog", baseScreenId: "screen", triggerLabel: "打开", width: 1440, height: 900 }
      ]
    })).toThrow("不能使用主屏尺寸")
  })

  it("rejects dedupe collisions across different view kinds", () => {
    expect(() => normalizeCanvasViewPlan({
      profile: "default",
      items: [
        { id: "dialog", title: "弹窗", kind: "dialog", baseScreenId: "screen", triggerLabel: "打开", dedupeKey: "same", width: 400, height: 300 },
        { id: "menu", title: "菜单", kind: "menu", baseScreenId: "screen", triggerLabel: "打开", dedupeKey: "same", width: 240, height: 180 }
      ]
    })).toThrow("不能合并不同类型")
  })
})
