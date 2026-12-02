import { lstat, open, readdir, rmdir, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { keepAtSource } from "../storage-management/migration-scope"
import { directoryIdentity, type TreeManifest } from "./filesystem"
import { withWindowsSharingRetry } from "./staged-file-rename"

// A validator can change SQLite bytes, create sidecars or rename whole project buckets.
// Rebuild the *unconverted* layout of a verified private payload. Only the freshly
// scanned source determines which paths belong in it; the old receipt supplies no paths.
export async function restoreCopyLayout(
  payload: string,
  source: TreeManifest,
  location: { parentId: string; stageId: string; payloadId: string },
  signal?: AbortSignal,
  setWaiting?: (waiting: boolean) => void
): Promise<void> {
  const directories = new Set(source.directories)
  const files = new Set(source.files.map((file) => file.name))
  const stage = dirname(payload)
  const volume = location.payloadId.split(":")[0]
  const ancestors = [
    { path: dirname(stage), id: location.parentId },
    { path: stage, id: location.stageId },
    { path: payload, id: location.payloadId }
  ]
  // Anchor discovery and every mutation to the journal's original volume and payload.
  // In particular a handle can become available after a sharing retry on a different
  // disk mounted at the same letter, or on a newly replaced subdirectory.
  async function assertLocation(): Promise<void> {
    signal?.throwIfAborted()
    for (const { path, id } of ancestors) {
      if ((await directoryIdentity(path)) !== id) throw new Error("暂存目录身份已改变")
    }
  }
  async function visit(parent: string): Promise<void> {
    const directory = join(payload, parent)
    await assertLocation()
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      signal?.throwIfAborted()
      const name = join(parent, entry.name)
      const path = join(payload, name)
      // The source inspector excludes these paths. They cannot be generated payload.
      if (keepAtSource(payload, path) || entry.isSymbolicLink()) {
        throw new Error("暂存副本含无法确认归属的路径：" + name)
      }
      if (entry.isDirectory()) {
        const id = await directoryIdentity(path)
        if (!id.startsWith(volume + ":")) throw new Error("暂存目录所在卷已改变：" + name)
        ancestors.push({ path, id })
        await visit(name)
        ancestors.pop()
        continue
      }
      const stat = await lstat(path, { bigint: true })
      if (String(stat.dev) !== volume) throw new Error("暂存文件所在卷已改变：" + name)
      if (!stat.isFile() || stat.nlink !== 1n) {
        throw new Error("暂存副本含非独立普通文件：" + name)
      }
      // A late crash may have already applied the source's read-only attribute. The
      // validator must see writable private copies until the publication phase.
      if (!(stat.mode & 0o200n)) {
        await withWindowsSharingRetry(
          async () => {
            await assertLocation()
            const handle = await open(path, "r")
            try {
              const opened = await handle.stat({ bigint: true })
              if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1n) {
                throw new Error("暂存文件身份已改变：" + name)
              }
              await assertLocation()
              await handle.chmod(0o600)
            } finally {
              await handle.close()
            }
          },
          signal,
          setWaiting
        )
      }
      if (!files.has(name)) {
        await withWindowsSharingRetry(
          async () => {
            await assertLocation()
            const current = await lstat(path, { bigint: true })
            if (current.ino !== stat.ino || current.dev !== stat.dev || current.nlink !== 1n)
              throw new Error("暂存文件身份已改变：" + name)
            await unlink(path)
          },
          signal,
          setWaiting
        )
      }
    }
    await assertLocation()
    if (parent && !directories.has(parent)) {
      await withWindowsSharingRetry(
        async () => {
          await assertLocation()
          await rmdir(directory)
        },
        signal,
        setWaiting
      )
    }
  }
  await visit("")
}
