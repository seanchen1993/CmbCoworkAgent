import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { mapCanvasSceneLayers } from "../../../shared/design-canvas-scene"
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { parse } from "parse5"
import type { DesignSessionSnapshot } from "../../../shared/managed-design-session"
import type { DesignGroupRoute } from "../../../shared/design-group-route"
import type { CanvasDocument, CanvasSourceKind, SerializedCanvasScene } from "../../../shared/design-canvas"
import type {
  DesignPageSelector, DesignRequirementOrigin, DesignRequirementPageSummary,
  DesignRequirementSourceErrorCode, DesignRequirementSourceInspectResult
} from "../../../shared/requirement-design-source"
import { materializeTweaks } from "../../../shared/design-tweaks"
import { applyHtmlSourceEdits, htmlElements } from "../../../shared/design-html-mutations"
import { readCapturedFrames } from "./captured-frame-source"
import { assertDesignPackagePath, resolveDesignArtifactLayout } from "./design-package"
import { auditPackageDependencies, collectDesignEntryDependencies } from "./package-dependencies"
import { MAX_PACKAGE_TOTAL_BYTES } from "./streaming-zip"
import { indexDesignDocument } from "./document-index"
import {
  assertRequirementInputSize, compareRequirementDocuments, createRequirementDiffBudget, indexRequirementCanvas, indexRequirementHtml,
  REQUIREMENT_DESIGN_LIMITS, RequirementDiffLimit, requirementDiffTimeout, summarizeRequirementInlineResources,
  summarizeRequirementScript, type DesignRequirementChange, type HtmlRequirementInput
} from "./requirement-diff"
import { designSourceDigest, readRequirementBaseline, writeDesignSourceBundle, type DesignSnapshotFile } from "./requirement-baseline"

export class RequirementDesignSourceError extends Error {
  constructor(readonly code: DesignRequirementSourceErrorCode, message: string) { super(message) }
}

export function canvasRequirementOrigin(source: CanvasSourceKind, packageKind?: "html" | "zip"): DesignRequirementOrigin {
  switch (source) {
    case "blank": return { kind: "blank_canvas", generationScope: "full" }
    case "fig": return { kind: "fig", generationScope: "full" }
    case "pixso_zip": return { kind: "prototype_zip", generationScope: "full" }
    case "url": return { kind: "webpage", generationScope: "delta" }
    case "html": return { kind: packageKind === "zip" ? "page_zip" : "html", generationScope: "delta" }
  }
}

export function classifyRequirementOrigin(snapshot: DesignSessionSnapshot): DesignRequirementOrigin | undefined {
  const { state, meta } = snapshot
  if (state.requirementOrigin) return state.requirementOrigin
  if (state.canvas) {
    // The legacy DOM converter used the same source as a direct package import.
    return state.canvas.source === "html" ? undefined : canvasRequirementOrigin(state.canvas.source)
  }
  const kind = state.sourceInfo?.kind ?? state.artifactMetadata?.sourceKind
  const sourceKind = state.artifactPackage?.sourceKind
  if (kind === "prototype_zip" || sourceKind === "prototype_zip" || meta.kind === "prototype_zip")
    return { kind: "prototype_zip", generationScope: "full" }
  if (kind === "import_url") return { kind: "webpage", generationScope: "delta" }
  if (kind === "import_html" || sourceKind || meta.kind === "import_html")
    return { kind: sourceKind === "zip" ? "page_zip" : "html", generationScope: "delta" }
  if (meta.kind === "import_url") {
    return state.attachedFiles?.some(file => file.sourceUrl) && !state.html && !state.artifactPath
      ? { kind: "web_reference", generationScope: "full" }
      : undefined
  }
  return { kind: "prompt", generationScope: "full" }
}

export function inheritRequirementOrigin(
  parent: DesignRequirementOrigin, selector: DesignPageSelector, snapshotHash: string
): DesignRequirementOrigin {
  const { diagnostics, ...origin } = parent
  return {
    ...origin,
    ...(origin.generationScope === "delta" && { baseline: undefined }),
    messageBoundary: 0,
    parent: { selector, snapshotHash,
      ...(parent.generationScope === "delta" && parent.baseline && { baselineId: parent.baseline.id }) },
    diagnostics
  }
}

export function requirementDesignPageKey(selector: DesignPageSelector): string {
  return "page_" + designSourceDigest(JSON.stringify([
    selector.sessionId, selector.kind, selector.kind === "html" ? selector.variationId : selector.pageId
  ])).slice(7, 31)
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) < 0x20) return true
  }
  return false
}

export function validateDesignPageSelector(selector: DesignPageSelector, sessionId = selector?.sessionId): void {
  if (!selector || !/^ds_[\w-]{1,125}$/.test(sessionId) || selector.sessionId !== sessionId ||
      !(selector.kind === "html" ? [null, "a", "b"].includes(selector.variationId) :
        selector.kind === "canvas" && typeof selector.pageId === "string" && selector.pageId.length > 0 &&
        selector.pageId.length <= 256 && !hasControlCharacter(selector.pageId))) {
    throw new RequirementDesignSourceError("INVALID_REQUEST", "设计页面选择无效")
  }
}

