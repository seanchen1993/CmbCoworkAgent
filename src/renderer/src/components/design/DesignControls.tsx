import React from "react"
import type { DesignOutputMode } from "../../../../shared/managed-design-session"
import {
  Check,
  ChevronDown,
  FileCode2,
  FolderCode,
  Globe,
  Key,
  LayoutTemplate,
  PenLine, PenTool, Figma, Archive,
  Plus
} from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { findDesignCatalogModel } from "../../../../shared/design-model-selection"
import { S } from "./styles"
import type { DesignApprovalDecision, DesignApprovalRequest, ModelOption } from "./types"

export function DesignOutputSelector({
  mode,
  onChange,
  vectorConstraint,
  disabled
}: {
  mode: DesignOutputMode
  onChange: (mode: DesignOutputMode) => void
  vectorConstraint?: string | null
  disabled?: boolean
}) {
  return (
    <div role="group" aria-label="输出格式" className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">输出格式</span>
      {(["html", "vector"] as const).map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={mode === value}
          disabled={disabled || (value === "vector" && Boolean(vectorConstraint))}
          className="rounded-md border border-border px-3 py-1.5 aria-pressed:border-primary aria-pressed:bg-primary/10 disabled:opacity-50"
          onClick={() => onChange(value)}
        >
          {value === "html" ? "HTML" : "矢量图"}
        </button>
      ))}
      {vectorConstraint && <span className="text-muted-foreground">{vectorConstraint}</span>}
    </div>
  )
}

export function EmptyState({ mode = "html" }: { mode?: DesignOutputMode }) {
  return (
    <div className="design-welcome-header">
      <span className="design-welcome-icon" aria-hidden="true">
        <PenLine size={22} />
      </span>
      <h2>想设计什么？</h2>
      <p>{mode === "vector" ? "描述需求让 AI 生成矢量图，或直接开始绘制。" : "描述你的想法，或直接打开画布绘制。"}</p>
    </div>
  )
}

export function DesignStartActions({
  mode = "html", onCreateCanvas, canvasBusy, onImportFig, onImportPixso, disabled,
  onSelectTemplate, templateSelected, templateDisabled, onAttachCode, onImportUrl, onImportHtml
}: {
  mode?: DesignOutputMode
  onCreateCanvas: () => void
  canvasBusy?: boolean
  onImportFig: () => void
  onImportPixso: () => void
  disabled?: boolean
  onSelectTemplate: () => void
  templateSelected: boolean
  templateDisabled: boolean
  onAttachCode: () => void
  onImportUrl: () => void
  onImportHtml: () => void
}) {
  const vector = mode === "vector"
  const busy = disabled || canvasBusy
  return (
    <div role="group" aria-label="设计开始方式" className="design-start-actions">
      <button type="button" className="design-start-action" disabled={busy} onClick={onCreateCanvas}
        style={{ color: "var(--primary)", borderColor: "var(--primary)", background: "color-mix(in srgb, var(--primary) 8%, transparent)" }}
        title="直接打开矢量画板绘制，无需提示词">
        <PenTool size={14} />{canvasBusy ? "正在打开画布…" : "新建空白画布"}
      </button>
      <ContextCard icon={<Figma size={14} />} label="导入 .fig" onClick={onImportFig} disabled={busy} />
      <ContextCard icon={<Archive size={14} />} label="导入 Pixso" onClick={onImportPixso} disabled={busy} />
      {!vector && <ContextCard icon={<LayoutTemplate size={14} />} label={templateSelected ? "更换模板" : "选择模板"}
        onClick={onSelectTemplate} disabled={busy || templateDisabled} />}
      <ContextCard icon={<Globe size={14} />} label={vector ? "从网页导入画板" : "从网页导入"} onClick={onImportUrl} disabled={busy} />
      <ContextCard icon={<FileCode2 size={14} />} label={vector ? "HTML / ZIP 转画板" : "导入 HTML / ZIP"} onClick={onImportHtml} disabled={busy} />
      {!vector && <ContextCard icon={<FolderCode size={14} />} label="关联代码" onClick={onAttachCode} disabled={busy} />}
    </div>
  )
}

