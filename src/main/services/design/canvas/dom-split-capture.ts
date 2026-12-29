import type { CanvasSplitOptions, DomSplitState } from "../../../../shared/design-canvas-split"
import type {
  DomSemanticHints,
  DomSnapshotNode,
  DOM_SNAPSHOT_LIMITS
} from "../../../../shared/design-canvas-dom-snapshot"
import type { extractCanvasDom } from "./dom-snapshot"

// Also serialized into the offline window. Row menus often use per-row ids, offsets,
// and alignment. Compare their visible actions and presentation before capturing a
// full screen for each trigger. Keep icon-only menus on the stricter geometric path.
export function menuContentKey(root: DomSnapshotNode): string | undefined {
  const parts: unknown[] = []
  let labelled = false
  function visit(node: DomSnapshotNode) {
    const hints = node.semanticHints
    const style = node.style
    if (hints?.tooltip || hints?.role === "tooltip" || style.opacity === "0") return
    const value = node.control?.sensitive ? undefined : node.control?.value
    const text = node.text?.replace(/\s+/g, " ").trim()
    if (text || value) labelled = true
    const svg = node.svg || node.rasterSvg
    const paint = style.backgroundColor
    const filled = paint && !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(paint)
    if (
      node === root ||
      text ||
      node.control ||
      svg ||
      node.asset ||
      hints?.itemState ||
      filled ||
      node.backgroundAsset ||
      node.backgroundAssets?.some(Boolean) ||
      /^(menuitem|option|menuitemcheckbox|menuitemradio|separator)$/.test(hints?.role ?? "")
    ) {
      parts.push([
        node.kind,
        hints?.role,
        text,
        hints?.itemState,
        value,
        node.control?.type,
        node.control?.checked,
        node.control?.disabled,
        node.asset,
        node.backgroundAsset,
        node.backgroundAssets,
        svg?.replace(/\sid="[^"]*"/g, "").replace(/url\(#[^)]+\)/g, "url(#)"),
        style.color,
        paint,
        style.opacity,
        style.fontSize,
        style.fontWeight,
        style.fontFamily,
        style.flexDirection,
        style.borderRadius,
        style.borderTopLeftRadius,
        style.boxShadow
      ])
    }
    node.children?.forEach(visit)
  }
  visit(root)
  return labelled ? JSON.stringify(parts) : undefined
}

// Serialized into the script-free offline replay window. Never activate a live site's controls.
export async function captureDomStates(
  extract: typeof extractCanvasDom,
  limits: typeof DOM_SNAPSHOT_LIMITS,
  options: CanvasSplitOptions,
  menuKey: typeof menuContentKey
) {
  const keys = new WeakMap<Element, string>()
  let next = 0
  const key = (el: Element) => {
    let value = keys.get(el)
    if (!value) {
      const id = el.getAttribute("data-design-recorded-node")
      const prefix =
        el.ownerDocument === document
          ? ""
          : (el.ownerDocument.defaultView?.frameElement?.getAttribute(
              "data-design-capture-frame"
            ) || "frame") + "/"
      value = prefix + (id && /^r_\d+$/.test(id) ? id : "e_" + ++next)
      keys.set(el, value)
    }
    return value
  }
  const label = (el?: Element | null) =>
    (el?.getAttribute("aria-label") || el?.getAttribute("title") || el?.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 40)
  const targets = new WeakMap<Element, Element>()
  const descriptions = new WeakSet<Element>()
  const docs: Document[] = []
  const index = (doc: Document) => {
    for (const source of doc.querySelectorAll("[aria-describedby],[aria-labelledby]")) {
      for (const attr of ["aria-describedby", "aria-labelledby"]) {
        for (const id of source.getAttribute(attr)?.trim().split(/\s+/).slice(0, 4) ?? []) {
          const target = doc.getElementById(id)
          if (target) descriptions.add(target)
        }
      }
    }
    for (const trigger of doc.querySelectorAll(
      "[aria-controls],[popovertarget],[aria-owns],[commandfor]"
    )) {
      const ids =
        trigger.getAttribute("aria-controls") ||
        trigger.getAttribute("popovertarget") ||
        trigger.getAttribute("aria-owns") ||
        trigger.getAttribute("commandfor") ||
        ""
      for (const id of ids.trim().split(/\s+/).slice(0, 4)) {
        const target = doc.getElementById(id)
        if (target) targets.set(target, trigger)
      }
    }
  }
  function visit(doc: Document) {
    if (!doc.body || docs.length >= 33) return
    docs.push(doc)
    index(doc)
    for (const el of doc.querySelectorAll<HTMLElement>(
      "[data-design-capture-modal],[data-design-capture-popover]"
    )) {
      try {
        if (el.localName === "dialog") {
          el.removeAttribute("open")
          ;(el as HTMLDialogElement).showModal()
        } else el.showPopover()
      } catch {
        /* The ordinary measured box is still usable. */
      }
    }
    for (const frame of doc.querySelectorAll("iframe")) {
      try {
        if (frame.contentDocument) visit(frame.contentDocument)
      } catch {
        /* Unavailable embedded page. */
      }
    }
  }
  visit(document)
  let skippedHints = false
  function overlay(el: Element): "dialog" | "menu" | "tooltip" | undefined {
    if (/^(body|html|button|input|select|option|a|label|summary)$/.test(el.localName)) return
    const role = el.getAttribute("role")?.toLowerCase()
    const cls = el.getAttribute("class")?.slice(0, 500) || ""
    if (
      role === "menu" &&
      el.closest("nav,aside,[role=navigation]") &&
      !/^(fixed|absolute)$/.test(el.ownerDocument.defaultView!.getComputedStyle(el).position)
    )
      return
    if (
      /(?:^|\s)(?:ant|arco)-drawer(?:\s|$)/i.test(cls) &&
      el.querySelector(".ant-drawer-content-wrapper,.arco-drawer-content-wrapper")
    )
      return
    if (
      el.localName === "dialog" ||
      role === "dialog" ||
      role === "alertdialog" ||
      el.getAttribute("aria-modal") === "true" ||
      /(?:^|\s)(?:[\w]+-)*(?:modal|dialog|drawer)(?:-content-wrapper)?(?:\s|$)/i.test(cls)
    )
      return "dialog"
    if (role === "menu" || role === "listbox") return "menu"
    // A descriptive bubble may itself use the Popover API. Opening it as a menu
    // produces one tiny label and a full-page copy for every row in a list.
    const popover = el.getAttribute("popover")
    const hint =
      role === "tooltip" ||
      /^(?:tool-tip|tooltip|[\w-]+-tooltip)$/.test(el.localName) ||
      /(?:^|\s)(?:[\w]+-)*tool-?tip(?:-content)?(?:\s|$)/i.test(cls) ||
      popover === "hint" ||
      (popover !== null && (descriptions.has(el) || el.hasAttribute("for"))) ||
      (popover === "manual" && !targets.has(el) && !el.children.length)
    if (
      hint &&
      !el.querySelector(
        'button,a[href],input,select,textarea,[role="button"],[role="menu"],[role^="menuitem"],[role="listbox"],[role="option"],[role="dialog"]'
      )
    ) {
      skippedHints = true
      return "tooltip"
    }
    if (hint) return "menu"
    if (
      popover !== null ||
      /(?:^|\s)(?:[\w]+-)*(?:popover|popper|dropdown-menu|select-dropdown|picker-dropdown|cascader-panel|context-menu|date-picker|menu-popup|popup)(?:\s|$)/i.test(
        cls
      )
    )
      return "menu"
    if (targets.get(el)?.matches('[aria-haspopup]:not([aria-haspopup="false"]),[role="combobox"]'))
      return "menu"
    if (
      /(?:^|\s)(?:\w+-)*dropdown(?:\s|$)/i.test(cls) &&
      /^(fixed|absolute)$/.test(el.ownerDocument.defaultView!.getComputedStyle(el).position)
    )
      return "menu"
    return undefined
  }
  const hints = (el: Element): Partial<DomSemanticHints> => {
    const target = targets.get(el)
    const href = el.localName === "a" ? el.getAttribute("href") : null
    const kind = overlay(el)
    const itemState = ["aria-checked", "aria-selected", "aria-disabled", "aria-current"]
      .filter((attr) => el.hasAttribute(attr))
      .map((attr) => attr + "=" + el.getAttribute(attr)?.slice(0, 16))
      .join(" ")
    return {
      overlay: kind === "tooltip" ? undefined : kind,
      tooltip: kind === "tooltip" || undefined,
      itemState: itemState || undefined,
      moduleLabel: /(?:^|\s)(?:[\w]+-)*(?:pagination|pager)(?:\s|$)/i.test(
        el.getAttribute("class") || ""
      )
        ? "分页器"
        : /(?:^|\s)(?:[\w]+-)*(?:search-form|filter-bar|filter-panel|search-bar)(?:\s|$)/i.test(
              el.getAttribute("class") || ""
            )
          ? "搜索筛选"
          : undefined,
      triggerKey: key(el),
      targetKey: target ? key(target) : undefined,
      linkKey: href && /^https?:\/\//i.test(href) ? href.slice(0, 2048) : undefined
    }
  }
  const snapshot = await extract(limits.nodes, limits.depth, limits, hints)
  const states: DomSplitState[] = []
  const capturedMenus = new Map<string, DomSplitState>()
  const includedPanels = new WeakSet<Element>()
  snapshot.alternates = states
  let remaining: number = limits.nodes
  let bytes = 0
  const start = performance.now()
  function available() {
    if (
      states.length < 36 &&
      remaining > 0 &&
      bytes < 24 * 1024 * 1024 &&
      performance.now() - start < 6500
    )
      return true
    snapshot.splitLimited = true
    return false
  }
  async function save(
    el: Element,
    kind: DomSplitState["kind"],
    name: string,
    trigger?: string,
    automatic = false
  ) {
    if (!available()) return
    try {
      const capture = await extract(remaining, limits.depth, limits, hints, el)
      if (!capture.children.length) return
      // Many UI libraries wrap a role=menu list in a positioned popover.
      // Only the wrapper is a standalone panel. Keep independently triggered submenus.
      if (kind === "menu") {
        for (const child of el.querySelectorAll('[role="menu"],[role="listbox"],.dropdown-menu')) {
          if (!targets.has(child) && visible(child)) includedPanels.add(child)
        }
      }
      const identity = automatic && kind === "menu" ? menuKey(capture.children[0]) : undefined
      const prior = identity && capturedMenus.get(identity)
      if (prior) {
        if (trigger && trigger !== prior.trigger) (prior.additionalTriggers ??= []).push(trigger)
        return "duplicate"
      }
      const encoded = JSON.stringify(capture.children)
      if (bytes + encoded.length > 24 * 1024 * 1024) {
        snapshot.splitLimited = true
        return
      }
      bytes += encoded.length
      remaining -= (encoded.match(/"sourceOrder":/g) || []).length
      const state: DomSplitState = {
        kind,
        name,
        trigger,
        children: capture.children,
        bounds: kind === "state" ? capture.bounds : capture.children[0].bounds
      }
      if (identity) capturedMenus.set(identity, state)
      states.push(state)
    } catch {
      snapshot.splitLimited = true
    }
    return undefined
  }
  const wanted = (kind: "dialog" | "menu") => options[kind] || options.state
  const visible = (el: Element) => {
    const style = el.ownerDocument.defaultView!.getComputedStyle(el)
    return (
      style.display !== "none" &&
      style.visibility === "visible" &&
      Number(style.opacity) > 0 &&
      el.getClientRects().length > 0 &&
      el.getBoundingClientRect().width > 0 &&
      el.getBoundingClientRect().height > 0
    )
  }
  for (const doc of docs.reverse()) {
    if (!available()) break
    const body = doc.body
    if (!doc.defaultView || !body) continue
    if (options.mode !== "auto") {
      const templates = [
        ...body.querySelectorAll<HTMLTemplateElement>('template[data-design-interaction="click"]')
      ]
      // Before the first event and after each action cover the complete sequence, including a closed final popup.
      const records = templates.flatMap((template, i) =>
        (i ? ["after"] : ["before", "after"]).map((phase) => ({
          root: template.content.querySelector<HTMLTemplateElement>(
            'template[data-state="' + phase + '"]'
          )?.content.firstElementChild,
          trigger: phase === "after" ? template.getAttribute("data-trigger") : null
        }))
      )
      for (const { root, trigger } of records) {
        if (!available()) break
        if (!root || root.localName !== "div") continue
        const temp = doc.createElement("body")
        for (const attr of root.attributes) temp.setAttribute(attr.name, attr.value)
        const copy = root.cloneNode(true)
        while (copy.firstChild) temp.append(copy.firstChild)
        temp.querySelectorAll("iframe,object,embed,script,template").forEach((el) => el.remove())
        body.replaceWith(temp)
        try {
          index(doc)
          const source =
            trigger && /^r_\d+$/.test(trigger)
              ? temp.querySelector('[data-design-recorded-node="' + trigger + '"]')
              : null
          const name = label(source) || (trigger ? "交互后" : "初始状态")
          const triggerId = source ? key(source) : undefined
          for (const pop of temp.querySelectorAll<HTMLElement>(
            "[data-design-capture-popover],dialog[data-design-capture-modal]"
          )) {
            try {
              if (pop.localName === "dialog") {
                const dialog = pop as HTMLDialogElement
                dialog.open = false
                dialog.showModal()
              } else pop.showPopover()
            } catch {
              /* Stale recording. */
            }
          }
          const previousCount = states.length
          if (options.state && doc === document) await save(temp, "state", name, triggerId)
          if (states.length === previousCount && (options.dialog || options.menu)) {
            for (const el of temp.querySelectorAll("*")) {
              const kind = overlay(el)
              if (
                kind &&
                kind !== "tooltip" &&
                !includedPanels.has(el) &&
                wanted(kind) &&
                visible(el)
              )
                await save(el, kind, name, triggerId)
              if (!available()) break
            }
          }
        } finally {
          temp.replaceWith(body)
        }
      }
    }
    if (options.mode === "record") continue
    const elements = [...body.querySelectorAll<HTMLElement>("*")]
    for (const el of elements) {
      if (!available()) break
      const trigger = targets.get(el)
      const kind = overlay(el)
      if (kind === "tooltip" || includedPanels.has(el)) continue
      const tab = el.matches('[role="tabpanel"]') && trigger?.matches('[role="tab"]')
      const detail = el.localName === "details"
      const detailsMenu = detail
        ? el.querySelector<HTMLElement>('[role="menu"],[role="listbox"],.dropdown-menu')
        : null
      if (el.localName === "select" && options.menu && visible(el)) {
        const control = el as HTMLSelectElement
        if (control.multiple || control.size > 1 || !control.options.length) continue
        // OS menus are not DOM nodes. Build an editable option list from display labels only.
        const menu = doc.createElement("div")
        const css = doc.defaultView!.getComputedStyle(el)
        menu.style.cssText =
          "all:initial;position:fixed;display:block;left:0;top:0;background:white;color:#202124;padding:4px;box-sizing:border-box;border:1px solid #ccc;border-radius:6px;width:max-content;max-width:640px"
        menu.style.font = css.font
        menu.style.minWidth = Math.max(120, control.offsetWidth) + "px"
        for (const item of Array.from(control.options)
          .filter((item) => !item.hidden && !item.closest("optgroup[hidden]"))
          .slice(0, 100)) {
          const row = doc.createElement("div")
          row.style.cssText = "all:unset;display:block;padding:6px 10px;overflow-wrap:anywhere"
          if (item.selected) row.style.backgroundColor = "#e5efff"
          if (item.disabled) row.style.color = "#888"
          row.textContent = item.label.slice(0, 256)
          menu.append(row)
        }
        if (control.options.length > 100) snapshot.splitLimited = true
        body.append(menu)
        try {
          const name =
            (label(control.labels?.[0]) || el.getAttribute("aria-label") || "下拉框") +
            "（原生选项重建）"
          const rect = el.getBoundingClientRect()
          menu.style.left =
            Math.max(0, Math.min(rect.left, doc.defaultView.innerWidth - menu.offsetWidth)) + "px"
          menu.style.top =
            (rect.bottom + menu.offsetHeight > doc.defaultView.innerHeight &&
            rect.top >= menu.offsetHeight
              ? rect.top - menu.offsetHeight
              : rect.bottom) + "px"
          menu.style.zIndex = "2147483647"
          if ((await save(menu, "menu", name, key(el), true)) === "duplicate") continue
          if (options.state && doc === document) await save(body, "state", name, key(el))
        } finally {
          menu.remove()
        }
        continue
      }
      if (
        kind
          ? !wanted(kind) || visible(el)
          : !(
              (options.state && ((tab && !visible(el)) || detail)) ||
              (options.menu && detailsMenu && !el.hasAttribute("open"))
            )
      )
        continue
      if (el.namespaceURI !== "http://www.w3.org/1999/xhtml" || el.closest("template,svg,script"))
        continue
      const source = detail
        ? el.querySelector("summary")
        : trigger || (kind && el.closest("details")?.querySelector("summary"))
      const changed = new Map<Element, Array<[string, string | null]>>()
      function set(node: Element, attr: string, value: string | null) {
        const saved = changed.get(node) ?? []
        saved.push([attr, node.getAttribute(attr)])
        changed.set(node, saved)
        if (value === null) node.removeAttribute(attr)
        else node.setAttribute(attr, value)
      }
      try {
        if (detail) set(el, "open", el.hasAttribute("open") ? null : "")
        if (el.localName === "dialog" && !el.hasAttribute("open")) {
          try {
            ;(el as HTMLDialogElement).showModal()
          } catch {
            set(el, "open", "")
          }
        }
        if (el.hasAttribute("popover")) {
          try {
            el.showPopover()
          } catch {
            set(el, "popover", null)
          }
        }
        if (trigger) set(trigger, "aria-expanded", "true")
        if (tab && trigger) {
          for (const sibling of trigger
            .closest('[role="tablist"]')
            ?.querySelectorAll('[role="tab"]') ?? []) {
            set(sibling, "aria-selected", String(sibling === trigger))
            const panel = doc.getElementById(sibling.getAttribute("aria-controls") || "")
            if (panel && panel !== el) set(panel, "style", "display:none!important")
          }
        }
        for (
          let p: HTMLElement | null = el, depth = 0;
          p && p !== body && depth < 6;
          p = p.parentElement, depth++
        ) {
          const css = doc.defaultView!.getComputedStyle(p)
          if (
            p !== el &&
            css.display !== "none" &&
            css.visibility === "visible" &&
            Number(css.opacity)
          )
            continue
          if (p.hasAttribute("hidden")) set(p, "hidden", null)
          if (p.hasAttribute("aria-hidden")) set(p, "aria-hidden", "false")
          set(
            p,
            "style",
            (p.getAttribute("style") || "") +
              ";visibility:visible!important;opacity:1!important;" +
              (css.display === "none" ? "display:block!important;" : "")
          )
        }
        if (!visible(el)) continue
        const name = label(source) || el.getAttribute("aria-label") || ""
        const pop = detailsMenu && visible(detailsMenu) ? detailsMenu : kind ? el : undefined
        if (
          pop &&
          (await save(pop, kind || "menu", name, source ? key(source) : undefined, true)) ===
            "duplicate"
        )
          continue
        if (options.state && doc === document)
          await save(
            body,
            "state",
            name || (kind ? "展开浮层" : "展开内容"),
            source ? key(source) : undefined
          )
      } finally {
        if (el.matches("dialog:modal")) (el as HTMLDialogElement).close()
        if (el.matches("[popover]:popover-open")) el.hidePopover()
        for (const [node, attrs] of changed)
          for (const [attr, value] of attrs.reverse()) {
            if (value === null) node.removeAttribute(attr)
            else node.setAttribute(attr, value)
          }
      }
    }
  }
  snapshot.splitSkippedHints = skippedHints
  return snapshot
}
