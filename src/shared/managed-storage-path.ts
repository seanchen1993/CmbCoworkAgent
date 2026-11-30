export interface ManagedStorageMove {
  source: string
  target: string
}

const managedWorkspace =
  /^(?:project-workspaces\/[^/]+|bots\/workspaces\/[^/]+|knowledge\/[^/]+\/(?:read|write)|im-inboxes\/[a-f0-9]{32})(?:\/|$)/i
const rootPrefix = (path: string) => path.replace(/\\/g, "/").toLowerCase() + "/"

/** The caller already owns the concrete thread or workspace. Only known managed directories follow a move. */
export function relocateManagedStoragePath(path: string, moves: readonly ManagedStorageMove[]): string {
  if (!moves.length || !/^[a-z]:[\\/]/i.test(path)) return path
  const normalized = path.replace(/\\/g, "/")
  const key = normalized.toLowerCase()
  let origin: ManagedStorageMove | undefined
  let length = 0
  for (const move of moves) {
    const base = rootPrefix(move.source)
    if (key.startsWith(base) && base.length > length) {
      origin = move
      length = base.length
    }
  }
  if (!origin) return path
  const active = rootPrefix(origin.target)
  if (active.length >= length && key.startsWith(active)) return path
  const rest = normalized.slice(length)
  if (
    rest
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || part.includes(":") || /[. ]$/.test(part)
      )
  )
    return path
  if (!managedWorkspace.test(rest) && !/^(?:project-workspaces$|bots\/workspaces$|(?:skills|plugins)\/)/i.test(rest))
    return path
  return origin.target + "\\" + rest.replace(/\//g, "\\")
}
