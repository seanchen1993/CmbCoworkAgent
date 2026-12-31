import { DESIGN_WORKSPACE_POLICY_VERSION, type DesignSessionWorkspaces } from "../session-workspace"
import { randomUUID } from "node:crypto"
import {
  canvasBinaryImageFingerprint,
  cloneCanvasBinaryImages,
  mapCanvasSceneLayers
} from "../../../../shared/design-canvas-scene"
import type { DesignRequirementOrigin } from "../../../../shared/requirement-design-source"
import { canvasRequirementOrigin, classifyRequirementOrigin } from "../requirement-source"
import {
  REQUIREMENT_BASELINES_DIR,
  readRequirementBaseline,
  writeDesignSourceBundle
} from "../requirement-baseline"
import { isSameGitWorkspacePath } from "../../../../shared/workspace-path"
import { CodegenError, type CodegenScope } from "../../../../shared/design-codegen"
import type { DesignArtboardItem } from "../../../../shared/design-capability"
import { CanvasImageAssets, type inspectCanvasImage } from "./image-assets"
import type { DesignSystemInfo } from "../../../../shared/design-system"
import { lstat, readFile, realpath, stat } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import type {
  CanvasBatchResult,
  CanvasBinaryImages,
  CanvasDiagnostic,
  CanvasImageInput,
  CanvasDomInsertResult,
  CanvasSceneBundle,
  CanvasSceneTransfer,
  CanvasSourceKind,
  SerializedCanvasScene,
  CanvasDocument
} from "../../../../shared/design-canvas"
import type { CanvasInteractivePreviewArtifact, CanvasInteractivePreviewRequest } from "../../../../shared/design-canvas-preview-ipc"
import {
  createDesignState,
  type DesignCreationOptions,
  type DesignSessionSnapshot
} from "../../../../shared/managed-design-session"
import type { DesignRunManager } from "../run-manager"
import type { CanvasCommit, CanvasHead, DesignSessionStore } from "../session-store"
import {
  CODEGEN_ARTBOARDS,
  CanvasDocumentStore,
  canvasHash,
  checkCanvasId,
  normalizeCanvasSceneBundle,
  parseCanvasScene
} from "./document-store"
import { runInteractivePreview } from "./interactive-preview-host"

export const EMPTY_CANVAS_SCENE: SerializedCanvasScene = {
  version: 1,
  revision: 0,
  pageId: "",
  graph: {}
}

async function resolveCanvasWorkspace(workspace: string): Promise<string> {
  if (!isAbsolute(workspace)) throw new Error("请选择绝对工作区路径")
  const resolved = await realpath(workspace).catch(() => null)
  if (!resolved || !(await stat(resolved).catch(() => null))?.isDirectory())
    throw new Error("画布工作区不可用，请重新选择工作区")
  return resolved
}

type CanvasSessionRegistry = Pick<
  DesignRunManager,
  "get" | "getSummary" | "assertCreationMatches" | "create" | "commitCanvas" | "remove"
>

export class CanvasDocumentService {
  private readonly images: CanvasImageAssets
  private readonly starting = new Set<string>()
  private readonly deleting = new Set<string>()
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly previewRuns = new Map<string, Map<string, { revision: number; controller: AbortController; promise: Promise<CanvasInteractivePreviewArtifact> }>>()

  constructor(
    private readonly sessions: DesignSessionStore,
    private readonly manager: CanvasSessionRegistry,
    readonly files = new CanvasDocumentStore(),
    private readonly busy: (id: string) => boolean = () => false,
    private readonly defaultModel: (preferred?: string) => string | null = () => null,
    private readonly workspaces?: DesignSessionWorkspaces
  ) {
    this.images = new CanvasImageAssets(files)
  }

  private requiresWorkspaceMigration(id: string) {
    return Boolean(
      this.workspaces &&
      this.manager.getSummary(id).workspacePolicyVersion !== DESIGN_WORKSPACE_POLICY_VERSION
    )
  }

  isReadOnly(id: string) {
    return (
      this.requiresWorkspaceMigration(id) ||
      this.starting.has(id) ||
      this.deleting.has(id) ||
      this.busy(id)
    )
  }

