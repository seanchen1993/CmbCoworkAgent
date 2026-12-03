import { execFile } from "node:child_process"
import { extname, join } from "node:path"
import { promisify } from "node:util"
import { assertOutsideInstallation } from "../storage-management/installation-paths"
import { protectedThreadLibraryRoots, registeredThreadLibraryDataset, requiresStorageLocationProtocol, updateProtectedStorageRoots } from "../storage-management/location"

const run = promisify(execFile)

// Inspect the exact package, including .asar.bak and decompressed .tmp files. Read only the
// ASAR header and package.json. For a compressed ZIP entry, discard preceding bytes in chunks.
// The child keeps archive parsing and ZIP decompression off the Electron event loop.
const inspect = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web.Extensions
$file = [IO.File]::OpenRead($env:CMB_UPDATE_INSPECT_FILE)
try {
  $stream = $file
  if ($env:CMB_UPDATE_INSPECT_FORMAT -eq 'zip') {
    Add-Type -AssemblyName System.IO.Compression
    $zip = [IO.Compression.ZipArchive]::new($file, 'Read')
    $entries = @($zip.Entries | Where-Object { $_.FullName.Replace('\','/') -eq 'resources/app.asar' })
    if ($entries.Count -ne 1) { throw 'Missing or ambiguous app.asar' }
    $stream = $entries[0].Open()
  }
  $reader = [IO.BinaryReader]::new($stream)
  if ($reader.ReadUInt32() -ne 4) { throw 'Invalid ASAR size pickle' }
  $size = $reader.ReadUInt32()
  if ($size -lt 8 -or $size -gt 32MB) { throw 'Invalid ASAR header' }
  $pickle = $reader.ReadUInt32()
  $length = $reader.ReadUInt32()
  if ($pickle -ne ($size - 4) -or $length -gt ($size - 8)) { throw 'Invalid ASAR header' }
  $json = [Web.Script.Serialization.JavaScriptSerializer]::new()
  $json.MaxJsonLength = 32MB
  $header = $json.DeserializeObject([Text.Encoding]::UTF8.GetString($reader.ReadBytes($length)))
  $entry = $header['files']['package.json']
  if ($null -eq $entry -or $entry['unpacked'] -or $entry['link'] -or $entry['size'] -le 0 -or
      $entry['size'] -gt 1MB -or $entry['offset'] -notmatch '^\d{1,12}$') { throw 'Invalid package entry' }
  $skip = [long]$entry['offset'] + $size - 8 - $length
  if ($stream.CanSeek) {
    $null = $stream.Seek($skip, 'Current')
  } else {
    $buffer = [byte[]]::new(65536)
    while ($skip -gt 0) {
      $n = $stream.Read($buffer, 0, [int][Math]::Min($skip, $buffer.Length))
      if ($n -eq 0) { throw 'Truncated app.asar' }
      $skip -= $n
    }
  }
  $bytes = $reader.ReadBytes($entry['size'])
  if ($bytes.Length -ne $entry['size']) { throw 'Truncated package.json' }
  $package = $json.DeserializeObject([Text.Encoding]::UTF8.GetString($bytes))
  if ($package['name'] -ne 'cmbdevclaw' -or $package['cmbStorageLocationVersion'] -isnot [int] -or
      $package['cmbStorageLocationVersion'] -ne 1) { throw 'Unsupported storage locator version' }
  if ($env:CMB_REQUIRE_THREAD_LIBRARIES -eq '1' -and
      ($package['cmbThreadStorageVersion'] -isnot [int] -or $package['cmbThreadStorageVersion'] -ne 1)) {
    throw 'Unsupported thread library version'
  }
} finally {
  if ($reader) { $reader.Dispose() }
  if ($zip) { $zip.Dispose() }
  $file.Dispose()
}
`

export async function assertLocatorCompatiblePackage(path: string, full = false): Promise<void> {
  if (full && extname(path).toLowerCase() !== ".zip") {
    throw new Error("当前安装包无法验证数据定位协议，请使用支持该协议的完整 ZIP 或 ASAR 包")
  }
  const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell",
    "v1.0", "powershell.exe")
  try {
    await run(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(inspect, "utf16le").toString("base64")], {
      env: { ...process.env, CMB_REQUIRE_THREAD_LIBRARIES: registeredThreadLibraryDataset() ? "1" : "0", CMB_UPDATE_INSPECT_FILE: path, CMB_UPDATE_INSPECT_FORMAT: full ? "zip" : "asar" },
      windowsHide: true, timeout: 120_000
    })
  } catch {
    throw new Error("更新或回滚包未能验证数据定位协议 v1，请使用兼容版本")
  }
}

export function assertInstallationSwapSafe(exe: string): void {
  if (process.platform === "win32") {
    const dataset = registeredThreadLibraryDataset()
    const roots = updateProtectedStorageRoots()
    if (dataset) roots.push(dataset.root, dataset.control, ...protectedThreadLibraryRoots(dataset.id, dataset.control))
    for (const root of roots) assertOutsideInstallation(root, exe)
  }
}

export async function assertUpdateTarget(path: string, full = false): Promise<void> {
  if (process.platform !== "win32") return
  const { hasPendingStorageMigration } = await import("../storage-migration")
  const dataset = registeredThreadLibraryDataset()
  const selective = dataset ? await import("../thread-storage/transfer") : undefined
  const pending = () => hasPendingStorageMigration() || (dataset && selective?.hasPendingThreadTransfer(dataset.root))
  if (pending()) throw new Error("请先完成或撤回数据迁移，再安装或回滚更新")
  if (requiresStorageLocationProtocol()) await assertLocatorCompatiblePackage(path, full)
  if (pending()) throw new Error("数据迁移已开始，请稍后重试更新")
}
