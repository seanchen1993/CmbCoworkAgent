import { useEffect, useLayoutEffect, useRef } from "react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { CanvasDomImportStage, CanvasImportStageSummary } from "../../../../shared/design-canvas"
import { useState } from "react"
import type { DesignSystemInfo } from "./types"
import type { DesignPackageStageResult } from "../../../../shared/design-package"

import type { DesignSessionSnapshot } from "../../../../shared/managed-design-session"
import { formatBrowserPageConfirmationError } from "@/lib/browser-page-confirmation"
import { blockDesignCanvas, useDesignCanvasOcclusion } from "@/lib/design-canvas-visibility"
import { getDesignSessionClient } from "./session-client"
import { isCanvasImportUrl } from "./use-canvas-dom-browser-import"

type ExportFormat = "html" | "package"

export function CreateDesignModal({
  open,
  loadingKind,
  workspacePath,
  workspaceLoading,
  designSystemGroups,
  selectedDesignSystemId,
  onSelectWorkspace,
  onDesignSystemChange,
  onCreateBlank,
  onImportUrl,
  onImportHtml,
  onImportPrototypeZip,
  onClose
}: {
  open: boolean
  loadingKind: "url" | "html" | "prototype_zip" | null
  workspacePath: string | null
  workspaceLoading: boolean
  designSystemGroups: Array<{ label: string; items: DesignSystemInfo[] }>
  selectedDesignSystemId: string | null
  onSelectWorkspace: () => void
  onDesignSystemChange: (id: string | null) => void
  onCreateBlank: () => void
  onImportUrl: () => void
  onImportHtml: () => void
  onImportPrototypeZip: () => void
  onClose: () => void
}) {
  if (!open) return null
  const selectedDesignSystem =
    designSystemGroups
      .flatMap((group) => group.items)
      .find((system) => system.id === selectedDesignSystemId) ?? null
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
        zIndex: 1000
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: "var(--background-elevated)",
          border: "1px solid var(--border)",
          borderRadius: 16,
          padding: 24,
          width: 640,
          maxWidth: "calc(100vw - 40px)",
          display: "flex",
          flexDirection: "column",
          gap: 14,
          boxShadow: "0 8px 40px rgba(0,0,0,0.18)"
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--foreground)" }}>
            选择新建设计方式
          </h3>
          <button
            onClick={onClose}
            style={{
              background: "none",
              border: "none",
              fontSize: 18,
              cursor: "pointer",
              color: "var(--muted-foreground)",
              lineHeight: 1
            }}
          >
            ×
          </button>
        </div>
        <p style={{ margin: 0, fontSize: 13, color: "var(--muted-foreground)", lineHeight: 1.7 }}>
          新会话可以从空白需求开始，也可以直接导入已有页面。导入后会立即进入 design 的 Tweaks
          编辑链路，并复用设计产物文件系统。
        </p>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            padding: "10px 12px",
            borderRadius: 12,
            background: "var(--background)",
            border: `1px solid ${workspacePath ? "var(--status-nominal)" : "var(--status-warning)"}`
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--foreground)", marginBottom: 2 }}>
              工作目录
            </div>
            <div
              style={{
                fontSize: 12,
                color: "var(--foreground)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                maxWidth: 300
              }}
            >
              {workspaceLoading
                ? "选择中..."
                : workspacePath
                  ? workspacePath
                  : "导入链接 / HTML / 原型压缩包前需要先选择工作目录"}
            </div>
          </div>
          <button
            onClick={onSelectWorkspace}
            disabled={workspaceLoading}
            style={{
              padding: "7px 12px",
              borderRadius: 8,
              border: "none",
              background: "var(--foreground)",
              color: "var(--background)",
              fontSize: 12,
              fontWeight: 600,
              cursor: workspaceLoading ? "default" : "pointer",
              fontFamily: "inherit",
              flexShrink: 0,
              opacity: workspaceLoading ? 0.6 : 1
            }}
          >
            {workspacePath ? "切换目录" : "选择目录"}
          </button>
        </div>
        {designSystemGroups.length > 0 && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "minmax(0, 1fr) 240px",
              alignItems: "center",
              gap: 14,
              padding: "12px",
              borderRadius: 12,
              background: "var(--background-secondary)",
              border: "1px solid var(--border)"
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: "var(--foreground)", marginBottom: 3 }}>
                设计系统
              </div>
              <div style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.6 }}>
                创建后会固定到本次设计里，进入编辑界面后不再切换。
              </div>
            </div>
            <select
              value={selectedDesignSystemId ?? ""}
              onChange={(event) => onDesignSystemChange(event.target.value || null)}
              title={
                selectedDesignSystem ? `设计系统: ${selectedDesignSystem.path}` : "不注入设计系统"
              }
              style={{
                width: "100%",
                height: 34,
                padding: "0 10px",
                border: "1px solid var(--border-emphasis)",
                borderRadius: 9,
                background: "var(--background-elevated)",
                color: "var(--foreground)",
                fontSize: 12,
                fontWeight: 600,
                fontFamily: "inherit",
                outline: "none"
              }}
            >
              <option value="">无设计系统</option>
              {designSystemGroups.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.items.map((system) => (
                    <option key={system.id} value={system.id}>
                      {system.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 12 }}>
          <button
            onClick={onCreateBlank}
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 8,
              padding: "16px 14px",
              borderRadius: 14,
              border: "1px solid var(--border)",
              background: "var(--background)",
              cursor: "pointer",
              textAlign: "left",
              fontFamily: "inherit"
            }}
          >
            <span style={{ fontSize: 20 }}>✦</span>
            <span style={{ fontSize: 14, fontWeight: 700, color: "var(--foreground)" }}>从描述开始</span>
            <span style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.6 }}>
              标准的新建设计流程，会先收集问题再生成。
            </span>
          </button>
          <button
            onClick={onImportUrl}
            disabled={loadingKind !== null}
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 8,
              padding: "16px 14px",
              borderRadius: 14,
              border: "1px solid var(--border)",
              background: "color-mix(in srgb, var(--status-warning) 8%, var(--background-elevated))",
              cursor: loadingKind ? "default" : "pointer",
              textAlign: "left",
              fontFamily: "inherit",
              opacity: loadingKind && loadingKind !== "url" ? 0.6 : 1
            }}
          >
            <span style={{ fontSize: 20 }}>{loadingKind === "url" ? "⏳" : "🌐"}</span>
            <span style={{ fontSize: 14, fontWeight: 700, color: "var(--foreground)" }}>通过内置浏览器打开</span>
            <span style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.6 }}>
              打开目标网页，选择基于此页编辑或添加为页面参考。
            </span>
          </button>
          <button
            onClick={onImportHtml}
            disabled={loadingKind !== null}
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 8,
              padding: "16px 14px",
              borderRadius: 14,
              border: "1px solid var(--border)",
              background: "color-mix(in srgb, var(--status-info) 8%, var(--background-elevated))",
              cursor: loadingKind ? "default" : "pointer",
              textAlign: "left",
              fontFamily: "inherit",
              opacity: loadingKind && loadingKind !== "html" ? 0.6 : 1
            }}
          >
            <span style={{ fontSize: 20 }}>{loadingKind === "html" ? "⏳" : "📄"}</span>
            <span style={{ fontSize: 14, fontWeight: 700, color: "var(--foreground)" }}>导入 HTML / ZIP</span>
            <span style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.6 }}>
              读取本地 HTML 或 ZIP 项目包，独立保留图片、字体与脚本资源。
            </span>
          </button>
          <button
            onClick={onImportPrototypeZip}
            disabled={loadingKind !== null}
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 8,
              padding: "16px 14px",
              borderRadius: 14,
              border: "1px solid var(--border)",
              background: "color-mix(in srgb, var(--status-nominal) 8%, var(--background-elevated))",
              cursor: loadingKind ? "default" : "pointer",
              textAlign: "left",
              fontFamily: "inherit",
              opacity: loadingKind && loadingKind !== "prototype_zip" ? 0.6 : 1
            }}
          >
            <span style={{ fontSize: 20 }}>{loadingKind === "prototype_zip" ? "⏳" : "📦"}</span>
            <span style={{ fontSize: 14, fontWeight: 700, color: "var(--foreground)" }}>原型压缩包</span>
            <span style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.6 }}>
              解析 Pixso 导出的图片与跳转信息，生成可预览 HTML。
            </span>
          </button>
        </div>
      </div>
    </div>
  )
}

