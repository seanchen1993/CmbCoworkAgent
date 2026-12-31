export const CANVAS_PLUGIN_PROTOCOL = "cmb.canvas-plugin" as const
export const CANVAS_PLUGIN_PROTOCOL_VERSION = 1 as const
export const CANVAS_PLUGIN_BUILTIN_ROOT = "resources/design-canvas-plugins" as const
export const CANVAS_PLUGIN_IPC_CHANNELS = {
  list: "canvas-plugin:list",
  get: "canvas-plugin:get",
  inspectZip: "canvas-plugin:inspect-zip",
  installZip: "canvas-plugin:install-zip",
  pickZip: "canvas-plugin:pick-zip",
  pickDevDir: "canvas-plugin:pick-dev-dir",
  linkDev: "canvas-plugin:link-dev",
  unlinkDev: "canvas-plugin:unlink-dev",
  setEnabled: "canvas-plugin:set-enabled",
  start: "canvas-plugin:start",
  stop: "canvas-plugin:stop",
  restart: "canvas-plugin:restart",
  rollback: "canvas-plugin:rollback",
  permissions: "canvas-plugin:get-permissions",
  grantPermission: "canvas-plugin:grant-permission",
  revokePermission: "canvas-plugin:revoke-permission",
  domains: "canvas-plugin:set-network-domains",
  logs: "canvas-plugin:get-logs",
  uninstall: "canvas-plugin:uninstall",
  storageGet: "canvas-plugin:client-storage-get",
  storageSet: "canvas-plugin:client-storage-set",
  storageDelete: "canvas-plugin:client-storage-delete",
  storageClear: "canvas-plugin:client-storage-clear",
  storageKeys: "canvas-plugin:client-storage-keys",
  state: "canvas-plugin:state",
  log: "canvas-plugin:log",
  crash: "canvas-plugin:crash",
  crashReport: "canvas-plugin:crash-report",
  openManager: "canvas-plugin:open-manager",
  modalVisibility: "canvas-plugin:modal-visibility",
  registerSurfaceHost: "canvas-plugin:register-surface-host",
  listViews: "canvas-plugin:list-views",
  setSurfaceBounds: "canvas-plugin:set-surface-bounds",
  setSurfaceVisibility: "canvas-plugin:set-surface-visibility",
  setViewVisibility: "canvas-plugin:set-view-visibility",
  disposeForCanvas: "canvas-plugin:dispose-for-canvas",
  viewState: "canvas-plugin:view-state",
  openView: "canvas-plugin:open-view",
  closeView: "canvas-plugin:close-view",
  uiClose: "canvas-plugin:ui-close",
  uiMessage: "canvas-plugin:ui-message",
  event: "canvas-plugin:event",
  uiEvent: "canvas-plugin:ui-event",
  uiOutbound: "canvas-plugin:ui-outbound",
  networkFetch: "canvas-plugin:network-fetch"
} as const

export const CANVAS_PLUGIN_PERMISSIONS = [
  "document:read",
  "document:write",
  "selection:read",
  "selection:write",
  "viewport:read",
  "viewport:write",
  "ui",
  "storage",
  "network",
  "fonts",
  "images",
  "export"
] as const

export type CanvasPluginPermission = (typeof CANVAS_PLUGIN_PERMISSIONS)[number]
export const CANVAS_PLUGIN_MANIFEST_PERMISSIONS = [
  ...CANVAS_PLUGIN_PERMISSIONS,
  "currentpage",
  "currentuser",
  "activeusers",
  "teamlibrary",
  "fileusers",
  "payments"
] as const
export type CanvasPluginManifestPermission = (typeof CANVAS_PLUGIN_MANIFEST_PERMISSIONS)[number]
export type CanvasPluginStatus =
  | "not_installed"
  | "installing"
  | "installed_enabled"
  | "disabled"
  | "running"
  | "crashed"
  | "dev_linked"
  | "uninstalling"
export type CanvasPluginSource = "local_zip" | "dev_link" | "builtin"
export type CanvasPluginSignature = "verified" | "unsigned" | "invalid"

export interface CanvasPluginNetworkAccess {
  mode: "none" | "allowlist"
  domains: string[]
}

export interface CanvasPluginMenuItem {
  name?: string
  command?: string
  separator?: boolean
}

export interface CanvasPluginRelaunchButton {
  command: string
  name: string
}

export interface CanvasPluginManifest {
  id: string
  name: string
  version?: string
  api: string
  main: string
  ui?: string
  editorType: string[]
  pixso?: { api?: string; compatible?: string[] }
  figma?: { api?: string; documentAccess?: string }
  permissions: CanvasPluginManifestPermission[]
  networkAccess: CanvasPluginNetworkAccess
  relaunchButtons: CanvasPluginRelaunchButton[]
  menu?: CanvasPluginMenuItem[]
  description?: string
  author?: string | { name?: string; email?: string }
}

export interface CanvasPluginRecord {
  id: string
  manifest: CanvasPluginManifest
  source: CanvasPluginSource
  status: CanvasPluginStatus
  rootDir: string
  version: string
  signature: CanvasPluginSignature
  sha256?: string
  enabled: boolean
  grantedPermissions: CanvasPluginPermission[]
  networkDomains: string[]
  installedAt: string
  updatedAt: string
  previousRootDir?: string
  previousVersion?: string
  devLinked?: boolean
  crash?: { message: string; at: string; stack?: string }
}

export interface CanvasPluginInstallOptions {
  allowDowngrade?: boolean
  grantedPermissions?: CanvasPluginPermission[]
}

