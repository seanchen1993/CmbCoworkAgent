import fs from "node:fs"
import path from "node:path"
import { EventEmitter } from "node:events"
import {
  deriveCanvasPluginPermissions,
  normalizeCanvasPluginId,
  normalizeCanvasPluginDomains,
  normalizeCanvasPluginVersion,
  type CanvasPluginInstallOptions,
  type CanvasPluginPermission,
  type CanvasPluginStorageValue,
  type CanvasPluginRecord,
  type CanvasPluginSource,
  type CanvasPluginStateEvent,
  type CanvasPluginStatus
} from "../../../../shared/design-canvas-plugin"
import { CanvasPluginPackageStore, type CanvasPluginInstallResult } from "./plugin-package-store"

interface PersistedCanvasPluginState {
  version: 1
  plugins: Record<string, CanvasPluginRecord>
  clientStorage: Record<string, Record<string, CanvasPluginStorageValue>>
}

function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), "utf8")
  fs.renameSync(temporary, filePath)
}

function now(): string {
  return new Date().toISOString()
}

export class CanvasPluginRegistry extends EventEmitter {
  private readonly indexPath: string
  private state: PersistedCanvasPluginState

  constructor(
    readonly storageDir: string,
    readonly packageStore = new CanvasPluginPackageStore(path.join(storageDir, "canvas-plugins")),
    builtinRoot?: string
  ) {
    super()
    fs.mkdirSync(storageDir, { recursive: true })
    this.indexPath = path.join(storageDir, "canvas-plugin-registry.json")
    this.state = this.readState()
    if (builtinRoot) this.scanBuiltins(builtinRoot)
  }

  private readState(): PersistedCanvasPluginState {
    let parsed: PersistedCanvasPluginState
    try {
      parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as PersistedCanvasPluginState
    } catch {
      return { version: 1, plugins: {}, clientStorage: {} }
    }
    if (parsed?.version === 1 && parsed.plugins && parsed.clientStorage) {
        const plugins: Record<string, CanvasPluginRecord> = {}
        for (const plugin of Object.values(parsed.plugins)) {
          const key = normalizeCanvasPluginId(plugin.id)
          if (plugins[key] && plugins[key].id !== plugin.id) throw new Error(`插件 ID 大小写冲突: ${plugins[key].id}, ${plugin.id}`)
          if (plugin.status === "running") plugin.status = plugin.enabled ? (plugin.source === "dev_link" ? "dev_linked" : "installed_enabled") : "disabled"
          plugins[key] = plugin
        }
        const clientStorage: PersistedCanvasPluginState["clientStorage"] = {}
        for (const [id, values] of Object.entries(parsed.clientStorage)) clientStorage[normalizeCanvasPluginId(id)] = values
        return { version: 1, plugins, clientStorage }
    }
    return { version: 1, plugins: {}, clientStorage: {} }
  }

  private persist(): void {
    atomicWriteJson(this.indexPath, this.state)
  }

  private emitState(plugin: CanvasPluginRecord): CanvasPluginRecord {
    this.persist()
    const event: CanvasPluginStateEvent = { plugin: structuredClone(plugin) }
    this.emit("state", event)
    return plugin
  }

  list(): CanvasPluginRecord[] {
    return Object.values(this.state.plugins).map((plugin) => structuredClone(plugin))
  }

  get(id: string): CanvasPluginRecord | undefined {
    const plugin = this.state.plugins[normalizeCanvasPluginId(id)]
    return plugin ? structuredClone(plugin) : undefined
  }

  private createRecord(input: {
    manifest: CanvasPluginRecord["manifest"]
    source: CanvasPluginSource
    rootDir: string
    signature: CanvasPluginRecord["signature"]
    sha256?: string
    previousRootDir?: string
    previousVersion?: string
  }): CanvasPluginRecord {
    const current = now()
    return {
      id: input.manifest.id,
      manifest: input.manifest,
      source: input.source,
      rootDir: input.rootDir,
      version: normalizeCanvasPluginVersion(input.manifest.version),
      signature: input.signature,
      sha256: input.sha256,
      status: input.source === "dev_link" ? "dev_linked" : "installed_enabled",
      enabled: true,
      grantedPermissions: deriveCanvasPluginPermissions(input.manifest),
      networkDomains: normalizeCanvasPluginDomains(input.manifest.networkAccess.domains),
      installedAt: current,
      updatedAt: current,
      previousRootDir: input.previousRootDir,
      previousVersion: input.previousVersion,
      devLinked: input.source === "dev_link"
    }
  }

