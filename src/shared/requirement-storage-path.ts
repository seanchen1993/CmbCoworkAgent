export interface RequirementStorageMove {
  source: string
  target: string
  legacyRequirementsPromoted: boolean
}

const otherWorkspace =
  /^(?:design-workspace|project-workspaces\/[^/]+|bots\/workspaces\/[^/]+|knowledge\/[^/]+\/(?:read|write)|im-inboxes\/[a-f0-9]{32})(?:\/|$)/i
const rootPrefix = (path: string) => path.replace(/\\/g, "/").toLowerCase() + "/"

/** Receipts map each retired Windows root directly to the current one. Only fields that
 * represent paths call this function. An ordinary checkout inside the old home stays there. */
export function relocateRequirementPath(
  path: string,
  requirementId: string,
  moves: readonly RequirementStorageMove[]
): string {
  if (
    !moves.length ||
    !/^[a-z]:[\\/]/i.test(path) ||
    typeof requirementId !== "string" ||
    !requirementId
  )
    return path
  const normalized = path.replace(/\\/g, "/")
  const key = normalized.toLowerCase()
  let origin: RequirementStorageMove | undefined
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
    const id = requirementId.toLowerCase()
    // A requirement may use a previously generated requirement's prototype as its HTML.
    if (
      name !== id &&
      !name.startsWith(id + "-") &&
      name !== "imported-html" &&
      !/^req-\d{13}-[a-f0-9]{8}(?:-|$)/.test(name)
    )
      return path
    if (match[1] && origin.legacyRequirementsPromoted) rest = rest.slice(match[1].length)
  } else if (!otherWorkspace.test(rest)) return path
  return origin.target + "\\" + rest.replace(/\//g, "\\")
}
