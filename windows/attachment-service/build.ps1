[CmdletBinding()]
param([string]$Output, [switch]$RequireParser, [string]$TestRelease)

$ErrorActionPreference = 'Stop'
if (-not [Environment]::Is64BitProcess) { throw 'Use x64 PowerShell.' }
if ($env:VSCMD_ARG_TGT_ARCH -ne 'x64') {
  $vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe'
  $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  if (-not $vs) { throw 'MSVC x64 is required.' }
  $shell = Join-Path $vs 'Common7\Tools\Launch-VsDevShell.ps1'
  & $shell -Arch amd64 -HostArch amd64 -SkipAutomaticLocation | Out-Null
}

function Build-HostExecutable([string]$name, [string]$source) {
  $out = Join-Path $scratch "$name.exe"
  $obj = Join-Path $scratch "$name.obj"
  & cl.exe /nologo /std:c++20 /EHsc /O2 /MT /guard:cf /W4 /WX /utf-8 /DUNICODE /D_UNICODE "/Fo$obj" "/Fe$out" (Join-Path $PSScriptRoot $source) /link /DYNAMICBASE /NXCOMPAT /CETCOMPAT /HIGHENTROPYVA userenv.lib bcrypt.lib advapi32.lib crypt32.lib wintrust.lib shell32.lib ole32.lib user32.lib wtsapi32.lib
  if ($LASTEXITCODE -ne 0) { throw "Compile failed for $source" }
}

