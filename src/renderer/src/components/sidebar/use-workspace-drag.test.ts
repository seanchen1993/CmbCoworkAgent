import { afterEach, describe, expect, it, vi } from "vitest"
import { workspaceDropAt, workspaceScrollStep } from "./use-workspace-drag"

function group(key: string, partition = "regular", sortable = true) {
  const rect = { top: 70, bottom: 340, left: 20, right: 240, width: 220 }
  return {
    dataset: {
      workspaceGroup: key,
      workspacePartition: partition,
      workspaceSortable: String(sortable)
    },
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 70, height: 40 }) }),
    getBoundingClientRect: () => rect
  } as unknown as HTMLElement
}

describe("workspace drop targets", () => {
  afterEach(() => vi.unstubAllGlobals())

  const source = group("C:/work/a")
  const next = group("C:/work/b")

  function hit(target: HTMLElement, y: number, excluded = false, outside = false) {
    const hovered = {
      closest: (selector: string) =>
        selector === "[data-workspace-group]" ? target : excluded ? hovered : null
    }
    const elementFromPoint = vi.fn().mockReturnValue(hovered)
    vi.stubGlobal("document", { elementFromPoint })
    const viewport = { contains: () => !outside } as unknown as HTMLElement
    const result = workspaceDropAt(viewport, source, { clientX: 36, clientY: y })
    expect(elementFromPoint).toHaveBeenCalledWith(36, y)
    return result
  }

  it("splits at the title midpoint, not the midpoint of the expanded group", () => {
    expect(hit(next, 89)).toMatchObject({ target: "C:/work/b", side: "before", rect: { top: 70 } })
    expect(hit(next, 90)).toMatchObject({ side: "after", rect: { bottom: 340 } })
    expect(hit(next, 224)).toMatchObject({ side: "after", rect: { bottom: 340 } })
  })

  it("excludes the source, menus, load controls and rows in another sidebar", () => {
    expect(hit(source, 95)).toBeUndefined()
    expect(hit(next, 95, true)).toBeUndefined()
    expect(hit(next, 95, false, true)).toBeUndefined()
  })

  it("only allows the contiguous prefix of the same partition", () => {
    expect(hit(group("p", "pinned"), 90)).toContain("置顶")
    expect(hit(group("extra", "regular", false), 90)).toContain("展开更多")
    expect(hit(group("__no_workspace__"), 90)).toMatchObject({ side: "after" })
  })
})

it("scrolls only within the top or bottom edge and slows towards the centre", () => {
  const view = { top: 70, bottom: 270, left: 21, right: 221, height: 200 } as DOMRect
  const step = (clientY: number, clientX = 90) => workspaceScrollStep(view, { clientX, clientY })
  expect(step(70)).toBeLessThan(step(94))
  expect(step(94)).toBeLessThan(0)
  expect(step(150)).toBe(0)
  expect(step(240)).toBeGreaterThan(0)
  expect(step(269)).toBeGreaterThan(step(240))
  expect(step(70, 20)).toBe(0)
  expect(step(70, 221)).toBe(0)
  expect(step(69)).toBe(0)
  expect(step(270)).toBe(0)
})
