import { skippedDocumentImagesNotice } from "../../../../shared/file-attachment"
import { useId, useState } from "react"
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  FolderOpen,
  Figma,
  Globe,
  History,
  LoaderCircle,
  PenTool,
  SlidersHorizontal,
  X
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { DesignOutputSelector } from "./DesignControls"
import { DesignCreationModePicker, type DesignCreationMode } from "./DesignCreationModePicker"
import type { DesignOutputMode } from "../../../../shared/managed-design-session"
import { cn } from "@/lib/utils"
import { DesignTemplateSelector } from "./DesignTemplateSelector"
import { useDesignTemplateSelection } from "./use-design-template-selection"
import type { DesignCreationSelection, DesignSystemInfo, FileAttachment } from "./types"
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
  attachment: FileAttachment
}

function getPathName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || filePath
}

export function DesignCreationPage({
  onBack,
  hasHistory = false,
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
  hasHistory?: boolean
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
  const id = useId()
  const [mode, setMode] = useState<DesignCreationMode>("new")
  const isNew = mode === "new"
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const systems = designSystemGroups.flatMap((group) => group.items)
  const selectedDesignSystem = systems.find((system) => system.id === selectedDesignSystemId)
  const templatePicker = useDesignTemplateSelection(
    NO_TEMPLATE,
    selectedDesignSystem,
    systems,
    catalogRevision
  )
  const [preferredOutputMode, setOutputMode] = useState<DesignOutputMode>("html")
  const vectorConstraint =
    templatePicker.selection.html || templatePicker.selection.package ? "页面模板仅支持 HTML" : null
  const outputMode = vectorConstraint ? "html" : preferredOutputMode
  const [requirementMode, setRequirementMode] = useState<SelectionMode>("none")
  const [requirementSelection, setRequirementSelection] = useState<NamespaceTreeSelection | null>(
    null
  )
  const [uploadedRequirement, setUploadedRequirement] = useState<UploadedFile | null>(null)
  const [requirementUploading, setRequirementUploading] = useState(false)
  const [requirementError, setRequirementError] = useState<string | null>(null)

  const requirementNotice =
    uploadedRequirement?.attachment && skippedDocumentImagesNotice(uploadedRequirement.attachment)
  const busy = Boolean(
    creating ||
    workspaceLoading ||
    importingSource ||
    canvasBusy ||
    requirementUploading ||
    templatePicker.templateUploading
  )
  const canStart = !busy && templatePicker.canConfirm
  const templateIncomplete = !templatePicker.canConfirm && !templatePicker.templateUploading
  const requirementName =
    requirementMode === "upload"
      ? uploadedRequirement?.name
      : requirementMode === "select"
        ? requirementSelection?.requirement.title
        : null
  const summary = [
    selectedDesignSystem?.name,
    isNew && (outputMode === "html" ? "HTML" : "矢量图"),
    isNew && templatePicker.selection.name && `模板：${templatePicker.selection.name}`,
    isNew && requirementName && `需求：${requirementName}`,
    workspaceParentPath && `目录：${getPathName(workspaceParentPath)}`
  ]
    .filter(Boolean)
    .join(" · ")
  const browseMarket = onBrowseMarket
    ? () => onBrowseMarket(selectedDesignSystem?.marketSystemId ?? null)
    : undefined
  const sources = [
    {
      label: "从网页导入",
      hint: "在浏览器中选取页面",
      icon: Globe,
      action: onImportUrl,
      loading: importingSource === "url"
    },
    {
      label: "导入 HTML / ZIP",
      hint: "本地网页或静态网站包",
      icon: FileCode2,
      action: onImportHtml,
      loading: importingSource === "html"
    },
    {
      label: "Figma 设计稿",
      hint: "导入 .fig 到画布",
      icon: Figma,
      action: onImportFig,
      loading: canvasBusy
    },
    {
      label: "Pixso 设计稿",
      hint: "原型压缩包（ZIP）或 JSON 文件",
      icon: Archive,
      action: onImportPrototypeZip,
      loading: importingSource === "prototype_zip"
    }
  ]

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

  const handleStart = (): void => {
    if (!isNew || !canStart) return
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
  const handleRequirementModeChange = (mode: SelectionMode): void => {
    setRequirementMode(mode)
    if (mode !== "select") setRequirementSelection(null)
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <header className="shrink-0 px-4 pt-4 sm:px-6">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onBack}
          disabled={busy}
          className="text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          返回设计历史
        </Button>
      </header>
      <main className="min-h-0 flex-1 overflow-auto scroll-pb-28 px-4 sm:px-8">
        <div className="mx-auto w-full max-w-[780px] pb-8 pt-7 sm:pt-[clamp(24px,9vh,108px)]">
          <h1 className="text-2xl font-semibold tracking-tight">新建设计</h1>
          <DesignCreationModePicker mode={mode} onChange={setMode} disabled={busy} />

          {!isNew && (
            <section className="mt-6" aria-label="选择已有设计来源">
              {hasHistory && (
                <Button
                  type="button"
                  variant="outline"
                  className="mb-3 h-auto w-full flex-wrap justify-start rounded-xl bg-background-elevated px-4 py-3"
                  disabled={busy}
                  onClick={onBack}
                >
                  <History className="size-4 text-primary" />
                  从设计历史继续
                  <span className="text-xs font-normal text-muted-foreground">
                    选择原稿继续编辑
                  </span>
                  <ChevronRight className="ml-auto size-4 text-muted-foreground" />
                </Button>
              )}
              <div className="grid gap-2 sm:grid-cols-2 sm:gap-3">
                {sources.map(
                  ({ label, hint, icon: Icon, action, loading }) =>
                    action && (
                      <button
                        key={label}
                        type="button"
                        disabled={busy}
                        aria-busy={loading}
                        onClick={() => action()}
                        className="flex items-center gap-3 rounded-xl border border-border bg-background-elevated px-4 py-3 text-left transition-colors hover:border-border-emphasis hover:bg-background-interactive focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60"
                      >
                        {loading ? (
                          <LoaderCircle className="size-4 animate-spin text-primary" />
                        ) : (
                          <Icon className="size-4 text-primary" />
                        )}
                        <span className="flex-1">
                          <span className="block text-sm font-medium">{label}</span>
                          <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span>
                        </span>
                        <ChevronRight className="size-4 text-muted-foreground" />
                      </button>
                    )
                )}
              </div>
            </section>
          )}

          <section className="mt-5 rounded-xl border border-border bg-background-elevated">
            <button
              type="button"
              className="flex w-full items-center gap-3 rounded-xl px-4 py-4 text-left hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="高级设置"
              aria-describedby={id + "-summary"}
              aria-expanded={advancedOpen}
              aria-controls={id + "-settings"}
              onClick={() => setAdvancedOpen(!advancedOpen)}
            >
              <SlidersHorizontal className="size-4 shrink-0 text-muted-foreground" />
              <span className="shrink-0 text-sm font-medium">高级设置</span>
              {!advancedOpen && isNew && (
                <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
                  模板、需求与保存位置
                </span>
              )}
              <span
                id={id + "-summary"}
                className="min-w-0 flex-1 text-right text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]"
              >
                {summary || "设计系统与保存位置"}
              </span>
              <ChevronDown
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform",
                  advancedOpen && "rotate-180"
                )}
              />
            </button>
            <div id={id + "-settings"} hidden={!advancedOpen}>
              <fieldset
                className="mx-4 min-w-0 space-y-5 border-t border-border py-5 sm:mx-5"
                disabled={busy}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="mr-auto text-sm font-semibold">设计系统</h2>
                  {browseMarket && (
                    <Button type="button" variant="ghost" size="sm" onClick={browseMarket}>
                      浏览设计市场
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onOpenSystemLibrary("manage")}
                  >
                    设计系统库
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-0 flex-1 basis-32">
                    <div className="break-words text-sm">
                      {selectedDesignSystem?.name || "暂不使用设计系统"}
                    </div>
                    {selectedDesignSystem && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {selectedDesignSystem.ownership === "user"
                          ? `我的 · v${selectedDesignSystem.version || 1}`
                          : selectedDesignSystem.ownership === "market"
                            ? `来自设计市场 · v${selectedDesignSystem.marketVersion || "1.0.0"} · 已下载`
                            : "系统内置"}
                      </p>
                    )}
                  </div>
                  {selectedDesignSystem && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onDesignSystemChange(null)}
                    >
                      移除
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onOpenSystemLibrary("select")}
                  >
                    {selectedDesignSystem ? "更换设计系统" : "选择设计系统"}
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="min-w-0 flex-1 basis-32">
                    <h2 className="text-sm font-semibold">保存位置</h2>
                    <p className="mt-1 break-all text-xs text-muted-foreground">
                      {workspaceLoading ? "选择中…" : workspaceParentPath || "自动分配独立目录"}
                    </p>
                  </div>
                  <Button type="button" size="sm" variant="outline" onClick={onSelectWorkspace}>
                    <FolderOpen className="size-3.5" />
                    {workspaceParentPath ? "切换目录" : "选择目录"}
                  </Button>
                </div>
                {!isNew && (
                  <p className="text-xs leading-5 text-muted-foreground">
                    这些设置仅用于新导入的设计。HTML / ZIP 和 Pixso
                    使用所选设计系统，网页取决于导入方式，Figma 不套用。
                  </p>
                )}
                <div hidden={!isNew}>
                  <div className="border-t border-border pt-5">
                    <p className="mb-4 text-xs leading-5 text-muted-foreground">
                      以下设置仅用于 AI 对话，不影响空白画布。
                    </p>
                    <DesignOutputSelector
                      mode={outputMode}
                      disabled={busy}
                      vectorConstraint={vectorConstraint}
                      onChange={setOutputMode}
                    />
                  </div>
                  <section
                    className="mt-6 border-t border-border pt-6"
                    aria-labelledby="template-heading"
                  >
                    <DesignTemplateSelector
                      picker={templatePicker}
                      onChangeDesignSystem={() => onOpenSystemLibrary("select")}
                      onBrowseMarket={browseMarket}
                    />
                  </section>
                  <section
                    className="mt-6 border-t border-border pt-6"
                    aria-labelledby="requirement-heading"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h2
                          id="requirement-heading"
                          className="text-sm font-semibold text-foreground"
                        >
                          选择需求
                        </h2>
                        <p className="mt-1 text-xs leading-5 text-muted-foreground">
                          可关联已有需求，或上传需求文档。
                        </p>
                      </div>
                      <div
                        className="inline-flex flex-wrap rounded-md border border-border bg-background p-0.5"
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
                            {requirementUploading && (
                              <LoaderCircle className="size-3.5 animate-spin" />
                            )}
                            选择文件
                          </Button>
                        </div>
                        {requirementNotice && (
                          <p role="status" className="text-xs text-muted-foreground">
                            {requirementNotice}
                          </p>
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
                  </section>
                </div>
              </fieldset>
            </div>
          </section>

          {isNew && (
            <div className="sticky bottom-0 z-30 mt-3 bg-background py-4">
              {templateIncomplete && (
                <p role="alert" className="mb-3 text-sm text-destructive">
                  请在高级设置中选择模板，或改为不选模板。
                </p>
              )}
              {!advancedOpen && requirementMode === "upload" && requirementError && (
                <p role="alert" className="mb-3 text-sm text-destructive">
                  {requirementError}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-end gap-3">
                <p className="mr-auto w-full text-xs leading-5 text-muted-foreground sm:w-auto">
                  进入设计后，向 AI 描述你的需求。
                </p>
                {onCreateCanvas && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onCreateCanvas()}
                    className="rounded-lg px-3 sm:px-4"
                  >
                    <PenTool className="size-4" />
                    新建空白画布
                  </Button>
                )}
                <Button
                  type="button"
                  disabled={!canStart}
                  onClick={handleStart}
                  className="rounded-lg px-4 sm:px-6"
                >
                  {creating && <LoaderCircle className="size-4 animate-spin" />}
                  进入设计
                  <ArrowRight className="size-4" />
                </Button>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  )
}
