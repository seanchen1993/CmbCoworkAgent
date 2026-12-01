import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { isElevatedSetupComplete, runElevatedSetupForPaths } from "../ipc/sandbox"
import { ApprovalStore } from "./approval-store"
import { ensureCodexExe } from "./codex-sandbox-binary"
import { LocalSandbox } from "./local-sandbox"
import { ToolOrchestrator } from "./tool-orchestrator"

// Only Electron's application paths are substituted. The packaged sandbox, setup
// program, PowerShell process, accounts and NTFS access checks are all real.
vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd(), getPath: () => process.env.TEMP },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() }
}))

const enabled = process.env.CMB_TEST_NATIVE_WINDOWS_SANDBOX === "1"
const probe = [
  "param([string]$Token)",
  "$ErrorActionPreference = 'Stop'",
  "$workspace = $PSScriptRoot",
  "$outside = Join-Path (Split-Path $workspace) 'protected'",
  "$identity = [Security.Principal.WindowsIdentity]::GetCurrent()",
  "Write-Output ('ACCOUNT ' + $identity.Name)",
  "Write-Output ('SID ' + $identity.User.Value)",
  "if ([IO.File]::ReadAllText((Join-Path $outside 'existing')) -ne 'host-control') { throw 'Unreadable control' }",
  "[IO.File]::WriteAllText((Join-Path $workspace 'inside'), $Token)",
  "foreach ($name in @('existing','new')) {",
  "  try {",
  "    [IO.File]::WriteAllText((Join-Path $outside $name), $Token)",
  "    throw ('Unexpected write: ' + $name)",
  "  } catch {",
  "    $cause = $_.Exception.GetBaseException()",
  "    if (($cause.HResult -band 65535) -ne 5) { throw }",
  "    Write-Output ('DENIED ' + $name)",
  "  }",
  "}"
].join("\r\n")

it.skipIf(!enabled).each(["unelevated", "elevated"] as const)(
  "enforces real NTFS workspace write boundaries in %s mode",
  async (mode) => {
    expect(process.platform).toBe("win32")
    const binary = path.resolve("resources/bin/win32/codex.exe")
    await ensureCodexExe(binary)
    // TEMP is intentionally writable in both modes. Place the protected sibling
    // outside TEMP, and grant writable scratch space only to this test.
    const root = realpathSync.native(mkdtempSync(path.join(homedir(), "cmb-native-test-")))
    const workspace = path.join(root, "workspace")
    const protectedDir = path.join(root, "protected")
    const scratch = path.join(root, "scratch")
    const runId = randomUUID()
    try {
      for (const dir of [workspace, protectedDir, scratch]) mkdirSync(dir)
      for (const key of ["TEMP", "TMP", "LOCALAPPDATA"]) vi.stubEnv(key, scratch)
      const hostSid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8"
      }).match(/S-1-[\d-]+/)?.[0]
      expect(hostSid).toBeTruthy()
      // Only the host user gets write access. Everyone can read/traverse the
      // control folder, so a missing parent cannot masquerade as a denied write.
      execFileSync("icacls.exe", [
        protectedDir,
        "/inheritance:r",
        "/grant:r",
        `*${hostSid}:(OI)(CI)F`,
        "*S-1-1-0:(OI)(CI)RX"
      ])
      const sentinel = path.join(protectedDir, "existing")
      const absent = path.join(protectedDir, "new")
      writeFileSync(sentinel, "host-control")
      writeFileSync(absent, "host-control")
      rmSync(absent)
      writeFileSync(path.join(workspace, "probe.ps1"), probe)
      if (mode === "elevated" && !(await isElevatedSetupComplete())) {
        // Provision local accounts only on the disposable GitHub-hosted VM.
        expect(process.env.RUNNER_ENVIRONMENT, "Initialize elevated mode in the app first").toBe(
          "github-hosted"
        )
        const setup = await runElevatedSetupForPaths([workspace])
        expect(setup.success, setup.error).toBe(true)
      }
      const sandbox = new LocalSandbox({
        rootDir: workspace,
        runId,
        windowsSandbox: mode,
        codexExePath: binary
      })
      const command = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\\probe.ps1 ${runId}`
      sandbox.setOrchestrator(
        new ToolOrchestrator(
          new ApprovalStore(),
          (text, selectedMode, cwd) =>
            sandbox.executeRaw(text, selectedMode, undefined, undefined, { cwd }),
          async (request) => ({
            type: request.command === command && !request.retry_reason ? "approve" : "reject",
            tool_call_id: request.tool_call.id
          }),
          () => false
        )
      )
      const result = await sandbox.execute(command)
      expect(result.exitCode, result.output).toBe(0)
      expect(result.output).toMatch(/^DENIED existing\r?$/m)
      expect(result.output).toMatch(/^DENIED new\r?$/m)
      const actualSid = /^SID (S-1-[\d-]+)\r?$/m.exec(result.output)?.[1]
      expect(actualSid).toBeTruthy()
      if (mode === "unelevated") expect(actualSid).toBe(hostSid)
      else {
        const marker = path.join(homedir(), ".codex", ".sandbox", "setup_marker.json")
        const accounts = JSON.parse(readFileSync(marker, "utf8"))
        const account = /^ACCOUNT [^\r\n\\]+\\([^\r\n]+)\r?$/m.exec(result.output)?.[1]
        expect([accounts.offline_username, accounts.online_username]).toContain(account)
        expect(actualSid).not.toBe(hostSid)
      }
      expect(readFileSync(path.join(workspace, "inside"), "utf8")).toBe(runId)
      expect(readFileSync(sentinel, "utf8")).toBe("host-control")
      expect(existsSync(absent)).toBe(false)
    } finally {
      try {
        await LocalSandbox.revokeGrantedAclsForRun(runId)
        rmSync(root, { recursive: true, force: true, maxRetries: 5 })
      } finally {
        vi.unstubAllEnvs()
      }
    }
  },
  180_000
)
