import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, it } from "vitest"
import { createPrivateDataDirectory } from "./filesystem"

const exec = promisify(execFile)

async function inspectAcl(path: string, script: string): Promise<string> {
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32/WindowsPowerShell/v1.0/powershell.exe"
  )
  const encoded = Buffer.from("$ErrorActionPreference='Stop'\n" + script, "utf16le").toString(
    "base64"
  )
  const { stdout } = await exec(
    powershell,
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      env: { ...process.env, CMB_TEST_ACL_PATH: path },
      windowsHide: true,
      timeout: 30_000
    }
  )
  return stdout.trim()
}

it.runIf(process.platform === "win32")(
  "protects a new data directory under a Modify-only parent without changing its owner",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cmb-acl-"))
    try {
      const parent = join(root, "parent")
      const child = join(parent, "application-data")
      await mkdir(parent)
      await inspectAcl(
        parent,
        [
          "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User",
          "$acl = [Security.AccessControl.DirectorySecurity]::new()",
          "$acl.SetAccessRuleProtection($true,$false)",
          "$rule = [Security.AccessControl.FileSystemAccessRule]::new($user,'Modify','ContainerInherit,ObjectInherit','None','Allow')",
          "$acl.AddAccessRule($rule)",
          "[IO.Directory]::SetAccessControl($env:CMB_TEST_ACL_PATH,$acl)"
        ].join("\n")
      )
      await createPrivateDataDirectory(child)
      await writeFile(join(child, "settings.json"), "{}")
      const verified = await inspectAcl(
        child,
        [
          "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
          "$type = [Security.Principal.SecurityIdentifier]",
          "$acl = [IO.Directory]::GetAccessControl($env:CMB_TEST_ACL_PATH)",
          "$rules = @($acl.GetAccessRules($true,$true,$type))",
          "$expected = @($user,'S-1-5-18','S-1-5-32-544') | Sort-Object -Unique",
          "$different = @(Compare-Object @($expected) @($rules.IdentityReference.Value | Sort-Object))",
          "$invalid = @($rules | Where-Object { $_.IsInherited -or $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl' -or $_.InheritanceFlags -ne 'ContainerInherit,ObjectInherit' -or $_.PropagationFlags -ne 'None' })",
          "($acl.AreAccessRulesProtected -and $acl.GetOwner($type).Value -eq $user -and !$different.Count -and !$invalid.Count)"
        ].join("\n")
      )
      expect(verified).toBe("True")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  90_000
)
