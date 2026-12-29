import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { readFileSync, rmSync, statSync } from "node:fs"
import path from "node:path"
import { getCmbCoworkAgentDataRoot } from "../../app-data-root"
import { decodeInlineChatImage } from "../../chat-image-decoder"
import type { DocumentImage } from "../../document-attachment-images"
import type { ChatImageRef, FileAttachment } from "../../../shared/file-attachment"

export type DesignAttachmentScope =
  | { kind: "design"; id: string }
  | { kind: "design-draft"; id: string }

type StoredImage = {
  scope: DesignAttachmentScope
  path: string
  filename: string
  mimeType: string
  parentId: string
}
type ManifestEntry = Omit<StoredImage, "scope" | "path"> & { id: string; path: string }
const images = new Map<string, StoredImage>()
const manifestLocks = new Map<string, Promise<void>>()

async function withManifestLock<T>(scope: DesignAttachmentScope, work: () => Promise<T>): Promise<T> {
  const key = `${scope.kind}:${scope.id}`
  const previous = manifestLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  manifestLocks.set(key, current)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (manifestLocks.get(key) === current) manifestLocks.delete(key)
  }
}

function safe(value: string) {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(value)) throw new Error("设计附件归属无效")
  return value
}

function root(scope: DesignAttachmentScope) {
  return path.join(getCmbCoworkAgentDataRoot(), "design-attachments", scope.kind, safe(scope.id))
}

function manifestPath(scope: DesignAttachmentScope) {
  return path.join(root(scope), "manifest.json")
}

function readManifest(scope: DesignAttachmentScope): ManifestEntry[] {
  try {
    const raw = JSON.parse(readFileSync(manifestPath(scope), "utf8"))
    if (!Array.isArray(raw)) return []
    return raw.filter((entry): entry is ManifestEntry =>
      entry && typeof entry === "object" &&
      typeof entry.id === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(entry.id) &&
      typeof entry.parentId === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(entry.parentId) &&
      typeof entry.filename === "string" && entry.filename.length <= 512 &&
      typeof entry.mimeType === "string" && entry.mimeType.length <= 128 &&
      typeof entry.path === "string" && entry.path === path.basename(entry.path)
    )
  } catch {
    return []
  }
}

async function writeManifest(scope: DesignAttachmentScope, entries: readonly ManifestEntry[]) {
  const dir = root(scope)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temporary = path.join(dir, `.manifest-${randomUUID()}.tmp`)
  await writeFile(temporary, JSON.stringify(entries), { mode: 0o600 })
  await rename(temporary, manifestPath(scope))
}

function storedFromManifest(scope: DesignAttachmentScope, entry: ManifestEntry): StoredImage {
  return {
    scope,
    path: path.join(root(scope), path.basename(entry.path)),
    filename: entry.filename,
    mimeType: entry.mimeType,
    parentId: entry.parentId
  }
}

function loadImage(scope: DesignAttachmentScope, id: string): StoredImage | undefined {
  safe(scope.id)
  safe(id)
  const key = imageKey(scope, id)
  const cached = images.get(key)
  if (cached && cached.scope.kind === scope.kind && cached.scope.id === scope.id) return cached
  const entry = readManifest(scope).find(item => item.id === id)
  if (!entry) return undefined
  const stored = storedFromManifest(scope, entry)
  images.set(key, stored)
  return stored
}

function imageKey(scope: DesignAttachmentScope, id: string) {
  return `${scope.kind}:${scope.id}:${id}`
}

async function stageDesignAttachmentUnlocked(
  scope: DesignAttachmentScope,
  filename: string,
  bytes: ArrayBuffer,
  parsed: FileAttachment,
  documentImages: DocumentImage[] = [],
  requestedAttachmentId?: string
): Promise<FileAttachment> {
  const attachmentId = requestedAttachmentId ? safe(requestedAttachmentId) : randomUUID()
  const dir = root(scope)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const writtenPaths: string[] = []
  try {
    const sourcePath = path.join(dir, `${attachmentId}.source`)
    await writeFile(sourcePath, Buffer.from(bytes), { mode: 0o600 })
    writtenPaths.push(sourcePath)
  const result: FileAttachment = {
    filename,
    filePath: "",
    mimeType: parsed.mimeType,
    content: parsed.content ?? "",
    size: bytes.byteLength,
    truncated: parsed.truncated === true,
    ...(parsed.fileInfoOnly ? { fileInfoOnly: true as const } : {}),
    ...(parsed.visualNotice ? { visualNotice: parsed.visualNotice } : {}),
    ...(parsed.figureAnchors ? { figureAnchors: parsed.figureAnchors } : {}),
    ...(parsed.textSource ? { textSource: parsed.textSource } : {}),
    attachmentId,
    attachmentScope: scope.kind
  }
  if (/\.(?:png|jpe?g|webp)$/i.test(filename)) {
    const decoded = await decodeInlineChatImage(filename, bytes)
    const sourceMime = /\.png$/i.test(filename) ? "image/png" : /\.jpe?g$/i.test(filename) ? "image/jpeg" : "image/webp"
    const ref: ChatImageRef = { id: attachmentId, filename, width: decoded.width, height: decoded.height }
    const stored: StoredImage = { scope, path: sourcePath, filename, mimeType: sourceMime, parentId: attachmentId }
    images.set(imageKey(scope, attachmentId), stored)
    await writeManifest(scope, [...readManifest(scope), {
      id: attachmentId, parentId: attachmentId, path: path.basename(sourcePath), filename, mimeType: sourceMime
    }])
    result.image = ref
    result.embeddedImageCount = 1
  } else if (documentImages.length) {
    const refs: ChatImageRef[] = []
    for (const image of documentImages) {
      const id = randomUUID()
      const imageName = `${attachmentId}-${image.index}${image.extension}`
      const imagePath = path.join(dir, imageName)
      await writeFile(imagePath, Buffer.from(image.bytes), { mode: 0o600 })
      writtenPaths.push(imagePath)
      const decoded = await decodeInlineChatImage(imageName, image.bytes)
      refs.push({ id, filename: imageName, width: decoded.width, height: decoded.height })
      const mimeType = image.extension.toLowerCase() === ".png" ? "image/png" : image.extension.toLowerCase() === ".jpg" || image.extension.toLowerCase() === ".jpeg" ? "image/jpeg" : "image/webp"
      const stored: StoredImage = { scope, path: imagePath, filename: imageName, mimeType, parentId: attachmentId }
      images.set(imageKey(scope, id), stored)
      const entries = readManifest(scope)
      entries.push({ id, parentId: attachmentId, path: path.basename(imagePath), filename: imageName, mimeType })
      await writeManifest(scope, entries)
    }
    result.embeddedImages = refs
    result.embeddedImageCount = refs.length
  }
    return result
  } catch (error) {
    for (const file of writtenPaths) await rm(file, { force: true })
    for (const [key, value] of [...images]) {
      if (value.scope.kind === scope.kind && value.scope.id === scope.id && value.parentId === attachmentId)
        images.delete(key)
    }
    const entries = readManifest(scope).filter(entry => entry.parentId !== attachmentId && entry.id !== attachmentId)
    await writeManifest(scope, entries).catch(() => undefined)
    throw error
  }
}

