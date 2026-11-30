import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)

// Only the Windows inspector sees process command lines (pre-push arguments may contain
// credentials). The shipped wrapper invokes node with the absolute helper and hook name.
const inspect = String.raw`
$ErrorActionPreference = 'Stop'
$path = [regex]::Escape($env:CMB_UAT_HELPER_PATH.Replace('/', '\'))
$invocation = '(?:^|\s)(?:"' + $path + '"|' + $path + ')\s+"?(?:pre-commit|post-commit|pre-push)"?(?:\s|$)'
$timer = [Diagnostics.Stopwatch]::StartNew()
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$rows = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -Property ProcessId,CommandLine)
foreach ($row in $rows) {
  if ($row.CommandLine -and $row.CommandLine.Replace('/', '\') -notmatch $invocation) { continue }
  try { $p = [Diagnostics.Process]::GetProcessById($row.ProcessId) }
  catch [ArgumentException] { continue }
  try {
    $command = $row.CommandLine
    if (-not $command) {
      try { $owner = Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid }
      catch { $owner = $null }
      if ($owner -and $owner.ReturnValue -eq 0 -and $owner.Sid -and $owner.Sid -ne $userSid) { continue }
      # A node just starting or exiting can be visible before its command line is available.
      for ($i = 0; $i -lt 5 -and -not $command -and -not $p.HasExited; $i++) {
        Start-Sleep -Milliseconds 100
        $latest = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $row.ProcessId) -Property CommandLine
        $command = $latest.CommandLine
      }
      if ($p.HasExited) { continue }
      if (-not $command) { exit 3 }
      if ($command.Replace('/', '\') -notmatch $invocation) { continue }
    }
    if (-not $p.WaitForExit([int][Math]::Max(0, 30000 - $timer.ElapsedMilliseconds))) { exit 2 }
  } finally { $p.Dispose() }
}
# Windows PowerShell otherwise returns the status of the last statement, including a
# handled GetProcessById failure for a process that exited during the snapshot.
exit 0
`

export async function waitForWindowsUatHookWriters(helper: string): Promise<void> {
  const powershell = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  )
  try {
    await execute(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(inspect, "utf16le").toString("base64")
      ],
      { env: { ...process.env, CMB_UAT_HELPER_PATH: helper }, windowsHide: true, timeout: 45_000 }
    )
  } catch (error) {
    if ((error as { code?: number }).code === 3)
      throw new Error("Windows 无法核对本账户或身份不明的 Node 进程，请关闭相关程序后重试")
    throw new Error("无法确认旧版 Git hook 已退出，请等待正在运行的 Git 操作结束后重试")
  }
}