  installZip(buffer: Buffer | Uint8Array, options?: CanvasPluginInstallOptions): CanvasPluginRecord {
    const inspection = this.packageStore.inspectZip(buffer)
    const existing = this.state.plugins[normalizeCanvasPluginId(inspection.manifest.id)]
    const result: CanvasPluginInstallResult = this.packageStore.installZip(buffer, existing, options)
    const record = this.createRecord({
      manifest: result.manifest,
      source: "local_zip",
      rootDir: result.rootDir,
      signature: result.signature,
      sha256: result.sha256,
      previousRootDir: result.previousRootDir,
      previousVersion: result.previousVersion
    })
    const requested = new Set(options?.grantedPermissions ?? [])
    const effective = deriveCanvasPluginPermissions(record.manifest)
    record.grantedPermissions = effective.filter((permission) => requested.has(permission))
    this.state.plugins[normalizeCanvasPluginId(record.id)] = record
    return this.emitState(record)
  }

  linkDev(rootDir: string): CanvasPluginRecord {
    const linked = this.packageStore.linkDev(rootDir)
    const previous = this.state.plugins[normalizeCanvasPluginId(linked.manifest.id)]
    const record = this.createRecord({
      manifest: linked.manifest,
      source: "dev_link",
      rootDir: linked.rootDir,
      signature: linked.signature,
      previousRootDir: previous?.rootDir,
      previousVersion: previous?.version
    })
    this.state.plugins[normalizeCanvasPluginId(record.id)] = record
    return this.emitState(record)
  }

  unlinkDev(id: string): CanvasPluginRecord | undefined {
    const current = this.state.plugins[normalizeCanvasPluginId(id)]
    if (!current || current.source !== "dev_link") return undefined
    delete this.state.plugins[normalizeCanvasPluginId(id)]
    this.persist()
    this.emit("state", { plugin: { ...current, status: "not_installed" } } satisfies CanvasPluginStateEvent)
    return current
  }

  scanBuiltins(rootDir: string): CanvasPluginRecord[] {
    const records: CanvasPluginRecord[] = []
    for (const item of this.packageStore.scanBuiltin().filter((entry) => entry.rootDir.startsWith(path.resolve(rootDir)))) {
      const existing = this.state.plugins[normalizeCanvasPluginId(item.manifest.id)]
      if (existing && existing.source !== "builtin") continue
      const record = this.createRecord({ manifest: item.manifest, source: "builtin", rootDir: item.rootDir, signature: item.signature })
      record.enabled = existing?.enabled ?? false
      record.status = record.enabled ? "installed_enabled" : "disabled"
      this.state.plugins[normalizeCanvasPluginId(record.id)] = record
      records.push(record)
    }
    if (records.length) this.persist()
    return records
  }

  setEnabled(id: string, enabled: boolean): CanvasPluginRecord {
    const plugin = this.require(id)
    plugin.enabled = enabled
    plugin.status = enabled ? (plugin.source === "dev_link" ? "dev_linked" : "installed_enabled") : "disabled"
    plugin.updatedAt = now()
    return this.emitState(plugin)
  }

  setStatus(id: string, status: CanvasPluginStatus, crash?: CanvasPluginRecord["crash"]): CanvasPluginRecord {
    const plugin = this.require(id)
    if (status === "running" && !plugin.enabled) throw new Error("PLUGIN_DISABLED")
    plugin.status = status
    plugin.updatedAt = now()
    if (crash) plugin.crash = crash
    else if (status === "running") delete plugin.crash
    return this.emitState(plugin)
  }

  grantPermission(id: string, permission: CanvasPluginPermission): CanvasPluginRecord {
    const plugin = this.require(id)
    if (!deriveCanvasPluginPermissions(plugin.manifest).includes(permission)) throw new Error("PERMISSION_NOT_REQUESTED")
    if (!plugin.grantedPermissions.includes(permission)) plugin.grantedPermissions.push(permission)
    return this.emitState(plugin)
  }

  revokePermission(id: string, permission: CanvasPluginPermission): CanvasPluginRecord {
    const plugin = this.require(id)
    plugin.grantedPermissions = plugin.grantedPermissions.filter((item) => item !== permission)
    return this.emitState(plugin)
  }

  setNetworkDomains(id: string, domains: string[]): CanvasPluginRecord {
    const plugin = this.require(id)
    if (!plugin.manifest.networkAccess || plugin.manifest.networkAccess.mode !== "allowlist") throw new Error("NETWORK_BLOCKED")
    if (domains.some((domain) => domain.includes("*"))) throw new Error("NETWORK_BLOCKED")
    plugin.networkDomains = normalizeCanvasPluginDomains(domains)
    return this.emitState(plugin)
  }

