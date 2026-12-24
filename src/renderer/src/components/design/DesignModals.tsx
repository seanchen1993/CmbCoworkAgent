import { useEffect, useId, useRef, useState } from "react"
import { Upload } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import type { CanvasImportStageSummary } from "../../../../shared/design-canvas"
import type { CanvasPixsoImportStage } from "../../../../shared/design-canvas-pixso-ipc"
import type {
  DesignPackageBatchDestination,
  DesignPackageStageResult
} from "../../../../shared/design-package"
import { defaultImportTitle, validateDesignTitle } from "../../../../shared/design-title"

import { useDesignCanvasOcclusion } from "@/lib/design-canvas-visibility"

type ExportFormat = "html" | "package"

type ExportDesignModalProps = {
  open: boolean
  defaultName: string
  relatedFileCount: number
  includesMetadata?: boolean
  packageAvailable: boolean
  exportingPackage: boolean
  onExport: (format: ExportFormat, name: string) => void
  onClose: () => void
}

export function ExportDesignModal({ open, ...props }: ExportDesignModalProps) {
  if (!open) return null
  const key = JSON.stringify([props.defaultName, props.packageAvailable, props.relatedFileCount])
  return <ExportDesignForm key={key} {...props} />
}

function ExportDesignForm({
  defaultName,
  relatedFileCount,
  includesMetadata,
  packageAvailable,
  exportingPackage,
  onExport,
  onClose
}: Omit<ExportDesignModalProps, "open">) {
  const [exportName, setExportName] = useState(defaultName)
  const [format, setFormat] = useState<ExportFormat>(
    packageAvailable && relatedFileCount > 0 ? "package" : "html"
  )

  const trimmedName = exportName.trim()
  const isPackageExport = format === "package"
  const warnsAboutRelatedFiles = !isPackageExport && relatedFileCount > 0
  const primaryLabel = exportingPackage
    ? "正在导出..."
    : isPackageExport
      ? "导出项目包"
      : "导出 HTML"

  return (
    <div
      data-cmb-modal-dialog="true"
      className="bg-black/40"
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: 20
      }}
      onClick={exportingPackage ? undefined : onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="导出设计"
        style={{
          background: "var(--background-elevated)",
          borderRadius: 8,
          border: "1px solid var(--border)",
          padding: 28,
          width: 520,
          maxWidth: "100%",
          display: "flex",
          flexDirection: "column",
          gap: 24,
          boxShadow: "0 20px 52px rgba(15, 23, 42, 0.22)"
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--foreground)" }}>
              导出设计
            </h3>
            <p
              style={{
                margin: "6px 0 0",
                fontSize: 13,
                color: "var(--muted-foreground)",
                lineHeight: 1.5
              }}
            >
              为文件命名并选择导出格式
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭导出窗口"
            onClick={onClose}
            className="design-chrome-control design-chrome-icon"
            disabled={exportingPackage}
          >
            ×
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 650, color: "var(--foreground)" }}>
              文件名称
            </span>
            <input
              className="design-chrome-field"
              autoFocus
              value={exportName}
              onChange={(event) => setExportName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && trimmedName && !exportingPackage) {
                  onExport(format, trimmedName)
                }
              }}
              placeholder="输入名称"
              style={{
                height: 52,
                boxSizing: "border-box",
                padding: "0 14px",
                borderRadius: 6,
                border: "1px solid var(--design-ui-input-border, var(--border-emphasis))",
                background: "var(--background-elevated)",
                color: "var(--foreground)",
                fontSize: 16,
                fontFamily: "inherit"
              }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 650, color: "var(--foreground)" }}>
              导出格式
            </span>
            <select
              className="design-chrome-field"
              aria-label="导出格式"
              value={format}
              onChange={(event) => setFormat(event.target.value as ExportFormat)}
              style={{
                height: 52,
                boxSizing: "border-box",
                padding: "0 14px",
                borderRadius: 6,
                border: "1px solid var(--design-ui-input-border, var(--border-emphasis))",
                background: "var(--background-elevated)",
                color: "var(--foreground)",
                fontSize: 16,
                fontFamily: "inherit",
                cursor: "pointer"
              }}
            >
              {packageAvailable && <option value="package">项目 ZIP 包</option>}
              <option value="html">HTML 源文件</option>
            </select>
          </label>

          <p
            className={
              warnsAboutRelatedFiles
                ? "border-s-2 border-status-warning ps-2 text-foreground"
                : "text-muted-foreground"
            }
            style={{
              margin: 0,
              fontSize: 12,
              lineHeight: 1.65
            }}
          >
            {isPackageExport
              ? `将导出当前设计、${relatedFileCount} 个关联资源。`
              : relatedFileCount > 0
                ? "仅导出 HTML 入口源文件。本地图片、样式和脚本仍需放在原相对路径。选择项目 ZIP 包可一并导出。"
                : `将导出可直接预览的单文件 HTML${includesMetadata ? "，并附带 artifact.json 元数据" : ""}。`}
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <button
            type="button"
            onClick={onClose}
            className="design-chrome-control"
            disabled={exportingPackage}
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => onExport(format, trimmedName)}
            disabled={!trimmedName || exportingPackage}
            className="design-chrome-control design-chrome-primary flex-1"
            aria-busy={exportingPackage}
          >
            {primaryLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

export type LocalImportTarget = "html" | "canvas" | "insert"

type ImportPackageEntryModalProps = {
  initialTarget?: LocalImportTarget
  open: boolean
  stage: DesignPackageStageResult | null
  confirming: boolean
  insert?: boolean
  newDraft?: boolean
  progress?: string
  error?: string
  currentGroupId?: string | null
  groups?: { id: string; title: string }[]
  defaultGroupTitle?: string
  existingSession?: boolean
  batchRetryCount?: number
  onConfirm: (choice: {
    target: LocalImportTarget
    entryPath: string
    title?: string
    entryPaths?: string[]
    destination?: DesignPackageBatchDestination
  }) => void
  onClose: () => void
}

export function ImportPackageEntryModal({ open, stage, ...props }: ImportPackageEntryModalProps) {
  if (!open || !stage) return null
  return <ImportPackageEntryForm key={stage.stageId} stage={stage} {...props} />
}

function ImportPackageEntryForm({
  stage,
  confirming,
  insert = false,
  newDraft = false,
  initialTarget = "html",
  progress,
  error,
  currentGroupId,
  groups = [],
  defaultGroupTitle,
  existingSession = false,
  batchRetryCount = 0,
  onConfirm,
  onClose
}: Omit<ImportPackageEntryModalProps, "open" | "stage"> & { stage: DesignPackageStageResult }) {
  useDesignCanvasOcclusion(insert)
  const [target, setTarget] = useState<LocalImportTarget>(insert ? "insert" : initialTarget)
  const title = insert ? "插入 HTML / ZIP 画板" : "确认导入 HTML / ZIP"
  const pages = stage.pages ?? []
  const multiPage = !insert && stage.sourceKind === "zip" && pages.length > 1
  const [batchMode, setBatchMode] = useState(multiPage)
  const [selectedEntries, setSelectedEntries] = useState<string[]>(() =>
    stage.batchInfo && pages.length > 1 ? pages.slice(0, stage.batchInfo.maxHtmlPages) : pages
  )
  const [selectedEntry, setSelectedEntry] = useState(stage.defaultEntryPath || pages[0] || "")
  const [destinationKind, setDestinationKind] = useState<DesignPackageBatchDestination["kind"]>(
    currentGroupId ? "existing-group" : "new-group"
  )
  const [groupTitle, setGroupTitle] = useState(
    defaultGroupTitle ?? defaultImportTitle(stage.label ?? "", "导入分组")
  )
  const [destinationGroupId, setDestinationGroupId] = useState(
    currentGroupId ?? groups[0]?.id ?? ""
  )
  const needsTitle = target === "canvas" || (target === "html" && newDraft)
  const defaultTitle = stage.defaultTitle ?? defaultImportTitle(stage.label ?? "", "HTML 页面")
  const [draftTitle, setDraftTitle] = useState(defaultTitle)
  const validTitle = normalizedTitle(draftTitle)
  const batchInfo = stage.batchInfo
  const maxPages =
    target === "canvas" ? (batchInfo?.maxCanvasPages ?? 8) : (batchInfo?.maxHtmlPages ?? 20)
  const batchSelection = selectedEntries.filter((entry) => pages.includes(entry))
  const canBatchSubmit =
    batchSelection.length >= 2 &&
    batchSelection.length <= maxPages &&
    (destinationKind === "new-group"
      ? Boolean(normalizedTitle(groupTitle))
      : Boolean(destinationGroupId))
  const toggleEntry = (entry: string) =>
    setSelectedEntries((current) =>
      current.includes(entry) ? current.filter((item) => item !== entry) : [...current, entry]
    )
  const selectAll = () => setSelectedEntries(pages.slice(0, maxPages))
  const invert = () =>
    setSelectedEntries(pages.filter((entry) => !selectedEntries.includes(entry)).slice(0, maxPages))
  useEffect(() => {
    if (batchMode) setSelectedEntries((current) => current.slice(0, maxPages))
  }, [batchMode, maxPages])

  return (
    <div
      data-cmb-modal-dialog="true"
      className="bg-black/40"
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: 20
      }}
      onClick={confirming ? undefined : onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{
          background: "var(--background-elevated)",
          borderRadius: 10,
          border: "1px solid var(--border)",
          padding: 24,
          width: 520,
          maxWidth: "100%",
          maxHeight: "82vh",
          display: "flex",
          flexDirection: "column",
          gap: 16,
          boxShadow: "0 20px 52px rgba(15, 23, 42, 0.22)"
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 12
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: "var(--foreground)" }}>
              {title}
            </h3>
            <p
              style={{
                margin: "6px 0 0",
                fontSize: 12,
                color: "var(--muted-foreground)",
                lineHeight: 1.5
              }}
            >
              {stage.label || "HTML / ZIP"}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭入口选择弹窗"
            onClick={onClose}
            className="design-chrome-control design-chrome-icon"
            disabled={confirming}
          >
            ×
          </button>
        </div>

        {!insert && (
          <fieldset disabled={confirming} className="flex flex-wrap gap-4 text-sm">
            <legend className="mb-2">导入目标</legend>
            <label>
              <input
                type="radio"
                name="package-target"
                checked={target === "html"}
                onChange={() => setTarget("html")}
              />{" "}
              导入为 HTML
            </label>
            <label>
              <input
                type="radio"
                name="package-target"
                checked={target === "canvas"}
                onChange={() => setTarget("canvas")}
              />{" "}
              转为矢量画布
            </label>
          </fieldset>
        )}
        {multiPage && (
          <fieldset disabled={confirming} className="space-y-2 text-sm">
            <legend className="font-medium">导入方式</legend>
            <label className="mr-4 inline-flex items-center gap-2">
              <input type="radio" checked={batchMode} onChange={() => setBatchMode(true)} />
              按页面分别生成设计
            </label>
            <label className="inline-flex items-center gap-2">
              <input type="radio" checked={!batchMode} onChange={() => setBatchMode(false)} />
              仅导入单个入口页
            </label>
          </fieldset>
        )}
        {multiPage && batchMode ? (
          <>
            <fieldset disabled={confirming} className="space-y-2 text-sm">
              <legend className="font-medium">保存到</legend>
              <select
                className="h-8 w-full rounded border bg-background px-2"
                value={destinationKind}
                onChange={(event) =>
                  setDestinationKind(event.target.value as DesignPackageBatchDestination["kind"])
                }
              >
                <option value="new-group">新建分组</option>
                {groups.map((group) => (
                  <option key={group.id} value="existing-group">
                    现有分组 · {group.title}
                  </option>
                ))}
              </select>
              {destinationKind === "new-group" ? (
                <input
                  aria-label="分组名称"
                  className="h-8 w-full rounded border bg-background px-2"
                  value={groupTitle}
                  onChange={(event) => setGroupTitle(event.target.value)}
                />
              ) : (
                <select
                  aria-label="目标分组"
                  className="h-8 w-full rounded border bg-background px-2"
                  value={destinationGroupId}
                  onChange={(event) => setDestinationGroupId(event.target.value)}
                >
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.title}
                    </option>
                  ))}
                </select>
              )}
            </fieldset>
            <fieldset disabled={confirming} className="min-h-0 min-w-0 text-sm">
              <legend className="mb-2 flex w-full items-center justify-between">
                <span>
                  选择页面 · 已选 {batchSelection.length} / {pages.length}
                </span>
                <span className="flex gap-2">
                  <button type="button" className="text-primary" onClick={selectAll}>
                    全选
                  </button>
                  <button type="button" className="text-primary" onClick={invert}>
                    反选
                  </button>
                </span>
              </legend>
              <ul
                className="max-h-48 space-y-1 overflow-auto rounded border p-2"
                aria-label="页面名称"
              >
                {pages.map((page) => (
                  <li
                    key={page}
                    className="flex items-center gap-2 rounded px-1 py-1 hover:bg-sidebar-hover"
                  >
                    <input
                      type="checkbox"
                      checked={selectedEntries.includes(page)}
                      onChange={() => toggleEntry(page)}
                    />
                    <span className="min-w-0 flex-1 truncate" title={page}>
                      {page}
                    </span>
                    <span
                      className="max-w-[42%] truncate text-xs text-muted-foreground"
                      title={batchInfo?.pageTitles?.[page]}
                    >
                      {batchInfo?.pageTitles?.[page] ?? defaultImportTitle(page, "HTML 页面")}
                    </span>
                    {page === stage.defaultEntryPath && (
                      <span className="shrink-0 text-[10px] text-primary">默认入口</span>
                    )}
                  </li>
                ))}
              </ul>
            </fieldset>
            <p className="text-xs text-muted-foreground">
              {target === "canvas"
                ? "矢量转换将使用静态 HTML 和样式，部分动态内容可能无法还原。"
                : `解压 ${Math.max(1, Math.round((batchInfo?.totalBytes ?? 0) / 1024 / 1024))} MB，${batchInfo?.fileCount ?? 0} 个文件。本批最多导入 ${maxPages} 个页面。`}
            </p>
            {batchSelection.length === 1 && (
              <button
                type="button"
                className="self-start text-xs text-primary underline-offset-2 hover:underline"
                onClick={() => {
                  setSelectedEntry(batchSelection[0])
                  setBatchMode(false)
                }}
              >
                仅导入已选页面
              </button>
            )}
            {existingSession && (
              <p className="text-xs text-muted-foreground">
                将新建 {batchSelection.length} 个设计，当前设计内容会保留。
              </p>
            )}
          </>
        ) : (
          <ImportPageList
            pages={pages.map((page) => ({ id: page, name: page }))}
            selection={
              pages.length > 1 ? { value: selectedEntry, onChange: setSelectedEntry } : undefined
            }
            disabled={confirming}
          />
        )}
        {needsTitle && (
          <ImportTitleField
            value={draftTitle}
            onChange={setDraftTitle}
            defaultTitle={defaultTitle}
            disabled={confirming}
          />
        )}

        {error && (
          <p role="alert" className="text-sm design-chrome-error">
            {error}
          </p>
        )}
        {confirming && progress && (
          <div className="space-y-1">
            <p role="status" className="text-sm">
              {progress}
            </p>
            {batchMode && <progress aria-label="批量导入进度" className="h-1.5 w-full" />}
          </div>
        )}
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 4 }}>
          <button
            type="button"
            onClick={onClose}
            disabled={confirming}
            className="design-chrome-control"
          >
            取消
          </button>
          <button
            type="button"
            disabled={
              (!selectedEntry && !batchMode) ||
              confirming ||
              (needsTitle && !validTitle) ||
              (batchMode && !canBatchSubmit)
            }
            onClick={() =>
              onConfirm(
                batchMode
                  ? {
                      target,
                      entryPath: selectedEntry,
                      entryPaths: batchSelection,
                      destination:
                        destinationKind === "new-group"
                          ? { kind: "new-group", title: normalizedTitle(groupTitle)! }
                          : { kind: "existing-group", groupId: destinationGroupId }
                    }
                  : { target, entryPath: selectedEntry, title: needsTitle ? validTitle : undefined }
              )
            }
            className="design-chrome-control design-chrome-primary flex-1"
            aria-busy={confirming}
          >
            {confirming
              ? progress || "正在导入…"
              : batchRetryCount
                ? `重试失败的 ${batchRetryCount} 个页面`
                : batchMode
                  ? `导入 ${batchSelection.length} 个设计`
                  : insert
                    ? "插入画板"
                    : "确认导入"}
          </button>
        </div>
      </div>
    </div>
  )
}

