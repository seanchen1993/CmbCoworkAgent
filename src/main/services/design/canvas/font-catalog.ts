import { constants, type BigIntStats } from "node:fs"
import { lstat, open, opendir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative, sep } from "node:path"
import type { CanvasFontResult } from "../../../../shared/design-canvas"
import {
  fontFamilyKey,
  fontStyleAttributes,
  fontStyleKey
} from "../../../../shared/design-canvas-fonts"
import { installedMacFontAssets, MACOS_FONT_ASSETS, systemRoots } from "./font-roots"
import {
  extractSfntFace,
  FontFaceTooLarge,
  MAX_FONT_SOURCE_BYTES,
  readFontFaces,
  type FontFaceInfo,
  type FontReader
} from "./font-sfnt"

const FONT_EXTENSION = /\.(?:ttf|otf|ttc|otc)$/iu
const MAX_CATALOG_BYTES = 512 * 1024
const INVENTORY_AGE_MS = 5 * 60_000

interface IndexedFace extends FontFaceInfo {
  path: string
  root: string
  fileIdentity: string
  priority: number
}

interface FontIndex {
  aliases: Map<string, Set<IndexedFace>>
  files: Map<string, IndexedFace[]>
}

function inventory(): FontIndex {
  return { aliases: new Map(), files: new Map() }
}

class FontFileChanged extends Error {}

function fileIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")
}

function contained(root: string, path: string): boolean {
  const rest = relative(root, path)
  return Boolean(rest) && !isAbsolute(rest) && rest !== ".." && !rest.startsWith(".." + sep)
}

async function readVerifiedFile<T>(
  root: string,
  path: string,
  inspect: (reader: FontReader, identity: string) => Promise<T>,
  expected?: string
): Promise<T | null> {
  if (!contained(root, path)) return null
  const original = await lstat(path, { bigint: true })
  if (!original.isFile() || (await realpath(path)) !== path) return null
  if (original.size < 12n || original.size > BigInt(MAX_FONT_SOURCE_BYTES)) return null
  const identity = fileIdentity(original)
  if (expected && expected !== identity) throw new FontFileChanged()
  const flags =
    constants.O_RDONLY |
    (process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  const handle = await open(path, flags)
  try {
    const verify = (stat: BigIntStats) => {
      if (!stat.isFile() || fileIdentity(stat) !== identity) throw new FontFileChanged()
    }
    verify(await handle.stat({ bigint: true }))
    const result = await inspect(
      {
        size: Number(original.size),
        async read(position, length) {
          const bytes = Buffer.alloc(length)
          let offset = 0
          while (offset < length) {
            const result = await handle.read(bytes, offset, length - offset, position + offset)
            if (!result.bytesRead) throw new FontFileChanged()
            offset += result.bytesRead
          }
          return bytes
        }
      },
      identity
    )
    verify(await handle.stat({ bigint: true }))
    verify(await lstat(path, { bigint: true }))
    if ((await realpath(path)) !== path) throw new FontFileChanged()
    return result
  } finally {
    await handle.close()
  }
}

function keys(face: IndexedFace): Set<string> {
  return new Set([face.family, ...face.familyAliases, ...face.faceAliases].map(fontFamilyKey))
}

function pickFace(index: FontIndex, family: string, style: string, excluded: Set<string>) {
  const found = index.aliases.get(family)
  if (!found) return undefined
  const requested = fontStyleAttributes(style)
  const spelling = fontStyleKey(style)
  const ranks = (face: IndexedFace) => {
    const alias = face.faceAliases.some((name) => fontFamilyKey(name) === family)
    const named = [face.style, ...face.styleAliases].some((name) => fontStyleKey(name) === spelling)
    const sameSlant = face.italic === requested.italic
    const variable =
      face.variableWeight &&
      requested.weight >= face.variableWeight.min &&
      requested.weight <= face.variableWeight.max
    const distance = sameSlant && variable ? 0 : Math.abs(face.weight - requested.weight)
    const exact = alias || named || (sameSlant && distance === 0)
    const tier = alias ? 0 : named ? 1 : sameSlant ? 2 : 3
    return { face, exact, tier, distance, named, alias }
  }
  return [...found]
    .filter((face) => !excluded.has(face.path))
    .map(ranks)
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        a.distance - b.distance ||
        Number(fontFamilyKey(b.face.family) === family) -
          Number(fontFamilyKey(a.face.family) === family) ||
        a.face.priority - b.face.priority ||
        a.face.path.localeCompare(b.face.path, "en") ||
        a.face.faceIndex - b.face.faceIndex
    )[0]
}

