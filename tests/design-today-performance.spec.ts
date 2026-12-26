import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { spawn, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { DatabaseSync } from "node:sqlite"
import type { DesignEventFact } from "../src/shared/design-mode-operations"

type Threshold = { p95Ms: number; minOpsPerSec?: number; maxHeapDeltaMb?: number }
type PerfResult = {
  case: string
  samples: number
  medianMs: number
  p95Ms: number
  opsPerSec: number
  heapDeltaMb: number
  threshold: Threshold
  pass: boolean
  error?: string
}

const SAMPLE_COUNT = 20
const WARMUP_COUNT = 5
const FIXED_TIME = "2026-12-26T00:00:00.000Z"
const require = createRequire(import.meta.url)
const out = join(process.cwd(), "out")
const jsonPath = process.env.DESIGN_PERF_JSON ?? process.argv.find((arg) => arg.startsWith("--json="))?.slice("--json=".length)

function percentile(values: number[], ratio: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))]
}

async function measure(
  name: string,
  operation: () => void | number | Promise<void | number>,
  threshold: Threshold,
  operationsPerSample = 1,
  latencyDivisor = 1
): Promise<PerfResult> {
  try {
    for (let index = 0; index < WARMUP_COUNT; index++) await operation()
    const rawTimings: number[] = []
    const heapDeltas: number[] = []
    for (let index = 0; index < SAMPLE_COUNT; index++) {
      ;(globalThis as { gc?: () => void }).gc?.()
      const before = process.memoryUsage().heapUsed
      const start = performance.now()
      const measured = await operation()
      rawTimings.push(typeof measured === "number" ? measured : performance.now() - start)
      heapDeltas.push((process.memoryUsage().heapUsed - before) / 1024 / 1024)
    }
    const timings = rawTimings.map((value) => value / latencyDivisor)
    const medianMs = percentile(timings, 0.5)
    const p95Ms = percentile(timings, 0.95)
    const rawMedianMs = percentile(rawTimings, 0.5)
    const opsPerSec = (operationsPerSample * 1000) / Math.max(0.001, rawMedianMs)
    const heapDeltaMb = percentile(heapDeltas.map((value) => Math.max(0, value)), 0.95)
    const pass =
      p95Ms <= threshold.p95Ms &&
      (threshold.minOpsPerSec === undefined || opsPerSec >= threshold.minOpsPerSec) &&
      (threshold.maxHeapDeltaMb === undefined || heapDeltaMb <= threshold.maxHeapDeltaMb)
    return { case: name, samples: SAMPLE_COUNT, medianMs, p95Ms, opsPerSec, heapDeltaMb, threshold, pass }
  } catch (error) {
    return {
      case: name,
      samples: 0,
      medianMs: Number.POSITIVE_INFINITY,
      p95Ms: Number.POSITIVE_INFINITY,
      opsPerSec: 0,
      heapDeltaMb: Number.POSITIVE_INFINITY,
      threshold,
      pass: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

function makeCanvasFixture(SceneGraph: any) {
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  const nodes: string[] = []
  for (let index = 0; index < 1_000; index++) {
    nodes.push(graph.createNode("RECTANGLE", page.id, { name: `node-${index}`, x: index % 50, y: Math.floor(index / 50), width: 20, height: 20 }).id)
  }
  return { graph, page, nodes }
}

function makePluginAdapter(graph: any) {
  const editor = {
    graph,
    state: { currentPageId: graph.getPages()[0].id, selectedIds: new Set<string>(), panX: 0, panY: 0, zoom: 1, editingTextId: null, transforming: false },
    recordEdit: (_options: unknown, callback: () => unknown) => callback(),
    requestRender: () => undefined,
    getViewportSize: () => ({ width: 1_280, height: 800 }),
    getViewportChrome: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
    select: (ids: string[]) => { editor.state.selectedIds = new Set(ids) },
    renderer: null
  }
  return { editor, ui: { readOnly: false, saving: false, replacing: false } }
}

function makePreviewFixture(SceneGraph: any, exportSceneJson: any) {
  const graph = new SceneGraph()
  const firstPage = graph.getPages()[0]
  for (let pageIndex = 0; pageIndex < 6; pageIndex++) {
    const page = pageIndex === 0 ? firstPage : graph.addPage(`Page ${pageIndex + 1}`)
    for (let screenIndex = 0; screenIndex < 4; screenIndex++) {
      const frame = graph.createNode("FRAME", page.id, { name: `Screen ${pageIndex}-${screenIndex}`, width: 320, height: 640 })
      graph.createNode("TEXT", frame.id, { name: "title", text: `Screen ${pageIndex}-${screenIndex}`, fontSize: 20, x: 16, y: 16 })
    }
    for (let overlayIndex = 0; overlayIndex < 2; overlayIndex++) {
      const overlay = graph.createNode("FRAME", page.id, { name: `Overlay ${pageIndex}-${overlayIndex}`, width: 240, height: 160 })
      overlay.pluginData = [{ pluginId: "design.web.prototype", key: "view", value: JSON.stringify({ version: 1, kind: "dialog", baseScreenId: page.childIds[0], backdrop: true }) }]
    }
  }
  const sceneJson = exportSceneJson(graph, firstPage.id, 1)
  return { graph, page: firstPage, sceneJson }
}

function makeTelemetryEvents(count: number, users = 10): DesignEventFact[] {
  return Array.from({ length: count }, (_, index) => ({
    eventName: index % 3 === 0 ? "design.session.created" : index % 3 === 1 ? "design.artifact.committed" : "design.run.completed",
    eventTime: FIXED_TIME,
    userName: `user-${index % users}`,
    sapId: `${100000 + (index % users)}`,
    orgName: `org-${index % 5}`,
    upperOrgLv1: `org-${index % 5}`,
    properties: {
      designSessionId: `session-${index % Math.max(1, Math.floor(count / 10))}`,
      runId: `run-${index}`,
      artifactRevision: index,
      artifactKind: "vector",
      entrySurface: index % 2 ? "requirement_space" : "design_mode",
      requirementAttribution: index % 2 ? "requirement_space" : "independent",
      dedupeKey: `${index % 3}:${index % Math.max(1, Math.floor(count / 10))}:${Math.floor(index / 3)}`
    }
  }))
}

function makeGoal(index: number) {
  return {
    designSessionId: `perf-session-${index % 10}`,
    goalId: "perf-goal",
    activeWindowId: "perf-window",
    objective: "完成页面",
    completionCondition: "页面可验证",
    status: "active" as const,
    mode: "vector" as const,
    turnsUsed: index,
    maxTurns: 2_000,
    lastVerdict: null,
    lastReason: null,
    pausedReason: null,
    consecutiveParseFailures: 0,
    ledger: { progress: [], evidence: [], blockers: [] },
    baseline: { artifactRevision: index, tweakRevision: index, canvasRevision: index },
    currentStage: "visual" as const,
    modelId: "perf",
    createdAt: index,
    updatedAt: index
  }
}

function makeMarketSnapshots() {
  const now = FIXED_TIME
  const palette: [string, string, string, string] = ["#111111", "#222222", "#333333", "#444444"]
  const systems = Array.from({ length: 1_000 }, (_, index) => ({
    systemId: `system-${index}`, name: `System ${index}`, description: "perf", category: "通用基础", ownerId: "owner", ownerName: "Owner", palette,
    record: { versionId: `system-version-${index}`, version: "1.0.0", changelog: "perf", createdAt: now, createdById: "owner", createdByName: "Owner", bytes: 4, sha256: createHash("sha256").update("perf").digest("hex"), markdown: "# Perf", palette }
  }))
  const templates = Array.from({ length: 1_000 }, (_, index) => ({
    templateId: `template-${index}`, systemId: `system-${index}`, name: `Template ${index}`, description: "perf", scenario: "通用", ownerId: "owner", ownerName: "Owner",
    record: { versionId: `template-version-${index}`, version: "1.0.0", changelog: "perf", createdAt: now, createdById: "owner", createdByName: "Owner", bytes: 4, sha256: createHash("sha256").update("perf").digest("hex"), minSystemVersion: "1.0.0", defaultEntryPath: "index.html", pages: ["index.html"], filesCount: 1, framework: "html", coverDataUrl: "data:image/png;base64,AA==" }
  }))
  return { systems, templates }
}

type Listener = (event: any) => void

class PerfElement {
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  children: PerfElement[] = []
  parentElement: PerfElement | null = null
  className = ""
  textContent = ""
  hidden = false
  checked = false
  type = ""
  scrollLeft = 0
  scrollTop = 0
  offsetWidth = 240
  offsetHeight = 160
  private html = ""
  private readonly listeners = new Map<string, Listener[]>()
  readonly classList = { toggle: (name: string, enabled: boolean) => { this.className = enabled ? `${this.className} ${name}`.trim() : this.className.split(/\s+/).filter((item) => item && item !== name).join(" ") } }

  appendChild<T extends PerfElement>(child: T): T { child.parentElement = this; this.children.push(child); return child }
  remove(): void { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this); this.parentElement = null }
  addEventListener(type: string, listener: Listener): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]) }
  dispatch(type: string, event: any = {}): void { const next = { ...event, type, target: event.target ?? this }; for (const listener of this.listeners.get(type) ?? []) listener(next) }
  setAttribute(name: string, value: string): void {
    if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value
    else if (name === "class") this.className = value
  }
  getAttribute(name: string): string | null {
    if (name.startsWith("data-")) return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] ?? null
    if (name === "class") return this.className
    return null
  }
  get innerHTML(): string { return this.html }
  set innerHTML(value: string) {
    this.html = value
    this.children = []
    const pattern = /<([a-z][\w-]*)([^>]*)>/gi
    for (const match of value.matchAll(pattern)) {
      const child = new PerfElement()
      const attributes = match[2] ?? ""
      for (const attribute of attributes.matchAll(/([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) child.setAttribute(attribute[1], attribute[2] ?? attribute[3] ?? attribute[4] ?? "")
      child.textContent = value.slice((match.index ?? 0) + match[0].length, value.indexOf("<", (match.index ?? 0) + match[0].length) < 0 ? value.length : value.indexOf("<", (match.index ?? 0) + match[0].length)).trim()
      this.appendChild(child)
    }
  }
  matches(selector: string): boolean {
    if (selector.startsWith("#")) return this.getAttribute("id") === selector.slice(1)
    if (selector.startsWith(".")) return this.className.split(/\s+/).includes(selector.slice(1))
    const match = selector.match(/^\[data-([\w-]+)(?:="([^"]*)")?\]$/)
    if (!match) return false
    const value = this.dataset[match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())]
    return value !== undefined && (match[2] === undefined || value === match[2])
  }
  closest<T extends PerfElement>(selector: string): T | null { let current: PerfElement | null = this; while (current) { if (current.matches(selector)) return current as T; current = current.parentElement } return null }
  contains(target: unknown): boolean { return target === this || this.children.some((child) => child.contains(target)) }
  querySelector<T extends PerfElement>(selector: string): T | null { return this.querySelectorAll<T>(selector)[0] ?? null }
  querySelectorAll<T extends PerfElement>(selector: string): T[] {
    const result: PerfElement[] = []
    const visit = (node: PerfElement) => { for (const child of node.children) { if (child.matches(selector) || (selector === ".prototype-overlay-panel" && child.className.includes("prototype-overlay-panel"))) result.push(child); visit(child) } }
    visit(this)
    return result as T[]
  }
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number } { return { left: 16, top: 16, right: 256, bottom: 176 } }
  scrollTo(x: number, y: number): void { this.scrollLeft = x; this.scrollTop = y; this.dispatch("scroll") }
  scrollIntoView(): void {}
}

class PerfDocument extends PerfElement {
  readonly body = new PerfElement()
  createElement(): PerfElement { return new PerfElement() }
  override querySelector<T extends PerfElement>(selector: string): T | null {
    if (selector === "[data-design-preview-root]") return this.body as T
    return this.body.querySelector<T>(selector)
  }
  override querySelectorAll<T extends PerfElement>(selector: string): T[] { return this.body.querySelectorAll<T>(selector) }
}

class PerfWindow {
  readonly document = new PerfDocument()
  readonly parent = { postMessage: (_message: unknown) => undefined }
  readonly innerWidth = 1_280
  readonly innerHeight = 800
  private readonly listeners = new Map<string, Listener[]>()
  open: () => null = () => null
  addEventListener(type: string, listener: Listener): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]) }
  dispatchMessage(data: unknown): void { for (const listener of this.listeners.get("message") ?? []) listener({ source: this.parent, data }) }
}