export function ImportUrlModal({
  open,
  url,
  loading,
  onUrlChange,
  onConfirm,
  onClose
}: {
  open: boolean
  url: string
  loading?: boolean
  onUrlChange: (v: string) => void
  onConfirm: () => void
  onClose: () => void
}) {
  if (!open) return null
  const isValid = (() => {
    try {
      const parsed = new URL(url)
      return parsed.protocol === "http:" || parsed.protocol === "https:"
    } catch {
      return false
    }
  })()
  const title = "🌐 通过内置浏览器打开"
  const description = "输入链接，在内置浏览器中完成登录并进入目标页面，再选择基于此页面编辑或添加为页面参考。"
  const confirmLabel = loading ? "打开中..." : "在内置浏览器中打开"

  return (
    <div
      data-cmb-modal-dialog="true"
      role="dialog"
      aria-modal="true"
      aria-label="通过内置浏览器打开"
      onKeyDown={(event) => { if (event.key === "Escape") onClose() }}
      className="bg-black/40"
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: "var(--background-elevated)",
          border: "1px solid var(--border)",
          borderRadius: 14,
          padding: 24,
          width: 540,
          maxWidth: "calc(100vw - 32px)",
          maxHeight: "90vh",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 14,
          boxShadow: "0 8px 40px rgba(0,0,0,0.18)"
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--foreground)" }}>{title}</h3>
          <button
            onClick={onClose}
            style={{
              background: "none",
              border: "none",
              fontSize: 18,
              cursor: "pointer",
              color: "var(--muted-foreground)",
              lineHeight: 1
            }}
          >
            ×
          </button>
        </div>
        <p style={{ margin: 0, fontSize: 13, color: "var(--muted-foreground)" }}>{description}</p>
        <input
          value={url}
          disabled={loading}
          onChange={(e) => onUrlChange(e.target.value)}
          placeholder="https://example.com/page"
          autoFocus
          onKeyDown={(e) => {
            if (e.key === "Enter" && isValid && !loading) onConfirm()
          }}
          style={{
            border: `1px solid ${isValid || !url ? "var(--border)" : "var(--status-critical)"}`,
            borderRadius: 8,
            padding: "10px 12px",
            background: "var(--background-secondary)",
            color: "var(--foreground)",
            fontSize: 13,
            fontFamily: "inherit",
            outline: "none"
          }}
        />
        {url && !isValid && (
          <p className="m-0 border-s-2 border-status-critical ps-2 text-xs text-foreground">
            请输入有效的 URL（以 http:// 或 https:// 开头）
          </p>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button
            onClick={onClose}
            style={{
              padding: "8px 18px",
              borderRadius: 8,
              border: "1px solid var(--border)",
              background: "var(--background-elevated)",
              color: "var(--foreground)",
              fontSize: 13,
              cursor: "pointer",
              fontFamily: "inherit"
            }}
          >
            取消
          </button>
          <button
            onClick={onConfirm}
            disabled={!isValid || loading}
            style={{
              padding: "8px 18px",
              borderRadius: 8,
              border: "none",
              background: isValid && !loading ? "var(--foreground)" : "var(--border-emphasis)",
              color: isValid && !loading ? "var(--background)" : "var(--muted-foreground)",
              fontSize: 13,
              cursor: isValid && !loading ? "pointer" : "default",
              fontFamily: "inherit",
              fontWeight: 500
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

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
      onClick={onClose}
    >
      <div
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
            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--foreground)" }}>导出设计</h3>
            <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--muted-foreground)", lineHeight: 1.5 }}>
              为文件命名并选择导出格式
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭导出窗口"
            onClick={onClose}
            style={{
              display: "flex",
              width: 28,
              height: 28,
              alignItems: "center",
              justifyContent: "center",
              background: "transparent",
              border: "none",
              borderRadius: 4,
              fontSize: 22,
              cursor: "pointer",
              color: "var(--muted-foreground)",
              lineHeight: 1
            }}
          >
            ×
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 650, color: "var(--foreground)" }}>文件名称</span>
            <input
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
                border: "1px solid var(--border-emphasis)",
                background: "var(--background-elevated)",
                color: "var(--foreground)",
                fontSize: 16,
                outline: "none",
                fontFamily: "inherit"
              }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 650, color: "var(--foreground)" }}>导出格式</span>
            <select
              aria-label="导出格式"
              value={format}
              onChange={(event) => setFormat(event.target.value as ExportFormat)}
              style={{
                height: 52,
                boxSizing: "border-box",
                padding: "0 14px",
                borderRadius: 6,
                border: "1px solid var(--border-emphasis)",
                background: "var(--background-elevated)",
                color: "var(--foreground)",
                fontSize: 16,
                outline: "none",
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
            style={{
              height: 48,
              padding: "0 18px",
              background: "var(--background-elevated)",
              border: "1px solid var(--border)",
              borderRadius: 6,
              cursor: "pointer",
              color: "var(--foreground)",
              fontSize: 14,
              fontWeight: 600,
              fontFamily: "inherit"
            }}
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => onExport(format, trimmedName)}
            disabled={!trimmedName || exportingPackage}
            style={{
              flex: 1,
              height: 48,
              borderRadius: 6,
              border: "none",
              background: trimmedName && !exportingPackage ? "var(--foreground)" : "var(--muted)",
              color: trimmedName && !exportingPackage ? "var(--background)" : "var(--muted-foreground)",
              cursor: trimmedName && !exportingPackage ? "pointer" : "default",
              fontFamily: "inherit",
              fontSize: 15,
              fontWeight: 700
            }}
          >
            {primaryLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

type ImportPackageEntryModalProps = {
  open: boolean
  stage: DesignPackageStageResult | null
  confirming: boolean
  onConfirm: (entryPath: string) => void
  onClose: () => void
}

export function ImportPackageEntryModal({ open, stage, ...props }: ImportPackageEntryModalProps) {
  if (!open || !stage) return null
  const key = JSON.stringify([stage.stageId, stage.defaultEntryPath, stage.pages])
  return <ImportPackageEntryForm key={key} stage={stage} {...props} />
}

function ImportPackageEntryForm({
  stage,
  confirming,
  onConfirm,
  onClose
}: Omit<ImportPackageEntryModalProps, "open" | "stage"> & { stage: DesignPackageStageResult }) {
  const pages = stage.pages ?? []
  const [selectedEntry, setSelectedEntry] = useState(stage.defaultEntryPath || pages[0] || "")
  const totalMb = ((stage.totalBytes ?? 0) / (1024 * 1024)).toFixed(2)
  const missing = stage.missingAssets ?? []
  const outOfScope = stage.outOfScopeAssets ?? []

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
      onClick={onClose}
    >
      <div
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
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: "var(--foreground)" }}>选择项目包入口页面</h3>
            <p style={{ margin: "6px 0 0", fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.5 }}>
              {stage.label || "ZIP 项目包"} · 共 {stage.fileCount ?? 0} 个文件 · {totalMb} MB
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭入口选择弹窗"
            onClick={onClose}
            style={{
              background: "transparent",
              border: "none",
              fontSize: 20,
              cursor: "pointer",
              color: "var(--muted-foreground)"
            }}
          >
            ×
          </button>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            maxHeight: 240,
            overflowY: "auto",
            padding: 2
          }}
        >
          {pages.map((page) => {
            const active = selectedEntry === page
            return (
              <label
                key={page}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "10px 12px",
                  borderRadius: 8,
                  border: active ? "1px solid var(--status-info)" : "1px solid var(--border)",
                  background: active ? "color-mix(in srgb, var(--status-info) 10%, var(--background-elevated))" : "var(--background-elevated)",
                  cursor: "pointer",
                  fontSize: 13,
                  color: "var(--foreground)"
                }}
              >
                <input
                  type="radio"
                  name="package-entry"
                  checked={active}
                  onChange={() => setSelectedEntry(page)}
                />
                <span style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", wordBreak: "break-all" }}>
                  {page}
                </span>
              </label>
            )
          })}
        </div>

        {(missing.length > 0 || outOfScope.length > 0) && (
          <div
            style={{
              padding: "10px 12px",
              borderRadius: 8,
              background: "var(--background)",
              border: "1px solid var(--status-warning)",
              fontSize: 12,
              color: "var(--foreground)",
              lineHeight: 1.55
            }}
          >
            {missing.length > 0 && <div>缺失资源：{missing.slice(0, 5).join("、")}</div>}
            {outOfScope.length > 0 && <div>超出范围：{outOfScope.slice(0, 5).join("、")}</div>}
          </div>
        )}

        <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 4 }}>
          <button
            type="button"
            onClick={onClose}
            disabled={confirming}
            style={{
              height: 42,
              padding: "0 16px",
              background: "var(--background-elevated)",
              border: "1px solid var(--border)",
              borderRadius: 6,
              cursor: "pointer",
              color: "var(--foreground)",
              fontSize: 14,
              fontWeight: 600,
              fontFamily: "inherit"
            }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={!selectedEntry || confirming}
            onClick={() => selectedEntry && onConfirm(selectedEntry)}
            style={{
              flex: 1,
              height: 42,
              borderRadius: 6,
              border: "none",
              background: selectedEntry && !confirming ? "var(--foreground)" : "var(--muted)",
              color: selectedEntry && !confirming ? "var(--background)" : "var(--muted-foreground)",
              cursor: selectedEntry && !confirming ? "pointer" : "default",
              fontSize: 14,
              fontWeight: 700,
              fontFamily: "inherit"
            }}
          >
            {confirming ? "正在导入..." : "确认导入并加载"}
          </button>
        </div>
      </div>
    </div>
  )
}