export class CanvasFontCatalog {
  private index = inventory()
  private scanning?: Promise<void>
  private scannedAt = 0
  private retryScanAt = 0

  constructor(
    private readonly roots?: readonly string[],
    private readonly platform = process.platform
  ) {}

  warm(): Promise<void> {
    const now = Date.now()
    if (this.scanning) return this.scanning
    if (now < this.retryScanAt || now - this.scannedAt < INVENTORY_AGE_MS) return Promise.resolve()
    const next = this.scannedAt ? inventory() : this.index
    this.scanning = this.scan(next)
      .then(() => {
        this.index = next
        this.scannedAt = Date.now()
      })
      .catch(() => {
        this.retryScanAt = Date.now() + 5_000
      })
      .finally(() => {
        this.scanning = undefined
      })
    return this.scanning
  }

  async ready(): Promise<void> {
    await this.warm()
  }

  async request(family?: string, style?: string): Promise<CanvasFontResult> {
    if (
      (family !== undefined &&
        (typeof family !== "string" || !family.trim() || family.length > 256)) ||
      (style !== undefined && (typeof style !== "string" || style.length > 256))
    )
      return { status: "invalid" }
    void this.warm()
    if (family === undefined) return this.summarize()

    const excluded = new Set<string>()
    const key = fontFamilyKey(family)
    for (let attempt = 0; attempt < 2; attempt++) {
      const selected = pickFace(this.index, key, style || "Regular", excluded)
      if ((this.scanning || !this.scannedAt) && !selected?.exact)
        return { status: "retryable", reason: "scanning" }
      if (!selected) return { status: "missing" }
      const { face } = selected
      try {
        const bytes = await readVerifiedFile(
          face.root,
          face.path,
          (reader) => extractSfntFace(reader, face.faceIndex),
          face.fileIdentity
        )
        if (bytes)
          return {
            status: "face",
            bytes,
            family: face.family,
            style: face.style,
            weight: face.weight,
            italic: face.italic,
            match: selected.exact ? "exact" : "closest"
          }
        throw new FontFileChanged()
      } catch (error) {
        if (error instanceof FontFaceTooLarge) return { status: "oversized" }
        this.evict(face.path, face.fileIdentity)
        excluded.add(face.path)
        // Re-index a replacement at the same path, then retry against the current inventory.
        await this.indexFile(this.index, face.root, face.path, face.priority, 256)
        const replacement = this.index.files.get(face.path)?.[0]
        if (replacement && replacement.fileIdentity !== face.fileIdentity)
          excluded.delete(face.path)
      }
    }
    return { status: "retryable", reason: "changed" }
  }

  private summarize(): CanvasFontResult {
    const families = new Map<
      string,
      Map<string, { style: string; weight: number; italic: boolean }>
    >()
    let bytes = 0
    let truncated = false
    for (const faces of this.index.files.values()) {
      for (const { family, style, weight, italic } of faces) {
        const styles = families.get(family) ?? new Map()
        if (styles.has(style)) continue
        // Charge UTF-8 names and room for their structured-clone metadata.
        bytes += Buffer.byteLength(family) + Buffer.byteLength(style) + 96
        if (bytes > MAX_CATALOG_BYTES) {
          truncated = true
          break
        }
        styles.set(style, { style, weight, italic })
        families.set(family, styles)
      }
      if (truncated) break
    }
    return {
      status: "catalog",
      platform: this.platform,
      complete: !!this.scannedAt && !this.scanning && !truncated,
      fonts: [...families].map(([family, faces]) => ({ family, faces: [...faces.values()] }))
    }
  }