function normalizedTitle(title: string): string | undefined {
  try {
    return validateDesignTitle(title)
  } catch {
    return undefined
  }
}

function ImportTitleField({
  value,
  onChange,
  defaultTitle,
  disabled
}: {
  value: string
  onChange: (value: string) => void
  defaultTitle: string
  disabled: boolean
}) {
  const id = useId()
  const valid = Boolean(normalizedTitle(value))
  return (
    <div className="space-y-2 text-sm">
      <label htmlFor={id} className="font-medium">
        设计稿名称
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          className="min-w-0 flex-1 rounded border bg-background px-2 py-1"
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          required
          aria-invalid={!valid}
          aria-describedby={valid ? undefined : id + "-error"}
        />
        <button
          type="button"
          className="design-chrome-control"
          disabled={disabled || value === defaultTitle}
          onClick={() => onChange(defaultTitle)}
        >
          恢复默认
        </button>
      </div>
      {!valid && (
        <p id={id + "-error"} className="text-destructive">
          {value.trim() ? "请输入有效的设计稿名称（最多 160 字）" : "请输入设计稿名称"}
        </p>
      )}
    </div>
  )
}

function ImportPageList({
  pages,
  selection,
  disabled
}: {
  pages: CanvasImportStageSummary["pages"]
  selection?: { value: string; onChange: (id: string) => void }
  disabled: boolean
}) {
  const radioName = useId()
  return (
    <fieldset disabled={disabled} className="min-h-0 min-w-0 text-sm">
      <legend className="mb-2">
        {pages.length} 个页面{selection ? "，请选择来源页面" : ""}
      </legend>
      <ul className="max-h-48 space-y-1 overflow-auto rounded border p-2" aria-label="页面名称">
        {pages.map((page) => (
          <li key={page.id} className="break-all px-1 py-0.5">
            {selection ? (
              <label className="flex items-baseline gap-2">
                <input
                  type="radio"
                  name={radioName}
                  checked={selection.value === page.id}
                  onChange={() => selection.onChange(page.id)}
                />
                <span>{page.name}</span>
              </label>
            ) : (
              page.name
            )}
          </li>
        ))}
      </ul>
    </fieldset>
  )
}