interface CanvasFigImportModalProps {
  stage: CanvasImportStageSummary | null
  pendingJob: string | null
  busy: boolean
  onCancel: (jobId: string) => void
  onCommit: (stage: CanvasImportStageSummary, selectedIds: string[]) => void
}

export function CanvasFigImportModal({
  stage,
  pendingJob,
  busy,
  onCancel,
  onCommit
}: CanvasFigImportModalProps) {
  const job = stage?.jobId ?? pendingJob
  return (
    <Dialog
      open={Boolean(job)}
      onOpenChange={(open) => {
        if (!open && job && !busy) onCancel(job)
      }}
    >
      <DialogContent className="max-h-[82vh] overflow-y-auto">
        <CanvasFigImportForm
          key={stage?.jobId}
          stage={stage}
          busy={busy}
          onCancel={() => job && onCancel(job)}
          onCommit={onCommit}
        />
      </DialogContent>
    </Dialog>
  )
}

function CanvasFigImportForm({
  stage,
  busy,
  onCancel,
  onCommit
}: Omit<CanvasFigImportModalProps, "pendingJob" | "onCancel"> & { onCancel: () => void }) {
  const [selected, setSelected] = useState(() => stage?.pages.map((page) => page.id) ?? [])
  const preview = useRef<HTMLImageElement>(null)
  const bytes = stage?.preview
  useEffect(() => {
    const image = preview.current
    if (!bytes || !image) return
    const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: "image/png" }))
    image.src = url
    return () => {
      image.removeAttribute("src")
      URL.revokeObjectURL(url)
    }
  }, [bytes])
  const toggle = (id: string) =>
    setSelected((previous) =>
      previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]
    )
  return (
    <>
      <DialogTitle>导入 .fig 到画布</DialogTitle>
      <DialogDescription>{stage?.fileName ?? "选择或读取本地设计文件…"}</DialogDescription>
      {bytes && <img ref={preview} alt="导入预览" className="max-h-36 w-full object-contain" />}
      {stage?.pages.map((page) => (
        <div key={page.id} className="space-y-1">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={selected.includes(page.id)}
              onChange={() => toggle(page.id)}
              disabled={busy}
            />
            {page.name}
          </label>
          {!selected.includes(page.id) &&
            page.frames.map((frame) => (
              <label key={frame.id} className="ml-5 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={selected.includes(frame.id)}
                  onChange={() => toggle(frame.id)}
                  disabled={busy}
                />
                {frame.name}
              </label>
            ))}
        </div>
      ))}
      {!!stage?.diagnostics.length && (
        <ul className="list-disc pl-5 text-sm text-muted-foreground">
          {stage.diagnostics.map((diagnostic, index) => (
            <li key={index}>{diagnostic.message}</li>
          ))}
        </ul>
      )}
      <div className="flex justify-end gap-3">
        <button type="button" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="rounded bg-primary px-3 py-1 text-primary-foreground disabled:opacity-50"
          disabled={busy || !stage || !selected.length}
          onClick={() => stage && onCommit(stage, selected)}
        >
          {busy ? "正在导入…" : "导入所选图层"}
        </button>
      </div>
    </>
  )
}

