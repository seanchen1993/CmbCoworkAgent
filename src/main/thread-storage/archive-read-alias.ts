import { basename, dirname, isAbsolute, join, relative } from "node:path"
import { workspaceHistoryKeys } from "../agent/context-history-path"
import { activeManagedStorageMoves } from "../storage-migration/managed-paths"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { threadStorageRegisteredRoots, threadStorageRoot } from "./routes"

/** Older summaries embed the physical archive path. Recognize only generated archive names
 * immediately under this thread's history directory in the dataset's registered roots. */
export function threadArchiveAccess(projectThreadDirectory: string, threadId: string, workspacePath?: string) {
  const primary = getCmbCoworkAgentDataRoot()
  const roots = threadStorageRegisteredRoots(primary)
  const moves = activeManagedStorageMoves()
  if (roots.length < 2 && !moves.length) return
  const base = dirname(dirname(dirname(projectThreadDirectory)))
  if (!roots.some(root => relative(root, base) === "")) return
  const keys = workspacePath ? workspaceHistoryKeys(workspacePath, moves) : []
  keys.push(basename(dirname(projectThreadDirectory)))
  const aliases = [...roots, ...moves.map(move => move.source)].flatMap(root =>
    [...new Set(keys)].map(key => join(root, "projects", key, basename(projectThreadDirectory), "conversation_history"))
  )
  const history = join(projectThreadDirectory, "conversation_history")
  return {
    root: projectThreadDirectory,
    assertAvailable() {
      if (relative(threadStorageRoot(primary, threadId), base) !== "") {
        throw new Error("会话数据位置已改变，请重新打开会话。")
      }
    },
    readAlias(input: string): string {
      if (!isAbsolute(input)) return input
      const name = basename(input)
      if (!/^session_[\da-f]{8}(?:-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?\.md$/i.test(name)) return input
      return aliases.some(alias => relative(alias, dirname(input)) === "") ? join(history, name) : input
    }
  }
}