interface CanvasFigImportModalProps {
  stage: CanvasImportStageSummary | null
  pendingJob: string | null
  busy: boolean
  error?: string
  onCancel: () => void
  onCommit: (title: string) => void
}

export function CanvasFigImportModal({
  stage,
  pendingJob,
  busy,
  error,
  onCancel,
  onCommit
}: CanvasFigImportModalProps) {
  return (
    <Dialog
      open={Boolean(stage || pendingJob)}
      onOpenChange={(open) => {
        if (!open && !busy) onCancel()
      }}
    >
      <DialogContent className="max-h-[82vh] overflow-y-auto">
        <DialogTitle>导入 .fig 到画布</DialogTitle>
        <DialogDescription>{stage?.fileName ?? "选择或读取本地设计文件…"}</DialogDescription>
        <CanvasImportConfirmation
          key={stage?.jobId}
          stage={stage}
          busy={busy}
          error={error}
          onCancel={onCancel}
          onCommit={({ title }) => {
            if (title !== undefined) onCommit(title)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

export type CanvasImportChoice = { title?: string; sourcePageId?: string }

export function CanvasPixsoImportModal({
  stage,
  progress,
  error,
  inserting,
  committing,
  onFiles,
  onCancel,
  onCommit
}: {
  stage: CanvasPixsoImportStage | null
  progress: string | null
  error: string
  inserting: boolean
  committing: boolean
  onFiles: (files: FileList) => void
  onCancel: () => void
  onCommit: (choice: CanvasImportChoice) => void
}) {
  const open = progress !== null
  useDesignCanvasOcclusion(open)
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !committing) onCancel()
      }}
    >
      <DialogContent className="max-h-[82vh] overflow-y-auto">
        <DialogTitle>{inserting ? "插入 Pixso 设计" : "导入 Pixso 到新画布"}</DialogTitle>
        <DialogDescription>
          {stage?.fileName ?? "支持 Pixso 导出的 .zip 压缩包或 .json 文件。"}
        </DialogDescription>
        {stage ? (
          <CanvasImportConfirmation
            key={stage.jobId}
            stage={stage}
            inserting={inserting}
            busy={committing}
            error={error}
            onCancel={onCancel}
            onCommit={onCommit}
          />
        ) : (
          <>
            {progress ? (
              <p role="status" className="text-sm text-muted-foreground">
                {progress}
              </p>
            ) : (
              <PixsoFilePicker onFiles={onFiles} />
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function PixsoFilePicker({ onFiles }: { onFiles: (files: FileList) => void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".zip,.json"
        hidden
        onChange={(event) => {
          const input = event.currentTarget
          if (input.files?.length) onFiles(input.files)
          input.value = ""
        }}
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        className={cn(
          "flex w-full cursor-pointer flex-col items-center gap-3 rounded-lg border-2 border-dashed px-4 py-8 text-center text-sm text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          dragging
            ? "border-primary bg-primary/5"
            : "border-muted-foreground/30 hover:border-muted-foreground/50"
        )}
        onDragOver={(event) => {
          event.preventDefault()
          if (event.dataTransfer.types.includes("Files")) setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          if (event.dataTransfer.files.length) onFiles(event.dataTransfer.files)
        }}
      >
        <Upload aria-hidden="true" className="pointer-events-none size-8" />
        <span className="pointer-events-none">拖拽文件到此处，或点击选择</span>
      </button>
    </>
  )
}

function CanvasImportConfirmation({
  stage,
  inserting = false,
  busy,
  error,
  onCancel,
  onCommit
}: {
  stage: CanvasImportStageSummary | null
  inserting?: boolean
  busy: boolean
  error?: string
  onCancel: () => void
  onCommit: (choice: CanvasImportChoice) => void
}) {
  const [draftTitle, setDraftTitle] = useState(stage?.defaultTitle ?? "")
  const [chosenPage, setChosenPage] = useState("")
  const sourcePageId = stage?.pages.length === 1 ? stage.pages[0].id : chosenPage
  const title = inserting ? undefined : normalizedTitle(draftTitle)
  const ready = Boolean(stage?.pages.length && (inserting ? sourcePageId : title))
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready && !busy) onCommit(inserting ? { sourcePageId } : { title })
      }}
    >
      {stage && (
        <>
          <ImportPageList
            pages={stage.pages}
            disabled={busy}
            selection={
              inserting && stage.pages.length > 1
                ? { value: chosenPage, onChange: setChosenPage }
                : undefined
            }
          />
          {!inserting && (
            <ImportTitleField
              value={draftTitle}
              onChange={setDraftTitle}
              defaultTitle={stage.defaultTitle}
              disabled={busy}
            />
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="design-chrome-control" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button
          type="submit"
          className="design-chrome-control design-chrome-primary"
          disabled={!ready || busy}
          aria-busy={busy}
        >
          {busy ? "正在保存…" : inserting ? "确认插入" : "创建画布"}
        </button>
      </div>
    </form>
  )
}
