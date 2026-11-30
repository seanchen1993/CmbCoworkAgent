// CreateDirectoryW accepts the owner and protected DACL at creation, including when an
// elevated token would otherwise assign ownership to BUILTIN\Administrators.
export const createPrivateDirectoryScript = String.raw`
[AppContext]::SetSwitch('Switch.System.IO.UseLegacyPathHandling',$false)
[AppContext]::SetSwitch('Switch.System.IO.BlockLongPaths',$false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class PrivateDirectory {
  [StructLayout(LayoutKind.Sequential)]
  struct SecurityAttributes {
    public int length;
    public IntPtr descriptor;
    public int inheritHandle;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);

  public static int Create(string path, byte[] descriptor) {
    var pinned = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
    try {
      var attributes = new SecurityAttributes {
        length = Marshal.SizeOf(typeof(SecurityAttributes)),
        descriptor = pinned.AddrOfPinnedObject()
      };
      return CreateDirectoryW(path, ref attributes) ? 0 : Marshal.GetLastWin32Error();
    } finally {
      pinned.Free();
    }
  }
}
'@

$path = $env:CMB_STORAGE_CHECK_PATH
$sidType = [Security.Principal.SecurityIdentifier]
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$ids = @($owner, $sidType::new('S-1-5-18'), $sidType::new('S-1-5-32-544'))
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($owner)
$acl.SetAccessRuleProtection($true,$false)
foreach ($id in $ids) {
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $id,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
}
$errorCode = [PrivateDirectory]::Create($path,$acl.GetSecurityDescriptorBinaryForm())
if ($errorCode) { exit $errorCode }

$attributes = [IO.File]::GetAttributes($path)
if (!($attributes -band [IO.FileAttributes]::Directory) -or
    ($attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Directory was replaced.' }
$actual = [IO.Directory]::GetAccessControl($path)
if (!$actual.AreAccessRulesProtected -or !$actual.GetOwner($sidType).Equals($owner)) {
  throw 'Unexpected directory owner or inherited DACL.'
}
$required = [Collections.Generic.HashSet[string]]::new([string[]]$ids.Value)
foreach ($rule in $actual.GetAccessRules($true,$true,$sidType)) {
  if (!$required.Remove($rule.IdentityReference.Value) -or $rule.IsInherited -or
      $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl' -or
      $rule.InheritanceFlags -ne 'ContainerInherit,ObjectInherit' -or
      $rule.PropagationFlags -ne 'None') { throw 'Unexpected directory access rule.' }
}
if ($required.Count) { throw 'Missing directory access rule.' }
`
