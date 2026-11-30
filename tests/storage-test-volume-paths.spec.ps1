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
} finally {
  [IO.File]::Delete($receipt)
  [IO.Directory]::Delete($directory)
}
