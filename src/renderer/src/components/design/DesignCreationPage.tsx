import { skippedDocumentImagesNotice } from "../../../../shared/file-attachment"
import { useState } from "react"
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  FileCode2,
  FileText,
  FolderOpen,
  LoaderCircle,
  PencilLine,
  X
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { DesignOutputSelector } from "./DesignControls"
import type { DesignOutputMode } from "../../../../shared/managed-design-session"
import { cn } from "@/lib/utils"
import { DesignTemplateSelector } from "./DesignTemplateSelector"
import { useDesignTemplateSelection } from "./use-design-template-selection"
import type {
  DesignCreationSelection,
  DesignSessionKind,
  DesignSystemInfo,
  FileAttachment
} from "./types"
import { getDetailCode } from "@/api/leanstar-requirements"
import { NamespaceTreeSelector, type NamespaceTreeSelection } from "./RequirementCascadeSelector"

type SelectionMode = "select" | "upload" | "none"
const NO_TEMPLATE: DesignCreationSelection["template"] = {
  mode: "none",
  name: null,
  html: null,
  path: null
}

type UploadedFile = {
  name: string
  path: string
  html?: string
  attachment?: FileAttachment
}

function getPathName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || filePath
}

type CreationMethod = DesignSessionKind | "fig"

const CREATION_METHODS: Array<{
  id: CreationMethod
  label: string
  description: string
  icon: typeof PencilLine
}> = [
  {
    id: "prompt",
    label: "从描述开始",
    description: "选择 HTML 或矢量图，描述你想创建的页面。",
    icon: PencilLine
  },
  {
    id: "canvas",
    label: "新建空白画布",
    description: "打开空白矢量画布，开始绘制。",
    icon: PencilLine
  },
  {
    id: "fig", label: "导入 .fig 到画布", description: "选择本地 Figma 文件和需要导入的页面或画板。", icon: FileCode2
  },
  {
    id: "import_url",
    label: "从网页导入",
    description: "在内置浏览器中选择网页，导入为 HTML、矢量画布或参考。",
    icon: ExternalLink
  },
  {
    id: "import_html",
    label: "导入 HTML / ZIP",
    description: "选择本地 HTML 或 ZIP，然后选择 HTML 设计或矢量画布。",
    icon: FileCode2
  },
  {
    id: "prototype_zip",
    label: "原型压缩包",
    description: "选择 Pixso ZIP 或 JSON，导入为可编辑的离线画布。",
    icon: Archive
  }
]

