import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, it } from "vitest"
import {
  createPrivateDataDirectory,
  isSupportedWindowsStorageVolume,
  validateLocalStorageParent
} from "./filesystem"

const exec = promisify(execFile)

it("accepts only a fixed NTFS volume", () => {
  expect(isSupportedWindowsStorageVolume("Fixed/NTFS")).toBe(true)
  expect(isSupportedWindowsStorageVolume("Fixed/ReFS")).toBe(false)
  expect(isSupportedWindowsStorageVolume("Removable/NTFS")).toBe(false)
  expect(isSupportedWindowsStorageVolume("Network/NTFS")).toBe(false)
})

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
  "creates a protected directory owned by the current user under a Modify-only parent",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cmb-acl-")))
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

it.runIf(process.platform === "win32")(
  "leaves an existing directory and its ACL untouched when creation collides",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cmb-acl-collision-")))
    try {
      const directory = join(root, "existing")
      await mkdir(directory)
      const marker = join(directory, "owned.txt")
      await writeFile(marker, "existing contents")
      const sddl = "[IO.Directory]::GetAccessControl($env:CMB_TEST_ACL_PATH).Sddl"
      const originalAcl = await inspectAcl(directory, sddl)
      await expect(createPrivateDataDirectory(directory)).rejects.toMatchObject({ code: "EEXIST" })
      expect(await inspectAcl(directory, sddl)).toBe(originalAcl)
      expect(await readFile(marker, "utf8")).toBe("existing contents")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  90_000
)

it.runIf(process.platform === "win32")(
  "validates a long Unicode parent and allows only one creator of its private directory",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cmb-acl-long-")))
    try {
      const parent = join(root, "a".repeat(120), "b".repeat(120), "迁移到新的卷", "本地目录")
      await mkdir(parent, { recursive: true })
      expect(parent.length).toBeGreaterThan(260)
      const directory = join(await validateLocalStorageParent(parent), "CmbCoworkAgentData")
      const results = await Promise.allSettled([
        createPrivateDataDirectory(directory), createPrivateDataDirectory(directory)
      ])
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
      expect(results.find(result => result.status === "rejected"))
        .toMatchObject({ reason: { code: "EEXIST" } })
      await writeFile(join(directory, "history.txt"), "history")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  90_000
)

it.runIf(process.platform === "win32")(
  "rejects a long parent reached through an intermediate junction",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cmb-long-junction-")))
    try {
      const branch = join(root, "a".repeat(120), "b".repeat(120))
      const target = join(root, "junction-target")
      await mkdir(branch, { recursive: true })
      await mkdir(join(target, "目录"), { recursive: true })
      const link = join(branch, "junction")
      await symlink(target, link, "junction")
      const selected = join(link, "目录")
      expect(selected.length).toBeGreaterThan(260)
      await expect(validateLocalStorageParent(selected)).rejects.toThrow("Windows 重解析点")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  90_000
)
