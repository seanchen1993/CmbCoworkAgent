import { createHash, randomUUID } from "node:crypto"
import {
  CANVAS_MAX_ASSETS_BYTES,
  CANVAS_SCENE_BYTES,
  assertNoMixedCanvasImageTransports,
  cloneCanvasBinaryImages,
  mapCanvasSceneLayers
} from "../../../../shared/design-canvas-scene"
import { cp, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { CodegenError, type CodegenScope, type Source } from "../../../../shared/design-codegen"
import type {
  CanvasAssetRef,
  CanvasBinaryImages,
  CanvasDiagnostic,
  CanvasDocument,
  CanvasSceneBundle,
  SerializedCanvasScene
} from "../../../../shared/design-canvas"

const MAX_DOCUMENT = CANVAS_SCENE_BYTES
// The scene budget is structural JSON only. A revision file also contains a
// small wrapper and an asset manifest, so keep a bounded metadata allowance
// outside that dedicated scene budget.
const MAX_REVISION = MAX_DOCUMENT + 2 * 1024 * 1024
export const MAX_ASSETS = CANVAS_MAX_ASSETS_BYTES
export const canvasHash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex")

export function checkCanvasId(id: string) {
  if (typeof id !== "string" || !/^ds_[a-zA-Z0-9_-]{1,120}$/.test(id))
    throw new Error("画布会话 ID 无效")
}

export function parseCanvasScene(json: string): SerializedCanvasScene {
  if (typeof json !== "string" || Buffer.byteLength(json) > MAX_DOCUMENT)
    throw new Error("画布文档超过大小限制")
  const scene = JSON.parse(json) as SerializedCanvasScene
  if (
    scene?.version !== 1 ||
    !Number.isSafeInteger(scene.revision) ||
    scene.revision < 0 ||
    typeof scene.pageId !== "string" ||
    !scene.graph ||
    typeof scene.graph !== "object" ||
    Array.isArray(scene.graph)
  ) {
    throw new Error("画布文档格式无效")
  }
  return mapCanvasSceneLayers(scene, "validate")
}

type EncodedImage = { $canvasType?: string; entries?: unknown }
type EncodedImageMap = { $canvasType?: string; entries?: unknown }

function extractInlineImages(scene: SerializedCanvasScene): CanvasBinaryImages {
  const field = scene.graph.images as EncodedImageMap | undefined
  if (!field || field.$canvasType !== "map" || !Array.isArray(field.entries))
    return Object.create(null) as CanvasBinaryImages
  const output = Object.create(null) as CanvasBinaryImages
  const seen = new Set<string>()
  for (const entry of field.entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string")
      throw new Error("画布图片编码无效")
    const value = entry[1] as EncodedImage
    if (value?.$canvasType !== "bytes" || !Array.isArray(value.entries) ||
        value.entries.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255))
      throw new Error("画布图片编码无效")
    if (seen.has(entry[0])) throw new Error("画布图片编码无效")
    seen.add(entry[0])
    output[entry[0]] = Uint8Array.from(value.entries as number[])
  }
  return output
}

function normalizeSceneImages(
  scene: SerializedCanvasScene,
  images?: CanvasBinaryImages
): CanvasSceneBundle {
  const inline = extractInlineImages(scene)
  assertNoMixedCanvasImageTransports(Object.keys(inline).length > 0, images)
  const binary = cloneCanvasBinaryImages(
    images && Object.keys(images).length ? images : inline,
    MAX_ASSETS
  )
  return {
    scene: { ...scene, graph: { ...scene.graph, images: { $canvasType: "map", entries: [] } } },
    images: binary
  }
}

export function normalizeCanvasSceneBundle(
  scene: SerializedCanvasScene,
  images?: CanvasBinaryImages
): CanvasSceneBundle {
  return normalizeSceneImages(scene, images)
}

async function ensureDirectory(path: string, create: boolean) {
  if (create)
    await mkdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    })
  if (!(await lstat(path)).isDirectory()) throw new Error("画布路径包含非目录或符号链接")
}

export async function writeCanvasFile(path: string, bytes: string | Uint8Array) {
  const temp = path + "." + randomUUID() + ".tmp"
  try {
    const handle = await open(temp, "wx", 0o600)
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, path)
        return
      } catch (error) {
        if (
          process.platform !== "win32" ||
          attempt >= 4 ||
          !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
        )
          throw error
        await delay(20 * (attempt + 1))
      }
    }
  } finally {
    await rm(temp, { force: true })
  }
}

