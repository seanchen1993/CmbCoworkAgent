import * as fs from "node:fs/promises"
import * as path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { runGitProcessTree } from "../services/git-graph-process"

async function readEntry(file: string) {
  try {
    return await fs.lstat(file, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw error
  }
}

// Git can spell one physical file as a staged deletion and addition on case-insensitive volumes.
export async function findSelectedCaseRenameSources(
  root: string,
  worktreePath: string,
  selected: ReadonlySet<string>,
  env: NodeJS.ProcessEnv
): Promise<Set<string>> {
  const selectedKeys = new Set([...selected].map(file => file.toLowerCase()))
  // Porcelain always reports names from the physical Git root, including from a junction cwd.
  const prefix = path.relative(root, worktreePath)
    ? path.relative(await fs.realpath(root), await fs.realpath(worktreePath))
    : ""
  const depth = prefix ? prefix.split(path.sep).length : 0
  const deleted: string[] = []
  const added = new Map<string, string[]>()
  // Keep only selected aliases while reading NUL-delimited status. Wide selections and
  // Unicode case pairs cannot always be expressed with Git's case-insensitive pathspecs.
  const specs = [...selected].map(file => ":(icase,literal)" + file)
  const inheritedPathspecMode = Object.keys(env).some(name => /^GIT_\w+_PATHSPECS$/i.test(name))
  const narrow = !inheritedPathspecMode && specs.every(file => /^[\x20-\x7e]+$/.test(file)) &&
    specs.reduce((size, file) => size + file.length * 2 + 3, 0) <= 16_000
  const decoder = new StringDecoder("utf8")
  let pending = ""
  await runGitProcessTree([
    "-C", worktreePath, "-c", "status.renames=false", "status", "--porcelain", "-z",
    "--untracked-files=no", "--ignore-submodules=none", "--", ...(narrow ? specs : ["."])
  ], {
    env, timeout: 60_000, maxBuffer: 1024 * 1024, operation: "检查大小写改名",
    consume(chunk) {
      const rows = (pending + decoder.write(chunk)).split("\0")
      pending = rows.pop()!
      for (const row of rows) {
        const repoPath = row.slice(3)
        const file = depth ? repoPath.split("/").slice(depth).join("/") : repoPath
        const key = file.toLowerCase()
        if (!selectedKeys.has(key)) continue
        if (row[0] === "D" || row[1] === "D") deleted.push(file)
        if (row[0] === "A") {
          const group = added.get(key) ?? []
          group.push(file)
          added.set(key, group)
        }
      }
    }
  })
  const sources = new Set<string>()
  const directoryEntries = new Map<string, Map<string, string[]>>()
  const diskSpelling = async (file: string): Promise<string> => {
    let parent = worktreePath
    const parts: string[] = []
    for (const part of file.split("/")) {
      let entries = directoryEntries.get(parent)
      if (!entries) {
        entries = new Map()
        for (const entry of await fs.readdir(parent)) {
          const key = entry.toLowerCase()
          const names = entries.get(key) ?? []
          names.push(entry)
          entries.set(key, names)
        }
        directoryEntries.set(parent, entries)
      }
      const names = entries.get(part.toLowerCase()) ?? []
      const name = names.includes(part) ? part : names.length === 1 ? names[0] : undefined
      if (!name) throw new Error(`无法确认文件路径的大小写，请刷新后重试：${file}`)
      parts.push(name)
      parent = path.join(parent, name)
    }
    return parts.join("/")
  }
  for (const file of deleted) {
    const key = file.toLowerCase()
    const sourceEntry = await readEntry(path.join(worktreePath, file))
    if (!sourceEntry) continue
    const onDisk = await diskSpelling(file)
    const destinations = new Set(added.get(key))
    // A replacement may still be untracked or ignored, so it can exist only on disk.
    if (onDisk !== file) destinations.add(onDisk)
    for (const destination of destinations) {
      if (!selected.has(file) && !selected.has(destination)) continue
      const destinationEntry = await readEntry(path.join(worktreePath, destination))
      if (!destinationEntry || sourceEntry.dev !== destinationEntry.dev ||
          sourceEntry.ino !== destinationEntry.ino) continue
      if (onDisk === file && await diskSpelling(destination) === destination) continue
      if (!selected.has(file) || !selected.has(destination)) {
        throw new Error(`大小写改名的两个路径指向同一文件，请同时选择：${file}、${destination}`)
      }
      if (onDisk !== destination) throw new Error(`工作区路径的大小写已变化，请先恢复：${destination}`)
      sources.add(file)
    }
  }
  return sources
}
