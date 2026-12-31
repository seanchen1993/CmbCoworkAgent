import { randomUUID } from "node:crypto"
import { validateWorkspaceDirectory } from "../../workspace-validation"
import { normalizeGitWorkspacePathKey } from "../../../../shared/workspace-path"
import { CodegenError } from "../../../../shared/design-codegen"
import {
  matchesThreadIncarnationSnapshot,
  type ThreadIncarnationSnapshot
} from "../../../../shared/thread-incarnation"

export const DESIGN_GRANT_TTL = 30 * 60 * 1000
export const DESIGN_PUSH_GRANT_TTL = 7 * 24 * 60 * 60 * 1000
const MAX_TIMER_DELAY = 2_147_483_647
const THREAD_GRANT_LIMIT = 4
const GLOBAL_GRANT_LIMIT = 32
const EXPIRED_RECORD_LIMIT = 128

export interface DesignCapabilityCaller {
  threadId: string
  incarnation: ThreadIncarnationSnapshot
}

export interface DesignGrantOwner extends DesignCapabilityCaller {
  workspacePath: string
}

export interface DesignCapabilityGrant {
  readonly id: string
  readonly mode: "push" | "pull"
  readonly owner: DesignGrantOwner
  readonly sourceWorkspace: string
  readonly sessionId: string
  readonly expiresAt: number
  readonly version: number
  readonly signal: AbortSignal
}

export async function canonicalDesignWorkspace(value: unknown): Promise<string | null> {
  try {
    const directory = await validateWorkspaceDirectory(value)
    return normalizeGitWorkspacePathKey(directory) || directory
  } catch {
    return null
  }
}

function sameOwner(left: DesignGrantOwner, right: DesignGrantOwner) {
  return (
    left.threadId === right.threadId &&
    left.workspacePath === right.workspacePath &&
    matchesThreadIncarnationSnapshot(left.incarnation, right.incarnation)
  )
}

export function designAccessDenied() {
  return new CodegenError("ACCESS_DENIED", "Design access is unavailable to this caller")
}

export class DesignCapabilityGrantStore {
  constructor(private readonly onExpiry?: (grant: DesignCapabilityGrant) => void) {}

  private readonly active = new Map<
    string,
    {
      grant: DesignCapabilityGrant
      controller: AbortController
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly expired = new Map<string, DesignGrantOwner>()
  private closed = false

  issue(
    owner: DesignGrantOwner,
    sourceWorkspace: string,
    sessionId: string,
    mode: DesignCapabilityGrant["mode"],
    identity: { id: string; expiresAt: number; version: number } = {
      id: randomUUID(),
      expiresAt: Date.now() + (mode === "push" ? DESIGN_PUSH_GRANT_TTL : DESIGN_GRANT_TTL),
      version: 1
    }
  ) {
    if (this.closed || (mode === "pull" && owner.workspacePath !== sourceWorkspace)) {
      throw designAccessDenied()
    }
    for (const { grant } of this.active.values()) this.expire(grant)
    const threadCount = [...this.active.values()].filter(
      ({ grant }) => grant.owner.threadId === owner.threadId
    ).length
    if (threadCount >= THREAD_GRANT_LIMIT || this.active.size >= GLOBAL_GRANT_LIMIT) {
      throw new CodegenError("LIMIT_EXCEEDED", "Too many active design snapshots")
    }
    const controller = new AbortController()
    const grant: DesignCapabilityGrant = {
      ...identity,
      mode,
      owner: { ...owner, incarnation: { ...owner.incarnation } },
      sourceWorkspace,
      sessionId,
      signal: controller.signal
    }
    const schedule = () => {
      const timer = setTimeout(() => {
        if (this.active.get(grant.id)?.grant !== grant) return
        if (Date.now() < grant.expiresAt) schedule()
        else this.expire(grant)
      }, Math.max(0, Math.min(MAX_TIMER_DELAY, grant.expiresAt - Date.now())))
      timer.unref()
      this.active.set(grant.id, { grant, controller, timer })
    }
    this.expired.delete(grant.id)
    schedule()
    return grant
  }

  get(owner: DesignGrantOwner, id: string) {
    const grant = this.active.get(id)?.grant
    if (grant && sameOwner(grant.owner, owner)) {
      this.expire(grant)
      grant.signal.throwIfAborted()
      return grant
    }
    const expired = this.expired.get(id)
    if (expired && sameOwner(expired, owner)) {
      throw new CodegenError("CONTEXT_EXPIRED", "Design snapshot expired")
    }
    throw designAccessDenied()
  }

  list(owner: DesignGrantOwner) {
    return [...this.active.values()].flatMap(({ grant }) => {
      this.expire(grant)
      return !grant.signal.aborted && sameOwner(grant.owner, owner) ? [grant] : []
    })
  }

  revoke(id: string) {
    this.remove(id, designAccessDenied())
  }

  revokeThread(threadId: string) {
    for (const { grant } of this.active.values()) {
      if (grant.owner.threadId === threadId) this.revoke(grant.id)
    }
  }

  forSession(sessionId: string) {
    return [...this.active.values()].flatMap(({ grant }) => grant.sessionId === sessionId ? [grant] : [])
  }

  forThread(threadId: string) {
    return [...this.active.values()].flatMap(({ grant }) => {
      this.expire(grant)
      return grant.owner.threadId === threadId && !grant.signal.aborted ? [grant] : []
    })
  }

  workspaceChanged(threadId: string, canonicalWorkspace: string | null) {
    for (const { grant } of this.active.values()) {
      if (grant.owner.threadId === threadId && grant.owner.workspacePath !== canonicalWorkspace) {
        this.revoke(grant.id)
      }
    }
  }

  revokeSession(sessionId: string) {
    for (const { grant } of this.active.values()) {
      if (grant.sessionId === sessionId) this.revoke(grant.id)
    }
  }

  close() {
    this.closed = true
    for (const id of this.active.keys()) this.revoke(id)
    this.expired.clear()
  }

  private expire(grant: DesignCapabilityGrant) {
    if (Date.now() < grant.expiresAt || !this.active.has(grant.id)) return
    this.expired.set(grant.id, grant.owner)
    if (this.expired.size > EXPIRED_RECORD_LIMIT) {
      this.expired.delete(this.expired.keys().next().value!)
    }
    this.remove(grant.id, new CodegenError("CONTEXT_EXPIRED", "Design snapshot expired"))
    this.onExpiry?.(grant)
  }

  private remove(id: string, reason: CodegenError) {
    const record = this.active.get(id)
    if (!record) return
    this.active.delete(id)
    clearTimeout(record.timer)
    record.controller.abort(reason)
  }
}