# Runs only the test executable with a fresh profile. No changes to any existing
# AppContainer, its ACLs or service accounts. Production uses a fixed identity.
function Invoke-ParserFixture([string]$test, [string[]]$arguments, [string[]]$files) {
  $name = 'Cmb.Attachment.Parser.v1'
  if ($RequireParser) {
    $name = 'Cmb.Attachment.Test.' + [guid]::NewGuid().ToString('N')
  }
  $sid = & $test --parser-sid $name
  if ($LASTEXITCODE -ne 0 -or $sid -notmatch '^S-1-15-2-[0-9-]+$') { throw 'Invalid LPAC SID.' }
  $mapping = 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings\' + $sid
  $package = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "Packages\$name"
  foreach ($file in $files) {
    & icacls.exe $file /grant ("*" + $sid + ':(RX)') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot grant read-only access to the temporary parser.' }
  }

  $owned = $false
  $ptr = [IntPtr]::Zero
  try {
    if ($RequireParser) {
      if ((Test-Path -LiteralPath $mapping) -or (Test-Path -LiteralPath $package)) {
        throw 'Test profile already exists.'
      }
      if (-not ('CmbTestProfile' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CmbTestProfile {
  [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  public static extern int CreateAppContainerProfile(string name, string title, string description,
    IntPtr capabilities, uint count, out IntPtr sid);
  [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  public static extern int DeleteAppContainerProfile(string name);
  [DllImport("advapi32.dll")] public static extern IntPtr FreeSid(IntPtr sid);
}
'@
      }
      $rc = [CmbTestProfile]::CreateAppContainerProfile($name, $name, $name, [IntPtr]::Zero, 0, [ref]$ptr)
      if ($rc -ne 0) { throw "Cannot create disposable LPAC profile ($rc)." }
      $owned = $true
      if ([Security.Principal.SecurityIdentifier]::new($ptr).Value -cne $sid -or
          (Get-ItemPropertyValue -LiteralPath $mapping -Name Moniker) -ine $name) {
        throw 'Unexpected test profile.'
      }
    }
    & $test @arguments $name
    if ($LASTEXITCODE -eq 2 -and -not $RequireParser -and -not $Output) {
      Write-Warning 'Parser unavailable. This build cannot be packaged.'
    } elseif ($LASTEXITCODE -ne 0) {
      throw 'Host regression failed.'
    }
  } finally {
    if ($owned) {
      [void][CmbTestProfile]::FreeSid($ptr)
      $rc = [CmbTestProfile]::DeleteAppContainerProfile($name)
      if ($rc -ne 0 -or (Test-Path -LiteralPath $mapping) -or (Test-Path -LiteralPath $package)) {
        throw "Check disposable profile cleanup for $name ($rc)."
      }
      Write-Host 'Disposable LPAC profile and directory removed.'
    }
  }
}

$scratch = Join-Path ([IO.Path]::GetTempPath()) ("cmb-attachment-" + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $scratch
try {
  if ($TestRelease) {
    if ($Output) { throw 'The unsigned console test cannot package a build.' }
    $vault = New-Item -ItemType Directory -Path (Join-Path $scratch "Vault")
    Build-HostExecutable 'console-test' 'console-test.cpp'
    $policy = @{
      version = 2
      clientSid = 'S-1-5-21-101-202-303-1001'
      workspace = 'synthetic'
      threadIncarnation = [guid]::NewGuid().ToString()
      recipient = 'test'
      validUntil = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 60000
      allowImport = $false
      allowSend = $false
      route = @{
        url = 'https://127.0.0.1:9'
        account = 'local'
        key = 'synthetic'
        model = 'local'
        inputBudget = 64000
        visionToolResults = $false
      }
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $vault.FullName 'policy.json'), $policy, [Text.UTF8Encoding]::new($false))
    $arguments = '"{0}" "{1}"' -f (Get-Item -LiteralPath $TestRelease).FullName, $vault.FullName
    $consoleTest = Start-Process -FilePath (Join-Path $scratch 'console-test.exe') -WindowStyle Hidden -ArgumentList $arguments -Wait -PassThru
    if ($consoleTest.ExitCode -ne 0) { throw "Private console test failed $($consoleTest.ExitCode)" }
    Write-Host 'SEA client console, confirmation, worker catalog and exit OK'
    if ($RequireParser) {
      Build-HostExecutable 'host-test' 'test.cpp'
      $stage = New-Item -ItemType Directory -Path (Join-Path $scratch 'Parser')
      $files = @($stage.FullName)
      foreach ($item in 'CmbAttachmentParser.exe','libvips-42.dll','libvips-cpp-8.17.3.dll','sharp-win32-x64.node') {
        $dest = Join-Path $stage.FullName $item
        Copy-Item -LiteralPath (Join-Path $TestRelease "Parser\$item") -Destination $dest
        $files += $dest
      }
      Invoke-ParserFixture (Join-Path $scratch 'host-test.exe') @('--test-release', $files[1], $stage.FullName) $files
    }
    return
  }
  Build-HostExecutable 'CmbAttachmentHost' 'host.cpp'
  Build-HostExecutable 'host-test' 'test.cpp'
  $hostPath = Join-Path $scratch 'CmbAttachmentHost.exe'
  & $hostPath --client
  if ($LASTEXITCODE -ne 5) { throw 'Unmanaged startup must be rejected.' }
  $test = Join-Path $scratch 'host-test.exe'
  if ($Output) {
    & $test --approved-build
    if ($LASTEXITCODE -ne 0) { throw 'No approved managed release.' }
    if ($RequireParser) { throw 'Disposable profiles cannot authorize packaging.' }
  }
  $fixture = Join-Path $scratch 'fixture.exe'
  Copy-Item -LiteralPath $test -Destination $fixture
  [IO.File]::WriteAllText((Join-Path $scratch 'private.probe'), 'synthetic')
  $null = New-Item -ItemType Directory -Path (Join-Path $scratch 'private')
  $config = Join-Path $scratch 'fixture.json'
  $blob = Join-Path $scratch 'fixture.blob'
  $nodeFixture = Join-Path $scratch 'node-fixture.exe'
  $inputConfig = @{
    main = Join-Path $PSScriptRoot 'fixture.cjs'
    output = $blob
    disableExperimentalSEAWarning = $true
  } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($config, $inputConfig, [Text.UTF8Encoding]::new($false))
  $node = (Get-Command node.exe).Source
  & $node --experimental-sea-config $config
  if ($LASTEXITCODE -ne 0) { throw 'Cannot prepare the local Node fixture.' }
  Copy-Item -LiteralPath $node -Destination $nodeFixture
  & signtool.exe remove /s $nodeFixture
  if ($LASTEXITCODE -ne 0) { throw 'Cannot prepare the build copy.' }
  $postject = Join-Path $PSScriptRoot '..\..\node_modules\postject\dist\cli.js'
  & $node $postject $nodeFixture NODE_SEA_BLOB $blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
  if ($LASTEXITCODE -ne 0) { throw 'Cannot bundle the local Node fixture.' }
  Invoke-ParserFixture $test @($fixture, $scratch, $nodeFixture) @($scratch, $fixture, $nodeFixture)
  if ($Output) { [IO.File]::Copy($hostPath, $Output, $false) }
} finally {
  if ((Get-Item -LiteralPath $scratch).FullName -ne $scratch) { throw 'Unexpected temporary path.' }
  Remove-Item -LiteralPath $scratch -Force -Recurse
  if (Test-Path -LiteralPath $scratch) { throw 'Temporary files remain.' }
}