function installPerfDomGlobals(): void {
  const globals = globalThis as Record<string, unknown>
  globals.Element = PerfElement
  globals.HTMLElement = PerfElement
  globals.HTMLImageElement = PerfElement
  globals.Node = PerfElement
  globals.CSS = { escape: (value: string) => value }
}

async function createPreviewNavigationHarness(artifact: any, installRuntime: (window: Window, options: any) => void): Promise<{ runBatch: () => number; firstScreenId: string; secondScreenId: string }> {
  installPerfDomGlobals()
  const screenIds = artifact.manifest.screens.map((screen: any) => screen.id)
  const firstScreenId = screenIds[0]
  const secondScreenId = screenIds[1] ?? firstScreenId
  const overlayId = artifact.manifest.overlays[0]?.id
  if (!firstScreenId || !overlayId) throw new Error("preview fixture did not produce screens and overlays")
  const firstNodeId = artifact.manifest.screens[0].nodeId
  artifact.manifest.stateBindings = [{ nodeId: firstNodeId, stateKey: "selected", scope: "screen", property: "text" }]
  artifact.manifest.triggers = [{ id: "perf-trigger", sourceNodeId: firstNodeId, event: "click", actions: [
    { type: "open-overlay", overlayId },
    { type: "set-state", stateKey: "selected", value: "active" }
  ] }]
  artifact.screensById[firstScreenId].html = `<button data-design-node="${firstNodeId}">first</button>`
  artifact.screensById[secondScreenId].html = `<button data-design-node="${artifact.manifest.screens[1]?.nodeId ?? firstNodeId}">second</button>`
  artifact.overlaysById[overlayId].html = `<div data-design-node="overlay-node">overlay</div>`
  const window = new PerfWindow()
  window.document.body.innerHTML = '<div data-design-screen-host></div><div data-design-overlay-host></div>'
  installRuntime(window as unknown as Window, { manifest: artifact.manifest, screensById: artifact.screensById, overlaysById: artifact.overlaysById, previewInstanceId: "perf-preview", revision: artifact.revision })
  const runBatch = (): number => {
    const start = performance.now()
    for (let index = 0; index < 1_000; index++) {
      window.dispatchMessage({ type: "__design_prototype_command", previewInstanceId: "perf-preview", command: "select-screen", screenId: firstScreenId })
      const screenHost = window.document.querySelector<PerfElement>("[data-design-screen-host]")!
      window.document.body.dispatch("click", { target: screenHost.children[0] })
      window.dispatchMessage({ type: "__design_prototype_command", previewInstanceId: "perf-preview", command: "select-screen", screenId: secondScreenId })
      assert.equal(screenHost.dataset.currentScreen, secondScreenId)
    }
    return performance.now() - start
  }
  return { runBatch, firstScreenId, secondScreenId }
}

