import { useEffect, useRef } from "react"
import { readStoredRequirementPersona } from "@/components/requirement/requirement-persona"
import { readRequirementWorkspaceTextFile } from "@/lib/requirement-workspace-text"
import { MAX_DESIGN_ATTACHMENT_CHARS, MAX_DESIGN_FILE_BYTES } from "../../../../shared/file-attachment"

import {
  getRequirementDesignFilePaths,
  isWorkspaceOnlyRequirementDesign,
  storeRequirementDesignEntries,
  updateRequirementDesignWorkspace,
  type RequirementDesignEntry
} from "@/lib/requirement-design-entry"
import type { DesignRequirementWorkspace, DesignSessionSnapshot } from "../../../../shared/managed-design-session"
import { guardDesignNavigation } from "./use-design-workspace-controller"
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

type CreateRequirementSession = (
  meta?: Partial<SessionMeta>,
  options?: {
    groupId?: string | null
    designSystemId?: string | null
    initialInputValue?: string
    initialAttachedFiles?: FileAttachment[]
    outputMode?: "html" | "vector"
    canvasPlanningProfile?: "default" | "requirement-prototype"
    requirementWorkspace?: DesignRequirementWorkspace
    telemetryContext?: {
      entrySurface?: string
      requirementId?: string
      requirementAttribution?: "local_requirement" | "requirement_space" | "independent"
    }
    activate?: boolean
  }
) => Promise<DesignSessionSnapshot>

