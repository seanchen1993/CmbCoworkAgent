import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import type {
  CanvasInteractivePreviewArtifact,
  CanvasPreviewOverlayArtifact,
  CanvasPreviewScreenArtifact
} from "../../../../shared/design-canvas-preview-ipc"
import {
  DESIGN_PROTOTYPE_MESSAGE_TYPES,
  isDesignPrototypeMessage,
  type DesignPrototypeMessage
} from "../../../../shared/design-canvas-preview-bridge"
import { DesignPreviewResources } from "../../lib/design-preview-resources"
import {
  buildVectorPreviewCsp,
  replaceAssetPaths,
  VECTOR_PREVIEW_IFRAME_SANDBOX
} from "../../lib/vector-preview-document"
import runtimeSource from "virtual:design-canvas-vector-preview-runtime"

type ZoomMode = "fit-screen" | "fit-width" | "100%"

export interface VectorPreviewPlayerProps {
  sessionId: string
  revision?: number
  running?: boolean
  fallbackPreview?: string | null
  onClose?: () => void
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
}

export function mergeArtifact(
  current: CanvasInteractivePreviewArtifact | null,
  next: CanvasInteractivePreviewArtifact
): CanvasInteractivePreviewArtifact {
  if (!current) return next
  const sameRevision = current.revision === next.revision
  const diagnostics = [...(sameRevision ? current.diagnostics : []), ...next.diagnostics]
  const diagnosticKeys = new Set<string>()
  return {
    ...next,
    manifest: next.manifest,
    shellCss: next.shellCss || (sameRevision ? current.shellCss : ""),
    screensById: sameRevision ? { ...current.screensById, ...next.screensById } : next.screensById,
    overlaysById: sameRevision ? { ...current.overlaysById, ...next.overlaysById } : next.overlaysById,
    assets: sameRevision ? [...current.assets, ...next.assets.filter((asset) => !current.assets.some((item) => item.sha256 === asset.sha256))] : next.assets,
    diagnostics: diagnostics.filter((item) => {
      const key = [item.code, item.nodeId ?? "", item.severity, item.message].join("|")
      if (diagnosticKeys.has(key)) return false
      diagnosticKeys.add(key)
      return true
    })
  }
}

type RewrittenArtifact = {
  shellCss: string
  screensById: Record<string, CanvasPreviewScreenArtifact>
  overlaysById: Record<string, CanvasPreviewOverlayArtifact>
}

type ScreenNavigationEntry = {
  screenId: string
  canvasPageId: string
  title: string
  width: number
  height: number
  order: number
}

