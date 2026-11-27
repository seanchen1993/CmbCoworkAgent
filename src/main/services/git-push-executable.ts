import { constants } from "node:fs"
import { access, realpath, stat } from "node:fs/promises"
import path from "node:path"

// Resolve Git from the desktop process's PATH. In particular, CreateProcess
// normally searches the working directory *before* PATH for an unqualified exe.
export async function resolvePrivateGitExecutable(
  cwd: string,
  searchPath = process.env.PATH ?? ""
): Promise<string> {
  const directory = await realpath(cwd)
  let repository = directory
  // The approved operation may originate in a subdirectory or a linked worktree.
  // Include containing repositories, even when .git is a worktree pointer file.
  for (let cursor = directory; ; cursor = path.dirname(cursor)) {
    try {
      await access(path.join(cursor, ".git"))
      repository = cursor
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    if (path.dirname(cursor) === cursor) break
  }
  const name = process.platform === "win32" ? "git.exe" : "git"
  for (const entry of searchPath.split(path.delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, "$1")
    if (!path.isAbsolute(directory)) continue
    try {
      const candidate = await realpath(path.join(directory, name))
      const relative = path.relative(repository, candidate)
      if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep)) continue
      if (!(await stat(candidate)).isFile()) continue
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // PATH may include missing optional tools or inaccessible directories.
    }
  }
  throw new Error("无法定位系统 Git，请检查 Git 安装及 PATH 配置")
}