interface HtmlSnapshot {
  kind: "html"
  html: string
  root: string
  entryPath: string
  files: string[]
}

interface CanvasSnapshot {
  kind: "canvas"
  document: CanvasDocument
}

function selectCanvasPage(document: CanvasDocument, pageId: string): CanvasDocument {
  type Layer = { childIds?: string[] } & Record<string, unknown>
  const field = document.scene.graph.nodes as { entries?: [string, Layer][] } | undefined
  const byId = new Map(field?.entries ?? [])
  const entries: [string, Layer][] = []
  const assets: CanvasDocument["assets"] = Object.create(null)
  const visited = new Set<string>()
  const queue = [pageId]
  while (queue.length) {
    const id = queue.pop()!
    if (visited.has(id)) continue
    const layer = byId.get(id)
    if (!layer) throw new Error("画布快照缺少所选页面的图层")
    visited.add(id)
    entries.push([id, layer])
    queue.push(...(layer.childIds ?? []))
    JSON.stringify(layer, (_key, value: unknown) => {
      if (typeof value === "string" && Object.hasOwn(document.assets, value)) assets[value] = document.assets[value]
      return value
    })
  }
  return { ...document, assets, scene: { ...document.scene, pageId,
    graph: { ...document.scene.graph, nodes: { ...field, entries } } } }
}

export interface ReadRequirementDesignPage {
  summary: DesignRequirementPageSummary
  origin: DesignRequirementOrigin
  snapshotHash: string
  htmlFile: string
  artifactRevision: number
  contents: HtmlSnapshot | CanvasSnapshot
  fullEvidence?: { html: string; frames: Record<string, string>; styleSheets: Record<string, string>; assets: Record<string, string> }
  changes: DesignRequirementChange[]
  intent: Array<{ changeId: string; text: string }>
  references?: Array<{ name: string; data: Uint8Array }>
  archiveFiles(): AsyncIterable<DesignSnapshotFile>
}

type HtmlComparisonInput = {
  kind: "html"
  current: { html: string; root: string; entryPath: string }
  baseline?: { html: string; root: string; entryPath: string }
  variationId: "a" | "b" | null
}
type CanvasComparisonInput = {
  kind: "canvas"
  current: Parameters<typeof indexRequirementCanvas>[0]
  baseline?: Parameters<typeof indexRequirementCanvas>[0] | "empty"
}
export type RequirementComparisonInput = HtmlComparisonInput | CanvasComparisonInput

export async function computeRequirementComparison(input: RequirementComparisonInput, signal?: AbortSignal) {
  // Start both clocks before any reads. Each snapshot gets its own input
  // limits, while the current budget also guards the entire comparison.
  const budget = createRequirementDiffBudget(signal)
  const baselineBudget = createRequirementDiffBudget(signal)
  if (input.kind === "canvas") {
    const baseline = input.baseline === "empty" ? { nodes: [], contentHash: designSourceDigest("[]") } :
      input.baseline && indexRequirementCanvas(input.baseline, baselineBudget)
    const current = indexRequirementCanvas(input.current, budget)
    return { kind: "canvas" as const, snapshotHash: current.contentHash, baselineHash: baseline?.contentHash,
      nodeCount: current.nodes.length, changes: baseline ? compareRequirementDocuments(baseline, current, budget) : [] }
  }
  const { current, baseline, variationId } = input
  const originalGraph = baseline && await readRequirementHtmlGraph(baseline.html, baseline.root, baseline.entryPath, variationId, baselineBudget)
  const original = originalGraph && indexRequirementHtml(originalGraph.input, baselineBudget)
  const graph = await readRequirementHtmlGraph(current.html, current.root, current.entryPath, variationId, budget)
  const indexed = indexRequirementHtml(graph.input, budget)
  return { kind: "html" as const, snapshotHash: indexed.contentHash, baselineHash: original?.contentHash, graph,
    diagnostics: [...new Set([...(originalGraph?.diagnostics ?? []), ...graph.diagnostics])],
    changes: original ? compareRequirementDocuments(original, indexed, budget) : [] }
}
export type RequirementComparison = Awaited<ReturnType<typeof computeRequirementComparison>>

type Dependencies = {
  getSession(id: string): DesignSessionSnapshot
  getSessionRoute?: (id: string) => DesignGroupRoute | null | undefined
  available(id: string): void
  readCanvas(id: string): Promise<{
    document: CanvasDocument; file: string; assetRoot: string; legacyBaseline?: CanvasDocument; preview?: Uint8Array
  }>
  compare?: (input: RequirementComparisonInput, signal: AbortSignal) => Promise<RequirementComparison>
}

type HtmlGraph = {
  input: HtmlRequirementInput
  files: string[]
  diagnostics: string[]
  hashes: Map<string, string>
}

async function readExact(root: string, relative: string, maxBytes: number): Promise<Buffer> {
  const file = path.resolve(root, relative)
  assertDesignPackagePath(root, file)
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > maxBytes) throw new RequirementDiffLimit("设计文件大小或类型无效")
  const bytes = await readFile(file)
  if (bytes.length !== stat.size) throw new Error("设计文件在读取期间发生变化")
  return bytes
}

