# Exercise real Windows volume attach/detach on an elevated test runner.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Create', 'Dismount', 'Remount')][string]$Action,
  [Parameter(Mandatory)][string]$ImagePath,
  [Parameter(Mandatory)][string]$MountRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ImagePath = [IO.Path]::GetFullPath($ImagePath)
$directory = [IO.Path]::GetDirectoryName($ImagePath)
if ([IO.Path]::GetFileName($ImagePath) -ne 'target.vhdx' -or
    [IO.Path]::GetFileName($directory) -notmatch '^cmb-storage-volume-[0-9a-f]{32}$' -or
    $ImagePath -notmatch '^[a-z]:\\' -or $ImagePath -match '[\r\n"]') {
  throw 'Expected a unique cmb-storage-volume-<guid>\target.vhdx test image.'
}
if ($MountRoot -notmatch '^[D-Z]:\\CmbStorageUat$') {
  throw 'Expected <unused drive>:\CmbStorageUat.'
}

$letter = [char]$MountRoot[0]
$drive = [IO.Path]::GetPathRoot($MountRoot)
$receipt = Join-Path $directory 'identity.json'
# The target drive does not exist before Create or Remount.
$marker = [IO.Path]::Combine($MountRoot, 'volume-identity.txt')
$detachError = $null

function Get-ImageDisk {
  $image = Get-DiskImage -ImagePath $ImagePath
  if (!$image.Attached -or $image.ImagePath -ne $ImagePath -or
      $image.DevicePath -ne ('\\.\PhysicalDrive' + $image.Number)) {
    throw 'Test image is not attached as the expected virtual disk.'
  }
  $disk = Get-Disk -Number $image.Number
  $backingDisk = Get-Partition -DriveLetter ([char]$ImagePath[0]) | Get-Disk
  if ($disk.IsSystem -or $disk.IsBoot -or $disk.Number -eq $backingDisk.Number -or
      $disk.Size -ne 4GB) {
    throw 'Test disk identity mismatch.'
  }
  return $disk
}

function Confirm-Volume($identity) {
  $disk = Get-ImageDisk
  $partition = Get-Partition -DriveLetter $letter
  $volume = $partition | Get-Volume
  if ($disk.Guid -ne $identity.diskGuid -or $partition.DiskNumber -ne $disk.Number -or
      $partition.Guid -ne $identity.partitionGuid -or $volume.FileSystemType -ne 'NTFS' -or
      ([IO.DriveInfo]::new($drive)).DriveType -ne 'Fixed' -or
      [IO.File]::ReadAllText($marker) -ne $identity.token) {
    throw 'Mounted drive is not the original NTFS test volume.'
  }
}

