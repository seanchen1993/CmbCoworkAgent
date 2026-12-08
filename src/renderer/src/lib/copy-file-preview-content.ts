import type { WorkspaceFilePreviewSource } from "../../../shared/workspace-file-preview"

export async function copyFilePreviewContent(threadId: string, source: WorkspaceFilePreviewSource): Promise<void> {
  const requestToken =
    globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const lane = `right-panel-copy:${threadId}`
  const chunks: string[] = []
  let totalBytes = 0
  let offset = 0
  let complete = false
  try {
    for (let pageCount = 0; pageCount < 64; pageCount += 1) {
      const page = await window.api.workspace.readFilePreview({ source, offset, lane, requestToken })
      if (!page.success) throw new Error(page.error || "复制失败，请重试")
      totalBytes += page.contentBytes
      if (totalBytes > 1024 * 1024) throw new Error("文件超过 1MiB，无法一次复制全部内容")
      chunks.push(page.content)
      if (!page.hasMore || page.nextOffset === null) {
        complete = true
        break
      }
      if (page.nextOffset <= offset) throw new Error("文件分页游标未推进")
      offset = page.nextOffset
    }
    if (!complete) throw new Error("文件行数过多，超过复制分页上限")
    await navigator.clipboard.writeText(chunks.join(""))
  } finally {
    void window.api.workspace.cancelFilePreview({ lanePrefix: lane, requestToken })
  }
}