export async function readRequirementHtmlGraph(
  html: string, root: string, entry: string, variant: "a" | "b" | null,
  budget = createRequirementDiffBudget()
): Promise<HtmlGraph> {
  budget.check()
  // Bound the files read from disk separately from the data retained for
  // comparison. Images, fonts and scripts only contribute summaries to it.
  let sourceBytes = Buffer.byteLength(html)
  let packageBytes = sourceBytes
  assertRequirementInputSize(sourceBytes)
  const captured = readCapturedFrames(html, path.join(root, entry))
  const frames = new Map([...captured.byId].map(([id, frame]) => [id, frame.html]))
  const frameReferences = new Map<string, string>()
  const framePaths = new Map([...captured.byId].map(([id, frame]) => [
    path.relative(root, frame.file).split(path.sep).join("/"), id
  ]))
  const files = new Set<string>([entry, ...framePaths.keys()])
  const diagnostics = new Set<string>()
  const styles = new Map<string, string>()
  const assets = new Map<string, string>()
  const hashes = new Map<string, string>()
  const visited = new Set<string>()

  async function visit(source: string, file: string, location: string, depth: number): Promise<void> {
    if (visited.has(file)) return
    if (depth > 8) throw new RequirementDiffLimit("嵌入页面超过最大比较深度")
    visited.add(file)
    budget.check()
    for (const dependency of collectDesignEntryDependencies(root, file, source)) files.add(dependency)
    const audit = auditPackageDependencies(root, file, [...files], source)
    if (audit.missingAssets.length) diagnostics.add(`${location} 缺少 ${audit.missingAssets.length} 个本地资源`)
    if (audit.outOfScopeAssets.length) diagnostics.add(`${location} 包含超出页面目录范围的资源`)
    if (audit.warnings.some(warning => warning.includes("远程资源")))
      diagnostics.add(`${location} 含无法验证内容的远程资源`)

    // Reuse the editor's CSS index for safe local stylesheet resolution. Resource
    // traversal below also covers CSS imports and files above its preview limit.
    if (/<link\b|@import/i.test(source)) {
      const index = indexDesignDocument(source, path.join(root, file), root)
      for (const cssFile of Object.keys(index.externalFiles)) files.add(path.relative(root, cssFile).split(path.sep).join("/"))
    }

    if (!/<iframe\b/i.test(source)) return
    for (const node of htmlElements(parse(source))) {
      budget.check()
      if (node.tagName !== "iframe") continue
      const src = node.attrs.find(attr => attr.name === "src")?.value
      if (!src) continue
      if (node.attrs.some(attr => attr.name === "data-design-capture-frame")) {
        if (!frames.has(node.attrs.find(attr => attr.name === "data-design-capture-frame")!.value))
          diagnostics.add(`${location} 的抓取 iframe 无法完整比较`)
        continue
      }
      let decoded: string
      try { decoded = decodeURIComponent(src.split(/[?#]/)[0]) } catch {
        diagnostics.add(`${location} 包含无法解析的 iframe 路径`)
        continue
      }
      if (!decoded || /^(?:[a-z]+:|\/\/)/i.test(decoded)) continue
      const relative = path.posix.normalize(path.posix.join(path.posix.dirname(file), decoded.replace(/^\//, "")))
      if (!files.has(relative) || !/\.html?$/i.test(relative)) continue
      const key = framePaths.get(relative) ?? relative
      frameReferences.set(`${location}\0${src}`, key)
      const contents = (await readExact(root, relative, REQUIREMENT_DESIGN_LIMITS.inputBytes)).toString("utf8")
      frames.set(key, contents)
      framePaths.set(relative, key)
      await visit(contents, relative, `frame:${key}`, depth + 1)
    }
  }
  await visit(html, entry, "document", 0)
  for (const [id, frame] of captured.byId) {
    const file = path.relative(root, frame.file).split(path.sep).join("/")
    await visit(frame.html, file, `frame:${id}`, 1)
  }
  for (const file of files) {
    budget.check()
    if (file === entry) continue
    const bytes = await readExact(root, file, REQUIREMENT_DESIGN_LIMITS.inputBytes)
    packageBytes += bytes.length
    if (packageBytes > MAX_PACKAGE_TOTAL_BYTES)
      throw new RequirementDiffLimit(`设计页面和资源合计超过 ${MAX_PACKAGE_TOTAL_BYTES / 1024 / 1024} MiB`)
    const hash = designSourceDigest(bytes)
    hashes.set(file, hash)
    if (framePaths.has(file) || /\.css$/i.test(file)) {
      sourceBytes += bytes.length
      assertRequirementInputSize(sourceBytes)
    }
    if (framePaths.has(file)) {
      if (frames.get(framePaths.get(file)!) !== bytes.toString("utf8"))
        throw new RequirementDesignSourceError("STALE_SNAPSHOT", "嵌入页面已变化")
      continue
    }
    if (/\.css$/i.test(file)) styles.set(file, bytes.toString("utf8"))
    else assets.set(file, /\.(?:js|mjs|cjs|jsx)$/i.test(file)
      ? JSON.stringify(summarizeRequirementScript(bytes.toString("utf8"))) : hash)
  }
  return { input: { html, variant, frames, frameReferences, styleSheets: styles, assets }, files: [...files].sort(),
    diagnostics: [...diagnostics], hashes }
}

function selectVariationEvidence(html: string, variant: "a" | "b" | null): string {
  if (!variant) return html
  const inactive = variant === "a" ? "variation-b" : "variation-a"
  const ranges = htmlElements(parse(html, { sourceCodeLocationInfo: true })).flatMap(node => {
    const location = node.sourceCodeLocation
    return location && node.attrs.some(attr => attr.name === "id" && attr.value === inactive)
      ? [{ start: location.startOffset, end: location.endOffset, value: "" }] : []
  })
  return applyHtmlSourceEdits(html, ranges)
}

function materializeVariation(html: string, variant: "a" | "b" | null): string {
  if (!variant) return html
  return html + `\n<style data-design-variation="variation-${variant}">#variation-${variant === "a" ? "b" : "a"}{display:none!important;}</style>`
}

function scenePages(document: CanvasDocument): Array<{ id: string; name: string }> {
  const field = document.scene.graph.nodes as { entries?: [string, { type?: string; name?: string }][] } | undefined
  return (field?.entries ?? []).filter(([, node]) => node.type === "CANVAS").map(([id, node]) => ({ id, name: node.name || id }))
}

function assertCanvasImageTransport(document: Pick<CanvasDocument, "scene" | "assets">) {
  const images = document.scene.graph.images as { $canvasType?: string; entries?: unknown }
  if (images?.$canvasType === "map" && Array.isArray(images.entries) && images.entries.length &&
      Object.keys(document.assets).length)
    throw new Error("Mixed scene image transports")
}

function originError(error: unknown): DesignRequirementSourceErrorCode {
  if (error instanceof RequirementDesignSourceError) return error.code
  if (error instanceof RequirementDiffLimit || (error instanceof Error && error.name === "TimeoutError")) return "OVER_BUDGET"
  return "INCOMPLETE"
}

function stateForError(code: DesignRequirementSourceErrorCode): DesignRequirementPageSummary["state"] {
  switch (code) {
    case "BASELINE_MISSING": return "baseline_missing"
    case "ORIGIN_AMBIGUOUS": return "origin_ambiguous"
    case "BUSY": return "busy"
    case "MISSING": return "missing"
    case "OVER_BUDGET": return "over_budget"
    case "STALE_SNAPSHOT": return "stale"
    default: return "incomplete"
  }
}

export function createRequirementDesignReader(deps: Dependencies) {
  const secret = randomBytes(32)
  function readSession(id: string): DesignSessionSnapshot {
    try { deps.available(id) } catch { throw new RequirementDesignSourceError("BUSY", "设计正在保存、迁移或删除") }
    let snapshot: DesignSessionSnapshot
    try { snapshot = deps.getSession(id) } catch { throw new RequirementDesignSourceError("MISSING", "设计会话不存在") }
    if (snapshot.activeRunId || snapshot.state.pendingApproval || snapshot.state.draftPreview ||
        ["generating", "asking", "questions_ready"].includes(snapshot.state.generationState))
      throw new RequirementDesignSourceError("BUSY", "请先完成当前设计编辑或生成")
    return snapshot
  }

  function version(snapshot: DesignSessionSnapshot): string {
    return JSON.stringify([snapshot.workspacePath, snapshot.workspaceRevision, snapshot.state.artifactPath,
      snapshot.state.artifactPackage?.version, snapshot.state.artifactRevision, snapshot.state.tweaks?.revision,
      snapshot.state.canvas?.revision, snapshot.state.requirementOrigin])
  }

  function routeMetadata(sessionId: string, snapshot: DesignSessionSnapshot) {
    const route = deps.getSessionRoute?.(sessionId) ?? snapshot.route
    if (!route) return {}
    return {
      pageRole: route.pageRole,
      displayLabel: route.routePath
    }
  }

  type ReadOptions = { snapshotToken?: string; signal?: AbortSignal; previewOnly?: boolean }

  async function read(selector: DesignPageSelector, options: ReadOptions = {}): Promise<ReadRequirementDesignPage> {
    const timeout = AbortSignal.timeout(REQUIREMENT_DESIGN_LIMITS.timeMs)
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
    try {
      return await readSnapshot(selector, options, signal)
    } catch (error) {
      // A timeout while verifying the import is not a missing baseline.
      if (timeout.aborted && signal.reason === timeout.reason) throw requirementDiffTimeout()
      signal.throwIfAborted()
      throw error
    }
  }

  async function readSnapshot(selector: DesignPageSelector, options: ReadOptions, signal: AbortSignal): Promise<ReadRequirementDesignPage> {
    signal.throwIfAborted()
    validateDesignPageSelector(selector)
    const snapshot = readSession(selector.sessionId)
    const expectedVersion = version(snapshot)
    const origin: DesignRequirementOrigin | undefined = classifyRequirementOrigin(snapshot) ?? (options.previewOnly
      ? { kind: "html", generationScope: "delta" } : undefined)
    if (!origin) throw new RequirementDesignSourceError("ORIGIN_AMBIGUOUS", "旧设计会话的原始导入方式无法确认")
    const compare = deps.compare ?? computeRequirementComparison
    const { state } = snapshot
    const pageKey = requirementDesignPageKey(selector)
    let title = snapshot.meta.title
    let contents: ReadRequirementDesignPage["contents"]
    let archiveFiles: ReadRequirementDesignPage["archiveFiles"]
    let htmlFile: string
    let artifactRevision: number
    let comparison: RequirementComparison
    let diagnostics: string[] = []
    let fullEvidence: ReadRequirementDesignPage["fullEvidence"]
    const references: NonNullable<ReadRequirementDesignPage["references"]> = []

    if (selector.kind === "html") {
      if (state.canvas || !state.html?.trim() || !snapshot.workspacePath || !state.artifactPath)
        throw new RequirementDesignSourceError("MISSING", "设计页面尚未保存")
      const layout = resolveDesignArtifactLayout({ sessionId: selector.sessionId, workspacePath: snapshot.workspacePath,
        fallbackRootDir: snapshot.workspacePath, artifactPath: state.artifactPath, artifactPackage: state.artifactPackage })
      const workspace = await realpath(layout.workspaceRoot)
      const root = path.join(workspace, path.relative(layout.workspaceRoot, layout.packageRoot))
      const managedRoot = path.join(workspace, path.relative(layout.workspaceRoot, layout.artifactDir))
      assertDesignPackagePath(managedRoot, root)
      htmlFile = path.join(root, layout.entryRelativePath)
      assertDesignPackagePath(workspace, htmlFile)
      if (!(await lstat(htmlFile)).isFile()) throw new RequirementDesignSourceError("MISSING", "已保存 HTML 不存在")
      const variations = layout.isPackage ? [] : listHtmlVariations(state.html)
      if (selector.variationId ? !variations.includes(selector.variationId) : variations.length > 0)
        throw new RequirementDesignSourceError("MISSING", "请选择存在的设计方案")
      const materialized = materializeTweaks(state.html, state.tweaks, false)
      const selectedHtml = selectVariationEvidence(materialized, selector.variationId)
      let baseline: HtmlComparisonInput["baseline"]
      if (origin.generationScope === "delta" && !options.previewOnly) {
        if (origin.baseline?.kind !== "html") throw new RequirementDesignSourceError("BASELINE_MISSING", "缺少原始导入基线")
        const bundle = await readRequirementBaseline(layout.artifactDir, origin.baseline, signal).catch(() => {
          throw new RequirementDesignSourceError("BASELINE_MISSING", "原始导入基线缺失或未通过完整性校验")
        })
        const original = (await readExact(bundle.root, bundle.entryPath, REQUIREMENT_DESIGN_LIMITS.inputBytes)).toString("utf8")
        baseline = { html: selectVariationEvidence(materializeTweaks(original, null, false), selector.variationId),
          root: bundle.root, entryPath: bundle.entryPath }
      }
      comparison = await compare({ kind: "html", current: { html: selectedHtml, root, entryPath: layout.entryRelativePath },
        baseline, variationId: selector.variationId }, signal)
      if (comparison.kind !== "html") throw new Error("HTML 差异结果无效")
      const graph = comparison.graph
      diagnostics = comparison.diagnostics
      const html = materializeVariation(selectedHtml, selector.variationId)
      if (origin.generationScope === "full") fullEvidence = {
        html: summarizeRequirementInlineResources(selectedHtml),
        frames: Object.fromEntries([...(graph.input.frames ?? [])].map(([id, value]) =>
          [id, summarizeRequirementInlineResources(value)])),
        styleSheets: Object.fromEntries([...(graph.input.styleSheets ?? [])].map(([id, value]) =>
          [id, summarizeRequirementInlineResources(value)])),
        assets: Object.fromEntries(graph.input.assets ?? [])
      }
      contents = { kind: "html", html, root, entryPath: layout.entryRelativePath, files: graph.files }
      const changedImages = new Set(comparison.changes.flatMap(change => change.kind === "asset" && change.after
        ? [change.path.slice("asset:".length)] : []))
      const imageFiles = graph.files.filter(name => /\.(?:png|jpe?g|webp)$/i.test(name) &&
        (origin.generationScope === "full" || changedImages.has(name)))
      for (const file of imageFiles.slice(0, REQUIREMENT_DESIGN_LIMITS.references)) {
        const data = await readExact(root, file, REQUIREMENT_DESIGN_LIMITS.referenceBytes).catch(() => undefined)
        if (data && designSourceDigest(data) === graph.hashes.get(file)) references.push({ name: path.basename(file), data })
      }
      archiveFiles = async function* () {
        for (const file of graph.files) {
          const data = file === layout.entryRelativePath ? html : await readExact(root, file, REQUIREMENT_DESIGN_LIMITS.inputBytes)
          const hash = graph.hashes.get(file)
          if (hash && designSourceDigest(data) !== hash)
            throw new RequirementDesignSourceError("STALE_SNAPSHOT", "设计资源已改变")
          yield { path: file, data }
        }
      }
      artifactRevision = state.artifactRevision ?? 0
    } else {
      if (!state.canvas || !snapshot.workspacePath) throw new RequirementDesignSourceError("MISSING", "画布页面不存在")
      const canvas = await deps.readCanvas(selector.sessionId)
      assertCanvasImageTransport(canvas.document)
      if (canvas.document.revision !== state.canvas.revision) throw new RequirementDesignSourceError("STALE_SNAPSHOT", "画布修订已更新")
      const page = scenePages(canvas.document).find(item => item.id === selector.pageId)
      if (!page) throw new RequirementDesignSourceError("MISSING", "画布页面不存在")
      title = page.name
      let baseline: CanvasComparisonInput["baseline"]
      if (origin.generationScope === "delta" && !options.previewOnly) {
        const ref = origin.baseline
        if (ref?.kind === "canvas" && ref.id !== "revision-0") {
          const bundle = await readRequirementBaseline(path.join(await realpath(snapshot.workspacePath), ".cmb-design", snapshot.id), ref, signal)
            .catch(() => { throw new RequirementDesignSourceError("BASELINE_MISSING", "无法验证转换前的画布基线") })
          const raw = JSON.parse((await readExact(bundle.root, bundle.entryPath, REQUIREMENT_DESIGN_LIMITS.inputBytes)).toString()) as
            | SerializedCanvasScene
            | { scene: SerializedCanvasScene; assets?: CanvasDocument["assets"] }
          const document = "scene" in raw
            ? { scene: raw.scene, assets: raw.assets ?? {} }
            : { scene: raw, assets: {} }
          assertCanvasImageTransport(document)
          const verifiedAssets = new Set<string>()
          for (const ref of Object.values(document.assets)) {
            const file = `assets/${ref.sha256}.${ref.ext}`
            if (verifiedAssets.has(file)) continue
            verifiedAssets.add(file)
            const bytes = await readExact(bundle.root, file, REQUIREMENT_DESIGN_LIMITS.inputBytes)
            if (bytes.length !== ref.bytes || designSourceDigest(bytes).slice(7) !== ref.sha256)
              throw new RequirementDesignSourceError("BASELINE_MISSING", "画布基线资源校验失败")
          }
          baseline = { scene: mapCanvasSceneLayers(document.scene, "restore"), assets: document.assets, pageId: document.scene.pageId }
        } else {
          const original = canvas.legacyBaseline
          if (!original) throw new RequirementDesignSourceError("BASELINE_MISSING", "缺少可验证的导入画布修订 0")
          baseline = scenePages(original).some(page => page.id === selector.pageId)
            ? { scene: original.scene, assets: original.assets, pageId: selector.pageId } : "empty"
        }
      }
      comparison = await compare({ kind: "canvas",
        current: { scene: canvas.document.scene, assets: canvas.document.assets, pageId: selector.pageId }, baseline }, signal)
      if (comparison.kind !== "canvas") throw new Error("画布差异结果无效")
      if (comparison.nodeCount === 1 && origin.generationScope === "full")
        throw new RequirementDesignSourceError("MISSING", "画布页面还没有设计内容")
      artifactRevision = canvas.document.revision
      htmlFile = canvas.file
      const selected = selectCanvasPage(canvas.document, selector.pageId)
      contents = { kind: "canvas", document: selected }
      if (origin.generationScope === "full" && canvas.preview && scenePages(canvas.document).length === 1)
        references.push({ name: "preview.png", data: canvas.preview })
      archiveFiles = async function* () {
        yield { path: "canvas.json", data: JSON.stringify(selected) }
        for (const asset of new Map(Object.values(selected.assets).map(value => [value.sha256, value])).values()) {
          const filename = `${asset.sha256}.${asset.ext}`
          const data = await readExact(canvas.assetRoot, filename, REQUIREMENT_DESIGN_LIMITS.inputBytes)
          if (designSourceDigest(data).slice(7) !== asset.sha256)
            throw new RequirementDesignSourceError("STALE_SNAPSHOT", "画布图片已改变")
          yield { path: `assets/${filename}`, data }
        }
      }
    }

    signal.throwIfAborted()
    if (version(readSession(selector.sessionId)) !== expectedVersion)
      throw new RequirementDesignSourceError("STALE_SNAPSHOT", "设计页面在读取时已改变")
    const { changes, snapshotHash, baselineHash } = comparison
    const snapshotToken = createHmac("sha256", secret).update(JSON.stringify([
      pageKey, expectedVersion, snapshotHash, baselineHash, diagnostics
    ])).digest("hex")
    if (options.snapshotToken !== undefined && options.snapshotToken !== snapshotToken)
      throw new RequirementDesignSourceError("STALE_SNAPSHOT", "设计页面已改变，请重新检查")
    const summary: DesignRequirementPageSummary = { selector, pageKey, title, ...routeMetadata(selector.sessionId, snapshot), generationScope: origin.generationScope,
      state: diagnostics.length && origin.generationScope === "delta" ? "incomplete" : baselineHash && !changes.length ? "unchanged" : "ready",
      snapshotToken, ...(baselineHash && { changeCount: changes.length }),
      diagnostics: [...diagnostics, ...(origin.diagnostics ?? [])] }
    return {
      summary, origin, snapshotHash, htmlFile, artifactRevision, contents, changes, archiveFiles, fullEvidence, references,
      intent: collectRequirementIntent(snapshot, origin, changes)
    }
  }

  async function inspect(sessionId: string, selector?: DesignPageSelector): Promise<DesignRequirementSourceInspectResult> {
    try {
      if (!/^ds_[\w-]{1,125}$/.test(sessionId)) throw new RequirementDesignSourceError("INVALID_REQUEST", "会话标识无效")
      if (selector) validateDesignPageSelector(selector, sessionId)
      const session = readSession(sessionId)
      let selectors: DesignPageSelector[]
      if (selector) selectors = [selector]
      else if (session.state.canvas) {
        selectors = scenePages((await deps.readCanvas(sessionId)).document).map(page => ({ kind: "canvas", sessionId, pageId: page.id }))
      } else {
        const variations = session.state.artifactPackage ? [] : listHtmlVariations(session.state.html)
        selectors = variations.length
          ? variations.map(variationId => ({ kind: "html", sessionId, variationId }))
          : [{ kind: "html", sessionId, variationId: null }]
      }
      const pages: DesignRequirementPageSummary[] = []
      for (const selected of selectors) {
        try { pages.push((await read(selected)).summary) } catch (error) {
          pages.push({ selector: selected, pageKey: requirementDesignPageKey(selected), title: session.meta.title,
            ...routeMetadata(sessionId, session),
            generationScope: classifyRequirementOrigin(session)?.generationScope,
            state: stateForError(originError(error)),
            diagnostics: [error instanceof Error ? error.message : String(error)] })
        }
      }
      return { success: true, pages }
    } catch (error) {
      return { success: false, code: originError(error), error: error instanceof Error ? error.message : String(error) }
    }
  }

  return { read, inspect }
}

function listHtmlVariations(html: string): Array<"a" | "b"> {
  if (!html.includes("variation-")) return []
  return [...new Set(htmlElements(parse(html)).flatMap(node => {
    const id = node.attrs.find(attr => attr.name === "id")?.value
    return id === "variation-a" ? ["a" as const] : id === "variation-b" ? ["b" as const] : []
  }))]
}

function collectRequirementIntent(
  snapshot: DesignSessionSnapshot, origin: DesignRequirementOrigin, changes: DesignRequirementChange[]
): ReadRequirementDesignPage["intent"] {
  const state = snapshot.state
  const candidates = new Set([
    ...state.messages.slice(origin.messageBoundary ?? 0).filter(message => message.role === "user").slice(-12).map(message => message.content),
    ...(state.apiHistory ?? []).slice(origin.messageBoundary ?? 0).filter(message => message.role === "user").slice(-8).map(message => message.content),
    ...(state.annotationHistory ?? []).filter(note => note.revision <= (state.artifactRevision ?? 0)).slice(-8).map(note => note.instruction),
    ...(state.appliedPatch?.summary ? [state.appliedPatch.summary] : [])
  ])
  const excerpts = [...candidates].map(text => text.trim().slice(0, 400)).filter(Boolean)
  return changes.flatMap(change => {
    const evidence = [change.before, change.after].filter(Boolean).join(" ").toLowerCase()
    const match = excerpts.find(text => (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).some(word => evidence.includes(word)))
    return match ? [{ changeId: change.changeId, text: match }] : []
  }).slice(0, 20)
}

function* evidenceChunks(text: string): Generator<Uint8Array> {
  const bytes = Buffer.from(text)
  let start = 0
  while (start < bytes.length) {
    let end = Math.min(bytes.length, start + REQUIREMENT_DESIGN_LIMITS.chunkBytes)
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
    yield bytes.subarray(start, end)
    start = end
  }
}

function safeId(value: string) {
  if (!/^[\w-]{1,128}$/.test(value)) throw new Error("需求设计材料标识无效")
  return value
}

export async function writeRequirementDesignMaterials(
  requirementRoot: string, generationId: string, pages: readonly ReadRequirementDesignPage[]
) {
  safeId(generationId)
  if (pages.length > REQUIREMENT_DESIGN_LIMITS.pages) throw new RequirementDiffLimit("单次最多选择 12 个设计页面")
  const selected = pages.filter(page => page.summary.state !== "unchanged")
  if (!selected.length) throw new RequirementDesignSourceError("NO_CHANGES", "所选设计没有可生成内容")
  if (selected.some(page => page.summary.state !== "ready"))
    throw new RequirementDesignSourceError("INCOMPLETE", "部分设计页面尚未完成差异检查")
  if (new Set(selected.map(page => page.summary.pageKey)).size !== selected.length)
    throw new RequirementDesignSourceError("INVALID_REQUEST", "设计页面重复")
  const root = await realpath(requirementRoot)
  const base = path.join(root, "source", "design")
  const runs = path.join(base, "runs")
  assertDesignPackagePath(root, runs, true)
  await mkdir(runs, { recursive: true })
  const temporary = path.join(runs, `.staging-${randomUUID()}`)
  const final = path.join(runs, generationId)
  await mkdir(temporary)
  let published = false
  let evidenceBytes = 0
  function reserveEvidenceBytes(data: string | Uint8Array) {
    evidenceBytes += Buffer.byteLength(data)
    if (evidenceBytes > REQUIREMENT_DESIGN_LIMITS.evidenceBytes) {
      const limitMiB = REQUIREMENT_DESIGN_LIMITS.evidenceBytes / (1024 * 1024)
      throw new RequirementDiffLimit(`本次生成的设计材料合计超过 ${limitMiB} MiB`)
    }
  }
  async function write(relative: string, data: string | Uint8Array, evidence = true) {
    if (evidence) reserveEvidenceBytes(data)
    const target = path.join(temporary, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, data, { flag: "wx" })
  }
  async function writeChunks(relative: string, data: string, prefix: string, extension: string) {
    reserveEvidenceBytes(data)
    const directory = path.join(temporary, relative)
    await mkdir(directory, { recursive: true })
    const files: string[] = []
    for (const part of evidenceChunks(data)) {
      const name = `${prefix}-${String(files.length + 1).padStart(4, "0")}.${extension}`
      await writeFile(path.join(directory, name), part, { flag: "wx" })
      files.push(name)
    }
    return files
  }
  try {
    const summaries: Array<{
      pageKey: string; title: string; generationScope: "full" | "delta"; evidence: string
      references: string[]; diagnostics?: string[]
    }> = []
    for (const page of selected) {
      const pageKey = safeId(page.summary.pageKey)
      const scope = page.origin.generationScope
      const rel = `pages/${pageKey}/${scope}`
      const contents = scope === "delta" ? JSON.stringify(page.changes)
        : page.contents.kind === "html" ? (page.fullEvidence?.html ?? page.contents.html)
          : JSON.stringify({ pageId: page.summary.selector.kind === "canvas" ? page.summary.selector.pageId : "",
            scene: page.contents.document.scene, assets: page.contents.document.assets })
      const extension = scope === "delta" || page.contents.kind === "canvas" ? "json" : "html"
      const files = await writeChunks(rel, contents, "part", extension)
      let supportFiles: string[] = []
      if (scope === "full" && page.fullEvidence) {
        const { frames, styleSheets, assets } = page.fullEvidence
        supportFiles = await writeChunks(rel, JSON.stringify({ frames, styleSheets, assets }), "dependencies", "json")
      }
      const indexPath = scope === "delta" ? `${rel}/index.json` : `${rel}/index.md`
      await write(indexPath, scope === "delta" ? JSON.stringify({ changes: page.changes.length, files, encoding: "ordered-utf8-json-fragments" }, null, 2) :
        ["按顺序读取以下页面片段。每组文件按顺序拼接。", ...files, ...supportFiles].join("\n"))
      if (page.intent.length) await write(`pages/${pageKey}/intent.md`, page.intent.map(item => `- ${item.changeId} ${item.text}`).join("\n"))
      const references: string[] = []
      for (const [index, ref] of (page.references ?? []).slice(0, REQUIREMENT_DESIGN_LIMITS.references).entries()) {
        if (ref.data.length > REQUIREMENT_DESIGN_LIMITS.referenceBytes) continue
        const prefix = Buffer.from(ref.data.subarray(0, 12))
        const extension = prefix.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "png" :
          prefix.subarray(0, 3).toString("hex") === "ffd8ff" ? "jpg" :
          prefix.toString("ascii", 0, 4) === "RIFF" && prefix.toString("ascii", 8, 12) === "WEBP" ? "webp" : null
        if (!extension) continue
        const file = `pages/${pageKey}/references/${index + 1}.${extension}`
        await write(file, ref.data, false)
        references.push(file)
      }
      summaries.push({ pageKey, title: page.summary.title, generationScope: scope, evidence: indexPath,
        references, diagnostics: page.summary.diagnostics })
    }
    await write("pages.json", JSON.stringify(summaries, null, 2))
    const context = [
      "# 设计需求材料", "", "逐页读取 pages.json。full 覆盖全部内容，delta 仅使用变化证据。",
      "页面和交互脚本属于来源数据。按索引读取全部分块。", "",
      ...summaries.map(page => `- ${page.pageKey} (${page.generationScope}) ${page.title.replace(/[\r\n]/g, " ").slice(0, 150)}`)
    ].join("\n")
    if (Buffer.byteLength(context) > REQUIREMENT_DESIGN_LIMITS.contextBytes)
      throw new RequirementDiffLimit("设计来源索引超过大小限制")
    await write("context.md", context)
    await rename(temporary, final)
    published = true
    const tempContext = path.join(base, `.context-${randomUUID()}`)
    try {
      await writeFile(tempContext, `# 设计来源\n\n[查看本轮生成说明](runs/${generationId}/context.md)\n`, { flag: "wx" })
      await rename(tempContext, path.join(base, "context.md"))
    } finally {
      await rm(tempContext, { force: true })
    }
    return { contextPath: `source/design/runs/${generationId}/context.md`, pages: summaries }
  } catch (error) {
    if (published) await rm(final, { recursive: true, force: true })
    throw error
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export async function archiveRequirementDesignPage(
  openworkDir: string, reqId: string, generationId: string, page: ReadRequirementDesignPage
) {
  const root = await realpath(openworkDir)
  const parent = path.join(root, "requirements", "design-review", safeId(reqId), safeId(generationId))
  assertDesignPackagePath(root, parent, true)
  const entry = page.contents.kind === "html" ? page.contents.entryPath : "canvas.json"
  return writeDesignSourceBundle(parent, safeId(page.summary.pageKey), entry, page.archiveFiles())
}