async function readRequirementDocument(
  filePath: string,
  entry: RequirementDesignEntry
): Promise<{ filename?: string; content: string; size?: number; truncated?: boolean }> {
  // 默认设计目录位于应用数据区。和需求预览一样，使用原需求会话读取其 PRD。
  const root = entry.workspacePath?.replaceAll("\\", "/").replace(/\/+$/, "")
  const file = filePath.replaceAll("\\", "/")
  if (entry.previewThreadId && root && file.startsWith(root + "/prd/") && !file.split("/").includes("..")) {
    const preview = await readRequirementWorkspaceTextFile(entry.previewThreadId, filePath, {
      lanePrefix: "requirement-design", workspacePathKind: "absolute"
    })
    if (preview.success && preview.content !== undefined) {
      if (preview.size !== undefined && preview.size > MAX_DESIGN_FILE_BYTES)
        throw new Error("文件超过 5 MB 限制")
      return { content: preview.content, size: preview.size, truncated: preview.truncated }
    }
  }
  let result = await window.api.file.readText(filePath)
  if (!result.success && result.errorCode === "ACCESS_DENIED") {
    const reauth = await window.api.file.reauthorizePath({
      targetPath: filePath,
      kind: "directory",
      defaultPath: entry.workspacePath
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
  return { filename: result.filename, content: result.content }
}

async function readRequirementAttachment(
  filePath: string,
  entry: RequirementDesignEntry
): Promise<FileAttachment> {
  const result = await readRequirementDocument(filePath, entry)
  return {
    filename: result.filename || filePath.split(/[\\/]/).pop() || "需求文档",
    filePath,
    content: result.content.slice(0, MAX_DESIGN_ATTACHMENT_CHARS),
    mimeType: "text/markdown",
    size: result.size ?? new TextEncoder().encode(result.content).byteLength,
    truncated: Boolean(result.truncated) || result.content.length > MAX_DESIGN_ATTACHMENT_CHARS
  }
}

async function readRequirementAttachmentsSequentially(
  entry: RequirementDesignEntry
): Promise<FileAttachment[]> {
  const attachments: FileAttachment[] = []
  for (const filePath of getRequirementDesignFilePaths(entry)) {
    attachments.push(await readRequirementAttachment(filePath, entry))
  }
  return attachments
}

function createSpaceRequirementAttachment(entry: RequirementDesignEntry): FileAttachment {
  const content = entry.requirementContent?.trim() || ""
  if (!content) throw new Error("需求文档内容为空，无法开始设计")
  const clipped = content.slice(0, MAX_DESIGN_ATTACHMENT_CHARS)
  return {
    filename: `${entry.requirementName?.trim() || "需求"}-需求文档.md`,
    filePath: entry.requirementFilePath,
    content: clipped,
    mimeType: "text/markdown",
    size: new TextEncoder().encode(content).byteLength,
    truncated: content.length > MAX_DESIGN_ATTACHMENT_CHARS
  }
}

export type RequirementWorkspacePrompt = {
  title: string
  current: string | null
  destination: string
}

function requirementWorkspaceForEntry(entry: RequirementDesignEntry): DesignRequirementWorkspace {
  if (entry.source === "space") {
    return { source: "space", requirementId: entry.requirementId, title: entry.requirementName ?? "需求",
      workspacePath: entry.workspacePath }
  }
  if (entry.source === "remote") {
    const featureId = entry.requirementId.replace(/^remote:/, "")
    const linkedRequirementIds = Object.entries(useRequirementProductStore.getState().relations.requirements)
      .filter(([, relation]) => relation.remoteFeatureId === featureId).map(([id]) => id)
    return { source: "remote", linkedRequirementIds }
  }
  if (!entry.workspacePath) throw new Error("需求工作目录缺失")
  return { source: "local", requirementId: entry.requirementId, workspacePath: entry.workspacePath }
}

function workspaceArtifact(snapshot: DesignSessionSnapshot): string | null {
  return snapshot.state.canvas && snapshot.workspacePath
    ? `${snapshot.workspacePath}/.cmb-design/${snapshot.id}/canvas.json`
    : snapshot.state.artifactPath
}

export function useRequirementDesignEntry({
  sessionReady,
  createSession,
  openSession,
  onEntryChange,
  showToast,
  decideWorkspace
}: {
  sessionReady: boolean
  createSession: CreateRequirementSession
  openSession: (id: string, isCurrent?: () => boolean) => Promise<boolean>
  onEntryChange: (entry: ActiveRequirementDesignEntry | null) => void | Promise<void>
  showToast: (message: string) => void
  decideWorkspace: (prompt: RequirementWorkspacePrompt) => Promise<"move" | "keep" | "cancel">
}): void {
  const navigation = useRequirementProductStore((state) => state.navigation)
  const navigationVersion = useRef(0)
  useEffect(() => () => { navigationVersion.current++ }, [])
  // 首次进入时创建会话并立即回写 htmlId；已有会话丢失时不做 HTML 恢复。
  useEffect(() => {
    if (!sessionReady) return
    if (navigation?.target !== "design") return
    const entries = navigation.entries
    const version = ++navigationVersion.current
    const isCurrent = () => version === navigationVersion.current
    const client = getDesignSessionClient()

    async function prepareExisting(snapshot: DesignSessionSnapshot, requirementWorkspace: DesignRequirementWorkspace) {
      const request = { id: snapshot.id, requirementWorkspace, expectedWorkspaceRevision: snapshot.workspaceRevision ?? 0 }
      let result = await client.useRequirementWorkspace(request)
      if (!isCurrent()) return null
      if (result.status === "confirmation-required") {
        const decision = await decideWorkspace({
          title: snapshot.meta.title, current: snapshot.workspacePath, destination: result.destination
        })
        if (!isCurrent() || decision === "cancel") return null
        if (decision === "keep") return { snapshot }
        result = await client.useRequirementWorkspace({
          ...request, confirmation: { destination: result.destination, seq: result.seq }
        })
      }
      if (!isCurrent()) return null
      if (result.status === "confirmation-required") throw new Error("设计已更新，请重新打开设计")
      if (result.status === "running") showToast("设计正在运行，已保留当前工作目录")
      const next = result.snapshot
      const before = workspaceArtifact(snapshot)
      const after = workspaceArtifact(next)
      const artifact = before && after && before !== after ? { before, after } : undefined
      if (next.workspacePath && next.workspacePath !== snapshot.workspacePath)
        await updateRequirementDesignWorkspace(snapshot.id, next.workspacePath, artifact)
      return { snapshot: next, artifact }
    }
    void (async () => {
      const readyEntries: ActiveRequirementDesignEntry[] = []
      try {
        const pending = () => isCurrent() && useRequirementProductStore.getState().navigation === navigation
        if (!await guardDesignNavigation(() => setRequirementNavigation(null), pending)) return
        if (!isCurrent()) return
        if (!entries.length) {
          const { sessionId, requirementWorkspace } = navigation
          if (!sessionId) return
          if (requirementWorkspace) {
            const existing = await client.open(sessionId, true, { preserveWorkspace: true })
            if (!isCurrent() || !(await prepareExisting(existing, requirementWorkspace))) return
          }
          if (isCurrent()) await openSession(sessionId, isCurrent)
          return
        }
        if (
          entries.some(
            (entry) =>
              !entry.requirementId ||
              (!entry.requirementFilePath && !isWorkspaceOnlyRequirementDesign(entry)) ||
              (entry.source !== "space" && entry.source !== "remote" && !entry.workspacePath)
          )
        ) {
          throw new Error("需求设计入口无效")
        }
        const firstEntry = entries[0]
        await onEntryChange({ ...firstEntry, bindingReady: false })
        for (const entry of entries) {
          if (!isCurrent()) break
          let readyEntry: ActiveRequirementDesignEntry
          let existing: DesignSessionSnapshot | undefined
          if (entry.htmlId) {
            try {
              existing = await client.open(entry.htmlId, true, { preserveWorkspace: true })
            } catch (error) {
              if (!(error instanceof Error) || !error.message.includes("设计会话不存在"))
                throw error
              client.close(entry.htmlId)
            }
          }
          const requirementWorkspace = entry.preserveDesignWorkspace ? undefined : requirementWorkspaceForEntry(entry)
          if (!existing) {
            if (entry.preserveDesignWorkspace) throw new Error("来源设计已缺失，可返回需求查看已同步快照")
            const requirementAttachments =
              entry.source === "space"
                ? [createSpaceRequirementAttachment(entry)]
                : await readRequirementAttachmentsSequentially(entry)
            const prefersCanvas = readStoredRequirementPersona() === "design"
            const useCanvas = prefersCanvas && canUseCanvasAttachments(requirementAttachments)
            if (prefersCanvas && !useCanvas)
              showToast("需求附件超出画布限制，已切换到 HTML 模式")
            const snapshot = await createSession(
              { title: entry.functionName?.trim() || "需求原型" },
              {
                groupId: navigation.groupId ?? null,
                designSystemId: entry.designSystemId ?? null,
                initialInputValue: entry.prompt,
                initialAttachedFiles: requirementAttachments,
                outputMode: useCanvas ? "vector" : "html",
                canvasPlanningProfile: useCanvas ? "requirement-prototype" : undefined,
                requirementWorkspace,
                telemetryContext: {
                  entrySurface: entry.source === "space" ? "requirement_space" : "local_requirement",
                  requirementId: entry.requirementId,
                  requirementAttribution: entry.source === "space" ? "requirement_space" : "local_requirement"
                },
                activate: false
              }
            )
            const sessionId = snapshot.id
            await client.waitUntilReady(sessionId)
            readyEntry = { ...entry, htmlId: sessionId, designWorkspacePath: snapshot.workspacePath ?? undefined, bindingReady: true }
            if (entry.source !== "space" && entry.source !== "remote" && !isWorkspaceOnlyRequirementDesign(entry) && !entry.noSyncToRequirement) {
              const requirementFilePaths = getRequirementDesignFilePaths(entry)
              const updated = await window.api.requirements.updateFunctionHtml({
                reqId: entry.requirementId,
                workspacePath: entry.workspacePath!,
                requirementFilePath: requirementFilePaths[0],
                requirementFilePaths,
                htmlId: sessionId,
                fullPrd: entry.scope === "full-prd"
              })
              if (!updated.success) {
                await client.remove(sessionId).catch(console.error)
                throw new Error(updated.error || "同步设计会话失败")
              }
            }
          } else {
            // 继续已有设计时保留用户当前的草稿状态。需求附件只在首次创建会话时注入；
            // 若用户已经发送或移除了附件，重新进入设计模式不应把它加回来。
            const prepared = requirementWorkspace ? await prepareExisting(existing, requirementWorkspace) : { snapshot: existing }
            if (!prepared || !isCurrent()) break
            if (entry.preserveDesignWorkspace && entry.variationId !== undefined) {
              await client.patch(entry.htmlId, { activeVariationId: entry.variationId, rightTab: "design" })
            }
            const { artifact } = prepared
            readyEntry = {
              ...entry, bindingReady: true,
              designWorkspacePath: prepared.snapshot.workspacePath ?? undefined,
              htmlFile: artifact && entry.htmlFile?.replaceAll("\\", "/") === artifact.before.replaceAll("\\", "/")
                ? artifact.after : entry.htmlFile
            }
          }
          readyEntries.push(readyEntry)
        }
        const activeEntry = readyEntries[0]
        if (!isCurrent() || readyEntries.length !== entries.length) {
          await storeRequirementDesignEntries(readyEntries.filter((entry) => !entry.preserveDesignWorkspace))
          if (isCurrent()) await onEntryChange(null)
          return
        }
        await storeRequirementDesignEntries(readyEntries.slice(1).filter((entry) => !entry.preserveDesignWorkspace))
        await onEntryChange(activeEntry)
        if (isCurrent()) await openSession(activeEntry.htmlId, isCurrent)
      } catch (error) {
        await storeRequirementDesignEntries(readyEntries.filter((entry) => !entry.preserveDesignWorkspace)).catch(console.error)
        if (isCurrent()) {
          await onEntryChange(null)
          showToast(error instanceof Error ? error.message : "打开需求设计失败")
        }
      }
    })()
  }, [createSession, decideWorkspace, navigation, onEntryChange, openSession, sessionReady, showToast])
}