async function launchUtilityProcessSession(electronBinary: string, workerPath: string, mainPath: string): Promise<{ nextBatch: () => Promise<number>; close: () => Promise<void> }> {
  const child = spawn(electronBinary, ["--no-sandbox", mainPath, `--worker=${workerPath}`], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  const waitForMetric = (): Promise<number> => new Promise((resolveMetric, reject) => {
    const deadline = setTimeout(() => reject(new Error(stderr || "utility process benchmark timed out")), 30_000)
    const poll = () => {
      const line = stdout.split(/\r?\n/).find((value) => value.startsWith("PERF:"))
      if (!line) { if (child.exitCode !== null) { clearTimeout(deadline); reject(new Error(stderr || `Electron exited with ${child.exitCode}`)); return } setTimeout(poll, 2); return }
      stdout = stdout.slice(stdout.indexOf(line) + line.length).replace(/^\r?\n/, "")
      clearTimeout(deadline)
      resolveMetric(Number(JSON.parse(line.slice(5)).ms))
    }
    poll()
  })
  const nextBatch = () => { child.stdin.write("batch\n"); return waitForMetric() }
  const close = async () => {
    if (child.exitCode === null) child.stdin.write("close\n")
    await new Promise<void>((resolveClose) => {
      if (child.exitCode !== null) { resolveClose(); return }
      const forceClose = setTimeout(() => { child.kill(); resolveClose() }, 2_000)
      child.once("exit", () => { clearTimeout(forceClose); resolveClose() })
    })
  }
  return { nextBatch, close }
}

export async function runDesignTodayPerformance() {
  const results: PerfResult[] = []
  const { getQuickJS } = require(join(process.cwd(), "apps/design-canvas/node_modules/quickjs-emscripten")) as typeof import("../apps/design-canvas/node_modules/quickjs-emscripten")
  const { SceneGraph } = await import("../apps/design-canvas/node_modules/@open-pencil/scene-graph/dist/index.js")
  const { exportSceneJson } = await import("../apps/design-canvas/src/scene-json")
  const { compilePrototypePreview } = await import("../apps/design-canvas/src/prototype-preview-compiler")
  const { CanvasPluginRuntimeBridge } = await import("../apps/design-canvas/src/plugin/plugin-runtime-bridge")
  const { QuickJSPluginRuntime } = await import("../apps/design-canvas/src/plugin/quickjs-runtime")
  const { aggregateDesignOperations } = await import("../src/shared/design-mode-operations")
  const { DesignGoalStore } = await import("../src/main/services/design/design-goal-store")
  const { NativeSqliteAdapter } = await import("../src/main/db/native-sqlite-adapter")
  const { DesignMarketService } = await import("../src/main/services/design/market-service")
  const canvas = makeCanvasFixture(SceneGraph)
  results.push(await measure("vector-batch-edit-1000-nodes-100-ops", () => {
    for (let offset = 0; offset < 100; offset += 25) {
      for (let index = 0; index < 25; index++) canvas.graph.updateNode(canvas.nodes[offset + index], { x: offset + index })
    }
  }, { p95Ms: 750 }))
  results.push(await measure("scene-json-export", () => { exportSceneJson(canvas.graph, canvas.page.id, 1, { maxBytes: 64 * 1024 * 1024, errorMessage: "scene exceeds 64 MiB" }) }, { p95Ms: 400, maxHeapDeltaMb: 64 }))

  const preview = makePreviewFixture(SceneGraph, exportSceneJson)
  let previewArtifact: any
  const coldPreviewFixtures = Array.from({ length: WARMUP_COUNT + SAMPLE_COUNT }, (_, index) => ({
    sessionId: `perf-cold-${index}`,
    revision: index + 1,
    sceneJson: makePreviewFixture(SceneGraph, exportSceneJson).sceneJson
  }))
  let coldPreviewIndex = 0
  results.push(await measure("interactive-preview-compile-cold", async () => {
    const fixture = coldPreviewFixtures[coldPreviewIndex++]
    previewArtifact = await compilePrototypePreview({ sessionId: fixture.sessionId, revision: fixture.revision, mode: "manifest", sceneJson: fixture.sceneJson, images: {} })
  }, { p95Ms: 3_000 }))
  results.push(await measure("interactive-preview-compile-warm", async () => {
    previewArtifact = await compilePrototypePreview({ sessionId: "perf", revision: 1, mode: "manifest", sceneJson: preview.sceneJson, images: {} })
  }, { p95Ms: 1_500 }))
  const navigationArtifact = await compilePrototypePreview({
    sessionId: "perf-navigation",
    revision: 2,
    mode: "roots",
    sceneJson: preview.sceneJson,
    images: {},
    screenIds: previewArtifact.manifest.screens.map((screen: any) => screen.id),
    overlayIds: previewArtifact.manifest.overlays.map((overlay: any) => overlay.id)
  })
  const { installVectorPreviewRuntime } = await import("../src/renderer/src/lib/vector-preview-runtime")
  const navigation = await createPreviewNavigationHarness(navigationArtifact, installVectorPreviewRuntime)
  results.push(await measure("interactive-preview-navigation", navigation.runBatch, { p95Ms: 33 }, 1_000, 1_000))

  const quickJsModulePath = require.resolve("../apps/design-canvas/node_modules/quickjs-emscripten")
  const coldQuickJs = `const { getQuickJS } = require(${JSON.stringify(quickJsModulePath)}); getQuickJS().then((m) => { const r = m.newRuntime(); const c = r.newContext(); const v = c.evalCode("1+1"); v.dispose(); c.dispose(); r.dispose(); }).catch((e) => { console.error(e); process.exitCode = 1 })`
  results.push(await measure("quickjs-wasm-cold-startup", () => {
    const result = spawnSync(process.execPath, ["-e", coldQuickJs], { encoding: "utf8", timeout: 30_000 })
    if (result.status !== 0) throw new Error(result.stderr || "QuickJS subprocess failed")
  }, { p95Ms: 2_500 }))

  const quickModule = await getQuickJS()
  const runtimeAdapter = makePluginAdapter(canvas.graph)
  const bridge = new CanvasPluginRuntimeBridge(runtimeAdapter as never, "perf-epoch")
  const runtimeOptions = {
    module: quickModule, bridge, pluginId: "perf.plugin", permissions: ["document:read", "document:write", "selection:read", "selection:write", "ui", "storage"] as any, editorEpoch: "perf-epoch", incarnation: 0
  }
  results.push(await measure("quickjs-warm-runtime-create", async () => { const runtime = await QuickJSPluginRuntime.create(runtimeOptions); runtime.dispose() }, { p95Ms: 150 }))
  const warmRuntime = await QuickJSPluginRuntime.create(runtimeOptions)
  results.push(await measure("quickjs-warm-evaluate-100-host-calls", async () => { await warmRuntime.evaluate("let x = 1; for (let i = 0; i < 100; i++) x += pixso.currentPage.name.length; x") }, { p95Ms: 25 }, 101))
  const page = runtimeAdapter.editor.graph.getPages()[0]
  results.push(await measure("in-process-host-bridge-rpc", () => {
    const start = performance.now()
    for (let index = 0; index < 1_000; index++) bridge.executeSync({ pluginId: "perf.plugin", requestId: index, path: "figma.currentPage", method: "getProperty", values: ["name"], permissions: ["document:read"], editorEpoch: "perf-epoch", incarnation: 0 })
    return performance.now() - start
  }, { p95Ms: 5, minOpsPerSec: 200 }, 1_000, 1_000))
  void page
  warmRuntime.dispose()

  const utilityDir = mkdtempSync(join(tmpdir(), "design-perf-utility-"))
  const utilityMain = join(utilityDir, "main.js")
  const utilityPlugin = join(utilityDir, "plugin.js")
  writeFileSync(utilityPlugin, "module.exports = { async onEvent(event) { if (event?.type !== 'rpc-batch') return; for (let index = 0; index < 100; index++) await board.echo(index); ui.postMessage({ type: 'batch-complete' }); } }")
  writeFileSync(utilityMain, `
    const { app, utilityProcess, MessageChannelMain } = require("electron");
    const readline = require("node:readline");
    const worker = process.argv.find((value) => value.startsWith("--worker="))?.slice(9);
    const plugin = ${JSON.stringify(utilityPlugin)};
    app.whenReady().then(() => {
      const child = utilityProcess.fork(worker, ["--main=" + plugin, "--plugin-id=perf.plugin", "--session-id=perf-session", "--editor-epoch=perf-epoch", "--incarnation=0"]);
      const channel = new MessageChannelMain();
      const port = channel.port1; port.start();
      let outboundSeq = 0; let pendingBatch = null;
      const frame = (payload, kind = "event") => port.postMessage({ protocol: "cmb.canvas-plugin", version: 1, kind, channel: "plugin", pluginId: "perf.plugin", sessionId: "perf-session", editorEpoch: "perf-epoch", incarnation: 0, seq: ++outboundSeq, payload });
      port.on("message", (event) => { const message = event?.data ?? event; if (message?.payload?.type === "sdk") frame({ type: "reply", id: message.payload.id, value: "ok" }, "reply"); else if (message?.payload?.type === "ui" && pendingBatch) { const done = pendingBatch; pendingBatch = null; done(); } });
      child.postMessage({ type: "handshake", protocol: "cmb.canvas-plugin", version: 1, sessionId: "perf-session", nonce: "perf-nonce", editorEpoch: "perf-epoch", incarnation: 0 }, [channel.port2]);
      const runBatch = () => new Promise((resolve) => { pendingBatch = resolve; frame({ type: "event", value: { type: "rpc-batch" } }, "event"); });
      const input = readline.createInterface({ input: process.stdin });
      input.on("line", async (line) => { if (line === "batch") { const start = performance.now(); await runBatch(); console.log("PERF:" + JSON.stringify({ ms: performance.now() - start })); } else if (line === "close") { child.kill(); app.quit(); } });
    });
  `)
  try {
    const electronBinary = require(join(process.cwd(), "node_modules/electron")) as string
    try {
      const utility = await launchUtilityProcessSession(electronBinary, join(out, "main/design-canvas-plugin-worker.js"), utilityMain)
      try {
        results.push(await measure("electron-utility-process-plugin-rpc", utility.nextBatch, { p95Ms: 100, minOpsPerSec: 50 }, 100))
      } finally {
        await utility.close()
      }
    } catch (error) {
      results.push({ case: "electron-utility-process-plugin-rpc", samples: 0, medianMs: Number.POSITIVE_INFINITY, p95Ms: Number.POSITIVE_INFINITY, opsPerSec: 0, heapDeltaMb: Number.POSITIVE_INFINITY, threshold: { p95Ms: 100, minOpsPerSec: 50 }, pass: false, error: error instanceof Error ? error.message : String(error) })
    }
  } finally {
    rmSync(utilityDir, { recursive: true, force: true })
  }

  const telemetry = makeTelemetryEvents(10_000)
  results.push(await measure("telemetry-aggregation-dedup-10000", () => { aggregateDesignOperations(telemetry, { from: "2026-12-25", to: "2026-12-27" }) }, { p95Ms: 500 }))
  results.push(await measure("design-goal-store-1000-transitions", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignGoalStore(db)
      db.withImmediateWriteTransaction(() => {
        for (let index = 0; index < 1_000; index++) {
          const goal = makeGoal(index)
          store.saveTransitionInTransaction(goal, { designSessionId: goal.designSessionId, goalId: goal.goalId, activeWindowId: goal.activeWindowId, kind: "checkpoint", message: "perf", createdAt: index }, { id: `checkpoint-${index}`, designSessionId: goal.designSessionId, goalId: goal.goalId, activeWindowId: goal.activeWindowId, runId: "perf", turn: index, stage: "visual", artifactRevision: index, tweakRevision: index, canvasRevision: index, layoutCheck: "passed", diffSummary: "perf", evidence: [], createdAt: index } as any)
        }
      })
    } finally { db.close() }
  }, { p95Ms: 1_000 }))
  const marketSnapshots = makeMarketSnapshots()
  results.push(await measure("design-market-sync-1000-systems-templates", () => {
    const dir = mkdtempSync(join(tmpdir(), "design-perf-market-"))
    try {
      const service = new DesignMarketService(dir, { seedDemo: false })
      service.synchronizeMarketplace(marketSnapshots.systems as any, marketSnapshots.templates as any)
      const blob = Buffer.from("market-perf")
      service.cacheMarketplaceBlob(blob)
      service.marketplaceBlob(createHash("sha256").update(blob).digest("hex"))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }, { p95Ms: 1_000 }))
  const dashboardTelemetry = makeTelemetryEvents(10_000, 100)
  results.push(await measure("operations-dashboard-aggregation-10000", () => { aggregateDesignOperations(dashboardTelemetry, { from: "2026-12-25", to: "2026-12-27" }) }, { p95Ms: 500 }))

  console.table(results.map((result) => ({
    case: result.case,
    samples: result.samples,
    medianMs: Number(result.medianMs.toFixed(2)),
    p95Ms: Number(result.p95Ms.toFixed(2)),
    opsPerSec: Number(result.opsPerSec.toFixed(2)),
    heapDeltaMb: Number(result.heapDeltaMb.toFixed(2)),
    pass: result.pass,
    error: result.error ?? ""
  })))
  if (jsonPath) writeFileSync(jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2))
  if (process.env.PERF_ENFORCE === "1" && results.some((result) => !result.pass)) {
    throw new Error(`Performance thresholds failed: ${results.filter((result) => !result.pass).map((result) => result.case).join(", ")}`)
  }
}

