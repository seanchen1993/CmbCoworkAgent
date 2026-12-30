import { randomBytes } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { readFrame, writeFrame } from "./frames"
import { serveProtectedClient } from "./protected-session"

/** The native host starts this image in the service-only Vault directory. */
export async function runWorker() {
  if (process.platform !== "win32" || basename(process.cwd()) !== "Vault") throw new Error()
  await serveProtectedClient({
    read: readFrame,
    write: writeFrame,
    signal: new AbortController().signal,
    policy: () => readFileSync("policy.json", "utf8").replace(/^\uFEFF/, ""),
    open(partition) {
      const file = partition + ".sqlite"
      const secret = partition + ".key"
      // Never silently mint a replacement for an existing store.
      if (!existsSync(secret) && !existsSync(file))
        writeFileSync(secret, randomBytes(32), { flag: "wx", flush: true })
      const key = readFileSync(secret)
      if (key.length !== 32) throw new Error()
      return { key, db: new DatabaseSync(file) }
    }
  })
}
