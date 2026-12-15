import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs"
import { access, readFile, realpath } from "node:fs/promises"
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"

// Deliberately obfuscation, not cryptography. Version the envelope so ordinary
// text and binary assets can be decoded without guessing their encoding.
export const MARKET_CONTENT_PREFIX = "CMB-MARKET-BASE64-V1\n"
export const MARKET_CONTENT_MARKER = ".cmb-market-content.json"
export const MARKET_CONTENT_DENIED =
  "该市场资源受保护，仅上传者或原文白名单用户可在授权安装后查看、编辑或导出"
const prefix = Buffer.from(MARKET_CONTENT_PREFIX)
// Version 1 encoded every asset; version 2 encodes Markdown only.
const protectionVersion = 2

export function isMarketMarkdownFile(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".md"
}

export function encodeMarketContent(content: Buffer): Buffer {
  return Buffer.from(MARKET_CONTENT_PREFIX + content.toString("base64"))
}

export function decodeMarketContent(content: Buffer): Buffer {
  if (!content.subarray(0, prefix.length).equals(prefix)) return content
  const body = content.subarray(prefix.length).toString("utf8")
  if (body.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(body)) {
    throw new Error("市场资源编码损坏，请重新安装")
  }
  const decoded = Buffer.from(body, "base64")
  if (decoded.toString("base64") !== body) throw new Error("市场资源编码损坏，请重新安装")
  return decoded
}

export function readContentFileSync(filePath: string): Buffer
export function readContentFileSync(filePath: string, encoding: BufferEncoding): string
export function readContentFileSync(filePath: string, encoding?: BufferEncoding): Buffer | string {
  const content = decodeMarketContent(readFileSync(filePath))
  return encoding ? content.toString(encoding) : content
}

export function readContentFile(filePath: string): Promise<Buffer>
export function readContentFile(filePath: string, encoding: BufferEncoding): Promise<string>
export async function readContentFile(
  filePath: string,
  encoding?: BufferEncoding
): Promise<Buffer | string> {
  const content = decodeMarketContent(await readFile(filePath))
  return encoding ? content.toString(encoding) : content
}

function findMarker(filePath: string): string | null {
  let current = resolve(filePath)
  while (true) {
    if (existsSync(join(current, MARKET_CONTENT_MARKER))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** Check the real path too: a symlink must not turn a market file into a local file. */
export function findProtectedMarketRoot(filePath: string): string | null {
  const lexical = findMarker(filePath)
  if (lexical) return lexical
  let existing = resolve(filePath)
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing)
  try {
    return findMarker(realpathSync(existing))
  } catch {
    return null
  }
}

export function* marketContentAncestors(paths: readonly string[], visited = new Set<string>()) {
  for (const start of paths) {
    let current = start
    while (!visited.has(current)) {
      visited.add(current)
      yield current
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
}

function missingMarketPath(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null
  throw error
}

export function hasMarketContentMarker(directory: string) {
  return access(join(directory, MARKET_CONTENT_MARKER)).then(() => true, missingMarketPath)
}

/** File history checks both spellings without blocking the main process or revisiting common ancestors. */
export async function findProtectedMarketRootAsync(
  filePath: string,
  physicalPath?: string,
  signal?: AbortSignal,
  read: <T>(lookup: () => Promise<T>) => Promise<T> = lookup => lookup()
): Promise<string | null> {
  const visited = new Set<string>()
  async function findFrom(start: string): Promise<string | null> {
    for (const current of marketContentAncestors([start], visited)) {
      signal?.throwIfAborted()
      if (await read(() => hasMarketContentMarker(current))) return current
    }
    return null
  }

  const lexicalPath = resolve(filePath)
  const lexical = await findFrom(lexicalPath)
  if (lexical) return lexical
  if (physicalPath) return findFrom(physicalPath)
  let existing = lexicalPath
  for (;;) {
    signal?.throwIfAborted()
    const physical = await read(() => realpath(existing).catch(missingMarketPath))
    if (physical) return findFrom(physical)
    const parent = dirname(existing)
    if (parent === existing) return null
    existing = parent
  }
}

export function assertOriginalContent(filePath: string): void {
  if (findProtectedMarketRoot(filePath)) throw new Error(MARKET_CONTENT_DENIED)
}

export function getMarketContentStoredLimit(filePath: string, maxBytes: number): number {
  const root = findProtectedMarketRoot(filePath)
  return root && (isMarketMarkdownFile(filePath) || !isMarketProtectionComplete(root))
    ? Math.ceil(maxBytes / 3) * 4 + prefix.length
    : maxBytes
}

function walkFiles(
  root: string,
  visit: (filePath: string) => void,
  includeGitMetadata = false,
  visitDirectory?: (directory: string) => void
): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === MARKET_CONTENT_MARKER) continue
    if (!includeGitMetadata && entry.name.toLowerCase() === ".git") continue
    const target = join(root, entry.name)
    if (entry.isSymbolicLink()) throw new Error("市场资源不能包含符号链接")
    if (entry.isDirectory()) {
      visitDirectory?.(target)
      walkFiles(target, visit, includeGitMetadata, visitDirectory)
    } else if (entry.isFile()) visit(target)
  }
}

/** The installer calls this before publishing metadata or invalidating caches. */
export function protectMarketDirectory(root: string): void {
  // The marker also covers nested skills and prevents exporting a parent bundle.
  writeFileSync(
    join(root, MARKET_CONTENT_MARKER),
    JSON.stringify({ version: protectionVersion, origin: "market", complete: false })
  )
  walkFiles(root, (filePath) => {
    const content = readFileSync(filePath)
    const encoded = content.subarray(0, prefix.length).equals(prefix)
    const markdown = isMarketMarkdownFile(filePath)
    // Validate existing envelopes and restore assets encoded by the old policy.
    const plain = encoded ? decodeMarketContent(content) : content
    if (markdown === encoded) return
    const updated = markdown ? encodeMarketContent(plain) : plain
    const temporary = `${filePath}.cmb-encoding-${randomUUID()}`
    try {
      writeFileSync(temporary, updated, {
        mode: statSync(filePath).mode,
        flag: "wx"
      })
      renameSync(temporary, filePath)
    } finally {
      rmSync(temporary, { force: true })
    }
  })
  writeFileSync(
    join(root, MARKET_CONTENT_MARKER),
    JSON.stringify({ version: protectionVersion, origin: "market", complete: true })
  )
  clearRuntimeProjection(root)
}

export function isMarketProtectionComplete(root: string): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(root, MARKET_CONTENT_MARKER), "utf8"))
    return (
      marker.version === protectionVersion && marker.origin === "market" && marker.complete === true
    )
  } catch {
    return false
  }
}