export function DesignApprovalBar({
  approval,
  onDecision
}: {
  approval: DesignApprovalRequest
  onDecision: (decision: DesignApprovalDecision) => void
}) {
  const operation = approval.operation || approval.tool_call?.name || "execute"
  const isFileApproval = operation === "write_file" || operation === "edit_file"
  const isCodeApproval =
    operation === "code_exec" ||
    operation === "prepare_save_code_exec_tool" ||
    operation === "save_code_exec_tool"
  const approvalTypes = approval._approvalTypes ?? [
    "approve",
    "approve_session",
    "approve_permanent",
    "reject"
  ]
  const args = approval.tool_call?.args ?? {}
  const detail = isFileApproval
    ? `${operation === "write_file" ? "写入" : "编辑"}: ${String(approval.filePath || args.filePath || "unknown")}`
    : approval.command
      ? approval.command
      : isCodeApproval
        ? String(approval.code || args.code || "")
        : String(args.command || "unknown command")

  return (
    <div
      style={{
        margin: "10px 12px 0",
        padding: 12,
        borderRadius: 10,
        border: `1px solid ${isFileApproval ? "var(--status-info)" : isCodeApproval ? "var(--status-nominal)" : "var(--status-warning)"}`,
        background: `color-mix(in srgb, ${isFileApproval ? "var(--status-info)" : isCodeApproval ? "var(--status-nominal)" : "var(--status-warning)"} 10%, var(--background-elevated))`
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <span style={{ fontSize: 14 }}>{isFileApproval ? "✎" : isCodeApproval ? "{}" : "!"}</span>
        <span style={{ fontSize: 13, fontWeight: 700, color: "var(--foreground)" }}>
          {operation === "write_file"
            ? "写入文件需要审批"
            : operation === "edit_file"
              ? "编辑文件需要审批"
              : isCodeApproval
                ? "执行脚本需要审批"
                : "命令需要审批"}
        </span>
      </div>
      <pre
        style={{
          margin: 0,
          maxHeight: 120,
          overflow: "auto",
          padding: "8px 10px",
          borderRadius: 8,
          background: "var(--background-elevated)",
          color: "var(--foreground)",
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
          fontSize: 12,
          lineHeight: 1.45,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word"
        }}
      >
        {detail}
      </pre>
      {(approval.reason || approval._retryReason) && (
        <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.45, color: "var(--muted-foreground)" }}>
          {approval._retryReason || approval.reason}
        </div>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
        {approvalTypes.includes("approve") && (
          <button onClick={() => onDecision("approve")} style={{ ...S.approvalPrimaryBtn }}>
            {isFileApproval ? "允许" : isCodeApproval ? "执行" : "运行"}
          </button>
        )}
        {approvalTypes.includes("approve_session") && (
          <button onClick={() => onDecision("approve_session")} style={{ ...S.approvalSessionBtn }}>
            本会话允许
          </button>
        )}
        {approvalTypes.includes("approve_permanent") && (
          <button
            onClick={() => onDecision("approve_permanent")}
            style={{ ...S.approvalPermanentBtn }}
          >
            始终允许
          </button>
        )}
        {approvalTypes.includes("reject") && (
          <button onClick={() => onDecision("reject")} style={{ ...S.approvalRejectBtn }}>
            拒绝
          </button>
        )}
      </div>
    </div>
  )
}

export function RightTabBtn({
  label,
  active,
  onClick,
  closable
}: {
  label: string
  active: boolean
  onClick: () => void
  closable?: boolean
}) {
  return (
    <button
      onClick={onClick}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        padding: "0 14px",
        height: 44,
        fontSize: 13,
        fontWeight: active ? 600 : 400,
        color: active ? "var(--foreground)" : "var(--muted-foreground)",
        background: active ? "var(--background-elevated)" : "transparent",
        border: "1px solid",
        borderColor: active ? "var(--border)" : "transparent",
        borderBottom: active ? "1px solid var(--background-elevated)" : "1px solid transparent",
        borderRadius: active ? "8px 8px 0 0" : 0,
        cursor: "pointer",
        fontFamily: "inherit",
        position: "relative",
        top: 1
      }}
    >
      {!active && closable && (
        <span
          style={{ width: 6, height: 6, borderRadius: "50%", background: "var(--primary)", flexShrink: 0 }}
        />
      )}
      {label}
      {closable && active && <span style={{ fontSize: 12, color: "var(--muted-foreground)", marginLeft: 2 }}>×</span>}
    </button>
  )
}

function ContextCard({
  icon,
  label,
  onClick,
  disabled
}: {
  icon: React.ReactNode
  label: string
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="design-start-action">
      <span aria-hidden="true" style={{ display: "inline-flex" }}>
        {icon}
      </span>
      {label}
    </button>
  )
}

export function ContextPill({
  icon,
  label,
  title,
  badge,
  statusColor,
  onRemove,
  onClick,
  removeLabel = "移除"
}: {
  icon: string
  label: string
  title?: string
  badge?: string
  statusColor: string
  onRemove?: () => void
  onClick?: () => void
  removeLabel?: string
}) {
  return (
    <div
      title={title}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        background: "var(--background)",
        color: "var(--foreground)",
        border: `1px solid color-mix(in srgb, ${statusColor} 35%, var(--border))`,
        borderRadius: 6,
        padding: "3px 6px 3px 8px",
        cursor: onClick ? "pointer" : "default"
      }}
      onClick={onClick}
    >
      <span style={{ fontSize: 12 }}>{icon}</span>
      <span style={{ fontSize: 12, fontWeight: 600 }}>{label}</span>
      {badge && <span style={{ fontSize: 10 }}>{badge}</span>}
      {onRemove && (
        <button
          aria-label={removeLabel}
          title={removeLabel}
          onClick={(e) => {
            e.stopPropagation()
            onRemove()
          }}
          style={{
            width: 14,
            height: 14,
            borderRadius: "50%",
            background: "color-mix(in srgb, var(--foreground) 14%, transparent)",
            border: "none",
            color: "var(--foreground)",
            fontSize: 9,
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            lineHeight: 1,
            fontFamily: "inherit",
            padding: 0,
            marginLeft: 2
          }}
        >
          ×
        </button>
      )}
    </div>
  )
}

