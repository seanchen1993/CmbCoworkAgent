import { createHash, createHmac, createPublicKey } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { resolveImageInputLimits } from "../../shared/chat-image-budget"
import { prepareOperation } from "./channel"
import { ReaderJournal } from "./journal"
import {
  commandSchema,
  digestSchema,
  parsedSchema,
  protocolVersion,
  type ParseRequest,
  type ReaderCommand
} from "./protocol"
import { FigureBudgetError, readerImageOverhead } from "./round"
import type { VaultScope } from "./vault"

const label = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const sid = z.string().regex(/^S-1-5-21-(?:\d+-){3}\d+$/)
export const peerSchema = z.strictObject({
  type: z.literal("peer"),
  binding: digestSchema,
  sid,
  session: z.int().positive()
})
export const policySchema = z.strictObject({
  version: z.literal(2),
  clientSid: sid,
  workspace: label,
  threadIncarnation: z.uuid(),
  recipient: label,
  validUntil: z.int().positive(),
  allowImport: z.boolean(),
  allowSend: z.boolean(),
  route: z.strictObject({
    account: label,
    model: label,
    key: z.string().min(1).max(8192),
    url: z
      .string()
      .max(2048)
      .refine((value) => {
        const url = URL.parse(value)
        return (
          !!url &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.protocol === "https:"
        )
      }),
    inputBudget: z.int().positive(),
    visionToolResults: z.boolean(),
    imageLimits: z
      .strictObject({
        estimatedTokensPerImage: z.int().positive(),
        maxImages: z.int().positive(),
        maxImageBytes: z.int().positive(),
        maxRequestBytes: z.int().positive()
      })
      .optional()
  })
})
const hello = z.strictObject({
  type: z.literal("hello"),
  version: z.literal(protocolVersion),
  key: z.string().max(128)
})
const proof = z.strictObject({
  type: z.literal("confirm"),
  version: z.literal(protocolVersion),
  signature: z.string().length(88),
  original: z.string().max(70000000).optional()
})
const denied = "授权或配置已改变，已关闭本次受保护任务"
export const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")

export interface ProtectedHost {
  read(): unknown
  write(reply: unknown): void
  policy(): string
  open(partition: string): { key: Buffer; db: DatabaseSync }
  signal: AbortSignal
}

/** Runs behind the mutually authenticated, single-client native service pipe.
 * Only a service-owned policy may supply the destination and model credential. */
