import { realpath } from "node:fs/promises"
import path from "node:path"
import { normalizeGitWorkspacePathKey } from "../../shared/workspace-path"
import {
  findBotWorkThreadOwner,
  verifyWorkConversationThread,
  verifyWorkThreadMetadata
} from "../bots/conversation-link-authority"
import { getDb, getThreadCore } from "../db"
import { checkoutIdentity, matchesCheckoutDirectory } from "./task-commit-binding"
import { captureThreadIncarnation } from "./thread-incarnation"

type Owner = { key: string; workspace: string; workId: string }
let publish: ((threadId: string, catalogChanged: boolean) => void) | undefined
export function setBotWorkGitListener(listener: typeof publish) {
  publish = listener
}

// Metadata alone never proves that a thread belongs to this work. In particular an
// ordinary session can be detached and then linked to a different Bot or audience.
function ownerOf(threadId: string): Owner | undefined {
  const work = findBotWorkThreadOwner(threadId)
  if (
    !work ||
    work.threadId !== threadId ||
    (work.conversation && work.conversation.state !== "bound")
  )
    return
  const row = getThreadCore(threadId)
  if (!row) return
  const metadata = JSON.parse(row.metadata ?? "{}")
  if (work.conversation) verifyWorkConversationThread(work, row, metadata)
  else verifyWorkThreadMetadata(work, metadata)
  const workspace = metadata.workspacePath
  return {
    key: JSON.stringify([
      captureThreadIncarnation(row),
      work.botId,
      work.id,
      work.audienceKey,
      workspace
    ]),
    workspace,
    workId: work.id
  }
}

const pending = new Map<string, { changed: boolean; timer: NodeJS.Timeout }>()
function notify(threadId: string, changed: boolean) {
  const queued = pending.get(threadId)
  if (queued) {
    queued.changed ||= changed
    return
  }
  const timer = setTimeout(() => {
    const entry = pending.get(threadId)
    pending.delete(threadId)
    if (entry) publish?.(threadId, entry.changed)
  }, 250)
  timer.unref?.()
  pending.set(threadId, { changed, timer })
}

// Called only by the local file-mutation observer, never by an IPC supplied path.
// The hook service has already resolved the real checkout for this successful edit.
export function createBotWorkGitRecorder(threadId: string, workspace: string, workId: string) {
  let owner: Owner | undefined
  try {
    owner = ownerOf(threadId)
  } catch {
    return undefined
  }
  if (!owner || owner.workId !== workId || owner.workspace !== workspace) return undefined
  const key = owner.key
  const seen = new Set<string>()
  return async (gitRoot: string) => {
    if (seen.has(normalizeGitWorkspacePathKey(gitRoot))) {
      notify(threadId, false)
      return
    }
    const [root, base] = await Promise.all([realpath(gitRoot), realpath(workspace)])
    const rootKey = normalizeGitWorkspacePathKey(root)
    if (seen.has(rootKey)) return
    const relative = path.relative(root, base)
    // When the workspace is a subdirectory, never expand its scope to its parent.
    if (
      !relative ||
      (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))
    )
      return
    if (ownerOf(threadId)?.key !== key) return
    const identity = checkoutIdentity(root)
    const db = getDb()
    const prior = db.exec(
      "SELECT owner,checkout FROM bot_work_git_roots WHERE thread_id=? AND path_key=?",
      [threadId, rootKey]
    )[0]?.values[0]
    const changed = !prior || prior[0] !== key || prior[1] !== identity
    if (changed) {
      db.run(
        "INSERT OR REPLACE INTO bot_work_git_roots(thread_id,path_key,owner,root,checkout) VALUES(?,?,?,?,?)",
        [threadId, rootKey, key, root, identity]
      )
    }
    seen.add(rootKey)
    notify(threadId, changed)
  }
}

export async function botWorkGitRoots(threadId: string, workspace: string): Promise<string[]> {
  let owner: Owner | undefined
  try {
    owner = ownerOf(threadId)
  } catch {
    return []
  }
  if (!owner || owner.workspace !== workspace) return []
  const rows = getDb().exec(
    "SELECT root,checkout FROM bot_work_git_roots WHERE thread_id=? AND owner=? ORDER BY rowid DESC",
    [threadId, owner.key]
  )[0]?.values
  if (!rows?.length) return []
  const result: string[] = []
  for (let index = 0; index < rows.length; index += 8) {
    const batch = await Promise.all(
      rows
        .slice(index, index + 8)
        .map(async ([root, identity]) =>
          typeof root === "string" &&
          typeof identity === "string" &&
          (await matchesCheckoutDirectory(root, identity))
            ? root
            : null
        )
    )
    for (const root of batch) if (root) result.push(root)
  }
  return ownerOf(threadId)?.key === owner.key ? result : []
}

/** Only desktop panel reads use this scope. It never grants a task commit binding. */
export function verifyBotWorkGitRead(threadId: string, root: string) {
  const owner = ownerOf(threadId)
  const row =
    owner &&
    getDb().exec(
      "SELECT root,checkout FROM bot_work_git_roots WHERE thread_id=? AND owner=? AND path_key=?",
      [threadId, owner.key, normalizeGitWorkspacePathKey(root)]
    )[0]?.values[0]
  if (!owner || !row || row[0] !== root || row[1] !== checkoutIdentity(root))
    throw new Error("任务关联或仓库已变化，请刷新 Git 面板")
  return JSON.stringify([owner.key, row[1]])
}
