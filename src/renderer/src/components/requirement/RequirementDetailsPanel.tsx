import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import {
  AlertTriangle,
  Brain,
  ChevronRight,
  Eye,
  FileCheck2,
  FileText,
  Link,
  Loader2,
  PanelRightClose,
  RotateCcw,
  Send,
  Trash2,
  WandSparkles
} from "lucide-react"
import { SubagentStreamPanel } from "@/components/chat/SubagentStreamPanel"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { HtmlThumbnailPreview } from "@/components/ui/html-thumbnail-preview"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { readRequirementWorkspaceTextFile } from "@/lib/requirement-workspace-text"
import type { RequirementDesignEntry } from "@/lib/requirement-design-entry"
import { cn } from "@/lib/utils"
import { useAppStore } from "@/lib/store"
import {
  destroyOpenBrowserResourcePanel,
  openResourcePanelOverlay
} from "@/lib/resource-panel-overlay-events"
import {
  findRequirementDevelopmentThreads,
  normalizeRequirementPrdFilePath
} from "@/lib/requirement-development"
import type {
  NeedDesignChoice,
  RequirementPrdManifest,
  RequirementRecord
} from "./requirement-data"
import { getRequirementPrototypeFunctionKey, isRequirementSpacePublished } from "./requirement-data"
import {
  RequirementFunctionCard,
  RequirementPrototypeAction,
  RequirementPrototypeMenu
} from "./RequirementFunctionCard"
import { RequirementFunctionWorkspace } from "./RequirementFunctionWorkspace"
import { RequirementPrdSummaryCard } from "./RequirementPrdSummaryCard"
import { RequirementStatusTags } from "./RequirementStatusTags"
import { RequirementDevelopmentActions } from "./RequirementDevelopmentActions"
import { REQUIREMENT_ACTION_HINTS, RequirementActionButton } from "./RequirementActionButton"
import { REQUIREMENT_SPACE_LIST_EVENT } from "./requirement-navigation"
import { BatchPrototypeDesignDialog } from "./BatchPrototypeDesignDialog"

function normalizeClickableRequirementUrl(value: string): string {
  return value.trim().replace(/[。！？，；、]+$/u, "")
}

export type RequirementPreviewTab = "expert-process" | "source" | "prd"
export type RequirementPrototypeStatus = {
  functionInfo: RequirementPrdManifest["functions"][number]
  prototypePath: string
  generated: boolean
  skipped: boolean
  complete: boolean
  choiceMade: boolean
}

type RequirementDetailsPanelProps = {
  requirement: RequirementRecord
  manifest: RequirementPrdManifest | null
  prototypeStatuses: RequirementPrototypeStatus[]
  previewTab: RequirementPreviewTab
  collapsed: boolean
  threadId: string | null
  workspacePath: string
  sourcePreview: string
  sourcePreviewLoading: boolean
  sourcePreviewError: string | null
  sourceDocumentFiles: Array<{ path: string; size?: number }>
  manifestLoading: boolean
  manifestError: string | null
  statusRefreshing: boolean
  conversationLoading: boolean
  tokenSaving: boolean
  publishRequestQueued: boolean
  prdGenerationCompleted: boolean
  prototypeCompleted: boolean
  fullPrdDesignEntry: RequirementDesignEntry | null
  requirementSpacePublished: boolean
  allPrototypeFunctionsCompleted: boolean
  completedPrototypeCount: number
  generatedPrototypeCount: number
  skippedPrototypeCount: number
  prdPreviewReloadToken: number
  showExpertProcess: boolean
  onPreviewTabChange: (tab: RequirementPreviewTab) => void
  onFunctionWorkspaceChange: (open: boolean) => void
  onFocusExpertProcess: () => void
  onRefreshStatus: () => void | Promise<void>
  onCollapse: () => void
  onReloadSource: () => void | Promise<void>
  onReloadManifest: () => void | Promise<unknown>
  onOpenWorkspaceFilePreview: (filePath: string) => void
  onRevealRequirementFile: (filePath: string) => void
  onRequestPrototypeDesign: (functionInfo: RequirementPrdManifest["functions"][number]) => void
  onStartBatchPrototypeDesign: (
    functionInfos: RequirementPrdManifest["functions"],
    mode: "functions" | "grouped" | "full-prd",
    groupedFunctionGroups?: string[][]
  ) => void | Promise<void>
  onClearPrototypeDesign: () => void | Promise<void>
  onClearPrototypeFunction: (
    functionInfo: RequirementPrdManifest["functions"][number]
  ) => void | Promise<void>
  onUpdatePrototypeFunctionDesign: (
    functionInfo: RequirementPrdManifest["functions"][number],
    needDesign: NeedDesignChoice
  ) => void
  onPublishToRequirementSpace: () => void
  onStartDevelopment: () => void | Promise<void>
  onContinueDevelopment: (threadId: string) => void | Promise<void>
  onResetDevelopment: () => void | Promise<void>
}

function getDisplayFileName(filePath: string): string {
  return filePath.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? filePath
}

function isImageFile(filePath: string): boolean {
  return /\.(?:avif|bmp|gif|heic|heif|jpe?g|png|svg|webp)$/i.test(getDisplayFileName(filePath))
}

