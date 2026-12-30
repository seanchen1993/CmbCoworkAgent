import { createHash } from "node:crypto"
import { linkSync } from "node:fs"
import { lstat, mkdir, open, readFile, readdir, realpath, rmdir, unlink } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, join } from "node:path"
import { z } from "zod"
import type { Material } from "./session"

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const record = z.strictObject({
  dir: z.string(),
  dev: z.string(),
  ino: z.string(),
  hash: z.string().regex(/^[a-f0-9]{64}$/)
})
async function writeExclusive(path: string, bytes: string | Uint8Array) {
  const fd = await open(path, "wx", 0o600)
  try {
    await fd.writeFile(bytes)
    await fd.sync()
  } finally {
    await fd.close()
  }
}
async function absentOK(path: string) {
  try {
    await unlink(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
}

// The journal never authorizes writing a destination. Recovery can only unlink
// our private staging name, including if the hard link already succeeded.
async function reclaim(root: string, id: string) {
  const journal = join(root, id + ".pending")
  const stat = await lstat(journal)
  if (!stat.isFile() || stat.size > 65536) throw Error("journal")
  const saved = record.parse(JSON.parse(await readFile(journal, "utf8")))
  const { dir } = saved
  if (!isAbsolute(dir) || basename(dir) !== ".cmb-file-" + id || (await realpath(dir)) !== dir)
    throw Error("stage")
  const identity = await lstat(dir, { bigint: true })
  if (
    !identity.isDirectory() ||
    String(identity.dev) !== saved.dev ||
    String(identity.ino) !== saved.ino ||
    (process.getuid && identity.uid !== BigInt(process.getuid()))
  )
    throw Error("identity")
  if ((await readdir(dir)).some((n) => n !== "result")) throw Error("unexpected")
  const stage = join(dir, "result")
  try {
    const info = await lstat(stage)
    if (!info.isFile()) throw Error("type")
    await unlink(stage)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
  await rmdir(dir)
  await absentOK(journal)
}

export async function recoverDeliveries(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) throw Error("journal")
  for (const entry of await readdir(root)) {
    if (/^[a-f0-9]{64}\.pending$/.test(entry))
      await reclaim(root, entry.slice(0, -8)).catch(() => {}) // Ambiguous ownership: leave it alone.
  }
}

export async function deliverOnce(
  root: string,
  operation: string,
  path: string,
  item: Material,
  check: () => void
) {
  check()
  if (!operation || !isAbsolute(path) || extname(path).slice(1).toLowerCase() !== item.format)
    throw Error("format")
  const id = sha(operation)
  const hash = sha(item.bytes)
  const parent = await realpath(dirname(path))
  const dir = join(parent, ".cmb-file-" + id)
  const stage = join(dir, "result")
  const receipt = join(root, id + ".receipt")
  const pending = join(root, id + ".pending")
  await mkdir(dir, { mode: 0o700 })
  let recorded = false
  try {
    if (process.platform === "win32") await (await import("./windows")).protectWindowsDirectory(dir)
    const info = await lstat(dir, { bigint: true })
    await writeExclusive(
      pending,
      JSON.stringify({ dir, dev: String(info.dev), ino: String(info.ino), hash })
    )
    recorded = true
    await writeExclusive(stage, item.bytes)
    if (sha(await readFile(stage)) !== hash) throw Error("changed")
    // Claim the operation before commit. A process crash in between is an
    // unknown outcome, never permission to retry against another pathname.
    check()
    await writeExclusive(receipt, hash)
    try {
      check()
      linkSync(stage, join(parent, basename(path)))
    } catch (error) {
      await absentOK(receipt)
      throw error
    }
  } finally {
    if (recorded) await reclaim(root, id).catch(() => {})
    else await rmdir(dir).catch(() => {})
  }
}