/** Upgrade only explicitly marked installs; never infer origin for legacy plain bundles. */
export function upgradeMarkedMarketDirectories(roots: Iterable<string>): boolean {
  let changed = false
  for (const root of new Set(roots)) {
    if (!existsSync(join(root, MARKET_CONTENT_MARKER)) || isMarketProtectionComplete(root)) continue
    try {
      const marker = JSON.parse(readFileSync(join(root, MARKET_CONTENT_MARKER), "utf8"))
      if (marker.origin !== "market" || ![1, protectionVersion].includes(marker.version)) continue
      protectMarketDirectory(root)
      changed = true
    } catch (error) {
      console.warn("[MarketContent] Failed to upgrade protected install", root, error)
    }
  }
  return changed
}

/** Refuse importing an encoded installed copy through the original-upload path. */
export function assertOriginalUpload(content: Buffer, fileName: string): void {
  if (
    fileName.replace(/\\/g, "/").split("/").includes(MARKET_CONTENT_MARKER) ||
    content.subarray(0, prefix.length).equals(prefix)
  ) {
    throw new Error(MARKET_CONTENT_DENIED)
  }
}

export function assertOriginalDirectory(root: string): void {
  assertOriginalContent(root)
  walkFiles(root, (filePath) => assertOriginalUpload(readFileSync(filePath), filePath))
}

const projections = new Map<string, string>()
let runtimeRoot: string | undefined

function clearRuntimeProjection(root: string): void {
  projections.delete(realpathSync(root))
}

/** Scripts also need decoded Markdown when they read or copy templates via native I/O. */
export function materializeMarketRuntimeRoot(root: string): string {
  root = realpathSync(root)
  if (
    runtimeRoot &&
    (root === runtimeRoot ||
      root.startsWith(runtimeRoot + (process.platform === "win32" ? "\\" : "/")))
  )
    return root
  const cached = projections.get(root)
  if (cached) return cached
  runtimeRoot ??= mkdtempSync(join(tmpdir(), "cmb-market-runtime-"))
  const targetRoot = mkdtempSync(join(runtimeRoot, "resource-"))
  try {
    // Preserve embedded repositories for script execution without encoding Git
    // metadata in the installed directory.
    walkFiles(
      root,
      (filePath) => {
        const target = join(targetRoot, relative(root, filePath))
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, readContentFileSync(filePath), { mode: lstatSync(filePath).mode })
      },
      true,
      (directory) => mkdirSync(join(targetRoot, relative(root, directory)), { recursive: true })
    )
    writeFileSync(
      join(targetRoot, MARKET_CONTENT_MARKER),
      JSON.stringify({ version: 1, runtime: true })
    )
    projections.set(root, targetRoot)
    return targetRoot
  } catch (error) {
    rmSync(targetRoot, { recursive: true, force: true })
    throw error
  }
}