export interface CanvasPluginEnvelope {
  protocol: typeof CANVAS_PLUGIN_PROTOCOL
  version: typeof CANVAS_PLUGIN_PROTOCOL_VERSION
  kind: "hello" | "ready" | "rpc" | "event" | "reply" | "error" | "close"
  channel: "plugin" | "ui" | "canvas"
  pluginId: string
  sessionId: string
  editorEpoch: string
  incarnation: number
  requestId?: string
  replyTo?: string
  seq: number
  method?: string
  payload?: unknown
  error?: { code: CanvasPluginErrorCode; message: string; retryable?: boolean }
}

export type CanvasPluginErrorCode =
  | "STALE_HANDLE"
  | "BUSY"
  | "READ_ONLY"
  | "PERMISSION_DENIED"
  | "REENTRANT_TRANSACTION"
  | "INVALID_MANIFEST"
  | "RESERVED_PLUGIN_ID"
  | "NETWORK_BLOCKED"
  | "QUOTA_EXCEEDED"
  | "TIMEOUT"
  | "PLUGIN_NOT_FOUND"
  | "PLUGIN_DISABLED"
  | "PLUGIN_CRASHED"
  | "INVALID_PACKAGE"
  | "DOWNGRADE_BLOCKED"
  | "INVALID_MESSAGE"

export interface CanvasPluginStateEvent {
  plugin: CanvasPluginRecord
  editorEpoch?: string
  incarnation?: number
}

export type CanvasPluginUiIntent = "none" | "shown" | "hidden" | "ui_closed" | "plugin_closed"

export interface CanvasPluginViewState {
  pluginId: string
  name: string
  active: boolean
  visible: boolean
  requestedVisible: boolean
  closed?: boolean
  requestedWidth?: number
  requestedHeight?: number
}

export const RESERVED_CANVAS_PLUGIN_IDS = new Set([
  "cmb-design-chart",
  "chart-plugin-data",
  "open-pencil",
  "cmb-design-canvas",
  "cmb.design-canvas.pixso",
  "pixso",
  "pixso-import",
  "pixso.internal",
  "figma",
  "figma-import"
])

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const PLUGIN_ID_RE = /^[A-Za-z0-9._-]{3,128}$/

export function isCanvasPluginSemver(value: unknown): value is string {
  return typeof value === "string" && SEMVER_RE.test(value.trim())
}

export function compareCanvasPluginSemver(left: string, right: string): number {
  const parse = (value: string) => value.split("+")[0].split("-")[0].split(".").map(Number)
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index++) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0)
  }
  return 0
}

export function isCanvasPluginId(value: unknown): value is string {
  if (typeof value !== "string") return false
  const normalized = value.trim()
  return PLUGIN_ID_RE.test(normalized) && !normalized.includes("..") && !/[\\/\s]/.test(normalized) && !RESERVED_CANVAS_PLUGIN_IDS.has(normalized.toLowerCase())
}

/** The transport and persistence key for a plugin ID is case-insensitive. */
export function normalizeCanvasPluginId(value: string): string {
  return value.trim().toLowerCase()
}

export function normalizeCanvasPluginRelativePath(value: string): string {
  return value.replace(/^(?:\.\/)+/, "")
}

export function isSafeCanvasPluginRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.includes("\\") || value.startsWith("/")) return false
  const normalized = value.split("/").filter(Boolean)
  return normalized.length > 0 && normalized.every((part) => part !== "." && part !== "..")
}

export function normalizeCanvasPluginDomains(domains: readonly string[]): string[] {
  const normalized = domains.map((value) => {
    const trimmed = value.trim()
    if (!trimmed) return ""
    let domain = trimmed
    if (/^https?:\/\//i.test(trimmed)) {
      try { domain = new URL(trimmed).hostname }
      catch { domain = trimmed }
    }
    return domain.toLowerCase().replace(/\.+$/, "")
  }).filter(Boolean)
  return [...new Set(normalized)]
}

export type CanvasPluginStorageValue = string | number | boolean | null | CanvasPluginStorageValue[] | { [key: string]: CanvasPluginStorageValue }

export function isCanvasPluginPermission(value: unknown): value is CanvasPluginPermission {
  return typeof value === "string" && (CANVAS_PLUGIN_PERMISSIONS as readonly string[]).includes(value)
}

export function isCanvasPluginManifestPermission(value: unknown): value is CanvasPluginManifestPermission {
  return typeof value === "string" && (CANVAS_PLUGIN_MANIFEST_PERMISSIONS as readonly string[]).includes(value)
}

export function deriveCanvasPluginPermissions(manifest: Pick<CanvasPluginManifest, "permissions" | "ui" | "networkAccess">): CanvasPluginPermission[] {
  const granular = new Set<CanvasPluginPermission>(manifest.permissions.filter(isCanvasPluginPermission))
  const requiresStandardCanvasPermissions = manifest.permissions.length === 0 ||
    manifest.permissions.some((permission) => !isCanvasPluginPermission(permission))
  if (requiresStandardCanvasPermissions) {
    for (const permission of [
      "document:read", "document:write", "selection:read", "selection:write",
      "viewport:read", "viewport:write", "storage", "export", "images", "fonts"
    ] as const) granular.add(permission)
    if (manifest.ui) granular.add("ui")
    if (manifest.networkAccess.mode === "allowlist" && manifest.networkAccess.domains.length) granular.add("network")
  }
  return [...granular]
}

export function normalizeCanvasPluginVersion(value: unknown): string {
  if (value === undefined || value === null || value === "") return "0.0.0"
  if (typeof value !== "string") throw new Error("manifest.version 必须是 semver")
  const trimmed = value.trim()
  if (/^\d+\.\d+$/.test(trimmed)) return `${trimmed}.0`
  if (!isCanvasPluginSemver(trimmed)) throw new Error("manifest.version 必须是 semver")
  return trimmed
}
