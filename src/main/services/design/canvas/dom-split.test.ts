import { describe, expect, it } from "vitest"
import { defaultSplitOptions } from "../../../../shared/design-canvas-split"
import type {
  CanvasDomSnapshot,
  DomSnapshotNode
} from "../../../../shared/design-canvas-dom-snapshot"
import { planDomBoards } from "./dom-split"

const text = (value: string, x: number): DomSnapshotNode => ({
  kind: "text",
  name: value,
  text: value,
  bounds: { x, y: 6, width: 50, height: 20 },
  style: {}
})
const menu = (x: number, value: string, trigger: string): DomSnapshotNode => ({
  kind: "box",
  name: "div",
  tag: "div",
  semanticHints: { overlay: "menu", targetKey: trigger },
  style: { position: "absolute" },
  bounds: { x, y: 0, width: 160, height: 120 },
  children: [text(value, x + 10)]
})
const page = (children: DomSnapshotNode[]): CanvasDomSnapshot => ({
  title: "仪表盘",
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  children
})

describe("editable web board planning", () => {
  it("ignores informational tooltips and hover-only recordings without losing real menus", () => {
    const row = text("Build 101", 4)
    const tip = {
      ...menu(25, "More actions for workflow run", "row"),
      semanticHints: { role: "tooltip", tooltip: true }
    }
    const input = page([row])
    input.alternates = [
      { name: "hover", kind: "state", children: [row, tip], bounds: input.bounds },
      { name: "tooltip", kind: "menu", children: [tip], bounds: tip.bounds },
      {
        name: "actions",
        kind: "menu",
        children: [menu(24, "View logs", "action")],
        bounds: tip.bounds
      }
    ]
    expect(
      planDomBoards(input, defaultSplitOptions, "doc").boards.map((b) => b.choice.kind)
    ).toEqual(["page", "menu"])
  })

  it("merges displaced menu copies and their recorded states but respects different selections", () => {
    const input = page([text("Jobs", 0)])
    const first = menu(10, "重试", "a"),
      second = menu(230, "重试", "b"),
      checked = menu(10, "重试", "c")
    second.bounds.width += 2
    second.children![0].bounds.x += 1
    checked.children![0].semanticHints = { itemState: "aria-checked=true" }
    input.alternates = [first, second, checked].map((item) => ({
      name: "操作",
      kind: "state",
      bounds: input.bounds,
      children: [...input.children, item],
      trigger: item.semanticHints?.targetKey
    }))
    const { boards } = planDomBoards(input, defaultSplitOptions, "doc")
    expect(boards.map((b) => b.choice.kind)).toEqual(["page", "state", "state", "menu", "menu"])
    expect(boards[1].triggers).toEqual(["a", "b"])
    expect(boards[3].triggers).toEqual(["a", "b"])
    expect(boards[4].triggers).toEqual(["c"])
  })

  it("keeps large row lists as one module alongside header and footer", () => {
    const list: DomSnapshotNode = {
      kind: "box",
      name: "list",
      tag: "div",
      style: {},
      bounds: { x: 0, y: 80, width: 800, height: 3000 },
      children: Array.from({ length: 30 }, (_, i) => ({
        kind: "box",
        name: "row",
        tag: "div",
        style: {},
        children: [text("任务 " + i, 0)],
        bounds: { x: 0, y: 80 + i * 100, width: 800, height: 100 }
      }))
    }
    const input = page([
      {
        ...list,
        tag: "header",
        bounds: { ...list.bounds, y: 0, height: 80 },
        children: [text("首页", 0)]
      },
      list,
      {
        ...list,
        tag: "footer",
        bounds: { ...list.bounds, y: 3080, height: 80 },
        children: [text("帮助", 0)]
      }
    ])
    input.bounds.height = 3160
    const { boards } = planDomBoards(input, defaultSplitOptions, "doc")
    expect(boards.map((b) => b.choice.name)).toEqual([
      "仪表盘",
      "仪表盘 / 页头",
      "仪表盘 / 内容列表",
      "仪表盘 / 页脚"
    ])
    expect(boards[2].snapshot.children[0].children).toHaveLength(30)
  })

  it("deduplicates identical row menus in local coordinates and retains all triggers", () => {
    const snapshot = page([
      menu(35, "打开", "first"),
      menu(215, "打开", "second"),
      menu(415, "删除", "third")
    ])
    const { boards } = planDomBoards(snapshot, defaultSplitOptions, "doc")
    expect(boards.map((board) => board.choice.kind)).toEqual(["page", "menu", "menu"])
    expect(boards[1].triggers).toEqual(["first", "second"])
    expect(boards[1].snapshot.bounds.x).toBe(35)
    expect(boards[2].snapshot.children[0].children?.[0].text).toBe("删除")
    expect(boards[0].snapshot.children).toHaveLength(3)
  })

  it("preserves one state per visible change and keeps floating menus separate from modules", () => {
    const section: DomSnapshotNode = {
      kind: "box",
      name: "section",
      tag: "section",
      style: {},
      bounds: { x: 0, y: 0, width: 800, height: 245 },
      children: [text("汇总", 50)],
      semanticHints: { ariaLabel: "销售汇总" }
    }
    const main = page([section])
    const popup = menu(220, "营销", "t")
    main.alternates = [
      { name: "开始", kind: "state", children: [section], bounds: main.bounds },
      {
        name: "工具",
        kind: "state",
        children: [section, popup],
        bounds: main.bounds,
        trigger: "t"
      },
      { name: "工具", kind: "menu", children: [popup], bounds: popup.bounds, trigger: "t" }
    ]
    const { boards } = planDomBoards(main, defaultSplitOptions, "doc")
    expect(boards.map((item) => item.choice.kind)).toEqual(["page", "state", "menu", "module"])
    expect(boards.at(-1)?.choice.name).toEqual("仪表盘 / 销售汇总")
    expect(boards[0].snapshot.alternates).toBeUndefined()
    expect(
      planDomBoards(main, { ...defaultSplitOptions, menu: false, module: false }, "doc").boards
    ).toHaveLength(2)
  })

  it("does not split table cells or duplicate a full-page container", () => {
    const table = {
      ...menu(0, "内容", "row"),
      tag: "table",
      semanticHints: {},
      bounds: page([]).bounds
    }
    const { boards } = planDomBoards(page([table]), defaultSplitOptions, "doc")
    expect(boards).toHaveLength(1)
    expect(() =>
      planDomBoards(page([table]), { ...defaultSplitOptions, page: false }, "doc")
    ).toThrow("没有找到符合范围的画板")
  })

  it("splits a long unsectioned article only between complete paragraphs", () => {
    const snapshot = page(
      Array.from({ length: 8 }, (_, i) => ({
        ...text("段落 " + i, 0),
        bounds: { x: 0, y: i * 220, width: 800, height: 200 }
      }))
    )
    snapshot.bounds.height = 1760
    snapshot.viewport = { width: 800, height: 500 }
    const { boards } = planDomBoards(snapshot, defaultSplitOptions, "doc")
    const sections = boards.filter((board) => board.choice.kind === "module")
    expect(sections).toHaveLength(4)
    expect(sections.flatMap((board) => board.snapshot.children)).toEqual(snapshot.children)
    expect(sections.every((board) => board.snapshot.bounds.height === 420)).toBe(true)
  })

  it("bounds candidate count and keeps URLs out of the preview metadata", () => {
    const input = page(Array.from({ length: 80 }, (_, i) => menu(i, "选项 " + i, String(i))))
    input.title = "https://test.example.com/private?token=secret"
    const result = planDomBoards(input, defaultSplitOptions, "doc", input.title)
    expect(result.boards).toHaveLength(48)
    expect(result.limited).toBe(true)
    expect(JSON.stringify(result.boards.map((board) => board.choice))).not.toContain("secret")
  })
})
