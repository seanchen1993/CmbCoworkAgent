import { useEffect } from "react"
import { readStoredRequirementPersona } from "@/components/requirement/requirement-persona"

import {
  getRequirementDesignFilePaths,
  isWorkspaceOnlyRequirementDesign,
  storeRequirementDesignEntries,
  type RequirementDesignEntry
} from "@/lib/requirement-design-entry"
import { getDesignSessionClient } from "./session-client"
import { canUseCanvasAttachments } from "./can-use-canvas-attachments"
import type { FileAttachment, SessionMeta } from "./types"
import {
  setRequirementNavigation,
  useRequirementProductStore
} from "@/lib/requirement-product-store"

export type ActiveRequirementDesignEntry = RequirementDesignEntry & {
  htmlFile?: string
  bindingReady: boolean
}

const REQUIREMENT_ATTACHMENT_MAX_CHARS = 24_000

type CreateRequirementSession = (
  meta?: Partial<SessionMeta>,
  options?: {
    designSystemId?: string | null
    initialInputValue?: string
    initialAttachedFiles?: FileAttachment[]
    outputMode?: "html" | "vector"
    workspacePath?: string
  }
) => string

// 将功能 PRD 转换为设计模式原有的附件结构，复用既有附件展示与上下文同步流程。
async function readRequirementAttachment(
  filePath: string,
  defaultDirectoryPath?: string
): Promise<FileAttachment> {
  let result = await window.api.file.readText(filePath)
  if (!result.success && result.errorCode === "ACCESS_DENIED") {
    const reauth = await window.api.file.reauthorizePath({
      targetPath: filePath,
      kind: "directory",
      defaultPath: defaultDirectoryPath
    })
    if (reauth.canceled) {
      throw new Error("已取消目录授权，暂时无法读取需求文档")
    }
    if (!reauth.success) {
      throw new Error(reauth.error || "重新授权需求目录失败")
    }
    result = await window.api.file.readText(filePath)
  }
  if (!result.success || result.content == null) {
    throw new Error(result.error || "读取需求文档失败")
  }
  const content = result.content.slice(0, REQUIREMENT_ATTACHMENT_MAX_CHARS)
  return {
    filename: result.filename || filePath.split(/[\\/]/).pop() || "需求文档",
    filePath,
    content,
    mimeType: "text/markdown",
    size: new TextEncoder().encode(result.content).byteLength,
    truncated: result.content.length > REQUIREMENT_ATTACHMENT_MAX_CHARS
  }
}

async function readRequirementAttachmentsSequentially(
  filePaths: readonly string[],
  defaultDirectoryPath?: string
): Promise<FileAttachment[]> {
  const attachments: FileAttachment[] = []
  for (const filePath of filePaths) {
    attachments.push(await readRequirementAttachment(filePath, defaultDirectoryPath))
  }
  return attachments
}

function createSpaceRequirementAttachment(entry: RequirementDesignEntry): FileAttachment {
  const content = entry.requirementContent?.trim() || ""
  if (!content) throw new Error("需求文档内容为空，无法开始设计")
  const clipped = content.slice(0, REQUIREMENT_ATTACHMENT_MAX_CHARS)
  return {
    filename: `${entry.requirementName?.trim() || "需求"}-需求文档.md`,
    filePath: entry.requirementFilePath,
    content: clipped,
    mimeType: "text/markdown",
    size: new TextEncoder().encode(content).byteLength,
    truncated: content.length > REQUIREMENT_ATTACHMENT_MAX_CHARS
  }
}

