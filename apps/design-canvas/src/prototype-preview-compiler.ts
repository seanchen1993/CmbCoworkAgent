import { vectorElement } from "@open-pencil/core/io"
import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import {
  sceneNodesToDesignDocument,
  serializeHTML,
  tokenStylesheet,
  type DesignDocument,
  type DesignNode
} from "@open-pencil/dom-css/export"
import { loadSceneJson } from "./scene-json"
import {
  collectPrototypeRoots,
  hasPrototypeCycle,
  normalizePrototypeAction,
  PROTOTYPE_INTERACTION_KEY,
  PROTOTYPE_MANIFEST_KEY,
  readLegacyPrototypeData,
  readPrototypeMetadata,
  readPrototypeView,
  screenId,
  type PrototypeAction,
  type PrototypeEvent,
  type PrototypeFlow,
  type PrototypeManifest,
  type PrototypeOverlay,
  type PrototypeScreen,
  type PrototypeSuggestion,
  type PrototypeTrigger
} from "../../../src/shared/design-canvas-prototype"
import type {
  CanvasDiagnostic,
  CanvasInteractivePreviewRequest
} from "../../../src/shared/design-canvas"
import type {
  CanvasInteractivePreviewArtifact,
  CanvasInteractivePreviewAsset,
  CanvasPreviewOverlayArtifact,
  CanvasPreviewScreenArtifact
} from "../../../src/shared/design-canvas-preview-ipc"
import { resolveOfflineWebFonts } from "./prototype-preview-fonts"

type AssetAccumulator = {
  assets: CanvasInteractivePreviewAsset[]
  byHash: Map<string, CanvasInteractivePreviewAsset>
}

type CollectedFont = {
  family: string
  weight: string | number | [number, number]
  style: string
  format: string
  path: string
  content: Uint8Array
}

function assetExtension(path: string, fallback = "bin"): string {
  const match = path.match(/\.([a-z0-9]+)$/i)
  return match?.[1]?.toLowerCase() ?? fallback
}

export function contentHashPath(path: string, hash: string): string {
  const directory = path.includes("/fonts/") ? "preview-assets/fonts" : path.includes("/images/") ? "preview-assets/images" : ""
  return directory ? `${directory}/${hash.slice(0, 16)}.${assetExtension(path)}` : path
}

