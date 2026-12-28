import AdmZip from "adm-zip"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  compareCanvasPluginSemver,
  isCanvasPluginId,
  isCanvasPluginManifestPermission,
  isCanvasPluginSemver,
  isSafeCanvasPluginRelativePath,
  normalizeCanvasPluginRelativePath,
  normalizeCanvasPluginVersion,
  normalizeCanvasPluginDomains,
  type CanvasPluginManifest,
  type CanvasPluginRecord,
  type CanvasPluginSignature
} from "../../../../shared/design-canvas-plugin"

const MAX_ZIP_BYTES = 32 * 1024 * 1024
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024
const MAX_ENTRIES = 4096

export interface CanvasPluginZipInspection {
  manifest: CanvasPluginManifest
  sha256: string
  signature: CanvasPluginSignature
  totalBytes: number
  entryCount: number
  rootPrefix: string
}

export interface CanvasPluginInstallResult extends CanvasPluginZipInspection {
  rootDir: string
  previousRootDir?: string
  previousVersion?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`manifest.${field} 无效`)
  return value.trim()
}

function optionalPath(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  return normalizeCanvasPluginRelativePath(asString(value, field))
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) {
    throw new Error(`manifest.${field} 无效`)
  }
  return [...new Set(value.map((item) => String(item).trim()))]
}

function normalizeCanvasPluginApi(value: unknown): string {
  if (value === undefined || value === null) return "1.0.0"
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new Error("manifest.api 无效")
    value = String(value)
  }
  if (typeof value !== "string") throw new Error("manifest.api 无效")
  const trimmed = value.trim()
  if (!trimmed) throw new Error("manifest.api 无效")
  if (/^\d+(?:\.\d+){0,2}$/.test(trimmed)) {
    const parts = trimmed.split(".")
    while (parts.length < 3) parts.push("0")
    const normalized = parts.join(".")
    if (isCanvasPluginSemver(normalized)) return normalized
  }
  if (!isCanvasPluginSemver(trimmed)) throw new Error("manifest.api 必须是 semver")
  return trimmed
}

function parseManifest(value: unknown): CanvasPluginManifest {
  const record = asRecord(value)
  if (!record) throw new Error("manifest.json 必须是 JSON 对象")
  const id = asString(record.id, "id")
  if (!isCanvasPluginId(id)) throw new Error("插件 ID 必须是反向域名格式且不可使用保留 ID")
  const version = normalizeCanvasPluginVersion(record.version)
  const pixsoRecord = asRecord(record.pixso)
  const figmaRecord = asRecord(record.figma)
  const api = normalizeCanvasPluginApi(record.api ?? pixsoRecord?.api ?? figmaRecord?.api)
  const main = normalizeCanvasPluginRelativePath(asString(record.main, "main"))
  const ui = optionalPath(record.ui, "ui")
  if (
    !isSafeCanvasPluginRelativePath(main) ||
    (ui !== undefined && !isSafeCanvasPluginRelativePath(ui))
  ) {
    throw new Error("main/ui 必须是安全的相对路径")
  }
  const editorType =
    record.editorType === undefined
      ? [record.figma && !record.pixso ? "figma" : "pixso"]
      : asStringArray(record.editorType, "editorType")
  const allowedEditorTypes = new Set([
    "pixso",
    "figma",
    "dev",
    "historyDev",
    "preview",
    "singleFrame",
    "whiteboard",
    "figjam",
    "slides",
    "buzz"
  ])
  if (
    !editorType.every((item) => allowedEditorTypes.has(item)) ||
    !editorType.some((item) => item === "pixso" || item === "figma")
  ) {
    throw new Error("editorType 必须包含 pixso 或 figma")
  }
  const permissions = Array.isArray(record.permissions) ? record.permissions : []
  const validPermissions = permissions.filter(
    (item): item is CanvasPluginManifest["permissions"][number] =>
      isCanvasPluginManifestPermission(item)
  )
  if (validPermissions.length !== permissions.length)
    throw new Error("manifest.permissions 包含无效权限")
  const network = asRecord(record.networkAccess)
  const rawDomains = Array.isArray(network?.domains)
    ? network.domains.filter((item): item is string => typeof item === "string")
    : Array.isArray(network?.allowedDomains)
      ? network.allowedDomains.filter((item): item is string => typeof item === "string")
      : []
  const noneSentinel = rawDomains.length === 1 && rawDomains[0].trim().toLowerCase() === "none"
  const mode =
    !noneSentinel && (network?.mode === "allowlist" || rawDomains.length > 0)
      ? ("allowlist" as const)
      : ("none" as const)
  const networkAccess = {
    mode,
    domains: normalizeCanvasPluginDomains(
      rawDomains.filter((domain) => domain !== "*" && domain.trim().toLowerCase() !== "none")
    )
  }
  if (rawDomains.some((domain) => domain.trim().includes("*")))
    throw new Error("networkAccess 不允许使用通配符")
  const relaunchRecord = asRecord(record.relaunchButtons)
  const buttons = Array.isArray(record.relaunchButtons)
    ? record.relaunchButtons
    : relaunchRecord
      ? Object.entries(relaunchRecord).map(([command, name]) => ({ command, name }))
      : []
  const relaunchButtons = buttons.map((item) => {
    const button = asRecord(item)
    return {
      command: asString(button?.command, "relaunchButtons.command"),
      name: asString(button?.name, "relaunchButtons.name")
    }
  })
  return {
    id,
    name: asString(record.name, "name"),
    version,
    api,
    main,
    ui,
    editorType,
    permissions: validPermissions,
    networkAccess,
    relaunchButtons,
    menu: Array.isArray(record.menu)
      ? record.menu
          .filter((item): item is NonNullable<CanvasPluginManifest["menu"]>[number] => {
            const menu = asRecord(item)
            return Boolean(
              menu &&
              (menu.separator === true ||
                typeof menu.name === "string" ||
                typeof menu.command === "string")
            )
          })
          .map((item) => ({
            name: typeof item.name === "string" ? item.name : undefined,
            command: typeof item.command === "string" ? item.command : undefined,
            separator: item.separator === true
          }))
      : undefined,
    pixso: pixsoRecord as CanvasPluginManifest["pixso"],
    figma: figmaRecord as CanvasPluginManifest["figma"],
    description: typeof record.description === "string" ? record.description : undefined,
    author:
      typeof record.author === "string" || asRecord(record.author)
        ? (record.author as CanvasPluginManifest["author"])
        : undefined
  }
}