export function VectorPreviewPlayer({
  sessionId,
  revision,
  running = false,
  fallbackPreview = null,
  onClose
}: VectorPreviewPlayerProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const resourcesRef = useRef<DesignPreviewResources | null>(null)
  const pathsRef = useRef(new Map<string, string>())
  const resourceModeRef = useRef<boolean | undefined>(undefined)
  const srcDocRef = useRef("")
  const iframeMountedRef = useRef(false)
  const instanceRef = useRef(crypto.randomUUID())
  const selectedRef = useRef<string | undefined>(undefined)
  const fragmentCache = useRef(new Map<string, CanvasPreviewScreenArtifact | CanvasPreviewOverlayArtifact>())
  const compileGeneration = useRef(0)
  const artifactRef = useRef<CanvasInteractivePreviewArtifact | null>(null)
  const [artifact, setArtifact] = useState<CanvasInteractivePreviewArtifact | null>(null)
  const [srcDoc, setSrcDoc] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(true)
  const [flowId, setFlowId] = useState("")
  const [selectedScreenId, setSelectedScreenId] = useState<string | undefined>()
  const [hotspots, setHotspots] = useState(false)
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit-screen")
  const [deviceFrame, setDeviceFrame] = useState(false)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [revisionBanner, setRevisionBanner] = useState(false)
  const [dataAssets, setDataAssets] = useState(true)
  const [viewport, setViewport] = useState({ width: 900, height: 700 })
  const flowIdRef = useRef(flowId)

  const disposeResources = useCallback(() => {
    resourcesRef.current?.dispose()
    resourcesRef.current = null
    pathsRef.current.clear()
    resourceModeRef.current = undefined
  }, [])

  const postCommand = useCallback((command: "back" | "reset" | "set-flow" | "select-screen" | "set-scroll" | "set-hotspots" | "set-zoom", extra: Record<string, unknown> = {}) => {
    iframeRef.current?.contentWindow?.postMessage({
      type: DESIGN_PROTOTYPE_MESSAGE_TYPES.command,
      previewInstanceId: instanceRef.current,
      command,
      ...extra
    }, "*")
  }, [])

  const rewriteArtifact = useCallback((value: CanvasInteractivePreviewArtifact): RewrittenArtifact => {
    const paths = pathsRef.current
    const screensById: Record<string, CanvasPreviewScreenArtifact> = Object.create(null)
    const overlaysById: Record<string, CanvasPreviewOverlayArtifact> = Object.create(null)
    for (const [id, screen] of Object.entries(value.screensById))
      screensById[id] = { ...screen, html: replaceAssetPaths(screen.html, paths) }
    for (const [id, overlay] of Object.entries(value.overlaysById))
      overlaysById[id] = { ...overlay, html: replaceAssetPaths(overlay.html, paths) }
    return { shellCss: replaceAssetPaths(value.shellCss, paths), screensById, overlaysById }
  }, [])

  const prepareResources = useCallback(async (value: CanvasInteractivePreviewArtifact, useDataAssets: boolean, reset = false) => {
    if (reset || !resourcesRef.current || resourceModeRef.current !== useDataAssets) {
      disposeResources()
      fragmentCache.current.clear()
      resourcesRef.current = new DesignPreviewResources()
      resourceModeRef.current = useDataAssets
    }
    const resources = resourcesRef.current
    if (!resources) throw new Error("预览资源池未初始化")
    for (const asset of value.assets) {
      const mode = useDataAssets || asset.mimeType.startsWith("font/") ? "data" : "blob"
      if (!pathsRef.current.has(asset.path))
        pathsRef.current.set(asset.path, await resources.registerBytes(asset.path, asset.bytes, asset.mimeType, { mode }))
    }
    return rewriteArtifact(value)
  }, [disposeResources, rewriteArtifact])

  const buildDocument = useCallback((value: CanvasInteractivePreviewArtifact, rewritten: RewrittenArtifact) => {
    const selected = rewritten.screensById[selectedRef.current ?? ""] ?? rewritten.screensById[value.manifest.flows[0]?.startScreenId ?? ""] ?? Object.values(rewritten.screensById)[0]
    const screenHtml = selected?.html ?? "<div data-design-preview-empty>暂无页面</div>"
    const nonce = crypto.randomUUID().replace(/-/g, "")
    const runtimeOptions = {
      manifest: value.manifest,
      previewInstanceId: instanceRef.current,
      revision: value.revision,
      screensById: rewritten.screensById,
      overlaysById: rewritten.overlaysById
    }
    const script = `${runtimeSource}\n(() => { const api = globalThis.DesignCanvasVectorPreviewRuntime; api.installVectorPreviewRuntime(window, ${escapeScriptJson(runtimeOptions)}); })();`
    const documentHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${buildVectorPreviewCsp(nonce)}"><style id="design-preview-shell-css" nonce="${nonce}">${rewritten.shellCss}</style></head><body><main data-design-preview-root><section data-design-screen-host>${screenHtml}</section><section data-design-overlay-host></section></main><script nonce="${nonce}">${script}</script></body></html>`
    resourcesRef.current?.checkDocument(documentHtml)
    return documentHtml
  }, [])

  const postFragment = useCallback((kind: "screen" | "overlay", fragment: CanvasPreviewScreenArtifact | CanvasPreviewOverlayArtifact) => {
    const contentWindow = iframeRef.current?.contentWindow
    if (!contentWindow) return
    const fragmentId = kind === "screen" ? (fragment as CanvasPreviewScreenArtifact).screenId : (fragment as CanvasPreviewOverlayArtifact).overlayId
    fragmentCache.current.set(`${kind}:${fragmentId}`, fragment)
    while (fragmentCache.current.size > 32) fragmentCache.current.delete(fragmentCache.current.keys().next().value as string)
    contentWindow.postMessage({
      type: DESIGN_PROTOTYPE_MESSAGE_TYPES.mountScreen,
      previewInstanceId: instanceRef.current,
      ...(kind === "screen" ? { screen: fragment } : { overlay: fragment })
    }, "*")
  }, [])

  const loadRoot = useCallback(async (kind: "screen" | "overlay", id: string) => {
    const cached = fragmentCache.current.get(`${kind}:${id}`)
    if (cached) { postFragment(kind, cached); return cached }
    const current = artifactRef.current
    let fragment = kind === "screen" ? current?.screensById[id] : current?.overlaysById[id]
    if (!fragment) {
      const result = await window.api.design.canvas.getInteractivePreview({
        sessionId,
        revision,
        mode: "roots",
        ...(kind === "screen" ? { screenIds: [id] } : { overlayIds: [id] })
      })
      const merged = mergeArtifact(current, result)
      const rewritten = await prepareResources(merged, dataAssets)
      artifactRef.current = merged
      setArtifact(merged)
      fragment = kind === "screen" ? rewritten.screensById[id] : rewritten.overlaysById[id]
    } else {
      const rewritten = rewriteArtifact({
        ...(current as CanvasInteractivePreviewArtifact),
        screensById: kind === "screen" ? { [id]: fragment as CanvasPreviewScreenArtifact } : {},
        overlaysById: kind === "overlay" ? { [id]: fragment as CanvasPreviewOverlayArtifact } : {}
      })
      fragment = kind === "screen" ? rewritten.screensById[id] : rewritten.overlaysById[id]
    }
    if (fragment) postFragment(kind, fragment)
    return fragment
  }, [dataAssets, postFragment, prepareResources, revision, rewriteArtifact, sessionId])

  useEffect(() => {
    if (revision === undefined) return
    const generation = ++compileGeneration.current
    let canceled = false
    const timer = window.setTimeout(() => {
      if (canceled || generation !== compileGeneration.current) return
      setPending(true)
      setError(null)
      void window.api.design.canvas.getInteractivePreview({ sessionId, revision, mode: "manifest" })
        .then(async (next) => {
          if (canceled || generation !== compileGeneration.current) return
          const oldRevision = artifactRef.current?.revision
          const merged = mergeArtifact(artifactRef.current, next)
          const revisionChanged = oldRevision !== undefined && oldRevision !== merged.revision
          const rewritten = await prepareResources(
            merged,
            dataAssets,
            revisionChanged || dataAssets !== resourceModeRef.current
          )
          if (canceled || generation !== compileGeneration.current) return
          artifactRef.current = merged
          setArtifact(merged)
          if (revisionChanged) fragmentCache.current.clear()
          const start = selectedRef.current && merged.manifest.screens.some((screen) => screen.id === selectedRef.current)
            ? selectedRef.current
            : merged.manifest.flows.find((flow) => flow.id === (flowIdRef.current || merged.manifest.flows[0]?.id))?.startScreenId ?? merged.manifest.screens[0]?.id
          selectedRef.current = start
          setSelectedScreenId(start)
          if (!flowIdRef.current) {
            flowIdRef.current = merged.manifest.flows[0]?.id || ""
            setFlowId(flowIdRef.current)
          }
          if (iframeMountedRef.current && iframeRef.current?.contentWindow && srcDocRef.current && oldRevision !== undefined) {
            iframeRef.current.contentWindow.postMessage({
              type: DESIGN_PROTOTYPE_MESSAGE_TYPES.updateArtifact,
              previewInstanceId: instanceRef.current,
              revision: merged.revision,
              manifest: merged.manifest,
              screensById: rewritten.screensById,
              overlaysById: rewritten.overlaysById,
              shellCss: rewritten.shellCss
            }, "*")
          } else {
            const document = buildDocument(merged, rewritten)
            iframeMountedRef.current = false
            srcDocRef.current = document
            setSrcDoc(document)
          }
          setPending(false)
          if (revisionChanged) setRevisionBanner(true)
        })
        .catch((reason) => {
          if (canceled || generation !== compileGeneration.current) return
          setPending(false)
          setError(reason instanceof Error ? reason.message : String(reason))
        })
    }, running ? 450 : 300)
    return () => { canceled = true; window.clearTimeout(timer) }
  }, [sessionId, revision, running, dataAssets, prepareResources, buildDocument])

  useEffect(() => {
    return () => disposeResources()
  }, [disposeResources])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current
      if (!iframe || event.source !== iframe.contentWindow || !isDesignPrototypeMessage(event.data)) return
      const message = event.data as DesignPrototypeMessage
      if (message.previewInstanceId !== instanceRef.current) return
      if (message.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.ready && typeof message.screenId === "string") {
        selectedRef.current = message.screenId
        setSelectedScreenId(message.screenId)
      } else if (message.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.requestRoot) {
        const id = typeof message.id === "string" ? message.id : ""
        if (!id || !message.kind) return
        void loadRoot(message.kind, id).catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
      } else if (message.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.error && message.code === "preview-asset-load") {
        setDataAssets(true)
      } else if (message.type === DESIGN_PROTOTYPE_MESSAGE_TYPES.escape) {
        if (onClose) onClose()
        else postCommand("back")
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [dataAssets, loadRoot, postCommand])

  useEffect(() => {
    const element = stageRef.current
    if (!element) return
    const update = () => setViewport({ width: element.clientWidth, height: element.clientHeight })
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [srcDoc])

  const screensByPage = useMemo(() => {
    const groups = new Map<string, ScreenNavigationEntry[]>()
    for (const screen of artifact?.manifest.screens ?? []) {
      const list = groups.get(screen.canvasPageId) ?? []
      list.push({
        screenId: screen.id,
        canvasPageId: screen.canvasPageId,
        title: screen.title,
        width: screen.width,
        height: screen.height,
        order: screen.order
      })
      groups.set(screen.canvasPageId, list)
    }
    for (const list of groups.values()) list.sort((a, b) => a.order - b.order)
    return [...groups]
  }, [artifact])
  const selectedMeta = artifact?.manifest.screens.find((screen) => screen.id === selectedScreenId) ?? artifact?.manifest.screens[0]
  const selected = artifact?.screensById[selectedMeta?.id ?? ""]
  const screenWidth = selectedMeta?.width ?? selected?.width ?? 1
  const screenHeight = selectedMeta?.height ?? selected?.height ?? 1
  const deviceBezel = deviceFrame ? 12 : 1
  const stagePadding = 48
  const availableWidth = Math.max(1, viewport.width - stagePadding - deviceBezel * 2)
  const availableHeight = Math.max(1, viewport.height - stagePadding - deviceBezel * 2)
  const scale = zoomMode === "100%" ? 1 : zoomMode === "fit-width"
    ? Math.max(0.1, Math.min(2, availableWidth / Math.max(1, screenWidth)))
    : Math.max(0.1, Math.min(2, Math.min(availableWidth / Math.max(1, screenWidth), availableHeight / Math.max(1, screenHeight))))
  const currentZoom = zoomMode === "100%" ? 1 : scale
  const scaledWidth = Math.round(screenWidth * currentZoom)
  const scaledHeight = Math.round(screenHeight * currentZoom)

  const selectScreen = (screenId: string) => {
    selectedRef.current = screenId
    setSelectedScreenId(screenId)
    const flow = artifact?.manifest.flows.find((item) => item.startScreenId === screenId)
    if (flow) { flowIdRef.current = flow.id; setFlowId(flow.id) }
    void loadRoot("screen", screenId)
      .then(() => postCommand("select-screen", { screenId }))
      .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.matches("input,textarea,select,[contenteditable=true]")) return
      if (event.key === "Escape") {
        if (onClose) onClose()
        else postCommand("back")
        return
      }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
      const list = artifact?.manifest.screens ?? []
      const index = list.findIndex((item) => item.id === selectedScreenId)
      const next = list[index + (event.key === "ArrowRight" ? 1 : -1)]
      if (next) { event.preventDefault(); selectScreen(next.id) }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [artifact, onClose, postCommand, selectedScreenId])

  if (error && fallbackPreview && !srcDoc) return <div className="design-vector-preview-fallback"><img src={fallbackPreview} alt="画布预览" /><span role="alert">交互预览失败，已显示静态预览</span><div><button type="button" onClick={() => { setError(null); setDataAssets((value) => !value) }}>重试交互预览</button>{onClose && <button type="button" onClick={onClose}>退出预览</button>}</div></div>
  return <div className="design-vector-preview-player" data-testid="vector-preview-player">
    <div className="design-vector-preview-toolbar">
      <select aria-label="预览流程" value={flowId} onChange={(event) => { flowIdRef.current = event.target.value; setFlowId(event.target.value); postCommand("set-flow", { flowId: event.target.value }) }}>
        {(artifact?.manifest.flows ?? []).map((flow) => <option key={flow.id} value={flow.id}>{flow.name}</option>)}
      </select>
      <div className="design-vector-preview-toolbar-spacer" />
      <button type="button" onClick={() => postCommand("back")}>后退</button>
      <button type="button" onClick={() => postCommand("reset")}>重置</button>
      <button type="button" aria-pressed={hotspots} onClick={() => { const value = !hotspots; setHotspots(value); postCommand("set-hotspots", { enabled: value }) }}>热点</button>
      <select aria-label="缩放" value={zoomMode} onChange={(event) => setZoomMode(event.target.value as ZoomMode)}>
        <option value="fit-screen">适应屏幕</option><option value="fit-width">适应宽度</option><option value="100%">100%</option>
      </select>
      <output className="design-vector-preview-zoom-readout" aria-label="当前缩放">{Math.round(currentZoom * 100)}%</output>
      <button type="button" aria-pressed={deviceFrame} onClick={() => setDeviceFrame((value) => !value)}>设备框</button>
      <button type="button" onClick={() => setDiagnosticsOpen((value) => !value)}>诊断{artifact?.diagnostics.length ? ` (${artifact.diagnostics.length})` : ""}</button>
      {onClose && <button className="design-vector-preview-primary" type="button" onClick={onClose}>退出预览</button>}
    </div>
    {revisionBanner && <div className="design-vector-preview-banner" role="status">画布已更新，当前页面与滚动位置已保留 <button type="button" onClick={() => setRevisionBanner(false)}>知道了</button></div>}
    <div className="design-vector-preview-pages" aria-label="画布页面导航">
      {screensByPage.map(([pageId, items]) => <div key={pageId} className="design-vector-preview-page-group"><span>{artifact?.manifest.canvasPages.find((page) => page.id === pageId)?.name ?? pageId}</span>{items.map((screen) => <button key={screen.screenId} type="button" aria-current={screen.screenId === selectedScreenId} onClick={() => selectScreen(screen.screenId)}>{screen.title || screen.screenId}</button>)}</div>)}
    </div>
    <div ref={stageRef} className="design-vector-preview-stage">
      {pending && <div className="design-vector-preview-skeleton" role="status">正在编译预览…</div>}
      {srcDoc && <div
        className="design-vector-preview-artboard-shell"
        data-device-frame={deviceFrame}
        style={{
          width: `${scaledWidth + deviceBezel * 2}px`,
          height: `${scaledHeight + deviceBezel * 2}px`,
          "--design-preview-bezel": `${deviceBezel}px`
        } as CSSProperties}
      >
        <iframe ref={iframeRef} title="矢量画板交互预览" sandbox={VECTOR_PREVIEW_IFRAME_SANDBOX} srcDoc={srcDoc} onLoad={() => { iframeMountedRef.current = true }} onError={() => setDataAssets(true)} style={{ width: `${Math.max(1, screenWidth)}px`, height: `${Math.max(1, screenHeight)}px`, transform: `scale(${currentZoom})`, transformOrigin: "top left" }} />
      </div>}
      {error && <div className="design-vector-preview-error" role="alert">{error}<button type="button" onClick={() => setDataAssets(true)}>改用内联资源重试</button></div>}
    </div>
    {diagnosticsOpen && <aside className="design-vector-preview-diagnostics" aria-label="预览诊断">{(artifact?.diagnostics ?? []).map((item, index) => <div key={`${item.code}-${index}`}><strong>{item.code}</strong> {item.message}</div>)}</aside>}
  </div>
}

