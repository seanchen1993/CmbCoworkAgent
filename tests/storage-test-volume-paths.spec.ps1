# Both actions must reach their input guards while the target drive is absent.
$ErrorActionPreference = 'Stop'
$letter = 'RSTUVWXYZ'.ToCharArray() | Where-Object {
  !(Get-PSDrive -Name $_ -ErrorAction SilentlyContinue)
} | Select-Object -First 1
if (!$letter) { throw 'Test needs an unused drive letter.' }
$target = "${letter}:\CmbStorageUat"
$directory = Join-Path ([IO.Path]::GetTempPath()) ('cmb-storage-volume-' + [guid]::NewGuid().ToString('N'))
$image = Join-Path $directory 'target.vhdx'
$receipt = Join-Path $directory 'identity.json'
New-Item -ItemType Directory -Path $directory | Out-Null
try {
  # Reusing an existing directory and an invalid receipt stop before any disk operations.
  @{ imagePath = 'other'; mountRoot = $target } | ConvertTo-Json |
    Set-Content -LiteralPath $receipt -Encoding UTF8
  $guards = @{
    Create = 'Test image directory and target drive letter must be unused.'
    Remount = 'Test image path or mount directory differs from its creation receipt.'
  }
  foreach ($action in $guards.Keys) {
    try {
      & "$PSScriptRoot/storage-test-volume.ps1" -Action $action -ImagePath $image -MountRoot $target
      throw "Expected $action to reject the fixture."
    } catch {
      if ($_.Exception.Message -ne $guards[$action]) { throw }
    }
  }
  Write-Output 'PASS VHD creation and remount preflight on an absent drive.'

  # Inspect the actual fallback input without invoking a disk or Hyper-V command.
  function New-VHD { throw 'Simulated unavailable Hyper-V provider.' }
  $testDirectory = Join-Path $directory ('cmb-storage-volume-' + [guid]::NewGuid().ToString('N'))
  $testImage = Join-Path $testDirectory 'target.vhdx'
  $commands = Join-Path $testDirectory 'create.diskpart'
  $windows = $env:SystemRoot
  try {
    $env:SystemRoot = $directory
    try {
      & "$PSScriptRoot/storage-test-volume.ps1" -Action Create -ImagePath $testImage -MountRoot $target
      throw 'Expected the disk utility to be unavailable.'
    } catch {
      if ($testImage -match '[^\x20-\x7e]') {
        if ($_.Exception.Message -ne 'DiskPart needs an ASCII test image path when New-VHD is unavailable.') { throw }
      } else {
        if ($_.Exception -isnot [System.Management.Automation.CommandNotFoundException]) { throw }
        $expected = 'create vdisk file="' + $testImage + '" maximum=4096 type=expandable'
        $actual = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($commands))
        if ($actual -cne $expected + [Environment]::NewLine) { throw 'Invalid DiskPart script bytes.' }
      }
    }
    Write-Output 'PASS DiskPart fallback script encoding.'
  } finally {
    $env:SystemRoot = $windows
    [IO.File]::Delete($commands)
    if ([IO.Directory]::Exists($testDirectory)) { [IO.Directory]::Delete($testDirectory) }
  }
} finally {
  [IO.File]::Delete($receipt)
  [IO.Directory]::Delete($directory)
}
