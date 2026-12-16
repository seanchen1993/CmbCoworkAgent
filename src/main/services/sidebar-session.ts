import { createHash, randomUUID } from "node:crypto"
import { userIdentityKey } from "../../shared/user-identity"
import { isValidSapId } from "../../shared/model-catalog"

let generation = randomUUID()
let lastIdentity: string | undefined

// Rotate on each identity transition, even if A -> B -> A happens between IPC calls.
export function invalidateSidebarSession() {
  generation = randomUUID()
}

export function resolveSidebarSession(user: Parameters<typeof userIdentityKey>[0]) {
  const identity = userIdentityKey(user)
  if (lastIdentity !== identity) {
    lastIdentity = identity
    invalidateSidebarSession()
  }
  const sap = user?.sapId
  const scope = isValidSapId(sap)
    ? createHash("sha256")
        .update("chat-sidebar:" + sap.trim())
        .digest("hex")
    : null
  return { scope, session: generation }
}
