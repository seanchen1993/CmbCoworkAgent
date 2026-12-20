import { execFile } from "node:child_process"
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

function clipContext(text: string, limit: number): string {
  if (text.length <= limit) return text
  if (limit <= 6) return text.slice(0, limit)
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

async function excerpt(root: string, path: string, limit: number): Promise<string | undefined> {
  const file = await openSource(root, path)
  if (!file) return
  try {
    const size = (await file.stat()).size
    const head = await file.read({
      length: Math.min(size, limit * 4),
      buffer: Buffer.alloc(limit * 4)
    })
    const start = head.buffer.subarray(0, head.bytesRead)
    if (start.includes(0)) return
    if (size <= start.length) return start.toString()
    const end = Buffer.alloc(limit * 4)
    const { bytesRead } = await file.read(end, 0, end.length, size - end.length)
    const tail = end.subarray(0, bytesRead)
    if (tail.includes(0)) return
    return start.toString() + tail.toString()
  } finally {
    await file.close()
  }
}

const DIFF_LIMIT = 8000

export async function collectDiff(root: string, files: string[], signal: AbortSignal) {
  const paths: string[] = []
  const skipped = new Set<string>()
  for (const path of new Set(files)) {
    if (workspaceFile(root, path) === path) paths.push(path)
    else skipped.add(path)
  }
  const parts = new Map<string, string>()
  let truncated = false
  const options = { cwd: root, signal, maxBuffer: 2_000_000 }
  const runGit = async (...args: string[]) =>
    (await git("git", ["--literal-pathspecs", "-c", "core.quotePath=false", ...args], options))
      .stdout

  function addText(path: string, text: string) {
    if (text.length > DIFF_LIMIT) truncated = true
    parts.set(path, clipContext(text, DIFF_LIMIT))
  }

  const invalidPatch = new Error("Invalid patch")

  async function collectBatch(batch: string[]) {
    signal.throwIfAborted()
    const pending = new Set(batch)
    try {
      // NUL-delimited names keep spaces, tabs and non-ASCII paths intact.
      const output = await runGit(
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--relative",
        "--numstat",
        "-z",
        "--patch",
        "-U12",
        "HEAD",
        "--",
        ...batch
      )
      if (output) {
        const end = output.indexOf("\0\0")
        if (end < 0) throw invalidPatch
        const stats = output.slice(0, end).split("\0")
        const patches: string[] = []
        // A type change is one numstat row but two patches with the same header.
        for (const patch of output.slice(end + 2).split(/(?=^diff --git )/m)) {
          const header = patch.slice(0, patch.indexOf("\n") + 1)
          if (header && patches.at(-1)?.startsWith(header)) patches[patches.length - 1] += patch
          else patches.push(patch)
        }
        if (patches.length !== stats.length) throw invalidPatch
        stats.forEach((line, i) => {
          const path = line.slice(line.indexOf("\t", line.indexOf("\t") + 1) + 1)
          if (!pending.delete(path)) return
          if (line.startsWith("-\t-\t") || patches[i].includes("\0")) skipped.add(path)
          else addText(path, patches[i])
        })
      }
      if (pending.size) {
        const tracked = await runGit("ls-files", "--cached", "-z", "--", ...pending)
        for (const path of tracked.split("\0")) pending.delete(path)
      }
    } catch (error) {
      signal.throwIfAborted()
      const code = (error as NodeJS.ErrnoException).code
      const oversized = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || code === "E2BIG"
      if (oversized || error === invalidPatch) {
        if (batch.length > 1) {
          const half = Math.floor(batch.length / 2)
          await collectBatch(batch.slice(0, half))
          await collectBatch(batch.slice(half))
        } else {
          skipped.add(batch[0])
          if (oversized) truncated = true
        }
        return
      }
      // Only treat files as new text when no HEAD exists. A failed diff in
      // a repository must not silently send the entire original file.
      if (await runGit("rev-parse", "--verify", "HEAD").catch(() => "")) throw error
    }
    for (const path of pending) {
      signal.throwIfAborted()
      const text = await excerpt(root, path, DIFF_LIMIT).catch(() => undefined)
      if (text === undefined) skipped.add(path)
      else if (text) addText(path, path + "\n" + text + "\n")
    }
  }

  for (let i = 0; i < paths.length; i += 64) {
    await collectBatch(paths.slice(i, i + 64))
  }
  signal.throwIfAborted()
  // Give short patches their actual size and share the rest among larger ones.
  let remaining = DIFF_LIMIT
  let count = parts.size
  for (const [path, text] of [...parts].sort((a, b) => a[1].length - b[1].length)) {
    const limit = Math.floor(remaining / count--)
    if (text.length > limit) truncated = true
    const clipped = clipContext(text, limit)
    parts.set(path, clipped)
    remaining -= clipped.length
  }
  return {
    ok: true,
    diff: paths.map((path) => parts.get(path) ?? "").join(""),
    truncated,
    skipped_files: [...skipped]
  }
}
