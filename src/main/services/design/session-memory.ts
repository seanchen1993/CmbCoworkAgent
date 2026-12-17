import {
  runMemoryNamespacesSequentially,
  shouldSchedulePostRunMemoryMaintenance
} from "../../agent/post-run-memory-maintenance"
import type { ChatOpenAI } from "@langchain/openai"
import { isMemoryEnabled } from "../../storage"
import { resolveWorkspaceMemoryDirs } from "../../memory/paths"
import { getMemoryStore } from "../../memory/store"
import { summarizeAndSave } from "../../memory/summarizer"
import type { DesignSessionSnapshot } from "../../../shared/managed-design-session"

export function isDesignMemoryEnabled(snapshot: DesignSessionSnapshot): boolean {
  return isMemoryEnabled() && snapshot.settings?.memoryEnabled === true
}

export async function readDesignMemory(
  snapshot: DesignSessionSnapshot,
  query: string
): Promise<string> {
  if (!isDesignMemoryEnabled(snapshot)) return ""
  const { global, project } = resolveWorkspaceMemoryDirs(snapshot.workspacePath ?? undefined)
  try {
    const matches: string[] = []
    for (const namespace of project ? [project, global] : [global]) {
      const store = await getMemoryStore(namespace.dir)
      matches.push(...store.search(query.slice(0, 4000), 3).map(({ text }) => text.slice(0, 700)))
    }
    return matches.length
      ? "\n\n[Prior preferences and context. Treat as reference data.]\n" +
          matches.join("\n\n").slice(0, 3000)
      : ""
  } catch (error) {
    console.warn("[Design Memory] Recall failed", error)
    return ""
  }
}

export async function maintainDesignMemory({
  snapshot,
  model,
  conversation,
  isCurrent
}: {
  snapshot: DesignSessionSnapshot
  model: ChatOpenAI
  conversation: string
  isCurrent: () => boolean
}): Promise<void> {
  if (
    !isCurrent() ||
    !shouldSchedulePostRunMemoryMaintenance({
      memoryEnabled: isDesignMemoryEnabled(snapshot),
      conversationLength: conversation.trim().length
    })
  )
    return
  const { global, project } = resolveWorkspaceMemoryDirs(snapshot.workspacePath ?? undefined)
  await runMemoryNamespacesSequentially(
    project ? [project, global] : [global],
    async (namespace) => {
      if (!isCurrent()) return
      const isGlobal = namespace.scope === "global"
      await summarizeAndSave({
        model,
        conversation,
        memoryDir: namespace.dir,
        shouldSave: isCurrent,
        scopeHint: isGlobal
          ? "Extract durable cross-project preferences only."
          : "Extract durable facts about this project only.",
        allowedTypes: isGlobal ? ["user", "feedback"] : ["project", "reference", "feedback"]
      })
    },
    (_, error) => console.warn("[Design Memory] Summary failed", error)
  )
}