export function ModelSelector({
  models,
  selectedId,
  onChange,
  onEdit,
  onAdd
}: {
  models: ModelOption[]
  selectedId: string | null
  onChange: (id: string) => void
  onEdit: (id?: string) => void
  onAdd: () => void
}) {
  const [open, setOpen] = React.useState(false)
  const selected = findDesignCatalogModel(models, selectedId)
  const selectedLabel = selected
    ? `${selected.name || selected.model}${selected.inputModalities?.includes("image") ? "（支持图片）" : ""}`
    : selectedId
      ? "模型不可用"
      : "选择模型"

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={selectedLabel}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            background: "var(--background-secondary)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: "4px 7px 4px 8px",
            fontSize: 12,
            fontWeight: 500,
            color: "var(--foreground)",
            cursor: "pointer",
            fontFamily: "inherit",
            outline: "none",
            maxWidth: 170
          }}
        >
          <span
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              maxWidth: 130
            }}
          >
            {selectedLabel}
          </span>
          <ChevronDown size={12} />
        </button>
      </PopoverTrigger>
      <PopoverContent data-cmb-canvas-popover align="start" sideOffset={6} className="w-[260px] p-2">
        <div className="max-h-56 space-y-0.5 overflow-y-auto">
          {models.length > 0 ? (
            models.map((model) => {
              const active = selected === model
              const available = model.selectable ?? model.available !== false
              return (
                <button
                  key={model.id}
                  type="button"
                  onClick={() => {
                    if (!available) return
                    onChange(model.id)
                    setOpen(false)
                  }}
                  disabled={!available}
                  title={available ? model.model : "请先在模型配置中填写 API 密钥"}
                  className={`flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs font-mono transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                    active
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  <Key className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">
                    {model.name || model.model}
                    {model.inputModalities?.includes("image") ? "（支持图片）" : ""}
                    {!available ? "（未配置密钥）" : ""}
                  </span>
                  {active && <Check className="size-3.5 shrink-0" />}
                </button>
              )
            })
          ) : (
            <div className="px-2 py-5 text-center text-xs text-muted-foreground">尚未配置模型</div>
          )}
        </div>
        <div className="mt-2 border-t border-border pt-2">
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              onEdit(selected?.id)
            }}
            disabled={!selected}
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <Key className="size-3.5" />
            编辑当前模型
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              onAdd()
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <Plus className="size-3.5" />
            新增模型
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function ToolbarIcon({
  children,
  title,
  onClick
}: {
  children: React.ReactNode
  title?: string
  onClick?: () => void
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      style={{
        width: 30,
        height: 30,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "none",
        border: "none",
        borderRadius: 6,
        color: "var(--foreground)",
        cursor: "pointer",
        fontSize: 15
      }}
    >
      {children}
    </button>
  )
}

export function TweaksBtn({
  label,
  icon,
  active,
  onClick
}: {
  label: string
  icon: React.ReactNode
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      title={label}
      aria-pressed={active}
      className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 5,
        padding: "5px 10px",
        height: 30,
        fontSize: 12,
        fontWeight: 500,
        color: active ? "var(--foreground)" : "var(--muted-foreground)",
        background: active ? "var(--border)" : "transparent",
        border: active ? "1px solid var(--foreground)" : "1px solid transparent",
        borderRadius: 7,
        cursor: "pointer",
        fontFamily: "inherit",
        transition: "all 0.12s ease"
      }}
    >
      {icon}
      {label}
    </button>
  )
}

export function CommentIcon({ active }: { active: boolean }) {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M2 2h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H5l-3 2V3a1 1 0 0 1 1-1z"
        stroke={active ? "#f59e0b" : "var(--muted-foreground)"}
        strokeWidth="1.5"
        fill={active ? "rgba(245,158,11,0.12)" : "none"}
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function EditIcon({ active }: { active: boolean }) {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M11 2l3 3-8 8H3v-3l8-8z"
        stroke={active ? "#3b82f6" : "var(--muted-foreground)"}
        strokeWidth="1.5"
        fill={active ? "rgba(59,130,246,0.12)" : "none"}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  )
}

export function DrawIcon({ active }: { active: boolean }) {
  return <PenLine size={13} strokeWidth={1.8} color={active ? "var(--primary)" : "var(--muted-foreground)"} />
}
