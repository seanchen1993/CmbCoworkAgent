import { keepAtSource } from "../storage-management/migration-scope"
import { execFile } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { lstat, mkdir, open, readdir, realpath, rename, rm, statfs, utimes } from "node:fs/promises"
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { pipeline } from "node:stream/promises"

const execute = promisify(execFile)

async function windowsDirectoryOperation(
  path: string,
  script: string,
  signal?: AbortSignal,
  timeout = 30000
): Promise<void> {
  const powershell = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  )
  await execute(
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
      timeout,
      signal
    }
  )
}

/** libuv classifies name-surrogate symlinks/junctions. Windows also has non-name-surrogate
 * tags (for example cloud placeholders) that may otherwise look like ordinary files. */
export async function checkWindowsReparsePoints(root: string, signal?: AbortSignal): Promise<void> {
  if (process.platform !== "win32") return
  await windowsDirectoryOperation(
    root,
    [
      "[AppContext]::SetSwitch('Switch.System.IO.UseLegacyPathHandling',$false)",
      "[AppContext]::SetSwitch('Switch.System.IO.BlockLongPaths',$false)",
      "$root = '\\\\?\\' + $env:CMB_STORAGE_CHECK_PATH",
      "$stack = New-Object 'System.Collections.Generic.Stack[string]'",
      "if ([IO.File]::GetAttributes($root) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsupported reparse point' }",
      "$stack.Push($root)",
      "while ($stack.Count) {",
      "  $dir = $stack.Pop()",
      "  foreach ($p in [IO.Directory]::EnumerateFileSystemEntries($dir)) {",
      "    if (($dir -eq $root -and $p.EndsWith('\\browser-native-host',[StringComparison]::OrdinalIgnoreCase)) -or $p.Substring(4) -eq $env:CMB_COWORK_TRACES_DIR) { continue }",
      "    $attr = [IO.File]::GetAttributes($p)",
      "    if ($attr -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsupported reparse point' }",
      "    if ($attr -band [IO.FileAttributes]::Directory) { $stack.Push($p) }",
      "  }",
      "}"
    ].join("\n"),
    signal,
    300000
  ).catch(() => {
    signal?.throwIfAborted()
    throw new Error("无法核对 Windows 文件属性；请处理源目录中不可读的文件、云占位文件或重解析点")
  })
}

export function isWithin(parent: string, candidate: string): boolean {
  const suffix = relative(parent, candidate)
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix))
}

export async function validateLocalStorageParent(parent: string): Promise<string> {
  if (!isAbsolute(parent)) throw new Error("请选择本地磁盘上的绝对路径")
  const path = await realpath(parent)
  if (relative(resolve(parent), path) || !(await lstat(path)).isDirectory()) {
    throw new Error("存储路径不能通过链接、目录联接或别名访问")
  }
  if (process.platform === "win32") {
    await windowsDirectoryOperation(
      path,
      [
        "$p = Get-Item -LiteralPath $env:CMB_STORAGE_CHECK_PATH -Force",
        "$drive = [IO.DriveInfo]::new($p.Root.FullName)",
        "if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'A fixed local NTFS drive is required.' }",
        "while ($null -ne $p) { if ($p.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsupported reparse point.' }; $p = $p.Parent }"
      ].join("\n")
    ).catch(() => {
      throw new Error("请选择本地固定 NTFS 磁盘中的普通文件夹")
    })
  }
  return path
}

export async function createPrivateDataDirectory(path: string): Promise<void> {
  // Reserve ownership with an exclusive mkdir. No data is written until this ACL is verified.
  await mkdir(path, { mode: 0o700 })
  if (process.platform !== "win32") return
  await windowsDirectoryOperation(
    path,
    [
      "$p = $env:CMB_STORAGE_CHECK_PATH",
      "$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User",
      "$sidType = [Security.Principal.SecurityIdentifier]",
      "$original = [IO.Directory]::GetAccessControl($p, [Security.AccessControl.AccessControlSections]::Owner)",
      "if (!$original.GetOwner($sidType).Equals($owner)) { throw 'Unexpected new directory owner' }",
      // Writing the owner, even if unchanged, requests WRITE_OWNER. Owners can replace the
      // DACL on a directory inherited from a Modify-only parent without that extra right.
      "$acl = New-Object Security.AccessControl.DirectorySecurity",
      "$acl.SetAccessRuleProtection($true, $false)",
      "$ids = @($owner, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'), [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))",
      "foreach ($id in $ids) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id,'FullControl','ContainerInherit,ObjectInherit','None','Allow')) }",
      "[IO.Directory]::SetAccessControl($p,$acl)",
      "$actual = [IO.Directory]::GetAccessControl($p)",
      "if (!$actual.AreAccessRulesProtected -or !$actual.GetOwner($sidType).Equals($owner)) { throw 'Unexpected owner or inherited ACL' }",
      "$required = [Collections.Generic.HashSet[string]]::new([string[]]$ids.Value)",
      "foreach ($rule in $actual.GetAccessRules($true,$true,$sidType)) {",
      "  if (!$required.Remove($rule.IdentityReference.Value) -or $rule.IsInherited -or $rule.AccessControlType -ne 'Allow') { throw 'Unexpected access grant' }",
      "  if ($rule.FileSystemRights -ne 'FullControl' -or $rule.InheritanceFlags -ne 'ContainerInherit,ObjectInherit' -or $rule.PropagationFlags -ne 'None') { throw 'Unexpected access rights' }",
      "}",
      "if ($required.Count) { throw 'Missing access grant' }"
    ].join("\n")
  ).catch(() => {
    throw new Error("无法为目标目录设置并验证当前用户专用的访问权限")
  })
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

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp"
  const handle = await open(temp, "wx", 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(value))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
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
  signal?: AbortSignal
): Promise<FileEntry> {
  signal?.throwIfAborted()
  const path = join(root, name)
  if (!isWithin(root, path) || relative(path, await realpath(path))) {
    throw new Error("文件已改变或指向目录外部：" + name)
  }
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) throw new Error("迁移仅支持普通文件：" + name)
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
      hash: hash.digest("hex")
    }
  } finally {
    await handle.close()
  }
}

export async function scanStorageTree(
  root: string,
  signal?: AbortSignal,
  include?: (relativeName: string) => boolean
): Promise<TreeManifest> {
  const manifest: TreeManifest = { files: [], directories: [], directoryTimes: Object.create(null) }
  const names: string[] = []
  async function visit(parent: string) {
    signal?.throwIfAborted()
    const dir = join(root, parent)
    await directoryIdentity(dir)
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
      }
    }
  }
  await visit("")
  await boundedFiles(names, async (name, index) => {
    manifest.files[index] = await hashStableFile(root, name, signal)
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
  signal?: AbortSignal
): Promise<void> {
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
      const existing = await hashStableFile(target, file.name, signal)
      if (existing.hash === file.hash) {
        // A crash may have completed rename but not set the recovery candidate timestamp.
        await utimes(dest, file.modified, file.modified)
        return
      }
      // Only a transaction-owned private destination may be resumed. Existing bytes can be
      // from an interrupted conversion, so publish a fresh copy for every mismatched file.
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
      await rename(temp, dest)
      bytesSinceSpaceCheck += file.size
    } finally {
      await rm(temp, { force: true })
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
