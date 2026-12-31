import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import sharp from "sharp"
import {
  DESIGN_PAGE_ASSET_MAX_BYTES, DESIGN_PAGE_ASSET_MAX_FILES, DESIGN_PAGE_ASSET_MAX_PIXELS,
  DESIGN_PAGE_ASSET_SESSION_QUOTA, type DesignPageAsset, type DesignPageAssetMimeType, type DesignPageAssetRef,
  type ResolvedDesignPageAsset
} from "../../../shared/design-assets.ts"
import { openStableFileHandle, readStableFileHandleBounded } from "../stable-file-handle.ts"
import type { DesignArtifactLayout } from "./design-package.ts"

const rasterFormats: Record<string, { extension: string; mimeType: DesignPageAssetMimeType }> = {
  png: { extension: "png", mimeType: "image/png" },
  jpeg: { extension: "jpg", mimeType: "image/jpeg" },
  webp: { extension: "webp", mimeType: "image/webp" }
}
const managedName = /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{12}\.(png|jpg|webp)$/
const assetIdPattern = /^[a-f0-9]{64}$/
const pathParts = (value: string): string[] => value.replace(/\\/g, "/").split("/")

export function isForbiddenDesignHostPath(relativePath: string): boolean {
  return pathParts(relativePath.toLowerCase()).some((part) =>
    part === ".host" || part === "versions" || part === "drafts" || part === "artifact.json" ||
    part === "requirement-baselines" ||
    /^\.(draft|source|direct|patch|page-asset)-/.test(part) || part.includes(".projection-")
  )
}

export function isManagedPageAssetPath(filePath: string): boolean {
  const parts = pathParts(filePath.toLowerCase())
  return parts.some((part, index) => part === "assets" && parts[index + 1] === "user")
}

export function resolveManagedAssetDir(layout: DesignArtifactLayout): string {
  return path.join(path.dirname(layout.entryFilePath), "assets", "user")
}

function manifestPath(layout: DesignArtifactLayout): string {
  return path.join(layout.artifactDir, ".host", "page-assets", `${layout.packageRef?.version ?? "flat"}.json`)
}

function ensureSafePath(root: string, target: string, createDirs = false): void {
  const relative = path.relative(root, target)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("页面图片路径超出设计目录")
  }
  let current = root
  for (const part of ["", ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, part)
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error("页面图片路径不可包含符号链接")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      if (createDirs) fs.mkdirSync(current)
    }
  }
}

function readManifest(root: string, file: string): DesignPageAsset[] {
  ensureSafePath(root, file)
  if (!fs.existsSync(file)) return []
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"))
  if (!Array.isArray(parsed)) throw new Error("页面图片清单无效")
  for (const asset of parsed) {
    if (!asset || !assetIdPattern.test(asset.assetId) || asset.sha256 !== asset.assetId ||
      typeof asset.relativeSrc !== "string" || !asset.relativeSrc.startsWith("./assets/user/") ||
      !managedName.test(asset.relativeSrc.slice("./assets/user/".length)) ||
      !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0 || asset.bytes > DESIGN_PAGE_ASSET_MAX_BYTES ||
      !Number.isSafeInteger(asset.width) || !Number.isSafeInteger(asset.height) ||
      asset.width <= 0 || asset.height <= 0 || asset.width * asset.height > DESIGN_PAGE_ASSET_MAX_PIXELS ||
      typeof asset.filename !== "string" || !Object.values(rasterFormats).some(({ mimeType }) => mimeType === asset.mimeType)) {
      throw new Error("页面图片清单无效")
    }
  }
  return parsed
}

