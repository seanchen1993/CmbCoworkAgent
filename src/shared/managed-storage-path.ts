export interface ManagedStorageMove {
  source: string
  target: string
  legacyRequirementsPromoted?: boolean
}

const otherWorkspace =
  /^(?:design-workspace|project-workspaces\/[^/]+|bots\/workspaces\/[^/]+|knowledge\/[^/]+\/(?:read|write)|im-inboxes\/[a-f0-9]{32})(?:\/|$)/i
const rootPrefix = (path: string) => path.replace(/\\/g, "/").toLowerCase() + "/"

/** Receipts map each retired Windows root directly to the current one. Only fields that
 * represent paths call this function. An ordinary checkout inside the old home stays there. */
export function relocateRequirementPath(
  path: string,
  requirementId: string,
  moves: readonly ManagedStorageMove[]
): string {
  if (typeof requirementId !== "string" || !requirementId) return path
  return mapManagedPath(path, moves, requirementId)
}

/** The caller already owns the concrete thread or workspace. Only known managed directories follow a move. */
export function relocateManagedStoragePath(path: string, moves: readonly ManagedStorageMove[]): string {
  return mapManagedPath(path, moves)
}

function mapManagedPath(path: string, moves: readonly ManagedStorageMove[], requirementId?: string): string {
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
  let rest = normalized.slice(length)
  if (
    rest
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || part.includes(":") || /[. ]$/.test(part)
      )
  )
    return path
  const match = /^(designworkbench\/)?requirements\/([^/]+)(?:\/|$)/i.exec(rest)
  if (match) {
    const name = match[2].toLowerCase()
    if (name === "index.json" || name === "settings.json") return path
    const id = requirementId?.toLowerCase()
    // A requirement may use a previously generated requirement's prototype as its HTML.
    if (
      id && name !== id &&
      !name.startsWith(id + "-") &&
      name !== "imported-html" &&
      !/^req-\d{13}-[a-f0-9]{8}(?:-|$)/.test(name)
    )
      return path
    if (match[1] && origin.legacyRequirementsPromoted) rest = rest.slice(match[1].length)
  } else if (!requirementId && /^(?:designworkbench\/)?requirements$/i.test(rest)) {
    if (origin.legacyRequirementsPromoted) rest = "requirements"
  } else if (
    !otherWorkspace.test(rest) &&
    (requirementId || !/^(?:project-workspaces$|bots\/workspaces$|(?:skills|plugins)\/)/i.test(rest))
  ) return path
  return origin.target + "\\" + rest.replace(/\//g, "\\")
}
