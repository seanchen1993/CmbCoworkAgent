import { resolve } from "node:path"

const queues = new Map<string, Promise<void>>()

/** Serializes moves into a terminal archive and user-authorized removals in this process. */
export async function withGitArchiveLock<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const path = resolve(directory)
  const key = process.platform === "win32" ? path.toLowerCase() : path
  const previous = queues.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((done) => {
    release = done
  })
  queues.set(key, current)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (queues.get(key) === current) queues.delete(key)
  }
}
