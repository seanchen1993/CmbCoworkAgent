import { createHash } from "node:crypto"
import type {
  CanvasDomSnapshot,
  DomSnapshotNode
} from "../../../../shared/design-canvas-dom-snapshot"
import {
  splitLabels,
  type CanvasSplitOptions,
  type DomBoard,
  type SplitKind
} from "../../../../shared/design-canvas-split"
import { publicCaptureMessage } from "./dom-origin"
import { menuContentKey } from "./dom-split-capture"

const digest = (text: string) => createHash("sha256").update(text).digest("hex")
const short = (text?: string) =>
  publicCaptureMessage(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48)
const labels: Record<string, string> = {
  header: "页头",
  banner: "页头",
  nav: "导航",
  navigation: "导航",
  footer: "页脚",
  contentinfo: "页脚",
  complementary: "侧栏",
  aside: "侧栏",
  article: "卡片",
  region: "区块",
  section: "区块",
  search: "搜索区",
  form: "表单",
  table: "表格",
  grid: "表格",
  toolbar: "工具栏",
  tabpanel: "标签页",
  main: "主要内容"
}

function isHint(node: DomSnapshotNode) {
  return (
    node.semanticHints?.tooltip ||
    node.semanticHints?.role === "tooltip" ||
    (node.tag === "tool-tip" && !node.semanticHints?.overlay)
  )
}

function textOf(node: DomSnapshotNode): string {
  if (node.control?.sensitive || isHint(node)) return ""
  if (node.kind === "text") return short(node.text)
  for (const child of node.children ?? []) {
    const label = textOf(child)
    if (label) return label
  }
  return ""
}

function titleOf(node: DomSnapshotNode, fallback = "") {
  const hints = node.semanticHints
  return short(
    hints?.ariaLabel ||
      hints?.label ||
      hints?.title ||
      node.children
        ?.find((child) => child.semanticHints?.headingLevel)
        ?.children?.map(textOf)
        .join("") ||
      fallback
  )
}

// Hash visual content in local coordinates. Ignore document positions and per-recording IDs.
function signature(nodes: DomSnapshotNode[], x: number, y: number, screen = false) {
  const hash = createHash("sha256")
  const menus: string[] = []
  function add(node: DomSnapshotNode) {
    if (isHint(node) || node.style.opacity === "0") return
    if (screen && node.semanticHints?.overlay === "menu") {
      const content = menuContentKey(node)
      if (content) {
        menus.push(content)
        return
      }
    }
    const b = node.bounds,
      s = node.style
    hash.update(
      JSON.stringify([
        node.kind,
        node.tag,
        node.semanticHints?.role,
        node.semanticHints?.itemState,
        node.text?.trim(),
        node.asset,
        node.svg,
        node.backgroundAssets,
        node.control?.sensitive ? null : [node.control?.checked, node.control?.value],
        Math.round(b.x - x),
        Math.round(b.y - y),
        Math.round(b.width),
        Math.round(b.height),
        s.color,
        s.backgroundColor,
        s.fontSize,
        s.fontWeight,
        s.opacity,
        node.transform
      ])
    )
    node.children?.forEach(add)
    hash.update("]")
  }
  nodes.forEach(add)
  if (menus.length) hash.update(JSON.stringify(menus))
  return hash.digest("hex")
}

function menuTitle(node: DomSnapshotNode) {
  const actions: string[] = []
  function visit(child: DomSnapshotNode) {
    if (actions.length >= 3 || isHint(child) || child.style.opacity === "0") return
    if (
      /^(menuitem|option|menuitemcheckbox|menuitemradio)$/.test(child.semanticHints?.role ?? "")
    ) {
      const name = titleOf(child, textOf(child))
      if (name) actions.push(name)
    } else child.children?.forEach(visit)
  }
  visit(node)
  return short(actions.join("、"))
}

// A workflow/activity list is one useful module, even if it contains dozens of
// nearly identical rows. Avoid grouping horizontal navigation or whole app shells.
function isRowList(node: DomSnapshotNode) {
  const role = node.semanticHints?.role ?? node.tag
  if (!/^(ul|ol|list|div|section|main|feed|rowgroup)$/.test(role ?? "")) return false
  const semantic = /^(ul|ol|list|feed|rowgroup)$/.test(role ?? "")
  const rows = (node.children ?? []).filter(
    (child) =>
      child.kind === "box" &&
      !child.semanticHints?.overlay &&
      !isHint(child) &&
      child.style.opacity !== "0" &&
      child.bounds.width >= node.bounds.width * 0.65 &&
      child.bounds.height >= 24 &&
      child.bounds.height <= 360 &&
      child.children?.length &&
      !/^(fixed|absolute)$/.test(child.style.position)
  )
  if (rows.length < (semantic ? 2 : 3)) return false
  let count = 1
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i],
      previous = rows[i - 1]
    const a = row.bounds,
      b = previous.bounds
    const gap = a.y - b.y - b.height
    const alike =
      row.tag === previous.tag &&
      Math.abs(a.x - b.x) < 8 &&
      Math.abs(a.width - b.width) < 16 &&
      gap >= -2 &&
      gap < 40 &&
      (semantic ||
        (Math.max(a.height, b.height) <= Math.min(a.height, b.height) * 1.6 &&
          /^(div|li|article|listitem|row)$/.test(row.semanticHints?.role ?? row.tag ?? "")))
    count = alike ? count + 1 : 1
    if (count >= (semantic ? 2 : 3)) return true
  }
  return false
}