function atomicWrite(file: string, data: Buffer | string): void {
  const temporary = path.join(path.dirname(file), `.page-asset-${randomUUID()}`)
  try {
    fs.writeFileSync(temporary, data, { flag: "wx", mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

async function inspectImage(file: string): Promise<{ asset: DesignPageAsset; data: Buffer }> {
  const opened = await openStableFileHandle(path.dirname(file), file, { rejectLeafSymlink: true })
  let data: Buffer
  try {
    data = await readStableFileHandleBounded(opened, DESIGN_PAGE_ASSET_MAX_BYTES)
  } finally {
    await opened.close()
  }
  const image = sharp(data, { limitInputPixels: DESIGN_PAGE_ASSET_MAX_PIXELS, failOn: "warning" })
  const metadata = await image.metadata()
  const format = Object.hasOwn(rasterFormats, metadata.format ?? "") ? rasterFormats[metadata.format!] : undefined
  const width = metadata.autoOrient?.width ?? metadata.width
  const height = metadata.autoOrient?.height ?? metadata.height
  if (!format || !width || !height || width * height > DESIGN_PAGE_ASSET_MAX_PIXELS) {
    throw new Error("页面图片必须是 PNG、JPEG 或 WebP，且最多 4000 万像素")
  }
  await image.resize(1, 1).toBuffer()
  const filename = path.basename(file)
  const stem = path.parse(filename).name.normalize("NFKD").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").slice(0, 56).replace(/^-+|-+$/g, "") || "image"
  const sha256 = createHash("sha256").update(data).digest("hex")
  return {
    data,
    asset: {
      assetId: sha256, sha256, filename, width, height, mimeType: format.mimeType, bytes: data.length,
      relativeSrc: `./assets/user/${stem}-${sha256.slice(0, 12)}.${format.extension}`
    }
  }
}

export async function importDesignPageAssets(
  layout: DesignArtifactLayout, files: readonly string[], assertCurrent: () => void = () => {}
): Promise<DesignPageAsset[]> {
  if (!files.length || files.length > DESIGN_PAGE_ASSET_MAX_FILES) throw new Error("一次最多上传 8 张页面图片")
  const inspected: Awaited<ReturnType<typeof inspectImage>>[] = []
  for (const file of files) inspected.push(await inspectImage(file))
  assertCurrent()
  // Keep quota, dedupe, file installation, and manifest publication in one synchronous section.
  const directory = resolveManagedAssetDir(layout)
  const manifest = manifestPath(layout)
  ensureSafePath(layout.artifactsRoot, directory, true)
  ensureSafePath(layout.artifactsRoot, path.dirname(manifest), true)
  const existing = readManifest(layout.artifactsRoot, manifest)
  let total = fs.readdirSync(path.dirname(manifest), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^(flat|pkg_[a-zA-Z0-9_-]+)\.json$/.test(entry.name))
    .flatMap((entry) => readManifest(layout.artifactsRoot, path.join(path.dirname(manifest), entry.name)))
    .reduce((sum, asset) => sum + asset.bytes, 0)
  const known = new Map(existing.map((asset) => [asset.assetId, asset]))
  const installed: string[] = []
  try {
    for (const { asset, data } of inspected) {
      if (known.has(asset.assetId)) continue
      total += asset.bytes
      if (total > DESIGN_PAGE_ASSET_SESSION_QUOTA) throw new Error("页面图片已超过此设计的 100 MiB 配额")
      const target = path.join(directory, path.posix.basename(asset.relativeSrc))
      ensureSafePath(layout.artifactsRoot, target)
      if (fs.existsSync(target)) throw new Error("页面图片文件名冲突")
      atomicWrite(target, data)
      installed.push(target)
      known.set(asset.assetId, asset)
    }
    if (installed.length) atomicWrite(manifest, JSON.stringify([...known.values()]))
  } catch (error) {
    for (const file of installed) fs.rmSync(file, { force: true })
    throw error
  }
  return [...new Set(inspected.map(({ asset }) => asset.assetId))].map((id) => known.get(id)!)
}

export function toDesignPageAssetRef(asset: DesignPageAsset): DesignPageAssetRef {
  const { assetId, relativeSrc, filename, mimeType, width, height, bytes, role, note } = asset
  return { assetId, relativeSrc, filename, mimeType, width, height, bytes,
    ...(role !== undefined && { role }), ...(note !== undefined && { note }) }
}

export function resolveDesignPageAssets(
  layout: DesignArtifactLayout, assetIds: readonly string[]
): ReadonlyMap<string, ResolvedDesignPageAsset> {
  const assets = new Map(readManifest(layout.artifactsRoot, manifestPath(layout))
    .map(toDesignPageAssetRef).map(({ assetId, ...asset }) => [assetId, asset]))
  return new Map([...new Set(assetIds)].map((id) => {
    const asset = assets.get(id)
    if (!asset) throw new Error("页面图片不存在或不属于当前设计")
    const file = path.join(resolveManagedAssetDir(layout), path.posix.basename(asset.relativeSrc))
    ensureSafePath(layout.artifactsRoot, file)
    if (!fs.statSync(file).isFile()) throw new Error("页面图片文件不可用")
    return [id, asset]
  }))
}