  assertEditable(id: string, allowWorkspaceMigration = false) {
    if (!allowWorkspaceMigration && this.requiresWorkspaceMigration(id))
      throw new Error("请先为此设计迁移工作目录")
    if (this.starting.has(id) || this.deleting.has(id) || this.busy(id))
      throw new Error("画布正在生成或关闭，请稍候")
  }

  beginRunSubmission(id: string) {
    this.assertEditable(id)
    this.starting.add(id)
    return () => this.starting.delete(id)
  }

  assertRunSubmissionAllowed(id: string) {
    if (this.deleting.has(id) || this.busy(id)) throw new Error("画布正在生成或关闭，请稍候")
  }

  beginDelete(id: string) {
    if (this.deleting.has(id)) throw new Error("画布正在删除")
    this.deleting.add(id)
    return () => this.deleting.delete(id)
  }

  private enqueue<T>(id: string, task: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(id) ?? Promise.resolve()).then(task)
    const settled = result.catch(() => undefined)
    this.tails.set(id, settled)
    void settled.finally(() => {
      if (this.tails.get(id) === settled) this.tails.delete(id)
    })
    return result
  }

  async flush(id: string) {
    await this.tails.get(id)
  }

  async projectedFile(id: string): Promise<string> {
    return this.enqueue(id, async () => {
      await this.project(id)
      if (this.sessions.canvasOutbox().some((task) => task.id === id))
        throw new Error("画布文件尚未写入，请稍后重试")
      const { workspace } = this.current(id)
      const filePath = join(await this.files.root(workspace, id), "canvas.json")
      if (!(await stat(filePath).catch(() => null))?.isFile())
        throw new Error("画布文件尚未写入，请稍后重试")
      return filePath
    })
  }

  current(id: string): { workspace: string; head: CanvasHead } {
    const session = this.manager.getSummary(id)
    const head = this.sessions.canvasHead(id)
    if (session.meta.kind !== "canvas" || !head || !session.workspacePath)
      throw new Error("画布会话不存在")
    return { workspace: session.workspacePath, head }
  }

  installImages(
    id: string,
    images: Awaited<ReturnType<typeof inspectCanvasImage>>[],
    check: () => void
  ) {
    return this.enqueue(id, () => {
      const assertCurrent = () => {
        this.assertEditable(id)
        check()
      }
      assertCurrent()
      return this.images.install(this.current(id).workspace, id, images, assertCurrent)
    })
  }

  imageReferences(id: string, images: readonly CanvasImageInput[]) {
    return this.images.references(this.current(id).workspace, id, images)
  }

  imageBytes(id: string, assetId: string) {
    return this.images.bytes(this.current(id).workspace, id, assetId)
  }

  async readReadOnlySummary(id: string, options: { selection?: string[] } = {}) {
    const { workspace, head } = this.current(id)
    const document = await this.files.read(workspace, id, head.revision, head.sha256)
    const graph = document.scene.graph as {
      rootId?: string
      nodes?: { entries?: Array<[string, Record<string, unknown>]> }
    }
    const entries = Array.isArray(graph.nodes?.entries) ? graph.nodes.entries : []
    const selected = new Set(options.selection ?? [])
    const nodes = entries.slice(0, 100).map(([id, node]) => ({
      id,
      name: typeof node.name === "string" ? node.name : id,
      type: typeof node.type === "string" ? node.type : "unknown",
      parentId: typeof node.parentId === "string" ? node.parentId : null,
      text: typeof node.text === "string" ? node.text.slice(0, 240) : "",
      x: typeof node.x === "number" ? node.x : 0,
      y: typeof node.y === "number" ? node.y : 0,
      width: typeof node.width === "number" ? node.width : 0,
      height: typeof node.height === "number" ? node.height : 0,
      selected: selected.has(id)
    }))
    const pages = entries
      .filter(([, node]) => node.type === "CANVAS" || node.type === "PAGE")
      .slice(0, 12)
      .map(([id, node]) => ({ id, name: typeof node.name === "string" ? node.name : id }))
    let textBytes = 0
    const text = nodes.flatMap((node) => {
      if (!node.text || textBytes >= 4_000) return []
      const remaining = 4_000 - textBytes
      const value = node.text.slice(0, remaining)
      textBytes += value.length
      return [{ id: node.id, text: value }]
    })
    return {
      revision: head.revision,
      pageId: document.scene.pageId || "unknown",
      selection: options.selection?.slice(0, 50) ?? "unknown",
      pages,
      layers: nodes,
      text,
      truncated: entries.length > 100
    }
  }

  async replay(sessionId?: string) {
    await Promise.all(
      this.sessions
        .canvasOutbox()
        .filter((task) => sessionId === undefined || task.id === sessionId)
        .map(({ id }) => id)
        .filter((id, index, list) => list.indexOf(id) === index)
        .map((id) => this.enqueue(id, () => this.project(id)))
    )
  }

  private async project(id: string) {
    for (const task of this.sessions.canvasOutbox().filter((task) => task.id === id)) {
      try {
        if (task.kind === "remove") {
          const session = this.sessions.canvasHead(id) ? this.manager.get(id) : null
          if (session?.workspacePath !== task.workspace) await this.files.remove(task.workspace, id)
        } else {
          const { workspace, head } = this.current(id)
          if (workspace === task.workspace && head.revision === task.revision)
            await this.files.project(workspace, id, head.revision, head.sha256)
        }
        this.sessions.completeCanvasProjection(id, task.kind, task.workspace, task.revision)
      } catch (error) {
        console.warn("[Design Canvas] Filesystem projection pending", id, error)
      }
    }
  }

  create(
    options: DesignCreationOptions & {
      requestId: string
      workspace: string
      workspaceParentPath?: string
      groupPosition?: number
      preferredModelId?: string
      source?: CanvasSourceKind
      title?: string
      designSystem?: Pick<DesignSystemInfo, "id" | "name" | "category">
      scene?: string | CanvasSceneTransfer
      diagnostics?: CanvasDiagnostic[]
      preview?: Uint8Array
      signal?: AbortSignal
      requirementImport?: {
        origin?: DesignRequirementOrigin
        conversion?: boolean
        comparisonScene?: string | CanvasSceneTransfer
        packageKind?: "html" | "zip"
      }
    }
  ) {
    if (typeof options.requestId !== "string" || !/^[\w-]{1,128}$/.test(options.requestId))
      throw new Error("无效的创建请求")
    const id = "ds_canvas_" + canvasHash(options.requestId).slice(0, 32)
    return this.enqueue(id, async () => {
      options.signal?.throwIfAborted()
      if (this.sessions.wasDeleted(id)) throw new Error("设计会话已删除")
      const parent = this.workspaces?.parent(options.workspaceParentPath)
      const target = parent ? join(parent, id) : await resolveCanvasWorkspace(options.workspace)
      const existing = this.sessions.canvasHead(id)
      if (existing) {
        const session = this.manager.get(id)
        if (session.workspacePath !== target || existing.source !== (options.source ?? "blank"))
          throw new Error("创建请求 ID 已使用")
        this.manager.assertCreationMatches(id, {
          groupId: options.groupId,
          initialSettings: options.initialSettings,
          designSystemId: options.designSystem?.id,
          preferredModelId: options.preferredModelId
        })
        return session
      }
      if (options.groupId != null) this.sessions.requireGroup(options.groupId)
      const transfer = typeof options.scene === "string"
        ? { json: options.scene }
        : options.scene
      const scene = transfer ? parseCanvasScene(transfer.json) : EMPTY_CANVAS_SCENE
      const images = cloneCanvasBinaryImages(transfer?.images)
      options.signal?.throwIfAborted()
      const workspace = this.workspaces?.allocate(id, parent) ?? target
      let snapshot: DesignSessionSnapshot
      let reserved = false
      try {
        await this.files.reserve(workspace, id)
        reserved = true
        const { sha256 } = await this.files.publish(workspace, id, 0, scene, images)
        options.signal?.throwIfAborted()
        if (options.diagnostics)
          await this.files.writeDiagnostics(workspace, id, 0, options.diagnostics)
        if (options.preview) await this.files.writePreview(workspace, id, 0, options.preview)
        options.signal?.throwIfAborted()
        const source = options.source ?? "blank"
        const importSource = options.requirementImport
        let origin = importSource?.conversion
          ? importSource.origin
          : canvasRequirementOrigin(source, importSource?.packageKind)
        if (origin?.generationScope === "delta") {
          if (importSource?.comparisonScene) {
            const idForBaseline = randomUUID()
            const directory = await this.files.root(workspace, id)
            const comparison = typeof importSource.comparisonScene === "string"
              ? { json: importSource.comparisonScene, images: {} }
              : importSource.comparisonScene
            const baseline = normalizeCanvasSceneBundle(
              parseCanvasScene(comparison.json),
              comparison.images
            )
            const assets: Record<string, { sha256: string; ext: "bin"; bytes: number }> = Object.create(null)
            const files: Array<{ path: string; data: string | Uint8Array }> = [
              { path: "scene.json", data: JSON.stringify({ schemaVersion: 1, revision: 0, scene: baseline.scene, assets }) }
            ]
            const written = new Set<string>()
            for (const [key, bytes] of Object.entries(baseline.images)) {
              const sha256 = canvasHash(bytes)
              assets[key] = { sha256, ext: "bin", bytes: bytes.byteLength }
              const path = `assets/${sha256}.bin`
              if (!written.has(path)) {
                written.add(path)
                files.push({ path, data: bytes })
              }
            }
            files[0] = { path: "scene.json", data: JSON.stringify({ schemaVersion: 1, revision: 0, scene: baseline.scene, assets }) }
            const sealed = await writeDesignSourceBundle(
              join(directory, REQUIREMENT_BASELINES_DIR),
              idForBaseline,
              "scene.json",
              files,
              options.signal
            )
            origin = {
              ...origin,
              baseline: { id: idForBaseline, kind: "canvas", revision: 0, sha256: sealed.sha256 }
            }
          } else if (!importSource?.conversion) {
            origin = {
              ...origin,
              baseline: { id: "revision-0", kind: "canvas", revision: 0, sha256 }
            }
          }
        }
        if (origin) origin = { ...origin, importedAt: new Date().toISOString(), messageBoundary: 0 }
        const canvas = { source, revision: 0, previewRevision: options.preview ? 0 : undefined }
        const now = Date.now()
        snapshot = this.manager.create(
          {
            id,
            workspacePath: workspace,
            groupId: options.groupId,
            groupPosition: options.groupPosition,
            initialSettings: options.initialSettings,
            preferredModelId: options.preferredModelId,
            workspacePolicyVersion: this.workspaces ? DESIGN_WORKSPACE_POLICY_VERSION : undefined,
            meta: {
              id,
              kind: "canvas",
              title: options.title || "离线画布",
              ...(source !== "blank" && options.title ? { titleOverride: options.title } : {}),
              createdAt: now,
              updatedAt: now,
              canvas,
              designSystemId: options.designSystem?.id,
              designSystemName: options.designSystem?.name,
              designSystemCategory: options.designSystem?.category
            },
            state: {
              ...createDesignState(),
              canvas,
              selectedModelId: this.defaultModel(options.preferredModelId),
              selectedDesignSystemId: options.designSystem?.id ?? null
            }
          },
          false,
          {
            baseRevision: null,
            revision: 0,
            sha256,
            source,
            cursor: 0,
            tip: 0,
            previewRevision: canvas.previewRevision ?? null
          },
          origin
        )
      } catch (error) {
        if (!this.sessions.canvasHead(id)) {
          if (reserved) await this.files.remove(workspace, id).catch(() => undefined)
          this.workspaces?.discardEmpty(workspace)
        } else {
          this.workspaces?.commitAllocation(workspace)
        }
        throw error
      }
      this.workspaces?.commitAllocation(workspace)
      await this.project(id)
      return snapshot
    })
  }

  promote(
    id: string,
    workspace: string,
    start: (workspace: string, commit?: CanvasCommit) => DesignSessionSnapshot
  ) {
    checkCanvasId(id)
    return this.enqueue(id, async () => {
      if (this.sessions.wasDeleted(id)) throw new Error("设计会话已删除")
      const resolved = await resolveCanvasWorkspace(workspace)
      if (this.sessions.canvasHead(id)) return start(resolved)
      this.workspaces?.assertArtifactDirectories(resolved, id)
      let result: DesignSessionSnapshot
      try {
        const { sha256 } = await this.files.publish(resolved, id, 0, EMPTY_CANVAS_SCENE)
        result = start(resolved, {
          baseRevision: null,
          revision: 0,
          sha256,
          source: "blank",
          cursor: 0,
          tip: 0,
          previewRevision: null
        })
      } catch (error) {
        if (!this.sessions.canvasHead(id))
          await this.files.discardRevision(resolved, id, 0).catch(() => undefined)
        throw error
      }
      await this.project(id)
      return result
    })
  }

  load(id: string) {
    return this.enqueue(id, async () => {
      const { workspace, head } = this.current(id)
      const doc = await this.files.read(workspace, id, head.revision, head.sha256)
      const hydrated = await this.files.hydrate(workspace, doc)
      const diagnostics = await this.files.readDiagnostics(workspace, id, head.revision)
      return { head, json: JSON.stringify(hydrated.scene), images: hydrated.images, diagnostics }
    })
  }

  /** Read the latest validated scene for static host-side flow analysis. */
  async readFlowDocument(id: string): Promise<CanvasDocument | null> {
    return this.enqueue(id, async () => {
      const summary = this.manager.getSummary(id)
      if (summary.meta.kind !== "canvas" || !summary.workspacePath) return null
      const head = this.sessions.canvasHead(id)
      if (!head) return null
      return this.files.read(summary.workspacePath, id, head.revision, head.sha256)
    })
  }

  readRequirementDocument(id: string) {
    return this.enqueue(id, async () => {
      this.assertEditable(id)
      const { workspace, head } = this.current(id)
      const document = await this.files.read(workspace, id, head.revision, head.sha256)
      await this.files.verifyRequirementAssets(workspace, document)
      await this.project(id)
      const file = join(await this.files.root(workspace, id), "canvas.json")
      const projected = await lstat(file)
      if (
        !projected.isFile() ||
        projected.size !== Buffer.byteLength(JSON.stringify(document)) ||
        canvasHash(await readFile(file)) !== head.sha256
      )
        throw new Error("画布产物尚未同步到已提交修订")

      const origin = classifyRequirementOrigin(this.manager.get(id))
      const ref = origin?.generationScope === "delta" ? origin.baseline : undefined
      let legacyBaseline
      if (
        (ref?.kind === "canvas" && ref.id === "revision-0") ||
        (!ref && !this.manager.get(id).state.requirementOrigin && head.source === "url")
      ) {
        try {
          legacyBaseline = await this.files.read(
            workspace,
            id,
            0,
            ref?.sha256 ?? (head.revision === 0 ? head.sha256 : undefined)
          )
          await this.files.verifyRequirementAssets(workspace, legacyBaseline)
        } catch {
          legacyBaseline = undefined
        }
      }
      const preview =
        head.previewRevision === head.revision
          ? await this.files.readPreview(workspace, id, head.revision).catch(() => null)
          : null
      document.scene = mapCanvasSceneLayers(document.scene, "restore")
      if (legacyBaseline)
        legacyBaseline.scene = mapCanvasSceneLayers(legacyBaseline.scene, "restore")
      return {
        document,
        file,
        assetRoot: await this.files.assetsDirectory(workspace, id),
        legacyBaseline,
        preview: preview ?? undefined
      }
    })
  }

  describeCommittedArtboards(
    id: string,
    expectedWorkspace: string,
    pageId?: string,
    signal?: AbortSignal
  ) {
    return this.enqueue(id, async () => {
      signal?.throwIfAborted()
      const { head, workspace } = this.current(id)
      if (this.deleting.has(id) || workspace !== expectedWorkspace) {
        throw new CodegenError("UNAVAILABLE", "Canvas workspace changed", true)
      }
      const { scene } = await this.files.read(workspace, id, head.revision, head.sha256)
      signal?.throwIfAborted()
      type Node = { name: string; type: string; visible: boolean; childIds: string[] }
      const field = scene.graph.nodes as { entries?: Array<[string, Node]> } | undefined
      const nodes = new Map(field?.entries ?? [])
      const items: DesignArtboardItem[] = []
      for (const [id, page] of nodes) {
        if (page.type !== "CANVAS" || (pageId !== undefined && pageId !== id)) continue
        for (const nodeId of page.childIds) {
          const node = nodes.get(nodeId)
          if (node?.visible && CODEGEN_ARTBOARDS.has(node.type)) {
            items.push({ pageId: id, pageName: page.name, nodeId, name: node.name })
          }
        }
      }
      if (pageId !== undefined && nodes.get(pageId)?.type !== "CANVAS") {
        throw new CodegenError("NOT_FOUND", "Canvas page is unavailable")
      }
      return { revision: head.revision, items }
    })
  }

  pinCodegenSnapshot(
    id: string,
    expected: { workspace: string; revision: number; pageId: string; sha256?: string },
    scope: CodegenScope,
    directory: string,
    signal: AbortSignal
  ) {
    return this.enqueue(id, async () => {
      signal.throwIfAborted()
      const { head, workspace } = this.current(id)
      if (
        this.deleting.has(id) ||
        workspace !== expected.workspace ||
        head.revision !== expected.revision ||
        (expected.sha256 !== undefined && head.sha256 !== expected.sha256)
      ) {
        throw new CodegenError("UNAVAILABLE", "Canvas revision or workspace changed", true)
      }
      return this.files.pinCodegen(
        workspace,
        {
          sessionId: id,
          pageId: expected.pageId,
          revision: head.revision,
          snapshotSha256: head.sha256
        },
        scope,
        directory,
        signal
      )
    })
  }

  private checkCommand(
    id: string,
    commandId: string,
    hash: string,
    baseRevision: number,
    head: CanvasHead
  ) {
    if (typeof commandId !== "string" || !/^[\w-]{1,128}$/.test(commandId))
      throw new Error("无效的画布命令 ID")
    const receipt = this.sessions.canvasReceipt(id, commandId)
    if (receipt) {
      if (receipt.hash !== hash) throw new Error("画布命令 ID 已使用")
      return receipt
    }
    if (baseRevision !== head.revision) throw new Error("画布修订冲突")
    return null
  }

  batchReceipt(id: string, commandId: string, hash: string) {
    const receipt = this.sessions.canvasReceipt(id, commandId)
    if (receipt && receipt.hash !== hash && !receipt.hash.startsWith(hash + ":"))
      throw new Error("画布命令 ID 已使用")
    return receipt?.result
  }

  commitCandidate(
    id: string,
    commandId: string,
    baseRevision: number,
    transfer: string | CanvasSceneTransfer,
    batch?: {
      hash: string
      result: CanvasBatchResult
      runId?: string
      signal?: AbortSignal
      sectionId?: string
    }
  ) {
    const payload = typeof transfer === "string" ? { json: transfer } : transfer
    const scene = parseCanvasScene(payload.json)
    const images = cloneCanvasBinaryImages(payload.images)
    return this.enqueue(id, async () => {
      if (!batch?.runId) this.assertEditable(id)
      batch?.signal?.throwIfAborted()
      const { workspace, head } = this.current(id)
      const binaryFingerprint = await canvasBinaryImageFingerprint(images)
      const hash = batch
        ? `${batch.hash}:${binaryFingerprint}`
        : canvasHash(JSON.stringify([baseRevision, payload.json, binaryFingerprint]))
      const receipt = this.checkCommand(id, commandId, hash, baseRevision, head)
      if (receipt) return receipt.revision
      if (batch?.runId && batch.sectionId) {
        const progress = this.manager.get(id).state.canvasRun
        if (progress?.runId !== batch.runId || !progress.sections?.includes(batch.sectionId))
          throw new Error("画布区块未登记")
        if (progress.completedSections?.includes(batch.sectionId))
          throw new Error("画布区块已完成，请直接定位图层修复")
      }
      if (scene.revision !== baseRevision + 1) throw new Error("画布候选修订无效")
      const revision = head.revision + 1
      const { sha256 } = await this.files.publish(workspace, id, revision, scene, images)
      if (batch?.signal?.aborted) {
        await this.files.discardRevision(workspace, id, revision)
        batch.signal.throwIfAborted()
      }
      this.manager.commitCanvas(id, {
        ...head,
        baseRevision,
        revision,
        sha256,
        cursor: head.cursor + 1,
        tip: head.cursor + 1,
        step: { before: baseRevision, after: revision },
        receipt: { commandId, hash, result: batch?.result },
        runId: batch?.runId,
        sectionId: batch?.sectionId
      })
      await this.project(id)
      return revision
    })
  }

  insertArtboard(
    id: string,
    commandId: string,
    baseRevision: number,
    fingerprint: string,
    signal: AbortSignal,
    merge: (
      bundle: CanvasSceneBundle
    ) => Promise<{ scene: SerializedCanvasScene; images: CanvasBinaryImages; diagnostics: CanvasDiagnostic[] }>,
    expectedWorkspacePath?: string
  ): Promise<CanvasDomInsertResult> {
    return this.enqueue(id, async () => {
      this.assertEditable(id)
      signal.throwIfAborted()
      const { head, workspace } = this.current(id)
      const receipt = this.sessions.canvasReceipt(id, commandId)
      if (receipt) {
        if (receipt.hash !== fingerprint) throw new Error("画布命令 ID 已使用")
        return { status: "inserted", revision: receipt.revision }
      }
      if (expectedWorkspacePath !== undefined && workspace !== expectedWorkspacePath)
        throw new Error("画布工作目录已切换，请重新导入")
      if (head.revision !== baseRevision) return { status: "conflict", revision: head.revision }
      const current = await this.files.read(workspace, id, head.revision, head.sha256)
      const candidate = await merge(await this.files.hydrate(workspace, current))
      const revision = head.revision + 1
      const scene = parseCanvasScene(JSON.stringify(candidate.scene))
      const images = cloneCanvasBinaryImages(candidate.images)
      if (scene.revision !== revision) throw new Error("画布候选修订无效")
      signal.throwIfAborted()
      try {
        const { sha256 } = await this.files.publish(workspace, id, revision, scene, images)
        await this.files.writeDiagnostics(workspace, id, revision, candidate.diagnostics)
        signal.throwIfAborted()
        this.manager.commitCanvas(id, {
          ...head,
          baseRevision,
          revision,
          sha256,
          cursor: head.cursor + 1,
          tip: head.cursor + 1,
          step: { before: baseRevision, after: revision },
          receipt: { commandId, hash: fingerprint }
        })
      } catch (error) {
        const latest = this.sessions.canvasHead(id)
        if (!latest || latest.revision < revision) {
          await Promise.allSettled([
            this.files.discardRevision(workspace, id, revision),
            this.files.discardDiagnostics(workspace, id, revision)
          ])
        }
        if (latest && latest.revision !== baseRevision) {
          const committed = this.sessions.canvasReceipt(id, commandId)
          if (committed?.hash === fingerprint)
            return { status: "inserted", revision: committed.revision }
          return { status: "conflict", revision: latest.revision }
        }
        throw error
      }
      await this.project(id)
      return { status: "inserted", revision }
    })
  }

  history(id: string, action: "undo" | "redo", commandId: string, baseRevision: number) {
    if (action !== "undo" && action !== "redo") throw new Error("无效的历史操作")
    const hash = canvasHash(JSON.stringify([action, baseRevision]))
    return this.enqueue(id, async () => {
      this.assertEditable(id)
      const { workspace, head } = this.current(id)
      const receipt = this.checkCommand(id, commandId, hash, baseRevision, head)
      if (receipt) return receipt.revision
      const undo = action === "undo"
      const step = this.sessions.canvasHistory(id, undo ? head.cursor : head.cursor + 1)
      if (!step || (undo ? head.cursor === 0 : head.cursor >= head.tip)) return head.revision
      const source = await this.files.read(workspace, id, undo ? step.before : step.after)
      const revision = head.revision + 1
      const hydrated = await this.files.hydrate(workspace, source)
      const { sha256 } = await this.files.publish(workspace, id, revision, hydrated.scene, hydrated.images)
      this.manager.commitCanvas(id, {
        ...head,
        baseRevision,
        revision,
        sha256,
        cursor: head.cursor + (undo ? -1 : 1),
        receipt: { commandId, hash }
      })
      await this.project(id)
      return revision
    })
  }

  preview(id: string, revision?: number) {
    const { workspace, head } = this.current(id)
    const target = revision ?? head.previewRevision
    return target == null || target > head.revision
      ? null
      : this.files.readPreview(workspace, id, target)
  }

  savePreview(id: string, revision: number, png: Uint8Array) {
    return this.enqueue(id, async () => {
      const { workspace, head } = this.current(id)
      if (revision !== head.revision || head.previewRevision === revision) return
      await this.files.writePreview(workspace, id, revision, png)
      this.manager.commitCanvas(id, { ...head, baseRevision: revision, previewRevision: revision })
      await this.project(id)
    })
  }

  async interactivePreview(id: string, options: Omit<CanvasInteractivePreviewRequest, "sessionId" | "sceneJson" | "images"> = {}): Promise<CanvasInteractivePreviewArtifact> {
    const loaded = await this.load(id)
    const requestedRevision = options.revision ?? loaded.head.revision
    if (requestedRevision !== loaded.head.revision) throw new Error("画布修订已变化，请重新加载预览")
    const mode = options.mode ?? "manifest"
    const requestKey = JSON.stringify({ revision: requestedRevision, flowId: options.flowId ?? "", mode, screenIds: [...(options.screenIds ?? [])].sort(), overlayIds: [...(options.overlayIds ?? [])].sort() })
    const bucket = this.previewRuns.get(id) ?? new Map<string, { revision: number; controller: AbortController; promise: Promise<CanvasInteractivePreviewArtifact> }>()
    this.previewRuns.set(id, bucket)
    const existing = bucket.get(requestKey)
    if (existing) return existing.promise
    for (const [key, run] of bucket) if (run.revision !== requestedRevision) {
      run.controller.abort()
      bucket.delete(key)
    }
    const controller = new AbortController()
    const promise = runInteractivePreview({
      ...options,
      sessionId: id,
      revision: requestedRevision,
      sceneJson: loaded.json,
      images: loaded.images
    }, controller.signal).then((artifact) => {
      if (this.current(id).head.revision !== requestedRevision) throw new Error("画布在预览编译期间发生变化")
      return artifact
    }).finally(() => {
      if (bucket.get(requestKey)?.promise === promise) bucket.delete(requestKey)
      if (!bucket.size) this.previewRuns.delete(id)
    })
    bucket.set(requestKey, { revision: requestedRevision, controller, promise })
    return promise
  }

  move(id: string, target: string, workspacePolicyVersion?: number, retainOldWorkspace = false) {
    return this.enqueue(id, async () => {
      this.assertEditable(id, true)
      const { workspace, head } = this.current(id)
      const destination = await realpath(target)
      if (destination === workspace || isSameGitWorkspacePath(destination, workspace))
        return this.manager.get(id)
      this.workspaces?.assertArtifactDirectories(destination, id, true)
      await this.project(id)
      await this.files.copy(workspace, destination, id)
      let snapshot
      try {
        const copied = await this.files.read(destination, id, head.revision, head.sha256)
        await this.files.hydrate(destination, copied)
        await this.images.verify(destination, id)
        const origin = this.manager.get(id).state.requirementOrigin
        if (origin?.generationScope === "delta" && origin.baseline?.kind === "canvas") {
          if (origin.baseline.id === "revision-0") {
            const original = await this.files.read(destination, id, 0, origin.baseline.sha256)
            await this.files.verifyRequirementAssets(destination, original)
          } else {
            await readRequirementBaseline(await this.files.root(destination, id), origin.baseline)
          }
        }
        const commit: CanvasCommit = {
          ...head,
          baseRevision: head.revision,
          oldWorkspace: workspace,
          retainOldWorkspace
        }
        this.assertEditable(id, true)
        snapshot = this.manager.commitCanvas(id, commit, destination, workspacePolicyVersion)
      } catch (error) {
        await this.files.remove(destination, id)
        throw error
      }
      await this.project(id)
      return snapshot
    })
  }

  remove(id: string) {
    return this.enqueue(id, async () => {
      const { workspace } = this.current(id)
      this.manager.remove(id, workspace)
      await this.project(id)
    })
  }
}