export function planDomBoards(
  snapshot: CanvasDomSnapshot,
  options: CanvasSplitOptions,
  scope: string,
  url?: string
) {
  const boards: DomBoard[] = []
  const seen = new Map<string, DomBoard>()
  const names = new Map<string, number>()
  const source = short(snapshot.title) || "网页"
  const pageKey = url ? digest(url) : undefined
  let limited = Boolean(snapshot.splitLimited)
  function add(
    kind: SplitKind,
    name: string,
    children: DomSnapshotNode[],
    bounds: CanvasDomSnapshot["bounds"],
    trigger?: string,
    additionalTriggers?: string[]
  ) {
    if (
      !children.length ||
      bounds.width <= 0 ||
      bounds.height <= 0 ||
      Math.max(bounds.width, bounds.height) > 32_000
    )
      return
    const content = kind === "menu" ? menuContentKey(children[0]) : undefined
    const sig =
      (kind === "page" || kind === "state" ? "screen" : kind) +
      ":" +
      (content
        ? digest(content)
        : signature(children, bounds.x, bounds.y, kind === "page" || kind === "state"))
    const duplicate = seen.get(sig)
    const triggers = [...new Set([...(trigger ? [trigger] : []), ...(additionalTriggers ?? [])])]
    if (duplicate) {
      for (const key of triggers)
        if (!duplicate.triggers.includes(key)) duplicate.triggers.push(key)
      return
    }
    if (boards.length >= 48) {
      limited = true
      return
    }
    const index = (names.get(name) ?? 0) + 1
    names.set(name, index)
    const title = name + (index > 1 ? " " + index : "")
    const board: DomBoard = {
      scope,
      triggers,
      pageKey: kind === "page" ? pageKey : undefined,
      choice: {
        kind,
        name: title,
        id: "b" + boards.length,
        signature: sig,
        width: Math.ceil(bounds.width),
        height: Math.ceil(bounds.height)
      },
      snapshot: {
        schemaVersion: 1,
        title,
        bounds,
        children,
        viewport: snapshot.viewport,
        customProperties: snapshot.customProperties
      }
    }
    boards.push(board)
    seen.set(sig, board)
  }
  const labelsByKey = new Map<string, string>()
  function index(node: DomSnapshotNode) {
    const hints = node.semanticHints
    if (hints?.linkKey) hints.linkKey = digest(hints.linkKey)
    if (
      hints?.triggerKey &&
      (hints.button || node.control || hints.role === "tab" || node.tag === "summary")
    )
      labelsByKey.set(hints.triggerKey, titleOf(node, textOf(node)))
    node.children?.forEach(index)
  }
  snapshot.children.forEach(index)
  for (const state of snapshot.alternates ?? []) state.children.forEach(index)
  if (options.page) add("page", source, snapshot.children, snapshot.bounds)
  function part(
    kind: "dialog" | "menu" | "module",
    node: DomSnapshotNode,
    label: string,
    trigger?: string,
    additionalTriggers?: string[]
  ) {
    if (
      !options[kind] ||
      isHint(node) ||
      node.control?.sensitive ||
      !node.bounds.width ||
      !node.bounds.height ||
      (!node.children?.length && !node.asset && !node.backgroundAssets?.some(Boolean))
    )
      return
    // A centered dialog's CSS translate belongs to its original page, not its new frame.
    const root = node.transform ? { ...node, transform: undefined } : node
    const type = kind === "dialog" ? "弹窗" : kind === "menu" ? "浮层" : "模块"
    const title =
      titleOf(node, (kind === "menu" && menuTitle(node)) || label || textOf(node)) || type
    if (
      kind === "menu" &&
      node.bounds.height < 12 &&
      node.bounds.width < 32 &&
      !menuContentKey(node)
    )
      return
    const caption = title + (title.includes(type) || kind === "module" ? "" : " · " + type)
    add(
      kind,
      kind === "module" ? source + " / " + caption : caption + " / " + source,
      [root],
      root.bounds,
      trigger,
      additionalTriggers
    )
  }
  function overlays(nodes: DomSnapshotNode[], trigger?: string, label?: string, parent?: string) {
    for (const node of nodes) {
      if (node.style.opacity === "0" || isHint(node)) continue
      const kind = node.semanticHints?.overlay
      if (kind && kind !== parent) {
        const key = node.semanticHints?.targetKey || trigger
        part(kind, node, (key && labelsByKey.get(key)) || label || "", key)
      }
      if (node.children) overlays(node.children, trigger, label, kind || parent)
    }
  }
  overlays(snapshot.children)
  for (const state of snapshot.alternates ?? []) {
    if (state.kind === "state") {
      if (options.state)
        add(
          "state",
          (short(state.name) || "页面状态") + " / " + source,
          state.children,
          state.bounds,
          state.trigger
        )
      overlays(state.children, state.trigger, short(state.name))
    } else {
      part(
        state.kind,
        state.children[0],
        short(state.name),
        state.trigger,
        state.additionalTriggers
      )
    }
  }
  // Prefer semantic sections. Descend through app shells and split otherwise unlabelled sibling panels
  // at their DOM boundaries, never across a line of text or a table row.
  function modules(nodes: DomSnapshotNode[], depth = 0) {
    const blocks = nodes.filter(
      (node) =>
        node.kind === "box" &&
        !isHint(node) &&
        !node.semanticHints?.overlay &&
        node.style.opacity !== "0" &&
        !node.control &&
        node.bounds.width >= 80 &&
        node.bounds.height >= 24 &&
        node.children?.length
    )
    const major = blocks.filter(
      (node) => node.bounds.width >= snapshot.bounds.width * 0.28 && node.bounds.height >= 96
    )
    for (const node of blocks) {
      const hints = node.semanticHints
      const role = hints?.role || node.tag || ""
      if (isRowList(node)) {
        part("module", node, "内容列表")
        continue
      }
      const label =
        hints?.moduleLabel ||
        (Object.hasOwn(labels, role) ? labels[role] : hints?.card ? "卡片" : "")
      const descendants = node.children ?? []
      const sections = descendants.filter((child) =>
        /^(section|article|main|form|nav|table|aside|header|footer|region|grid)$/.test(
          child.semanticHints?.role || child.tag || ""
        )
      )
      const shell =
        role === "body" ||
        (role === "main" && (sections.length > 0 || descendants.length > 1)) ||
        (node.bounds.height >= snapshot.bounds.height * 0.9 &&
          node.bounds.width >= snapshot.bounds.width * 0.9)
      const generic = major.length >= 2 && major.length <= 16 && major.includes(node) && depth <= 6
      if (
        !shell &&
        (label || generic) &&
        (hints?.moduleLabel || !/^(tr|td|th|tbody|thead|li|ul|ol)$/.test(role))
      ) {
        part("module", node, label || "内容区")
        if (sections.length < 2 || role === "table" || role === "grid" || role === "form") continue
      }
      if (depth < 12 && !/^(tr|td|th|tbody|thead|li|ul|ol)$/.test(role))
        modules(descendants, depth + 1)
    }
  }
  if (options.module) {
    modules(snapshot.children)
    // A long document may consist solely of headings and paragraphs. In that case
    // collect whole rows and cut before headings or between successive screens.
    const viewport = snapshot.viewport?.height ?? 900
    if (
      !boards.some((board) => board.choice.kind === "module") &&
      snapshot.bounds.height > viewport * 1.3
    ) {
      const inFlow = (nodes: DomSnapshotNode[]) =>
        nodes.filter(
          (node) =>
            !node.semanticHints?.overlay &&
            !isHint(node) &&
            node.style.opacity !== "0" &&
            node.bounds.width > 0 &&
            node.bounds.height > 0 &&
            !/^(fixed|absolute|sticky)$/.test(node.style.position)
        )
      let rows = inFlow(snapshot.children)
      while (
        rows.length === 1 &&
        rows[0].children?.length &&
        /^(body|main|div|section|article)$/.test(rows[0].tag ?? "")
      )
        rows = inFlow(rows[0].children)
      rows.sort((a, b) => a.bounds.y - b.bounds.y)
      const groups: DomSnapshotNode[][] = []
      let group: DomSnapshotNode[] = []
      let bottom = -Infinity
      for (const row of rows) {
        const { y, height } = row.bounds
        const start = group[0]?.bounds.y ?? y
        if (
          group.length &&
          y >= bottom &&
          (row.semanticHints?.headingLevel ||
            (y + height - start > viewport && y - start >= viewport * 0.55))
        ) {
          groups.push(group)
          group = []
        }
        group.push(row)
        bottom = Math.max(bottom, y + height)
      }
      if (group.length) groups.push(group)
      if (groups.length > 1)
        for (const [i, nodes] of groups.entries()) {
          const y = nodes[0].bounds.y
          const end = Math.max(...nodes.map((node) => node.bounds.y + node.bounds.height))
          const name =
            (nodes[0].semanticHints?.headingLevel && textOf(nodes[0])) || "第 " + (i + 1) + " 段"
          add("module", source + " / " + name, nodes, { ...snapshot.bounds, y, height: end - y })
        }
    }
  }
  if (!boards.length && snapshot.splitSkippedHints && options.menu)
    throw new Error("只识别到悬停提示。请在混合采集模式下录制一次菜单展开操作，再采集当前页。")
  if (!boards.length) throw new Error("没有找到符合范围的画板，请勾选完整页面或录制交互后重试")
  const order = Object.keys(splitLabels)
  boards.sort((a, b) => order.indexOf(a.choice.kind) - order.indexOf(b.choice.kind))
  return { boards, limited }
}