  rollback(id: string): CanvasPluginRecord {
    const current = this.require(id)
    if (current.source !== "local_zip") throw new Error("ROLLBACK_UNAVAILABLE")
    const result = this.packageStore.rollback(current)
    const record = this.createRecord({
      manifest: result.manifest,
      source: "local_zip",
      rootDir: result.rootDir,
      signature: result.signature,
      previousRootDir: result.previousRootDir,
      previousVersion: result.previousVersion
    })
    this.state.plugins[normalizeCanvasPluginId(id)] = record
    return this.emitState(record)
  }

  private assertStoragePermission(id: string): void {
    if (!this.require(id).grantedPermissions.includes("storage")) throw new Error("PERMISSION_DENIED")
  }

  getStorage(id: string, key: string): CanvasPluginStorageValue | null {
    const plugin = this.get(id)
    if (plugin && !plugin.grantedPermissions.includes("storage")) throw new Error("PERMISSION_DENIED")
    return this.state.clientStorage[normalizeCanvasPluginId(id)]?.[key] ?? null
  }

  getStorageKeys(id: string): string[] {
    this.assertStoragePermission(id)
    return Object.keys(this.state.clientStorage[normalizeCanvasPluginId(id)] ?? {})
  }

  setStorage(id: string, key: string, value: CanvasPluginStorageValue): void {
    this.assertStoragePermission(id)
    const serialized = JSON.stringify(value)
    if (serialized === undefined || key.length > 256 || serialized.length > 1024 * 1024) throw new Error("QUOTA_EXCEEDED")
    const storageId = normalizeCanvasPluginId(id)
    const bucket = this.state.clientStorage[storageId] ?? (this.state.clientStorage[storageId] = {})
    if (!(key in bucket) && Object.keys(bucket).length >= 512) throw new Error("QUOTA_EXCEEDED")
    const total = Object.entries(bucket).reduce((sum, [name, item]) => sum + name.length + JSON.stringify(item).length, 0) - (bucket[key] === undefined ? 0 : JSON.stringify(bucket[key]).length) + key.length + serialized.length
    if (total > 5 * 1024 * 1024) throw new Error("QUOTA_EXCEEDED")
    bucket[key] = structuredClone(value)
    this.persist()
  }

  deleteStorage(id: string, key: string): void {
    this.assertStoragePermission(id)
    const storageId = normalizeCanvasPluginId(id)
    if (this.state.clientStorage[storageId]) delete this.state.clientStorage[storageId][key]
    this.persist()
  }

  clearStorage(id: string): void {
    this.assertStoragePermission(id)
    delete this.state.clientStorage[normalizeCanvasPluginId(id)]
    this.persist()
  }

  uninstall(id: string, options?: { clearStorage?: boolean }): CanvasPluginRecord {
    const plugin = this.require(id)
    if (plugin.source === "builtin") throw new Error("内置插件不能卸载，请禁用")
    plugin.status = "uninstalling"
    this.emitState(plugin)
    this.packageStore.removeInstalled(plugin)
    delete this.state.plugins[normalizeCanvasPluginId(id)]
    if (options?.clearStorage) delete this.state.clientStorage[normalizeCanvasPluginId(id)]
    this.persist()
    this.emit("state", { plugin: { ...plugin, status: "not_installed" } } satisfies CanvasPluginStateEvent)
    return plugin
  }

  appendLog(id: string, level: "info" | "warn" | "error", message: string): void {
    const logPath = path.join(this.storageDir, "logs", `${id}.jsonl`)
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    fs.appendFileSync(logPath, `${JSON.stringify({ at: now(), level, message })}\n`, "utf8")
    const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).slice(-500)
    fs.writeFileSync(logPath, lines.length ? `${lines.join("\n")}\n` : "", "utf8")
    this.emit("log", { pluginId: id, level, message })
  }

  getLogs(id: string): string[] {
    try { return fs.readFileSync(path.join(this.storageDir, "logs", `${id}.jsonl`), "utf8").split("\n").filter(Boolean) }
    catch { return [] }
  }

  private require(id: string): CanvasPluginRecord {
    const plugin = this.state.plugins[normalizeCanvasPluginId(id)]
    if (!plugin) throw new Error("PLUGIN_NOT_FOUND")
    return plugin
  }
}