export function useRequirementDesignEntry({
  sessionReady,
  createSession,
  openSession,
  setWorkspacePath,
  onEntryChange,
  showToast
}: {
  sessionReady: boolean
  createSession: CreateRequirementSession
  openSession: (id: string) => Promise<boolean>
  setWorkspacePath: (path: string) => void
  onEntryChange: (entry: ActiveRequirementDesignEntry | null) => void
  showToast: (message: string) => void
}): void {
  const navigation = useRequirementProductStore((state) => state.navigation)
  // 首次进入时创建会话并立即回写 htmlId；已有会话丢失时不做 HTML 恢复。
  useEffect(() => {
    if (!sessionReady) return
    if (navigation?.target !== "design") return
    const entries = navigation.entries
    setRequirementNavigation(null)
    if (entries.length === 0) {
      if (navigation.sessionId) {
        void openSession(navigation.sessionId).catch((error) =>
          showToast(error instanceof Error ? error.message : "打开设计会话失败")
        )
      }
      return
    }
    void (async () => {
      const readyEntries: ActiveRequirementDesignEntry[] = []
      try {
        if (
          entries.length === 0 ||
          entries.some(
            (entry) =>
              !entry.requirementId ||
              (!entry.requirementFilePath && !isWorkspaceOnlyRequirementDesign(entry)) ||
              (entry.source !== "space" && !entry.workspacePath)
          )
        ) {
          throw new Error("需求设计入口无效")
        }
        const firstEntry = entries[0]
        onEntryChange({ ...firstEntry, bindingReady: false })
        if (firstEntry.workspacePath && !firstEntry.preserveDesignWorkspace) setWorkspacePath(firstEntry.workspacePath)
        const client = getDesignSessionClient()
        for (const entry of entries) {
          let readyEntry: ActiveRequirementDesignEntry
          let reuseExisting = false
          if (entry.htmlId) {
            try {
              await client.open(entry.htmlId, true)
              reuseExisting = true
            } catch (error) {
              if (!(error instanceof Error) || !error.message.includes("设计会话不存在"))
                throw error
              client.close(entry.htmlId)
            }
          }
          if (!reuseExisting) {
            if (entry.preserveDesignWorkspace) throw new Error("来源设计已缺失，可返回需求查看已同步快照")
            const requirementAttachments =
              entry.source === "space"
                ? [createSpaceRequirementAttachment(entry)]
                : await readRequirementAttachmentsSequentially(
                    getRequirementDesignFilePaths(entry),
                    entry.workspacePath
                  )
            const prefersCanvas = readStoredRequirementPersona() === "design"
            const useCanvas = prefersCanvas && canUseCanvasAttachments(requirementAttachments)
            if (prefersCanvas && !useCanvas)
              showToast("需求附件超出画布限制，已切换到 HTML 模式")
            const sessionId = createSession(
              { title: entry.functionName?.trim() || "需求原型" },
              {
                designSystemId: entry.designSystemId ?? null,
                initialInputValue: entry.prompt,
                initialAttachedFiles: requirementAttachments,
                outputMode: useCanvas ? "vector" : "html",
                // 空字符串用于阻止 DesignView 回退到其他会话或全局工作区。
                workspacePath: entry.workspacePath || ""
              }
            )
            await client.waitUntilReady(sessionId)
            readyEntry = { ...entry, htmlId: sessionId, bindingReady: true }
            if (entry.source !== "space" && !isWorkspaceOnlyRequirementDesign(entry)) {
              const requirementFilePaths = getRequirementDesignFilePaths(entry)
              const updated = await window.api.requirements.updateFunctionHtml({
                reqId: entry.requirementId,
                workspacePath: entry.workspacePath!,
                requirementFilePath: requirementFilePaths[0],
                requirementFilePaths,
                htmlId: sessionId,
                fullPrd: entry.scope === "full-prd"
              })
              if (!updated.success) throw new Error(updated.error || "同步设计会话失败")
            }
          } else {
            if (
              !entry.preserveDesignWorkspace && entry.workspacePath &&
              client.get(entry.htmlId)?.workspacePath !== entry.workspacePath
            ) {
              await client.setWorkspace(entry.htmlId, entry.workspacePath)
            }
            // 继续已有设计时保留用户当前的草稿状态。需求附件只在首次创建会话时注入；
            // 若用户已经发送或移除了附件，重新进入设计模式不应把它加回来。
            if (entry.preserveDesignWorkspace && entry.variationId !== undefined) {
              await client.patch(entry.htmlId, { activeVariationId: entry.variationId, rightTab: "design" })
            }
            readyEntry = {
              ...entry, bindingReady: true,
              ...(entry.preserveDesignWorkspace && { designWorkspacePath: client.get(entry.htmlId)?.workspacePath ?? undefined })
            }
          }
          readyEntries.push(readyEntry)
        }
        const activeEntry = readyEntries[0]
        storeRequirementDesignEntries(readyEntries.slice(1))
        if (!(await openSession(activeEntry.htmlId))) return
        onEntryChange(activeEntry)
      } catch (error) {
        storeRequirementDesignEntries(readyEntries)
        onEntryChange(null)
        showToast(error instanceof Error ? error.message : "打开需求设计失败")
      }
    })()
  }, [createSession, navigation, onEntryChange, openSession, sessionReady, setWorkspacePath, showToast])
}
