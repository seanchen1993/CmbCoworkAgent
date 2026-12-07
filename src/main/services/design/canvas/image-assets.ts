import { lstat, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import sharp from "sharp"
import {
  DESIGN_PAGE_ASSET_MAX_BYTES,
  DESIGN_PAGE_ASSET_MAX_FILES,
  DESIGN_PAGE_ASSET_MAX_PIXELS,
  DESIGN_PAGE_ASSET_SESSION_QUOTA
} from "../../../../shared/design-assets"
import type { CanvasImageInput, CanvasImageRef } from "../../../../shared/design-canvas"
import { openStableFileHandle, readStableFileHandleBounded } from "../../stable-file-handle"
import { CanvasDocumentStore, canvasHash, writeCanvasFile } from "./document-store"

export const CANVAS_IMAGE_MAX_BYTES = 4 * 1024 * 1024
const manifestName = "image-assets.json"
const assetIdPattern = /^[a-f0-9]{64}$/
const roles = new Set(["content-image", "brand-logo", "product-photo", "decorative"])

async function readBounded(root: string, path: string, limit: number) {
  const entry = await lstat(path, { bigint: true })
  if (!entry.isFile()) throw new Error("请选择普通图片文件")
  const opened = await openStableFileHandle(root, path, { rejectLeafSymlink: true })
  try {
    const current = await lstat(path, { bigint: true })
    if (
      !current.isFile() ||
      entry.dev !== opened.identity.device ||
      entry.ino !== opened.identity.inode ||
      current.dev !== entry.dev ||
      current.ino !== entry.ino
    )
      throw new Error("画布图片文件已变更")
    return await readStableFileHandleBounded(opened, limit)
  } finally {
    await opened.close()
  }
}

export async function inspectCanvasImage(file: string) {
  const original = await readBounded(dirname(file), file, DESIGN_PAGE_ASSET_MAX_BYTES)
  const image = sharp(original, {
    limitInputPixels: DESIGN_PAGE_ASSET_MAX_PIXELS,
    failOn: "warning"
  })
  const metadata = await image.metadata()
  if (
    !metadata.format ||
    !["png", "jpeg", "webp"].includes(metadata.format) ||
    (metadata.pages ?? 1) !== 1
  )
    throw new Error("请选择静态 PNG、JPEG 或 WebP 图片")
  const { data, info } = await image
    .autoOrient()
    .resize({
      width: 4096,
      height: 4096,
      fit: "inside",
      withoutEnlargement: true
    })
    .webp({ quality: 90 })
    .toBuffer({ resolveWithObject: true })
  if (data.length > CANVAS_IMAGE_MAX_BYTES) throw new Error("处理后的图片超过 4 MiB，请缩小后重试")
  const ref: CanvasImageRef = {
    assetId: canvasHash(data),
    filename: basename(file).slice(0, 512),
    mimeType: "image/webp",
    width: info.width,
    height: info.height,
    bytes: data.length
  }
  return { ref, data }
}

export class CanvasImageAssets {
  constructor(private readonly files: CanvasDocumentStore) {}

  private async manifest(workspace: string, id: string) {
    const root = await this.files.root(workspace, id)
    const path = join(root, manifestName)
    const entries = new Map<string, CanvasImageRef>()
    try {
      await lstat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, entries }
      throw error
    }
    const raw: unknown = JSON.parse(
      (await readBounded(root, path, 2 * 1024 * 1024)).toString("utf8")
    )
    if (!Array.isArray(raw)) throw new Error("画布图片清单无效")
    let total = 0
    for (const ref of raw) {
      if (
        !ref ||
        typeof ref.assetId !== "string" ||
        !assetIdPattern.test(ref.assetId) ||
        entries.has(ref.assetId) ||
        ref.mimeType !== "image/webp" ||
        typeof ref.filename !== "string" ||
        ref.filename.length > 512 ||
        !Number.isInteger(ref.bytes) ||
        ref.bytes < 12 ||
        ref.bytes > CANVAS_IMAGE_MAX_BYTES ||
        !Number.isInteger(ref.width) ||
        !Number.isInteger(ref.height) ||
        ref.width < 1 ||
        ref.height < 1 ||
        ref.width * ref.height > DESIGN_PAGE_ASSET_MAX_PIXELS ||
        (total += ref.bytes) > DESIGN_PAGE_ASSET_SESSION_QUOTA
      )
        throw new Error("画布图片清单无效")
      entries.set(ref.assetId, {
        assetId: ref.assetId,
        filename: ref.filename,
        mimeType: ref.mimeType,
        width: ref.width,
        height: ref.height,
        bytes: ref.bytes
      })
    }
    return { path, entries }
  }

  private async readAsset(directory: string, ref: CanvasImageRef) {
    const data = await readBounded(
      directory,
      join(directory, ref.assetId + ".webp"),
      CANVAS_IMAGE_MAX_BYTES
    )
    if (data.length !== ref.bytes || canvasHash(data) !== ref.assetId)
      throw new Error("画布图片校验失败")
    return Uint8Array.from(data)
  }

  async install(
    workspace: string,
    id: string,
    images: Awaited<ReturnType<typeof inspectCanvasImage>>[],
    assertCurrent: () => void
  ) {
    const { path, entries } = await this.manifest(workspace, id)
    const directory = await this.files.assetsDirectory(workspace, id, true)
    let total = [...entries.values()].reduce((sum, ref) => sum + ref.bytes, 0)
    const installed: string[] = []
    try {
      for (const { ref, data } of images) {
        if (entries.has(ref.assetId)) {
          await this.readAsset(directory, entries.get(ref.assetId)!)
          continue
        }
        total += ref.bytes
        if (total > DESIGN_PAGE_ASSET_SESSION_QUOTA) throw new Error("画布图片超过会话配额")
        const file = join(directory, ref.assetId + ".webp")
        const exists = await lstat(file).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false
            throw error
          }
        )
        if (exists) await this.readAsset(directory, ref)
        else {
          await writeCanvasFile(file, data)
          installed.push(file)
        }
        entries.set(ref.assetId, ref)
      }
      if (Buffer.byteLength(JSON.stringify([...entries.values()])) > 2 * 1024 * 1024)
        throw new Error("画布图片清单超过大小限制")
      assertCurrent()
      await writeCanvasFile(path, JSON.stringify([...entries.values()]))
    } catch (error) {
      await Promise.all(installed.map((file) => rm(file, { force: true })))
      throw error
    }
    return [...new Set(images.map(({ ref }) => ref.assetId))].map(
      (assetId) => entries.get(assetId)!
    )
  }

  async references(workspace: string, id: string, inputs: readonly CanvasImageInput[]) {
    if (!Array.isArray(inputs) || inputs.length > DESIGN_PAGE_ASSET_MAX_FILES)
      throw new Error("最多附加 8 张画布图片")
    const { entries } = await this.manifest(workspace, id)
    const seen = new Set<string>()
    return inputs.map((input) => {
      const ref = input && typeof input.assetId === "string" && entries.get(input.assetId)
      if (!ref || seen.has(ref.assetId)) throw new Error("画布图片不存在、重复或不属于当前会话")
      seen.add(ref.assetId)
      return {
        ...ref,
        role: input.role && roles.has(input.role) ? input.role : undefined,
        note: typeof input.note === "string" ? input.note.slice(0, 400) : undefined
      }
    })
  }

  async bytes(workspace: string, id: string, assetId: string) {
    const [ref] = await this.references(workspace, id, [{ assetId }])
    return this.readAsset(await this.files.assetsDirectory(workspace, id), ref)
  }

  async verify(workspace: string, id: string) {
    const { entries } = await this.manifest(workspace, id)
    if (!entries.size) return
    const directory = await this.files.assetsDirectory(workspace, id)
    for (const ref of entries.values()) await this.readAsset(directory, ref)
  }
}
