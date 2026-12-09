import { createHash, randomUUID } from "node:crypto"
import { cp, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type {
  CanvasAssetRef,
  CanvasDiagnostic,
  CanvasDocument,
  SerializedCanvasScene
} from "../../../../shared/design-canvas"

const MAX_DOCUMENT = 32 * 1024 * 1024
const MAX_ASSETS = 256 * 1024 * 1024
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
  return scene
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

  async publish(workspace: string, id: string, revision: number, scene: SerializedCanvasScene) {
    const path = await this.revisionFile(workspace, id, revision, true)
    const directory = await this.assetsDirectory(workspace, id, true)
    const assets: Record<string, CanvasAssetRef> = Object.create(null)
    const images = scene.graph.images as
      | { entries?: Array<[string, { entries?: number[] }]> }
      | undefined
    let total = 0
    for (const [key, value] of images?.entries ?? []) {
      const data = value?.entries
      if (
        typeof key !== "string" ||
        !Array.isArray(data) ||
        data.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
      )
        throw new Error("画布图片编码无效")
      total += data.length
      if (total > MAX_ASSETS) throw new Error("画布资源超过大小限制")
      const bytes = Buffer.from(data)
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
      scene: {
        ...scene,
        revision,
        graph: images
          ? { ...scene.graph, images: { $canvasType: "map", entries: [] } }
          : scene.graph
      }
    }
    const json = JSON.stringify(document)
    if (Buffer.byteLength(json) > MAX_DOCUMENT) throw new Error("画布快照超过大小限制")
    await writeCanvasFile(path, json)
    return { sha256: canvasHash(json), document }
  }

  async discardRevision(workspace: string, id: string, revision: number) {
    await rm(await this.revisionFile(workspace, id, revision), { force: true })
  }

  async read(workspace: string, id: string, revision: number, sha256?: string) {
    const path = await this.revisionFile(workspace, id, revision)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > MAX_DOCUMENT) throw new Error("无效的画布快照")
    const data = await readFile(path)
    if (sha256 && canvasHash(data) !== sha256) throw new Error("画布修订校验失败")
    const document = JSON.parse(data.toString("utf8")) as CanvasDocument
    if (document.schemaVersion !== 1 || document.revision !== revision || document.sessionId !== id)
      throw new Error("画布快照与提交指针不匹配")
    return document
  }

  async hydrate(workspace: string, doc: CanvasDocument): Promise<SerializedCanvasScene> {
    const entries = Object.entries(doc.assets)
    if (!entries.length) return doc.scene
    const directory = join(await this.root(workspace, doc.sessionId), "assets")
    await ensureDirectory(directory, false)
    let total = 0
    const images: Array<[string, { $canvasType: string; entries: number[] }]> = []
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
      images.push([key, { $canvasType: "bytes", entries: Array.from(bytes) }])
    }
    return {
      ...doc.scene,
      graph: { ...doc.scene.graph, images: { $canvasType: "map", entries: images } }
    }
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