export async function stageDesignAttachment(
  scope: DesignAttachmentScope,
  filename: string,
  bytes: ArrayBuffer,
  parsed: FileAttachment,
  documentImages: DocumentImage[] = [],
  requestedAttachmentId?: string
): Promise<FileAttachment> {
  return withManifestLock(scope, () =>
    stageDesignAttachmentUnlocked(scope, filename, bytes, parsed, documentImages, requestedAttachmentId)
  )
}

export async function readDesignAttachmentImage(scope: DesignAttachmentScope, id: string) {
  const stored = loadImage(scope, id)
  if (!stored || stored.scope.kind !== scope.kind || stored.scope.id !== scope.id) throw new Error("设计附件图片无权访问")
  return { bytes: await readFile(stored.path), mimeType: stored.mimeType }
}

export async function readDesignAttachmentSource(scope: DesignAttachmentScope, id: string) {
  return readFile(path.join(root(scope), `${safe(id)}.source`))
}

async function transferDraftAttachmentsUnlocked(draftId: string, sessionId: string) {
  const from = root({ kind: "design-draft", id: draftId })
  const to = root({ kind: "design", id: sessionId })
  try {
    await cp(from, to, { recursive: true, force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  await rm(from, { recursive: true, force: true })
  for (const [key, value] of [...images]) {
    if (key.startsWith(`design-draft:${draftId}:`)) {
      images.delete(key)
      images.set(imageKey({ kind: "design", id: sessionId }, key.slice(`design-draft:${draftId}:`.length)), {
        ...value,
        path: path.join(to, path.basename(value.path)),
        scope: { kind: "design", id: sessionId }
      })
    }
  }
}

export async function transferDraftAttachments(draftId: string, sessionId: string) {
  const draft = { kind: "design-draft" as const, id: draftId }
  const session = { kind: "design" as const, id: sessionId }
  const ordered = [draft, session].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`))
  return withManifestLock(ordered[0], () =>
    withManifestLock(ordered[1], () => transferDraftAttachmentsUnlocked(draftId, sessionId))
  )
}

async function releaseDesignAttachmentUnlocked(scope: DesignAttachmentScope, id: string) {
  safe(scope.id)
  safe(id)
  const entries = readManifest(scope)
  const owned = entries.filter(entry => entry.id === id || entry.parentId === id)
  await Promise.all([
    rm(path.join(root(scope), `${id}.source`), { force: true }),
    ...owned.map(entry => rm(path.join(root(scope), path.basename(entry.path)), { force: true }))
  ])
  try {
    for (const filename of await readdir(root(scope)))
      if (filename.startsWith(`${id}-`)) await rm(path.join(root(scope), filename), { force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  for (const [key, value] of [...images])
    if (value.scope.kind === scope.kind && value.scope.id === scope.id && value.parentId === id) images.delete(key)
  await writeManifest(scope, entries.filter(entry => entry.id !== id && entry.parentId !== id))
}

export async function releaseDesignAttachment(scope: DesignAttachmentScope, id: string) {
  return withManifestLock(scope, () => releaseDesignAttachmentUnlocked(scope, id))
}

export function designAttachmentImageBytes(scope: DesignAttachmentScope, ids: readonly string[]) {
  let count = 0
  let bytes = 0
  const missing: string[] = []
  for (const id of ids) {
    const stored = loadImage(scope, id)
    if (!stored) {
      missing.push(id)
      continue
    }
    try {
      const stat = statSync(stored.path)
      if (!stat.isFile()) throw new Error("not a file")
      count++
      bytes += stat.size
    } catch {
      missing.push(id)
    }
  }
  return { count, bytes, ...(missing.length ? { missing } : {}) }
}

export function removeDesignAttachmentScope(scope: DesignAttachmentScope) {
  rmSync(root(scope), { recursive: true, force: true })
  for (const [key, value] of images) {
    if (value.scope.kind === scope.kind && value.scope.id === scope.id) images.delete(key)
  }
}
