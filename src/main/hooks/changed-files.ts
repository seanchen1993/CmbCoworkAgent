import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { open, realpath, stat } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"

const git = promisify(execFile)

export function workspaceFile(root: string, path: string): string | undefined {
  if (!path || path.includes("\0")) return
  const name = relative(root, resolve(root, path))
  if (!name || name === ".." || name.startsWith(".." + sep) || isAbsolute(name)) return
  return name.split(sep).join("/")
}

export function clipContext(text: string, limit = 8000): string {
  if (text.length <= limit) return text
  if (limit < 8) return text.slice(0, limit)
  const half = Math.floor((limit - 5) / 2)
  return text.slice(0, half) + "\n...\n" + text.slice(-half)
}

// Never follow a link outside the workspace or read a device/pipe as source.
async function openSource(root: string, path: string) {
  const resolved = await realpath(resolve(root, path))
  if (!workspaceFile(await realpath(root), resolved)) return
  if (!(await stat(resolved)).isFile()) return
  return open(resolved, "r")
}

async function excerpt(root: string, path: string, limit: number): Promise<string> {
  const file = await openSource(root, path)
  if (!file) return ""
  try {
    const size = (await file.stat()).size
    const head = await file.read({
      length: Math.min(size, limit * 4),
      buffer: Buffer.alloc(limit * 4)
    })
    const start = head.buffer.subarray(0, head.bytesRead)
    if (start.includes(0)) return ""
    if (size <= start.length) return start.toString()
    const end = Buffer.alloc(limit * 4)
    await file.read(end, 0, end.length, size - end.length)
    return start.toString() + end.toString()
  } finally {
    await file.close()
  }
}

export async function collectDiff(
  root: string,
  files: string[],
  signal: AbortSignal
): Promise<string> {
  const limit = Math.floor(8000 / files.length)
  if (limit < 8) return ""
  const parts: string[] = []
  for (const path of files) {
    signal.throwIfAborted()
    if (!workspaceFile(root, path)) continue
    const options = { cwd: root, signal, maxBuffer: 2_000_000 }
    let text = ""
    try {
      // Include staged changes as well, especially just before a commit.
      const result = await git(
        "git",
        [
          "--literal-pathspecs",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "-U12",
          "HEAD",
          "--",
          path
        ],
        options
      )
      text = result.stdout
      if (!text) {
        await git(
          "git",
          ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", path],
          options
        )
      }
    } catch {
      signal.throwIfAborted()
      text = await excerpt(root, path, limit).catch(() => "")
    }
    parts.push(clipContext(path + "\n" + text + "\n", limit))
  }
  return parts.join("")
}

export async function changeFingerprint(
  root: string | undefined,
  files: string[] | undefined,
  signal: AbortSignal
): Promise<string | undefined> {
  if (!root || !files?.length) return
  const hash = createHash("sha256")
  try {
    for (const path of [...files].sort()) {
      signal.throwIfAborted()
      if (!workspaceFile(root, path)) return
      hash.update(JSON.stringify(path))
      const file = await openSource(root, path).catch((error) => {
        if (error.code === "ENOENT") return null
        throw error
      })
      if (file === undefined) return
      if (file === null) {
        hash.update("deleted")
        continue
      }
      const content = createHash("sha256")
      for await (const chunk of file.createReadStream({ signal })) content.update(chunk)
      hash.update(content.digest())
    }
    return hash.digest("hex")
  } catch {
    // Unreadable content cannot prove that a revision made no changes.
    return
  }
}