function RequirementSourceFilesBox({
  title,
  badge,
  emptyText,
  files,
  urls = [],
  tagImageFiles = false,
  onOpen
}: {
  title: string
  badge: string
  emptyText: string
  files: Array<{ path: string; size?: number }>
  urls?: string[]
  tagImageFiles?: boolean
  onOpen: (filePath: string) => void
}): React.JSX.Element {
  return (
    <section className="rounded-xl border border-border/80 bg-background-elevated p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-foreground">
          {title}（{files.length + urls.length}）
        </h3>
        <span className="text-[11px] text-muted-foreground">{badge}</span>
      </div>
      {files.length > 0 || urls.length > 0 ? (
        <div className="space-y-2">
          {files.map((file) => (
            <button
              key={file.path}
              type="button"
              onClick={() => onOpen(file.path)}
              className="flex w-full items-center gap-3 rounded-lg border border-border/70 bg-background-elevated px-3 py-2.5 text-left transition-colors hover:border-primary/35 hover:bg-primary/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/35"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                <FileText className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 truncate text-sm font-medium text-foreground">
                    {getDisplayFileName(file.path)}
                  </span>
                  {tagImageFiles && isImageFile(file.path) ? (
                    <span className="shrink-0 rounded-full border border-violet-500/30 bg-violet-500/10 px-2 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                      需多模态模型识别
                    </span>
                  ) : null}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {file.size ? `${Math.ceil(file.size / 1024)} KB` : badge}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </button>
          ))}
          {urls.map((url) => (
            <button
              key={url}
              type="button"
              onClick={() => openResourcePanelOverlay("browser", { browserUrl: url })}
              className="flex w-full items-center gap-3 rounded-lg border border-border/70 bg-background-elevated px-3 py-2.5 text-left transition-colors hover:border-primary/35 hover:bg-primary/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/35"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                <Link className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">{url}</span>
                <span className="text-[11px] text-muted-foreground">线上背景资料</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </div>
      ) : (
        <p className="rounded-lg bg-muted/35 px-3 py-4 text-center text-sm text-muted-foreground">
          {emptyText}
        </p>
      )}
    </section>
  )
}

function PrototypeHtmlPreview({
  threadId,
  filePath,
  reloadToken,
  workspacePath,
  fit = "thumbnail"
}: {
  threadId: string
  filePath: string
  reloadToken: number
  workspacePath: string
  fit?: "thumbnail" | "fill"
}): React.JSX.Element {
  const previewKey = `${threadId}:${filePath}:${reloadToken}`
  const [preview, setPreview] = useState<{ key: string; html: string; error: boolean }>({
    key: "",
    html: "",
    error: false
  })
  useEffect(() => {
    let cancelled = false
    void readRequirementWorkspaceTextFile(threadId, filePath, {
      lanePrefix: "requirement-prototype-html",
      workspacePathKind: "auto"
    }).then((result) => {
      if (cancelled) return
      setPreview(
        !result.success || !result.content
          ? { key: previewKey, html: "", error: true }
          : { key: previewKey, html: result.content, error: false }
      )
    })
    return () => {
      cancelled = true
    }
  }, [filePath, previewKey, threadId])
  if (preview.key === previewKey && preview.error) {
    return (
      <div className="flex h-full items-center justify-center px-3 text-center text-[11px] text-destructive">
        HTML 原型加载失败
      </div>
    )
  }
  if (preview.key !== previewKey || !preview.html) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
      </div>
    )
  }
  return (
    <HtmlThumbnailPreview
      key={previewKey}
      html={preview.html}
      title={`原型预览 ${filePath}`}
      browserUrl={filePath}
      browserWorkspacePath={workspacePath}
      fit={fit}
      className="h-full w-full"
    />
  )
}

function PrototypeScopeBadge({ scope }: { scope: "function" | "full-prd" }): React.JSX.Element {
  const isFullPrd = scope === "full-prd"
  return (
    <TooltipProvider delayDuration={180}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className={cn(
              "inline-flex cursor-help items-center rounded-full border px-2 py-1 text-[10px] font-semibold backdrop-blur-sm",
              isFullPrd
                ? "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300"
                : "border-blue-200 dark:border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300"
            )}
          >
            {isFullPrd ? "整个需求原型" : "功能原型"}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-64 text-xs leading-5">
          {isFullPrd
            ? "基于完整 PRD 生成，用于预览整个需求的页面结构和完整流程。"
            : "仅针对当前功能生成，用于预览该功能的页面和交互。"}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function FullPrdModeFunctionNotice(): React.JSX.Element {
  return (
    <TooltipProvider delayDuration={180}>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="flex h-full min-h-[88px] w-full cursor-help items-center justify-center bg-violet-500/10 px-3 py-2">
            <span className="rounded-full border border-violet-500/30 bg-background-elevated px-2.5 py-1.5 text-[11px] font-medium text-violet-700 dark:text-violet-300">
              已包含在整个需求原型中
            </span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-64 text-xs leading-5">
          当前采用“基于完整 PRD 设计”模式，无需再为每个功能单独选择设计方式。
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function FullPrdPrototypeCard({
  filePath,
  threadId,
  reloadToken,
  workspacePath,
  description
}: {
  filePath: string
  threadId: string
  reloadToken: number
  workspacePath: string
  description: string
}): React.JSX.Element {
  return (
    <section className="overflow-hidden rounded-xl border border-violet-500/30 bg-background-elevated shadow-sm">
      <div className="flex items-center justify-between gap-3 border-b border-violet-500/20 bg-violet-500/10 px-3.5 py-2.5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">整个需求原型</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        </div>
        <PrototypeScopeBadge scope="full-prd" />
      </div>
      <div className="relative h-64 overflow-hidden bg-background-elevated">
        <PrototypeHtmlPreview
          filePath={filePath}
          threadId={threadId}
          reloadToken={reloadToken}
          workspacePath={workspacePath}
          fit="fill"
        />
      </div>
    </section>
  )
}

export function RequirementDetailsPanel({
  requirement,
  manifest: requirementSpaceManifest,
  prototypeStatuses,
  previewTab,
  collapsed,
  threadId,
  workspacePath,
  sourcePreview,
  sourcePreviewLoading,
  sourcePreviewError,
  sourceDocumentFiles,
  manifestLoading,
  manifestError,
  statusRefreshing,
  conversationLoading,
  tokenSaving,
  publishRequestQueued,
  prdGenerationCompleted,
  prototypeCompleted,
  fullPrdDesignEntry,
  requirementSpacePublished,
  allPrototypeFunctionsCompleted,
  completedPrototypeCount,
  generatedPrototypeCount,
  skippedPrototypeCount,
  prdPreviewReloadToken,
  showExpertProcess,
  onPreviewTabChange,
  onFunctionWorkspaceChange,
  onFocusExpertProcess,
  onRefreshStatus: handleRefreshStatus,
  onCollapse,
  onReloadSource: loadSourcePreview,
  onReloadManifest: loadRequirementSpaceManifest,
  onOpenWorkspaceFilePreview: openWorkspaceFilePreview,
  onRevealRequirementFile: revealRequirementFile,
  onRequestPrototypeDesign: requestPrototypeDesign,
  onStartBatchPrototypeDesign: startBatchPrototypeDesign,
  onClearPrototypeDesign: clearPrototypeDesign,
  onClearPrototypeFunction: clearPrototypeFunction,
  onUpdatePrototypeFunctionDesign: updatePrototypeFunctionDesign,
  onPublishToRequirementSpace: handlePublishToRequirementSpace,
  onStartDevelopment,
  onContinueDevelopment,
  onResetDevelopment
}: RequirementDetailsPanelProps): React.JSX.Element {
  const clickableRequirementUrl = normalizeClickableRequirementUrl(requirement.link)
  const threads = useAppStore((state) => state.threads)
  const developmentThreads = useMemo(
    () => findRequirementDevelopmentThreads(requirement.id, threads),
    [requirement.id, threads]
  )
  const developmentStatus =
    requirement.developmentThreadIds.length > 0 || developmentThreads.length > 0
      ? "in-progress"
      : "not-started"
  const [batchDialogOpen, setBatchDialogOpen] = useState(false)
  const [batchStarting, setBatchStarting] = useState(false)
  const [clearDialogOpen, setClearDialogOpen] = useState(false)
  const [clearTargetFunction, setClearTargetFunction] = useState<
    RequirementPrdManifest["functions"][number] | null
  >(null)
  const [clearStarting, setClearStarting] = useState(false)
  const [workflowConfirmKind, setWorkflowConfirmKind] = useState<"design" | "development" | null>(
    null
  )
  const workflowConfirmActionRef = useRef<(() => void) | null>(null)
  const batchStartingRef = useRef(false)
  const [selectedFunction, setSelectedFunction] = useState<
    RequirementPrdManifest["functions"][number] | null
  >(null)
  const [fullPrdWorkspaceOpen, setFullPrdWorkspaceOpen] = useState(false)
  const functionWorkspaceOpen = Boolean(selectedFunction) || fullPrdWorkspaceOpen
  const functionWorkspaceOpenRef = useRef(functionWorkspaceOpen)
  const previousFunctionWorkspaceOpenRef = useRef(functionWorkspaceOpen)
  functionWorkspaceOpenRef.current = functionWorkspaceOpen
  const selectedPrototypeStatus = selectedFunction
    ? prototypeStatuses.find(
        (item) =>
          getRequirementPrototypeFunctionKey(item.functionInfo) ===
          getRequirementPrototypeFunctionKey(selectedFunction)
      )
    : undefined
  const hasFullPrdDesignSession = Boolean(fullPrdDesignEntry?.htmlId)
  const fullPrdPrototypeGenerated = Boolean(fullPrdDesignEntry?.htmlFile?.trim())
  const prototypeDesignCompleted = hasFullPrdDesignSession
    ? fullPrdPrototypeGenerated
    : allPrototypeFunctionsCompleted
  const hasPrototypeDesignSession =
    hasFullPrdDesignSession || prototypeStatuses.some((item) => item.functionInfo.htmlId?.trim())
  const hasPrototypeDesignState =
    hasPrototypeDesignSession ||
    requirementSpaceManifest?.prd.needDesign !== "" ||
    prototypeStatuses.some(
      (item) =>
        item.functionInfo.needDesign !== "" ||
        Boolean(item.functionInfo.htmlFile?.trim()) ||
        Boolean(item.functionInfo.htmlId?.trim())
    )
  const confirmWorkflowStart = (
    kind: "design" | "development",
    action: () => void
  ): void => {
    workflowConfirmActionRef.current = action
    setWorkflowConfirmKind(kind)
  }
  const prototypeStatusByFunction = useMemo(
    () =>
      new Map(
        prototypeStatuses.map(
          (item) => [getRequirementPrototypeFunctionKey(item.functionInfo), item] as const
        )
      ),
    [prototypeStatuses]
  )
  const runBatchPrototypeDesign = async (
    functionInfos: RequirementPrdManifest["functions"],
    mode: "functions" | "grouped" | "full-prd",
    groupedFunctionGroups?: string[][]
  ): Promise<boolean> => {
    if (batchStartingRef.current) return false
    batchStartingRef.current = true
    setBatchStarting(true)
    try {
      await startBatchPrototypeDesign(functionInfos, mode, groupedFunctionGroups)
      return true
    } catch (error) {
      console.error("[RequirementDetailsPanel] Failed to start batch design:", error)
      toast.error(error instanceof Error ? error.message : "批量创建设计会话失败")
      return false
    } finally {
      batchStartingRef.current = false
      setBatchStarting(false)
    }
  }

  const closeFullPrdWorkspace = (): void => {
    destroyOpenBrowserResourcePanel()
    setFullPrdWorkspaceOpen(false)
  }

  const closeFunctionWorkspace = (): void => {
    destroyOpenBrowserResourcePanel()
    setSelectedFunction(null)
  }

  useEffect(() => {
    const wasOpen = previousFunctionWorkspaceOpenRef.current
    previousFunctionWorkspaceOpenRef.current = functionWorkspaceOpen
    onFunctionWorkspaceChange(functionWorkspaceOpen)
    if (wasOpen && !functionWorkspaceOpen) destroyOpenBrowserResourcePanel()
  }, [functionWorkspaceOpen, onFunctionWorkspaceChange])

  useEffect(() => {
    if (hasFullPrdDesignSession) setSelectedFunction(null)
  }, [hasFullPrdDesignSession])

  useEffect(() => {
    return () => {
      if (functionWorkspaceOpenRef.current) destroyOpenBrowserResourcePanel()
      onFunctionWorkspaceChange(false)
    }
  }, [onFunctionWorkspaceChange])

  const originalRequirementFileName =
    requirement.sourceType === "file" ? requirement.fileName.trim().toLocaleLowerCase() : ""
  const originalRequirementFiles = sourceDocumentFiles.filter(
    (file) =>
      originalRequirementFileName &&
      getDisplayFileName(file.path).toLocaleLowerCase() === originalRequirementFileName
  )
  const backgroundMaterialFiles = sourceDocumentFiles.filter(
    (file) => !originalRequirementFiles.includes(file)
  )

  return (
    <aside
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden bg-background-elevated",
        collapsed && "hidden"
      )}
    >
      {requirement.workspaceMissing ? (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b border-status-warning/30 bg-amber-500/10 px-4 py-2 text-sm leading-5 text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>该需求的工作目录已被删除，当前内容可能不可用。</span>
        </div>
      ) : null}
      {requirement.coreFilesMissing && !requirement.workspaceMissing ? (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b border-status-critical/20 bg-status-critical/5 px-4 py-2 text-sm leading-5 text-status-critical"
        >
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>
            {requirement.coreFilesMissingReason || "需求核心文件缺失，当前内容可能不可用。"}
          </span>
        </div>
      ) : null}
      <Tabs
        value={previewTab}
        onValueChange={(value) => {
          const nextTab: RequirementPreviewTab =
            value === "expert-process" ? "expert-process" : value === "prd" ? "prd" : "source"
          onPreviewTabChange(nextTab)
          setSelectedFunction(null)
          if (nextTab === "expert-process") {
            onFocusExpertProcess()
          }
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        {!selectedFunction && !fullPrdWorkspaceOpen ? (
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-background-elevated px-4 py-1.5 shadow-[0_1px_0_rgba(15,23,42,0.02)]">
            <TabsList
              aria-label="需求信息分类"
              className="h-8 min-w-0 justify-start gap-5 rounded-none bg-transparent p-0 -mb-2"
            >
              {[
                {
                  value: "source",
                  label: "初始需求信息",
                  enabled: true
                },
                {
                  value: "expert-process",
                  label: "专家思考过程",
                  enabled: true
                },
                {
                  value: "prd",
                  label: "规范PRD文件",
                  enabled: true
                }
              ].map((tab) => (
                <div key={tab.value} className="min-w-0">
                  <TabsTrigger
                    value={tab.value}
                    disabled={!tab.enabled}
                    className="relative -mb-px h-8 rounded-none border-b-2 border-transparent bg-transparent px-0.5 text-xs font-semibold text-muted-foreground shadow-none transition-colors hover:text-foreground data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:text-primary data-[state=active]:shadow-none"
                  >
                    {tab.label}
                  </TabsTrigger>
                </div>
              ))}
            </TabsList>
            <div className="flex shrink-0 items-center gap-2">
              <RequirementStatusTags
                standardized={prdGenerationCompleted}
                hasPrototype={prototypeCompleted}
                hasPrototypeDesignSession={hasPrototypeDesignSession}
                published={requirementSpacePublished}
                developmentStatus={developmentStatus}
              />
              <TooltipProvider delayDuration={180}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => void handleRefreshStatus()}
                      disabled={statusRefreshing}
                      className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors enabled:hover:bg-background-interactive enabled:hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                      aria-label="刷新状态"
                    >
                      <RotateCcw className={cn("size-3.5", statusRefreshing && "animate-spin")} />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="text-xs">
                    刷新状态
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
              <TooltipProvider delayDuration={180}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedFunction(null)
                        setFullPrdWorkspaceOpen(false)
                        onCollapse()
                      }}
                      className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background-interactive hover:text-foreground"
                      aria-label="收起右侧面板"
                    >
                      <PanelRightClose className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="text-xs">
                    收起右侧面板
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          </div>
        ) : null}

        {fullPrdWorkspaceOpen && requirementSpaceManifest ? (
          <RequirementFunctionWorkspace
            requirement={requirement}
            title={requirementSpaceManifest.prd.name || requirement.title}
            filePath={normalizeRequirementPrdFilePath(requirementSpaceManifest.prd.file)}
            threadId={threadId}
            prototypeGenerated={fullPrdPrototypeGenerated}
            hasPrototypeDesignSession={hasFullPrdDesignSession}
            prototypeSkipped={false}
            prototypeHtmlFile={fullPrdDesignEntry?.htmlFile}
            workspacePath={workspacePath}
            prototypePreview={
              fullPrdDesignEntry?.htmlFile && threadId ? (
                <PrototypeHtmlPreview
                  threadId={threadId}
                  filePath={fullPrdDesignEntry.htmlFile}
                  reloadToken={prdPreviewReloadToken}
                  workspacePath={workspacePath}
                  fit="fill"
                />
              ) : undefined
            }
            reloadToken={prdPreviewReloadToken}
            onBack={closeFullPrdWorkspace}
            onOpenAttachment={openWorkspaceFilePreview}
            navigationValue="full-prd"
            navigationItems={[
              { value: "full-prd", label: "整个需求", hasPrototype: fullPrdPrototypeGenerated },
              ...requirementSpaceManifest.functions.map((functionInfo) => ({
                value: getRequirementPrototypeFunctionKey(functionInfo),
                label: functionInfo.name || "未命名功能",
                hasPrototype: Boolean(functionInfo.htmlFile?.trim())
              }))
            ]}
            onNavigate={(value) => {
              if (value === "full-prd") return
              const nextFunction = requirementSpaceManifest.functions.find(
                (functionInfo) => getRequirementPrototypeFunctionKey(functionInfo) === value
              )
              if (!nextFunction) return
              setFullPrdWorkspaceOpen(false)
              setSelectedFunction(nextFunction)
            }}
            onRequestPrototypeDesign={
              hasFullPrdDesignSession
                ? () => void runBatchPrototypeDesign([], "full-prd")
                : undefined
            }
          />
        ) : selectedFunction ? (
          <RequirementFunctionWorkspace
            requirement={requirement}
            title={selectedFunction.name || "未命名功能"}
            filePath={normalizeRequirementPrdFilePath(selectedFunction.file)}
            threadId={threadId}
            prototypeGenerated={
              (selectedPrototypeStatus?.generated ?? false) ||
              (hasFullPrdDesignSession && fullPrdPrototypeGenerated)
            }
            hasPrototypeDesignSession={
              Boolean(selectedFunction.htmlId?.trim()) || hasFullPrdDesignSession
            }
            prototypeCoveredByFullPrd={hasFullPrdDesignSession}
            prototypeSkipped={selectedPrototypeStatus?.skipped ?? false}
            prototypeHtmlFile={
              selectedPrototypeStatus?.generated
                ? selectedPrototypeStatus.prototypePath
                : hasFullPrdDesignSession
                  ? fullPrdDesignEntry?.htmlFile
                  : undefined
            }
            workspacePath={workspacePath}
            prototypePreview={
              selectedPrototypeStatus?.generated && threadId ? (
                <PrototypeHtmlPreview
                  threadId={threadId}
                  filePath={selectedPrototypeStatus.prototypePath}
                  reloadToken={prdPreviewReloadToken}
                  workspacePath={workspacePath}
                  fit="fill"
                />
              ) : hasFullPrdDesignSession && fullPrdDesignEntry?.htmlFile && threadId ? (
                <div className="relative h-full w-full">
                  <PrototypeHtmlPreview
                    threadId={threadId}
                    filePath={fullPrdDesignEntry.htmlFile}
                    reloadToken={prdPreviewReloadToken}
                    workspacePath={workspacePath}
                    fit="fill"
                  />
                  <div className="absolute left-2 top-2 z-10">
                    <PrototypeScopeBadge scope="full-prd" />
                  </div>
                </div>
              ) : undefined
            }
            reloadToken={prdPreviewReloadToken}
            onBack={closeFunctionWorkspace}
            onOpenAttachment={openWorkspaceFilePreview}
            navigationValue={getRequirementPrototypeFunctionKey(selectedFunction)}
            navigationItems={
              requirementSpaceManifest
                ? [
                    {
                      value: "full-prd",
                      label: "整个需求",
                      hasPrototype: fullPrdPrototypeGenerated
                    },
                    ...requirementSpaceManifest.functions.map((functionInfo) => ({
                      value: getRequirementPrototypeFunctionKey(functionInfo),
                      label: functionInfo.name || "未命名功能",
                      hasPrototype: Boolean(functionInfo.htmlFile?.trim())
                    }))
                  ]
                : undefined
            }
            onNavigate={
              requirementSpaceManifest
                ? (value) => {
                    if (value === "full-prd") {
                      setSelectedFunction(null)
                      setFullPrdWorkspaceOpen(true)
                      return
                    }
                    const nextFunction = requirementSpaceManifest.functions.find(
                      (functionInfo) => getRequirementPrototypeFunctionKey(functionInfo) === value
                    )
                    if (nextFunction) setSelectedFunction(nextFunction)
                  }
                : undefined
            }
            onRequestPrototypeDesign={
              hasFullPrdDesignSession
                ? undefined
                : () => {
                    const startDesign = (): void => {
                      if (selectedPrototypeStatus?.skipped) {
                        updatePrototypeFunctionDesign(selectedFunction, "1")
                      }
                      requestPrototypeDesign(selectedFunction)
                    }
                    if (selectedFunction.htmlId?.trim()) startDesign()
                    else confirmWorkflowStart("design", startDesign)
                  }
            }
          />
        ) : null}

        <TabsContent
          value="expert-process"
          className={cn(
            "m-0 min-h-0 flex-1 overflow-hidden bg-background-elevated",
            (selectedFunction || fullPrdWorkspaceOpen) && "hidden"
          )}
        >
          {showExpertProcess ? (
            <SubagentStreamPanel showCloseButton={false} />
          ) : (
            <div className="flex h-full min-h-[260px] items-center justify-center px-6 py-10 text-center">
              <div className="flex max-w-xs flex-col items-center">
                <div className="mb-4 flex size-14 items-center justify-center rounded-full border border-status-info/25 bg-status-info/10 text-status-info">
                  <Brain className="size-7" strokeWidth={1.7} />
                </div>
                <div className="text-sm font-semibold text-foreground">暂无专家执行记录</div>
                <div className="mt-1.5 text-xs leading-5 text-muted-foreground">
                  Agent 分析启动后，执行过程会显示在这里；简单需求可能直接完成，不产生专家思考记录
                </div>
              </div>
            </div>
          )}
        </TabsContent>

        <TabsContent
          value="source"
          className={cn(
            "m-0 min-h-0 flex-1 overflow-y-auto bg-background-elevated",
            (selectedFunction || fullPrdWorkspaceOpen) && "hidden"
          )}
        >
          {sourcePreviewLoading ? (
            <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              正在读取原始需求
            </div>
          ) : sourcePreviewError ? (
            <div className="flex h-full min-h-[260px] items-center justify-center px-6 text-center">
              <div className="flex max-w-[340px] flex-col items-center gap-3">
                <AlertTriangle className="size-5 text-status-critical" />
                <p className="text-sm leading-5 text-status-critical">{sourcePreviewError}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 text-sm"
                  onClick={() => void loadSourcePreview()}
                >
                  重新读取
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3 bg-background-elevated p-4">
              <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-500/10 px-4 py-3 text-amber-950 dark:text-amber-200">
                <div className="flex items-start gap-2.5">
                  <Brain className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" />
                  <div>
                    <p className="text-sm font-semibold">温馨提示</p>
                    <ol className="mt-1 list-decimal space-y-1 pl-4 text-xs leading-5 text-amber-900 dark:text-amber-200/80">
                      <li>
                        推荐使用 DeepSeek V4，以获得更好的需求理解效果；不建议使用 MiniMax M2.5
                        等模型。
                      </li>
                      <li>
                        开启 YOLO 模式（对话框右上角 →
                        更多会话设置）后，文件写入将自动执行，无需逐次审批。
                      </li>
                    </ol>
                  </div>
                </div>
              </div>

              <div className="flex min-h-5 items-center gap-3">
                <h2 className="text-sm font-semibold leading-5 text-foreground">提供需求</h2>
                <p className="text-xs leading-4 text-muted-foreground">
                  原始输入将作为后续所有步骤的依据
                </p>
                <span className="ml-auto rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                  原始输入
                </span>
              </div>

              <section className="rounded-xl border border-border/80 bg-background-elevated p-4">
                <div className="mb-2 flex items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold text-foreground">
                    {requirement.sourceType === "file"
                      ? "文件上传（已转换成文本）"
                      : requirement.sourceType === "link"
                        ? "线上链接"
                        : "文本描述"}
                  </h3>
                  <span className="text-[11px] text-muted-foreground">
                    {requirement.sourceType === "file"
                      ? "原始文件"
                      : requirement.sourceType === "link"
                        ? "在线来源"
                        : "直接输入"}
                  </span>
                </div>
                {requirement.sourceType === "link" && clickableRequirementUrl ? (
                  <button
                    type="button"
                    onClick={() =>
                      openResourcePanelOverlay("browser", {
                        browserUrl: clickableRequirementUrl
                      })
                    }
                    className="flex w-full items-center gap-3 rounded-lg border border-border/70 bg-background-elevated px-3 py-2.5 text-left transition-colors hover:border-primary/35 hover:bg-primary/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/35"
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                      <Link className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1 break-all text-sm font-medium text-primary">
                      {clickableRequirementUrl}
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                  </button>
                ) : (
                  <p className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words pr-2 text-sm leading-6 text-foreground/85">
                    {requirement.initialDescription.trim() ||
                      sourcePreview.trim() ||
                      (requirement.sourceType === "file"
                        ? "未提供原始需求文件"
                        : requirement.sourceType === "link"
                          ? "未提供线上需求链接"
                          : "未提供文本描述")}
                  </p>
                )}
              </section>

              {requirement.sourceType === "file" ? (
                <RequirementSourceFilesBox
                  title="上传的需求文件"
                  badge="原始需求"
                  emptyText="未找到上传的需求文件"
                  files={originalRequirementFiles}
                  onOpen={openWorkspaceFilePreview}
                />
              ) : null}

              <RequirementSourceFilesBox
                title="需求背景补充材料"
                badge="背景材料"
                emptyText="未添加需求背景补充材料"
                files={backgroundMaterialFiles}
                urls={requirement.backgroundUrls ?? []}
                tagImageFiles
                onOpen={openWorkspaceFilePreview}
              />
            </div>
          )}
        </TabsContent>

        <TabsContent
          value="prd"
          className={cn(
            "m-0 min-h-0 flex-1 overflow-y-auto bg-background-elevated",
            (selectedFunction || fullPrdWorkspaceOpen) && "hidden"
          )}
        >
          {manifestLoading && !prdGenerationCompleted ? (
            <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              正在读取需求空间数据
            </div>
          ) : manifestError ? (
            <div className="flex h-full min-h-[260px] items-center justify-center px-6 text-center">
              <div className="flex max-w-[340px] flex-col items-center gap-3">
                <AlertTriangle className="size-5 text-status-critical" />
                <p className="text-sm leading-5 text-status-critical">{manifestError}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 text-sm"
                  onClick={() => void loadRequirementSpaceManifest()}
                >
                  重新读取
                </Button>
              </div>
            </div>
          ) : !prdGenerationCompleted ? (
            <div className="flex h-full min-h-[260px] items-center justify-center px-6 py-10 text-center">
              <div className="flex max-w-xs flex-col items-center">
                <div className="mb-4 flex size-14 items-center justify-center rounded-full border border-primary/20 bg-primary/10 text-primary">
                  {conversationLoading ? (
                    <Loader2 className="size-6 animate-spin" />
                  ) : (
                    <FileCheck2 className="size-7" strokeWidth={1.7} />
                  )}
                </div>
                <div className="text-sm font-semibold text-foreground">
                  {conversationLoading ? "正在生成规范 PRD" : "规范 PRD 尚未生成"}
                </div>
                <div className="mt-1.5 text-xs leading-5 text-muted-foreground">
                  {conversationLoading
                    ? "Agent 正在整理需求信息并生成规范 PRD，完成后将在这里展示需求信息、功能清单和原型设计入口。"
                    : "完成需求沟通和专家分析后，将在这里生成规范 PRD，并展示功能清单、原型设计与需求空间发布操作。"}
                </div>
              </div>
            </div>
          ) : requirementSpaceManifest ? (
            <div className="space-y-3 bg-background-elevated p-4">
              <RequirementPrdSummaryCard
                prd={requirementSpaceManifest.prd}
                fallbackName={requirement.title}
                onOpenFile={() =>
                  openWorkspaceFilePreview(
                    normalizeRequirementPrdFilePath(requirementSpaceManifest.prd.file)
                  )
                }
                onRevealFile={() => revealRequirementFile(requirementSpaceManifest.prd.file)}
                onOpenDetails={() => setFullPrdWorkspaceOpen(true)}
              >
                <div className="mt-3 border-t border-border/70 pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-background-elevated px-3 py-2.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="text-xs font-semibold text-foreground">原型设计</h4>
                        <span
                          className={cn(
                            "inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold",
                            prototypeDesignCompleted
                              ? "bg-status-nominal/10 text-status-nominal"
                              : "bg-muted text-muted-foreground"
                          )}
                        >
                          {hasFullPrdDesignSession
                            ? fullPrdPrototypeGenerated
                              ? "整个需求原型已完成"
                              : "整个需求原型待生成"
                            : `${completedPrototypeCount}/${prototypeStatuses.length} 已完成`}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                        {/*{hasFullPrdDesignSession*/}
                        {/*  ? "当前按完整 PRD 统一设计原型"*/}
                        {/*  : "可以批量设计全部功能，也可以在下方功能清单中逐项设计"}*/}
                        原型设计，可以帮助后续 UI设计师 or 开发人员 更好理解这个需求～
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                      {hasPrototypeDesignState ? (
                        <RequirementActionButton
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                          hint={REQUIREMENT_ACTION_HINTS.resetDesign}
                          disabled={batchStarting || clearStarting}
                          onClick={() => {
                            setClearTargetFunction(null)
                            setClearDialogOpen(true)
                          }}
                        >
                          <Trash2 className="size-3" />
                          重置原型
                        </RequirementActionButton>
                      ) : null}
                      <RequirementActionButton
                        type="button"
                        size="sm"
                        className="h-7 gap-1 px-2 text-[11px]"
                        hint={
                          hasPrototypeDesignSession
                            ? prototypeDesignCompleted
                              ? REQUIREMENT_ACTION_HINTS.viewDesign
                              : REQUIREMENT_ACTION_HINTS.continueDesign
                            : REQUIREMENT_ACTION_HINTS.startDesign
                        }
                        disabled={
                          batchStarting ||
                          (!hasPrototypeDesignSession && prototypeStatuses.length === 0)
                        }
                        onClick={() => {
                          const existingSelections = prototypeStatuses.filter(
                            (item) => item.functionInfo.needDesign === "1" || item.generated
                          )
                          if (hasPrototypeDesignSession) {
                            void runBatchPrototypeDesign(
                              existingSelections.map((item) => item.functionInfo),
                              hasFullPrdDesignSession ? "full-prd" : "functions"
                            )
                            return
                          }
                          confirmWorkflowStart("design", () => setBatchDialogOpen(true))
                        }}
                      >
                        {batchStarting ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <WandSparkles className="size-3" />
                        )}
                        {hasPrototypeDesignSession
                          ? prototypeDesignCompleted
                            ? "查看原型设计"
                            : "继续原型设计"
                          : "批量设计原型"}
                      </RequirementActionButton>
                      {!hasPrototypeDesignSession ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 px-2 text-[11px]"
                          disabled={batchStarting}
                          onClick={() => {
                            confirmWorkflowStart("design", () => setBatchDialogOpen(true))
                          }}
                        >
                          无需设计
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-background-elevated px-3 py-2.5">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="text-xs font-semibold text-foreground">需求空间3.0发布</h4>
                      <span
                        className={cn(
                          "inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold",
                          isRequirementSpacePublished(requirementSpaceManifest)
                            ? "bg-status-nominal/10 text-status-nominal"
                            : "bg-amber-500/10 text-status-warning"
                        )}
                      >
                        {isRequirementSpacePublished(requirementSpaceManifest)
                          ? "已发布"
                          : publishRequestQueued
                            ? "发布中"
                            : "待发布"}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                      {isRequirementSpacePublished(requirementSpaceManifest)
                        ? "需求已写入需求空间3.0，可进入详情页查看。"
                        : "发布之后，其他同事可在【需求空间3.0Tab】里选择到你的需求～"}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    {isRequirementSpacePublished(requirementSpaceManifest) ? (
                      <TooltipProvider delayDuration={180}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 gap-1 rounded-md px-2 text-[11px]"
                              onClick={() =>
                                window.dispatchEvent(
                                  new CustomEvent(REQUIREMENT_SPACE_LIST_EVENT, {
                                    detail: {
                                      title: requirementSpaceManifest.prd.name || requirement.title
                                    }
                                  })
                                )
                              }
                            >
                              去Tab查看
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>前往产品模式-需求特性-需求空间3.0 Tab</TooltipContent>
                        </Tooltip>
                      </TooltipProvider>
                    ) : null}
                    {!isRequirementSpacePublished(requirementSpaceManifest) ? (
                      <TooltipProvider delayDuration={180}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="inline-flex">
                              <Button
                                type="button"
                                size="sm"
                                disabled={tokenSaving || publishRequestQueued}
                                className="h-7 gap-1 rounded-md px-2 text-[11px]"
                                onClick={handlePublishToRequirementSpace}
                              >
                                {tokenSaving || publishRequestQueued ? (
                                  <Loader2 className="size-3 animate-spin" />
                                ) : (
                                  <Send className="size-3" />
                                )}
                                {tokenSaving
                                  ? "验证身份中"
                                  : publishRequestQueued
                                    ? "发布请求已发送"
                                    : "发布到需求空间3.0"}
                              </Button>
                            </span>
                          </TooltipTrigger>
                          <TooltipContent side="top" className="max-w-64 text-xs leading-relaxed">
                            {tokenSaving
                              ? "正在验证身份令牌，请稍候。"
                              : publishRequestQueued
                                ? "发布请求已提交到当前会话，请等待处理完成。"
                                : "发布规范化 PRD 到需求空间3.0。已有身份令牌时直接发布，未配置时将先引导填写。"}
                          </TooltipContent>
                        </Tooltip>
                      </TooltipProvider>
                    ) : null}
                    {requirementSpaceManifest.prd.prDetailUrl ? (
                      <RequirementActionButton
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 rounded-md px-2 text-[11px]"
                        hint="前往组织级需求空间3.0平台查看该特性的详情信息。"
                        onClick={() => {
                          const url = requirementSpaceManifest.prd.prDetailUrl
                          if (url) void window.electron.openExternal(url)
                        }}
                      >
                        <Eye className="size-3 shrink-0" />
                        查看需求详情
                      </RequirementActionButton>
                    ) : null}
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-background-elevated px-3 py-2.5">
                  <div>
                    <h4 className="text-xs font-semibold text-foreground">需求开发</h4>
                    <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                      基于当前需求内容进入开发流程。
                    </p>
                  </div>
                  <RequirementDevelopmentActions
                    requirement={requirement}
                    onStartDevelopment={() =>
                      confirmWorkflowStart("development", () => void onStartDevelopment())
                    }
                    onContinueDevelopment={onContinueDevelopment}
                    onResetDevelopment={onResetDevelopment}
                  />
                </div>
              </RequirementPrdSummaryCard>

              {fullPrdDesignEntry?.htmlFile && threadId ? (
                <FullPrdPrototypeCard
                  filePath={fullPrdDesignEntry.htmlFile}
                  threadId={threadId}
                  reloadToken={prdPreviewReloadToken}
                  workspacePath={workspacePath}
                  description="基于完整 PRD 生成，不属于某个单独功能"
                />
              ) : null}

              <section>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <h4 className="text-sm font-semibold text-foreground">功能清单</h4>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {hasFullPrdDesignSession
                      ? `${requirementSpaceManifest.functions.length} 项 · 统一包含在整个需求原型中`
                      : `${requirementSpaceManifest.functions.length} 项 · ${generatedPrototypeCount} 原型展示 · ${skippedPrototypeCount} 无需设计`}
                  </span>
                </div>
                {requirementSpaceManifest.functions.length > 0 ? (
                  <div className="space-y-2">
                    {requirementSpaceManifest.functions.map((functionInfo) => {
                      const prototypeStatus = prototypeStatusByFunction.get(
                        getRequirementPrototypeFunctionKey(functionInfo)
                      )
                      return (
                        <RequirementFunctionCard
                          key={`${functionInfo.fr}-${functionInfo.file}`}
                          functionInfo={functionInfo}
                          onRevealFile={revealRequirementFile}
                          onPreviewFile={(filePath) =>
                            openWorkspaceFilePreview(normalizeRequirementPrdFilePath(filePath))
                          }
                          onOpenDetails={
                            functionInfo.file ? () => setSelectedFunction(functionInfo) : undefined
                          }
                          actions={
                            hasFullPrdDesignSession ? (
                              <FullPrdModeFunctionNotice />
                            ) : prototypeStatus?.generated && threadId && !selectedFunction ? (
                              <div className="absolute inset-0 overflow-hidden bg-background-elevated">
                                <PrototypeHtmlPreview
                                  filePath={prototypeStatus.prototypePath}
                                  threadId={threadId}
                                  reloadToken={prdPreviewReloadToken}
                                  workspacePath={workspacePath}
                                />
                                <div className="absolute left-1.5 top-1.5 z-10">
                                  <PrototypeScopeBadge scope="function" />
                                </div>
                                <RequirementPrototypeMenu
                                  needDesign={functionInfo.needDesign}
                                  disabled={false}
                                  onChange={(needDesign) =>
                                    updatePrototypeFunctionDesign(functionInfo, needDesign)
                                  }
                                  onDesign={() => {
                                    const startDesign = (): void => {
                                      updatePrototypeFunctionDesign(functionInfo, "1")
                                      requestPrototypeDesign(functionInfo)
                                    }
                                    if (functionInfo.htmlId?.trim()) startDesign()
                                    else confirmWorkflowStart("design", startDesign)
                                  }}
                                  onClear={() => {
                                    setClearTargetFunction(functionInfo)
                                    setClearDialogOpen(true)
                                  }}
                                  className="absolute right-1 top-1 z-10 bg-background-elevated/90 shadow-sm backdrop-blur-sm"
                                />
                              </div>
                            ) : (
                              <RequirementPrototypeAction
                                needDesign={functionInfo.needDesign}
                                choiceMade={prototypeStatus?.choiceMade ?? false}
                                disabled={false}
                                onChange={(needDesign) => {
                                  if (prototypeStatus?.choiceMade) {
                                    updatePrototypeFunctionDesign(functionInfo, needDesign)
                                  } else {
                                    confirmWorkflowStart("design", () =>
                                      updatePrototypeFunctionDesign(functionInfo, needDesign)
                                    )
                                  }
                                }}
                                onClear={() => {
                                  setClearTargetFunction(functionInfo)
                                  setClearDialogOpen(true)
                                }}
                                onDesign={() => {
                                  const startDesign = (): void => {
                                    updatePrototypeFunctionDesign(functionInfo, "1")
                                    requestPrototypeDesign(functionInfo)
                                  }
                                  if (functionInfo.htmlId?.trim()) startDesign()
                                  else confirmWorkflowStart("design", startDesign)
                                }}
                              />
                            )
                          }
                        />
                      )
                    })}
                  </div>
                ) : (
                  <p className="rounded-xl border border-dashed border-border bg-background-elevated py-6 text-center text-sm text-muted-foreground">
                    暂无功能数据
                  </p>
                )}
              </section>
            </div>
          ) : (
            <div className="flex h-full min-h-[260px] items-center justify-center text-sm text-muted-foreground">
              暂无需求空间数据
            </div>
          )}
        </TabsContent>
      </Tabs>
      <BatchPrototypeDesignDialog
        open={batchDialogOpen}
        onOpenChange={setBatchDialogOpen}
        prototypeStatuses={prototypeStatuses}
        onStart={startBatchPrototypeDesign}
      />
      <Dialog
        open={workflowConfirmKind !== null}
        onOpenChange={(open) => {
          if (!open) {
            workflowConfirmActionRef.current = null
            setWorkflowConfirmKind(null)
          }
        }}
      >
        <DialogContent className="rounded-2xl sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>
              {workflowConfirmKind === "development"
                ? "确认开始需求开发？"
                : "确认开始原型设计？"}
            </DialogTitle>
            <DialogDescription className="pt-2 leading-6">
              {"请确认当前 PRD 已完整、规范，并可作为后续工作的基准。开始原型设计或开发后，若重新规范 PRD，已有的原型设计和开发会话也会被重置，请谨慎操作。"}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                workflowConfirmActionRef.current = null
                setWorkflowConfirmKind(null)
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              onClick={() => {
                const action = workflowConfirmActionRef.current
                workflowConfirmActionRef.current = null
                setWorkflowConfirmKind(null)
                action?.()
              }}
            >
              确认并继续
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={clearDialogOpen}
        onOpenChange={(open) => {
          if (!clearStarting) setClearDialogOpen(open)
        }}
      >
        <DialogContent className="rounded-2xl sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>
              {clearTargetFunction ? "确认重置这个功能的设计？" : "确认重置全部设计？"}
            </DialogTitle>
            <DialogDescription className="pt-2 leading-6">
              {clearTargetFunction
                ? "重置后将删除工作区中与这个功能原型相关的文件和文件夹，同时删除关联的设计会话及全部历史记录。此操作不可恢复。"
                : "重置后将删除工作区中与当前需求原型相关的文件和文件夹，同时删除所有关联的设计会话及全部历史记录。此操作不可恢复。"}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={clearStarting}
              onClick={() => setClearDialogOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={clearStarting}
              onClick={() => {
                setClearStarting(true)
                void Promise.resolve(
                  clearTargetFunction
                    ? clearPrototypeFunction(clearTargetFunction)
                    : clearPrototypeDesign()
                )
                  .then(() => {
                    setClearDialogOpen(false)
                    toast.success("设计已重置")
                  })
                  .catch((error) => {
                    console.error("[RequirementDetailsPanel] Failed to clear design:", error)
                    toast.error(error instanceof Error ? error.message : "重置设计失败")
                  })
                  .finally(() => setClearStarting(false))
              }}
            >
              {clearStarting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Trash2 className="size-3.5" />
              )}
              确认重置
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </aside>
  )
}