export function CanvasDomImportModal({
  workspacePath, target, designSystemId, initialUrl, onOpenBrowser, onClose, onCreated
}: {
  workspacePath: string
  target?: { sessionId: string; revision: number }
  designSystemId?: string | null
  initialUrl: string
  onOpenBrowser: (url: string) => void
  onClose: () => void
  onCreated: (snapshot: DesignSessionSnapshot) => void | Promise<void>
}) {
  const api = window.api.design.canvas
  const [mode, setMode] = useState<"browser" | "local">("browser")
  const [url, setUrl] = useState(initialUrl)
  const [stage, setStage] = useState<CanvasDomImportStage>()
  const [entry, setEntry] = useState("")
  const [preview, setPreview] = useState("")
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [baseRevision, setBaseRevision] = useState(target?.revision ?? 0)
  const active = useRef<string | undefined>(undefined)
  const previewUrl = useRef<string | undefined>(undefined)
  useDesignCanvasOcclusion(true)
  useLayoutEffect(() => () => {
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current)
    const jobId = active.current
    active.current = undefined
    if (jobId) void api.cancelDomImport({ jobId }).catch(() => undefined)
  }, [api])
  function accept(next: CanvasDomImportStage) {
    setStage(next)
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current)
    previewUrl.current = next.status === "ready"
      ? URL.createObjectURL(new Blob([Uint8Array.from(next.preview)], { type: "image/png" }))
      : undefined
    setPreview(previewUrl.current ?? "")
    if (next.status === "choose-entry") setEntry(next.defaultEntry)
    if (next.status === "cancelled") active.current = undefined
  }

  async function captureLocal() {
    if (active.current) return
    const requestId = crypto.randomUUID()
    active.current = requestId
    setError("")
    setMessage("")
    setBusy(true)
    const release = blockDesignCanvas()
    try {
      const result = await api.stageDomImport({ requestId, source: { type: "local" }, workspacePath })
      if (active.current === requestId) accept(result)
    } catch (reason) {
      if (active.current === requestId) {
        setError(formatBrowserPageConfirmationError(reason))
        active.current = undefined
        void api.cancelDomImport({ jobId: requestId }).catch(() => undefined)
      }
    } finally { release(); setBusy(false) }
  }

  async function renderEntry(jobId: string) {
    setBusy(true)
    setError("")
    try {
      const result = await api.renderDomImport({ jobId, entry })
      if (active.current === jobId) accept(result)
    } catch (reason) {
      if (active.current === jobId) {
        active.current = undefined
        void api.cancelDomImport({ jobId }).catch(() => undefined)
        setError(formatBrowserPageConfirmationError(reason))
        setStage(undefined)
      }
    } finally { setBusy(false) }
  }

  async function commit(jobId: string) {
    setCommitting(true)
    setError("")
    try {
      const attachment = target && getDesignSessionClient().getCanvasAttachment(target.sessionId)
      if (target && !attachment) throw new Error("当前画布视图不可用")
      const result = await api.commitDomImport(attachment ? {
        ...attachment, mode: "insert", jobId, commandId: jobId, baseRevision, expectedWorkspacePath: workspacePath
      } : { mode: "new", jobId, commandId: jobId, designSystemId })
      if (active.current !== jobId) return
      if (result.status === "conflict") {
        setBaseRevision(result.revision)
        setError("画布已更新。可将此预览重新插入到最新修订。")
      } else if (result.status === "busy") {
        setError("请先完成画布中的编辑，再重试插入。")
      } else {
        active.current = undefined
        onClose()
        if (result.status === "created") await onCreated(result.session)
      }
    } catch (reason) { if (active.current === jobId) setError(formatBrowserPageConfirmationError(reason)) }
    finally { setCommitting(false) }
  }

  const choosing = stage?.status === "choose-entry"
  const ready = stage?.status === "ready"
  useEffect(() => {
    if (mode !== "local") return
    return api.onDomImportProgress(({ jobId, message }) => {
      if (jobId === active.current) setMessage(message)
    })
  }, [api, mode])
  const invalidUrl = mode === "browser" && !isCanvasImportUrl(url)
  return <Dialog open onOpenChange={open => { if (!open && !committing) onClose() }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto">
      <DialogTitle>{target ? "插入网页画板" : "导入网页到画布"}</DialogTitle>
      <DialogDescription>将网页内容转换为可编辑图层。</DialogDescription>
      {!choosing && !ready && <div className="space-y-3">
        <div role="group" aria-label="页面来源" className="flex gap-2">
          <button type="button" aria-pressed={mode === "browser"} disabled={busy}
            className="rounded border px-3 py-2 text-sm aria-pressed:border-primary"
            onClick={() => { setMode("browser"); setError("") }}>内置浏览器</button>
          <button type="button" aria-pressed={mode === "local"} disabled={busy}
            className="rounded border px-3 py-2 text-sm aria-pressed:border-primary"
            onClick={() => { setMode("local"); setError("") }}>本地 HTML / ZIP</button>
        </div>
        {mode === "browser" && <label className="grid gap-1 text-sm">网页链接（可选）
          <input type="url" value={url} aria-invalid={invalidUrl} onChange={event => setUrl(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter" && !invalidUrl) onOpenBrowser(url) }}
            className="rounded border bg-background p-2" placeholder="https://intranet.example" />
        </label>}
        {mode === "browser" && <p className="text-sm text-muted-foreground">
          {invalidUrl ? "请输入不含账号密码的 HTTP 或 HTTPS 链接。" : "也可以留空，在浏览器里打开或继续使用已有页面。"}
        </p>}
      </div>}
      {choosing && <label className="grid gap-1 text-sm">项目页面
        <select className="rounded border bg-background p-2" value={entry} disabled={busy} onChange={event => setEntry(event.target.value)}>
          {stage.entries.map(path => <option key={path} value={path}>{path}</option>)}
        </select>
      </label>}
      {ready && <div className="space-y-2 text-sm">
        <div>{stage.title} · {stage.width} × {stage.height}</div>
        {preview && <img src={preview} alt="画板预览" className="max-h-56 w-full object-contain" />}
        {stage.diagnostics.length > 0 && <ul className="max-h-28 list-disc overflow-y-auto pl-5 text-muted-foreground">
          {stage.diagnostics.map((item, index) => <li key={index}>{item.message}</li>)}
        </ul>}
      </div>}
      {busy && message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-3">
        <button type="button" disabled={committing} onClick={onClose}>取消</button>
        <button type="button" className="rounded bg-primary px-3 py-1 text-primary-foreground disabled:opacity-50"
          disabled={busy || committing || invalidUrl}
          onClick={() => ready ? void commit(stage.jobId) : choosing ? void renderEntry(stage.jobId)
            : mode === "local" ? void captureLocal() : onOpenBrowser(url)}>
          {ready ? target ? "插入画板" : "创建画布" : choosing ? "预览页面"
            : mode === "local" ? "选择文件" : "在内置浏览器中打开"}
        </button>
      </div>
    </DialogContent>
  </Dialog>
}
