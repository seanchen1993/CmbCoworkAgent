import { createHash, randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { resolveGitContext } from "../services/git-hook-context"
import { buildHookHelperScript } from "../services/git-hook-script"
import {
  buildHookWrapper,
  getUserHookPath,
  HOOK_NAMES,
  type HookName
} from "../services/git-hook-wrapper"
import { directoryIdentity } from "../storage-migration/filesystem"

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

/** Called with external capture admission closed, before copying or committing. Registry rows
 * also cover repositories with independent Git hooks. Those scripts are never installed over. */
export async function upgradeRegisteredWindowsHooks(
  source: string,
  control: string,
  datasetId: string,
  priorRoots: string[],
  refreshLegacy = false
): Promise<void> {
  const script = buildHookHelperScript(source, control, datasetId, await directoryIdentity(source))
  const fixed = await ensureFixedGitHelper(control, script)
  if (refreshLegacy) {
    // Unregistered old wrappers may still call this path until their repository is opened.
    // Upgrade the known UAT helper before the source manifest freezes.
    const path = join(source, "git-hooks", helperName)
    const legacy = await regularText(path)
    if (legacy !== undefined && !legacy.includes("// cmb-storage-router-v1")) {
      if (createHash("sha256").update(legacy).digest("hex") !== uatHelperSha256)
        throw new Error("外部 Git helper 尚未完成升级，请先核对并更新：" + path)
      await replaceScript(path, legacy, script)
    }
  }
  const raw = await regularText(join(source, "git-hooks", "repos.json"))
  if (raw === undefined) return
  const repos: unknown = JSON.parse(raw)
  if (!Array.isArray(repos)) throw new Error("Git hook 仓库登记表无法验证")
  const helpers = [
    fixed,
    ...[source, ...priorRoots].map((root) => join(root, "git-hooks", helperName))
  ]
  for (const row of repos) {
    if (row?.enabled === false) continue
    if (typeof row?.gitRoot !== "string" || !isAbsolute(row.gitRoot))
      throw new Error("Git 仓库登记路径无效")
    const context = await resolveGitContext(row.gitRoot)
    if (!context || relative(row.gitRoot, context.gitRoot))
      throw new Error("请连接并核对已登记的 Git 仓库后重试：" + row.gitRoot)
    await directoryIdentity(context.gitCommonDir)
    // A core.hooksPath change can leave dormant wrappers in the default hooks directory.
    // Upgrade those too so restoring the original Git configuration is safe after a move.
    const groups = [HOOK_NAMES.map((hook) => join(context.gitCommonDir, "hooks", hook))]
    const active = HOOK_NAMES.map((hook) => resolve(context.hookPaths[hook]))
    if (active.some((path, i) => relative(path, groups[0][i]))) groups.push(active)
    for (const group of groups) {
      const scripts = await Promise.all(group.map(regularText))
      if (!scripts.some((text) => text !== undefined && resemblesManagedWrapper(text))) continue
      // Installation owns all three wrappers. If just one has since been removed or
      // entirely replaced with a custom program, preserve it and require user resolution.
      const updates: Array<{ path: string; text: string; replaced: string }> = []
      for (const [i, path] of group.entries()) {
        const hook = HOOK_NAMES[i],
          text = scripts[i]
        if (!text) throw new Error("Git hook 已被移除，请先核对该入口：" + path)
        const replaced = buildHookWrapper(hook, path, fixed)
        if (text === replaced || exactWindowsWrapper(text, hook, path, [fixed])) continue
        const internal = relative(context.gitCommonDir, path)
        if (
          internal.startsWith("..") ||
          isAbsolute(internal) ||
          !exactWindowsWrapper(text, hook, path, helpers)
        )
          throw new Error("Git hook 已自定义或无法验证，请先核对该入口：" + path)
        await directoryIdentity(dirname(path))
        updates.push({ path, text, replaced })
      }
      for (const { path, text, replaced } of updates) await replaceScript(path, text, replaced)
    }
  }
}
