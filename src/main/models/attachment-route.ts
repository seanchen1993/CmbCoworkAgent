import { createHmac } from "node:crypto"
import { attachmentConnectionIdentity } from "./connection"
import type { ResolvedModelConfig } from "./registry"

/** A model reference survives edits to the account and URL. Commit to the
 * resolved route without exposing either the credentials or the URL to drafts. */
export function attachmentRouteFingerprint(
  model: Pick<ResolvedModelConfig, "baseUrl" | "apiKey" | "model" | "transport" | "id" | "source">,
  headers?: Headers
) {
  const identity = attachmentConnectionIdentity(model, headers)
  return createHmac("sha256", model.apiKey ?? "")
    .update(JSON.stringify([
      "attachment-route-v1", model.source, model.id, model.transport, model.baseUrl, model.model,
      ...(identity === undefined ? [] : [identity])
    ]))
    .digest("hex")
}
