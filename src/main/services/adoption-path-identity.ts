import { createHash } from "node:crypto"
import { resolve } from "node:path"

export { normalizeNativePathKey as adoptionRootKey } from "../utils/native-path-key"

export function commitJobKey(root: string, sha: string): string {
  return createHash("sha256")
    .update(`${resolve(root).replace(/\\/g, "/")}\0${sha.toLowerCase()}`)
    .digest("hex")
}
