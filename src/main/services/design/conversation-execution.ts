import { realpathSync, statSync } from "node:fs"
import { isAbsolute } from "node:path"
import { getDb } from "../../db"
import { AsyncKeyedLock } from "../../ipc/async-keyed-lock"

const lock = new AsyncKeyedLock({ label: "design session" })

export function withDesignSessionMutationLock<T>(
  id: string,
  operation: () => Promise<T>,
  allowDeleting = false
): Promise<T> {
  return lock.withKey(id, async () => {
    if (!allowDeleting && deleting.has(id)) throw new Error("设计会话正在删除")
    return operation()
  })
}

export function readDesignConversation(id: string) {
  if (deleting.has(id)) return null
  const row = getDb().exec(
    `SELECT workspace_path, workspace_revision, active_run_id,
    json_extract(meta, '$.title'),
    COALESCE(json_extract(state, '$.canvas.revision'), json_extract(state, '$.artifactRevision'), 0),
      json_type(state, '$.pendingApproval') FROM design_sessions WHERE id = ?`,
    [id]
  )[0]?.values[0]
  if (typeof row?.[0] !== "string" || !isAbsolute(row[0])) return null
  try {
    const workspacePath = realpathSync(row[0])
    if (!statSync(workspacePath).isDirectory()) return null
    return {
      workspacePath,
      workspaceRevision: Number(row[1]),
      busy: row[2] !== null,
      title: String(row[3] || "设计会话"),
      artifactRevision: Number(row[4]),
      hasPendingApproval: row[5] === "object"
    }
  } catch {
    return null
  }
}

interface RemoteDesignTurn {
  id: string
  requestId: string
  message: string
  workspaceRevision: number
  signal: AbortSignal
  assertAuthorized: () => void
}

let remoteRunner: ((turn: RemoteDesignTurn) => Promise<string>) | undefined

export function registerRemoteDesignRunner(runner: NonNullable<typeof remoteRunner>): void {
  remoteRunner = runner
}

export async function executeRemoteDesignTurn(turn: RemoteDesignTurn): Promise<string> {
  if (!remoteRunner) throw new Error("设计运行入口尚未初始化")
  return remoteRunner(turn)
}

const approvalOwners = new Map<string, { id: string; runId: string }>()
const pushResults = new Map<string, { success: boolean; error?: string }>()

export function registerDesignApprovalOwner(
  threadId: string,
  owner: { id: string; runId: string }
): void {
  approvalOwners.set(threadId, owner)
}

export function getDesignApprovalOwner(threadId: string) {
  return approvalOwners.get(threadId)
}

export function unregisterDesignApprovalOwner(threadId: string): void {
  approvalOwners.delete(threadId)
}

export function recordDesignPushResult(
  requestId: string,
  result: { success: boolean; error?: string }
): void {
  pushResults.set(requestId, result)
}

export function getDesignPushResult(requestId: string) {
  return pushResults.get(requestId)
}

export function clearDesignPushResult(requestId: string): void {
  pushResults.delete(requestId)
}

const idleListeners = new Set<(id: string) => void>()
const deleting = new Set<string>()

export function onDesignSessionIdle(listener: (id: string) => void): () => void {
  idleListeners.add(listener)
  return () => {
    idleListeners.delete(listener)
  }
}

export function notifyDesignSessionIdle(id: string): void {
  for (const listener of idleListeners) listener(id)
}

export function markDesignSessionDeleting(id: string): () => void {
  if (deleting.has(id)) throw new Error("设计会话正在删除")
  deleting.add(id)
  return () => {
    deleting.delete(id)
  }
}

const authorizationListeners = new Set<() => void>()

export function onDesignAuthorizationsChanged(listener: () => void): () => void {
  authorizationListeners.add(listener)
  return () => {
    authorizationListeners.delete(listener)
  }
}

export function notifyDesignAuthorizationsChanged(): void {
  for (const listener of authorizationListeners) listener()
}

export function assertDesignSessionNotDeleting(id: string): void {
  if (deleting.has(id)) throw new Error("设计会话正在删除")
}
