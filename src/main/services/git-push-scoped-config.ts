export function gitDirIncludeKey(gitDir: string): string {
  const windows = process.platform === "win32"
  const path = windows ? gitDir.replaceAll("\\", "/") : gitDir
  const pattern = path.replace(/[\\*?[\]]/g, "\\$&")
  return `includeIf.gitdir${windows ? "/i" : ""}:${pattern}.path`
}

export function appendGitConfig(source: NodeJS.ProcessEnv, entries: string[][]): NodeJS.ProcessEnv {
  const env = { ...source }
  let count = Number(env.GIT_CONFIG_COUNT || 0)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid Git environment")
  for (const [key, value] of entries) {
    env["GIT_CONFIG_KEY_" + count] = key
    env["GIT_CONFIG_VALUE_" + count] = value
    count++
  }
  env.GIT_CONFIG_COUNT = String(count)
  return env
}
