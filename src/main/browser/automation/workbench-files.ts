import { realpath, stat, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

function inside(root: string, path: string): string {
  const rel = relative(root, path)
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
    throw new Error("浏览器文件必须位于当前工作目录内。")
  return path
}

/** Only the caller's workspace is trusted. Resolve symlinks before a file
 * enters a page and never replace an existing file or follow an output link. */
export async function workbenchFile(workspace: string | undefined, name: string, output = false) {
  if (!workspace || !isAbsolute(workspace)) throw new Error("当前对话没有可用的工作目录。")
  const root = await realpath(workspace)
  const path = resolve(workspace, name)
  if (output) return inside(root, join(await realpath(dirname(path)), basename(path)))
  const file = inside(root, await realpath(path))
  if (!(await stat(file)).isFile()) throw new Error("请选择普通文件。")
  return file
}

export async function saveWorkbenchResult(
  workspace: string | undefined,
  filename: string,
  data: string | Buffer,
  check: () => void
) {
  const path = await workbenchFile(workspace, filename, true)
  check()
  await writeFile(path, data, { flag: "wx" })
  return "已保存到 " + filename
}