export function DesignCreationPage({
  onBack,
  onEnterDesign,
  workspaceParentPath,
  workspaceLoading,
  creating,
  onSelectWorkspace,
  designSystemGroups,
  selectedDesignSystemId,
  onDesignSystemChange,
  onOpenSystemLibrary,
  onBrowseMarket,
  catalogRevision = 0,
  importingSource,
  onImportUrl,
  onImportHtml,
  onImportPrototypeZip,
  onCreateCanvas,
  onImportFig,
  canvasBusy = false
}: {
  onBack: () => void
  onEnterDesign: (selection: DesignCreationSelection) => void
  workspaceParentPath: string | null
  workspaceLoading: boolean
  creating?: boolean
  onSelectWorkspace: () => void
  designSystemGroups: Array<{ label: string; items: DesignSystemInfo[] }>
  selectedDesignSystemId: string | null
  onDesignSystemChange: (id: string | null) => void
  onOpenSystemLibrary: (mode: "select" | "manage") => void
  onBrowseMarket?: (systemId?: string | null) => void
  catalogRevision?: number
  importingSource: "url" | "html" | "prototype_zip" | null
  onImportUrl: () => void
  onImportHtml: () => void
  onImportPrototypeZip: () => void
  onCreateCanvas?: () => void
  onImportFig?: () => void
  canvasBusy?: boolean
}): React.JSX.Element {
  const selectedDesignSystem = designSystemGroups
    .flatMap((group) => group.items)
    .find((system) => system.id === selectedDesignSystemId)
  const templatePicker = useDesignTemplateSelection(
    NO_TEMPLATE,
    selectedDesignSystem,
    designSystemGroups.flatMap((group) => group.items),
    catalogRevision
  )
  const { templateMode, selectedTemplate, uploadedTemplate } = templatePicker
  const [preferredOutputMode, setOutputMode] = useState<DesignOutputMode>("html")
  const vectorConstraint =
    templatePicker.selection.html || templatePicker.selection.package ? "页面模板仅支持 HTML" : null
  const outputMode = vectorConstraint ? "html" : preferredOutputMode
  const [requirementMode, setRequirementMode] = useState<SelectionMode>("select")
  const [requirementSelection, setRequirementSelection] = useState<NamespaceTreeSelection | null>(
    null
  )
  const [uploadedRequirement, setUploadedRequirement] = useState<UploadedFile | null>(null)
  const [requirementUploading, setRequirementUploading] = useState(false)
  const [requirementError, setRequirementError] = useState<string | null>(null)

  const requirementNotice = uploadedRequirement?.attachment && skippedDocumentImagesNotice(uploadedRequirement.attachment)
  const busy = workspaceLoading || importingSource !== null || canvasBusy
  const canStart = !creating && !busy && !requirementUploading && templatePicker.canConfirm

  const selectRequirementFile = async (): Promise<void> => {
    setRequirementUploading(true)
    setRequirementError(null)
    try {
      const picked = await window.api.file.select("document")
      if (picked.error) throw new Error(picked.error)
      if (picked.canceled || picked.files.length === 0) return
      const { filePath, grant } = picked.files[0]
      const parsed = await window.api.file.parseSelectedDocument({ filePath, grant })
      if (!parsed.success || !parsed.attachment) {
        throw new Error(parsed.error || "无法读取需求文件")
      }
      setUploadedRequirement({
        name: getPathName(filePath),
        path: filePath,
        attachment: parsed.attachment
      })
    } catch (error) {
      setRequirementError(error instanceof Error ? error.message : "上传需求文件失败")
    } finally {
      setRequirementUploading(false)
    }
  }

  const getTemplateSummary = (): string => {
    if (templateMode === "none") return "模板：不选择"
    if (templateMode === "upload") return `模板：上传 ${uploadedTemplate?.name || "尚未选择"}`
    return `模板：${selectedTemplate?.name || "未选择"}`
  }

  const getRequirementSummary = (): string => {
    if (requirementMode === "none") return "需求：不绑定"
    if (requirementMode === "upload") return `需求：上传 ${uploadedRequirement?.name || "尚未选择"}`
    if (!requirementSelection) return "需求：未选择"
    const detailCount = requirementSelection.implementationDetails.length
    return `需求：${requirementSelection.requirement.title} · ${requirementSelection.pathName}${detailCount ? `（${detailCount} 项实施详情）` : ""}`
  }

  const handleStart = (): void => {
    if (!canStart) return
    onEnterDesign({
      method: "prompt",
      outputMode,
      workspacePath: null,
      template: templatePicker.selection,
      requirement: {
        mode: requirementMode,
        namespaceId:
          requirementMode === "select" ? (requirementSelection?.namespaceId ?? null) : null,
        pathName: requirementMode === "select" ? (requirementSelection?.pathName ?? null) : null,
        requirement:
          requirementMode === "select" && requirementSelection
            ? {
                code: requirementSelection.requirement.code,
                title: requirementSelection.requirement.title
              }
            : null,
        implementationDetails:
          requirementMode === "select" && requirementSelection
            ? requirementSelection.implementationDetails.map((detail) => ({
                title: detail.title,
                code: getDetailCode(detail)
              }))
            : [],
        path: requirementMode === "upload" ? (uploadedRequirement?.path ?? null) : null,
        attachment: requirementMode === "upload" ? (uploadedRequirement?.attachment ?? null) : null
      },
      designSystemId: selectedDesignSystemId
    })
  }
  const handleCreationMethodClick = (nextMethod: CreationMethod): void => {
    if (nextMethod === "canvas") onCreateCanvas?.()
    if (nextMethod === "fig") onImportFig?.()
    if (nextMethod === "import_url") onImportUrl()
    if (nextMethod === "import_html") onImportHtml()
    if (nextMethod === "prototype_zip") onImportPrototypeZip()
  }

  const handleRequirementModeChange = (mode: SelectionMode): void => {
    setRequirementMode(mode)
    if (mode !== "select") setRequirementSelection(null)
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 items-center gap-3 border-b border-border bg-background-elevated px-6 py-3 lg:px-8">
        <Button type="button" variant="ghost" size="sm" onClick={onBack} disabled={creating} aria-label="返回设计历史">
          <ArrowLeft className="size-4" />
          返回设计历史
        </Button>
        <span className="text-xs text-muted-foreground">/</span>
        <span className="text-sm font-semibold text-foreground">新建设计</span>
        <span className="flex-1" />
        {onBrowseMarket && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onBrowseMarket(selectedDesignSystem?.marketSystemId ?? null)}
          >
            浏览设计市场
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={() => onOpenSystemLibrary("manage")}>设计系统库</Button>
      </header>

      <main className="min-h-0 flex-1 overflow-auto px-6 py-8 lg:px-10">
        <div className="mx-auto w-full max-w-[1100px]">
          <div className="max-w-2xl">
            <p className="text-xs font-semibold tracking-[0.14em] text-primary">DESIGN WORKSPACE</p>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground">新建设计</h1>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              选择创建方式后进入设计编辑器。
            </p>
          </div>

          <section className="mt-7 rounded-xl border border-border bg-background-elevated p-5 shadow-sm">
            <div className="flex flex-wrap items-center gap-3">
              <FolderOpen className="size-4 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">工作目录的存放位置</h2>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {workspaceLoading ? "选择中..." : workspaceParentPath || "自动分配独立目录"}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={workspaceLoading}
                onClick={onSelectWorkspace}
              >
                <FolderOpen className="size-3.5" />
                {workspaceParentPath ? "切换目录" : "选择目录"}
              </Button>
            </div>
          </section>

          {(
            <section className="mt-6 rounded-xl border border-border bg-background-elevated p-5 shadow-sm">
              <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_300px] md:items-center">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">设计系统</h2>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    统一页面的色彩、字体、组件与交互规范，开始对话前仍可修改，对话开始后固定使用所选版本。
                  </p>
                </div>
                <Button type="button" variant="outline" onClick={() => onOpenSystemLibrary("select")}>
                  {selectedDesignSystem ? "更换设计系统" : "选择设计系统"}
                </Button>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg bg-muted/40 px-3 py-3 text-sm">
                <FileText className="size-4 text-muted-foreground" />
                <span>{selectedDesignSystem?.name || "暂不使用设计系统"}</span>
                {selectedDesignSystem && (
                  <span className="text-xs text-muted-foreground">
                    {selectedDesignSystem.ownership === "user"
                      ? `我的 · v${selectedDesignSystem.version || 1}`
                      : selectedDesignSystem.ownership === "market"
                        ? `来自设计市场 · v${selectedDesignSystem.marketVersion || "1.0.0"} · 已下载`
                        : "系统内置"}
                  </span>
                )}
                <span className="flex-1" />
                {selectedDesignSystem && <Button type="button" variant="ghost" size="sm" onClick={() => onDesignSystemChange(null)}>移除</Button>}
              </div>
            </section>
          )}

          <section className="mt-6">
            <h2 className="mb-3 text-sm font-semibold text-foreground">创建方式</h2>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
              {CREATION_METHODS.filter((item) => (item.id !== "canvas" || onCreateCanvas) && (item.id !== "fig" || onImportFig)).map((item) => {
                const Icon = item.icon
                const active = item.id === "prompt"
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    disabled={busy}
                    aria-busy={importingSource === (item.id === "import_html" ? "html" : item.id)}
                    onClick={() => handleCreationMethodClick(item.id)}
                    className={cn(
                      "flex min-h-[122px] items-start gap-3 rounded-xl border p-4 text-left transition-colors disabled:cursor-wait disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "border-primary bg-primary/5 ring-2 ring-primary/15"
                        : "border-border bg-background-elevated hover:border-border-emphasis hover:bg-muted/25"
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-8 shrink-0 items-center justify-center rounded-lg",
                        active
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted text-muted-foreground"
                      )}
                    >
                      {importingSource === (item.id === "import_html" ? "html" : item.id) ? (
                        <LoaderCircle className="size-4 animate-spin" />
                      ) : (
                        <Icon className="size-4" />
                      )}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-xs font-semibold text-foreground">
                        {item.label}
                      </span>
                      <span className="mt-2 block text-[11px] leading-5 text-muted-foreground">
                        {item.description}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
            <div className="mt-3">
              <DesignOutputSelector
                mode={outputMode}
                disabled={busy}
                vectorConstraint={vectorConstraint}
                onChange={setOutputMode}
              />
            </div>
          </section>

          <>
            <section
              className="mt-6 border-t border-border pt-6"
              aria-labelledby="template-heading"
            >
              <DesignTemplateSelector
                picker={templatePicker}
                onChangeDesignSystem={() => onOpenSystemLibrary("select")}
                onBrowseMarket={
                  onBrowseMarket
                    ? () => onBrowseMarket(selectedDesignSystem?.marketSystemId ?? null)
                    : undefined
                }
              />
            </section>

            <section
              className="mt-6 border-t border-border pt-6"
              aria-labelledby="requirement-heading"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 id="requirement-heading" className="text-sm font-semibold text-foreground">
                    选择需求
                  </h2>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    选择组织树中的叶子命名空间作为本次设计的系统。
                  </p>
                </div>
                <div
                  className="inline-flex rounded-md border border-border bg-background p-0.5"
                  role="group"
                  aria-label="需求来源"
                >
                  {(["select", "upload", "none"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={requirementMode === mode}
                      onClick={() => handleRequirementModeChange(mode)}
                      className={cn(
                        "rounded px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        requirementMode === mode
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      )}
                    >
                      {mode === "select"
                        ? "选择已有需求"
                        : mode === "upload"
                          ? "上传需求文件"
                          : "不绑定需求"}
                    </button>
                  ))}
                </div>
              </div>

              {requirementMode === "select" && (
                <NamespaceTreeSelector
                  value={requirementSelection}
                  onChange={setRequirementSelection}
                />
              )}

              {requirementMode === "upload" && (
                <div className="mt-4 rounded-lg border border-dashed border-border bg-muted/20 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                      <FileText className="size-4 text-primary" />{" "}
                      <span className="truncate">
                        {uploadedRequirement?.name || "上传需求文件"}
                      </span>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={requirementUploading}
                      onClick={() => void selectRequirementFile()}
                    >
                      {requirementUploading && <LoaderCircle className="size-3.5 animate-spin" />}
                      选择文件
                    </Button>
                  </div>
                  {requirementMode === "upload" && requirementNotice && (
                    <p role="status" className="text-xs text-muted-foreground">{requirementNotice}</p>
                  )}
                  {requirementError && (
                    <p role="alert" className="mt-2 text-xs text-destructive">
                      {requirementError}
                    </p>
                  )}
                  {uploadedRequirement && (
                    <button
                      type="button"
                      onClick={() => setUploadedRequirement(null)}
                      className="mt-3 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X className="size-3.5" />
                      移除文件
                    </button>
                  )}
                </div>
              )}

              {requirementMode === "none" && (
                <p className="mt-4 rounded-lg border border-dashed border-border bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
                  不绑定需求，生成流程只会使用上方的设计描述。
                </p>
              )}
            </section>
          </>
        </div>
      </main>

      <footer className="flex shrink-0 items-center justify-end gap-3 border-t border-border bg-background-elevated px-6 py-3 md:justify-between lg:px-10">
        <p className="hidden min-w-0 truncate text-xs text-muted-foreground md:block">
          {`${getTemplateSummary()} · ${getRequirementSummary()}`}
        </p>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" onClick={onBack} disabled={creating}>
            取消
          </Button>
          <Button type="button" disabled={!canStart} onClick={handleStart}>
            进入设计
            <ArrowRight className="size-4" />
          </Button>
        </div>
      </footer>
    </div>
  )
}
