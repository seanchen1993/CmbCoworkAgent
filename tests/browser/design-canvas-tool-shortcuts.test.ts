import { afterEach, describe, expect, it, vi } from "vitest"
import { createCanvasToolShortcuts } from "../../apps/design-canvas/src/canvas-tool-shortcuts"

function fixture() {
  type Tool = ReturnType<Parameters<typeof createCanvasToolShortcuts>[0]>
  let active: Tool = "FRAME"
  const canUseKeys = vi.fn(() => true)
  const set = vi.fn((tool: Tool) => { active = tool })
  const bindings = createCanvasToolShortcuts(() => active, set, canUseKeys)
  const press = (key: string, extra: Partial<KeyboardEvent> = {}) =>
    bindings.keydown({ key, code: key === " " ? "Space" : "", ...extra } as KeyboardEvent)
  return { ...bindings, press, set, canUseKeys, current: () => active }
}

describe("canvas navigation shortcuts", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("uses temporary Hand and restores the original tool on release or blur", () => {
    const tools = fixture()
    expect(tools.press(" ")).toBe(true)
    expect(tools.press(" ", { repeat: true })).toBe(true)
    expect(tools.set).toHaveBeenCalledExactlyOnceWith("HAND", { held: true })
    tools.keyup({ code: "Space" } as KeyboardEvent)
    expect(tools.current()).toBe("FRAME")
    expect(tools.set).toHaveBeenLastCalledWith("FRAME", { held: true })

    tools.press("H")
    tools.press(" ")
    tools.releaseSpace()
    expect(tools.current()).toBe("HAND")

    tools.press("v")
    tools.press(" ")
    tools.releaseSpace()
    expect(tools.current()).toBe("SELECT")
  })

  it("keeps an explicit keyboard or dock selection made while Space is held", () => {
    const tools = fixture()
    tools.press(" ")
    tools.press("v")
    tools.press(" ", { repeat: true })
    tools.releaseSpace()
    expect(tools.current()).toBe("SELECT")

    tools.chooseTool("RECTANGLE")
    tools.press(" ")
    tools.chooseTool("HAND")
    tools.keyup({ code: "Space" } as KeyboardEvent)
    expect(tools.current()).toBe("HAND")
    expect(tools.set).toHaveBeenLastCalledWith("HAND")
  })

  it("leaves native controls, composition and modified shortcuts alone", () => {
    class Control {
      closest = vi.fn(() => this)
    }
    vi.stubGlobal("Element", Control)
    const target = new Control() as unknown as EventTarget
    const tools = fixture()
    expect(tools.press(" ", { target })).toBe(false)
    expect(tools.press("h", { target })).toBe(false)
    expect(tools.press("h", { isComposing: true })).toBe(false)
    expect(tools.press("v", { metaKey: true })).toBe(false)
    tools.canUseKeys.mockReturnValue(false)
    expect(tools.press(" ")).toBe(false)
    expect(tools.set).not.toHaveBeenCalled()
  })
})
