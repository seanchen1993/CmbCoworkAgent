import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { DesignImportBaselineRef } from "../../../shared/requirement-design-source.ts"

export const REQUIREMENT_BASELINES_DIR = "requirement-baselines"
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_FILES = 4096

type FileDigest = { path: string; sha256: string; bytes: number }
type BundleManifest = { version: 1; entryPath: string; files: FileDigest[] }

export function designSourceDigest(data: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`
}

function safeRelativePath(name: string): string {
  if (!name || name.includes("\\") || name.includes("\0") || name.includes(":") ||
      name.split("/").some((part) => part === "" || part === "." || part === ".."))
    throw new Error("设计快照路径无效")
  return name
}

async function readBundleFile(root: string, name: string, limit = MAX_FILE_BYTES): Promise<Buffer> {
  const target = path.join(root, safeRelativePath(name))
  const stat = await lstat(target)
  if (!stat.isFile() || stat.size > limit || await realpath(target) !== target)
    throw new Error("设计快照包含不安全或超限文件")
  const data = await readFile(target)
  if (data.length !== stat.size) throw new Error("设计快照文件在读取期间发生变化")
  return data
}

export async function listDesignSnapshotFiles(directory: string): Promise<string[]> {
  const files: string[] = []
  async function visit(relative: string, depth: number): Promise<void> {
    if (depth > 32) throw new Error("设计快照资源目录过深")
    for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name
      safeRelativePath(name)
      if (entry.isDirectory()) await visit(name, depth + 1)
      else {
        if (!entry.isFile() || files.length >= MAX_FILES) throw new Error("设计快照文件数量或类型无效")
        files.push(name)
      }
    }
  }
  await visit("", 0)
  return files.sort()
}

export type DesignSnapshotFile = { path: string; data: string | Uint8Array }

export async function writeDesignSourceBundle(
  parent: string,
  id: string,
  entryPath: string,
  entries: Iterable<DesignSnapshotFile> | AsyncIterable<DesignSnapshotFile>,
  signal?: AbortSignal
): Promise<{ directory: string; sha256: string }> {
  safeRelativePath(id)
  if (id.includes("/")) throw new Error("设计快照标识无效")
  safeRelativePath(entryPath)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const root = await realpath(parent)
  if (root !== path.resolve(parent)) throw new Error("设计快照目录不可包含符号链接")
  const directory = path.join(root, id)
  const staging = path.join(root, `.snapshot-${randomUUID()}`)
  await mkdir(staging, { mode: 0o700 })
  try {
    const manifest: BundleManifest = { version: 1, entryPath, files: [] }
    const names = new Set<string>()
    let total = 0
    for await (const entry of entries) {
      signal?.throwIfAborted()
      const name = safeRelativePath(entry.path)
      const bytes = Buffer.byteLength(entry.data)
      if (names.has(name) || names.size >= MAX_FILES || bytes > MAX_FILE_BYTES ||
          (total += bytes) > MAX_BUNDLE_BYTES) throw new Error("设计快照文件重复或超过容量限制")
      names.add(name)
      const target = path.join(staging, "files", name)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, entry.data, { flag: "wx", mode: 0o600, signal })
      manifest.files.push({ path: name, sha256: designSourceDigest(entry.data), bytes })
    }
    if (!names.has(entryPath)) throw new Error("设计快照缺少入口文件")
    const json = JSON.stringify(manifest)
    await writeFile(path.join(staging, "baseline.json"), json, { flag: "wx", mode: 0o600, signal })
    signal?.throwIfAborted()
    await rename(staging, directory)
    return { directory, sha256: designSourceDigest(json) }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function captureHtmlRequirementBaseline(input: {
  artifactDirectory: string
  root: string
  entryPath: string
  files: Iterable<string>
  html?: string
  signal?: AbortSignal
}): Promise<{ ref: Extract<DesignImportBaselineRef, { kind: "html" }>; rollback: () => Promise<void> }> {
  const root = await realpath(input.root)
  const artifactDirectory = await realpath(input.artifactDirectory)
  const id = randomUUID()
  const { directory, sha256 } = await writeDesignSourceBundle(
    path.join(artifactDirectory, REQUIREMENT_BASELINES_DIR), id, input.entryPath,
    (async function* () {
      for (const name of new Set([input.entryPath, ...input.files])) {
        yield { path: name, data: name === input.entryPath && input.html !== undefined
          ? input.html : await readBundleFile(root, name) }
      }
    })(),
    input.signal
  )
  return {
    ref: { kind: "html", id, sha256, entryPath: input.entryPath },
    rollback: () => rm(directory, { recursive: true, force: true })
  }
}

export async function readDesignSourceBundle(
  directory: string, sha256: string, signal?: AbortSignal
): Promise<{ root: string; entryPath: string; files: string[] }> {
  if (await realpath(directory) !== path.resolve(directory)) throw new Error("设计快照目录无效")
  const bytes = await readBundleFile(directory, "baseline.json", 2 * 1024 * 1024)
  if (designSourceDigest(bytes) !== sha256) throw new Error("设计快照清单校验失败")
  const manifest = JSON.parse(bytes.toString("utf8")) as BundleManifest
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length > MAX_FILES)
    throw new Error("设计快照清单无效")
  const root = path.join(directory, "files")
  const files = new Set<string>()
  let total = 0
  for (const entry of manifest.files) {
    signal?.throwIfAborted()
    const data = await readBundleFile(root, entry.path)
    if (files.has(entry.path) || data.length !== entry.bytes ||
        (total += data.length) > MAX_BUNDLE_BYTES || designSourceDigest(data) !== entry.sha256)
      throw new Error("设计快照资源校验失败")
    files.add(entry.path)
  }
  if (!files.has(manifest.entryPath)) throw new Error("设计快照缺少入口文件")
  return { root, entryPath: manifest.entryPath, files: [...files] }
}

export async function readRequirementBaseline(
  artifactDirectory: string, baseline: DesignImportBaselineRef, signal?: AbortSignal
) {
  if (!/^[a-f0-9-]{36}$/.test(baseline.id)) throw new Error("设计基线标识无效")
  const canonical = await realpath(artifactDirectory)
  const bundle = await readDesignSourceBundle(
    path.join(canonical, REQUIREMENT_BASELINES_DIR, baseline.id), baseline.sha256, signal
  )
  if (baseline.kind === "html" && bundle.entryPath !== baseline.entryPath)
    throw new Error("设计基线入口与导入记录不一致")
  return bundle
}