  private evict(path: string, identity: string): void {
    const faces = this.index.files.get(path)
    if (faces?.[0].fileIdentity !== identity) return
    for (const face of faces) {
      for (const key of keys(face)) {
        const choices = this.index.aliases.get(key)
        choices?.delete(face)
        if (!choices?.size) this.index.aliases.delete(key)
      }
    }
    this.index.files.delete(path)
  }

  private async indexFile(
    index: FontIndex,
    root: string,
    path: string,
    priority: number,
    limit: number,
    identities?: Set<string>
  ): Promise<number> {
    if (index.files.has(path)) return 0
    try {
      const parsed = await readVerifiedFile(root, path, async (reader, identity) => ({
        identity,
        faces: identities?.has(identity) ? [] : await readFontFaces(reader)
      }))
      if (!parsed?.faces.length || index.files.has(path) || identities?.has(parsed.identity))
        return 0
      identities?.add(parsed.identity)
      const faces = parsed.faces
        .slice(0, limit)
        .map((face) => ({ ...face, root, path, priority, fileIdentity: parsed.identity }))
      index.files.set(path, faces)
      for (const face of faces) {
        for (const key of keys(face)) {
          const set = index.aliases.get(key) ?? new Set()
          set.add(face)
          index.aliases.set(key, set)
        }
      }
      return faces.length
    } catch {
      return 0
    }
  }

  private async scan(index: FontIndex): Promise<void> {
    const assets = this.platform === "darwin" && !this.roots ? await installedMacFontAssets() : []
    const configured = this.roots ?? systemRoots(this.platform, process.env, homedir(), assets)
    const roots = new Set<string>()
    for (const path of configured) {
      const canonical = await realpath(path).catch(() => null)
      if (
        canonical &&
        (!contained(MACOS_FONT_ASSETS, path) || canonical === path) &&
        (await lstat(canonical).catch(() => null))?.isDirectory()
      )
        roots.add(canonical)
    }
    const identities = new Set<string>()
    const paths = [...roots]
    // Start every conventional root promptly even if the asset inventory is large.
    const ordered = paths
      .map((root, priority) => ({ root, priority }))
      .sort(
        (a, b) =>
          Number(contained(MACOS_FONT_ASSETS, a.root)) -
          Number(contained(MACOS_FONT_ASSETS, b.root))
      )
    let next = 0
    const worker = async () => {
      while (next < ordered.length) {
        const { root, priority } = ordered[next++]
        const asset = contained(MACOS_FONT_ASSETS, root)
        let entries = asset ? 96 : 10_000
        let files = asset ? 16 : 2_500
        let faces = asset ? 128 : 6_000
        const pending: Array<[string, number]> = [[root, 0]]
        while (pending.length && entries > 0 && files > 0 && faces > 0) {
          const [directory, depth] = pending.shift()!
          if (
            (await realpath(directory).catch(() => null)) !== directory ||
            !(await lstat(directory).catch(() => null))?.isDirectory()
          )
            continue
          const handle = await opendir(directory).catch(() => null)
          if (!handle) continue
          for await (const entry of handle) {
            if (--entries < 0 || files <= 0 || faces <= 0) break
            const path = join(directory, entry.name)
            if (entry.isDirectory() && depth < 8 && !roots.has(path))
              pending.push([path, depth + 1])
            if (!entry.isFile() || !FONT_EXTENSION.test(entry.name)) continue
            files--
            faces -= await this.indexFile(index, root, path, priority, faces, identities)
          }
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker))
  }
}
