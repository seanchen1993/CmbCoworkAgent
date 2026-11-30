import { createHash, randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { gitHookRepoKey, resolveGitContext } from "../services/git-hook-context"
import { buildHookHelperScript } from "../services/git-hook-script"
import {
  buildHookWrapper,
  getUserHookPath,
  HOOK_NAMES,
  type HookName
} from "../services/git-hook-wrapper"
import { directoryIdentity, isWithin, writeJsonAtomic } from "../storage-migration/filesystem"
import { waitForWindowsUatHookWriters } from "./windows-uat-hook-writers"

export const helperName = "cmbdevclaw-git-hook.cjs"
// Exact generated standalone program shipped by dc28a60a3, before storage routing.
const uatHelperSha256 = "37d980f8710e235f87cd9dec71b85dec13cfca9ffd733c41ad840757875ea70e"

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

async function regularText(file: string): Promise<string | undefined> {
  try {
    const st = await lstat(file)
    if (!st.isFile() || st.nlink !== 1 || relative(file, await realpath(file)))
      throw new Error("Git 入口不是独立普通文件：" + file)
    return await readFile(file, "utf8")
  } catch (error) {
    if (!missing(error)) throw error
    return undefined
  }
}

async function replaceScript(
  path: string,
  expected: string | undefined,
  text: string
): Promise<void> {
  const temporary = path + "." + randomUUID() + ".tmp"
  try {
    await writeFile(temporary, text, { flag: "wx", mode: 0o700 })
    await chmod(temporary, 0o755)
    const latest = await regularText(path)
    if (latest === text) return
    if (latest !== expected) throw new Error("Git 入口在更新期间发生了变化：" + path)
    await rename(temporary, path)
    if ((await regularText(path)) !== text) throw new Error("Git 入口写入验证失败：" + path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** The external wrapper always invokes this complete program on the fixed control volume.
 * No require(), executable or launcher is loaded from any retired business volume. */
export async function ensureFixedGitHelper(control: string, script: string): Promise<string> {
  await mkdir(control, { recursive: true })
  await directoryIdentity(control)
  const helper = join(control, helperName)
  const original = await regularText(helper)
  if (original !== script) await replaceScript(helper, original, script)
  return helper
}

// The old generator preserved Git's slash/case spelling and shell-escaped apostrophes.
// Check that both literal paths resolve to their authorized locations, then compare every
// byte against the complete template to distinguish a generated wrapper from a user's edits.
export function exactWindowsWrapper(
  text: string,
  hook: HookName,
  hookPath: string,
  allowedHelpers: string[]
): boolean {
  // Git installations and editors can serialize a generated script with Windows EOLs.
  if (text.includes("\r\n")) {
    const normalized = text.replaceAll("\r\n", "\n")
    if (normalized.replaceAll("\n", "\r\n") !== text) return false
    text = normalized
  }
  const literal = (key: string) =>
    new RegExp("^" + key + "='(.*)'$", "m").exec(text)?.[1].replaceAll("'\\''", "'")
  const helper = literal("CMBDEVCLAW_HOOK_HELPER")
  const user = literal("CMBDEVCLAW_USER_HOOK")
  if (
    !helper ||
    !user ||
    !isAbsolute(helper) ||
    !isAbsolute(user) ||
    !user.endsWith(".cmbdevclaw-user") ||
    relative(user, getUserHookPath(hookPath)) ||
    !allowedHelpers.some((path) => !relative(path, helper))
  )
    return false
  const originalPath = user.slice(0, -".cmbdevclaw-user".length)
  return ["node", "node.exe"].some(
    (command) => text === buildHookWrapper(hook, originalPath, helper, command)
  )
}

export function resemblesManagedWrapper(text: string): boolean {
  return /# CMBDevClaw hook (?:begin|end)|CMBDEVCLAW_HOOK_HELPER|cmbdevclaw-git-hook\.cjs/.test(
    text
  )
}

// Hook entries belong to the repository owner. Only a regular, independently
// replaceable entry can be upgraded. Never follow a linked hook to inspect its target.
async function readHookCandidate(path: string): Promise<string | null | undefined> {
  try {
    const st = await lstat(path)
    // Generated shell wrappers contain only two quoted paths and a small fixed program.
    // Large user executables can remain installed without loading them into the desktop.
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.size > 1024 * 1024 ||
      relative(path, await realpath(path))
    )
      return null
    return await readFile(path, "utf8")
  } catch (error) {
    if (missing(error)) return undefined
    if (["EACCES", "EPERM", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return null
    throw error
  }
}

/** Uninstall retains a disabled registry row. Confirm neither configured nor default
 * hooks still contain application capture code before copying the checkout. */
export async function assertDisabledHooksRemoved(root: string): Promise<void> {
  const context = await resolveGitContext(root)
  if (!context || relative(root, context.gitRoot))
    throw new Error("请核对已停用的托管 Git 仓库：" + root)
  const paths = new Set(
    HOOK_NAMES.flatMap((hook) => [
      join(context.gitCommonDir, "hooks", hook),
      resolve(context.hookPaths[hook])
    ])
  )
  for (const path of paths) {
    const text = await regularText(path)
    if (
      text
        ?.split(/\r?\n/)
        .some((line) => !line.trimStart().startsWith("#") && resemblesManagedWrapper(line))
    )
      throw new Error("已停用的仓库仍有 Git 采集入口，请先卸载：" + path)
  }
}

/** Run before closing admission so even a new routed helper that raced the replacement
 * can finish. Publication closes the set of possible unleased writers before the census.
 * The desktop's startup refresh may already have replaced the UAT file while it was running. */
export async function drainLegacyWindowsHooks(
  source: string,
  control: string,
  datasetId: string
): Promise<() => Promise<void>> {
  const path = join(source, "git-hooks", helperName)
  const legacy = await regularText(path)
  if (legacy !== undefined && !legacy.includes("// cmb-storage-router-v1")) {
    if (createHash("sha256").update(legacy).digest("hex") !== uatHelperSha256)
      throw new Error("外部 Git helper 尚未完成升级，请先核对并更新：" + path)
    const script = buildHookHelperScript(
      source,
      control,
      datasetId,
      await directoryIdentity(source)
    )
    await replaceScript(path, legacy, script)
  }
  const fileIdentity = async () => {
    try {
      const st = await lstat(path, { bigint: true })
      return [st.dev, st.ino, st.ctimeNs].join(":")
    } catch (error) {
      if (!missing(error)) throw error
      return null
    }
  }
  const identity = await fileIdentity()
  if ((legacy === undefined) !== (identity === null))
    throw new Error("Git helper 已更改，请重试迁移")
  const verify = async () => {
    if ((await fileIdentity()) !== identity) throw new Error("Git helper 已更改，请重试迁移")
  }
  if (legacy !== undefined) {
    await directoryIdentity(control)
    const receipt = join(control, "uat-writers-drained-v1.json")
    const proof = [datasetId, resolve(path).toLowerCase(), identity]
    // Replacing a script and certifying that previous processes exited are distinct steps.
    // An interruption before the atomic receipt always repeats the process census.
    if ((await regularText(receipt)) !== JSON.stringify(proof)) {
      await waitForWindowsUatHookWriters(path)
      await verify()
      await writeJsonAtomic(receipt, proof)
    }
  }
  return verify
}

const preservationReceipt = "preserved-hooks.json"

export async function hasPreservedWindowsHooks(
  control: string,
  datasetId: string,
  gitRoot: string,
  hookDir: string
): Promise<boolean> {
  const raw = await regularText(join(control, preservationReceipt))
  if (raw === undefined) return false
  const receipt = JSON.parse(raw)
  if (receipt.datasetId !== datasetId) return false
  return receipt.hookDirs
    ? receipt.hookDirs.includes(gitHookRepoKey(resolve(hookDir)))
    : receipt.repos.includes(gitHookRepoKey(gitRoot))
}

/** Called with external capture admission closed, before copying or committing. Registry rows
 * also cover repositories with independent Git hooks. Those scripts are never installed over. */
export async function upgradeRegisteredWindowsHooks(
  source: string,
  control: string,
  datasetId: string,
  priorRoots: string[]
): Promise<string[]> {
  const script = buildHookHelperScript(source, control, datasetId, await directoryIdentity(source))
  const fixed = await ensureFixedGitHelper(control, script)
  const raw = await regularText(join(source, "git-hooks", "repos.json"))
  const preserved = new Set<string>()
  const preservedHookDirs = new Set<string>()
  const repos: unknown = raw === undefined ? [] : JSON.parse(raw)
  if (!Array.isArray(repos)) throw new Error("Git hook 仓库登记表无法验证")
  const helpers = [
    fixed,
    ...[source, ...priorRoots].map((root) => join(root, "git-hooks", helperName))
  ]
  for (const row of repos) {
    if (row?.enabled === false) {
      // An uninstalled checkout can be offline or permanently removed. When it
      // is available, other worktrees must also respect its shared hook entries.
      if (typeof row.gitRoot === "string" && isAbsolute(row.gitRoot)) {
        const context = await resolveGitContext(row.gitRoot)
        if (context && !relative(row.gitRoot, context.gitRoot)) {
          preservedHookDirs.add(gitHookRepoKey(join(context.gitCommonDir, "hooks")))
          preservedHookDirs.add(gitHookRepoKey(dirname(resolve(context.hookPaths["pre-commit"]))))
        }
      }
      continue
    }
    if (typeof row?.gitRoot !== "string" || !isAbsolute(row.gitRoot))
      throw new Error("Git 仓库登记路径无效")
    const context = await resolveGitContext(row.gitRoot)
    if (!context || relative(row.gitRoot, context.gitRoot))
      throw new Error("请连接并核对已登记的 Git 仓库后重试：" + row.gitRoot)
    await directoryIdentity(context.gitCommonDir)
    // A core.hooksPath change can leave dormant wrappers in the default hooks directory.
    // Upgrade those too so restoring the original Git configuration is safe after a move.
    for (const hook of HOOK_NAMES) {
      const active = resolve(context.hookPaths[hook])
      const paths = new Set([join(context.gitCommonDir, "hooks", hook), active])
      for (const path of paths) {
        const text = await readHookCandidate(path)
        const owned =
          !!text &&
          isWithin(context.gitCommonDir, path) &&
          exactWindowsWrapper(text, hook, path, helpers)
        if (!owned) {
          preservedHookDirs.add(gitHookRepoKey(dirname(path)))
          if (text === null || (text && resemblesManagedWrapper(text))) preserved.add(path)
          continue
        }
        const delegate = getUserHookPath(path)
        const userText = await readHookCandidate(delegate)
        if (userText === null || (userText && resemblesManagedWrapper(userText)))
          preserved.add(delegate)
        if (exactWindowsWrapper(text, hook, path, [fixed])) continue
        await directoryIdentity(dirname(path))
        const wrapper = buildHookWrapper(hook, path, fixed)
        await replaceScript(
          path,
          text,
          text.includes("\r\n") ? wrapper.replaceAll("\n", "\r\n") : wrapper
        )
      }
    }
  }
  // Linked worktrees can share a hook directory before they share any registry history.
  // Preserve the directory that owns these entries when another checkout first uses it.
  await writeJsonAtomic(join(control, preservationReceipt), {
    datasetId,
    hookDirs: [...preservedHookDirs]
  })
  return [...preserved]
}