function imageExtension(bytes: Buffer): CanvasAssetRef["ext"] {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png"
  if (bytes[0] === 255 && bytes[1] === 216) return "jpg"
  if (bytes.toString("ascii", 0, 3) === "GIF") return "gif"
  if (bytes.toString("ascii", 8, 12) === "WEBP") return "webp"
  return "bin"
}

export const CODEGEN_ARTBOARDS = new Set(["FRAME", "SECTION", "COMPONENT", "COMPONENT_SET"])

export interface PinnedCodegenSnapshot {
  directory: string
  source: Source
  images: Record<string, CanvasAssetRef>
}

export function codegenSnapshotRoots(scene: SerializedCanvasScene, pageId: string, scope: CodegenScope) {
  type Node = { id: string; name: string; type: string; visible: boolean; childIds: string[] }
  const field = scene.graph.nodes as { entries?: [string, Node][] } | undefined
  const nodes = new Map(field?.entries ?? [])
  const page = nodes.get(pageId)
  const requested = new Set(scope.nodeIds)
  if (!requested.size) throw new CodegenError("INVALID_INPUT", "Choose layers or artboards to generate")
  if (page?.type !== "CANVAS" || requested.size !== scope.nodeIds.length) {
    throw new CodegenError("UNAVAILABLE", "Canvas scope changed", true)
  }
  const roots: string[] = []
  const visited = new Set<string>()
  const pending = page.childIds.slice().reverse().map(id => ({ id, covered: false, top: true }))
  while (pending.length) {
    const { id, covered, top } = pending.pop()!
    const node = nodes.get(id)
    if (!node || visited.has(id)) throw new CodegenError("UNAVAILABLE", "Invalid canvas hierarchy", true)
    visited.add(id)
    const selected = requested.delete(id)
    if (selected && scope.kind === "selected-artboards" &&
      (!top || !node.visible || !CODEGEN_ARTBOARDS.has(node.type))) {
      throw new CodegenError("UNAVAILABLE", "An artboard changed", true)
    }
    if (selected && !covered) roots.push(id)
    for (let i = node.childIds.length - 1; i >= 0; i--) {
      pending.push({ id: node.childIds[i], covered: covered || selected, top: false })
    }
  }
  if (requested.size) throw new CodegenError("UNAVAILABLE", "Selection is outside the current page", true)
  if (roots.length > 250) throw new CodegenError("LIMIT_EXCEEDED", "Choose at most 250 independent roots")
  return roots
}

export class CanvasDocumentStore {
  async root(workspace: string, id: string, create = false) {
    checkCanvasId(id)
    if (!isAbsolute(workspace)) throw new Error("请选择绝对工作区路径")
    const base = join(workspace, ".cmb-design")
    await ensureDirectory(base, create)
    const root = join(base, id)
    await ensureDirectory(root, create)
    return root
  }

  async reserve(workspace: string, id: string) {
    checkCanvasId(id)
    if (!isAbsolute(workspace)) throw new Error("请选择绝对工作区路径")
    const base = join(workspace, ".cmb-design")
    await ensureDirectory(base, true)
    await mkdir(join(base, id), { mode: 0o700 })
  }

  async assetsDirectory(workspace: string, id: string, create = false) {
    const directory = join(await this.root(workspace, id), "assets")
    await ensureDirectory(directory, create)
    return directory
  }