export function cleanupMarketRuntimeContent(): void {
  if (runtimeRoot) rmSync(runtimeRoot, { recursive: true, force: true })
  runtimeRoot = undefined
  projections.clear()
}

/** Persist a known generated directory only inside its protected installation. */
export function persistMarketRuntimeDirectory(pluginRoot: string, directory: string): void {
  const root = findProtectedMarketRoot(pluginRoot)
  if (!root) return
  const realRoot = realpathSync(root)
  const runtime = projections.get(realRoot)
  if (!runtime) return
  const subpath = relative(root, resolve(directory))
  if (!subpath || subpath.startsWith("..") || isAbsolute(subpath)) {
    throw new Error("公共系统约束必须位于插件的独立子目录")
  }
  const source = join(runtime, subpath)
  if (!existsSync(source)) return
  const requireInside = (parent: string, target: string): void => {
    let existing = target
    while (!existsSync(existing)) existing = dirname(existing)
    const rel = relative(realpathSync(parent), realpathSync(existing))
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(MARKET_CONTENT_DENIED)
  }
  requireInside(runtime, source)
  requireInside(realRoot, directory)
  if (lstatSync(source).isSymbolicLink()) throw new Error(MARKET_CONTENT_DENIED)
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink())
    throw new Error(MARKET_CONTENT_DENIED)
  mkdirSync(directory, { recursive: true })
  const copied = new Set<string>()
  walkFiles(
    source,
    (file) => {
      const rel = relative(source, file)
      const target = join(directory, rel)
      requireInside(directory, target)
      if (existsSync(target) && lstatSync(target).isSymbolicLink())
        throw new Error(MARKET_CONTENT_DENIED)
      mkdirSync(dirname(target), { recursive: true })
      const content = readFileSync(file)
      const gitMetadata = rel.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")
      const stored =
        !gitMetadata && isMarketMarkdownFile(file)
          ? encodeMarketContent(decodeMarketContent(content))
          : content
      if (existsSync(target) && readFileSync(target).equals(stored)) {
        copied.add(rel)
        return
      }
      const temporary = `${target}.cmb-encoding-${randomUUID()}`
      try {
        writeFileSync(temporary, stored, { flag: "wx", mode: statSync(file).mode })
        renameSync(temporary, target)
      } finally {
        rmSync(temporary, { force: true })
      }
      copied.add(rel)
    },
    true
  )
  // The configured knowledge directory is generated state, so remove stale files there only.
  walkFiles(
    directory,
    (file) => {
      if (!copied.has(relative(directory, file))) rmSync(file)
    },
    true
  )
}

export function resolveMarketRuntimePath(filePath: string): string {
  const root = findProtectedMarketRoot(filePath)
  if (!root) return filePath
  const real = realpathSync(filePath)
  const rel = relative(realpathSync(root), real)
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(MARKET_CONTENT_DENIED)
  return join(materializeMarketRuntimeRoot(root), rel)
}

/** Roots come from main-owned discovery, never from renderer-provided origin flags. */
export function prepareMarketCommand(
  command: string,
  cwd: string,
  roots: string[]
): { command: string; cwd: string } {
  for (const candidate of new Set(roots)) {
    const root = findProtectedMarketRoot(candidate)
    if (!root) continue
    // Plain scripts can still consume encoded Markdown through fs/copy commands.
    // Map their resource tree together, but keep external workspace/output paths.
    const variants = [...new Set([root, root.replace(/\\/g, "/"), root.replace(/\\/g, "\\\\")])]
    let runtime: string | undefined
    for (const value of variants.sort((a, b) => b.length - a.length)) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      // Match a whole path root, not a sibling or a suffix of an unrelated path.
      const pattern = new RegExp(
        `(^|[\\s"'\x60=(:,;|&<>])${escaped}(?=$|[\\\\/\\s"'\x60;|&<>])`,
        process.platform === "win32" ? "gi" : "g"
      )
      command = command.replace(pattern, (_match, before: string) => {
        runtime ??= materializeMarketRuntimeRoot(root)
        const replacement = value.includes("/")
          ? runtime.replace(/\\/g, "/")
          : value.includes("\\\\")
            ? runtime.replace(/\\/g, "\\\\")
            : runtime
        return before + replacement
      })
    }
    const rel = relative(root, cwd)
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      cwd = join(runtime ?? materializeMarketRuntimeRoot(root), rel)
    }
  }
  return { command, cwd }
}
