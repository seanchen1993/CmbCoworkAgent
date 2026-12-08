import { keepAtSource } from "../storage-management/migration-scope"
import { createPrivateDirectoryScript } from "./windows-private-directory"
import { renameStagedFile, withWindowsSharingRetry } from "./staged-file-rename"
import { execFile } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { lstat, mkdir, open, readdir, realpath, rename, rm, statfs, utimes } from "node:fs/promises"
import { dirname, isAbsolute, join, parse, relative, resolve, sep, toNamespacedPath } from "node:path"
import { promisify } from "node:util"
import { pipeline } from "node:stream/promises"

const execute = promisify(execFile)
const mkdirErrorCodes: Record<number, string | undefined> = {
  2: "ENOENT",
  3: "ENOENT",
  5: "EACCES",
  80: "EEXIST",
  112: "ENOSPC",
  183: "EEXIST",
  267: "ENOTDIR"
}

async function windowsDirectoryOperation(path: string, script: string): Promise<string> {
  const powershell = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  )
  const { stdout } = await execute(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from("$ErrorActionPreference='Stop'\n" + script, "utf16le").toString("base64")
    ],
    {
      env: { ...process.env, CMB_STORAGE_CHECK_PATH: path },
      windowsHide: true,
      timeout: 30000
    }
  )
  return stdout.trim()
}

export function isWithin(parent: string, candidate: string): boolean {
  const suffix = relative(parent, candidate)
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix))
}

export function isSupportedWindowsStorageVolume(drive: string): boolean {
  return drive === "Fixed/NTFS"
}

export async function validateLocalStorageParent(parent: string): Promise<string> {
  if (!isAbsolute(parent)) throw new Error("请选择本地磁盘上的绝对路径")
  const path = await realpath(parent)
  if (process.platform === "win32") {
    const drive = await windowsDirectoryOperation(
      resolve(parent),
      String.raw`
[AppContext]::SetSwitch('Switch.System.IO.UseLegacyPathHandling',$false)
[AppContext]::SetSwitch('Switch.System.IO.BlockLongPaths',$false)
$path = $env:CMB_STORAGE_CHECK_PATH
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
if ($path -notmatch '^[a-z]:\\') { throw 'A local drive letter is required.' }
# Windows PowerShell's Get-Item can reject paths longer than MAX_PATH.
$directory = [IO.DirectoryInfo]::new('\\?\' + $path)
while ($null -ne $directory) {
  $attributes = [IO.File]::GetAttributes($directory.FullName)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { Write-Output 'reparse'; return }
  if (!($attributes -band [IO.FileAttributes]::Directory)) { throw 'Expected a directory.' }
  $directory = $directory.Parent
}
Write-Output ($drive.DriveType.ToString() + '/' + $drive.DriveFormat)
`
    ).catch(() => {
      throw new Error("请选择本地固定 NTFS 磁盘中的普通文件夹")
    })
    if (drive === "reparse") throw new Error("存储路径经过 Windows 重解析点或目录联接")
    if (!isSupportedWindowsStorageVolume(drive)) {
      throw new Error("请选择本地固定 NTFS 磁盘中的普通文件夹")
    }
  }
  if (relative(resolve(parent), path) || !(await lstat(path)).isDirectory()) {
    throw new Error("存储路径不能通过链接、目录联接或别名访问")
  }
  return path
}

export async function createPrivateDataDirectory(path: string): Promise<void> {
  if (process.platform !== "win32") {
    await mkdir(path, { mode: 0o700 })
    return
  }
  try {
    await windowsDirectoryOperation(toNamespacedPath(path), createPrivateDirectoryScript)
  } catch (cause) {
    const win32Error = (cause as { code?: number }).code
    throw Object.assign(new Error("无法为目标目录设置并验证当前用户专用的访问权限", { cause }), {
      code: mkdirErrorCodes[win32Error ?? 0], path
    })
  }
}

export async function reserveSpace(path: string, bytes: number, label = "目标磁盘"): Promise<void> {
  const volume = await statfs(path, { bigint: true })
  if (volume.bavail * volume.bsize < BigInt(bytes))
    throw new Error(label + "剩余空间不足，请释放空间后重试")
}

export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