function isIgnoredZipMetadataEntry(value: string): boolean {
  const name = value.replace(/\\/g, "/")
  return name
    .split("/")
    .some((part) => part === "__MACOSX" || part === ".DS_Store" || part.startsWith("._"))
}

function entryIsSymlink(entry: AdmZip.IZipEntry): boolean {
  const attr = Number(entry.attr ?? 0)
  return ((attr >>> 16) & 0xf000) === 0xa000
}

function canonicalZipEntryName(value: string): string {
  return normalizeCanvasPluginRelativePath(value.replace(/\\/g, "/")).replace(/\/+$/, "")
}

function zipRootManifest(entries: AdmZip.IZipEntry[]): { entry: AdmZip.IZipEntry; prefix: string } {
  const manifests = entries.filter(
    (entry) =>
      !isIgnoredZipMetadataEntry(entry.entryName) &&
      !entry.isDirectory &&
      (canonicalZipEntryName(entry.entryName) === "manifest.json" || canonicalZipEntryName(entry.entryName).endsWith("/manifest.json"))
  )
  if (manifests.length !== 1) throw new Error("ZIP 必须包含且只能包含一个根 manifest.json")
  const normalized = canonicalZipEntryName(manifests[0].entryName)
  const prefix = normalized === "manifest.json" ? "" : normalized.slice(0, -"manifest.json".length)
  return { entry: manifests[0], prefix }
}

export function inspectCanvasPluginZip(buffer: Buffer | Uint8Array): CanvasPluginZipInspection {
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_ZIP_BYTES)
    throw new Error("插件 ZIP 超过大小限制")
  const source = Buffer.from(buffer)
  const zip = new AdmZip(source)
  const entries = zip.getEntries()
  if (entries.length === 0 || entries.length > MAX_ENTRIES) throw new Error("插件 ZIP 条目数量无效")
  const usableEntries = entries.filter((entry) => !isIgnoredZipMetadataEntry(entry.entryName))
  const seen = new Set<string>()
  let totalBytes = 0
  for (const entry of entries) {
    // The ZIP header is untrusted. Read actual inflated bytes, including ignored metadata, before accepting the package.
    const data = entry.isDirectory ? Buffer.alloc(0) : entry.getData()
    totalBytes += data.byteLength
    if (totalBytes > MAX_UNPACKED_BYTES) throw new Error("插件解压后大小超过限制")
    if (isIgnoredZipMetadataEntry(entry.entryName)) continue
    const name = canonicalZipEntryName(entry.entryName)
    if (!name || !isSafeCanvasPluginRelativePath(name) || name.includes("..")) {
      throw new Error("插件 ZIP 包含不安全路径")
    }
    if (seen.has(name)) throw new Error("插件 ZIP 包含重复条目")
    seen.add(name)
    if (entryIsSymlink(entry)) throw new Error("插件 ZIP 禁止符号链接")
  }
  const { entry: manifestEntry, prefix } = zipRootManifest(usableEntries)
  const manifest = parseManifest(JSON.parse(entryText(manifestEntry)))
  const required = new Set([
    `${prefix}${manifest.main}`,
    ...(manifest.ui ? [`${prefix}${manifest.ui}`] : [])
  ])
  for (const item of required) {
    const match = usableEntries.find((entry) => canonicalZipEntryName(entry.entryName) === item)
    if (!match || match.isDirectory) throw new Error(`插件入口文件不存在: ${item}`)
  }
  return {
    manifest,
    sha256: createHash("sha256").update(source).digest("hex"),
    signature: "unsigned",
    totalBytes,
    entryCount: usableEntries.length,
    rootPrefix: prefix
  }
}

