export interface DesignLayoutProbe {
  horizontalOverflow: string[]
  styles: Record<string, string[]>
  expectations: string[]
  viewportWidth?: number
  overflowDetails?: Record<string, string>
}
export function withDesignValidationDeadline<T>(
  work: Promise<T>,
  signal: AbortSignal,
  timeoutMs = 8000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const finish = (action: () => void) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      action()
    }
    const abort = () => finish(() => reject(new Error("局部校验已取消")))
    const timer = setTimeout(() => finish(() => reject(new Error("局部校验超时"))), timeoutMs)
    work.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    )
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  })
}
export interface DesignStyleCheck {
  targetId: string
  property: string
  value: string
  state?: string
  maxWidth?: number
}
interface DesignStyleBrowser {
  executeJavaScript(code: string): Promise<unknown>
  debugger: {
    isAttached(): boolean
    attach(version: string): void
    detach(): void
    sendCommand(method: string, params?: object): Promise<unknown>
  }
}
export async function inspectDesignPatchStyles(
  browser: DesignStyleBrowser,
  checks: DesignStyleCheck[],
  width: number
): Promise<string[]> {
  const inspect = async (items: DesignStyleCheck[]) =>
    (await browser.executeJavaScript(
      `(${designPatchStyleProbe.toString()})(${JSON.stringify(items)})`
    )) as string[]
  const active = checks.filter((c) => !c.maxWidth || width <= c.maxWidth)
  const issues = await inspect(active.filter((c) => !c.state))
  let attached = false
  try {
    for (const check of active.filter((c) => c.state)) {
      const selector = `[data-design-node="${check.targetId}"]`
      let previous: unknown
      let nodeId: number | undefined
      try {
        if (check.state === "disabled")
          previous = await browser.executeJavaScript(
            `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('缺少状态目标');const previous=el.getAttribute('disabled');el.setAttribute('disabled','');return previous})()`
          )
        else {
          if (!browser.debugger.isAttached()) {
            browser.debugger.attach("1.3")
            attached = true
          }
          await browser.debugger.sendCommand("DOM.enable")
          await browser.debugger.sendCommand("CSS.enable")
          const document = (await browser.debugger.sendCommand("DOM.getDocument", {
            depth: 0
          })) as { root: { nodeId: number } }
          const found = (await browser.debugger.sendCommand("DOM.querySelector", {
            nodeId: document.root.nodeId,
            selector
          })) as { nodeId: number }
          nodeId = found.nodeId
          if (!nodeId) throw new Error("缺少状态目标")
          await browser.debugger.sendCommand("CSS.forcePseudoState", {
            nodeId,
            forcedPseudoClasses:
              check.state === "focus-visible" ? ["focus", "focus-visible"] : [check.state]
          })
        }
        issues.push(...(await inspect([{ ...check, state: undefined }])))
      } finally {
        if (nodeId)
          await browser.debugger.sendCommand("CSS.forcePseudoState", {
            nodeId,
            forcedPseudoClasses: []
          })
        if (check.state === "disabled")
          await browser.executeJavaScript(
            `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(el){${previous === null || previous === undefined ? "el.removeAttribute('disabled')" : `el.setAttribute('disabled',${JSON.stringify(previous)})`}}})()`
          )
      }
    }
  } finally {
    if (attached) browser.debugger.detach()
  }
  return issues
}
export function designPatchStyleProbe(checks: DesignStyleCheck[]): string[] {
  const issues: string[] = []
  for (const check of checks) {
    if (check.state || (check.maxWidth && innerWidth > check.maxWidth)) continue
    const el = [...document.querySelectorAll<HTMLElement>("[data-design-node]")].find(
      (n) => n.dataset.designNode === check.targetId
    )
    if (!el) {
      issues.push(`缺少样式目标：${check.targetId}`)
      continue
    }
    const computed = getComputedStyle(el)
    const missing = [...check.value.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].find(
      (match) => !computed.getPropertyValue(match[1]).trim()
    )
    if (missing) {
      issues.push(`样式变量未定义：${missing[1]}`)
      continue
    }
    const actual = computed.getPropertyValue(check.property)
    const probe = document.createElement(el.tagName)
    for (const property of [...computed])
      probe.style.setProperty(property, computed.getPropertyValue(property), "important")
    probe.style.setProperty(
      check.property,
      check.value.replace(/\s*!important\s*$/, ""),
      "important"
    )
    el.parentElement!.appendChild(probe)
    const expected = getComputedStyle(probe).getPropertyValue(check.property)
    probe.remove()
    if (actual !== expected)
      issues.push(
        `样式未实际生效：${check.targetId} ${check.property}，可能被 inline 或 !important 覆盖`
      )
  }
  return issues
}

