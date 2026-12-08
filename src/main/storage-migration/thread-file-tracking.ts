import { isAbsolute, normalize } from "node:path"

interface TrackingReferences {
  historyPath?(path: string): string
  hasOldRoot(raw: string): boolean
}

// Legacy Git tracking accepts an absolute Windows path wrapped in a pair of quotes.
// A quote is a valid literal filename character on POSIX.
function trackedPathValue(file: string): string {
  if (process.platform !== "win32") return file
  const quoted = file.trim().match(/^"(.*)"$/)?.[1]
  return quoted && isAbsolute(quoted) ? quoted : file
}

function relocateTrackedPath(file: string, historyPath: (path: string) => string): string {
  const path = trackedPathValue(file)
  let next = historyPath(path)
  if (next === path) return file
  if (process.platform === "win32" && !path.includes("\\")) next = next.replaceAll("\\", "/")
  return path === file ? next : file.replace(path, () => next)
}

function historyKeyIdentity(file: string): string {
  const path = trackedPathValue(file)
  return process.platform === "win32" && isAbsolute(path) ? normalize(path).toLowerCase() : path
}

export function migrateTrackedFiles(
  field: "llmModifiedFiles" | "llmRecentlyRevertedFiles" | "llmFileHistory",
  value: unknown,
  refs: TrackingReferences
): unknown {
  const guardUnknown = (part: unknown) => {
    if (part != null && refs.hasOldRoot(JSON.stringify(part)))
      throw new Error("会话元数据含尚未识别的托管路径字段：" + field)
  }
  let changed = false
  if (field !== "llmFileHistory" && Array.isArray(value)) {
    const files = value.map((file: unknown) => {
      if (typeof file !== "string") {
        guardUnknown(file)
        return file
      }
      const next = refs.historyPath ? relocateTrackedPath(file, refs.historyPath) : file
      if (next !== file) changed = true
      return next
    })
    return changed ? files : value
  }
  if (field !== "llmFileHistory" || !value || typeof value !== "object" || Array.isArray(value)) {
    guardUnknown(value)
    return value
  }

  const history: Record<string, unknown> = Object.create(null)
  const originalKeys = new Map<string, string>()
  for (const [file, snapshots] of Object.entries(value)) {
    // Only the key identifies a file. Snapshot content is the user's original source text.
    if (Array.isArray(snapshots)) {
      for (const snapshot of snapshots) {
        if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
          for (const [key, part] of Object.entries(snapshot)) {
            if (key === "content" && typeof part === "string") continue
            guardUnknown(key)
            guardUnknown(part)
          }
        } else guardUnknown(snapshot)
      }
    } else guardUnknown(snapshots)
    if (!refs.historyPath) continue
    const next = relocateTrackedPath(file, refs.historyPath)
    // Reject exact overwrites and new aliases while preserving existing distinct spellings.
    const identity = historyKeyIdentity(next)
    const original = historyKeyIdentity(file)
    if (
      Object.hasOwn(history, next) ||
      (originalKeys.has(identity) && originalKeys.get(identity) !== original)
    ) {
      throw new Error("迁移后的会话文件历史路径发生冲突：" + file)
    }
    originalKeys.set(identity, original)
    history[next] = snapshots
    if (next !== file) changed = true
  }
  return changed ? history : value
}