  private async revisionFile(workspace: string, id: string, revision: number, create = false) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("画布修订号无效")
    const directory = join(await this.root(workspace, id, create), "revisions")
    await ensureDirectory(directory, create)
    return join(directory, revision + ".json")
  }

  async publish(
    workspace: string,
    id: string,
    revision: number,
    scene: SerializedCanvasScene,
    binaryImages?: CanvasBinaryImages
  ) {
    const normalized = normalizeSceneImages(scene, binaryImages)
    scene = normalized.scene
    const structuralScene: SerializedCanvasScene = {
      ...scene,
      revision,
      graph: { ...scene.graph, images: { $canvasType: "map", entries: [] } }
    }
    if (Buffer.byteLength(JSON.stringify(structuralScene)) > MAX_DOCUMENT)
      throw new Error("画布场景超过大小限制")
    const path = await this.revisionFile(workspace, id, revision, true)
    const directory = await this.assetsDirectory(workspace, id, true)
    const assets: Record<string, CanvasAssetRef> = Object.create(null)
    let total = 0
    for (const [key, value] of Object.entries(normalized.images)) {
      total += value.byteLength
      if (total > MAX_ASSETS) throw new Error("画布资源超过大小限制")
      const bytes = Buffer.from(value)
      const sha256 = canvasHash(bytes)
      const ext = imageExtension(bytes)
      const assetPath = join(directory, sha256 + "." + ext)
      const existing = await lstat(assetPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return null
      })
      if (existing && (!existing.isFile() || canvasHash(await readFile(assetPath)) !== sha256))
        throw new Error("画布资源校验失败")
      if (!existing) await writeCanvasFile(assetPath, bytes)
      assets[key] = { sha256, ext, bytes: bytes.length }
    }

    const document: CanvasDocument = {
      schemaVersion: 1,
      engineVersion: "0.17.0",
      sessionId: id,
      revision,
      assets,
      scene: structuralScene
    }
    const json = JSON.stringify(document)
    if (Buffer.byteLength(json) > MAX_REVISION) throw new Error("画布快照超过大小限制")
    await writeCanvasFile(path, json)
    return { sha256: canvasHash(json), document }
  }

  async discardRevision(workspace: string, id: string, revision: number) {
    await rm(await this.revisionFile(workspace, id, revision), { force: true })
  }

  private async readRevision(workspace: string, id: string, revision: number, sha256?: string) {
    const path = await this.revisionFile(workspace, id, revision)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > MAX_REVISION) throw new Error("无效的画布快照")
    const data = await readFile(path)
    if (sha256 && canvasHash(data) !== sha256) throw new Error("画布修订校验失败")
    const document = JSON.parse(data.toString("utf8")) as CanvasDocument
    if (document.schemaVersion !== 1 || document.revision !== revision || document.sessionId !== id ||
        document.scene?.version !== 1 || document.scene.revision !== revision)
      throw new Error("画布快照与提交指针不匹配")
    return { document, data }
  }

  async read(workspace: string, id: string, revision: number, sha256?: string) {
    return (await this.readRevision(workspace, id, revision, sha256)).document
  }

  async pinCodegen(
    workspace: string, source: Omit<Source, "nodeIds">, scope: CodegenScope,
    directory: string, signal: AbortSignal
  ): Promise<PinnedCodegenSnapshot> {
    const { sessionId, revision, snapshotSha256, pageId } = source
    const { document, data } = await this.readRevision(workspace, sessionId, revision, snapshotSha256)
    if (document.scene.revision !== revision) throw new CodegenError("UNAVAILABLE", "Canvas revision changed", true)
    const nodeIds = codegenSnapshotRoots(document.scene, pageId, scope)
    const staging = directory + "." + randomUUID()
    await mkdir(staging, { mode: 0o700 })
    try {
      await writeCanvasFile(join(staging, "revision.json"), data)
      const entries = Object.entries(document.assets)
      if (entries.length) {
        const assetDirectory = await this.assetsDirectory(workspace, sessionId)
        let total = 0
        const copied = new Set<string>()
        for (const [, ref] of entries) {
          signal.throwIfAborted()
          if (!/^[a-f0-9]{64}$/.test(ref.sha256) || !/^(png|jpg|gif|webp|bin)$/.test(ref.ext) ||
            !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || (total += ref.bytes) > MAX_ASSETS) {
            throw new CodegenError("LIMIT_EXCEEDED", "Invalid canvas image budget")
          }
          const name = ref.sha256 + "." + ref.ext
          if (copied.has(name)) continue
          const file = join(assetDirectory, name)
          const stat = await lstat(file)
          if (!stat.isFile() || stat.size !== ref.bytes) throw new Error("Canvas image size mismatch")
          const bytes = await readFile(file, { signal })
          if (bytes.byteLength !== ref.bytes || canvasHash(bytes) !== ref.sha256) throw new Error("Canvas image hash mismatch")
          await writeCanvasFile(join(staging, name), bytes)
          copied.add(name)
        }
      }
      signal.throwIfAborted()
      await rename(staging, directory)
      return { directory, source: { ...source, nodeIds }, images: document.assets }
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }

  async verifyRequirementAssets(workspace: string, document: CanvasDocument): Promise<void> {
    const root = await this.assetsDirectory(workspace, document.sessionId)
    const verified = new Set<string>()
    let total = 0
    for (const ref of Object.values(document.assets)) {
      if (!/^[a-f0-9]{64}$/.test(ref.sha256) || !/^(png|jpg|gif|webp|bin)$/.test(ref.ext) ||
          !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) throw new Error("画布资源声明无效")
      const filename = ref.sha256 + "." + ref.ext
      if (verified.has(filename)) continue
      const file = join(root, filename)
      const stats = await lstat(file)
      if (!stats.isFile() || stats.size !== ref.bytes || (total += stats.size) > MAX_ASSETS ||
          canvasHash(await readFile(file)) !== ref.sha256) throw new Error("画布资源缺失或校验失败")
      verified.add(filename)
    }
  }

  async hydrate(workspace: string, doc: CanvasDocument): Promise<CanvasSceneBundle> {
    const entries = Object.entries(doc.assets)
    if (!entries.length) return normalizeSceneImages(doc.scene)
    const directory = join(await this.root(workspace, doc.sessionId), "assets")
    await ensureDirectory(directory, false)
    let total = 0
    const images: CanvasBinaryImages = Object.create(null)
    for (const [key, ref] of entries) {
      if (
        !/^[a-f0-9]{64}$/.test(ref.sha256) ||
        !/^(png|jpg|gif|webp|bin)$/.test(ref.ext) ||
        !Number.isSafeInteger(ref.bytes) ||
        ref.bytes < 0 ||
        (total += ref.bytes) > MAX_ASSETS
      )
        throw new Error("画布资源引用无效")
      const path = join(directory, ref.sha256 + "." + ref.ext)
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size !== ref.bytes) throw new Error("画布资源无效")
      const bytes = await readFile(path)
      if (canvasHash(bytes) !== ref.sha256) throw new Error("画布资源校验失败")
      images[key] = Uint8Array.from(bytes)
    }
    return normalizeSceneImages(doc.scene, images)
  }

  async project(workspace: string, id: string, revision: number, sha256: string) {
    const document = await this.read(workspace, id, revision, sha256)
    await writeCanvasFile(
      join(await this.root(workspace, id), "canvas.json"),
      JSON.stringify(document)
    )
  }

  async writePreview(workspace: string, id: string, revision: number, png: Uint8Array) {
    if (png.byteLength > 16 * 1024 * 1024 || imageExtension(Buffer.from(png)) !== "png")
      throw new Error("无效的画布预览")
    const directory = join(await this.root(workspace, id), "previews")
    await ensureDirectory(directory, true)
    await writeCanvasFile(join(directory, revision + ".png"), png)
  }

  async readPreview(workspace: string, id: string, revision: number) {
    if (!Number.isSafeInteger(revision) || revision < 0) return null
    try {
      const directory = join(await this.root(workspace, id), "previews")
      await ensureDirectory(directory, false)
      const path = join(directory, revision + ".png")
      const stat = await lstat(path)
      return stat.isFile() && stat.size <= 16 * 1024 * 1024 ? readFile(path) : null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  }

  async writeDiagnostics(
    workspace: string,
    id: string,
    revision: number,
    diagnostics: CanvasDiagnostic[]
  ) {
    const directory = join(await this.root(workspace, id), "diagnostics")
    await ensureDirectory(directory, true)
    await writeCanvasFile(join(directory, revision + ".json"), JSON.stringify(diagnostics))
  }

  async readDiagnostics(workspace: string, id: string, revision: number): Promise<CanvasDiagnostic[]> {
    if (!Number.isSafeInteger(revision) || revision < 0) return []
    try {
      const path = join(await this.root(workspace, id), "diagnostics", revision + ".json")
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return []
      const value: unknown = JSON.parse(await readFile(path, "utf8"))
      if (!Array.isArray(value)) return []
      return value.filter((item): item is CanvasDiagnostic => {
        if (!item || typeof item !== "object") return false
        const diagnostic = item as Partial<CanvasDiagnostic>
        return typeof diagnostic.code === "string" &&
          (diagnostic.severity === "info" || diagnostic.severity === "warning" || diagnostic.severity === "error") &&
          typeof diagnostic.message === "string"
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
  }

  async discardDiagnostics(workspace: string, id: string, revision: number) {
    const directory = join(await this.root(workspace, id), "diagnostics")
    await ensureDirectory(directory, false)
    await rm(join(directory, revision + ".json"), { force: true })
  }

  async copy(from: string, to: string, id: string) {
    const source = await this.root(from, id)
    const base = join(to, ".cmb-design")
    await ensureDirectory(base, true)
    const final = join(base, id)
    const staging = join(base, id + "." + randomUUID() + ".move")
    try {
      await cp(source, staging, {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: async (path) => {
          const stat = await lstat(path)
          if (stat.isDirectory() || stat.isFile()) return true
          throw new Error("画布目录包含不支持的文件")
        }
      })
      if (
        await lstat(final).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false
            throw error
          }
        )
      )
        throw new Error("目标工作区已存在该画布")
      await rename(staging, final)
    } finally {
      await rm(staging, { force: true, recursive: true })
    }
  }

  async remove(workspace: string, id: string) {
    try {
      await rm(await this.root(workspace, id), { recursive: true, force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
}