/** Executed in a complete hidden document; comparison excludes authorized descendants. */
export function designPatchLayoutProbe(): DesignLayoutProbe {
  const horizontalOverflow: string[] = []
  const overflowDetails: Record<string, string> = {}
  const styles: Record<string, string[]> = {}
  for (const el of [...document.querySelectorAll<HTMLElement>("[data-design-node]")]) {
    const id = el.dataset.designNode!
    const s = getComputedStyle(el)
    if (s.display === "none") continue
    if (
      el.clientWidth > 0 &&
      el.scrollWidth > el.clientWidth + 3 &&
      s.overflowX === "visible"
    ) {
      horizontalOverflow.push(id)
      overflowDetails[id] = `内容宽 ${el.scrollWidth}px，可用宽 ${el.clientWidth}px，white-space:${s.whiteSpace}，min-width:${s.minWidth}，flex-wrap:${s.flexWrap}`
    }
    const box = el.getBoundingClientRect(),
      parentBox = el.parentElement?.getBoundingClientRect()
    if (
      parentBox &&
      parentBox.width > 0 &&
      getComputedStyle(el.parentElement!).overflowX === "visible" &&
      !["fixed", "absolute"].includes(s.position) &&
      (box.right > parentBox.right + 3 || box.left < parentBox.left - 3)
    ) {
      horizontalOverflow.push(`parent:${id}`)
      overflowDetails[`parent:${id}`] = `元素宽 ${Math.round(box.width)}px，父容器 ${el.parentElement?.dataset.designNode || el.parentElement?.tagName.toLowerCase()} 宽 ${Math.round(parentBox.width)}px，左侧越界 ${Math.max(0, Math.round(parentBox.left - box.left))}px，右侧越界 ${Math.max(0, Math.round(box.right - parentBox.right))}px`
    }
    styles[id] = [
      s.color,
      s.backgroundColor,
      s.fontFamily,
      s.fontSize,
      s.borderRadius,
      s.display,
      s.position
    ]
  }
  if (document.documentElement.scrollWidth > window.innerWidth + 3) {
    horizontalOverflow.push("document")
    overflowDetails.document = `页面内容宽 ${document.documentElement.scrollWidth}px，可用宽 ${window.innerWidth}px`
  }
  return { horizontalOverflow, overflowDetails, styles, expectations: [], viewportWidth: window.innerWidth }
}

export function compareDesignPatchLayouts(
  before: DesignLayoutProbe,
  after: DesignLayoutProbe,
  allowed: Set<string>
): string[] {
  const issues: string[] = []
  for (const id of after.horizontalOverflow)
    if (!before.horizontalOverflow.includes(id)) {
      const detail = [
        after.viewportWidth ? `视口 ${after.viewportWidth}px` : "",
        after.overflowDetails?.[id]
      ].filter(Boolean).join("；")
      issues.push(`修改产生横向溢出：${id}${detail ? `（${detail}）` : ""}`)
    }
  for (const [id, values] of Object.entries(after.styles)) {
    if (!allowed.has(id) && before.styles[id] && values.join("|") !== before.styles[id].join("|"))
      issues.push(`修改影响了目标范围外的样式：${id}`)
  }
  return [...issues, ...after.expectations].slice(0, 12)
}


export interface DesignImageCheck {
  nodeId?: string
  relativeSrc: string
  decodeOnly?: boolean
}

export async function inspectDesignPageImages(
  browser: Pick<DesignStyleBrowser, "executeJavaScript">, checks: DesignImageCheck[]
): Promise<string[]> {
  return (await browser.executeJavaScript(`(${async function (checks: DesignImageCheck[]) {
    return (await Promise.all(checks.map(async ({ nodeId, relativeSrc, decodeOnly }) => {
      const url = new URL(relativeSrc, document.URL).href
      let image = Array.from(document.images).find((candidate) =>
        (!nodeId || candidate.dataset.designNode === nodeId) && candidate.src === url)
      if (!image && decodeOnly) {
        image = new Image()
        image.src = url
      }
      if (!image) return `找不到页面图片：${relativeSrc}`
      image.loading = "eager"
      try {
        await image.decode()
        if (image.currentSrc === url && image.complete && image.naturalWidth > 0) return null
      } catch { /* Report the path without returning image contents. */ }
      return `无法加载页面图片：${relativeSrc}`
    }))).filter((message) => message !== null)
  }.toString()})(${JSON.stringify(checks)})`)) as string[]
}
