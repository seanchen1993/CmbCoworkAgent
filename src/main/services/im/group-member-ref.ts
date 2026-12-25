import { createHash } from "node:crypto"

/** Matches GroupMemberDirectory.Entry in the IM gateway. Use the wire binding ID.
 * A reference identifies an invitee but does not establish group membership. */
export function invitedMemberRef(bindingId: string, openId: string): string {
  return createHash("sha256").update(bindingId + ":" + openId, "utf8").digest("hex")
}
