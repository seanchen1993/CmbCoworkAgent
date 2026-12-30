import { randomBytes, verify, type KeyObject } from "node:crypto"
import type { ReaderJournal, ReaderTask } from "./journal"
import type { ReaderRoute } from "./transport"
import type { VaultReference, VaultScope } from "./vault"

import { protocolVersion, type ReaderCommand } from "./protocol"

type Request =
  | ReaderCommand
  | { action: "enqueue" | "send"; task: ReaderTask }
  | { action: "status" | "cancel"; scope: VaultScope; submission: string }
  | { action: "revoke"; scope: VaultScope; ref: VaultReference }

/** Supplied exclusively by the authenticated transport, never by the wire message.
 * The peer key must be pinned to a verified client in this logon session. */
interface ProtectedPeer {
  readonly binding: string
  readonly key: KeyObject
  readonly disconnected: AbortSignal
  authorize(request: Readonly<Request>): boolean
  route(scope: VaultScope): ReaderRoute
  ingest?(request: Extract<ReaderCommand, { action: "import" }>): VaultReference
}

const denied = "附件服务身份或操作授权无效，请重新确认"
const version = protocolVersion

/** The client builds this from its own channel binding and the exact reviewed
 * operation. Never sign an opaque server-supplied payload. */
export function approvalBytes(binding: string, nonce: string, request: Request) {
  return Buffer.from(JSON.stringify([version, binding, nonce, request]), "utf8")
}

/** One challenge per reviewed operation. The protected host prepares the task
 * locally so neither the client nor an IPC packet supplies a URL or a model key. */
export function prepareOperation(peer: ProtectedPeer, journal: ReaderJournal, approved: Request) {
  const request = structuredClone(approved)
  // Freeze the policy view once. Re-cloning a 100,000-item grant during
  // every liveness check would make a linear search quadratic.
  const policyInput = structuredClone(approved)
  if ("task" in policyInput) {
    for (const source of policyInput.task.sources) {
      Object.freeze(source.range.passages)
      Object.freeze(source.range.figures)
      Object.freeze(source.range)
      Object.freeze(source.ref)
      Object.freeze(source)
    }
    Object.freeze(policyInput.task.sources)
    Object.freeze(policyInput.task.scope)
    Object.freeze(policyInput.task)
  } else {
    Object.freeze(policyInput.scope)
    if ("ref" in policyInput) Object.freeze(policyInput.ref)
    if (policyInput.action === "review" && policyInput.step) Object.freeze(policyInput.step)
    if ("sheetRange" in policyInput && policyInput.sheetRange) Object.freeze(policyInput.sheetRange)
  }
  Object.freeze(policyInput)
  const { binding, key, disconnected } = peer
  if (!binding || key.type !== "public" || key.asymmetricKeyType !== "ed25519")
    throw new Error(denied)
  const nonce = randomBytes(32).toString("hex")
  const expires = performance.now() + 30_000
  const assertCurrent = () => {
    if (
      disconnected.aborted ||
      peer.disconnected !== disconnected ||
      peer.binding !== binding ||
      peer.key !== key ||
      peer.authorize(policyInput) !== true
    )
      throw new Error(denied)
  }
  assertCurrent()
  let used = false
  return {
    version,
    nonce,
    async execute(protocol: string, signature: Uint8Array) {
      if (used) throw new Error(denied)
      used = true
      assertCurrent()
      if (
        protocol !== version ||
        performance.now() >= expires ||
        !(signature instanceof Uint8Array) ||
        signature.length !== 64 ||
        !verify(null, approvalBytes(binding, nonce, request), key, signature)
      )
        throw new Error(denied)
      switch (request.action) {
        case "clear":
          return journal.vault.clearDraft(request.scope)
        case "catalog":
          return journal.vault.catalog(request.scope)
        case "outline": {
          const { scope, ref, start } = request
          const positions = journal.vault
            .catalog(scope)
            .find((item) => item.ref.holder === ref.holder)
            ?.range.passages.filter((n) => n >= start)
            .slice(0, 32)
          if (!positions?.length) throw new Error(denied)
          return journal.vault
            .grant(scope, ref, { passages: positions, figures: [] })
            .passages.map(({ number, location }) => ({ number, location }))
        }
        case "review": {
          const result = await journal.review(
            request,
            () => {
              assertCurrent()
              return peer.route(structuredClone(request.scope))
            },
            disconnected
          )
          assertCurrent()
          return result
        }
        case "progress":
          return journal.progress(request.scope, request.ref)
        case "import":
          if (!peer.ingest) throw new Error(denied)
          return peer.ingest(request)
        case "revoke":
          return journal.vault.revoke(request.scope, request.ref)
        case "status":
          return journal.lookup(request.scope, request.submission)
        case "cancel":
          return journal.cancel(request.scope, request.submission)
        case "ask":
        case "enqueue":
        case "send": {
          const route = () => {
            assertCurrent()
            return peer.route(structuredClone(request.task.scope))
          }
          if (request.action === "enqueue") return journal.enqueue(request.task, route())
          if (request.action === "ask") journal.enqueue(request.task, route())
          const answer = await journal.run(request.task, route, disconnected, assertCurrent)
          assertCurrent()
          return answer
        }
        default:
          throw new Error(denied)
      }
    }
  }
}
