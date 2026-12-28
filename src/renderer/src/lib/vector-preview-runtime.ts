import type { PrototypeAction, PrototypeManifest, PrototypeOverlay, PrototypeTrigger } from "../../../shared/design-canvas-prototype"
import type { CanvasPreviewOverlayArtifact, CanvasPreviewScreenArtifact } from "../../../shared/design-canvas-preview-ipc"

const DESIGN_PROTOTYPE_MESSAGE_TYPES = {
  command: "__design_prototype_command",
  mountScreen: "__design_prototype_mount_screen",
  ready: "__design_prototype_ready",
  event: "__design_prototype_event",
  error: "__design_prototype_error",
  requestRoot: "__design_prototype_request_root",
  updateArtifact: "__design_prototype_update_artifact",
  escape: "__design_prototype_escape"
} as const
type DesignPrototypeMessage = {
  type: string
  previewInstanceId: string
  command?: string
  flowId?: string
  screenId?: string
  x?: number
  y?: number
  enabled?: boolean
  zoom?: number
  id?: string
  kind?: "screen" | "overlay"
  screen?: CanvasPreviewScreenArtifact
  overlay?: CanvasPreviewOverlayArtifact
  manifest?: PrototypeManifest
  screensById?: Record<string, CanvasPreviewScreenArtifact>
  overlaysById?: Record<string, CanvasPreviewOverlayArtifact>
  shellCss?: string
  revision?: number
}
function isDesignPrototypeMessage(value: unknown): value is DesignPrototypeMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const message = value as Record<string, unknown>
  return typeof message.type === "string" && Object.values(DESIGN_PROTOTYPE_MESSAGE_TYPES).includes(message.type as never) &&
    typeof message.previewInstanceId === "string"
}