export async function directoryIdentity(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true })
  if (info.isSymbolicLink() || !info.isDirectory() || relative(path, await realpath(path))) {
    throw new Error("目录位置或类型已改变，已暂停存储操作")
  }
  return [info.dev, info.ino].join(":")
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
  publish: (temp: string, dest: string) => Promise<void> = rename
): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp"
  const handle = await open(temp, "wx", 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(value))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await publish(temp, path)
  } catch (error) {
    // Cleanup can encounter the same sharing violation. Preserve the publication error.
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  if (process.platform !== "win32") {
    const directory = await open(dirname(path), "r")
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  }
}

export interface FileEntry {
  readOnly?: true
  name: string
  id: string
  size: number
  modified: number
  changed: string
  hash: string
}
export interface TreeManifest {
  directories: string[]
  directoryTimes: Record<string, number>
  files: FileEntry[]
}

// External native messaging registrations and their secrets stay bound to the original profile.

export async function hashStableFile(
  root: string,
  name: string,
  signal?: AbortSignal,
  privateCopy = false
): Promise<FileEntry> {
  signal?.throwIfAborted()
  const path = join(root, name)
  if (!isWithin(root, path) || relative(path, await realpath(path))) {
    throw new Error("文件已改变或指向目录外部：" + name)
  }
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) throw new Error("迁移仅支持普通文件：" + name)
  if (privateCopy && before.nlink !== 1n) throw new Error("暂存副本含非独立普通文件：" + name)
  const handle = await open(path, "r")
  try {
    const opened = await handle.stat({ bigint: true })
    const hash = createHash("sha256")
    for await (const chunk of handle.createReadStream({ autoClose: false, signal }))
      hash.update(chunk)
    const after = await lstat(path, { bigint: true })
    if (
      before.dev !== opened.dev ||
      before.ino !== opened.ino ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      (privateCopy && (opened.nlink !== 1n || after.nlink !== 1n)) ||
      after.size !== before.size ||
      after.ctimeNs !== before.ctimeNs
    ) {
      throw new Error("文件在校验期间发生变化：" + name)
    }
    return {
      name,
      id: [before.dev, before.ino].join(":"),
      size: Number(before.size),
      modified: Number(before.mtimeNs) / 1e9,
      changed: String(before.ctimeNs),
      hash: hash.digest("hex"),
      ...(process.platform === "win32" && !(before.mode & 0o200n) && { readOnly: true as const })
    }
  } finally {
    await handle.close()
  }
}

/** Run after all offline conversions and renames. Change only privately copied files.
 * The read handle pins the same inode while the Windows ReadOnly bit is set. */
export async function restoreReadOnlyFiles(root: string, names: string[], signal?: AbortSignal) {
  await boundedFiles(names, async (name) => {
    signal?.throwIfAborted()
    const path = join(root, name)
    if (!isWithin(root, path) || relative(path, await realpath(path)))
      throw new Error("只读文件不在已验证的暂存目录：" + name)
    const handle = await open(path, "r")
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("无法确认只读副本归属：" + name)
      await handle.chmod(0o444)
    } finally {
      await handle.close()
    }
  })
}

// File counters are shared by the four workers. Skip renderer work between updates, while
// publishing the latest counts immediately at phase boundaries and on lock transitions.
function throttleFileProgress(notify: () => void) {
  let nextUpdate = 0
  return (immediate = false) => {
    const now = performance.now()
    if (immediate || now >= nextUpdate) {
      nextUpdate = now + 150
      notify()
    }
  }
}

export async function scanStorageTree(
  root: string,
  signal?: AbortSignal,
  include?: (relativeName: string) => boolean,
  progress?: (count: number, total?: number) => void,
  directoryIds?: Map<string, string>
): Promise<TreeManifest> {
  const manifest: TreeManifest = { files: [], directories: [], directoryTimes: Object.create(null) }
  const names: string[] = []
  let checked = 0
  const discovered = progress && throttleFileProgress(() => progress(names.length))
  const verified = progress && throttleFileProgress(() => progress(checked, names.length))
  discovered?.(true)
  async function visit(parent: string) {
    signal?.throwIfAborted()
    const dir = join(root, parent)
    const id = await directoryIdentity(dir)
    directoryIds?.set(parent, id)
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const name = join(parent, entry.name)
      if ((include && !include(name)) || keepAtSource(root, join(root, name))) continue
      if (entry.isSymbolicLink()) throw new Error("数据目录含待处理的文件链接：" + name)
      if (entry.isDirectory()) {
        manifest.directories.push(name)
        const timestamp = (await lstat(join(root, name), { bigint: true })).mtimeNs
        manifest.directoryTimes[name] = Number(timestamp) / 1e9
        await visit(name)
      } else {
        names.push(name)
        discovered?.()
      }
    }
  }
  await visit("")
  verified?.(true)
  await boundedFiles(names, async (name, index) => {
    manifest.files[index] = await hashStableFile(root, name, signal)
    checked++
    verified?.(checked === names.length)
  })
  return manifest
}