export async function serveProtectedClient(host: ProtectedHost) {
  const identity = peerSchema.parse(host.read())
  const initial = host.policy()
  const policy = policySchema.parse(JSON.parse(initial))
  if (identity.sid !== policy.clientSid) throw new Error(denied)
  const { workspace, threadIncarnation, recipient, route } = policy
  const { model, url, account, imageLimits } = route
  const images =
    route.visionToolResults &&
    resolveImageInputLimits(imageLimits).estimatedTokensPerImage + readerImageOverhead(256) <=
      Math.min(4096, route.inputBudget)
  const controller = new AbortController()
  const disconnected = AbortSignal.any([host.signal, controller.signal])
  const current = () => !disconnected.aborted && Date.now() < policy.validUntil
  function check() {
    if (!current() || host.policy() !== initial) throw new Error(denied)
  }
  check()
  const client = hello.parse(host.read())
  const key = createPublicKey({
    key: Buffer.from(client.key, "base64"),
    type: "spki",
    format: "der"
  })
  if (key.asymmetricKeyType !== "ed25519") throw new Error(denied)
  const reply = (data: unknown) => host.write({ type: "reply", ok: true, data })
  const partition = hash(JSON.stringify([identity.sid, workspace, account]))
  const store = host.open(partition)
  // A reused display name must never authorize a different service credential.
  // Rotated routes retain cleanup rights for the same task but no read grants.
  const scope: VaultScope = {
    workspace,
    threadIncarnation,
    draft: threadIncarnation,
    recipient,
    endpoint: createHmac("sha256", store.key)
      .update(JSON.stringify(["reader-route-v2", route]))
      .digest("hex")
  }
  let journal: ReaderJournal | undefined
  const timer = setInterval(() => {
    try {
      check()
    } catch {
      controller.abort()
    }
  }, 250)
  try {
    let active: ReaderCommand | undefined
    const sameScope = (other: VaultScope) => JSON.stringify(other) === JSON.stringify(scope)
    journal = new ReaderJournal(store.db, {
      key: store.key,
      account: partition,
      isolated: current,
      canClearDraft(owner) {
        check()
        return active?.action === "clear" && sameScope(owner)
      },
      authorized(action, owner) {
        if (!current() || !active || !sameScope(owner)) return false
        switch (action) {
          case "publish":
            return policy.allowImport && active.action === "import"
          case "read":
            return ["ask", "catalog", "progress", "outline", "review"].includes(active.action)
          case "submit":
            return (
              policy.allowSend &&
              (active.action === "ask" || (active.action === "review" && !!active.step))
            )
          case "revoke":
            return active.action === "revoke"
          default:
            return false
        }
      }
    })
    const service = journal
    check()
    reply({
      scope,
      model,
      url,
      account,
      images,
      allowImport: policy.allowImport,
      allowSend: policy.allowSend
    })
    for (;;) {
      const input = host.read()
      if (z.strictObject({ type: z.literal("exit") }).safeParse(input).success) return
      check()
      const command = commandSchema.parse(input)
      const requested = command.action === "ask" ? command.task.scope : command.scope
      if (!sameScope(requested)) throw new Error(denied)
      if (command.action === "ask") {
        const sources = command.task.sources
        if (
          !policy.allowSend ||
          (!images && sources.some((s) => s.range.figures.length)) ||
          new Set(sources.map((s) => s.ref.revision)).size !== sources.length
        )
          throw new Error(denied)
      }
      if (command.action === "import" && !policy.allowImport) throw new Error(denied)
      if (command.action === "review" && !policy.allowSend) throw new Error(denied)
      let original: string | undefined
      active = command
      const op = prepareOperation(
        {
          key,
          binding: identity.binding,
          disconnected,
          route: () => {
            check()
            return route
          },
          authorize: () => current() && active === command,
          ingest(request) {
            check()
            if (!original) throw new Error(denied)
            const bytes = Buffer.from(original, "base64")
            if (hash(bytes) !== request.sha256) throw new Error(denied)
            const { name, sha256, operation, allowPdfTextLayer, allowUncroppedSlides } = request
            host.write({
              type: "parse",
              name,
              original,
              sha256,
              operation,
              allowPdfTextLayer,
              allowUncroppedSlides,
              sheetRange: request.sheetRange
            } satisfies ParseRequest)
            const { snapshot, missing } = parsedSchema.parse(host.read())
            check()
            return service.vault.publish(scope, {
              ...snapshot,
              name,
              operation,
              sha256,
              original: bytes,
              consent: true,
              missing,
              figures: snapshot.figures.map(({ number, webp }) => ({
                number,
                webp: Buffer.from(webp, "base64")
              }))
            })
          }
        },
        service,
        command
      )
      reply({ nonce: op.nonce, version: op.version })
      const confirm = proof.parse(host.read())
      check()
      original = confirm.original
      if ((command.action === "import") !== !!original) throw new Error(denied)
      try {
        const result = await op.execute(confirm.version, Buffer.from(confirm.signature, "base64"))
        check()
        reply(result)
      } catch (error) {
        check()
        host.write({
          type: "reply",
          ok: false,
          ...(error instanceof FigureBudgetError &&
          (command.action === "ask" || command.action === "review")
            ? { code: "image-limit" }
            : {})
        })
      } finally {
        original = undefined
        active = undefined
      }
    }
  } finally {
    clearInterval(timer)
    controller.abort()
    store.key.fill(0)
    if (journal) journal.close()
    else store.db.close()
  }
}