function sanitizeFragment(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/\s+on[a-z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
}

export interface VectorPreviewRuntimeOptions {
  manifest: PrototypeManifest
  previewInstanceId: string
  revision: number
  screensById?: Record<string, CanvasPreviewScreenArtifact>
  overlaysById?: Record<string, CanvasPreviewOverlayArtifact>
}

export function installVectorPreviewRuntime(targetWindow: Window, options: VectorPreviewRuntimeOptions): void {
  const document = targetWindow.document
  const root = document.querySelector<HTMLElement>("[data-design-preview-root]") ?? document.body
  const screenHost = root.querySelector<HTMLElement>("[data-design-screen-host]") ?? root
  const overlayHost = root.querySelector<HTMLElement>("[data-design-overlay-host]") ?? (() => {
    const element = document.createElement("div")
    element.dataset.designOverlayHost = "true"
    root.appendChild(element)
    return element
  })()
  const screens = options.screensById ?? Object.create(null)
  const overlays = options.overlaysById ?? Object.create(null)
  let manifest = options.manifest
  let triggers = manifest.triggers
  let screenById = new Map(manifest.screens.map((screen) => [screen.id, screen]))
  let overlayById = new Map(manifest.overlays.map((overlay) => [overlay.id, overlay]))
  let revision = options.revision
  const history: Array<{ screenId: string; scroll: { x: number; y: number }; overlays: string[] }> = []
  const state: { flow: Record<string, unknown>; global: Record<string, unknown>; screen: Record<string, Record<string, unknown>>; controls: Record<string, Record<string, string | boolean>>; scroll: Record<string, { x: number; y: number }>; overlays: string[]; screenId: string; flowId: string; hotspots: boolean; zoom: number } = {
    flow: {}, global: {}, screen: {}, controls: {}, scroll: {}, overlays: [], screenId: "", flowId: manifest.flows[0]?.id ?? "default", hotspots: false, zoom: 1
  }
  const flow = () => manifest.flows.find((item) => item.id === state.flowId) ?? manifest.flows[0]
  let pendingScreenId: string | undefined
  const pendingOverlayIds = new Set<string>()
  let restoringScroll: { screenId: string; x: number; y: number } | undefined
  let renderingScreen = false
  let invocationDepth = 0
  const historyLimit = 64
  const send = (message: Record<string, unknown>) => targetWindow.parent?.postMessage({ ...message, previewInstanceId: options.previewInstanceId }, "*")
  const syncHistoryDebug = () => { root.dataset.prototypeHistorySize = String(history.length) }
  const requestRoot = (kind: "screen" | "overlay", id: string) => send({ type: DESIGN_PROTOTYPE_MESSAGE_TYPES.requestRoot, kind, id })
  const nearestNode = (event: Event, eventName?: string): string | undefined => {
    if (!(event.target instanceof Element)) return undefined
    let fallback: string | undefined
    for (let element: Element | null = event.target; element; element = element.parentElement) {
      const nodeId = (element as HTMLElement).dataset.designNode
      if (!nodeId) continue
      fallback ??= nodeId
      if (eventName && triggers.some((trigger) => trigger.sourceNodeId === nodeId && trigger.event === eventName)) return nodeId
    }
    return fallback
  }
  const stateValue = (key: string, scope?: "screen" | "flow" | "global"): unknown => {
    if (scope === "screen") return state.screen[state.screenId]?.[key]
    if (scope === "flow") return state.flow[key]
    if (scope === "global") return state.global[key]
    return state.screen[state.screenId]?.[key] ?? state.flow[key] ?? state.global[key]
  }
  const setState = (key: string, value: unknown, scope: "screen" | "flow" | "global" = "screen") => {
    if (scope === "screen") (state.screen[state.screenId] ??= {})[key] = value
    else state[scope][key] = value
    applyBindings()
  }
  const applyBindings = () => {
    for (const binding of manifest.stateBindings) {
      const value = stateValue(binding.stateKey, binding.scope)
      const elements = document.querySelectorAll<HTMLElement>(`[data-design-node="${CSS.escape(binding.nodeId)}"]`)
      for (const element of elements) {
        if (binding.property === "text" && value !== undefined) element.textContent = String(binding.valueMap?.[String(value)] ?? value)
        else if (binding.property === "visible") element.hidden = value === false
        else if (binding.property === "checked") (element as HTMLInputElement).checked = Boolean(value)
        else if (binding.property === "selected") element.setAttribute("aria-selected", String(Boolean(value)))
        else if (binding.property === "variant" && value !== undefined) element.dataset.prototypeVariant = String(binding.valueMap?.[String(value)] ?? value)
      }
    }
    applyControlState()
  }
  const controlKey = (element: HTMLElement): string | undefined => element.dataset.designNode ?? undefined
  const controlValue = (element: HTMLElement): string | boolean | undefined => {
    if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) return element.checked
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return element.value
    return undefined
  }
  const applyControlState = () => {
    const values = state.controls[state.screenId] ?? {}
    for (const element of document.querySelectorAll<HTMLElement>("[data-design-node]")) {
      const key = controlKey(element)
      if (!key || values[key] === undefined) continue
      const value = values[key]
      if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) element.checked = value === true
      else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) element.value = String(value)
    }
  }
  const rememberControlState = (event: Event) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const element = target.closest<HTMLElement>("[data-design-node]")
    if (!element) return
    const key = controlKey(element)
    const value = controlValue(element)
    if (!key || value === undefined) return
    ;(state.controls[state.screenId] ??= {})[key] = value
    const stateKey = element.dataset.stateKey ?? element.dataset.prototypeStateKey
    if (stateKey) setState(stateKey, value)
  }
  const markInteractiveNodes = () => {
    const interactive = new Set(triggers.map((trigger) => trigger.sourceNodeId))
    for (const element of document.querySelectorAll<HTMLElement>("[data-design-node]")) {
      const behaviour = `${element.dataset.behaviour ?? element.dataset.prototypeBehaviour ?? element.dataset.control ?? ""}`.toLowerCase()
      if (interactive.has(element.dataset.designNode ?? "") || /(toggle|switch|checkbox|accordion|collapsible|tab)/.test(behaviour)) element.dataset.prototypeInteractive = "true"
    }
  }
  const anchorFor = (overlay: PrototypeOverlay): HTMLElement | null => {
    const binding = overlay.anchorBindings?.find((item) => item.screenId === state.screenId) ?? overlay.anchorBindings?.[0]
    return binding ? document.querySelector<HTMLElement>(`[data-design-node="${CSS.escape(binding.anchorNodeId)}"]`) : null
  }
  const positionOverlay = (element: HTMLElement, overlay: PrototypeOverlay) => {
    element.style.position = "absolute"
    element.style.maxWidth = "calc(100vw - 16px)"
    element.style.maxHeight = "calc(100vh - 16px)"
    if (overlay.placement === "center") {
      element.style.left = "50%"; element.style.top = "50%"; element.style.transform = "translate(-50%, -50%)"
      return
    }
    if (overlay.placement === "manual" && overlay.manualRect) {
      element.style.left = `${overlay.manualRect.x}px`
      element.style.top = `${overlay.manualRect.y}px`
      element.style.width = `${overlay.manualRect.width}px`
      element.style.height = `${overlay.manualRect.height}px`
      element.style.transform = ""
      return
    }
    const anchor = anchorFor(overlay)
    const rect = anchor?.getBoundingClientRect()
    if (!rect) { element.style.left = "50%"; element.style.top = "50%"; element.style.transform = "translate(-50%, -50%)"; return }
    element.style.transform = ""
    const gap = 8
    const width = Math.min(element.offsetWidth, Math.max(0, targetWindow.innerWidth - 16))
    const height = Math.min(element.offsetHeight, Math.max(0, targetWindow.innerHeight - 16))
    const requested = overlay.placement === "anchor" ? "bottom" : overlay.placement
    let placement = requested
    if (requested === "bottom" && rect.bottom + height + gap > targetWindow.innerHeight && rect.top - height - gap >= 0) placement = "top"
    else if (requested === "top" && rect.top - height - gap < 0 && rect.bottom + height + gap <= targetWindow.innerHeight) placement = "bottom"
    else if (requested === "right" && rect.right + width + gap > targetWindow.innerWidth && rect.left - width - gap >= 0) placement = "left"
    else if (requested === "left" && rect.left - width - gap < 0 && rect.right + width + gap <= targetWindow.innerWidth) placement = "right"
    if (placement === "top") { element.style.left = `${Math.min(Math.max(8, rect.left), Math.max(8, targetWindow.innerWidth - width - 8))}px`; element.style.top = `${Math.max(8, rect.top - height - gap)}px` }
    else if (placement === "left") { element.style.left = `${Math.max(8, rect.left - width - gap)}px`; element.style.top = `${Math.min(Math.max(8, rect.top), Math.max(8, targetWindow.innerHeight - height - 8))}px` }
    else if (placement === "right") { element.style.left = `${Math.min(Math.max(8, rect.right + gap), Math.max(8, targetWindow.innerWidth - width - 8))}px`; element.style.top = `${Math.min(Math.max(8, rect.top), Math.max(8, targetWindow.innerHeight - height - 8))}px` }
    else { element.style.left = `${Math.min(Math.max(8, rect.left), Math.max(8, targetWindow.innerWidth - width - 8))}px`; element.style.top = `${Math.min(Math.max(8, rect.bottom + gap), Math.max(8, targetWindow.innerHeight - height - 8))}px` }
  }
  const closeOverlay = (overlayId?: string) => {
    const index = overlayId ? state.overlays.lastIndexOf(overlayId) : state.overlays.length - 1
    if (index < 0) return
    const id = state.overlays[index]
    state.overlays.splice(index, 1)
    overlayHost.querySelector(`[data-prototype-overlay="${CSS.escape(id)}"]`)?.remove()
  }
  const openOverlay = (overlayId: string, placement?: PrototypeOverlay["placement"]) => {
    const overlay = overlayById.get(overlayId)
    const artifact = overlays[overlayId]
    if (!overlay || !artifact) { pendingOverlayIds.add(overlayId); requestRoot("overlay", overlayId); return }
    if (state.overlays.includes(overlayId)) {
      closeOverlay(overlayId)
      return
    }
    if (state.overlays.length >= 8) closeOverlay()
    const wrapper = document.createElement("div")
    wrapper.dataset.prototypeOverlay = overlayId
    if (overlay.ownerOverlayId) wrapper.dataset.ownerOverlay = overlay.ownerOverlayId
    wrapper.style.zIndex = String(100 + state.overlays.length)
    wrapper.style.position = "fixed"
    wrapper.style.inset = "0"
    wrapper.style.pointerEvents = "none"
    wrapper.className = `prototype-overlay prototype-overlay-${overlay.kind}`
    if (overlay.backdrop) {
      const backdrop = document.createElement("button")
      backdrop.type = "button"; backdrop.className = "prototype-overlay-backdrop"; backdrop.setAttribute("aria-label", "关闭浮层")
      backdrop.style.pointerEvents = "auto"
      if (overlay.dismiss.includes("backdrop")) backdrop.addEventListener("click", () => closeOverlay(overlayId))
      wrapper.appendChild(backdrop)
    }
    const panel = document.createElement("div")
    panel.className = "prototype-overlay-panel"
    panel.style.pointerEvents = "auto"
    panel.innerHTML = sanitizeFragment(artifact.html)
    wrapper.appendChild(panel)
    overlayHost.appendChild(wrapper)
    markInteractiveNodes()
    positionOverlay(panel, { ...overlay, ...(placement ? { placement } : {}) })
    state.overlays.push(overlayId)
  }
  const renderScreen = (target: string, addHistory: boolean) => {
    if (!screenById.has(target)) { requestRoot("screen", target); return }
    if (addHistory && state.screenId) {
      history.push({ screenId: state.screenId, scroll: state.scroll[state.screenId] ?? { x: 0, y: 0 }, overlays: [...state.overlays] })
      if (history.length > historyLimit) history.shift()
      syncHistoryDebug()
    }
    for (const overlayId of [...state.overlays]) closeOverlay(overlayId)
    state.screenId = target
    const artifact = screens[target]
    if (!artifact) { pendingScreenId = target; requestRoot("screen", target); return }
    const saved = state.scroll[target] ?? { x: 0, y: 0 }
    restoringScroll = { screenId: target, x: saved.x, y: saved.y }
    renderingScreen = true
    screenHost.innerHTML = sanitizeFragment(artifact.html)
    screenHost.dataset.currentScreen = target
    screenHost.scrollLeft = saved.x
    screenHost.scrollTop = saved.y
    renderingScreen = false
    applyBindings()
    markInteractiveNodes()
    pendingScreenId = undefined
    send({ type: DESIGN_PROTOTYPE_MESSAGE_TYPES.ready, revision, flowId: state.flowId, screenId: target })
  }
  const navigate = (target: string) => renderScreen(target, true)
  const switchFlow = (flowId: string) => {
    state.flowId = flowId
    history.length = 0
    syncHistoryDebug()
    for (const overlayId of [...state.overlays]) closeOverlay(overlayId)
    state.flow = {}
    state.screen = {}
    state.controls = {}
    state.scroll = {}
    renderScreen(flow()?.startScreenId ?? manifest.screens[0]?.id ?? "", false)
  }
  const runAction = (action: PrototypeAction) => {
    if (action.type === "navigate") navigate(action.targetScreenId)
    else if (action.type === "back") {
      const previous = history.pop()
      if (!previous) return
      syncHistoryDebug()
      for (const overlayId of [...state.overlays]) closeOverlay(overlayId)
      state.scroll[previous.screenId] = previous.scroll
      renderScreen(previous.screenId, false)
    } else if (action.type === "reset") {
      history.length = 0
      syncHistoryDebug()
      for (const overlayId of [...state.overlays]) closeOverlay(overlayId)
      state.flow = {}; state.global = {}; state.screen = {}; state.controls = {}; state.scroll = {}
      renderScreen(flow()?.startScreenId ?? manifest.screens[0]?.id ?? "", false)
    }
    else if (action.type === "open-overlay") openOverlay(action.overlayId, action.placement)
    else if (action.type === "swap-overlay") { closeOverlay(); openOverlay(action.overlayId) }
    else if (action.type === "toggle-dropdown") { if (state.overlays.includes(action.overlayId)) closeOverlay(action.overlayId); else openOverlay(action.overlayId, "anchor") }
    else if (action.type === "close-overlay") closeOverlay(action.overlayId)
    else if (action.type === "set-state") setState(action.stateKey, action.value, action.scope)
    else if (action.type === "set-text") document.querySelectorAll<HTMLElement>(`[data-design-node="${CSS.escape(action.nodeId)}"]`).forEach((element) => { element.textContent = action.value })
    else if (action.type === "select-option") { if (action.stateKey) setState(action.stateKey, action.value); if (action.textNodeId) document.querySelectorAll<HTMLElement>(`[data-design-node="${CSS.escape(action.textNodeId)}"]`).forEach((element) => { element.textContent = String(action.value) }); closeOverlay() }
    else if (action.type === "scroll-to") { if (action.nodeId) document.querySelector<HTMLElement>(`[data-design-node="${CSS.escape(action.nodeId)}"]`)?.scrollIntoView({ block: "center" }); else screenHost.scrollTo(action.x ?? 0, action.y ?? 0) }
  }
  const triggerFor = (nodeId: string, event: string, key?: string): PrototypeTrigger[] => triggers.filter((trigger) => trigger.sourceNodeId === nodeId && trigger.event === event && (!trigger.key || trigger.key === key))
  const invokeTrigger = (trigger: PrototypeTrigger, nodeId: string) => {
    if (invocationDepth >= 8) {
      send({ type: DESIGN_PROTOTYPE_MESSAGE_TYPES.error, code: "prototype-loop-guard", message: "检测到重复原型动作，已停止继续执行" })
      return
    }
    if (trigger.condition && stateValue(trigger.condition.stateKey) !== trigger.condition.equals) return
    invocationDepth += 1
    try {
      send({ type: DESIGN_PROTOTYPE_MESSAGE_TYPES.event, screenId: state.screenId, sourceNodeId: nodeId, actionType: trigger.actions[0]?.type ?? "" })
      trigger.actions.forEach(runAction)
    } finally {
      invocationDepth -= 1
    }
  }
  const convenienceToggle = (element: HTMLElement) => {
    const behavior = `${element.dataset.behaviour ?? element.dataset.prototypeBehaviour ?? element.dataset.control ?? ""}`.toLowerCase()
    if (!/(toggle|switch|checkbox|accordion|collapsible|tab)/.test(behavior)) return
    const stateKey = element.dataset.stateKey ?? element.dataset.prototypeStateKey ?? element.dataset.designNode ?? "enabled"
    const value = element.dataset.value ?? (/(tab)/.test(behavior) ? element.textContent?.trim() ?? "selected" : !stateValue(stateKey))
    setState(stateKey, value)
  }
  root.addEventListener("click", (event) => {
    const nodeId = nearestNode(event, "click")
    if (!nodeId) return
    const element = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-design-node]") : null
    const explicit = triggerFor(nodeId, "click")
    if (explicit.length) explicit.forEach((trigger) => invokeTrigger(trigger, nodeId))
    else if (element) convenienceToggle(element)
  })
  root.addEventListener("pointerdown", (event) => {
    const nodeId = nearestNode(event, "pointerdown")
    if (nodeId) triggerFor(nodeId, "pointerdown").forEach((trigger) => invokeTrigger(trigger, nodeId))
  })
  root.addEventListener("mouseover", (event) => { const nodeId = nearestNode(event, "hover"); if (nodeId) triggerFor(nodeId, "hover").forEach((trigger) => invokeTrigger(trigger, nodeId)) })
  root.addEventListener("focusin", (event) => { const nodeId = nearestNode(event, "focus"); if (nodeId) triggerFor(nodeId, "focus").forEach((trigger) => invokeTrigger(trigger, nodeId)) })
  root.addEventListener("input", rememberControlState)
  root.addEventListener("change", (event) => { rememberControlState(event); const nodeId = nearestNode(event, "change"); if (nodeId) triggerFor(nodeId, "change").forEach((trigger) => invokeTrigger(trigger, nodeId)) })
  root.addEventListener("keydown", (event) => { const nodeId = nearestNode(event, "keydown"); if (nodeId) triggerFor(nodeId, "keydown", (event as KeyboardEvent).key).forEach((trigger) => invokeTrigger(trigger, nodeId)) })
  root.addEventListener("click", (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const link = target.closest<HTMLAnchorElement>("a[href]")
    if (link && !link.getAttribute("href")?.startsWith("#")) event.preventDefault()
  }, true)
  root.addEventListener("submit", (event) => event.preventDefault(), true)
  root.addEventListener("error", (event) => {
    const target = event.target
    if (target instanceof HTMLImageElement && target.src.startsWith("blob:"))
      send({ type: DESIGN_PROTOTYPE_MESSAGE_TYPES.error, code: "preview-asset-load", message: "Blob 图片资源加载失败，正在切换为内联资源" })
  }, true)
  targetWindow.open = (() => null) as typeof targetWindow.open
  screenHost.addEventListener("scroll", () => {
    if (renderingScreen) return
    const expected = restoringScroll
    if (expected && expected.screenId === state.screenId && screenHost.scrollLeft === expected.x && screenHost.scrollTop === expected.y) {
      restoringScroll = undefined
      return
    }
    restoringScroll = undefined
    state.scroll[state.screenId] = { x: screenHost.scrollLeft, y: screenHost.scrollTop }
  }, { passive: true })
  overlayHost.addEventListener("click", (event) => {
    const target = event.target
    for (const overlayId of [...state.overlays].reverse()) {
      const overlay = overlayById.get(overlayId)
      const wrapper = overlayHost.querySelector<HTMLElement>(`[data-prototype-overlay="${CSS.escape(overlayId)}"]`)
      const panel = wrapper?.querySelector<HTMLElement>(".prototype-overlay-panel")
      const anchor = overlay?.anchorBindings?.some((binding) => document.querySelector<HTMLElement>(`[data-design-node="${CSS.escape(binding.anchorNodeId)}"]`)?.contains(target as Node))
      const option = target instanceof Element && Boolean(target.closest("[data-prototype-option]"))
      if (overlay?.dismiss.includes("outside") && panel && target instanceof Node && !panel.contains(target) && !anchor && !option) {
        closeOverlay(overlayId)
        break
      }
      if (panel && target instanceof Node && panel.contains(target)) break
    }
  })
  const dismissOutsideOverlay = (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Node) || overlayHost.contains(target)) return
    for (const overlayId of [...state.overlays].reverse()) {
      const overlay = overlayById.get(overlayId)
      if (!overlay?.dismiss.includes("outside")) continue
      const anchor = overlay.anchorBindings?.some((binding) => document.querySelector<HTMLElement>(`[data-design-node="${CSS.escape(binding.anchorNodeId)}"]`)?.contains(target))
      if (!anchor) {
        closeOverlay(overlayId)
        break
      }
    }
  }
  document.addEventListener("click", dismissOutsideOverlay, true)
  targetWindow.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      const top = state.overlays.at(-1)
      if (top && overlayById.get(top)?.dismiss.includes("escape")) closeOverlay(top)
      else send({ type: DESIGN_PROTOTYPE_MESSAGE_TYPES.escape })
      return
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    if (state.overlays.length) return
    const target = event.target
    if (target instanceof Element && target.matches("input,textarea,select,[contenteditable=\"true\"]")) return
    const index = manifest.screens.findIndex((screen) => screen.id === state.screenId)
    const next = manifest.screens[index + (event.key === "ArrowRight" ? 1 : -1)]
    if (!next) return
    event.preventDefault()
    renderScreen(next.id, false)
  })
  targetWindow.addEventListener("resize", () => state.overlays.forEach((id) => { const overlay = overlayById.get(id); const element = overlayHost.querySelector<HTMLElement>(`[data-prototype-overlay="${CSS.escape(id)}"] .prototype-overlay-panel`); if (overlay && element) positionOverlay(element, overlay) }))
  screenHost.addEventListener("scroll", () => state.overlays.forEach((id) => { const overlay = overlayById.get(id); const element = overlayHost.querySelector<HTMLElement>(`[data-prototype-overlay="${CSS.escape(id)}"] .prototype-overlay-panel`); if (overlay && element) positionOverlay(element, overlay) }), { passive: true })
  overlayHost.addEventListener("scroll", () => state.overlays.forEach((id) => { const overlay = overlayById.get(id); const element = overlayHost.querySelector<HTMLElement>(`[data-prototype-overlay="${CSS.escape(id)}"] .prototype-overlay-panel`); if (overlay && element) positionOverlay(element, overlay) }), { passive: true })
  targetWindow.addEventListener("message", (event) => {
    if (event.source !== targetWindow.parent) return
    if (event.data?.previewInstanceId !== options.previewInstanceId) return
    if (!isDesignPrototypeMessage(event.data)) return
    const message = event.data as DesignPrototypeMessage
    if (message.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.command) {
      if (message.command === "back") runAction({ type: "back" })
      else if (message.command === "reset") runAction({ type: "reset" })
      else if (message.command === "set-flow" && message.flowId) switchFlow(message.flowId)
      else if (message.command === "select-screen" && message.screenId && screenById.has(message.screenId)) renderScreen(message.screenId, false)
      else if (message.command === "set-scroll") screenHost.scrollTo(message.x ?? 0, message.y ?? 0)
      else if (message.command === "set-hotspots") { state.hotspots = Boolean(message.enabled); root.classList.toggle("prototype-hotspots", state.hotspots) }
      else if (message.command === "set-zoom" && typeof message.zoom === "number") { state.zoom = message.zoom; root.style.transformOrigin = "top left"; root.style.transform = `scale(${message.zoom})` }
    } else if (message.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.mountScreen && message.screen) { screens[message.screen.screenId] = { ...message.screen, html: sanitizeFragment(message.screen.html) }; if (message.screen.screenId === pendingScreenId) renderScreen(message.screen.screenId, false) }
    else if (message.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.mountScreen && message.overlay) { overlays[message.overlay.overlayId] = { ...message.overlay, html: sanitizeFragment(message.overlay.html) }; if (pendingOverlayIds.delete(message.overlay.overlayId)) openOverlay(message.overlay.overlayId) }
    else if (message.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.updateArtifact && message.manifest && message.screensById && message.overlaysById) {
      manifest = message.manifest
      triggers = manifest.triggers
      screenById = new Map(manifest.screens.map((screen) => [screen.id, screen]))
      overlayById = new Map(manifest.overlays.map((overlay) => [overlay.id, overlay]))
      revision = message.revision ?? revision
      for (const key of Object.keys(screens)) delete screens[key]
      for (const key of Object.keys(overlays)) delete overlays[key]
      Object.assign(screens, message.screensById)
      Object.assign(overlays, message.overlaysById)
      const shell = document.querySelector<HTMLElement>("#design-preview-shell-css")
      if (shell && typeof message.shellCss === "string") shell.textContent = message.shellCss
      const current = screens[state.screenId]
      if (current) {
        const saved = state.scroll[state.screenId] ?? { x: 0, y: 0 }
        restoringScroll = { screenId: state.screenId, x: saved.x, y: saved.y }
        renderingScreen = true
        screenHost.innerHTML = sanitizeFragment(current.html)
        screenHost.scrollTo(saved.x, saved.y)
        renderingScreen = false
        applyBindings()
        markInteractiveNodes()
      }
      for (const overlayId of state.overlays) {
        const panel = overlayHost.querySelector<HTMLElement>(`[data-prototype-overlay="${CSS.escape(overlayId)}"] .prototype-overlay-panel`)
        const nextOverlay = overlays[overlayId]
        if (panel && nextOverlay) {
          panel.innerHTML = sanitizeFragment(nextOverlay.html)
          markInteractiveNodes()
        }
      }
      applyBindings()
      state.overlays.forEach((id) => {
        const overlay = overlayById.get(id)
        const element = overlayHost.querySelector<HTMLElement>(`[data-prototype-overlay="${CSS.escape(id)}"] .prototype-overlay-panel`)
        if (overlay && element) positionOverlay(element, overlay)
      })
    }
  })
  syncHistoryDebug()
  navigate(flow()?.startScreenId ?? manifest.screens[0]?.id ?? "")
}
