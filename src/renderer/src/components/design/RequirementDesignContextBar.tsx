import { useMemo, useRef, useState } from "react"
import { ArrowLeft, ChevronLeft, ChevronRight, FileText, Loader2, RefreshCw } from "lucide-react"

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { ActiveRequirementDesignEntry } from "./use-requirement-design-entry"
import {
  getRequirementDesignFilePaths,
  type RequirementDesignEntry
} from "@/lib/requirement-design-entry"
import {
  listRequirementDesignEntries,
  returnToRequirementConversation
} from "@/lib/requirement-design-entry"
import { openResourcePanelOverlay } from "@/lib/resource-panel-overlay-events"
import type { SessionMeta } from "./types"
import { getDesignSessionClient } from "./session-client"

function getRemoteDocumentUrl(filePath: string): string | undefined {
  try {
    const url = new URL(filePath)
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined
  } catch {
    return undefined
  }
}

export function RequirementDesignContextBar({
  entry,
  html,
  htmlId,
  canvas,
  artifactPath,
  artifactMetadata,
  onFlushDesign,
  disabledReason,
  onEntryChange,
  onOpenSession,
  sessions,
  showToast
}: {
  entry: ActiveRequirementDesignEntry
  html: string
  htmlId: string
  canvas?: boolean
  artifactPath?: string | null
  artifactMetadata?: Record<string, unknown> | null
  onFlushDesign?: () => Promise<void>
  disabledReason?: string
  onEntryChange: (entry: ActiveRequirementDesignEntry) => void
  onOpenSession: (sessionId: string) => void
  sessions: SessionMeta[]
  showToast: (message: string) => void
}): React.JSX.Element {
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const sessionListRef = useRef<HTMLDivElement>(null)
  const requirementName = entry.requirementName?.trim() || "未命名需求"
  const isRemote = entry.source === "remote"
  const remoteDocumentUrl = isRemote ? getRemoteDocumentUrl(entry.requirementFilePath) : undefined
  const isFullPrd = entry.scope === "full-prd"
  const designEntries = useMemo(
    () =>
      listRequirementDesignEntries(entry.requirementId, localStorage, entry.htmlId).filter(
        (designEntry) => (designEntry.scope === "full-prd") === isFullPrd
      ),
    [entry, isFullPrd]
  )
  const sessionStates = useMemo(
    () => new Map(sessions.map((session) => [session.id, session.generationState])),
    [sessions]
  )
  const completedCount = designEntries.filter((designEntry) => designEntry.htmlFile?.trim()).length
  const progress =
    designEntries.length > 0 ? Math.round((completedCount / designEntries.length) * 100) : 0
  const effectiveDisabledReason = saving ? "正在同步设计，请稍候" : disabledReason

  const previewButton = (filePath: string | undefined, title: string): React.JSX.Element => (
    <button
      type="button"
      disabled={!filePath || !entry.previewThreadId}
      onClick={() => {
        if (!filePath || !entry.previewThreadId) return
        openResourcePanelOverlay("preview", {
          filePreview: {
            threadId: entry.previewThreadId,
            filePath,
            workspacePathKind: "absolute"
          }
        })
      }}
      aria-label={`预览${title}`}
      title={filePath ? `在右侧预览${title}` : `暂无${title}文件`}
      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-40"
    >
      <FileText className="size-3" />
    </button>
  )

  const requirementPreviewButtons = (
    designEntry: RequirementDesignEntry
  ): React.JSX.Element[] => {
    const files = designEntry.requirementFiles?.length
      ? designEntry.requirementFiles
      : [
          {
            name: designEntry.scope === "full-prd" ? "完整 PRD" : "功能文件",
            filePath: designEntry.requirementFilePath
          }
        ]
    return files.filter(file => file.filePath).map((file, index) => (
      <span key={file.filePath} className="inline-flex items-center">
        {previewButton(
          file.filePath,
          files.length > 1
            ? `${file.name || `功能 ${index + 1}`}（${index + 1}/${files.length}）`
            : file.name
        )}
      </span>
    ))
  }

  const save = async (): Promise<void> => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      if (!canvas && !html.trim()) throw new Error("请先生成设计内容")
      if (!htmlId) throw new Error("设计会话尚未就绪")
      const client = getDesignSessionClient()
      const snapshot = client.get(htmlId)
      const sessionWorkspacePath = snapshot?.workspacePath
      if (!snapshot || !sessionWorkspacePath) throw new Error("请先选择设计工作目录")
      const assertWorkspace = () => {
        if (client.get(htmlId)?.workspaceRevision !== snapshot.workspaceRevision)
          throw new Error("设计工作目录已切换，请重试保存")
      }
      if (entry.preserveDesignWorkspace) {
        if (!entry.designPageKey || !entry.workspacePath) throw new Error("需求设计关联无效")
        await onFlushDesign?.()
        const status = await window.api.requirements.getDesignSourceStatus({ reqId: entry.requirementId })
        if (!status.success || !status.manifestHash) throw new Error(!status.success ? status.error : "需求文档尚未生成")
        const workspace = entry.workspacePath.replace(/\\/g, "/").replace(/\/+$/, "")
        const file = entry.requirementFilePath.replace(/\\/g, "/")
        const synced = await window.api.requirements.updateFunctionHtml({
          reqId: entry.requirementId,
          workspacePath: entry.workspacePath,
          requirementFilePath: file.startsWith(`${workspace}/`) ? file.slice(workspace.length + 1) : file,
          designPageKey: entry.designPageKey,
          expectedManifestHash: status.manifestHash
        })
        if (synced.code === "STALE_MANIFEST") throw new Error("需求文档已更新，请重新同步")
        if (!synced.success) throw new Error(synced.error || "同步需求数据失败")
        await onEntryChange({ ...entry, designWorkspacePath: sessionWorkspacePath, htmlFile: synced.htmlFile, bindingReady: true })
        showToast("设计页面已同步到需求")
        return
      }

      const artifactId = `${htmlId}_design-main`
      const artifactWorkspace = sessionWorkspacePath
      const workspaceGuard = { sessionId: htmlId, expectedWorkspaceRevision: snapshot.workspaceRevision ?? 0 }
      let result = !canvas && artifactPath
        ? await window.api.design.saveArtifactFile(
            artifactPath,
            html,
            artifactWorkspace,
            artifactMetadata ?? undefined,
            workspaceGuard
          )
        : !canvas ? await window.api.design.saveArtifact(
            artifactId,
            html,
            artifactWorkspace,
            artifactMetadata ?? undefined,
            workspaceGuard
          ) : null
      if (result && !result.success && artifactPath) {
        result = await window.api.design.saveArtifact(
          artifactId,
          html,
          artifactWorkspace,
          artifactMetadata ?? undefined,
          workspaceGuard
        )
      }
      const htmlFile = canvas
        ? await window.api.design.projectedCanvasFile(htmlId)
        : result?.filePath?.trim()
      if (!htmlFile || (!canvas && !result?.success)) throw new Error(result?.error || "保存设计文件失败")

      assertWorkspace()
      if (!canvas) {
        await window.api.design.storeHtml(artifactId, html)
        await client.patch(htmlId, { artifactPath: htmlFile })
      }
      assertWorkspace()
      if (entry.source !== "space" && !isRemote) {
        const requirementFilePaths = getRequirementDesignFilePaths(entry)
        const synced = await window.api.requirements.updateFunctionHtml({
          reqId: entry.requirementId,
          workspacePath: entry.workspacePath!,
          requirementFilePath: requirementFilePaths[0],
          requirementFilePaths,
          htmlFile,
          htmlId,
          fullPrd: entry.scope === "full-prd"
        })
        if (!synced.success) throw new Error(synced.error || "同步需求数据失败")
      }
      await onEntryChange({
        ...entry,
        designWorkspacePath: sessionWorkspacePath,
        htmlId,
        htmlFile,
        bindingReady: true
      })
      showToast(isRemote ? "原型已保存" : entry.scope === "full-prd" ? "整个需求原型已保存" : "功能原型已保存")
    } catch (error) {
      showToast(error instanceof Error ? error.message : "保存需求设计失败")
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <div className="relative z-10 flex h-16 shrink-0 items-center border-y border-slate-200 bg-slate-50 px-4 shadow-sm dark:border-border dark:bg-background-secondary">
      <div className="w-56 shrink-0 pr-4">
        <div className="flex items-center gap-1.5">
          <strong className="min-w-0 truncate text-xs font-semibold text-foreground" title={requirementName}>
            {requirementName}
          </strong>
          <span
            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-semibold ${
              isFullPrd
                ? "bg-violet-500/10 text-violet-700 dark:text-violet-300"
                : "bg-blue-500/10 text-blue-700 dark:text-blue-300"
            }`}
          >
            {isFullPrd ? "整个需求设计" : "功能设计"}
          </span>
          {remoteDocumentUrl && (
            <a
              href={remoteDocumentUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => {
                event.preventDefault()
                void window.electron.openExternal(remoteDocumentUrl).catch(() => {
                  showToast("打开需求文档失败")
                })
              }}
              aria-label="打开需求文档"
              title="打开需求文档"
              className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-primary/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <FileText className="size-3" />
            </a>
          )}
          {!isRemote && (isFullPrd ? entry.requirementFilePath : entry.requirementOverviewFilePath) &&
            previewButton(
              isFullPrd ? entry.requirementFilePath : entry.requirementOverviewFilePath,
              isFullPrd ? "完整 PRD" : "需求文件"
            )}
        </div>
        <div className="mt-1 flex w-full items-center text-[10px]">
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex w-full cursor-help items-center gap-2 font-medium text-muted-foreground">
                  <span>设计进度</span>
                  <span
                    role="progressbar"
                    aria-label="设计进度"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progress}
                    className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-background-interactive"
                  >
                    <span
                      className="block h-full rounded-full bg-primary transition-[width] duration-300"
                      style={{ width: `${progress}%` }}
                    />
                  </span>
                  <span className="tabular-nums text-foreground">{progress}%</span>
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="max-w-64">
                <p>
                  {isFullPrd
                    ? completedCount > 0
                      ? "整个需求原型已完成"
                      : "整个需求原型待完成"
                    : `已完成 ${completedCount}/${designEntries.length} 个功能模块`}
                </p>
                {isFullPrd ? (
                  <p>保存整个需求原型后即视为完成。</p>
                ) : (
                  <>
                    <p>计算方式：已同步模块数 ÷ 模块总数 × 100%</p>
                    <p>设计成功同步到需求后，该模块才计为完成。</p>
                  </>
                )}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>

      <div className="flex min-w-0 flex-1 items-center gap-1 border-l border-slate-200 pl-3 dark:border-border">
        <button
          type="button"
          onClick={() => sessionListRef.current?.scrollBy({ left: -260, behavior: "smooth" })}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background-elevated hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 dark:hover:bg-background-interactive"
          aria-label="查看前面的设计会话"
        >
          <ChevronLeft className="size-3.5" />
        </button>
        <div ref={sessionListRef} className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto rounded-lg bg-slate-100/80 p-1 dark:bg-background-interactive/60">
          {designEntries.map((designEntry) => {
            const active = designEntry.htmlId === entry.htmlId
            const completed = Boolean(designEntry.htmlFile?.trim())
            const generationState = sessionStates.get(designEntry.htmlId)
            const generating =
              generationState === "generating" ||
              generationState === "asking" ||
              generationState === "questions_ready" ||
              generationState === "waiting_approval"
            const statusLabel = completed
              ? "已完成"
              : generating
                ? "生成中"
                : generationState === "done"
                  ? "待同步"
                  : "待设计"
            return (
              <div
                key={designEntry.htmlId}
                className={`flex h-8 max-w-80 shrink-0 items-center rounded-md border bg-background-elevated transition-colors dark:bg-background-elevated ${
                  active ? "border-primary/60 ring-1 ring-primary/20" : "border-slate-200 hover:border-primary/40 dark:border-border"
                }`}
              >
                <button
                  type="button"
                  onClick={() => onOpenSession(designEntry.htmlId)}
                  aria-current={active ? "page" : undefined}
                  className="flex min-w-0 items-center gap-1.5 rounded-l-md pl-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                  title={designEntry.functionName || "未命名功能"}
                >
                  <span className="relative flex size-2 shrink-0">
                    {generating ? (
                      <span className="absolute inline-flex size-full animate-ping rounded-full bg-orange-400 opacity-60" />
                    ) : null}
                    <span
                      className={`relative inline-flex size-2 rounded-full ${
                        completed
                          ? "bg-emerald-500"
                          : generating
                            ? "animate-pulse bg-orange-500"
                            : "bg-muted-foreground"
                      }`}
                    />
                  </span>
                  <span className="truncate text-[11px] font-medium text-foreground">
                    {designEntry.functionName || "未命名功能"}
                  </span>
                </button>
                <span className="ml-1.5 flex shrink-0 items-center gap-1 pr-2">
                  {isRemote ? null : requirementPreviewButtons(designEntry)}
                  <span
                    className={`text-[10px] font-medium ${
                      completed || generating ? "text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {statusLabel}
                  </span>
                </span>
              </div>
            )
          })}
        </div>
        <button
          type="button"
          onClick={() => sessionListRef.current?.scrollBy({ left: 260, behavior: "smooth" })}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background-elevated hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 dark:hover:bg-background-interactive"
          aria-label="查看更多设计会话"
        >
          <ChevronRight className="size-3.5" />
        </button>
      </div>

      <div className="ml-3 flex shrink-0 items-center gap-2 border-l border-slate-200 pl-3 dark:border-border">
        {!entry.noSyncToRequirement && <TooltipProvider delayDuration={200}>
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                tabIndex={effectiveDisabledReason ? 0 : -1}
                className={
                  effectiveDisabledReason ? "inline-flex cursor-not-allowed" : "inline-flex"
                }
              >
                <button
                  type="button"
                  disabled={Boolean(effectiveDisabledReason)}
                  onClick={() => void save()}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 text-[11px] font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:pointer-events-none disabled:opacity-55"
                >
                  {saving ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3" />
                  )}
                  {saving ? "保存中..." : isRemote ? "保存原型" : "同步到需求"}
                </button>
              </span>
            </TooltipTrigger>
            {effectiveDisabledReason ? (
              <TooltipContent side="bottom">{effectiveDisabledReason}</TooltipContent>
            ) : null}
          </Tooltip>
        </TooltipProvider>}
        <button
          type="button"
          onClick={() => returnToRequirementConversation(entry.requirementId)}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-slate-200 bg-background-elevated px-3 text-[11px] font-medium text-foreground transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 dark:border-border dark:bg-background-elevated dark:hover:bg-background-interactive"
        >
          <ArrowLeft className="size-3" />
          {isRemote ? "返回需求列表" : "返回需求"}
        </button>
      </div>
    </div>
  )
}