// Keep disk concurrency bounded and wait for every in-flight handle to close on error.
async function boundedFiles<T>(items: T[], task: (value: T, index: number) => Promise<void>) {
  let cursor = 0,
    stopped = false
  const run = async () => {
    while (!stopped && cursor < items.length) {
      const index = cursor++
      try {
        await task(items[index], index)
      } catch (error) {
        stopped = true
        throw error
      }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(4, items.length) }, run))
  for (const result of results) if (result.status === "rejected") throw result.reason
}

export async function copyManifest(
  source: string,
  target: string,
  tree: TreeManifest,
  signal?: AbortSignal,
  progress?: (copied: number, reused: number, total: number, waiting: number) => void
): Promise<void> {
  let copied = 0
  let reused = 0
  let waiting = 0
  const total = tree.files.length
  const report = progress && throttleFileProgress(() => progress(copied, reused, total, waiting))
  const setWaiting = (locked: boolean) => {
    waiting += locked ? 1 : -1
    report?.(true)
  }
  report?.(true)
  for (const name of tree.directories) {
    signal?.throwIfAborted()
    const path = join(target, name)
    if (!(await exists(path))) await mkdir(path, { mode: 0o700 })
    await directoryIdentity(path)
  }
  let bytesSinceSpaceCheck = Number.MAX_SAFE_INTEGER
  await boundedFiles(tree.files, async (file) => {
    signal?.throwIfAborted()
    const dest = join(target, file.name)
    if (await exists(dest)) {
      const existing = await withWindowsSharingRetry(
        () => hashStableFile(target, file.name, signal, true), signal, setWaiting
      )
      if (existing.hash === file.hash) {
        // A crash may have completed rename but not set the recovery candidate timestamp.
        if (existing.modified !== file.modified) {
          await withWindowsSharingRetry(async () => {
            const handle = await open(dest, "r+")
            try {
              const stat = await handle.stat({ bigint: true })
              if (stat.nlink !== 1n || [stat.dev, stat.ino].join(":") !== existing.id ||
                String(stat.ctimeNs) !== existing.changed) throw new Error("暂存文件身份已改变：" + file.name)
              await handle.utimes(file.modified, file.modified)
            } finally {
              await handle.close()
            }
          }, signal, setWaiting)
        }
        reused++
        report?.(copied + reused === total)
        return
      }
      // Keep the old entry until the replacement is verified and ready to rename.
      // On Windows its reader may temporarily deny deletion but permit hashing.
    }
    if (bytesSinceSpaceCheck >= 64 * 1024 * 1024) {
      await reserveSpace(target, file.size + 16 * 1024 * 1024)
      bytesSinceSpaceCheck = 0
    }
    // Keep incomplete copies outside the publishable payload so a hard kill can be resumed.
    const temp = join(dirname(target), randomUUID() + ".partial")
    try {
      await pipeline(
        createReadStream(join(source, file.name)),
        createWriteStream(temp, { flags: "wx", mode: 0o600 }),
        { signal }
      )
      const handle = await open(temp, "r+")
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
      // The caller hashes the complete, published payload before any database is opened.
      await utimes(temp, file.modified, file.modified)
      await renameStagedFile(temp, target, file.name, signal, setWaiting)
      bytesSinceSpaceCheck += file.size
      copied++
      report?.(copied + reused === total)
    } catch (error) {
      // The same handle can also block cleanup. Recovery recognizes leftover UUID.partial files.
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  })
  for (const name of [...tree.directories].reverse()) {
    const modified = tree.directoryTimes[name]
    await utimes(join(target, name), modified, modified)
  }
}

export function assertSeparateStorageRoots(source: string, target: string, control: string): void {
  if (
    parse(source).root === source ||
    parse(target).root === target ||
    [
      [source, target],
      [source, control],
      [target, control]
    ].some(([a, b]) => isWithin(a, b) || isWithin(b, a))
  ) {
    throw new Error("源目录、目标目录和定位目录必须彼此独立")
  }
}