function entryText(entry: AdmZip.IZipEntry): string {
  return entry.getData().toString("utf8")
}

function safeManagedPath(root: string, child: string): string {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(child)
  const relative = path.relative(resolvedRoot, resolved)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("插件路径越界")
  return resolved
}

function safeExistingPath(root: string, child: string): string {
  return safeManagedPath(root, path.resolve(child))
}

function safeRealFile(root: string, child: string): string {
  const realRoot = fs.realpathSync(root)
  const realChild = fs.realpathSync(child)
  const relative = path.relative(realRoot, realChild)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("插件入口路径越界")
  if (!fs.statSync(realChild).isFile()) throw new Error("插件入口不存在")
  return realChild
}

export class CanvasPluginPackageStore {
  readonly packagesDir: string
  readonly stagingDir: string
  readonly rollbackDir: string

  constructor(
    readonly storageDir: string,
    readonly builtinRoot?: string
  ) {
    this.packagesDir = path.join(storageDir, "packages")
    this.stagingDir = path.join(storageDir, "staging")
    this.rollbackDir = path.join(storageDir, "rollback")
    for (const dir of [storageDir, this.packagesDir, this.stagingDir, this.rollbackDir])
      fs.mkdirSync(dir, { recursive: true })
  }

  inspectZip(buffer: Buffer | Uint8Array): CanvasPluginZipInspection {
    return inspectCanvasPluginZip(buffer)
  }

