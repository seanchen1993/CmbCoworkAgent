import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { cp, lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

async function installedDirectory(path: string): Promise<boolean> {
  if (!(await exists(path))) return false
  if (!(await lstat(path)).isDirectory()) throw new Error("Bot 浏览器资料目录无效")
  return true
}

// Resolve aliases in existing parents even before Chromium has created the profile itself.
async function canonicalProfilePath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error
    return join(await canonicalProfilePath(parent), basename(path))
  }
}

// Chromium's network service can persist an Electron session only inside its sessionData
// directory on macOS. Keep the old signed-in site data, without copying HTTP/GPU caches.
const siteData = [
  "Cookies",
  "Network/Cookies",
  "Local Storage",
  "Session Storage",
  "IndexedDB",
  "WebStorage",
  "Service Worker",
  "File System",
  "databases",
  "QuotaManager",
  "SharedStorage"
]

export async function prepareBotBrowserDirectory(
  legacyPath: string,
  sessionData: string
): Promise<string> {
  await mkdir(sessionData, { recursive: true, mode: 0o700 })
  const legacy = await canonicalProfilePath(resolve(legacyPath))
  const root = await realpath(sessionData)
  const location = relative(root, legacy)
  if (location && location !== ".." && !location.startsWith(".." + sep) && !isAbsolute(location)) {
    await mkdir(legacy, { recursive: true, mode: 0o700 })
    return legacy
  }
  const parent = join(root, "bot-browser-profiles")
  const id = createHash("sha256").update(legacy).digest("hex")
  const target = join(parent, id)
  if (await installedDirectory(target)) return target
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(parent, ".import-"))
  try {
    for (const name of siteData) {
      const source = join(legacy, name)
      if (!(await exists(source))) continue
      const copy = (suffix: string) =>
        cp(source + suffix, join(staging, name + suffix), {
          recursive: true,
          mode: constants.COPYFILE_FICLONE,
          filter: async (path) => basename(path) !== "LOCK" && !(await lstat(path)).isSymbolicLink()
        })
      await copy("")
      if ((await lstat(source)).isFile()) {
        for (const suffix of ["-wal", "-journal"])
          if (await exists(source + suffix)) await copy(suffix)
      }
    }
    try {
      await rename(staging, target)
    } catch (error) {
      if (
        !["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") ||
        !(await installedDirectory(target))
      )
        throw error
    }
    return target
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