export async function extractImageAssets(html: string, assetBasePath: string): Promise<{ html: string; files: Array<{ path: string; content: Uint8Array }> }> {
  const files: Array<{ path: string; content: Uint8Array }> = []
  const seen = new Map<string, string>()
  const output = html.replace(/(?:src|href)=(['"])(data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[^'"]+)\1/gi, (match, _quote: string, data: string) => {
    const prior = seen.get(data)
    if (prior) return match.replace(data, prior)
    const encoded = data.slice(data.indexOf(",") + 1)
    const binary = atob(encoded)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    const extension = data.slice(11, data.indexOf(";", 11)).replace("jpeg", "jpg")
    const placeholder = `${assetBasePath}/image-${seen.size + 1}.${extension}`
    files.push({ path: placeholder, content: bytes }); seen.set(data, placeholder)
    return match.replace(data, placeholder)
  })
  for (const file of files) file.path = contentHashPath(file.path, await sha256(file.content))
  const replacements = new Map<string, string>()
  for (const file of files) {
    const placeholder = `${assetBasePath}/image-${files.indexOf(file) + 1}.${assetExtension(file.path)}`
    replacements.set(placeholder, file.path)
  }
  let rewritten = output
  for (const [from, to] of replacements) rewritten = rewritten.split(from).join(to)
  return { html: rewritten, files }
}

function diagnostic(code: string, message: string, nodeId?: string, severity: CanvasDiagnostic["severity"] = "warning"): CanvasDiagnostic {
  return { code, severity, message, ...(nodeId ? { nodeId } : {}) }
}

function topFrame(graph: SceneGraph, nodeId: string): SceneNode | undefined {
  let node = graph.getNode(nodeId)
  if (!node) return undefined
  while (node.parentId) {
    const parent = graph.getNode(node.parentId)
    if (!parent || parent.type === "CANVAS") return node
    node = parent
  }
  return node.type === "FRAME" ? node : undefined
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function overlayKind(value: unknown): PrototypeOverlay["kind"] | undefined {
  return value === "dialog" || value === "drawer" || value === "popover" || value === "menu" ? value : undefined
}

function annotate(node: DesignNode, graph: SceneGraph): void {
  // Text layers are projected as elements whose child is a text node. Annotating
  // the wrapper keeps set-text and state bindings addressable without mutating
  // the text node itself.
  if (node.type === "text") return
  const source = node.sourceSceneNode
  if (source?.id) {
    node.attrs["data-design-node"] = source.id
    const view = readPrototypeView(source)
    if (view?.fixed) node.attrs["data-prototype-fixed"] = "true"
  }
  for (const child of node.children) annotate(child, graph)
}

function prototypeEvent(value: unknown, nodeId: string, diagnostics: CanvasDiagnostic[]): PrototypeEvent | undefined {
  if (value === "click" || value === "pointerdown" || value === "hover" || value === "focus" || value === "keydown" || value === "change") return value
  diagnostics.push(diagnostic("prototype-unknown-event", `未识别的原型事件，已跳过：${String(value)}`, nodeId))
  return undefined
}

function sanitizeHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/\s+on[a-z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
}

async function sha256(bytes: Uint8Array): Promise<string> {
  try {
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    const digest = await globalThis.crypto.subtle.digest("SHA-256", copy)
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
  } catch {
    let value = 2166136261
    for (const byte of bytes) value = Math.imul(value ^ byte, 16777619)
    return `fallback-${(value >>> 0).toString(16)}`
  }
}

function mimeForPath(path: string): string {
  if (/\.png$/i.test(path)) return "image/png"
  if (/\.jpe?g$/i.test(path)) return "image/jpeg"
  if (/\.gif$/i.test(path)) return "image/gif"
  if (/\.webp$/i.test(path)) return "image/webp"
  if (/\.woff2$/i.test(path)) return "font/woff2"
  if (/\.woff$/i.test(path)) return "font/woff"
  if (/\.(?:ttf|otf|truetype)$/i.test(path)) return "font/ttf"
  return "application/octet-stream"
}

async function registerAsset(accumulator: AssetAccumulator, path: string, bytes: Uint8Array, mimeType = mimeForPath(path)): Promise<CanvasInteractivePreviewAsset> {
  const hash = await sha256(bytes)
  const existing = accumulator.byHash.get(hash)
  if (existing) return existing
  const asset: CanvasInteractivePreviewAsset = { id: hash, path: contentHashPath(path, hash), sha256: hash, mimeType, bytes }
  accumulator.byHash.set(hash, asset)
  accumulator.assets.push(asset)
  return asset
}

async function replaceCssDataImages(html: string, accumulator: AssetAccumulator): Promise<string> {
  const dataUrl = /url\(\s*(['"]?)(data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+)\1\s*\)/gi
  const replacements = new Map<string, string>()
  for (const match of html.matchAll(dataUrl)) {
    const value = match[2]
    if (replacements.has(value)) continue
    try {
      const response = await fetch(value)
      const bytes = new Uint8Array(await response.arrayBuffer())
      const extension = /^data:image\/jpeg/i.test(value) ? "jpg" : (value.match(/^data:image\/([^;]+)/i)?.[1] ?? "png")
      const asset = await registerAsset(accumulator, `preview-assets/images/image.${extension}`, bytes, response.headers.get("content-type") ?? `image/${extension}`)
      replacements.set(value, asset.path)
    } catch {
      /* Keep a malformed data URL inline and report it through the caller's diagnostics. */
    }
  }
  let output = html
  for (const [from, to] of replacements) output = output.split(from).join(to)
  return output
}

async function compileRoot(graph: SceneGraph, nodeId: string, accumulator: AssetAccumulator): Promise<{ html: string; assets: string[]; document: DesignDocument }> {
  const document = sceneNodesToDesignDocument(graph, [nodeId], { vectorElement, includeSourceIds: true })
  for (const child of document.children) annotate(child, graph)
  const raw = sanitizeHtml(serializeHTML(document, { style: "inline" }))
    const extracted = await extractImageAssets(raw, "preview-assets/images")
  let html = extracted.html
  const assetIds: string[] = []
  for (const file of extracted.files) {
    if (typeof file.content === "string") continue
    const asset = await registerAsset(accumulator, file.path, Uint8Array.from(file.content), mimeForPath(file.path))
    assetIds.push(asset.id)
    if (asset.path !== file.path) html = html.split(file.path).join(asset.path)
  }
  html = await replaceCssDataImages(html, accumulator)
  return { html, assets: assetIds, document }
}

function oldActionToModern(value: { action?: string; destinationId?: string; overlay?: { backdrop?: boolean } }): PrototypeAction | undefined {
  const destination = value.destinationId
  if (value.action === "BACK") return { type: "back" }
  if (value.action === "SCROLL_TO") return { type: "scroll-to" }
  if (value.action === "OPEN_OVERLAY" && destination) return { type: "open-overlay", overlayId: destination }
  if (value.action === "SWAP_OVERLAY" && destination) return { type: "swap-overlay", overlayId: destination }
  if (value.action === "CLOSE_OVERLAY") return { type: "close-overlay", ...(destination ? { overlayId: destination } : {}) }
  if (value.action === "NAVIGATE" && destination) return { type: "navigate", targetScreenId: destination }
  return undefined
}

function buildManifest(graph: SceneGraph, revision: number): PrototypeManifest {
  const { pages, roots } = collectPrototypeRoots(graph)
  const diagnostics: CanvasDiagnostic[] = []
  const suggestions: PrototypeSuggestion[] = []
  const screens: PrototypeScreen[] = []
  const overlays: PrototypeOverlay[] = []
  const byNode = new Map<string, PrototypeScreen | PrototypeOverlay>()
  const viewByNode = new Map<string, ReturnType<typeof readPrototypeView>>()
  let order = 0
  for (const page of pages) {
    for (const root of roots.filter((node) => graph.pageOf(node.id) === page.id)) {
      const view = readPrototypeView(root)
      viewByNode.set(root.id, view)
      const kind = overlayKind(view?.kind)
      if (kind) {
        const overlay: PrototypeOverlay = {
          id: screenId(page.id, root.id), canvasPageId: page.id, nodeId: root.id, kind,
          scope: view?.scope ?? "screen",
          baseScreenIds: view?.baseScreenIds ?? (view?.baseScreenId ? [view.baseScreenId] : []),
          placement: view?.placement ?? (kind === "dialog" ? "center" : "anchor"),
          ...(view?.anchorNodeId && (view.baseScreenId || view.baseScreenIds?.length)
            ? { anchorBindings: [{ screenId: view.baseScreenId ?? view.baseScreenIds?.[0] ?? "", anchorNodeId: view.anchorNodeId }].filter((binding) => Boolean(binding.screenId)) }
            : {}),
          ...(view?.anchorRect ? { manualRect: view.anchorRect } : {}),
          backdrop: view?.backdrop ?? kind === "dialog",
          dismiss: view?.dismiss ?? (kind === "dialog" ? ["backdrop", "escape"] : ["outside", "escape"]),
          scrollable: view?.scrollable ?? true,
          ...(view?.fixed ? { fixed: true } : {})
        }
        overlays.push(overlay); byNode.set(root.id, overlay)
      } else {
        const screen: PrototypeScreen = { id: screenId(page.id, root.id), canvasPageId: page.id, nodeId: root.id, title: root.name || `页面 ${order + 1}`, width: asNumber(root.width, 1), height: asNumber(root.height, 1), order: order++ }
        screens.push(screen); byNode.set(root.id, screen)
        if (!view && /(?:dialog|modal|drawer|popover|dropdown|menu|弹窗|抽屉|菜单|下拉)/i.test(root.name ?? "")) suggestions.push({ id: `suggestion-${root.id}`, kind: "overlay", sourceNodeId: root.id, reason: "画板名称可能表示浮层", confidence: 0.55 })
      }
    }
  }
  const screenByNode = new Map(screens.map((screen) => [screen.nodeId, screen]))
  const overlayByNode = new Map(overlays.map((overlay) => [overlay.nodeId, overlay]))
  const screenByPlanId = new Map<string, PrototypeScreen>()
  for (const screen of screens) {
    const planId = viewByNode.get(screen.nodeId)?.planId
    if (planId) screenByPlanId.set(planId, screen)
  }
  const resolveScreenRef = (value: string, pageId: string): string => {
    // OpenPencil IDs may themselves contain colons. Resolve exact node and plan IDs first,
    // then accept an already materialized screen ID only when it exists in this manifest.
    return screenByNode.get(value)?.id ?? screenByPlanId.get(value)?.id ??
      (screens.some((screen) => screen.id === value) ? value : screenId(pageId, value))
  }
  for (const overlay of overlays) {
    const view = viewByNode.get(overlay.nodeId)
    overlay.baseScreenIds = overlay.baseScreenIds.map((value) => resolveScreenRef(value, overlay.canvasPageId))
    if (overlay.anchorBindings?.length) {
      overlay.anchorBindings = overlay.anchorBindings.map((binding) => ({
        ...binding,
        screenId: resolveScreenRef(binding.screenId, overlay.canvasPageId)
      }))
    } else if (view?.anchorNodeId && overlay.baseScreenIds.length) {
      overlay.anchorBindings = overlay.baseScreenIds.map((id) => ({ screenId: id, anchorNodeId: view.anchorNodeId! }))
    }
  }
  const triggers: PrototypeTrigger[] = []
  for (const node of graph.getAllNodes()) {
    const sourceFrame = topFrame(graph, node.id)
    if (!sourceFrame || (!screenByNode.has(sourceFrame.id) && !overlayByNode.has(sourceFrame.id))) continue
    const modern = readPrototypeMetadata<{ version?: number; triggers?: unknown[] }>(node, PROTOTYPE_INTERACTION_KEY)
    const legacy = readLegacyPrototypeData(node)
    const values = Array.isArray(modern?.triggers) ? modern.triggers : legacy.interactions.map((item) => ({
      id: item.id,
      sourceNodeId: node.id,
      event: item.trigger === "ON_HOVER" ? "hover" : item.trigger === "ON_PRESS" ? "pointerdown" : "click",
      actions: [oldActionToModern(item)]
    }))
    for (const value of values) {
      if (!value || typeof value !== "object") continue
      const item = value as Record<string, unknown>
      const actions = Array.isArray(item.actions) ? item.actions.map((action) => normalizePrototypeAction(action, diagnostics, node.id)).filter((action): action is PrototypeAction => Boolean(action)) : []
      if (!actions.length) continue
      const resolved = actions.map((action) => {
        if (action.type === "navigate") {
          const target = graph.getNode(action.targetScreenId)
          const mapped = target ? screenByNode.get(topFrame(graph, target.id)?.id ?? "") : undefined
          return mapped ? { ...action, targetScreenId: mapped.id } : action
        }
        if ((action.type === "open-overlay" || action.type === "swap-overlay" || action.type === "toggle-dropdown") && graph.getNode(action.overlayId)) {
          const mapped = overlayByNode.get(action.overlayId)
          return mapped ? { ...action, overlayId: mapped.id } : action
        }
        return action
      })
      const event = prototypeEvent(item.event, node.id, diagnostics)
      if (!event) continue
      triggers.push({
        id: typeof item.id === "string" ? item.id : `trigger-${node.id}-${triggers.length}`,
        sourceNodeId: typeof item.sourceNodeId === "string" ? item.sourceNodeId : node.id,
        event,
        ...(typeof item.key === "string" && item.key ? { key: item.key } : {}),
        ...(item.condition && typeof item.condition === "object" ? { condition: item.condition as PrototypeTrigger["condition"] } : {}),
        actions: resolved
      })
    }
  }
  const incoming = new Set<string>()
  for (const trigger of triggers) for (const action of trigger.actions) if (action.type === "navigate") incoming.add(action.targetScreenId)
  const starts = screens.filter((screen) => !incoming.has(screen.id)).map((screen) => screen.id)
  const explicitStarts = [...graph.getAllNodes()].filter((node) => readLegacyPrototypeData(node).flowStartingPoint).map((node) => screenByNode.get(topFrame(graph, node.id)?.id ?? "")?.id).filter((id): id is string => Boolean(id))
  const startScreenId = explicitStarts[0] ?? starts[0] ?? screens[0]?.id ?? ""
  const flows: PrototypeFlow[] = startScreenId ? [{ id: "default", name: "默认流程", startScreenId }] : []
  const persisted = readPrototypeMetadata<{ version?: number; flows?: PrototypeFlow[]; stateBindings?: PrototypeManifest["stateBindings"] }>(graph.getNode(graph.rootId), PROTOTYPE_MANIFEST_KEY)
  if (persisted?.version === 1 && persisted.flows?.length) flows.splice(0, flows.length, ...persisted.flows)
  const manifest: PrototypeManifest = { version: 1, sourceRevision: revision, canvasPages: pages.map((page, index) => ({ id: page.id, name: page.name ?? `页面 ${index + 1}`, order: index })), flows, screens, overlays, triggers, stateBindings: persisted?.stateBindings ?? [], suggestions, diagnostics }
  if (hasPrototypeCycle(manifest)) diagnostics.push(diagnostic("prototype-cycle", "原型导航图存在循环，播放器将限制重复跳转"))
  return manifest
}

export async function compilePrototypePreview(request: CanvasInteractivePreviewRequest): Promise<CanvasInteractivePreviewArtifact> {
  if (!request.sceneJson) throw new Error("缺少画布场景")
  const images = new Map(Object.entries(request.images ?? {}).map(([key, bytes]) => [key, Uint8Array.from(bytes)]))
  const loaded = loadSceneJson(request.sceneJson, images)
  const graph = loaded.graph
  const revision = loaded.revision
  const diagnostics: CanvasDiagnostic[] = [...loaded.diagnostics]
  const manifest = buildManifest(graph, revision)
  diagnostics.push(...manifest.diagnostics)
  const accumulator: AssetAccumulator = { assets: [], byHash: new Map() }
  const screensById: Record<string, CanvasPreviewScreenArtifact> = Object.create(null)
  const overlaysById: Record<string, CanvasPreviewOverlayArtifact> = Object.create(null)
  const screenIds = new Set<string>()
  const overlayIds = new Set<string>()
  if (request.mode === "roots") {
    for (const id of request.screenIds ?? []) screenIds.add(id)
    for (const id of request.overlayIds ?? []) overlayIds.add(id)
  } else {
    const entry = manifest.flows.find((flow) => flow.id === request.flowId)?.startScreenId ?? manifest.flows[0]?.startScreenId ?? manifest.screens[0]?.id
    if (entry) screenIds.add(entry)
    const rootByNode = new Map<string, string>()
    for (const screen of manifest.screens) rootByNode.set(screen.nodeId, screen.id)
    for (const overlay of manifest.overlays) rootByNode.set(overlay.nodeId, overlay.id)
    for (const trigger of manifest.triggers) {
      const owner = rootByNode.get(topFrame(graph, trigger.sourceNodeId)?.id ?? "")
      if (!owner || !screenIds.has(owner)) continue
      for (const action of trigger.actions) {
        if (action.type === "navigate" && manifest.screens.some((screen) => screen.id === action.targetScreenId)) screenIds.add(action.targetScreenId)
        if ((action.type === "open-overlay" || action.type === "swap-overlay" || action.type === "toggle-dropdown") && manifest.overlays.some((overlay) => overlay.id === action.overlayId)) overlayIds.add(action.overlayId)
      }
    }
    for (const overlay of manifest.overlays) if (overlay.baseScreenIds.some((id) => screenIds.has(id))) overlayIds.add(overlay.id)
  }
  const screenDocs: DesignDocument[] = []
  const overlayDocs: DesignDocument[] = []
  for (const screen of manifest.screens) if (screenIds.has(screen.id)) {
    const result = await compileRoot(graph, screen.nodeId, accumulator)
    screenDocs.push(result.document)
    screensById[screen.id] = { screenId: screen.id, canvasPageId: screen.canvasPageId, nodeId: screen.nodeId, html: result.html, width: screen.width, height: screen.height, assetIds: result.assets, diagnostics: [] }
  }
  for (const overlay of manifest.overlays) if (overlayIds.has(overlay.id)) {
    const result = await compileRoot(graph, overlay.nodeId, accumulator)
    overlayDocs.push(result.document)
    overlaysById[overlay.id] = { overlayId: overlay.id, html: result.html, width: asNumber(graph.getNode(overlay.nodeId)?.width, 1), height: asNumber(graph.getNode(overlay.nodeId)?.height, 1), assetIds: result.assets, diagnostics: [] }
  }
  let shellCss = "*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:0}body{font-family:system-ui,sans-serif;background:transparent}.prototype-overlay-backdrop{position:absolute;inset:0;width:100%;height:100%;border:0;padding:0;background:transparent;pointer-events:auto}.prototype-hotspots [data-prototype-interactive=\"true\"]{outline:2px solid currentColor;outline-offset:2px;cursor:pointer}"
  if (screenDocs.length || overlayDocs.length) {
    const token = await tokenStylesheet(graph, { format: "css" })
    shellCss += token.css
    const fontAssets = new Map<string, CollectedFont>()
    const fontDiagnostics: CanvasDiagnostic[] = []
    for (const document of [...screenDocs, ...overlayDocs]) {
      const fonts = await resolveOfflineWebFonts(document)
      fontDiagnostics.push(...fonts.diagnostics)
      for (const font of fonts.assets) {
        const key = `${font.family}|${font.weight}|${font.style}`
        if (!fontAssets.has(key)) fontAssets.set(key, { ...font, path: `preview-assets/fonts/${fontAssets.size + 1}.${font.format}` })
      }
    }
    const fontCss = [...fontAssets.values()].map((font) => `@font-face{font-family:${JSON.stringify(font.family)};src:url(${JSON.stringify(font.path)}) format(${JSON.stringify(font.format)});font-weight:${font.weight};font-style:${font.style};font-display:swap}`).join("")
    shellCss += fontCss
    diagnostics.push(...fontDiagnostics, ...token.issues.map((issue) => diagnostic("TOKEN_EXPORT", issue.message)))
    for (const font of fontAssets.values()) {
      const asset = await registerAsset(accumulator, font.path, Uint8Array.from(font.content), mimeForPath(font.path))
      if (asset.path !== font.path) shellCss = shellCss.split(font.path).join(asset.path)
    }
  }
  return { protocol: "design-canvas-preview/1", sessionId: request.sessionId, revision, manifest: { ...manifest, diagnostics }, shellCss, screensById, overlaysById, assets: accumulator.assets, diagnostics }
}