  installZip(
    buffer: Buffer | Uint8Array,
    existing?: CanvasPluginRecord,
    options?: { allowDowngrade?: boolean }
  ): CanvasPluginInstallResult {
    const inspection = this.inspectZip(buffer)
    if (existing) {
      const comparison = compareCanvasPluginSemver(
        inspection.manifest.version ?? "0.0.0",
        existing.version
      )
      if (comparison < 0 && !options?.allowDowngrade) throw new Error("DOWNGRADE_BLOCKED")
    }
    const staging = path.join(
      this.stagingDir,
      `${inspection.manifest.id}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    )
    const finalDir = safeManagedPath(
      this.packagesDir,
      path.join(this.packagesDir, inspection.manifest.id)
    )
    fs.mkdirSync(staging, { recursive: true })
    let previousRootDir: string | undefined
    try {
      const zip = new AdmZip(Buffer.from(buffer))
      let extractedBytes = 0
      for (const entry of zip.getEntries()) {
        if (isIgnoredZipMetadataEntry(entry.entryName)) continue
        const relative = canonicalZipEntryName(entry.entryName)
        if (entry.isDirectory) continue
        const target = safeManagedPath(staging, path.join(staging, relative))
        const data = entry.getData()
        extractedBytes += data.byteLength
        if (extractedBytes > MAX_UNPACKED_BYTES) throw new Error("插件解压后大小超过限制")
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, data)
      }
      const manifestPath = path.join(staging, `${inspection.rootPrefix}manifest.json`)
      const root = inspection.rootPrefix ? path.join(staging, inspection.rootPrefix) : staging
      if (!fs.existsSync(manifestPath)) throw new Error("manifest.json 缺失")
      const oldDir =
        existing?.source === "local_zip" && existing.rootDir && fs.existsSync(existing.rootDir)
          ? safeExistingPath(this.packagesDir, existing.rootDir)
          : undefined
      if (oldDir) {
        previousRootDir = path.join(this.rollbackDir, `${existing!.id}-${existing!.version}`)
        fs.rmSync(previousRootDir, { recursive: true, force: true })
        fs.renameSync(oldDir, previousRootDir)
      }
      try {
        fs.rmSync(finalDir, { recursive: true, force: true })
        fs.renameSync(root, finalDir)
      } catch (error) {
        fs.rmSync(finalDir, { recursive: true, force: true })
        if (previousRootDir && fs.existsSync(previousRootDir))
          fs.renameSync(previousRootDir, finalDir)
        throw error
      }
      if (root !== staging) fs.rmSync(staging, { recursive: true, force: true })
      return {
        ...inspection,
        rootDir: finalDir,
        previousRootDir,
        previousVersion: existing?.version
      }
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true })
      if (previousRootDir && fs.existsSync(previousRootDir) && !fs.existsSync(finalDir))
        fs.renameSync(previousRootDir, finalDir)
      throw error
    }
  }

  linkDev(rootDir: string): {
    manifest: CanvasPluginManifest
    rootDir: string
    signature: CanvasPluginSignature
  } {
    const realRoot = fs.realpathSync(rootDir)
    const manifestPath = path.join(realRoot, "manifest.json")
    if (!fs.statSync(realRoot).isDirectory() || !fs.existsSync(manifestPath))
      throw new Error("开发目录缺少 manifest.json")
    const manifest = parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")))
    for (const relative of [manifest.main, ...(manifest.ui ? [manifest.ui] : [])]) {
      const target = safeManagedPath(realRoot, path.join(realRoot, relative))
      try {
        safeRealFile(realRoot, target)
      } catch {
        throw new Error(`开发入口不存在或越界: ${relative}`)
      }
    }
    return { manifest, rootDir: realRoot, signature: "unsigned" }
  }

  unlinkDev(_record: CanvasPluginRecord): void {
    // Dev Link 的源码目录由开发者管理，卸载只移除 registry 记录。
  }

  scanBuiltin(): Array<{
    manifest: CanvasPluginManifest
    rootDir: string
    signature: CanvasPluginSignature
  }> {
    if (!this.builtinRoot || !fs.existsSync(this.builtinRoot)) return []
    const output: Array<{
      manifest: CanvasPluginManifest
      rootDir: string
      signature: CanvasPluginSignature
    }> = []
    for (const id of fs.readdirSync(this.builtinRoot)) {
      const rootDir = path.join(this.builtinRoot, id)
      const manifestPath = path.join(rootDir, "manifest.json")
      if (!fs.statSync(rootDir).isDirectory() || !fs.existsSync(manifestPath)) continue
      try {
        const manifest = parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")))
        output.push({ manifest, rootDir, signature: "verified" })
      } catch {
        // Ignore invalid optional builtins so startup remains available.
      }
    }
    return output
  }

  removeInstalled(record: CanvasPluginRecord): void {
    if (record.source === "builtin" || record.source === "dev_link") return
    const target = safeManagedPath(this.packagesDir, record.rootDir)
    fs.rmSync(target, { recursive: true, force: true })
    if (record.previousRootDir)
      fs.rmSync(safeExistingPath(this.rollbackDir, record.previousRootDir), {
        recursive: true,
        force: true
      })
  }

  rollback(record: CanvasPluginRecord): CanvasPluginInstallResult {
    if (!record.previousRootDir || !fs.existsSync(record.previousRootDir))
      throw new Error("ROLLBACK_UNAVAILABLE")
    const current = safeManagedPath(this.packagesDir, record.rootDir)
    const previous = safeExistingPath(this.rollbackDir, record.previousRootDir)
    const manifestPath = path.join(previous, "manifest.json")
    if (!fs.existsSync(manifestPath)) throw new Error("ROLLBACK_UNAVAILABLE")
    const manifest = parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")))
    const temporary = path.join(
      this.stagingDir,
      `rollback-${Date.now()}-${Math.random().toString(16).slice(2)}`
    )
    const target = safeManagedPath(this.rollbackDir, path.join(this.rollbackDir, `${record.id}-${record.version}`))
    fs.rmSync(target, { recursive: true, force: true })
    fs.renameSync(current, temporary)
    try {
      fs.renameSync(previous, current)
      fs.renameSync(temporary, target)
    } catch (error) {
      if (!fs.existsSync(current) && fs.existsSync(temporary)) fs.renameSync(temporary, current)
      throw error
    }
    return {
      manifest,
      sha256: "rollback",
      signature: record.signature,
      totalBytes: 0,
      entryCount: 0,
      rootPrefix: "",
      rootDir: current,
      previousRootDir: target,
      previousVersion: record.version
    }
  }
}
