import { constants } from "node:fs"
import { access, mkdir, readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { appendGitConfig, gitDirIncludeKey } from "./git-push-scoped-config"

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK)
    return (await stat(file)).isFile()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return false
    throw error
  }
}

function gitPath(file: string): string {
  return process.platform === "win32" ? file.replaceAll("\\", "/") : file
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export async function preparePinnedPushHooks(
  directory: string,
  gitDir: string,
  prePush: string,
  source: string,
  sha: string,
  env: NodeJS.ProcessEnv,
  originalCount: string
) {
  if (
    !(await executable(prePush)) &&
    !(process.platform === "win32" && (await executable(prePush + ".exe")))
  )
    return env
  const config = path.join(directory, "hooks.config")
  const hooks = path.join(directory, "hooks")
  await mkdir(hooks)
  await writeFile(config, "[core]\n\thooksPath = " + JSON.stringify(gitPath(hooks)) + "\n", {
    mode: 0o600
  })
  const originalDir = path.dirname(prePush)
  const names = await readdir(originalDir)
  // Restore the caller's configuration before any hook launches nested Git.
  // Neither endpoint URLs nor credentials are written into the shim.
  const restore = `while [ "$GIT_CONFIG_COUNT" -gt ${Number(originalCount)} ]; do
  GIT_CONFIG_COUNT=$((GIT_CONFIG_COUNT - 1))
  unset "GIT_CONFIG_KEY_$GIT_CONFIG_COUNT" "GIT_CONFIG_VALUE_$GIT_CONFIG_COUNT"
done
export GIT_CONFIG_COUNT
pin=$CMB_GIT_HOOK_PIN
source_ref=$CMB_GIT_HOOK_SOURCE
unset CMB_GIT_HOOK_PIN CMB_GIT_HOOK_SOURCE
`
  const mapSource = `while IFS= read -r line; do
  case "$line" in "$pin $pin "*) line="$source_ref \${line#* }";; esac
  printf '%s\\n' "$line"
done | `
  for (const name of names) {
    if (name.endsWith(".sample")) continue
    const original = path.join(originalDir, name)
    if (!(await executable(original))) continue
    // Git for Windows also recognizes hook-name.exe. Use a shell dispatcher
    // with the extensionless Git hook name for the executable fallback.
    const hook = process.platform === "win32" ? name.replace(/\.exe$/i, "") : name
    if (hook !== name && names.includes(hook) && (await executable(path.join(originalDir, hook))))
      continue
    const script =
      "#!/bin/sh\n" +
      restore +
      (hook === "pre-push" ? mapSource : "") +
      "exec " +
      shellQuote(gitPath(original)) +
      ' "$@"\n'
    await writeFile(path.join(hooks, hook), script, { mode: 0o700 })
  }
  const scoped = appendGitConfig(env, [[gitDirIncludeKey(gitDir), config]])
  scoped.CMB_GIT_HOOK_PIN = sha
  scoped.CMB_GIT_HOOK_SOURCE = source
  return scoped
}
