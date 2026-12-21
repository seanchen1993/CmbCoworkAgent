# Managed packaging template. Never called by the app or the development build.
# Requires PowerShell 7.3+ x64 and a previously provisioned, protected package.
[CmdletBinding()]
param([ValidateSet('Verify', 'Register', 'Unregister')][string]$Action = 'Verify')

$ErrorActionPreference = 'Stop'
# Sealed in the administrator's signed deployment package, not loaded from a file.
$hostSha256 = ''
if ($hostSha256 -notmatch '^[0-9A-Fa-f]{64}$') { throw 'No approved managed release.' }
if ($PSVersionTable.PSVersion -lt [version]'7.3' -or -not [Environment]::Is64BitProcess) {
  throw 'PowerShell 7.3+ x64 required.'
}
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run only in an authorized administrator session.'
}

$name = 'CmbAttachmentReader'
$identity = "NT SERVICE\$name"
$root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) $name
$exe = Join-Path $root 'CmbAttachmentHost.exe'
$binPath = '"' + $exe + '"'
$sc = Join-Path ([Environment]::SystemDirectory) 'sc.exe'

function Invoke-ScCommand([string[]]$Arguments) {
  & $sc @Arguments
  if ($LASTEXITCODE -ne 0) { throw "SCM rejected $($Arguments[0])." }
}

# Only the managed installer stages the files. Refuse a substituted path,
# user-writable install or unapproved binary before executing anything there.
function Assert-ProtectedImage([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected package.' }
  $acl = Get-Acl -LiteralPath $Path
  $admins = @('S-1-5-18', 'S-1-5-32-544')
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $admins) {
    throw 'Untrusted owner.'
  }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.IdentityReference.Value -in $admins) { continue }
    $mask = [Security.AccessControl.FileSystemRights]'ReadAndExecute, Synchronize'
    if ($rule.FileSystemRights -band (-bnot [int]$mask)) { throw 'Untrusted package writer.' }
  }
}

$existing = Get-CimInstance Win32_Service -Filter "Name='$name'"
if ($Action -eq 'Unregister') {
  if (-not $existing) { return }
  if ($existing.PathName -ne $binPath -or $existing.StartName -ne $identity) {
    throw 'A different service owns this name.'
  }
  if ($existing.State -ne 'Stopped') { throw 'Drain tasks and stop the service first.' }
  Invoke-ScCommand @('delete', $name)
  return
}

Assert-ProtectedImage $root
Assert-ProtectedImage $exe
$locked = [IO.File]::Open($exe, 'Open', 'Read', 'Read')
try {
  if ((Get-FileHash -InputStream $locked -Algorithm SHA256).Hash -ne $hostSha256) {
    throw 'Unapproved service image.'
  }
  & $exe --verify-package
  if ($LASTEXITCODE -ne 0) { throw 'Signature, identity or package ACL checks failed.' }
  if ($Action -eq 'Register') {
    if ($existing) { throw 'Refusing to replace an existing service.' }
    Invoke-ScCommand @('create', $name, 'binPath=', $binPath, 'type=', 'own',
      'obj=', $identity, 'start=', 'disabled')
  }
} finally {
  $locked.Dispose()
}
