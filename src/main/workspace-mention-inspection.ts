import { randomUUID } from "node:crypto"
import { getWorkspaceFilePreviewClient } from "./workspace-file-preview/client"

function plainTextSource(content: string) {
  const offset = content.search(/\S/)
  return { firstAuthorOffset: offset < 0 ? null : offset }
}

export async function readRetainedWorkspaceText(
  threadId: string, root: string, path: string, budget: number, signal: AbortSignal
): Promise<{ content: string; textSource: { firstAuthorOffset: number | null }; mimeType: string; truncated: boolean }> {
  const client = getWorkspaceFilePreviewClient()
  const key = `bot-workspace-attachment:${randomUUID()}`
  const source = { threadId, filePath: path, workspacePathKind: "absolute" as const }
  const cancel = () => client.cancelLatest(key)
  let content = "", offset = 0
  signal.addEventListener("abort", cancel, { once: true })
  try {
    for (let i = 0; i < 64; i++) {
      signal.throwIfAborted()
      const { result } = await client.readText(source, root, offset, key)
      signal.throwIfAborted()
      const remaining = budget - content.length
      const splitPair = remaining > 0 && /[\uD800-\uDBFF]/.test(result.content[remaining - 1]) &&
        /[\uDC00-\uDFFF]/.test(result.content[remaining])
      content += result.content.slice(0, splitPair ? remaining - 1 : remaining)
      if (splitPair || !result.hasMore || content.length >= budget)
        return { content, textSource: plainTextSource(content), mimeType: "text/plain", truncated: result.hasMore || result.content.length > remaining }
      if (result.nextOffset === null || result.nextOffset <= offset) throw new Error("无法读取原文件的保存版本。")
      offset = result.nextOffset
    }
    return { content, textSource: plainTextSource(content), mimeType: "text/plain", truncated: true }
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}