if ($Action -eq 'Create') {
  if ((Test-Path -LiteralPath $directory) -or [IO.Directory]::Exists($drive) -or
      (Get-PSDrive -Name $letter -ErrorAction SilentlyContinue)) {
    throw 'Test image directory and target drive letter must be unused.'
  }
  New-Item -ItemType Directory -Path $directory | Out-Null
  if (Get-Command New-VHD -ErrorAction SilentlyContinue) {
    try {
      New-VHD -Path $ImagePath -Dynamic -SizeBytes 4GB | Out-Null
    } catch {
      if (Test-Path -LiteralPath $ImagePath) { throw }
      Write-Warning "New-VHD unavailable: $($_.Exception.Message)"
    }
  }
  if (!(Test-Path -LiteralPath $ImagePath -PathType Leaf)) {
    # DiskPart on Server 2022 treats a UTF-16 BOM as part of the first command.
    if ($ImagePath -match '[^\x20-\x7e]') {
      throw 'DiskPart needs an ASCII test image path when New-VHD is unavailable.'
    }
    $commands = Join-Path $directory 'create.diskpart'
    $line = 'create vdisk file="' + $ImagePath + '" maximum=4096 type=expandable'
    [IO.File]::WriteAllText($commands, $line + [Environment]::NewLine, [Text.Encoding]::ASCII)
    & "$env:SystemRoot\System32\diskpart.exe" /s $commands | Out-Host
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $ImagePath -PathType Leaf)) {
      throw 'DiskPart could not create the test image.'
    }
  }
  Mount-DiskImage -ImagePath $ImagePath -Access ReadWrite -NoDriveLetter | Out-Null
  try {
    $disk = Get-ImageDisk
    if ($disk.PartitionStyle -ne 'RAW' -or $disk.NumberOfPartitions -ne 0) {
      throw 'Only the newly created blank disk can be initialized.'
    }
    if ($disk.IsOffline) { $disk | Set-Disk -IsOffline $false }
    $initialized = $disk | Initialize-Disk -PartitionStyle GPT -PassThru
    $partition = $initialized | New-Partition -UseMaximumSize -DriveLetter $letter
    $partition | Format-Volume -FileSystem NTFS -NewFileSystemLabel 'CmbStorageUat' -Confirm:$false |
      Out-Null
    New-Item -ItemType Directory -Path $MountRoot | Out-Null
    $identity = [ordered]@{
      imagePath = $ImagePath
      mountRoot = $MountRoot
      diskGuid = [string](Get-ImageDisk).Guid
      partitionGuid = [string]$partition.Guid
      token = [guid]::NewGuid().ToString('N')
    }
    [IO.File]::WriteAllText($marker, $identity.token)
    Confirm-Volume $identity
    $identity | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding UTF8
  } catch {
    Dismount-DiskImage -ImagePath $ImagePath | Out-Null
    throw
  }
} else {
  $identity = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
  if ($identity.imagePath -ne $ImagePath -or $identity.mountRoot -ne $MountRoot) {
    throw 'Test image path or mount directory differs from its creation receipt.'
  }
  if ($Action -eq 'Dismount') {
    Confirm-Volume $identity
    try {
      Dismount-DiskImage -ImagePath $ImagePath | Out-Null
    } catch {
      # The live-desktop case still has SQLite handles open. Keep the first error,
      # then take only the verified test disk offline before detaching its image.
      $detachError = $_.Exception.Message
      Write-Warning "Dismount-DiskImage failed: $detachError"
      Confirm-Volume $identity
      Get-ImageDisk | Set-Disk -IsOffline $true
      Dismount-DiskImage -ImagePath $ImagePath | Out-Null
    }
    if ((Get-DiskImage -ImagePath $ImagePath).Attached -or [IO.Directory]::Exists($drive)) {
      throw 'Windows did not take the target drive offline.'
    }
  } else {
    if ((Get-DiskImage -ImagePath $ImagePath).Attached -or [IO.Directory]::Exists($drive)) {
      throw 'Expected the test image offline and its drive letter vacant.'
    }
    Mount-DiskImage -ImagePath $ImagePath -Access ReadWrite -NoDriveLetter | Out-Null
    $disk = Get-ImageDisk
    if ($disk.Guid -ne $identity.diskGuid) { throw 'Unexpected GPT disk identity after remount.' }
    if ($disk.IsOffline) { $disk | Set-Disk -IsOffline $false }
    $parts = @($disk | Get-Partition | Where-Object { $_.Guid -eq $identity.partitionGuid })
    if ($parts.Count -ne 1) { throw 'Original test partition was not found.' }
    if ($parts[0].DriveLetter -ne $letter) {
      $parts[0] | Add-PartitionAccessPath -AccessPath $drive
    }
    Confirm-Volume $identity
  }
}

$event = [ordered]@{
  timestamp = [DateTimeOffset]::UtcNow.ToString('o')
  action = $Action
  image = $ImagePath
  target = $MountRoot
  diskGuid = $identity.diskGuid
  partitionGuid = $identity.partitionGuid
  reachable = [IO.Directory]::Exists($MountRoot)
  initialDetachError = $detachError
}
$line = $event | ConvertTo-Json -Compress
Add-Content -LiteralPath (Join-Path $directory 'volume.ndjson') -Value $line -Encoding UTF8
Write-Output $line
